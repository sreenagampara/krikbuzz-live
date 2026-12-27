import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../app.js';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { UserModel } from '../../models/User.js';
import { seedDemoMatch } from '../matches/matchService.js';
import { UNSUPPORTED_ANSWER } from './answer-generator.service.js';
import { answerMatchQuestion } from './ask.routes.js';
import { executeQuery } from './query-executor.service.js';
import { AskUnavailableError } from './query-planner.service.js';
import { translateQueryPlan } from './query-translator.service.js';
import { validateQueryPlan } from './query-validator.service.js';
import { verifyQueryResult } from './result-verifier.service.js';

const JWT_SECRET = 'phase6b-ask-test-secret';
const app = createApp('http://localhost:5173', JWT_SECRET);

let emailSeq = 0;

async function createFanToken(): Promise<string> {
  emailSeq += 1;
  const res = await request(app)
    .post('/api/auth/signup')
    .send({ name: `Ask Fan ${emailSeq}`, email: `askfan${emailSeq}@example.com`, password: 'password123' });
  expect(res.status).toBe(201);
  return res.body.token as string;
}

function geminiTextResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('Phase 6B Ask the Match (Dynamic Query-Plan Translator)', () => {
  let mongoServer: import('mongodb-memory-server').MongoMemoryServer;
  const originalKey = process.env.GOOGLE_AI_API_KEY;
  const originalPrimary = process.env.GEMINI_ASK_MODEL_PRIMARY;
  const originalBackup = process.env.GEMINI_ASK_MODEL_BACKUP;

  beforeAll(async () => {
    mongoServer = await import('mongodb-memory-server').then(({ MongoMemoryServer }) =>
      MongoMemoryServer.create(),
    );
    await connectToDatabase(mongoServer.getUri());
    await UserModel.syncIndexes();
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
  }, 300000);

  beforeEach(() => {
    process.env.GOOGLE_AI_API_KEY = 'test-key';
    process.env.GEMINI_ASK_MODEL_PRIMARY = 'gemini-3.5-flash-lite';
    process.env.GEMINI_ASK_MODEL_BACKUP = 'gemini-3.1-flash-lite';
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
    await UserModel.deleteMany({});
    if (originalKey === undefined) delete process.env.GOOGLE_AI_API_KEY;
    else process.env.GOOGLE_AI_API_KEY = originalKey;
    if (originalPrimary === undefined) delete process.env.GEMINI_ASK_MODEL_PRIMARY;
    else process.env.GEMINI_ASK_MODEL_PRIMARY = originalPrimary;
    if (originalBackup === undefined) delete process.env.GEMINI_ASK_MODEL_BACKUP;
    else process.env.GEMINI_ASK_MODEL_BACKUP = originalBackup;
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('validates allowed query plans and rejects extra keys, bad limits, and missing playerName', () => {
    expect(validateQueryPlan({ supported: false })).toEqual({ ok: true, plan: { supported: false } });
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'most_boundaries',
        innings: '1',
        playerName: null,
        limit: 3,
      }).ok,
    ).toBe(true);

    // Reject model-provided matchId / cycle / raw pipeline stages
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'team_runs',
        innings: 'current',
        playerName: null,
        limit: 1,
        matchId: 'other-match',
      }).ok,
    ).toBe(false);
    expect(validateQueryPlan({ supported: true, pipeline: [{ $out: 'hacked' }] }).ok).toBe(false);
    expect(validateQueryPlan({ supported: true, metric: '$where', innings: '1', playerName: null, limit: 1 }).ok).toBe(false);

    // Reject missing playerName for player metric
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'bowler_wickets',
        innings: '1',
        playerName: null,
        limit: 1,
      }).ok,
    ).toBe(false);

    // Reject non-null playerName for team metric
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'team_runs',
        innings: '1',
        playerName: 'Kohli',
        limit: 1,
      }).ok,
    ).toBe(false);

    // Reject limit > 1 on non-ranking metric or limit > 5 on ranking metric
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'team_runs',
        innings: '1',
        playerName: null,
        limit: 2,
      }).ok,
    ).toBe(false);
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'top_scorer',
        innings: '1',
        playerName: null,
        limit: 6,
      }).ok,
    ).toBe(false);
  });

  it('always injects server matchId/cycle and keeps both innings separate', () => {
    const translated = translateQueryPlan(
      { supported: true, metric: 'team_runs', innings: 'both', playerName: null, limit: 1 },
      { matchId: 'demo', cycle: 2, currentInnings: 2 },
    );
    expect(translated.matchId).toBe('demo');
    expect(translated.cycle).toBe(2);
    expect(translated.inningsList).toEqual([1, 2]);
    expect(translated.maxTimeMs).toBeGreaterThan(0);
    expect(translated.maxDocsPerInnings).toBeGreaterThan(0);
  });

  it('calculates boundaries, bowler wickets (excluding run-outs), extras, ties, and cycle scoping correctly', async () => {
    await seedDemoMatch();
    await BallModel.insertMany([
      // Cycle 1 noise — must NEVER be mixed into cycle 2 queries
      {
        matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
        batter: 'Old Batter', bowler: 'Old Bowler', runsOffBat: 6, extraType: null, extraRuns: 0,
        totalRuns: 6, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
      // Cycle 2, innings 1
      {
        matchId: 'demo', seq: 2, cycle: 2, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
        batter: 'Batter A', bowler: 'Bowler X', runsOffBat: 4, extraType: null, extraRuns: 0,
        totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
      {
        matchId: 'demo', seq: 3, cycle: 2, innings: 1, over: 1, deliveryInOver: 2, legalBallNumber: null,
        batter: 'Batter A', bowler: 'Bowler X', runsOffBat: 0, extraType: 'wide', extraRuns: 1,
        totalRuns: 1, isLegal: false, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: false, countsAsBowlerWicket: false,
      },
      {
        // Overthrow 4 runs — isBoundary is false!
        matchId: 'demo', seq: 4, cycle: 2, innings: 1, over: 1, deliveryInOver: 3, legalBallNumber: 2,
        batter: 'Batter B', bowler: 'Bowler X', runsOffBat: 4, extraType: null, extraRuns: 0,
        totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: false, countsAsBowlerWicket: false,
      },
      {
        // Run-out — must NOT count as bowler wicket
        matchId: 'demo', seq: 5, cycle: 2, innings: 1, over: 1, deliveryInOver: 4, legalBallNumber: 3,
        batter: 'Batter B', bowler: 'Bowler X', runsOffBat: 0, extraType: null, extraRuns: 0,
        totalRuns: 0, isLegal: true, isWicket: true, wicketType: 'run_out', playerOut: 'Batter B',
        isBoundary: false, countsAsBowlerWicket: false,
      },
      {
        // Bowled — MUST count as bowler wicket
        matchId: 'demo', seq: 6, cycle: 2, innings: 1, over: 1, deliveryInOver: 5, legalBallNumber: 4,
        batter: 'Batter C', bowler: 'Bowler X', runsOffBat: 0, extraType: null, extraRuns: 0,
        totalRuns: 0, isLegal: true, isWicket: true, wicketType: 'bowled', playerOut: 'Batter C',
        isBoundary: false, countsAsBowlerWicket: true,
      },
    ]);

    const boundariesRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'most_boundaries', innings: '1', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 2, currentInnings: 1 },
      ),
    );
    expect(boundariesRes.inningsResults[0].value).toEqual([{ name: 'Batter A', value: 1 }]);

    const bowlerRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'bowler_wickets', innings: '1', playerName: 'Bowler X', limit: 1 },
        { matchId: 'demo', cycle: 2, currentInnings: 1 },
      ),
    );
    expect(bowlerRes.inningsResults[0].value).toBe(1);

    // Tied top scorers (Batter A = 4, Batter B = 4) both returned even with limit: 1
    const topScorerRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'top_scorer', innings: '1', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 2, currentInnings: 1 },
      ),
    );
    expect(topScorerRes.inningsResults[0].value).toEqual([
      { name: 'Batter A', value: 4 },
      { name: 'Batter B', value: 4 },
    ]);

    // Team runs include extras (4 + 1 + 4 = 9)
    const teamRunsRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'team_runs', innings: '1', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 2, currentInnings: 1 },
      ),
    );
    expect(teamRunsRes.inningsResults[0].value).toBe(9);

    // Unknown player refused by verifier
    const missingPlayer = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'player_runs', innings: '1', playerName: 'Ghost Player', limit: 1 },
        { matchId: 'demo', cycle: 2, currentInnings: 1 },
      ),
    );
    expect(verifyQueryResult(missingPlayer).ok).toBe(false);
  });

  it('answers supported questions via POST /ask, refuses unsupported, falls back on backup model, and returns 503 when both fail', async () => {
    await seedDemoMatch();
    const token = await createFanToken();

    await BallModel.create({
      matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
      batter: 'India Batter 1', bowler: 'Australia Bowler 1', runsOffBat: 4, extraType: null,
      extraRuns: 0, totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
      isBoundary: true, countsAsBowlerWicket: false,
    });

    // Auth and validation checks
    expect((await request(app).post('/api/matches/demo/ask').send({ question: 'Score?' })).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/matches/demo/ask')
          .set('Authorization', `Bearer ${token}`)
          .send({ question: '   ' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/matches/missing/ask')
          .set('Authorization', `Bearer ${token}`)
          .send({ question: 'Score?' })
      ).status,
    ).toBe(404);

    // Supported flow: primary fails (429), backup succeeds for planner & answer
    const calledUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      const target = String(url);
      calledUrls.push(target);
      if (target.includes('gemini-3.5-flash-lite')) {
        return new Response('quota exceeded', { status: 429 });
      }
      if (calledUrls.length === 2) {
        return geminiTextResponse(
          JSON.stringify({
            supported: true,
            metric: 'team_runs',
            innings: 'current',
            playerName: null,
            limit: 1,
          }),
        );
      }
      return geminiTextResponse('Innings 1 currently has 4 runs.');
    });

    const okRes = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'What is the team score?' });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ answer: 'Innings 1 currently has 4 runs.' });

    // Unsupported question returns refusal without calling answer generator
    const refusalAnswer = await answerMatchQuestion('demo', 'What is the weather in Sydney?', {
      apiKey: 'key',
      models: ['gemini-3.5-flash-lite'],
      fetchFn: vi.fn(async () => geminiTextResponse('{"supported": false}')) as unknown as typeof fetch,
    });
    expect(refusalAnswer).toBe(UNSUPPORTED_ANSWER);

    // Both Ask models failing returns HTTP 503
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('down', { status: 503 }));
    await expect(
      answerMatchQuestion('demo', 'What is the score?', {
        apiKey: 'key',
        models: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'],
      }),
    ).rejects.toBeInstanceOf(AskUnavailableError);

    const errRes = await request(app)
      .post('/api/matches/demo/ask')
      .set('Authorization', `Bearer ${token}`)
      .send({ question: 'What is the score?' });
    expect(errRes.status).toBe(503);
    expect(errRes.body).toEqual({ error: 'Ask the Match is temporarily unavailable' });
  });

  it('resolves unambiguous player surnames against stored full names and refuses ambiguous/unknown names', async () => {
    await seedDemoMatch();
    await BallModel.insertMany([
      {
        matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
        batter: 'Virat Kohli', bowler: 'Pat Cummins', runsOffBat: 4, extraType: null, extraRuns: 0,
        totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
      {
        matchId: 'demo', seq: 2, cycle: 1, innings: 1, over: 1, deliveryInOver: 2, legalBallNumber: 2,
        batter: 'Virat Kohli', bowler: 'Pat Cummins', runsOffBat: 0, extraType: null, extraRuns: 0,
        totalRuns: 0, isLegal: true, isWicket: true, wicketType: 'caught', playerOut: 'Virat Kohli',
        isBoundary: false, countsAsBowlerWicket: true,
      },
      {
        // Two players share surname "Yadav" -> ambiguous, must NOT guess
        matchId: 'demo', seq: 3, cycle: 1, innings: 1, over: 1, deliveryInOver: 3, legalBallNumber: 3,
        batter: 'Suryakumar Yadav', bowler: 'Pat Cummins', runsOffBat: 6, extraType: null, extraRuns: 0,
        totalRuns: 6, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
      {
        matchId: 'demo', seq: 4, cycle: 1, innings: 1, over: 1, deliveryInOver: 4, legalBallNumber: 4,
        batter: 'Kuldeep Yadav', bowler: 'Pat Cummins', runsOffBat: 1, extraType: null, extraRuns: 0,
        totalRuns: 1, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: false, countsAsBowlerWicket: false,
      },
    ]);

    const kohliRuns = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'player_runs', innings: '1', playerName: 'Kohli', limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1 },
      ),
    );
    expect(kohliRuns.inningsResults[0]).toMatchObject({ value: 4, playerMatched: 'Virat Kohli' });

    const cumminsWickets = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'bowler_wickets', innings: '1', playerName: 'Cummins', limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1 },
      ),
    );
    expect(cumminsWickets.inningsResults[0]).toMatchObject({ value: 1, playerMatched: 'Pat Cummins' });

    const ambiguousYadav = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'player_runs', innings: '1', playerName: 'Yadav', limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1 },
      ),
    );
    expect(verifyQueryResult(ambiguousYadav).ok).toBe(false);
  });

  it('supports current_lineup queries distinguishing striker, non-striker, bowler, dismissed, and historical players', async () => {
    await seedDemoMatch();
    expect(
      validateQueryPlan({
        supported: true,
        metric: 'current_lineup',
        innings: 'current',
        playerName: null,
        limit: 1,
      }).ok,
    ).toBe(true);

    await BallModel.insertMany([
      {
        matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
        batter: 'Rohit Sharma', bowler: 'Mitchell Starc', runsOffBat: 0, extraType: null, extraRuns: 0,
        totalRuns: 0, isLegal: true, isWicket: true, wicketType: 'bowled', playerOut: 'Rohit Sharma',
        isBoundary: false, countsAsBowlerWicket: true,
      },
      {
        matchId: 'demo', seq: 2, cycle: 1, innings: 1, over: 1, deliveryInOver: 2, legalBallNumber: 2,
        batter: 'Virat Kohli', bowler: 'Mitchell Starc', runsOffBat: 1, extraType: null, extraRuns: 0,
        totalRuns: 1, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: false, countsAsBowlerWicket: false,
      },
    ]);

    const lineupRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'current_lineup', innings: 'current', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1, teamA: 'India', teamB: 'Australia' },
      ),
    );
    expect(lineupRes.inningsResults[0].value).toEqual({
      striker: 'Yashasvi Jaiswal',
      nonStriker: 'Virat Kohli',
      currentBowler: 'Mitchell Starc',
      dismissed: ['Rohit Sharma'],
      historicalBatters: ['Rohit Sharma', 'Virat Kohli'],
      historicalBowlers: ['Mitchell Starc'],
    });
    expect(verifyQueryResult(lineupRes).ok).toBe(true);
  });

  it('excludes legacy placeholder names from top_scorer and most_boundaries rankings', async () => {
    await seedDemoMatch();
    await BallModel.insertMany([
      {
        matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
        batter: 'India Batter 4', bowler: 'Australia Bowler 2', runsOffBat: 6, extraType: null, extraRuns: 0,
        totalRuns: 6, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
      {
        matchId: 'demo', seq: 2, cycle: 1, innings: 1, over: 1, deliveryInOver: 2, legalBallNumber: 2,
        batter: 'India Batter 4', bowler: 'Australia Bowler 2', runsOffBat: 4, extraType: null, extraRuns: 0,
        totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
      {
        matchId: 'demo', seq: 3, cycle: 1, innings: 1, over: 1, deliveryInOver: 3, legalBallNumber: 3,
        batter: 'Virat Kohli', bowler: 'Mitchell Starc', runsOffBat: 4, extraType: null, extraRuns: 0,
        totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
        isBoundary: true, countsAsBowlerWicket: false,
      },
    ]);

    const boundariesRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'most_boundaries', innings: '1', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1 },
      ),
    );
    expect(boundariesRes.inningsResults[0]).toMatchObject({
      value: [{ name: 'Virat Kohli', value: 1 }],
      excludedLegacyRecords: true,
    });

    const topScorerRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'top_scorer', innings: '1', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1 },
      ),
    );
    expect(topScorerRes.inningsResults[0]).toMatchObject({
      value: [{ name: 'Virat Kohli', value: 4 }],
      excludedLegacyRecords: true,
    });
  });

  it('reports unavailable player identity when only legacy placeholder records exist', async () => {
    await seedDemoMatch();
    await BallModel.create({
      matchId: 'demo', seq: 1, cycle: 1, innings: 1, over: 1, deliveryInOver: 1, legalBallNumber: 1,
      batter: 'India Batter 4', bowler: 'Australia Bowler 1', runsOffBat: 4, extraType: null, extraRuns: 0,
      totalRuns: 4, isLegal: true, isWicket: false, wicketType: null, playerOut: null,
      isBoundary: true, countsAsBowlerWicket: false,
    });

    const boundariesRes = await executeQuery(
      translateQueryPlan(
        { supported: true, metric: 'most_boundaries', innings: '1', playerName: null, limit: 1 },
        { matchId: 'demo', cycle: 1, currentInnings: 1 },
      ),
    );
    const verified = verifyQueryResult(boundariesRes);
    expect(verified.ok).toBe(false);
    if (!verified.ok) {
      expect(verified.reason).toContain('Historical player identity is unavailable');
    }
  });
});
