import { createServer, type Server as HttpServer } from 'node:http';
import { connect as connectNet, type AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { createApp } from '../app.js';
import { handleViewerConnected, handleViewerDisconnected } from '../modules/simulator/simulator.js';
import { activeViewerCount, attachWebSocketServer } from './registry.js';

export type TestViewer = {
  ws: WebSocket;
  events: Record<string, unknown>[];
  waitFor: (predicate: (event: Record<string, unknown>) => boolean, timeoutMs?: number) => Promise<Record<string, unknown>>;
  waitForCount: (count: number, timeoutMs?: number) => Promise<Record<string, unknown>[]>;
};

export async function startTestServer(options: { graceMs?: number } = {}): Promise<{ server: HttpServer; port: number; close: () => Promise<void> }> {
  const app = createApp('http://localhost:5173', 'phase3-test-secret');
  const server = createServer(app);
  const onDisconnected = (matchId: string) => handleViewerDisconnected(matchId, options.graceMs);
  attachWebSocketServer(server, handleViewerConnected, onDisconnected);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    port,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function connectViewer(port: number, query: string): Promise<TestViewer> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`);
  const events: Record<string, unknown>[] = [];
  const waiters: { predicate: (event: Record<string, unknown>) => boolean; resolve: (event: Record<string, unknown>) => void; timer: NodeJS.Timeout }[] = [];

  ws.on('message', (raw) => {
    const event = JSON.parse(String(raw)) as Record<string, unknown>;
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      const waiter = waiters[i];
      if (waiter.predicate(event)) {
        clearTimeout(waiter.timer);
        waiters.splice(i, 1);
        waiter.resolve(event);
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  return {
    ws,
    events,
    waitFor(predicate, timeoutMs = 3000) {
      const found = events.find(predicate);
      if (found) {
        return Promise.resolve(found);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex((item) => item.timer === timer);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error('Timed out waiting for WebSocket event'));
        }, timeoutMs);
        waiters.push({ predicate, resolve, timer });
      });
    },
    async waitForCount(count, timeoutMs = 3000) {
      const started = Date.now();
      while (events.length < count && Date.now() - started < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      if (events.length < count) {
        throw new Error(`Timed out waiting for ${count} events (got ${events.length})`);
      }
      return events.slice(0, count);
    },
  };
}

export async function waitForViewerCount(matchId: string, expected: number, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (activeViewerCount(matchId) === expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for viewer count ${expected} (got ${activeViewerCount(matchId)})`);
}

export async function rejectUpgrade(port: number, query: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const request = `GET /ws?${query} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`;
    const socket = connectNet(port, '127.0.0.1', () => {
      socket.write(request);
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += String(chunk);
      if (data.includes('\r\n\r\n')) {
        const status = Number(data.match(/HTTP\/1\.1 (\d+)/)?.[1] ?? 0);
        socket.destroy();
        resolve({ status, body: data });
      }
    });
    socket.on('error', reject);
  });
}
