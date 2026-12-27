import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import request from 'supertest';
import { createApp } from '../../app.js';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { PredictionModel } from '../../models/Prediction.js';
import { UserModel } from '../../models/User.js';
import { commitDelivery, getMatchSnapshot, reconstructMatch, seedDemoMatch } from '../matches/matchService.js';
import type { DeliveryDraft } from '../matches/delivery.js';
import { shutdownSimulators, startSimulator, stopSimulator } from '../simulator/simulator.js';
import { closeAllViewers } from '../../websocket/registry.js';
import { connectViewer, startTestServer } from '../../websocket/testHelpers.js';
import type { PredictionEvent } from './predictionService.js';
import { getRunsBucket } from './scoring.js';

const JWT_SECRET = 'phase4-test-secret';
const app = createApp('http://localhost:5173', JWT_SECRET);

type BallSpec = {
  runsOffBat?: number;
  extraType?: 'wide' | 'no-ball' | 'bye' | 'leg-bye' | null;
  extraRuns?: number;
  isWicket?: boolean;
};

let emailSequence = 0;

async function createFan(name: string): Promise<{ id: string; token: string; name: string }> {
  emailSequence += 1;
  const response = await request(app)
    .post('/api/auth/signup')
    .send({ name, email: `fan${emailSequence}@example.com`, password: 'password123' });
  expect(response.status).toBe(201);
  return { id: response.body.user.id, token: response.body.token, name };
}

async function createAdminToken(): Promise<string> {
  emailSequence += 1;
  const passwordHash = await bcrypt.hash('adminpass123', 10);
  await UserModel.create({
    name: 'Match Admin',
    email: `admin${emailSequence}@example.com`,
    passwordHash,
    role: 'admin',
  });
  const response = await request(app)
    .post('/api/auth/login')
    .send({ email: `admin${emailSequence}@example.com`, password: 'adminpass123' });
  expect(response.status).toBe(200);
  return response.body.token;
}

function postPrediction(token: string, body: object, matchId = 'demo') {
  return request(app)
    .post(`/api/matches/${matchId}/predictions`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);
}

async function commitBalls(matchId: string, specs: BallSpec[]): Promise<PredictionEvent[][]> {
  const eventLists: PredictionEvent[][] = [];
  for (const spec of specs) {
    const { snapshot } = await getMatchSnapshot(matchId);
    const isLegal = spec.extraType !== 'wide' && spec.extraType !== 'no-ball';
    const runsOffBat = spec.runsOffBat ?? 0;
    const extraRuns = spec.extraRuns ?? 0;
    const draft: DeliveryDraft = {
      cycle: snapshot.cycle,
      innings: snapshot.currentInnings,
      over: Math.floor(snapshot.legalBalls / 6) + 1,
      deliveryInOver: snapshot.deliveryInOver + 1,
      legalBallNumber: isLegal ? snapshot.legalBalls + 1 : null,
      batter: 'India Batter 1',
      bowler: 'Australia Bowler 1',
      runsOffBat,
      extraType: spec.extraType ?? null,
      extraRuns,
      totalRuns: runsOffBat + extraRuns,
      isLegal,
      isWicket: spec.isWicket ?? false,
      wicketType: spec.isWicket ? 'bowled' : null,
      playerOut: spec.isWicket ? 'India Batter 1' : null,
      isBoundary: runsOffBat === 4 || runsOffBat === 6,
      countsAsBowlerWicket: spec.isWicket ?? false,
    };
    const { predictionEvents } = await commitDelivery(matchId, draft);
    eventLists.push(predictionEvents);
  }
  return eventLists;
}

function legalBalls(totalRuns: number, count = 6, wickets = 0): BallSpec[] {
  const specs: BallSpec[] = [];
  let remaining = totalRuns;
  for (let i = 0; i < count; i += 1) {
    const runs = i === count - 1 ? remaining : Math.min(remaining, 4);
    remaining -= runs;
    specs.push({ runsOffBat: runs, isWicket: i >= count - wickets });
  }
  return specs;
}

