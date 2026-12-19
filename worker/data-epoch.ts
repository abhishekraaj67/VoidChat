/**
 * Data epoch: bumping this string wipes ALL stored data (accounts,
 * sessions, groups, channels, room history) on first access after
 * deploy. Abhishek 2026-12-19: "saara data uda de, fresh karo" —
 * every Durable Object whose stored epoch differs deletes its whole
 * storage (and alarm) before serving anything, then stamps the new
 * epoch. Rooms nobody opens again stay orphaned but unreachable:
 * their codes lived only in the wiped accounts registry, and any
 * room that IS opened wipes itself before loading state.
 */
import { DurableObjectStorage } from './types.ts';

export const DATA_EPOCH = '2026-12-19-fresh-v1';
const EPOCH_KEY = '__data_epoch';

export async function ensureDataEpoch(storage: DurableObjectStorage): Promise<void> {
  const current = await storage.get<string>(EPOCH_KEY);
  if (current === DATA_EPOCH) return;
  await storage.deleteAll();
  try { await storage.deleteAlarm(); } catch { /* no alarm set */ }
  await storage.put(EPOCH_KEY, DATA_EPOCH);
}
