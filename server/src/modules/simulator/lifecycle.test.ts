import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { UserModel } from '../../models/User.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { seedDemoMatch } from '../matches/matchService.js';
import {
  GRACE_PERIOD_MS,
  handleViewerConnected,
  hasPendingGracePeriod,
  isSimulatorRunning,
  shutdownSimulators,
  startSimulator,
} from './simulator.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { activeViewerCount, closeAllViewers } from '../../websocket/registry.js';
import { connectViewer, startTestServer, waitForViewerCount } from '../../websocket/testHelpers.js';

async function waitForSeq(matchId: string, seq: number, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const match = await MatchModel.findOne({ matchId });
    if ((match?.lastSeq ?? 0) >= seq) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for seq ${seq}`);
}

describe('viewer-driven simulator lifecycle and admin integration', () => {
  let mongoServer: import('mongodb-memory-server').MongoMemoryServer;
  let testServer: Awaited<ReturnType<typeof startTestServer>>;

  beforeAll(async () => {
    mongoServer = await import('mongodb-memory-server').then(({ MongoMemoryServer }) => MongoMemoryServer.create());
    await connectToDatabase(mongoServer.getUri());
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
    await UserModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    closeAllViewers();
    shutdownSimulators();
    await new Promise((resolve) => setTimeout(resolve, 60));
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
    await UserModel.deleteMany({});
    if (testServer) {
      await testServer.close();
    }
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('starts the shared simulator on the first viewer with a 3-second first delivery', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();

    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    expect(isSimulatorRunning('demo')).toBe(true);
    expect(activeViewerCount('demo')).toBe(1);
    expect(hasPendingGracePeriod('demo')).toBe(false);
    expect(GRACE_PERIOD_MS).toBe(60000);

    const started = Date.now();
    const event = await viewer.waitFor((item) => item.type === 'ball', 5000);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2800);
    expect(event.seq).toBe(1);
  });

  it('shares one simulator across additional viewers without restarting or duplicating deliveries', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();

    await startSimulator('demo', 30);
    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    await handleViewerConnected('demo', 30);
    const viewerB = await connectViewer(testServer.port, 'matchId=demo');
    expect(activeViewerCount('demo')).toBe(2);
    expect(isSimulatorRunning('demo')).toBe(true);

    await Promise.all([
      viewerA.waitFor((item) => item.type === 'ball' && item.seq === 2),
      viewerB.waitFor((item) => item.type === 'ball' && item.seq === 2),
    ]);
    expect(viewerA.events.filter((item) => item.type === 'ball').map((item) => item.seq)).toEqual([1, 2]);
    expect(viewerB.events.filter((item) => item.type === 'ball').map((item) => item.seq)).toEqual([1, 2]);
    expect(await BallModel.countDocuments({ matchId: 'demo' })).toBe(2);
  });

  it('does not pause or start the grace timer when one of multiple viewers disconnects', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);
    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    const viewerB = await connectViewer(testServer.port, 'matchId=demo');

    viewerA.ws.close();
    await new Promise((resolve) => viewerA.ws.once('close', resolve));
    await waitForViewerCount('demo', 1);

    expect(hasPendingGracePeriod('demo')).toBe(false);
    expect(isSimulatorRunning('demo')).toBe(true);
    expect((await viewerB.waitFor((item) => item.seq === 1)).seq).toBe(1);
  });

  it('starts the 60-second grace timer when the last viewer disconnects', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);
    const viewer = await connectViewer(testServer.port, 'matchId=demo');

    viewer.ws.close();
    await new Promise((resolve) => viewer.ws.once('close', resolve));
    await waitForViewerCount('demo', 0);

    expect(isSimulatorRunning('demo')).toBe(true);
    expect(hasPendingGracePeriod('demo')).toBe(true);
  });

  it('cancels the pending grace timer when a viewer reconnects', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);
    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    viewerA.ws.close();
    await new Promise((resolve) => viewerA.ws.once('close', resolve));
    await waitForViewerCount('demo', 0);
    expect(hasPendingGracePeriod('demo')).toBe(true);

    const viewerB = await connectViewer(testServer.port, 'matchId=demo');
    expect(hasPendingGracePeriod('demo')).toBe(false);
    expect(isSimulatorRunning('demo')).toBe(true);
    expect(activeViewerCount('demo')).toBe(1);
  });

  it('pauses after the grace period expires with no viewers', async () => {
    await seedDemoMatch();
    testServer = await startTestServer({ graceMs: 80 });
    await startSimulator('demo', 30);
    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    await viewer.waitFor((item) => item.seq === 1);

    viewer.ws.close();
    await new Promise((resolve) => viewer.ws.once('close', resolve));
    await waitForViewerCount('demo', 0);

    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(isSimulatorRunning('demo')).toBe(false);
    expect(hasPendingGracePeriod('demo')).toBe(false);
    expect((await MatchModel.findOne({ matchId: 'demo' }))?.simulatorRunning).toBe(false);
  });

  it('resumes from persisted state after pause without resetting sequence, cycle or score', async () => {
    await seedDemoMatch();
    testServer = await startTestServer({ graceMs: 60 });
    await startSimulator('demo', 30);
    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    await waitForSeq('demo', 3);

    const before = await MatchModel.findOne({ matchId: 'demo' });
    viewerA.ws.close();
    await new Promise((resolve) => viewerA.ws.once('close', resolve));
    await waitForViewerCount('demo', 0);
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(isSimulatorRunning('demo')).toBe(false);

    const viewerB = await connectViewer(testServer.port, `matchId=demo&since=${before?.lastSeq}`);
    const resumed = await viewerB.waitFor((item) => Number(item.seq) > (before?.lastSeq ?? 0), 3000);
    expect(resumed.seq).toBe((before?.lastSeq ?? 0) + 1);
    const after = await MatchModel.findOne({ matchId: 'demo' });
    expect(after?.cycle).toBe(before?.cycle);
    expect(after?.currentInnings).toBe(before?.currentInnings);
    expect(after?.runs).toBeGreaterThanOrEqual(before?.runs ?? 0);
    expect(after?.lastSeq).toBeGreaterThanOrEqual(before?.lastSeq ?? 0);
  });

  it('counts multiple tabs independently even for the same viewer identity', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);
    const tab1 = await connectViewer(testServer.port, 'matchId=demo');
    const tab2 = await connectViewer(testServer.port, 'matchId=demo');
    const tab3 = await connectViewer(testServer.port, 'matchId=demo');
    expect(activeViewerCount('demo')).toBe(3);

    tab1.ws.close();
    await new Promise((resolve) => tab1.ws.once('close', resolve));
    await waitForViewerCount('demo', 2);
    expect(hasPendingGracePeriod('demo')).toBe(false);

    tab2.ws.close();
    await new Promise((resolve) => tab2.ws.once('close', resolve));
    await waitForViewerCount('demo', 1);

    tab3.ws.close();
    await new Promise((resolve) => tab3.ws.once('close', resolve));
    await waitForViewerCount('demo', 0);
    expect(hasPendingGracePeriod('demo')).toBe(true);
  });

  it('uses the same shared simulator for admin start, schedules grace with zero viewers, and cancels it on viewer connect', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    const admin = await UserModel.create({
      name: 'Admin',
      email: 'admin@example.com',
      passwordHash: await bcrypt.hash('admin-password', 10),
      role: 'admin',
    });
    const adminToken = jwt.sign({ role: 'admin' }, 'phase3-test-secret', {
      subject: String(admin._id),
      expiresIn: '7d',
    });
    const headers = { Authorization: `Bearer ${adminToken}` };
    const url = `http://127.0.0.1:${testServer.port}/api/matches/demo/simulate`;

    const first = await fetch(url, { method: 'POST', headers });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: 'running', matchId: 'demo' });
    expect(isSimulatorRunning('demo')).toBe(true);
    expect(activeViewerCount('demo')).toBe(0);
    expect(hasPendingGracePeriod('demo')).toBe(true);

    const second = await fetch(url, { method: 'POST', headers });
    expect(second.status).toBe(200);

    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    expect(hasPendingGracePeriod('demo')).toBe(false);
    expect(activeViewerCount('demo')).toBe(1);

    const firstBall = await viewer.waitFor((item) => item.type === 'ball', 5000);
    expect(firstBall.seq).toBe(1);
    expect(await BallModel.countDocuments({ matchId: 'demo' })).toBe(1);
    expect(await MatchModel.findOne({ matchId: 'demo' }).then((match) => match?.simulatorRunning)).toBe(true);
  });
});
