/**
 * DEV-ONLY standalone server for VoidChat (local testing).
 * Production is the Cloudflare Worker (worker/index.ts) — this Express
 * relay has no accounts/auth and must never be deployed publicly.
 */

import http from 'http';
import path from 'path';
import express from 'express';
import { fileURLToPath } from 'url';
import { VoidChatRelayServer } from './server/relay.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const app = express();
const server = http.createServer(app);
const relay = new VoidChatRelayServer();

// Security headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(self), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src 'self' ws://localhost:* wss://voidchat.bholu12.workers.dev https://voidchat.bholu12.workers.dev; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none';"
  );
  next();
});

// REST API
app.use((req, res, next) => {
  if (req.url && req.url.startsWith('/api/')) {
    // Only trust x-forwarded-for behind a proxy we control.
    const clientIp =
      process.env.TRUST_PROXY === '1'
        ? (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() ||
          req.socket.remoteAddress ||
          '127.0.0.1'
        : req.socket.remoteAddress || '127.0.0.1';

    const handled = relay.handleHttpRequest(req, clientIp, (statusCode, headers, body) => {
      res.writeHead(statusCode, headers);
      res.end(body);
    });

    if (handled) return;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
    return;
  }
  next();
});

// Serve frontend build
const distPath = path.join(__dirname, 'dist');
app.use(express.static(distPath));

// SPA catch-all for navigation paths only; missing asset files must 404
// instead of returning HTML the browser tries to execute as a script.
app.get('*', (req, res) => {
  if (/\.[A-Za-z0-9]{1,12}$/.test(req.path)) {
    res.status(404).send('Not found');
    return;
  }
  res.sendFile(path.join(distPath, 'index.html'));
});

// WebSocket Upgrade
server.on('upgrade', (req, socket, head) => {
  const pathname = (req.url || '').split('?')[0].replace(/\/+$/, '');
  if (pathname.includes('/api/rooms/') && pathname.endsWith('/ws')) {
    relay.wss.handleUpgrade(req, socket, head, (ws) => {
      relay.wss.emit('connection', ws, req);
    });
  } else {
    socket.destroy();
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`VoidChat DEV server (no auth, local only) on http://0.0.0.0:${PORT}`);
});
