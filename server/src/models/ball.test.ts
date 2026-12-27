import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { disconnectFromDatabase } from '../config/db.js';
import { BallModel } from './Ball.js';

function validBall(seq: number, cycle = 1, innings = 1, over = 1) {
  return {
    matchId: 'demo',
    seq,
    cycle,
    innings,
    over,
    deliveryInOver: 1,
    legalBallNumber: 1,
    batter: 'India Batter 1',
    bowler: 'Australia Bowler 1',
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
  };
}

describe('Ball model', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const { connectToDatabase } = await import('../config/db.js');
    await connectToDatabase(mongoServer.getUri());
    await BallModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    await BallModel.deleteMany({});
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('creates a valid ball with defaults', async () => {
    const ball = await BallModel.create(validBall(1));
    expect(ball.seq).toBe(1);
    expect(ball.commentaryStatus).toBe('pending');
    expect(ball.commentaryAttempts).toBe(0);
    expect(ball.commentary).toBeNull();
    expect(ball.createdAt).toBeInstanceOf(Date);
  });

  it('requires matchId, seq, cycle, innings, over and deliveryInOver', async () => {
    const missingSeq = validBall(1);
    delete (missingSeq as Partial<typeof missingSeq>).seq;
    await expect(BallModel.create(missingSeq)).rejects.toThrow();
    await expect(BallModel.create({ ...validBall(1), batter: undefined })).rejects.toThrow();
    await expect(BallModel.create({ ...validBall(1), bowler: undefined })).rejects.toThrow();
  });

  it('rejects duplicate sequence numbers for the same match', async () => {
    await BallModel.create(validBall(1));
    await expect(BallModel.create(validBall(1))).rejects.toThrow();
  });

  it('supports strictly increasing sequence across innings and cycles', async () => {
    await BallModel.create(validBall(1, 1, 1, 20));
    await BallModel.create(validBall(2, 1, 2, 1));
    await BallModel.create(validBall(3, 2, 1, 1));

    const balls = await BallModel.find({ matchId: 'demo' }).sort({ seq: 1 });
    expect(balls.map((ball) => ball.seq)).toEqual([1, 2, 3]);
    expect(balls.map((ball) => `${ball.cycle}-${ball.innings}`)).toEqual(['1-1', '1-2', '2-1']);
  });

  it('creates the documented indexes', async () => {
    const indexes = BallModel.schema.indexes();
    expect(indexes).toEqual(
      expect.arrayContaining([
        [{ matchId: 1, seq: 1 }, expect.objectContaining({ unique: true })],
        [{ matchId: 1, cycle: 1, innings: 1, over: 1 }, expect.any(Object)],
        [{ matchId: 1, cycle: 1, innings: 1, batter: 1 }, expect.any(Object)],
      ]),
    );
  });
});
