/**
 * Hook: useCryptoSession
 *
 * Manages client-side Web Crypto API keypair, key exchange,
 * and AES-256-GCM encryption/decryption.
 *
 * Safety:
 * - Private keys are never exported or sent anywhere.
 * - Derived AES keys are non-extractable.
 * - Fresh 96-bit IV generated for each message.
 * - isEncrypted is strictly false until at least one peer shared secret
 *   is successfully derived.
 *
 * Dual-mode: keys, fingerprints, and verification are kept per peer.
 * Private rooms have exactly one peer; group rooms derive one pairwise
 * key per participant and the socket layer fans each message out
 * encrypted separately per peer.
 */

import { useState, useRef, useCallback } from 'react';
import {
  generateKeyPair,
  exportPublicKey,
  importPublicKey,
  deriveSharedSecret,
  encryptMessage,
  decryptMessage,
} from '../crypto/e2e.ts';
import { EncryptedPayload, AadMetadata } from '../crypto/types.ts';

export interface CryptoSessionState {
  isKeyReady: boolean;
  isEncrypted: boolean;
  /** True only when every peer we hold a key for has been verified. */
  isPeerVerified: boolean;
  /** Legacy single-fingerprint view: the most recently established peer. */
  fingerprint: string | null;
  publicKeyJwk: JsonWebKey | null;
  peerIds: string[];
  peerFingerprints: Record<string, string>;
  verifiedPeerIds: string[];
  /** Peers we hold a key for whose fingerprint was never verified (MITM window). */
  unverifiedPeerIds: string[];
}

const EMPTY_STATE: CryptoSessionState = {
  isKeyReady: false,
  isEncrypted: false,
  isPeerVerified: false,
  fingerprint: null,
  publicKeyJwk: null,
  peerIds: [],
  peerFingerprints: {},
  verifiedPeerIds: [],
  unverifiedPeerIds: [],
};

function publicKeyIdentity(jwk: JsonWebKey): string {
  return `${jwk.x || ''}:${jwk.y || ''}`;
}