describe('Phase 4 predictions, locking, scoring and leaderboard', () => {
  let mongoServer: import('mongodb-memory-server').MongoMemoryServer;
  let testServer: Awaited<ReturnType<typeof startTestServer>> | undefined;

  beforeAll(async () => {
    mongoServer = await import('mongodb-memory-server').then(({ MongoMemoryServer }) => MongoMemoryServer.create());
    await connectToDatabase(mongoServer.getUri());
    await UserModel.syncIndexes();
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
    await PredictionModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    closeAllViewers();
    shutdownSimulators();
    await new Promise((resolve) => setTimeout(resolve, 40));
    vi.restoreAllMocks();
    await PredictionModel.deleteMany({});
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
    await UserModel.deleteMany({});
    if (testServer) {
      await testServer.close();
      testServer = undefined;
    }
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('enforces one prediction per user per match, cycle, innings and over with a unique index', async () => {
    const fan = await createFan('Index Fan');
    const duplicate = {
      matchId: 'demo',
      userId: fan.id,
      cycle: 1,
      innings: 1,
      over: 1,
      bucket: '0-5' as const,
    };
    await PredictionModel.create(duplicate);
    await expect(PredictionModel.create({ ...duplicate, bucket: '11+' as const })).rejects.toMatchObject({ code: 11000 });
    await PredictionModel.create({ ...duplicate, cycle: 2 });
    expect(await PredictionModel.countDocuments({ matchId: 'demo' })).toBe(2);
    const indexes = PredictionModel.schema.indexes();
    expect(indexes).toContainEqual([
      { matchId: 1, cycle: 1, innings: 1, over: 1, userId: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(indexes).toContainEqual([{ matchId: 1, userId: 1 }, expect.any(Object)]);
  });

  it('submits one prediction for the open over and derives all keys from server state', async () => {
    await seedDemoMatch();
    const fan = await createFan('Open Over Fan');
    const response = await postPrediction(fan.token, { bucket: '6-10' });

    expect(response.status).toBe(201);
    expect(response.body.prediction).toEqual({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      bucket: '6-10',
      points: 0,
      status: 'submitted',
    });
    const stored = await PredictionModel.findOne({ matchId: 'demo' });
    expect(String(stored?.userId)).toBe(fan.id);
    expect(stored?.status).toBe('submitted');
    expect(stored?.points).toBe(0);
    expect(stored?.scoredAt).toBeNull();
  });

  it('rejects unauthenticated, admin and invalid prediction requests', async () => {
    await seedDemoMatch();
    const fan = await createFan('Validation Fan');
    const adminToken = await createAdminToken();

    expect((await request(app).post('/api/matches/demo/predictions').send({ bucket: '0-5' })).status).toBe(401);
    expect((await postPrediction('invalid-token', { bucket: '0-5' })).status).toBe(401);
    expect((await postPrediction(adminToken, { bucket: '0-5' })).status).toBe(403);
    expect((await postPrediction(fan.token, { bucket: '12' })).status).toBe(400);
    expect((await postPrediction(fan.token, {})).status).toBe(400);
    expect((await postPrediction(fan.token, { bucket: '0-5', userId: fan.id })).status).toBe(400);
    expect((await postPrediction(fan.token, { bucket: '0-5' }, 'missing')).status).toBe(404);
    expect(await PredictionModel.countDocuments({})).toBe(0);
  });

  it('rejects duplicate predictions for the same fan and over, including concurrent requests', async () => {
    await seedDemoMatch();
    const fan = await createFan('Duplicate Fan');

    const first = await postPrediction(fan.token, { bucket: '0-5' });
    expect(first.status).toBe(201);
    const second = await postPrediction(fan.token, { bucket: '11+' });
    expect(second.status).toBe(409);

    const fanTwo = await createFan('Concurrent Fan');
    const [a, b] = await Promise.all([
      postPrediction(fanTwo.token, { bucket: '0-5' }),
      postPrediction(fanTwo.token, { bucket: '6-10' }),
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await PredictionModel.countDocuments({ userId: fanTwo.id })).toBe(1);
  });

  it('locks an over on its first committed delivery and opens the next over', async () => {
    await seedDemoMatch();
    const fan = await createFan('Lock Fan');
    expect((await postPrediction(fan.token, { bucket: '0-5' })).status).toBe(201);

    const [firstEvents] = await commitBalls('demo', [{ runsOffBat: 1 }]);
    expect(firstEvents).toContainEqual({ type: 'prediction:locked', cycle: 1, innings: 1, over: 1 });
    expect(firstEvents).toContainEqual({ type: 'prediction:opened', cycle: 1, innings: 1, over: 2 });

    const afterLock = await postPrediction(fan.token, { bucket: '0-5' });
    expect(afterLock.status).toBe(201);
    expect(afterLock.body.prediction.over).toBe(2);
    expect(await PredictionModel.countDocuments({ over: 1 })).toBe(1);
  });

  it('does not lock predictions when Ball insert fails', async () => {
    await seedDemoMatch();
    const fan = await createFan('Failed Insert Fan');
    expect((await postPrediction(fan.token, { bucket: '0-5' })).status).toBe(201);

    vi.spyOn(BallModel, 'create').mockRejectedValueOnce(new Error('insert failed'));
    await expect(commitBalls('demo', [{ runsOffBat: 1 }])).rejects.toThrow('insert failed');
    expect((await PredictionModel.findOne({ over: 1 }))?.status).toBe('submitted');
    expect((await postPrediction(fan.token, { bucket: '11+' })).status).toBe(409);
    expect((await PredictionModel.findOne({ over: 1 }))?.bucket).toBe('0-5');
  });

  it('does not score predictions when Match snapshot update fails', async () => {
    await seedDemoMatch();
    const fan = await createFan('Failed Snapshot Fan');
    expect((await postPrediction(fan.token, { bucket: '0-5' })).status).toBe(201);

    vi.spyOn(MatchModel, 'updateOne').mockRejectedValueOnce(new Error('snapshot update failed'));
    await expect(commitBalls('demo', legalBalls(8))).rejects.toThrow('snapshot update failed');
    const stored = await PredictionModel.findOne({ over: 1 });
    expect(stored?.status).toBe('submitted');
    expect(stored?.points).toBe(0);
    expect(stored?.scoredAt).toBeNull();
  });

  it('scores exact, adjacent and wrong buckets after six legal balls including extras', async () => {
    await seedDemoMatch();
    const low = await createFan('Low Fan');
    const mid = await createFan('Mid Fan');
    const high = await createFan('High Fan');
    expect((await postPrediction(low.token, { bucket: '0-5' })).status).toBe(201);
    expect((await postPrediction(mid.token, { bucket: '6-10' })).status).toBe(201);
    expect((await postPrediction(high.token, { bucket: '11+' })).status).toBe(201);

    const events = await commitBalls('demo', [
      { runsOffBat: 1 },
      { runsOffBat: 1 },
      { extraType: 'wide', extraRuns: 2 },
      { runsOffBat: 2 },
      { extraType: 'no-ball', extraRuns: 1 },
      { runsOffBat: 1 },
      { extraType: 'bye', extraRuns: 2 },
      { runsOffBat: 1 },
    ]);

    const result = events.flat().find((event) => event.type === 'prediction:result');
    expect(result).toMatchObject({
      type: 'prediction:result',
      cycle: 1,
      innings: 1,
      over: 1,
      overRuns: 11,
      actualBucket: '11+',
    });
    expect(events.flat().filter((event) => event.type === 'leaderboard:updated')).toHaveLength(1);

    const scored = await PredictionModel.find({ matchId: 'demo' }).sort({ bucket: 1 });
    expect(scored.map((item) => [item.bucket, item.points, item.status])).toEqual([
      ['0-5', 0, 'scored'],
      ['11+', 10, 'scored'],
      ['6-10', 3, 'scored'],
    ]);
    expect(scored.every((item) => item.scoredAt instanceof Date && item.actualBucket === '11+')).toBe(true);
  });

  it('awards points for low (0-5) and middle (6-10) actual buckets', async () => {
    await seedDemoMatch();
    const low = await createFan('Low Bucket Fan');
    const mid = await createFan('Mid Bucket Fan');
    const high = await createFan('High Bucket Fan');
    await postPrediction(low.token, { bucket: '0-5' });
    await postPrediction(mid.token, { bucket: '6-10' });
    await postPrediction(high.token, { bucket: '11+' });
    await commitBalls('demo', legalBalls(3));

    const lowOver = await PredictionModel.find({ matchId: 'demo' });
    expect(lowOver.map((item) => [item.bucket, item.points])).toEqual([
      ['0-5', 10],
      ['6-10', 3],
      ['11+', 0],
    ]);

    const second = await postPrediction(low.token, { bucket: '0-5' });
    expect(second.body.prediction.over).toBe(2);
    await postPrediction(mid.token, { bucket: '6-10' });
    await postPrediction(high.token, { bucket: '11+' });
    await commitBalls('demo', legalBalls(8));
    const secondOver = await PredictionModel.find({ matchId: 'demo', over: 2 });
    expect(secondOver.map((item) => [item.bucket, item.points])).toEqual([
      ['0-5', 3],
      ['6-10', 10],
      ['11+', 3],
    ]);
  });

  it('does not score an over until six legal balls are bowled and never scores twice', async () => {
    await seedDemoMatch();
    const fan = await createFan('Legal Balls Fan');
    await postPrediction(fan.token, { bucket: '6-10' });

    const events = await commitBalls('demo', [
      { runsOffBat: 1 },
      { runsOffBat: 1 },
      { runsOffBat: 1 },
      { runsOffBat: 1 },
      { runsOffBat: 1 },
      { extraType: 'wide', extraRuns: 1 },
      { extraType: 'no-ball', extraRuns: 1 },
    ]);
    expect(events.flat()).not.toContainEqual(expect.objectContaining({ type: 'prediction:result' }));
    expect((await PredictionModel.findOne({}))?.status).toBe('submitted');

    const finalEvents = await commitBalls('demo', [{ runsOffBat: 1 }]);
    expect(finalEvents.flat()).toContainEqual(expect.objectContaining({ type: 'prediction:result', overRuns: 8 }));

    const extraAfterOver = await commitBalls('demo', [{ extraType: 'wide', extraRuns: 1 }]);
    expect(extraAfterOver.flat()).not.toContainEqual(expect.objectContaining({ type: 'prediction:result' }));
    expect(await PredictionModel.countDocuments({ status: 'scored' })).toBe(1);
  });

  it('cancels unscored predictions in an innings that ends before over completion', async () => {
    await seedDemoMatch();
    const fan = await createFan('Cancel Fan');
    await commitBalls('demo', legalBalls(0, 114, 9));

    expect((await postPrediction(fan.token, { bucket: '6-10' })).body.prediction).toMatchObject({
      cycle: 1,
      innings: 1,
      over: 20,
    });
    await PredictionModel.create({
      matchId: 'demo',
      userId: fan.id,
      cycle: 1,
      innings: 1,
      over: 21,
      bucket: '0-5',
      status: 'submitted',
      points: 0,
    });

    const events = await commitBalls('demo', legalBalls(0, 1, 1));
    const flat = events.flat();
    expect(flat).toContainEqual({
      type: 'prediction:cancelled',
      cycle: 1,
      innings: 1,
      over: 20,
      reason: 'innings_ended',
    });
    expect(flat).toContainEqual({
      type: 'prediction:cancelled',
      cycle: 1,
      innings: 1,
      over: 21,
      reason: 'innings_ended',
    });
    expect(flat).not.toContainEqual(expect.objectContaining({ type: 'prediction:result' }));
    expect(flat).toContainEqual({ type: 'prediction:opened', cycle: 1, innings: 2, over: 1 });

    const cancelled = await PredictionModel.find({ matchId: 'demo' });
    expect(cancelled.every((item) => item.status === 'cancelled' && item.points === 0 && item.scoredAt === null)).toBe(true);
    expect((await request(app).get('/api/matches/demo/leaderboard')).body.leaderboard).toEqual([]);
  });

  it('allows predictions in a new cycle with the same over numbers and keeps leaderboard cumulative', async () => {
    await seedDemoMatch();
    const fan = await createFan('Cycle Fan');
    expect((await postPrediction(fan.token, { bucket: '6-10' })).status).toBe(201);
    await commitBalls('demo', legalBalls(8));

    await commitBalls('demo', legalBalls(0, 114));
    expect((await getMatchSnapshot('demo')).snapshot).toMatchObject({ cycle: 1, currentInnings: 2 });

    await commitBalls('demo', legalBalls(0, 120));
    expect((await getMatchSnapshot('demo')).snapshot).toMatchObject({ cycle: 2, currentInnings: 1 });

    const cycleTwo = await postPrediction(fan.token, { bucket: '0-5' });
    expect(cycleTwo.status).toBe(201);
    expect(cycleTwo.body.prediction).toMatchObject({ cycle: 2, innings: 1, over: 1 });
    await commitBalls('demo', legalBalls(3));

    const leaderboard = await request(app).get('/api/matches/demo/leaderboard');
    expect(leaderboard.status).toBe(200);
    expect(leaderboard.body.leaderboard).toEqual([{ userId: fan.id, name: 'Cycle Fan', points: 20 }]);
    expect(await PredictionModel.countDocuments({ userId: fan.id })).toBe(2);
  }, 30000);

  it('ranks the leaderboard by cumulative points, excludes pending/cancelled and breaks ties deterministically', async () => {
    await seedDemoMatch();
    const alpha = await createFan('Alpha');
    const beta = await createFan('Beta');
    const gamma = await createFan('Gamma');
    const idle = await createFan('Idle');

    await postPrediction(alpha.token, { bucket: '6-10' });
    await postPrediction(beta.token, { bucket: '0-5' });
    await postPrediction(gamma.token, { bucket: '6-10' });
    await postPrediction(idle.token, { bucket: '0-5' });
    await commitBalls('demo', legalBalls(8));

    await PredictionModel.updateOne({ userId: idle.id }, { $set: { status: 'cancelled', points: 0 } });

    const leaderboard = await request(app).get('/api/matches/demo/leaderboard');
    expect(leaderboard.status).toBe(200);
    expect(leaderboard.body.leaderboard).toEqual([
      { userId: alpha.id, name: 'Alpha', points: 10 },
      { userId: gamma.id, name: 'Gamma', points: 10 },
      { userId: beta.id, name: 'Beta', points: 3 },
    ]);
    expect((await request(app).get('/api/matches/missing/leaderboard')).status).toBe(404);
  });

  it('broadcasts prediction lifecycle events without disrupting ordered ball replay', async () => {
    await seedDemoMatch();
    const fan = await createFan('Socket Fan');
    expect((await postPrediction(fan.token, { bucket: '6-10' })).status).toBe(201);

    testServer = await startTestServer();
    await startSimulator('demo', 60000);
    const viewer = await connectViewer(testServer.port, 'matchId=demo&since=0');
    await stopSimulator('demo');
    await startSimulator('demo', 30);

    const opened = await viewer.waitFor((item) => item.type === 'prediction:opened');
    expect(opened).toEqual({ type: 'prediction:opened', cycle: 1, innings: 1, over: 1 });

    await viewer.waitFor((item) => item.type === 'leaderboard:updated', 8000);
    const endIndex = viewer.events.findIndex((item) => item.type === 'leaderboard:updated');
    const events = viewer.events.slice(0, endIndex + 1);
    const ballSeqs = events.filter((item) => item.type === 'ball').map((item) => item.seq);
    expect(ballSeqs).toEqual(Array.from({ length: ballSeqs.length }, (_, index) => index + 1));
    expect(ballSeqs.length).toBeGreaterThanOrEqual(6);
    expect(events).toContainEqual({ type: 'prediction:locked', cycle: 1, innings: 1, over: 1 });
    expect(events).toContainEqual({ type: 'prediction:opened', cycle: 1, innings: 1, over: 2 });
    const result = events.find((item) => item.type === 'prediction:result');
    expect(result).toMatchObject({ type: 'prediction:result', cycle: 1, innings: 1, over: 1 });
    expect((result?.actualBucket)).toBe(getRunsBucket(Number(result?.overRuns)));
    expect(events).toContainEqual({ type: 'leaderboard:updated' });
  }, 15000);

  it('reconciles submitted predictions during startup recovery without scoring incomplete overs', async () => {
    await seedDemoMatch();
    const fan = await createFan('Recovery Fan');
    await PredictionModel.create({
      matchId: 'demo',
      userId: fan.id,
      cycle: 1,
      innings: 1,
      over: 1,
      bucket: '6-10',
      status: 'submitted',
      points: 0,
    });
    await commitBalls('demo', legalBalls(8));
    await PredictionModel.updateOne({ userId: fan.id }, { $set: { status: 'submitted', points: 0, scoredAt: null } });
    await PredictionModel.create({
      matchId: 'demo',
      userId: fan.id,
      cycle: 1,
      innings: 1,
      over: 2,
      bucket: '0-5',
      status: 'submitted',
      points: 0,
    });
    await commitBalls('demo', [{ runsOffBat: 1 }]);
    await MatchModel.updateOne({ matchId: 'demo' }, { $set: { cycle: 9, currentInnings: 2, lastSeq: 0 } });

    const snapshot = await reconstructMatch('demo');
    expect(snapshot).toMatchObject({ cycle: 1, currentInnings: 1, lastSeq: 7 });

    const predictions = await PredictionModel.find({ matchId: 'demo' }).sort({ over: 1 });
    expect(predictions.map((item) => [item.over, item.status, item.points])).toEqual([
      [1, 'scored', 10],
      [2, 'cancelled', 0],
    ]);

    // Running reconciliation a second time must be idempotent and not alter points or statuses.
    await reconstructMatch('demo');
    const afterSecondRecovery = await PredictionModel.find({ matchId: 'demo' }).sort({ over: 1 });
    expect(afterSecondRecovery.map((item) => [item.over, item.status, item.points])).toEqual([
      [1, 'scored', 10],
      [2, 'cancelled', 0],
    ]);
  });

  it('keeps match snapshot predictionOpenOver in sync with accepted prediction over', async () => {
    await seedDemoMatch();
    const fan = await createFan('Contract Fan');

    // Before any ball: over 1
    let matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.body.match.predictionOpenOver).toBe(1);

    // After 1 illegal wide in over 1: over 2
    await commitBalls('demo', [{ extraType: 'wide', extraRuns: 1 }]);
    matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.body.match.predictionOpenOver).toBe(2);

    // After 1 legal ball in over 1: still over 2
    await commitBalls('demo', [{ runsOffBat: 1 }]);
    matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.body.match.predictionOpenOver).toBe(2);

    const submitted = await postPrediction(fan.token, { bucket: '6-10' });
    expect(submitted.status).toBe(201);
    expect(submitted.body.prediction.over).toBe(matchRes.body.match.predictionOpenOver);
    expect(submitted.body.prediction.over).toBe(2);

    // Complete over 1 (5 more legal balls): still over 2
    await commitBalls('demo', legalBalls(5, 5));
    matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.body.match.predictionOpenOver).toBe(2);

    // First ball of over 2 moves predictionOpenOver to 3
    await commitBalls('demo', [{ runsOffBat: 2 }]);
    matchRes = await request(app).get('/api/matches/demo');
    expect(matchRes.body.match.predictionOpenOver).toBe(3);

    const nextPrediction = await postPrediction(fan.token, { bucket: '0-5' });
    expect(nextPrediction.status).toBe(201);
    expect(nextPrediction.body.prediction.over).toBe(3);
  });

  it('returns the current user prediction via GET /predictions/me for reload recovery', async () => {
    await seedDemoMatch();
    const fan = await createFan('Reload Fan');

    const unauth = await request(app).get('/api/matches/demo/predictions/me');
    expect(unauth.status).toBe(401);

    const before = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fan.token}`);
    expect(before.status).toBe(200);
    expect(before.body.prediction).toBeNull();

    const submit = await postPrediction(fan.token, { bucket: '11+' });
    expect(submit.status).toBe(201);

    const after = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fan.token}`);
    expect(after.status).toBe(200);
    expect(after.body.prediction).toEqual({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 1,
      bucket: '11+',
      points: 0,
      status: 'submitted',
    });

    // After over 1 starts, open over becomes 2 so no prediction is returned for over 2 yet
    await commitBalls('demo', [{ runsOffBat: 1 }]);
    const nextOver = await request(app)
      .get('/api/matches/demo/predictions/me')
      .set('Authorization', `Bearer ${fan.token}`);
    expect(nextOver.status).toBe(200);
    expect(nextOver.body.prediction).toBeNull();
  });

  it('serializes concurrent prediction submission and first delivery commit deterministically', async () => {
    await seedDemoMatch();
    const fan = await createFan('Race Fan');

    const [predRes, deliveryEvents] = await Promise.all([
      postPrediction(fan.token, { bucket: '6-10' }),
      commitBalls('demo', [{ runsOffBat: 1 }]),
    ]);

    expect(predRes.status).toBe(201);
    const predictedOver = predRes.body.prediction.over;
    expect([1, 2]).toContain(predictedOver);

    const flatEvents = deliveryEvents.flat();
    if (predictedOver === 1) {
      // Prediction entered the match lock BEFORE the first delivery committed.
      expect(flatEvents).toContainEqual({ type: 'prediction:locked', cycle: 1, innings: 1, over: 1 });
      expect(flatEvents).toContainEqual({ type: 'prediction:opened', cycle: 1, innings: 1, over: 2 });
    } else {
      // Delivery entered the match lock FIRST, so prediction was safely placed on over 2.
      expect(predictedOver).toBe(2);
      expect(await PredictionModel.countDocuments({ over: 1 })).toBe(0);
      expect(await PredictionModel.countDocuments({ over: 2 })).toBe(1);
    }
  });

  it('does not emit prediction:locked when the first ball of an over ends the innings', async () => {
    await seedDemoMatch();
    const fan = await createFan('Innings End Lock Fan');
    await commitBalls('demo', legalBalls(0, 12, 9));

    const submitted = await postPrediction(fan.token, { bucket: '0-5' });
    expect(submitted.status).toBe(201);
    expect(submitted.body.prediction.over).toBe(3);

    const [events] = await commitBalls('demo', [{ isWicket: true }]);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'prediction:locked' }));
    expect(events).toContainEqual({
      type: 'prediction:cancelled',
      cycle: 1,
      innings: 1,
      over: 3,
      reason: 'innings_ended',
    });
    expect(events).toContainEqual({ type: 'prediction:opened', cycle: 1, innings: 2, over: 1 });
  });
});
