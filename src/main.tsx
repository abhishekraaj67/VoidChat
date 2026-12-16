import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// One-time storage key migration: old teamchat-*/nexus_* keys -> voidchat-*
try {
  for (const key of Object.keys(localStorage)) {
    const next = key.replace(/^teamchat-/, 'voidchat-').replace(/^nexus_/, 'voidchat_');
    if (next !== key) {
      if (localStorage.getItem(next) === null) localStorage.setItem(next, localStorage.getItem(key) || '');
      localStorage.removeItem(key);
    }
  }
} catch { /* private mode */ }

// Ensure browser is on a Secure Context so Web Crypto API is enabled
if (typeof window !== 'undefined' && window.location.hostname === '0.0.0.0') {
  const url = new URL(window.location.href);
  url.hostname = 'localhost';
  window.location.replace(url.toString());
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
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
      })
      .catch(() => {});
  });
}