export function useCryptoSession(roomCode = '') {
  const [state, setState] = useState<CryptoSessionState>(EMPTY_STATE);

  const keyPairRef = useRef<CryptoKeyPair | null>(null);
  const peerSharedKeysRef = useRef<Map<string, CryptoKey>>(new Map());
  const peerPublicKeysRef = useRef<Map<string, string>>(new Map());
  const peerFingerprintsRef = useRef<Map<string, string>>(new Map());
  const verifiedPeerIdsRef = useRef<Set<string>>(new Set());
  const publicKeyJwkRef = useRef<JsonWebKey | null>(null);
  const initializePromiseRef = useRef<Promise<JsonWebKey> | null>(null);
  const peerKeyGenerationRef = useRef<Map<string, number>>(new Map());
  const sessionGenerationRef = useRef(0);

  const publishState = useCallback((fingerprint?: string | null) => {
    const peerIds = Array.from(peerSharedKeysRef.current.keys());
    setState((prev) => ({
      ...prev,
      isEncrypted: peerIds.length > 0,
      isPeerVerified:
        peerIds.length > 0 && peerIds.every((id) => verifiedPeerIdsRef.current.has(id)),
      fingerprint:
        fingerprint !== undefined
          ? fingerprint
          : peerIds.length > 0
            ? peerFingerprintsRef.current.get(peerIds[peerIds.length - 1] as string) || prev.fingerprint
            : null,
      peerIds,
      peerFingerprints: Object.fromEntries(peerFingerprintsRef.current),
      verifiedPeerIds: Array.from(verifiedPeerIdsRef.current),
      unverifiedPeerIds: peerIds.filter((id) => !verifiedPeerIdsRef.current.has(id)),
    }));
  }, []);

  /**
   * Initializes local ephemeral ECDH keypair and prepares public key for exchange.
   * Concurrent calls share one generation so an announced public key can
   * never belong to a different private key than the one kept locally.
   */
  const initializeSession = useCallback(async (): Promise<JsonWebKey> => {
    if (publicKeyJwkRef.current && keyPairRef.current) {
      return publicKeyJwkRef.current;
    }
    if (initializePromiseRef.current) return initializePromiseRef.current;

    const generation = sessionGenerationRef.current;
    const promise = (async () => {
      const keyPair = await generateKeyPair();
      const jwk = await exportPublicKey(keyPair.publicKey);
      if (generation !== sessionGenerationRef.current) {
        throw new Error('Crypto session was reset during initialization');
      }
      keyPairRef.current = keyPair;
      publicKeyJwkRef.current = jwk;
      setState((prev) => ({ ...prev, isKeyReady: true, publicKeyJwk: jwk }));
      return jwk;
    })();
    initializePromiseRef.current = promise;

    try {
      return await promise;
    } finally {
      // Only clear our own promise; a reset+re-init may have replaced it.
      if (initializePromiseRef.current === promise) initializePromiseRef.current = null;
    }
  }, []);

  /**
   * Derives shared secret when peer's public key is received via relay.
   * Returns 'unchanged' for a duplicate announcement of the same key,
   * 'new' for a first key, and 'changed' when a known peer's key rotates.
   */
  const handlePeerPublicKey = useCallback(
    async (peerId: string, peerJwk: JsonWebKey): Promise<'new' | 'unchanged' | 'changed'> => {
      if (!keyPairRef.current) {
        throw new Error('Local keypair not yet generated');
      }

      const identity = publicKeyIdentity(peerJwk);
      const previousIdentity = peerPublicKeysRef.current.get(peerId);
      if (previousIdentity === identity && peerSharedKeysRef.current.has(peerId)) {
        return 'unchanged';
      }

      const generation = (peerKeyGenerationRef.current.get(peerId) || 0) + 1;
      peerKeyGenerationRef.current.set(peerId, generation);
      const sessionGeneration = sessionGenerationRef.current;

      const peerKey = await importPublicKey(peerJwk);
      const sharedKey = await deriveSharedSecret(keyPairRef.current.privateKey, peerKey, `VOIDCHAT-E2EE-v1:${roomCode}`);

      // A newer key for this peer (or a reset) superseded this derivation.
      if (
        peerKeyGenerationRef.current.get(peerId) !== generation ||
        sessionGeneration !== sessionGenerationRef.current
      ) {
        return 'unchanged';
      }

      // Calculate a deterministic, canonical fingerprint identical on both clients.
      // Fail closed: no fingerprint, no key — a constant fallback would make
      // verification meaningless exactly when crypto is broken.
      let fingerprint: string;
      try {
        const myJwk = publicKeyJwkRef.current;
        const keyA = `${myJwk?.x || ''}:${myJwk?.y || ''}`;
        const keyB = identity;
        const combined = keyA < keyB ? `${keyA}|${keyB}` : `${keyB}|${keyA}`;
        const hashBuffer = await globalThis.crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(combined)
        );
        const hashHex = Array.from(new Uint8Array(hashBuffer))
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        fingerprint = hashHex.slice(0, 24).toUpperCase().match(/.{1,4}/g)?.join('-') || '';
        if (!fingerprint) throw new Error('Fingerprint computation failed');
      } catch (err) {
        throw err instanceof Error ? err : new Error('Fingerprint computation failed');
      }

      // The digest await is another window for a newer key/reset/removal
      // to supersede this derivation — recheck before committing refs.
      if (
        peerKeyGenerationRef.current.get(peerId) !== generation ||
        sessionGeneration !== sessionGenerationRef.current
      ) {
        return 'unchanged';
      }

      peerSharedKeysRef.current.set(peerId, sharedKey);
      peerPublicKeysRef.current.set(peerId, identity);
      peerFingerprintsRef.current.set(peerId, fingerprint);
      if (previousIdentity && previousIdentity !== identity) {
        verifiedPeerIdsRef.current.delete(peerId);
      }
      publishState(fingerprint);
      return previousIdentity ? 'changed' : 'new';
    },
    [publishState, roomCode]
  );

  /**
   * Explicit user verification, always per peer. Verifying "everyone" in
   * one call would silently bless peers whose fingerprint was never
   * compared, so a peerId is required.
   */
  const setPeerVerified = useCallback(
    (verified: boolean, peerId: string) => {
      if (verified) verifiedPeerIdsRef.current.add(peerId);
      else verifiedPeerIdsRef.current.delete(peerId);
      publishState();
    },
    [publishState]
  );

  const getPeerIds = useCallback((): string[] => {
    return Array.from(peerSharedKeysRef.current.keys());
  }, []);

  const hasPeerKey = useCallback((peerId: string): boolean => {
    return peerSharedKeysRef.current.has(peerId);
  }, []);

  const removePeer = useCallback(
    (peerId: string): void => {
      peerSharedKeysRef.current.delete(peerId);
      peerPublicKeysRef.current.delete(peerId);
      peerFingerprintsRef.current.delete(peerId);
      verifiedPeerIdsRef.current.delete(peerId);
      // Bump (never delete) the generation so an in-flight derivation for
      // this departed peer cannot resurrect their key after removal.
      peerKeyGenerationRef.current.set(peerId, (peerKeyGenerationRef.current.get(peerId) || 0) + 1);
      publishState(peerSharedKeysRef.current.size === 0 ? null : undefined);
    },
    [publishState]
  );

  /** Drops keys for anyone no longer in the room (missed peer-left, reconnect). */
  const retainPeers = useCallback(
    (peerIds: Iterable<string>): void => {
      const keep = new Set(peerIds);
      let changed = false;
      for (const peerId of Array.from(peerSharedKeysRef.current.keys()) as string[]) {
        if (keep.has(peerId)) continue;
        peerSharedKeysRef.current.delete(peerId);
        peerPublicKeysRef.current.delete(peerId);
        peerFingerprintsRef.current.delete(peerId);
        verifiedPeerIdsRef.current.delete(peerId);
        peerKeyGenerationRef.current.set(peerId, (peerKeyGenerationRef.current.get(peerId) || 0) + 1);
        changed = true;
      }
      if (changed) publishState(peerSharedKeysRef.current.size === 0 ? null : undefined);
    },
    [publishState]
  );

  // No first-peer fallback: encrypting to an arbitrary peer's key in group
  // mode would silently misdirect the message. Peer id is mandatory.
  const resolveKey = useCallback((peerId: string): CryptoKey => {
    const key = peerSharedKeysRef.current.get(peerId);
    if (!key) throw new Error('E2E session not established yet for this peer');
    return key;
  }, []);

  const encrypt = useCallback(
    async (plaintext: string, aad: Uint8Array | AadMetadata, recipientId: string): Promise<EncryptedPayload> => {
      return await encryptMessage(resolveKey(recipientId), plaintext, aad);
    },
    [resolveKey]
  );

  const decrypt = useCallback(
    async (ciphertext: string, iv: string, aad: Uint8Array | AadMetadata, senderId: string): Promise<string> => {
      return await decryptMessage(resolveKey(senderId), ciphertext, iv, aad);
    },
    [resolveKey]
  );

  const resetCrypto = useCallback(() => {
    sessionGenerationRef.current += 1;
    keyPairRef.current = null;
    peerSharedKeysRef.current.clear();
    peerPublicKeysRef.current.clear();
    peerFingerprintsRef.current.clear();
    verifiedPeerIdsRef.current.clear();
    peerKeyGenerationRef.current.clear();
    publicKeyJwkRef.current = null;
    initializePromiseRef.current = null;
    setState(EMPTY_STATE);
  }, []);

  return {
    isKeyReady: state.isKeyReady,
    isEncrypted: state.isEncrypted,
    isPeerVerified: state.isPeerVerified,
    fingerprint: state.fingerprint,
    publicKeyJwk: state.publicKeyJwk,
    peerIds: state.peerIds,
    peerFingerprints: state.peerFingerprints,
    verifiedPeerIds: state.verifiedPeerIds,
    unverifiedPeerIds: state.unverifiedPeerIds,
    hasUnverifiedPeers: state.unverifiedPeerIds.length > 0,
    setPeerVerified,
    initializeSession,
    handlePeerPublicKey,
    getPeerIds,
    hasPeerKey,
    removePeer,
    retainPeers,
    encrypt,
    decrypt,
    resetCrypto,
  };
}
