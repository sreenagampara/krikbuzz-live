import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectToDatabase, disconnectFromDatabase } from '../config/db.js';
import { BallModel } from '../models/Ball.js';
import { MatchModel } from '../models/Match.js';
import { normalDraft } from '../modules/matches/testFixtures.js';
import { commitDelivery, seedDemoMatch } from '../modules/matches/matchService.js';
import { isSimulatorRunning, shutdownSimulators, startSimulator } from '../modules/simulator/simulator.js';
import { activeViewerCount, broadcastBall, broadcastMatchEvent, closeAllViewers, registerViewer, replayForViewer } from './registry.js';
import { connectViewer, rejectUpgrade, startTestServer, waitForViewerCount } from './testHelpers.js';

describe('WebSocket, broadcasting and replay', () => {
  let mongoServer: import('mongodb-memory-server').MongoMemoryServer;
  let testServer: Awaited<ReturnType<typeof startTestServer>>;

  beforeAll(async () => {
    mongoServer = await import('mongodb-memory-server').then(({ MongoMemoryServer }) => MongoMemoryServer.create());
    await connectToDatabase(mongoServer.getUri());
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    closeAllViewers();
    shutdownSimulators();
    await new Promise((resolve) => setTimeout(resolve, 60));
    vi.restoreAllMocks();
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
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

  it('rejects invalid matchId, unknown matches and malformed since parameters', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    const { port } = testServer;

    expect((await rejectUpgrade(port, 'matchId=bad!')).status).toBe(400);
    expect((await rejectUpgrade(port, '')).status).toBe(400);
    expect((await rejectUpgrade(port, 'matchId=demo&since=-1')).status).toBe(400);
    expect((await rejectUpgrade(port, 'matchId=demo&since=abc')).status).toBe(400);
    expect((await rejectUpgrade(port, 'matchId=missing')).status).toBe(404);
    expect((await rejectUpgrade(port, 'matchId=demo&since=1.5')).status).toBe(400);
  });

  it('accepts a public connection with missing since and broadcasts the full documented ball contract', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);

    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    const event = await viewer.waitFor((item) => item.type === 'ball');

    expect(event.type).toBe('ball');
    expect(event.seq).toBe(1);
    const ball = event.ball as Record<string, unknown>;
    expect(ball).toMatchObject({
      cycle: 1,
      innings: 1,
      over: 1,
      deliveryInOver: 1,
      isBoundary: expect.any(Boolean),
      countsAsBowlerWicket: expect.any(Boolean),
      commentary: null,
      commentaryStatus: 'pending',
    });
    expect(typeof ball.batter).toBe('string');
    expect(typeof ball.bowler).toBe('string');
    expect(typeof ball.totalRuns).toBe('number');
    expect(await BallModel.countDocuments({ matchId: 'demo', seq: 1 })).toBe(1);
  });

  it('broadcasts the same persisted delivery to multiple simultaneous viewers in order', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);

    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    const viewerB = await connectViewer(testServer.port, 'matchId=demo');
    expect(activeViewerCount('demo')).toBe(2);

    const [firstA, firstB, secondA, secondB] = await Promise.all([
      viewerA.waitFor((item) => item.seq === 1),
      viewerB.waitFor((item) => item.seq === 1),
      viewerA.waitFor((item) => item.seq === 2),
      viewerB.waitFor((item) => item.seq === 2),
    ]);

    expect(firstA).toEqual(firstB);
    expect(secondA).toEqual(secondB);
    expect(Number(firstA.seq)).toBeLessThan(Number(secondA.seq));
    expect((await BallModel.find({ matchId: 'demo' }).sort({ seq: 1 })).map((ball) => ball.seq)).toEqual([1, 2]);
  });

  it('closes clients that send messages and never allows WebSocket writes', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();

    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    viewer.ws.send(JSON.stringify({ type: 'ball', seq: 1, runs: 100 }));

    const closeCode = await new Promise<number>((resolve) => {
      viewer.ws.once('close', (code) => resolve(code));
    });
    expect(closeCode).toBe(1008);
    expect(await BallModel.countDocuments({ matchId: 'demo' })).toBe(0);
    expect((await MatchModel.findOne({ matchId: 'demo' }))?.lastSeq).toBe(0);
    expect(activeViewerCount('demo')).toBe(0);
  });

  it('continues broadcasting to remaining viewers when one viewer disconnects', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);

    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    const viewerB = await connectViewer(testServer.port, 'matchId=demo');
    await Promise.all([
      viewerA.waitFor((item) => item.seq === 1),
      viewerB.waitFor((item) => item.seq === 1),
    ]);

    viewerA.ws.close();
    await new Promise((resolve) => viewerA.ws.once('close', resolve));
    await waitForViewerCount('demo', 1);

    const second = await viewerB.waitFor((item) => item.seq === 2);
    expect(second.seq).toBe(2);
    expect(viewerA.events.map((item) => item.seq)).toEqual([1]);
  });

  it('never broadcasts a ball whose Ball insert fails', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);

    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    const spy = vi.spyOn(BallModel, 'create');
    spy.mockImplementation((() => Promise.reject(new Error('insert failed'))) as never);

    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(viewer.events).toEqual([]);
    expect(await BallModel.countDocuments({ matchId: 'demo' })).toBe(0);
    expect(isSimulatorRunning('demo')).toBe(false);
    expect(activeViewerCount('demo')).toBe(1);
  });

  it('only broadcasts persisted balls that match their stored document', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    await startSimulator('demo', 30);
    const viewer = await connectViewer(testServer.port, 'matchId=demo');
    await viewer.waitFor((item) => item.type === 'ball' && item.seq === 3);

    const ballEvents = viewer.events.filter((item) => item.type === 'ball');
    const stored = await BallModel.find({ matchId: 'demo' }).sort({ seq: 1 });
    expect(ballEvents.map((item) => item.seq)).toEqual([1, 2, 3]);
    for (let i = 0; i < 3; i += 1) {
      const eventBall = ballEvents[i].ball as Record<string, unknown>;
      expect(eventBall.totalRuns).toBe(stored[i].totalRuns);
      expect(eventBall.batter).toBe(stored[i].batter);
      expect(eventBall.bowler).toBe(stored[i].bowler);
      expect(eventBall.commentaryStatus).toBe('pending');
      expect(['pending', 'ready', 'failed']).toContain(stored[i].commentaryStatus);
    }
  });

  it('replays all missed balls in ascending order with no duplicates', async () => {
    await seedDemoMatch();
    for (let i = 1; i <= 5; i += 1) {
      await commitDelivery('demo', normalDraft(i));
    }
    testServer = await startTestServer();

    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=2');
    const events = await viewer.waitForCount(3);
    expect(events.map((item) => item.seq)).toEqual([3, 4, 5]);
    expect(new Set(events.map((item) => item.seq)).size).toBe(3);
    expect((events[0].ball as Record<string, unknown>).commentaryStatus).toBe('pending');
  });

  it('handles empty replay history without sending stale balls', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=0');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(viewer.events).toEqual([]);
  });

  it('replays more than one 250-ball batch without truncation', async () => {
    await seedDemoMatch();
    const balls = Array.from({ length: 520 }, (_, index) => ({
      ...normalDraft(1),
      matchId: 'demo',
      seq: index + 1,
      cycle: 1,
      innings: 1,
      over: Math.floor(index / 6) + 1,
      deliveryInOver: (index % 6) + 1,
      legalBallNumber: (index % 120) + 1,
    }));
    await BallModel.insertMany(balls);
    await MatchModel.updateOne({ matchId: 'demo' }, { $set: { lastSeq: 520, status: 'live', runs: 520, legalBalls: 520 } });
    testServer = await startTestServer();

    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=0');
    const events = await viewer.waitForCount(520, 10000);
    expect(events.map((item) => item.seq)).toEqual(Array.from({ length: 520 }, (_, index) => index + 1));
  });

  it('does not miss or duplicate deliveries when new balls arrive during replay', async () => {
    await seedDemoMatch();
    const initial = Array.from({ length: 300 }, (_, index) => ({
      ...normalDraft(1),
      matchId: 'demo',
      seq: index + 1,
      cycle: 1,
      innings: 1,
      over: Math.floor(index / 6) + 1,
      deliveryInOver: (index % 6) + 1,
      legalBallNumber: (index % 120) + 1,
    }));
    await BallModel.insertMany(initial);
    await MatchModel.updateOne({ matchId: 'demo' }, { $set: { lastSeq: 300, status: 'live', runs: 300, legalBalls: 300 } });
    testServer = await startTestServer();
    await startSimulator('demo', 12);

    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=0');
    await viewer.waitFor((item) => item.seq === 310, 10000);
    await new Promise((resolve) => setTimeout(resolve, 60));

    const seqs = viewer.events
      .filter((item) => item.type === 'ball')
      .map((item) => Number(item.seq));
    expect(seqs[0]).toBe(1);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    for (let seq = 1; seq <= 310; seq += 1) {
      expect(seqs).toContain(seq);
    }
    expect((await BallModel.countDocuments({ matchId: 'demo' }))).toBeGreaterThanOrEqual(310);
  });

  it('transitions cleanly from replay to live broadcasting', async () => {
    await seedDemoMatch();
    await commitDelivery('demo', normalDraft(4));
    await commitDelivery('demo', normalDraft(6));
    testServer = await startTestServer();
    await startSimulator('demo', 30);

    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=1');
    const replayed = await viewer.waitFor((item) => item.seq === 2);
    expect(replayed.ball).toBeDefined();

    const live = await viewer.waitFor((item) => item.seq === 3, 3000);
    expect(live.type).toBe('ball');
    expect(viewer.events.map((item) => item.seq)).toEqual([2, 3]);
  });

  it('preserves chronological ordering of interleaved ball and prediction events during replay flush', async () => {
    await seedDemoMatch();
    await commitDelivery('demo', normalDraft(1));
    await commitDelivery('demo', normalDraft(2));
    testServer = await startTestServer();

    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=0');
    // Manually register a second raw viewer still in replay mode to test FIFO queue flush directly.
    const sent: string[] = [];
    const fakeSocket = {
      readyState: 1,
      bufferedAmount: 0,
      send: (payload: string, cb?: (err?: Error) => void) => {
        sent.push(payload);
        cb?.();
      },
      close: () => {},
      terminate: () => {},
    } as unknown as import('ws').WebSocket;

    const heldViewer = registerViewer('demo', fakeSocket, 0);
    broadcastBall('demo', {
      type: 'ball',
      seq: 3,
      ball: {
        seq: 3,
        cycle: 1,
        innings: 1,
        over: 1,
        deliveryInOver: 3,
        legalBallNumber: 3,
        batter: 'A',
        bowler: 'B',
        runsOffBat: 1,
        extraType: null,
        extraRuns: 0,
        totalRuns: 1,
        isLegal: true,
        isWicket: false,
        wicketType: null,
        playerOut: null,
        isBoundary: false,
        countsAsBowlerWicket: false,
        commentary: null,
        commentaryStatus: 'pending',
        createdAt: new Date(),
      },
    });
    broadcastMatchEvent('demo', { type: 'prediction:locked', cycle: 1, innings: 1, over: 1 });
    broadcastBall('demo', {
      type: 'ball',
      seq: 4,
      ball: {
        seq: 4,
        cycle: 1,
        innings: 1,
        over: 1,
        deliveryInOver: 4,
        legalBallNumber: 4,
        batter: 'A',
        bowler: 'B',
        runsOffBat: 4,
        extraType: null,
        extraRuns: 0,
        totalRuns: 4,
        isLegal: true,
        isWicket: false,
        wicketType: null,
        playerOut: null,
        isBoundary: true,
        countsAsBowlerWicket: false,
        commentary: null,
        commentaryStatus: 'pending',
        createdAt: new Date(),
      },
    });
    broadcastMatchEvent('demo', { type: 'prediction:opened', cycle: 1, innings: 1, over: 2 });

    await replayForViewer(heldViewer);
    const parsed = sent.map((item) => JSON.parse(item) as { type: string; seq?: number; over?: number });
    expect(parsed.map((item) => (item.type === 'ball' ? `ball:${item.seq}` : `${item.type}:${item.over}`))).toEqual([
      'ball:1',
      'ball:2',
      'ball:3',
      'prediction:locked:1',
      'ball:4',
      'prediction:opened:2',
    ]);

    expect(viewer.events.length).toBeGreaterThanOrEqual(0);
  });

  it('delivers prediction events to multiple connected viewers in the same order', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    const viewerA = await connectViewer(testServer.port, 'matchId=demo');
    const viewerB = await connectViewer(testServer.port, 'matchId=demo');

    broadcastMatchEvent('demo', { type: 'prediction:opened', cycle: 1, innings: 1, over: 1 });
    broadcastMatchEvent('demo', { type: 'prediction:locked', cycle: 1, innings: 1, over: 1 });

    await Promise.all([
      viewerA.waitFor((item) => item.type === 'prediction:locked'),
      viewerB.waitFor((item) => item.type === 'prediction:locked'),
    ]);

    expect(viewerA.events.map((item) => item.type)).toEqual(['prediction:opened', 'prediction:locked']);
    expect(viewerB.events.map((item) => item.type)).toEqual(['prediction:opened', 'prediction:locked']);
  });

  it('terminates and unregisters a viewer when sending a terminal event fails', () => {
    const terminate = vi.fn();
    const fakeSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: (_payload: string, cb?: (err?: Error) => void) => {
        cb?.(new Error('socket write failed'));
      },
      close: vi.fn(),
      terminate,
    } as unknown as WebSocket;

    const viewer = registerViewer('demo', fakeSocket, 0);
    viewer.replayDone = true;
    expect(activeViewerCount('demo')).toBe(1);
    broadcastMatchEvent('demo', {
      type: 'commentary',
      seq: 1,
      commentary: null,
      commentaryStatus: 'failed',
    });
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(activeViewerCount('demo')).toBe(0);
  });

  it('lets a reconnecting client receive current MongoDB commentary statuses', async () => {
    await seedDemoMatch();
    testServer = await startTestServer();
    const { ball } = await commitDelivery('demo', normalDraft(4));
    await BallModel.updateOne(
      { _id: ball._id },
      { $set: { commentary: null, commentaryStatus: 'failed' } },
    );

    const firstViewer = await connectViewer(testServer.port, 'matchId=demo&since=0');
    const initial = await firstViewer.waitFor((item) => item.type === 'ball' && item.seq === ball.seq);
    expect((initial.ball as Record<string, unknown>).commentaryStatus).toBe('failed');

    firstViewer.ws.terminate();
    await waitForViewerCount('demo', 0);

    const reconnected = await connectViewer(testServer.port, 'matchId=demo&since=0');
    const replayed = await reconnected.waitFor((item) => item.type === 'ball' && item.seq === ball.seq);
    expect((replayed.ball as Record<string, unknown>).commentaryStatus).toBe('failed');
  });

  it('terminates an unresponsive viewer during shutdown after a short grace', async () => {
    const terminate = vi.fn();
    const fakeSocket = {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate,
    } as unknown as WebSocket;

    registerViewer('demo', fakeSocket, 0);
    expect(activeViewerCount('demo')).toBe(1);
    closeAllViewers(10);
    expect(fakeSocket.close).toHaveBeenCalledWith(1001, 'Server shutting down');
    expect(activeViewerCount('demo')).toBe(0);
    await vi.waitFor(() => expect(terminate).toHaveBeenCalledTimes(1), { timeout: 1_000 });
  });
});
