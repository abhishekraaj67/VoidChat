import { Component, StrictMode } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Ensure browser is on a Secure Context so Web Crypto API is enabled
if (typeof window !== 'undefined' && window.location.hostname === '0.0.0.0') {
  const url = new URL(window.location.href);
  url.hostname = 'localhost';
  window.location.replace(url.toString());
}

/** Last-resort boundary: a render crash must never leave a permanent
 *  white screen (especially in the installed PWA, which has no reload
 *  button of its own). Chats are stored server-side, so reload is safe. */
class ErrorBoundary extends Component<{ children: ReactNode }, { crashed: boolean }> {
  state = { crashed: false };
  static getDerivedStateFromError() {
    return { crashed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(JSON.stringify({ level: 'error', event: 'ui_crash', error: String(error), stack: info.componentStack?.slice(0, 500) }));
  }
  render() {
    if (!this.state.crashed) return this.props.children;
    return (
      <div style={{ minHeight: 'var(--app-height, 100dvh)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, background: '#0E1621', color: '#FFFFFF', fontFamily: 'system-ui, sans-serif', padding: 24, textAlign: 'center' }}>
        <div style={{ fontSize: 20, fontWeight: 600 }}>VoidChat crashed</div>
        <div style={{ color: '#8B9BAB', fontSize: 14 }}>Your chats are safe. Reload to continue.</div>
        <button
          type="button"
          onClick={() => window.location.reload()}
          style={{ background: '#2B5278', color: '#FFFFFF', border: 'none', borderRadius: 8, padding: '10px 24px', fontSize: 15, cursor: 'pointer' }}
        >
          Reload
        </button>
      </div>
    );
  }
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

// Register Service Worker in production without inline scripts
if (
  import.meta.env.PROD &&
  typeof window !== 'undefined' &&
  'serviceWorker' in navigator &&
  window.location.protocol.startsWith('http')
) {
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then((reg) => {
        reg.update();
        // Long-lived tabs/PWA: re-check for a new build hourly and when
        // the app comes back to the foreground.
        setInterval(() => { reg.update().catch(() => {}); }, 3600_000);
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') reg.update().catch(() => {});
        });
        // A new service worker took control: offer a reload instead of
        // silently running stale JS against a newer API. Skip the very
        // first install (no previous controller = nothing is stale).
        if (navigator.serviceWorker.controller) {
          let prompted = false;
          navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (prompted) return;
            prompted = true;
            // Sits ABOVE the composer, has a close button and
            // auto-dismisses: the old bar covered the message box
            // with no way to remove it (Abhishek 2026-12-19 meeting).
            const bar = document.createElement('div');
            bar.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:88px;z-index:9999;background:#2B5278;color:#fff;padding:8px 8px 8px 16px;border-radius:999px;font:14px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4);display:flex;align-items:center;gap:6px;max-width:calc(100vw - 24px)';
            const label = document.createElement('span');
            label.textContent = 'New version available — tap to reload';
            label.setAttribute('role', 'button');
            label.style.cssText = 'cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
            label.onclick = () => window.location.reload();
            const close = document.createElement('button');
            close.textContent = '✕';
            close.setAttribute('aria-label', 'Dismiss update notice');
            close.style.cssText = 'background:transparent;border:0;color:#fff;font:14px system-ui,sans-serif;cursor:pointer;padding:4px 8px;border-radius:999px';
            const dismiss = () => { bar.remove(); };
            close.onclick = dismiss;
            bar.append(label, close);
            document.body.appendChild(bar);
            setTimeout(dismiss, 15_000);
          });
        }
      })
      .catch(() => {});
  });
}
