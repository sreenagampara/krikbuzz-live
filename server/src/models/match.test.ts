import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectFromDatabase } from '../config/db.js';
import { MatchModel } from './Match.js';

describe('Match model', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const { connectToDatabase } = await import('../config/db.js');
    await connectToDatabase(mongoServer.getUri());
    await MatchModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    await MatchModel.deleteMany({});
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('creates a valid match with defaults', async () => {
    const match = await MatchModel.create({ matchId: 'demo', teamA: 'India', teamB: 'Australia' });

    expect(match.matchId).toBe('demo');
    expect(match.status).toBe('scheduled');
    expect(match.currentInnings).toBe(1);
    expect(match.cycle).toBe(1);
    expect(match.runs).toBe(0);
    expect(match.wickets).toBe(0);
    expect(match.legalBalls).toBe(0);
    expect(match.lastSeq).toBe(0);
    expect(match.simulatorRunning).toBe(false);
    expect(match.createdAt).toBeInstanceOf(Date);
    expect(match.updatedAt).toBeInstanceOf(Date);
  });

  it('requires matchId and team names', async () => {
    await expect(MatchModel.create({ teamA: 'India', teamB: 'Australia' })).rejects.toThrow();
    await expect(MatchModel.create({ matchId: 'demo', teamB: 'Australia' })).rejects.toThrow();
    await expect(MatchModel.create({ matchId: 'demo', teamA: 'India' })).rejects.toThrow();
  });

  it('rejects invalid status and innings values', async () => {
    await expect(
      MatchModel.create({ matchId: 'demo', teamA: 'India', teamB: 'Australia', status: 'completed' as never }),
    ).rejects.toThrow();
    await expect(
      MatchModel.create({ matchId: 'demo', teamA: 'India', teamB: 'Australia', currentInnings: 3 }),
    ).rejects.toThrow();
  });

  it('enforces unique matchId and supports a higher cycle', async () => {
    await MatchModel.create({ matchId: 'demo', teamA: 'India', teamB: 'Australia', cycle: 2 });
    await expect(
      MatchModel.create({ matchId: 'demo', teamA: 'India', teamB: 'Australia', cycle: 3 }),
    ).rejects.toThrow();

    const found = await MatchModel.findOne({ matchId: 'demo' });
    expect(found?.cycle).toBe(2);
  });
});
