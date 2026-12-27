import { createServer } from 'node:http';
import { connectToDatabase, disconnectFromDatabase } from './config/db.js';
import { createApp } from './app.js';
import { getEnv } from './config/env.js';
import { reconstructMatch, seedDemoMatch } from './modules/matches/matchService.js';
import { recoverPendingCommentary } from './modules/ai/commentary.js';
import { handleViewerConnected, handleViewerDisconnected, shutdownSimulators } from './modules/simulator/simulator.js';
import { attachWebSocketServer, closeAllViewers } from './websocket/registry.js';

async function main() {
  const { port, mongoUri, clientOrigin, jwtSecret } = getEnv();

  try {
    await connectToDatabase(mongoUri);
    console.log('MongoDB connection succeeded');
  } catch (error) {
    console.error('MongoDB connection failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  }

  try {
    const demo = await seedDemoMatch();
    const snapshot = await reconstructMatch(demo.matchId);
    console.log(`Demo match ready: cycle ${snapshot.cycle}, innings ${snapshot.currentInnings}, lastSeq ${snapshot.lastSeq}`);
    const recovered = await recoverPendingCommentary(demo.matchId);
    if (recovered > 0) {
      console.log(`Queued commentary recovery for ${recovered} pending ball(s)`);
    }
  } catch (error) {
    console.error('Demo match initialization failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  }

  const app = createApp(clientOrigin, jwtSecret);
  const server = createServer(app);
  const wss = attachWebSocketServer(server, handleViewerConnected, handleViewerDisconnected);

  server.listen(port, () => {
    console.log(`Backend listening on port ${port}`);
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    closeAllViewers();
    shutdownSimulators();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await disconnectFromDatabase();
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown();
  });
  process.on('SIGTERM', () => {
    void shutdown();
  });
}

main();
