import type { Server as HttpServer, IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { parseSince } from '../config/validation.js';
import { MatchModel } from '../models/Match.js';
import { getBallsAfter, MatchNotFoundError, toBallResponse } from '../modules/matches/matchService.js';

export const REPLAY_BATCH_SIZE = 250;
const MAX_BUFFERED_BYTES = 1024 * 1024;

export type BallEvent = {
  type: 'ball';
  seq: number;
  ball: ReturnType<typeof toBallResponse>;
};

export type QueuedEvent =
  | { kind: 'ball'; event: BallEvent }
  | { kind: 'match'; payload: string };

export type ViewerConnection = {
  matchId: string;
  socket: WebSocket;
  since: number;
  replayDone: boolean;
  lastSentSeq: number;
  heldQueue: QueuedEvent[];
};

const viewersByMatch = new Map<string, Set<ViewerConnection>>();

function getViewers(matchId: string): Set<ViewerConnection> {
  let viewers = viewersByMatch.get(matchId);
  if (!viewers) {
    viewers = new Set();
    viewersByMatch.set(matchId, viewers);
  }
  return viewers;
}

export function activeViewerCount(matchId: string): number {
  return viewersByMatch.get(matchId)?.size ?? 0;
}

export function registerViewer(matchId: string, socket: WebSocket, since: number): ViewerConnection {
  const viewer: ViewerConnection = {
    matchId,
    socket,
    since,
    replayDone: false,
    lastSentSeq: since,
    heldQueue: [],
  };
  getViewers(matchId).add(viewer);
  return viewer;
}

export function unregisterViewer(viewer: ViewerConnection): void {
  const viewers = viewersByMatch.get(viewer.matchId);
  if (!viewers) {
    return;
  }
  viewers.delete(viewer);
  if (viewers.size === 0) {
    viewersByMatch.delete(viewer.matchId);
  }
}

function closeUnusableViewer(viewer: ViewerConnection): void {
  unregisterViewer(viewer);
  if (viewer.socket.readyState === WebSocket.OPEN) {
    viewer.socket.terminate();
  }
}

function sendEvent(viewer: ViewerConnection, event: BallEvent): void {
  const { socket } = viewer;
  if (socket.readyState !== WebSocket.OPEN) {
    unregisterViewer(viewer);
    return;
  }
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    closeUnusableViewer(viewer);
    return;
  }
  socket.send(JSON.stringify(event), (error) => {
    if (error) {
      closeUnusableViewer(viewer);
    }
  });
  viewer.lastSentSeq = Math.max(viewer.lastSentSeq, event.seq);
}

export function broadcastBall(matchId: string, event: BallEvent): void {
  const viewers = viewersByMatch.get(matchId);
  if (!viewers || viewers.size === 0) {
    return;
  }
  for (const viewer of [...viewers]) {
    if (!viewer.replayDone) {
      viewer.heldQueue.push({ kind: 'ball', event });
    } else if (event.seq > viewer.lastSentSeq) {
      sendEvent(viewer, event);
    }
  }
}

function sendMatchEvent(viewer: ViewerConnection, payload: string): void {
  const { socket } = viewer;
  if (socket.readyState !== WebSocket.OPEN) {
    unregisterViewer(viewer);
    return;
  }
  if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
    closeUnusableViewer(viewer);
    return;
  }
  socket.send(payload, (error) => {
    if (error) {
      closeUnusableViewer(viewer);
    }
  });
}

export function broadcastMatchEvent(matchId: string, event: Record<string, unknown>): void {
  const viewers = viewersByMatch.get(matchId);
  if (!viewers || viewers.size === 0) {
    return;
  }
  const payload = JSON.stringify(event);
  for (const viewer of [...viewers]) {
    if (!viewer.replayDone) {
      viewer.heldQueue.push({ kind: 'match', payload });
    } else {
      sendMatchEvent(viewer, payload);
    }
  }
}

