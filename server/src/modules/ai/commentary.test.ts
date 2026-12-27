import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { commitDelivery, seedDemoMatch } from '../matches/matchService.js';
import { normalDraft } from '../matches/testFixtures.js';
import {
  MAX_COMMENTARY_ATTEMPTS,
  buildBallCommentaryPrompt,
  enqueueBallCommentary,
  generateCommentaryForBall,
  recoverPendingCommentary,
  resetCommentaryState,
  sanitizeCommentary,
} from './commentary.js';

function okResponse(text: string): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] } }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

describe('Phase 6A AI ball-by-ball commentary', () => {
  let mongoServer: import('mongodb-memory-server').MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await import('mongodb-memory-server').then(({ MongoMemoryServer }) =>
      MongoMemoryServer.create(),
    );
    await connectToDatabase(mongoServer.getUri());
    await MatchModel.syncIndexes();
    await BallModel.syncIndexes();
  }, 300000);

  beforeEach(() => {
    resetCommentaryState();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetCommentaryState();
    await BallModel.deleteMany({});
    await MatchModel.deleteMany({});
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('builds a strictly per-ball prompt using only stored delivery data', () => {
    const prompt = buildBallCommentaryPrompt({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      seq: 5,
      over: 1,
      deliveryInOver: 5,
      batter: 'Batter A',
      bowler: 'Bowler B',
      runsOffBat: 4,
      extraType: null,
      extraRuns: 0,
      totalRuns: 4,
      isLegal: true,
      isWicket: false,
      wicketType: null,
      playerOut: null,
      isBoundary: true,
    });

    expect(prompt).toContain('Over 1.5');
    expect(prompt).toContain('Batter A');
    expect(prompt).toContain('Bowler B');
    expect(prompt).toContain('Boundary: yes');
    expect(prompt).toContain('Wicket: no');
    expect(prompt).not.toContain('previous commentary');
  });

  it('sanitizes whitespace, quotes, and excessive length in AI output', () => {
    expect(sanitizeCommentary('  "Cracking drive\nthrough cover!"  ')).toBe('Cracking drive through cover!');
    expect(sanitizeCommentary('   ')).toBeNull();
    const long = sanitizeCommentary('a'.repeat(300));
    expect(long?.length).toBe(220);
    expect(long?.endsWith('…')).toBe(true);
  });

  it('generates commentary, persists ready status, broadcasts event, and prevents duplicate generation', async () => {
    await seedDemoMatch();
    const { ball } = await commitDelivery('demo', normalDraft(4));
    const broadcastEvents: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async () => okResponse('Driven cleanly to the boundary for four!'));

    const result = await generateCommentaryForBall(ball, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it', 'gemma-4-31b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: (_matchId, event) => broadcastEvents.push(event),
    });

    expect(result).toEqual({ status: 'ready', commentary: 'Driven cleanly to the boundary for four!' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
    expect(saved?.commentaryStatus).toBe('ready');
    expect(saved?.commentary).toBe('Driven cleanly to the boundary for four!');
    expect(saved?.commentaryAttempts).toBe(1);
    expect(broadcastEvents).toEqual([
      {
        type: 'commentary',
        seq: ball.seq,
        commentary: 'Driven cleanly to the boundary for four!',
        commentaryStatus: 'ready',
      },
    ]);

    // Running again for the same ball must not call the provider or emit duplicate broadcasts.
    const duplicate = await generateCommentaryForBall(ball, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it', 'gemma-4-31b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: (_matchId, event) => broadcastEvents.push(event),
    });
    expect(duplicate).toEqual({ status: 'ready', commentary: 'Driven cleanly to the boundary for four!' });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(broadcastEvents).toHaveLength(1);
  });

  it('round-robins across both Gemma models and falls back on 429 quota errors', async () => {
    await seedDemoMatch();
    const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
    const { ball: ball2 } = await commitDelivery('demo', normalDraft(6));
    const calledModels: string[] = [];

    const fetchFn = vi.fn(async (url: string | URL) => {
      const target = String(url);
      if (target.includes('gemma-4-26b-a4b-it')) {
        calledModels.push('gemma-4-26b-a4b-it');
        if (calledModels.length === 1) {
          return new Response(JSON.stringify({ error: 'quota exceeded' }), { status: 429 });
        }
        return okResponse('Model A delivers!');
      }
      calledModels.push('gemma-4-31b-it');
      return okResponse('Model B steps in!');
    });

    const first = await generateCommentaryForBall(ball1, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it', 'gemma-4-31b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: () => {},
    });
    expect(first.status).toBe('ready');
    expect(first.commentary).toBe('Model B steps in!');
    expect(calledModels).toEqual(['gemma-4-26b-a4b-it', 'gemma-4-31b-it']);

    const second = await generateCommentaryForBall(ball2, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it', 'gemma-4-31b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: () => {},
    });
    expect(second.status).toBe('ready');
    expect(second.commentary).toBe('Model B steps in!');
  });

  it('bounds retries to MAX_COMMENTARY_ATTEMPTS and persists failed status', async () => {
    await seedDemoMatch();
    const { ball } = await commitDelivery('demo', normalDraft(2));
    const broadcastEvents: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async () => new Response('error', { status: 503 }));

    const result = await generateCommentaryForBall(ball, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it', 'gemma-4-31b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: (_matchId, event) => broadcastEvents.push(event),
    });

    expect(result).toEqual({ status: 'failed', commentary: null });
    const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
    expect(saved?.commentaryStatus).toBe('failed');
    expect(saved?.commentary).toBeNull();
    expect(saved?.commentaryAttempts).toBe(MAX_COMMENTARY_ATTEMPTS);
    expect(broadcastEvents).toEqual([
      {
        type: 'commentary',
        seq: ball.seq,
        commentary: null,
        commentaryStatus: 'failed',
      },
    ]);
  });

  it('recovers pending commentary balls on startup without retrying ready or failed balls', async () => {
    await seedDemoMatch();
    const { ball: pendingBall } = await commitDelivery('demo', normalDraft(1));
    const { ball: readyBall } = await commitDelivery('demo', normalDraft(4));
    await BallModel.updateOne(
      { _id: readyBall._id },
      { $set: { commentary: 'Already done', commentaryStatus: 'ready', commentaryAttempts: 1 } },
    );

    const fetchFn = vi.fn(async () => okResponse('Recovered line after restart!'));
    const count = await recoverPendingCommentary('demo', {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: () => {},
    });
    expect(count).toBe(1);

    await vi.waitFor(async () => {
      const updated = await BallModel.findOne({ _id: pendingBall._id }).lean();
      expect(updated?.commentaryStatus).toBe('ready');
    });
    const updated = await BallModel.findOne({ _id: pendingBall._id }).lean();
    expect(updated?.commentary).toBe('Recovered line after restart!');
  });

  it('returns immediately from enqueueBallCommentary without blocking delivery', async () => {
    await seedDemoMatch();
    const { ball } = await commitDelivery('demo', normalDraft(4));
    let resolveProvider!: (value: Response) => void;
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveProvider = resolve;
        }),
    );

    const started = Date.now();
    enqueueBallCommentary(ball, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: () => {},
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(100);

    // Enqueueing the same ball again while in-flight is deduplicated.
    enqueueBallCommentary(ball, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: () => {},
    });

    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
    resolveProvider(okResponse('Async line delivered!'));

    await vi.waitFor(async () => {
      const saved = await BallModel.findOne({ _id: ball._id }).lean();
      expect(saved?.commentaryStatus).toBe('ready');
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('ignores thought parts emitted by Gemma 4 thinking models', async () => {
    await seedDemoMatch();
    const { ball } = await commitDelivery('demo', normalDraft(6));
    const fetchFn = vi.fn(async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: '* Task: write one line of commentary', thought: true },
                  { text: 'Huge six launched straight over long-on!' },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const result = await generateCommentaryForBall(ball, {
      apiKey: 'test-key',
      models: ['gemma-4-26b-a4b-it'],
      backoffMs: [0, 0],
      fetchFn: fetchFn as unknown as typeof fetch,
      broadcast: () => {},
    });
    expect(result).toEqual({
      status: 'ready',
      commentary: 'Huge six launched straight over long-on!',
    });
  });

  it('includes real batter and bowler names in commentary prompts', () => {
    const prompt = buildBallCommentaryPrompt({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      seq: 10,
      over: 2,
      deliveryInOver: 4,
      batter: 'Virat Kohli',
      bowler: 'Pat Cummins',
      runsOffBat: 4,
      extraType: null,
      extraRuns: 0,
      totalRuns: 4,
      isLegal: true,
      isWicket: false,
      wicketType: null,
      playerOut: null,
      isBoundary: true,
    });
    expect(prompt).toContain('Batter: Virat Kohli');
    expect(prompt).toContain('Bowler: Pat Cummins');
    expect(prompt).toContain('Over 2.4');
  });
});
