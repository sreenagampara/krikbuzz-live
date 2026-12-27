import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { disconnectFromDatabase } from '../../config/db.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { UserModel } from '../../models/User.js';
import { signup } from '../auth/auth.service.js';
import { isSimulatorRunning, stopSimulator } from '../simulator/simulator.js';
import { generateDelivery } from './delivery.js';
import {
  commitDelivery,
  getMatchSnapshot,
  reconstructMatch,
  seedDemoMatch,
} from './matchService.js';
import { deriveMatchSnapshot } from './scoring.js';

const app = createApp('http://localhost:5173', 'phase2-test-secret');

function normalDraft(runsOffBat = 1) {
  return {
    cycle: 1,
    innings: 1,
    over: 1,
    deliveryInOver: 1,
    legalBallNumber: 1,
    batter: 'India Batter 1',
    bowler: 'Australia Bowler 1',
    runsOffBat,
    extraType: null,
    extraRuns: 0,
    totalRuns: runsOffBat,
    isLegal: true,
    isWicket: false,
    wicketType: null,
    playerOut: null,
    isBoundary: runsOffBat === 4 || runsOffBat === 6,
    countsAsBowlerWicket: false,
  };
}

describe('Phase 2 match APIs and persistence', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const { connectToDatabase } = await import('../../config/db.js');
    await connectToDatabase(mongoServer.getUri());
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    await stopSimulator('demo');
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
    await UserModel.deleteMany({});
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('seeds the demo match and lists matches', async () => {
    await seedDemoMatch();
    const response = await request(app).get('/api/matches');

    expect(response.status).toBe(200);
    expect(response.body.matches).toEqual([
      { id: 'demo', teamA: 'India', teamB: 'Australia', status: 'scheduled' },
    ]);
  });

  it('returns the match snapshot with derived state', async () => {
    await seedDemoMatch();
    await commitDelivery('demo', normalDraft(4));

    const response = await request(app).get('/api/matches/demo');
    expect(response.status).toBe(200);
    expect(response.body.match).toMatchObject({
      id: 'demo',
      status: 'live',
      cycle: 1,
      currentInnings: 1,
      runs: 4,
      wickets: 0,
      legalBalls: 1,
      overs: '0.1',
      runRate: 24,
      lastSeq: 1,
      predictionOpenOver: 2,
      simulatorRunning: false,
    });
  });

  it('returns 404 for an unknown match', async () => {
    const match = await request(app).get('/api/matches/unknown');
    const balls = await request(app).get('/api/matches/unknown/balls');
    expect(match.status).toBe(404);
    expect(match.body).toEqual({ error: 'Match not found' });
    expect(balls.status).toBe(404);
  });

  it('persists deliveries atomically and updates the snapshot consistently', async () => {
    const match = await seedDemoMatch();
    const first = await commitDelivery('demo', normalDraft(4));
    const second = await commitDelivery('demo', {
      ...normalDraft(0),
      extraType: 'wide',
      extraRuns: 1,
      totalRuns: 1,
      isLegal: false,
      legalBallNumber: null,
      deliveryInOver: 2,
    });

    expect(first.ball.seq).toBe(1);
    expect(second.ball.seq).toBe(2);
    expect(second.snapshot.runs).toBe(5);
    expect(second.snapshot.legalBalls).toBe(1);

    const storedMatch = await MatchModel.findOne({ matchId: match.matchId });
    expect(storedMatch?.lastSeq).toBe(2);
    expect(storedMatch?.runs).toBe(5);
    expect(storedMatch?.legalBalls).toBe(1);
  });

  it('returns balls in ascending sequence order and honours the since cursor', async () => {
    await seedDemoMatch();
    await commitDelivery('demo', normalDraft(1));
    await commitDelivery('demo', normalDraft(2));
    await commitDelivery('demo', normalDraft(3));

    const all = await request(app).get('/api/matches/demo/balls');
    expect(all.status).toBe(200);
    expect(all.body.balls.map((ball: { seq: number }) => ball.seq)).toEqual([1, 2, 3]);
    expect(all.body.balls[0].commentaryStatus).toBe('pending');
    expect(all.body.balls[0].createdAt).toBeDefined();

    const later = await request(app).get('/api/matches/demo/balls?since=1');
    expect(later.status).toBe(200);
    expect(later.body.balls.map((ball: { seq: number }) => ball.seq)).toEqual([2, 3]);
  });

  it('rejects invalid since parameters', async () => {
    await seedDemoMatch();
    for (const query of ['since=-1', 'since=abc', 'since=1.5', 'since=']) {
      const response = await request(app).get(`/api/matches/demo/balls?${query}`);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ error: 'Invalid since parameter' });
    }
  });

  it('protects the admin simulate route and starts one shared simulator idempotently', async () => {
    await seedDemoMatch();
    const fan = await signup({ name: 'Fan', email: 'fan@example.com', password: 'fan-password' }, 'phase2-test-secret');
    const admin = await UserModel.create({
      name: 'Admin',
      email: 'admin@example.com',
      passwordHash: await bcrypt.hash('admin-password', 10),
      role: 'admin',
    });
    const adminToken = jwt.sign({ role: 'admin' }, 'phase2-test-secret', {
      subject: String(admin._id),
      expiresIn: '7d',
    });

    const anonymous = await request(app).post('/api/matches/demo/simulate');
    expect(anonymous.status).toBe(401);

    const fanAttempt = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${fan.token}`);
    expect(fanAttempt.status).toBe(403);

    const first = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'running', matchId: 'demo' });
    expect(isSimulatorRunning('demo')).toBe(true);

    const running = await request(app).get('/api/matches/demo');
    expect(running.body.match.simulatorRunning).toBe(true);

    const second = await request(app)
      .post('/api/matches/demo/simulate')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ status: 'running', matchId: 'demo' });

    const unknown = await request(app)
      .post('/api/matches/unknown/simulate')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'Match not found' });
  });

  it('generates valid deliveries and reconstructs state after a stale snapshot', async () => {
    const match = await seedDemoMatch();
    let snapshot = (await getMatchSnapshot('demo')).snapshot;

    for (let i = 0; i < 8; i += 1) {
      const draft = generateDelivery(snapshot, match.teamA, match.teamB, () => 0.5 + (i % 3) * 0.05);
      expect(draft.totalRuns).toBe(draft.runsOffBat + draft.extraRuns);
      expect(draft.isLegal).toBe(!(draft.extraType === 'wide' || draft.extraType === 'no-ball'));
      expect(draft.countsAsBowlerWicket).toBe(
        draft.isWicket && ['bowled', 'caught', 'lbw', 'stumped', 'hit_wicket'].includes(draft.wicketType ?? ''),
      );
      const committed = await commitDelivery('demo', draft);
      snapshot = committed.snapshot;
    }

    await MatchModel.updateOne(
      { matchId: 'demo' },
      { $set: { cycle: 9, currentInnings: 2, runs: 999, wickets: 9, legalBalls: 100, simulatorRunning: true } },
    );

    const reconstructed = await reconstructMatch('demo');
    const balls = await BallModel.find({ matchId: 'demo' }).sort({ seq: 1 }).lean();
    const expected = deriveMatchSnapshot(balls as never[], { lastSeq: match.lastSeq, status: 'live' });

    expect(reconstructed.cycle).toBe(expected.cycle);
    expect(reconstructed.currentInnings).toBe(expected.currentInnings);
    expect(reconstructed.runs).toBe(expected.runs);
    expect(reconstructed.legalBalls).toBe(expected.legalBalls);
    expect(reconstructed.lastSeq).toBe(8);
    expect(reconstructed.simulatorRunning).toBe(false);
  });
});