export async function replayForViewer(viewer: ViewerConnection): Promise<void> {
  const { matchId, socket } = viewer;
  try {
    let cursor = viewer.since;
    while (socket.readyState === WebSocket.OPEN) {
      const batch = await getBallsAfter(matchId, cursor, REPLAY_BATCH_SIZE);
      for (const ball of batch) {
        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }
        if (ball.seq > viewer.lastSentSeq) {
          sendEvent(viewer, { type: 'ball', seq: ball.seq, ball: toBallResponse(ball) });
        }
        cursor = ball.seq;
      }
      if (batch.length < REPLAY_BATCH_SIZE) {
        break;
      }
    }

    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }

    while (socket.readyState === WebSocket.OPEN) {
      const queued = viewer.heldQueue;
      viewer.heldQueue = [];
      if (queued.length === 0) {
        break;
      }
      for (const item of queued) {
        if (socket.readyState !== WebSocket.OPEN) {
          return;
        }
        if (item.kind === 'ball') {
          if (item.event.seq > viewer.lastSentSeq) {
            sendEvent(viewer, item.event);
          }
        } else {
          sendMatchEvent(viewer, item.payload);
        }
      }
    }
    viewer.replayDone = true;
  } catch (error) {
    console.error(`Replay failed for ${matchId}:`, error instanceof Error ? error.message : error);
    socket.close(1011, 'Replay failed');
    unregisterViewer(viewer);
  }
}

export function closeAllViewers(terminateAfterMs = 250): void {
  for (const viewers of viewersByMatch.values()) {
    for (const viewer of [...viewers]) {
      const { socket } = viewer;
      socket.close(1001, 'Server shutting down');
      if (terminateAfterMs >= 0 && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING)) {
        const timer = setTimeout(() => {
          if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CLOSING) {
            socket.terminate();
          }
        }, terminateAfterMs);
        timer.unref();
      }
    }
  }
  viewersByMatch.clear();
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  404: 'Not Found',
  500: 'Internal Server Error',
};

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${STATUS_TEXT[status]}\r\n` +
      'Content-Type: application/json\r\n' +
      'Connection: close\r\n' +
      '\r\n' +
      JSON.stringify({ error: message }),
  );
  socket.destroy();
}

export function attachWebSocketServer(
  server: HttpServer,
  onViewerConnected: (matchId: string) => Promise<void>,
  onViewerDisconnected: (matchId: string) => void,
): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });

  server.on('upgrade', async (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(request.url ?? '', 'http://localhost');
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not found');
      return;
    }

    const matchId = url.searchParams.get('matchId');
    if (!matchId || !/^[A-Za-z0-9_-]+$/.test(matchId)) {
      rejectUpgrade(socket, 400, 'Invalid matchId parameter');
      return;
    }

    const since = parseSince(url.searchParams.get('since'));
    if (!since.ok) {
      rejectUpgrade(socket, 400, 'Invalid since parameter');
      return;
    }

    let exists;
    try {
      exists = await MatchModel.exists({ matchId });
    } catch {
      rejectUpgrade(socket, 500, 'Unable to validate match');
      return;
    }
    if (!exists) {
      rejectUpgrade(socket, 404, new MatchNotFoundError().message);
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      void handleConnection(ws, matchId, since.value, onViewerConnected, onViewerDisconnected);
    });
  });

  return wss;
}

async function handleConnection(
  ws: WebSocket,
  matchId: string,
  since: number,
  onViewerConnected: (matchId: string) => Promise<void>,
  onViewerDisconnected: (matchId: string) => void,
): Promise<void> {
  const viewer = registerViewer(matchId, ws, since);

  ws.on('message', () => {
    ws.close(1008, 'Read-only connection');
  });
  ws.on('error', () => {
    closeUnusableViewer(viewer);
  });
  ws.on('close', () => {
    unregisterViewer(viewer);
    onViewerDisconnected(matchId);
  });

  try {
    await onViewerConnected(matchId);
    await replayForViewer(viewer);
  } catch (error) {
    console.error(`Viewer setup failed for ${matchId}:`, error instanceof Error ? error.message : error);
    if (ws.readyState === WebSocket.OPEN) {
      ws.close(1011, 'Viewer setup failed');
    }
    unregisterViewer(viewer);
  }
}
