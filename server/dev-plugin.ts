/**
 * Vite Dev & Preview Server Plugin for VoidChat
 *
 * Mounts the WebSocket relay (dev only) and REST API directly to Vite's HTTP server.
 */

import { Plugin } from 'vite';
import { VoidChatRelayServer } from './relay.ts';

export function voidChatRelayPlugin(): Plugin {
  const relay = new VoidChatRelayServer();

  return {
    name: 'vite-plugin-voidchat-relay',
    configureServer(server) {
      // Handle API REST requests
      server.middlewares.use((req, res, next) => {
        if (req.url && req.url.startsWith('/api/')) {
          // x-forwarded-for is spoofable: trust it only behind our proxy.
          const clientIp = process.env.TRUST_PROXY === '1'
            ? (req.headers['x-forwarded-for'] as string)?.split(',')[0].trim() || req.socket.remoteAddress || '127.0.0.1'
            : req.socket.remoteAddress || '127.0.0.1';

          const handled = relay.handleHttpRequest(req, clientIp, (statusCode, headers, body) => {
            res.writeHead(statusCode, {
              ...headers,
              'X-Content-Type-Options': 'nosniff',
              'X-Frame-Options': 'SAMEORIGIN',
            });
            res.end(body);
          });

          if (handled) return;
        }
        next();
      });

      // Handle WebSocket upgrade
      if (server.httpServer) {
        server.httpServer.on('upgrade', (req, socket, head) => {
          const pathname = (req.url || '').split('?')[0].replace(/\/+$/, '');
          if (pathname.includes('/api/rooms/') && pathname.endsWith('/ws')) {
            relay.wss.handleUpgrade(req, socket, head, (ws) => {
              relay.wss.emit('connection', ws, req);
            });
          }
        });
      }
    },
  };
}
