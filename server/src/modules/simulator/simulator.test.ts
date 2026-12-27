import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { getMatchSnapshot, seedDemoMatch } from '../matches/matchService.js';
import { DELIVERY_INTERVAL_MS, isSimulatorRunning, shutdownSimulators, startSimulator, stopSimulator } from './simulator.js';

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for simulator condition');
}

describe('shared simulator', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await connectToDatabase(mongoServer.getUri());
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    await stopSimulator('demo');
    await new Promise((resolve) => setTimeout(resolve, 60));
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    shutdownSimulators();
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('uses a 3-second first delivery and 3-second interval by default', () => {
    expect(DELIVERY_INTERVAL_MS).toBe(3000);
  });

  it('starts once, produces deliveries on the interval, and stops cleanly', async () => {
    await seedDemoMatch();
    const firstStart = await startSimulator('demo', 40);
    const secondStart = await startSimulator('demo', 40);
    expect(firstStart).toBe(true);
    expect(secondStart).toBe(false);
    expect(isSimulatorRunning('demo')).toBe(true);

    const runningMatch = await MatchModel.findOne({ matchId: 'demo' });
    expect(runningMatch?.simulatorRunning).toBe(true);

    await waitFor(async () => (await MatchModel.findOne({ matchId: 'demo' }))?.lastSeq === 1);
    await waitFor(async () => (await MatchModel.findOne({ matchId: 'demo' }))?.lastSeq === 2);

    expect(await stopSimulator('demo')).toBe(true);
    expect(isSimulatorRunning('demo')).toBe(false);
    expect(await stopSimulator('demo')).toBe(false);

    const stoppedMatch = await MatchModel.findOne({ matchId: 'demo' });
    expect(stoppedMatch?.simulatorRunning).toBe(false);
    const atStop = stoppedMatch?.lastSeq ?? 0;
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect((await MatchModel.findOne({ matchId: 'demo' }))?.lastSeq).toBe(atStop);

    const balls = await BallModel.find({ matchId: 'demo' }).sort({ seq: 1 });
    expect(balls.map((ball) => ball.seq)).toEqual([1, 2]);
    expect(balls.every((ball) => ball.totalRuns === ball.runsOffBat + ball.extraRuns)).toBe(true);
  });

  it('pauses and reconciles from persisted balls if the snapshot update fails', async () => {
    await seedDemoMatch();
    const originalUpdateOne = MatchModel.updateOne.bind(MatchModel);
    const spy = vi.spyOn(MatchModel, 'updateOne');
    spy.mockImplementation(((...args: unknown[]) => {
      const update = args[1] as { $set?: Record<string, unknown> } | undefined;
      if (update?.$set && 'cycle' in update.$set) {
        spy.mockRestore();
        return Promise.reject(new Error('snapshot update failed'));
      }
      return originalUpdateOne(...(args as Parameters<typeof MatchModel.updateOne>));
    }) as never);

    expect(await startSimulator('demo', 40)).toBe(true);
    await waitFor(() => !isSimulatorRunning('demo'));

    const { snapshot } = await getMatchSnapshot('demo');
    const ball = await BallModel.findOne({ matchId: 'demo', seq: 1 });
    expect(ball).not.toBeNull();
    expect(snapshot.lastSeq).toBe(1);
    expect(snapshot.runs).toBe(ball?.totalRuns);
    expect(snapshot.simulatorRunning).toBe(false);
  });
});
