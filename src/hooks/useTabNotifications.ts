import { useEffect, useRef, useCallback } from 'react';

/**
 * Hook for managing background tab notifications:
 * - Dynamic document title updates with unread count: (1) New Message — VoidChat
 * - HTML5 Web Notifications when tab is hidden and permission is granted
 * - Zero plaintext leakage (never includes decrypted message content)
 * - Automatic title restoration and cleanup on user focus
 * - Non-intrusive permission handling
 */
export function useTabNotifications() {
  const unreadCountRef = useRef(0);
  const originalTitleRef = useRef(typeof document !== 'undefined' ? document.title : 'VoidChat — Private Encrypted Chat');
  const activeNotificationRef = useRef<Notification | null>(null);

  // Cache initial page title (strip any unread-count prefix a previous
  // mount may have left behind, so it never becomes the "original").
  useEffect(() => {
    if (typeof document !== 'undefined' && document.title) {
      originalTitleRef.current = document.title.replace(/^\(\d+\) New Messages? — /, '');
    }
  }, []);

  // Clear unread count and restore document title
  const clearNotifications = useCallback(() => {
    unreadCountRef.current = 0;
    if (typeof document !== 'undefined') {
      document.title = originalTitleRef.current || 'VoidChat — Private Encrypted Chat';
    }
    if (activeNotificationRef.current) {
      try {
        activeNotificationRef.current.close();
      } catch {
        // Ignored
      }
      activeNotificationRef.current = null;
    }
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then((reg) => reg.getNotifications({ tag: 'voidchat-incoming-message' }))
        .then((list) => list.forEach((n) => n.close()))
        .catch(() => { /* no SW notification to clear */ });
    }
  }, []);

  // Listen for tab visibility changes and focus/blur
  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return;

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        clearNotifications();
      }
    };

    const handleFocus = () => {
      clearNotifications();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      // Unmount must not leave a stale unread title/notification behind.
      clearNotifications();
    };
  }, [clearNotifications]);

  /**
   * Called when a genuine incoming peer message is decrypted and delivered.
   * Only triggers alerts if the user is not actively viewing the document.
   */
  const notifyIncomingMessage = useCallback(() => {
    if (typeof document === 'undefined') return;

    // If tab is currently active and focused, do not alter title or trigger notifications
    const isTabActive = !document.hidden && (typeof document.hasFocus === 'function' ? document.hasFocus() : true);
    if (isTabActive) {
      return;
    }

    // Increment unread count
    unreadCountRef.current += 1;
    const count = unreadCountRef.current;
    const countSuffix = count === 1 ? 'New Message' : 'New Messages';

    // Update document title safely
    document.title = `(${count}) ${countSuffix} — VoidChat`;

    // Trigger notification if granted. Android Chrome throws on the
    // Notification constructor — the service worker's showNotification
    // is the only path that works there, so prefer it everywhere and
    // keep the constructor as a desktop fallback. Same tag replaces
    // the previous alert instead of stacking.
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
      const body = count === 1 ? 'New encrypted message' : `${count} new encrypted messages`;
      const showViaConstructor = () => {
        try {
          if (activeNotificationRef.current) activeNotificationRef.current.close();
          const notif = new Notification('VoidChat', {
            body, tag: 'voidchat-incoming-message', icon: '/icon-192.png',
          });
          notif.onclick = () => { try { window.focus(); } catch { /* restricted */ } notif.close(); };
          activeNotificationRef.current = notif;
        } catch (err) {
          console.warn('Notification error:', err);
        }
      };
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.ready
          .then((reg) => reg.showNotification('VoidChat', {
            body, tag: 'voidchat-incoming-message', icon: '/icon-192.png',
            data: { url: window.location.pathname + window.location.search },
          }))
          .catch(showViaConstructor);
      } else {
        showViaConstructor();
      }
    }
  }, []);

  /**
   * User-initiated permission request (e.g. from settings or UI toggle)
   */
  const requestPermission = useCallback(async (): Promise<NotificationPermission | 'unsupported'> => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    try {
      const permission = await Notification.requestPermission();
      return permission;
    } catch {
      return 'denied';
    }
  }, []);

  return {
    notifyIncomingMessage,
    clearNotifications,
    requestPermission,
  };
}
