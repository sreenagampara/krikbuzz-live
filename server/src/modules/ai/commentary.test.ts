import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../app.js';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { BallModel } from '../../models/Ball.js';
import { MatchModel } from '../../models/Match.js';
import { isSimulatorRunning, shutdownSimulators, startSimulator, stopSimulator } from '../simulator/simulator.js';
import { commitDelivery, seedDemoMatch } from '../matches/matchService.js';
import { normalDraft } from '../matches/testFixtures.js';
import { attachWebSocketServer, closeAllViewers } from '../../websocket/registry.js';
import { connectViewer } from '../../websocket/testHelpers.js';
import {
  COMMENTARY_BACKOFF_MS,
  DEFAULT_COMMENTARY_MAX_RETRY_DELAY_MS,
  DEFAULT_COMMENTARY_MODEL_COOLDOWN_MS,
  DEFAULT_COMMENTARY_TIMEOUT_MS,
  MAX_COMMENTARY_ATTEMPTS,
  MAX_CONCURRENT_COMMENTARY_JOBS,
  CommentaryProviderError,
  type CommentaryLogger,
  type CommentaryOptions,
  buildBallCommentaryPrompt,
  computeCommentaryBackoff,
  computeCommentaryWaitMs,
  enqueueBallCommentary,
  generateCommentaryForBall,
  getCommentaryConfig,
  getCommentaryShutdownGraceMs,
  isHttpStatusRetryable,
  parseRetryAfterMs,
  recoverPendingCommentary,
  resetCommentaryState,
  runCommentaryRecoverySweep,
  sanitizeCommentary,
  shutdownCommentary,
  startPeriodicCommentaryRecovery,
  stopPeriodicCommentaryRecovery,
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
    expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
    const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
    expect(saved?.commentaryStatus).toBe('failed');
    expect(saved?.commentary).toBeNull();
    expect(saved?.commentaryAttempts).toBeLessThanOrEqual(MAX_COMMENTARY_ATTEMPTS);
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

  describe('commentary reliability improvements', () => {
    const MODEL_A = 'gemma-4-26b-a4b-it';
    const MODEL_B = 'gemma-4-31b-it';
    const MODELS = [MODEL_A, MODEL_B];
    const SECRET = 'test-secret-api-key-98765';
    type CapturedLog = { level: 'info' | 'warn' | 'error'; entry: Record<string, unknown> };
    const savedEnv: Record<string, string | undefined> = {};
    let testServer: Awaited<ReturnType<typeof import('node:http').createServer>> | undefined;

    function setEnv(name: string, value: string | undefined): void {
      if (!(name in savedEnv)) {
        savedEnv[name] = process.env[name];
      }
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }

    function captureLogs(): { logs: CapturedLog[]; logger: CommentaryLogger } {
      const logs: CapturedLog[] = [];
      const logger: CommentaryLogger = (level, entry) => logs.push({ level, entry });
      return { logs, logger };
    }

    function errorResponse(status: number, retryAfter?: string, body = 'provider error'): Response {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (retryAfter) {
        headers['Retry-After'] = retryAfter;
      }
      return new Response(JSON.stringify({ error: body }), { status, headers });
    }

    function failureLogs(logs: CapturedLog[]): Array<Record<string, unknown>> {
      return logs.filter((log) => log.entry.event === 'commentary_generation_failed').map((log) => log.entry);
    }

    beforeEach(() => {
      resetCommentaryState();
    });

    afterEach(async () => {
      closeAllViewers();
      shutdownSimulators();
      if (testServer) {
        await new Promise<void>((resolve) => testServer!.close(() => resolve()));
        testServer = undefined;
      }
      vi.unstubAllGlobals();
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
      for (const name of Object.keys(savedEnv)) {
        delete savedEnv[name];
      }
    });

    it('uses safe default configuration when optional env vars are absent', () => {
      for (const name of [
        'COMMENTARY_MAX_CONCURRENT_JOBS',
        'COMMENTARY_MAX_QUEUE_SIZE',
        'COMMENTARY_TIMEOUT_MS',
        'COMMENTARY_MAX_RETRY_DELAY_MS',
        'COMMENTARY_MODEL_COOLDOWN_MS',
        'COMMENTARY_RECOVERY_INTERVAL_MS',
      ]) {
        setEnv(name, undefined);
      }
      expect(MAX_CONCURRENT_COMMENTARY_JOBS).toBe(2);
      expect(DEFAULT_COMMENTARY_TIMEOUT_MS).toBe(20_000);
      expect(DEFAULT_COMMENTARY_MAX_RETRY_DELAY_MS).toBe(15_000);
      expect(DEFAULT_COMMENTARY_MODEL_COOLDOWN_MS).toBe(15_000);
      expect(COMMENTARY_BACKOFF_MS).toEqual([2000, 6000, 12000]);
      expect(getCommentaryConfig()).toEqual({
        maxConcurrentJobs: 2,
        maxQueueSize: 200,
        timeoutMs: 20_000,
        maxRetryDelayMs: 15_000,
        modelCooldownMs: 15_000,
        recoveryIntervalMs: 30_000,
        maxPendingMs: 90_000,
      });
    });

    it('rejects zero, negative, NaN, fractional and excessive concurrency/timeout env values', () => {
      const { logs, logger } = captureLogs();
      for (const bad of ['0', '-2', 'abc', '2.5', '999']) {
        setEnv('COMMENTARY_MAX_CONCURRENT_JOBS', bad);
        expect(getCommentaryConfig(logger).maxConcurrentJobs).toBe(2);
      }
      setEnv('COMMENTARY_MAX_CONCURRENT_JOBS', '3');
      expect(getCommentaryConfig(logger).maxConcurrentJobs).toBe(3);

      for (const bad of ['0', '-5', 'NaN', '200000']) {
        setEnv('COMMENTARY_TIMEOUT_MS', bad);
        expect(getCommentaryConfig(logger).timeoutMs).toBe(20_000);
      }
      for (const bad of ['0', '-1', 'NaN']) {
        setEnv('COMMENTARY_MODEL_COOLDOWN_MS', bad);
        expect(getCommentaryConfig(logger).modelCooldownMs).toBe(15_000);
      }
      for (const bad of ['-1', 'NaN', '120000']) {
        setEnv('COMMENTARY_MAX_RETRY_DELAY_MS', bad);
        expect(getCommentaryConfig(logger).maxRetryDelayMs).toBe(15_000);
      }
      for (const bad of ['0', '-3', 'NaN', '1001']) {
        setEnv('COMMENTARY_MAX_QUEUE_SIZE', bad);
        expect(getCommentaryConfig(logger).maxQueueSize).toBe(200);
      }
      setEnv('COMMENTARY_MAX_QUEUE_SIZE', '5');
      expect(getCommentaryConfig(logger).maxQueueSize).toBe(5);
      for (const bad of ['0', '-5', 'NaN', '999', '300001']) {
        setEnv('COMMENTARY_RECOVERY_INTERVAL_MS', bad);
        expect(getCommentaryConfig(logger).recoveryIntervalMs).toBe(30_000);
      }
      setEnv('COMMENTARY_RECOVERY_INTERVAL_MS', '5000');
      expect(getCommentaryConfig(logger)).toMatchObject({
        recoveryIntervalMs: 5_000,
        maxPendingMs: 15_000,
      });
      expect(logs.filter((log) => log.entry.event === 'commentary_config_invalid').length).toBeGreaterThan(10);
    });

    it('logs structured diagnostics for HTTP 429 and falls back to the healthy model', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const calledModels: string[] = [];
      const fetchFn = vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target.includes(MODEL_A)) {
          calledModels.push(MODEL_A);
          return errorResponse(429, '3', 'resource exhausted');
        }
        calledModels.push(MODEL_B);
        return okResponse('Model B covers the drive!');
      });

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'ready', commentary: 'Model B covers the drive!' });
      expect(calledModels).toEqual([MODEL_A, MODEL_B]);
      const failures = failureLogs(logs);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toMatchObject({
        event: 'commentary_generation_failed',
        matchId: 'demo',
        cycle: 1,
        innings: 1,
        seq: ball.seq,
        model: MODEL_A,
        httpStatus: 429,
        errorCode: 'HTTP_429',
        durationMs: expect.any(Number),
        attempt: 1,
        retryable: true,
        retryAfterMs: 3000,
      });
      expect(failures[0].errorMessage).toContain('429');
      expect(JSON.stringify(logs)).not.toContain(SECRET);
      expect(logs.some((log) => log.entry.event === 'commentary_model_cooldown')).toBe(true);
      expect(logs.some((log) => log.entry.event === 'commentary_model_fallback_succeeded')).toBe(true);
    });

    it.each([503, 500, 400, 401, 403])('logs required structured fields for HTTP %i', async (status) => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async () => errorResponse(status));

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      const failures = failureLogs(logs);
      expect(failures.length).toBeGreaterThan(0);
      for (const entry of failures) {
        expect(entry).toMatchObject({
          event: 'commentary_generation_failed',
          matchId: 'demo',
          cycle: 1,
          innings: 1,
          seq: ball.seq,
          model: MODEL_A,
          httpStatus: status,
          errorCode: `HTTP_${status}`,
          errorMessage: expect.any(String),
          durationMs: expect.any(Number),
          attempt: expect.any(Number),
          retryable: isHttpStatusRetryable(status),
          retryAfterMs: null,
        });
        expect(JSON.stringify(entry)).not.toContain(SECRET);
      }
    });

    it('logs network failure diagnostics with null status and retries', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async () => {
        throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' });
      });

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
      const failures = failureLogs(logs);
      expect(failures).toHaveLength(MAX_COMMENTARY_ATTEMPTS);
      expect(failures[0]).toMatchObject({
        httpStatus: null,
        errorCode: 'NETWORK_ECONNRESET',
        retryable: true,
        retryAfterMs: null,
      });
      const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
      expect(saved?.commentaryAttempts).toBe(MAX_COMMENTARY_ATTEMPTS);
    });

    it('aborts the HTTP request on timeout and logs TIMEOUT distinctly from HTTP errors', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      let aborted = false;
      const fetchFn = vi.fn(
        (_url: string | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('The operation was aborted'));
            });
          }),
      );

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: [MODEL_A],
        timeoutMs: 40,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(aborted).toBe(true);
      expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
      const failures = failureLogs(logs);
      expect(failures).toHaveLength(MAX_COMMENTARY_ATTEMPTS);
      for (const entry of failures) {
        expect(entry).toMatchObject({
          httpStatus: null,
          errorCode: 'TIMEOUT',
          retryable: true,
          durationMs: expect.any(Number),
        });
        expect(entry.durationMs as number).toBeGreaterThanOrEqual(30);
      }
    });

    it('sanitizes secrets and truncates long provider error messages', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async () =>
        errorResponse(
          400,
          undefined,
          `Authorization: Bearer ${SECRET} x-goog-api-key=${SECRET} ${'sensitive-detail '.repeat(40)}`,
        ),
      );

      await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      const failures = failureLogs(logs);
      expect(failures).toHaveLength(1);
      const message = failures[0].errorMessage as string;
      expect(message).not.toContain(SECRET);
      expect(message).not.toContain('Bearer [redacted] '.trim() + SECRET);
      expect(message.length).toBeLessThanOrEqual(300);
      expect(message).toContain('[redacted]');
      expect(message.endsWith('…')).toBe(true);
      expect(failures[0].retryable).toBe(false);
    });

    it('retries transient 503 errors up to MAX_COMMENTARY_ATTEMPTS and broadcasts failed status', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(2));
      const broadcastEvents: Array<Record<string, unknown>> = [];
      const fetchFn = vi.fn(async () => errorResponse(503));

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: (_matchId, event) => broadcastEvents.push(event),
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
      expect(broadcastEvents).toEqual([
        {
          type: 'commentary',
          seq: ball.seq,
          commentary: null,
          commentaryStatus: 'failed',
        },
      ]);
      const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
      expect(saved?.commentaryAttempts).toBe(MAX_COMMENTARY_ATTEMPTS);
      expect(saved?.commentaryStatus).toBe('failed');
    });

    it.each([400, 401, 403, 404])('does not retry permanent HTTP %i and still tries the alternate model once', async (status) => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async () => errorResponse(status));

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(fetchFn).toHaveBeenCalledTimes(2);
      const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
      expect(saved?.commentaryAttempts).toBe(1);
      expect(failureLogs(logs).every((entry) => entry.retryable === false)).toBe(true);
      expect(logs.some((log) => log.entry.event === 'commentary_exhausted')).toBe(true);
    });

    it('falls back to the alternate model after a permanent model-specific error', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async (url: string | URL) =>
        String(url).includes(MODEL_A) ? errorResponse(400) : okResponse('Alternate model delivers!'),
      );

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'ready', commentary: 'Alternate model delivers!' });
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(logs.some((log) => log.entry.event === 'commentary_model_fallback_succeeded')).toBe(true);
    });

    it('parses Retry-After in seconds and HTTP-date format and caps server-directed waiting', () => {
      expect(parseRetryAfterMs('3', 1000)).toBe(3000);
      expect(parseRetryAfterMs('0', 1000)).toBe(0);
      expect(parseRetryAfterMs(new Date(6500).toUTCString(), 1000)).toBe(5000);
      expect(parseRetryAfterMs(new Date(500).toUTCString(), 1000)).toBe(0);
      expect(parseRetryAfterMs('invalid', 1000)).toBeNull();
      expect(parseRetryAfterMs('-5', 1000)).toBeNull();
      expect(parseRetryAfterMs(null, 1000)).toBeNull();

      expect(computeCommentaryBackoff(2000, () => 0)).toBe(1500);
      expect(computeCommentaryBackoff(2000, () => 0.5)).toBe(2000);
      expect(computeCommentaryBackoff(2000, () => 1)).toBe(2500);
      expect(computeCommentaryBackoff(6000, () => 0)).toBe(4500);
      expect(computeCommentaryBackoff(12000, () => 1)).toBe(15000);
      expect(computeCommentaryBackoff(2000, () => 1, 1000)).toBe(1000);

      const cappedError = new CommentaryProviderError({
        message: 'slow down',
        httpStatus: 429,
        errorCode: 'HTTP_429',
        retryable: true,
        retryAfterMs: 25_000,
        durationMs: 10,
      });
      const shortRetryAfterError = new CommentaryProviderError({
        message: 'slow down',
        httpStatus: 503,
        errorCode: 'HTTP_503',
        retryable: true,
        retryAfterMs: 500,
        durationMs: 10,
      });
      expect(computeCommentaryWaitMs(cappedError, 1, [1000, 1000], 15_000, () => 0)).toBe(15_000);
      expect(computeCommentaryWaitMs(shortRetryAfterError, 1, [1000, 1000], 15_000, () => 0)).toBe(750);
    });

    it('respects a provider Retry-After header during real retries', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const fetchFn = vi.fn(async () => errorResponse(429, '1'));
      const { logger } = captureLogs();
      const started = Date.now();

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        maxRetryDelayMs: 15_000,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    });

    it('cools down a model on 429 and prefers the healthy alternate for subsequent balls', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      const calledModels: string[] = [];
      const fetchFn = vi.fn(async (url: string | URL) => {
        const target = String(url);
        if (target.includes(MODEL_A)) {
          calledModels.push(MODEL_A);
          return errorResponse(429);
        }
        calledModels.push(MODEL_B);
        return okResponse('Model B line');
      });
      const { logs, logger } = captureLogs();

      expect(
        (await generateCommentaryForBall(ball1, {
          apiKey: SECRET,
          models: MODELS,
          backoffMs: [0, 0],
          fetchFn: fetchFn as unknown as typeof fetch,
          broadcast: () => {},
          logger,
        })).status,
      ).toBe('ready');
      calledModels.length = 0;

      for (const ball of [ball2, ball3]) {
        const result = await generateCommentaryForBall(ball, {
          apiKey: SECRET,
          models: MODELS,
          backoffMs: [0, 0],
          fetchFn: fetchFn as unknown as typeof fetch,
          broadcast: () => {},
          logger,
        });
        expect(result).toEqual({ status: 'ready', commentary: 'Model B line' });
      }
      expect(calledModels).toEqual([MODEL_B, MODEL_B]);
      expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')).toHaveLength(1);
    });

    it('cools down a model only after repeated 503 errors', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      let clock = 1_000_000;
      const { logs, logger } = captureLogs();
      let bHealthy = false;
      const fetchFn = vi.fn(async (url: string | URL) => {
        if (String(url).includes(MODEL_A)) {
          return errorResponse(503);
        }
        return bHealthy ? okResponse('Model B recovered line') : errorResponse(503);
      });

      await generateCommentaryForBall(ball1, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      const cooldownLogs = logs.filter((log) => log.entry.event === 'commentary_model_cooldown');
      expect(cooldownLogs).toHaveLength(1);
      expect(cooldownLogs[0].entry).toMatchObject({
        reason: 'repeated_http_503',
        model: MODEL_A,
      });

      bHealthy = true;
      fetchFn.mockClear();
      const result = await generateCommentaryForBall(ball2, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(result).toEqual({ status: 'ready', commentary: 'Model B recovered line' });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(String(fetchFn.mock.calls[0][0])).toContain(MODEL_B);
    });

    it('allows recovery when cooldown expires and keeps cooldown state per model', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      let clock = 1_000_000;
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async (url: string | URL) => {
        if (String(url).includes(MODEL_A)) {
          return clock < 1_000_030 ? errorResponse(429) : okResponse('Model A recovered!');
        }
        return okResponse('Model B line');
      });

      await generateCommentaryForBall(ball1, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 30,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')[0].entry.model).toBe(MODEL_A);

      fetchFn.mockClear();
      await generateCommentaryForBall(ball2, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 30,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(String(fetchFn.mock.calls[0][0])).toContain(MODEL_B);

      clock += 40;
      fetchFn.mockClear();
      const recovered = await generateCommentaryForBall(ball3, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        modelCooldownMs: 30,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(recovered.commentary).toBe('Model A recovered!');
      expect(String(fetchFn.mock.calls[0][0])).toContain(MODEL_A);
    });

    it('keeps cooldown state independent per model', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      let clock = 1_000_000;
      const { logs, logger } = captureLogs();
      const calledModels: string[] = [];
      const fetchFn = vi.fn(async (url: string | URL) => {
        const target = String(url);
        calledModels.push(target.includes(MODEL_A) ? MODEL_A : MODEL_B);
        if (target.includes(MODEL_A)) {
          return clock < 1_000_030 ? errorResponse(429) : okResponse('Model A recovered!');
        }
        return okResponse('Model B line');
      });

      await generateCommentaryForBall(ball1, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 30,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')).toHaveLength(1);
      expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')[0].entry.model).toBe(MODEL_A);

      clock += 10;
      calledModels.length = 0;
      const second = await generateCommentaryForBall(ball2, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 30,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(second.commentary).toBe('Model B line');
      expect(calledModels).toEqual([MODEL_B]);

      clock += 40;
      calledModels.length = 0;
      const third = await generateCommentaryForBall(ball3, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        modelCooldownMs: 30,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(third.status).toBe('ready');
      expect(calledModels).toEqual([MODEL_A]);
    });

    it('uses a half-open recovery probe when all models are cooling down', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      let calls = 0;
      const fetchFn = vi.fn(async (url: string | URL) => {
        calls += 1;
        if (calls <= 2) {
          return errorResponse(429);
        }
        return okResponse(`Recovered via ${String(url).includes(MODEL_A) ? MODEL_A : MODEL_B}`);
      });
      const { logs, logger } = captureLogs();

      const first = await generateCommentaryForBall(ball1, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(first.status).toBe('ready');
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')).toHaveLength(2);

      fetchFn.mockClear();
      const second = await generateCommentaryForBall(ball2, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });
      expect(second.status).toBe('ready');
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('respects the concurrency cap and FIFO queue', async () => {
      setEnv('COMMENTARY_MAX_CONCURRENT_JOBS', '2');
      await seedDemoMatch();
      const balls = [];
      for (let seq = 1; seq <= 5; seq += 1) {
        balls.push((await commitDelivery('demo', normalDraft(seq))).ball);
      }
      let inFlight = 0;
      let maxInFlight = 0;
      const startOrder: number[] = [];
      const fetchFn = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          contents: Array<{ parts: Array<{ text: string }> }>;
        };
        const seq = Number(body.contents[0].parts[0].text.match(/Runs off bat: (\d+)/)?.[1]);
        startOrder.push(seq);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 40));
        inFlight -= 1;
        return okResponse(`Line for ${seq}`);
      });
      const { logger } = captureLogs();

      for (const ball of balls) {
        enqueueBallCommentary(ball, {
          apiKey: SECRET,
          models: [MODEL_A],
          backoffMs: [0, 0],
          fetchFn: fetchFn as unknown as typeof fetch,
          broadcast: () => {},
          logger,
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      await vi.waitFor(async () => {
        expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'ready' })).toBe(5);
      });
      expect(maxInFlight).toBe(2);
      expect(startOrder).toEqual([1, 2, 3, 4, 5]);
      expect(fetchFn).toHaveBeenCalledTimes(5);
    });

    it('deduplicates duplicate ball requests and releases concurrency slots after failures', async () => {
      setEnv('COMMENTARY_MAX_CONCURRENT_JOBS', '2');
      await seedDemoMatch();
      const balls = [];
      for (let seq = 1; seq <= 4; seq += 1) {
        balls.push((await commitDelivery('demo', normalDraft(seq))).ball);
      }
      const callsBySeq = new Map<number, number>();
      let inFlight = 0;
      let maxInFlight = 0;
      const fetchFn = vi.fn(async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as {
          contents: Array<{ parts: Array<{ text: string }> }>;
        };
        const seq = Number(body.contents[0].parts[0].text.match(/Runs off bat: (\d+)/)?.[1]);
        callsBySeq.set(seq, (callsBySeq.get(seq) ?? 0) + 1);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 15));
        inFlight -= 1;
        return seq <= 2 ? errorResponse(503) : okResponse('Line after recovery');
      });
      const { logger } = captureLogs();

      const options = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      };
      enqueueBallCommentary(balls[0], options);
      enqueueBallCommentary(balls[0], options);
      enqueueBallCommentary(balls[1], options);
      enqueueBallCommentary(balls[2], options);
      enqueueBallCommentary(balls[3], options);

      await vi.waitFor(async () => {
        expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: { $in: ['ready', 'failed'] } })).toBe(4);
      });
      expect(callsBySeq.get(1)).toBe(MAX_COMMENTARY_ATTEMPTS);
      expect(callsBySeq.get(2)).toBe(MAX_COMMENTARY_ATTEMPTS);
      expect(callsBySeq.get(3)).toBe(1);
      expect(callsBySeq.get(4)).toBe(1);
      expect(maxInFlight).toBeLessThanOrEqual(2);
      expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'failed' })).toBe(2);
      expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'ready' })).toBe(2);
    });

    it('keeps simulator, WebSocket feed and persisted balls independent of a Gemini outage', async () => {
      setEnv('GOOGLE_AI_API_KEY', SECRET);
      setEnv('GEMMA_COMMENTARY_MODEL_A', MODEL_A);
      setEnv('GEMMA_COMMENTARY_MODEL_B', MODEL_B);
      vi.stubGlobal('fetch', vi.fn(async () => errorResponse(503)));

      await seedDemoMatch();
      const app = createApp('http://localhost:5173', 'test-secret');
      testServer = createServer(app);
      const port = await new Promise<number>((resolve) => {
        testServer!.listen(0, '127.0.0.1', () => resolve((testServer!.address() as AddressInfo).port));
      });
      attachWebSocketServer(
        testServer,
        async () => {
          await startSimulator('demo', 60);
        },
        () => {},
      );

      const viewer = await connectViewer(port, 'matchId=demo');
      const events = await viewer.waitForCount(3, 5000);

      expect(events.map((event) => event.type)).toEqual(['ball', 'ball', 'ball']);
      expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
      expect(isSimulatorRunning('demo')).toBe(true);
      expect(await BallModel.countDocuments({ matchId: 'demo' })).toBe(3);
      expect((await MatchModel.findOne({ matchId: 'demo' }))?.lastSeq).toBe(3);
      const balls = await BallModel.find({ matchId: 'demo' }).sort({ seq: 1 });
      expect(balls.every((ball) => ball.commentary === null)).toBe(true);

      await stopSimulator('demo');
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(await BallModel.countDocuments({ matchId: 'demo' })).toBe(3);
      expect(viewer.events.filter((event) => event.type === 'ball').map((event) => event.seq)).toEqual([1, 2, 3]);
    });

    it.each([429, 503])('immediately tries the eligible alternate on HTTP %i without waiting for backoff', async (status) => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const calledModels: string[] = [];
      const started = Date.now();
      const fetchFn = vi.fn(async (url: string | URL) => {
        const target = String(url);
        calledModels.push(target.includes(MODEL_A) ? MODEL_A : MODEL_B);
        return target.includes(MODEL_A) ? errorResponse(status) : okResponse('Alternate covers it!');
      });

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [60_000, 60_000],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'ready', commentary: 'Alternate covers it!' });
      expect(calledModels).toEqual([MODEL_A, MODEL_B]);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(logs.some((log) => log.entry.event === 'commentary_model_fallback_succeeded')).toBe(true);
      const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
      expect(saved?.commentaryAttempts).toBe(1);
    });

    it('immediately tries the alternate on network errors and timeouts', async () => {
      await seedDemoMatch();
      const { ball: networkBall } = await commitDelivery('demo', normalDraft(1));
      const { ball: timeoutBall } = await commitDelivery('demo', normalDraft(4));
      const calledModels: string[] = [];
      let aborted = false;
      let phase: 'network' | 'timeout' = 'network';
      const fetchFn = vi.fn(async (url: string | URL, init?: RequestInit) => {
        const target = String(url);
        const model = target.includes(MODEL_A) ? MODEL_A : MODEL_B;
        calledModels.push(model);
        if (model === MODEL_A) {
          if (phase === 'network') {
            throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' });
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              aborted = true;
              reject(new Error('aborted'));
            });
          });
        }
        return okResponse('Recovered on alternate!');
      });

      const networkResult = await generateCommentaryForBall(networkBall, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [60_000, 60_000],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
      });
      expect(networkResult.status).toBe('ready');

      phase = 'timeout';
      resetCommentaryState();
      calledModels.length = 0;
      const timeoutResult = await generateCommentaryForBall(timeoutBall, {
        apiKey: SECRET,
        models: MODELS,
        timeoutMs: 40,
        backoffMs: [60_000, 60_000],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
      });
      expect(timeoutResult.status).toBe('ready');
      expect(aborted).toBe(true);
      expect(calledModels).toEqual([MODEL_A, MODEL_B]);
    });

    it('never retries cooling models and caps total provider calls at three across persisted attempts', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const calledModels: string[] = [];
      const fetchFn = vi.fn(async (url: string | URL) => {
        const target = String(url);
        calledModels.push(target.includes(MODEL_A) ? MODEL_A : MODEL_B);
        return target.includes(MODEL_A) ? errorResponse(429) : errorResponse(503);
      });

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 60_000,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      });

      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(calledModels).toEqual([MODEL_A, MODEL_B, MODEL_B]);
      expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
      expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')).toHaveLength(2);
      const saved = await BallModel.findOne({ matchId: 'demo', seq: ball.seq });
      expect(saved?.commentaryStatus).toBe('failed');
      expect(saved?.commentaryAttempts).toBeLessThanOrEqual(MAX_COMMENTARY_ATTEMPTS);
    });

    it('uses the half-open probe on the next attempt when all models are cooling down', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      let clock = 1_000_000;
      const calledModels: string[] = [];
      const fetchFn = vi.fn(async (url: string | URL) => {
        const target = String(url);
        calledModels.push(target.includes(MODEL_A) ? MODEL_A : MODEL_B);
        return calledModels.length <= 2 ? errorResponse(429) : okResponse('Half-open recovery!');
      });

      const result = await generateCommentaryForBall(ball, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 60_000,
        now: () => clock,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
      });

      expect(result).toEqual({ status: 'ready', commentary: 'Half-open recovery!' });
      expect(calledModels).toEqual([MODEL_A, MODEL_B, MODEL_A]);
      expect(fetchFn).toHaveBeenCalledTimes(MAX_COMMENTARY_ATTEMPTS);
    });

    it('bounds the queue, logs saturation without secrets, and keeps rejected balls pending for recovery', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      const { logs, logger } = captureLogs();
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
        }
        return okResponse('Queued line');
      });
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
        maxConcurrentJobs: 1,
        maxQueueSize: 1,
      };

      enqueueBallCommentary(ball1, options);
      enqueueBallCommentary(ball2, options);
      enqueueBallCommentary(ball3, options);

      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
      const saturated = logs.filter((log) => log.entry.event === 'commentary_queue_saturated');
      expect(saturated).toHaveLength(1);
      expect(saturated[0].entry).toMatchObject({
        matchId: 'demo',
        seq: ball3.seq,
        activeJobs: 1,
        queuedJobs: 1,
        maxQueueSize: 1,
      });
      expect(JSON.stringify(logs)).not.toContain(SECRET);
      expect((await BallModel.findOne({ matchId: 'demo', seq: ball3.seq }))?.commentaryStatus).toBe('pending');

      releaseFirst();
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ matchId: 'demo', seq: ball2.seq }))?.commentaryStatus).toBe('ready');
      });
      expect((await BallModel.findOne({ matchId: 'demo', seq: ball3.seq }))?.commentaryStatus).toBe('pending');

      expect(await recoverPendingCommentary('demo', options)).toBe(1);
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ matchId: 'demo', seq: ball3.seq }))?.commentaryStatus).toBe('ready');
      });
    });

    it.each(['different_failure', 'success'] as const)(
      'resets the consecutive-503 counter after a %s',
      async (interruption) => {
        await seedDemoMatch();
        const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
        const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
        const { logs, logger } = captureLogs();
        const responses =
          interruption === 'different_failure'
            ? [errorResponse(503), errorResponse(500), errorResponse(503), errorResponse(503)]
            : [errorResponse(503), okResponse('Model A line'), errorResponse(503), errorResponse(503)];
        const fetchFn = vi.fn(async () => responses.shift() ?? errorResponse(500));
        const options: CommentaryOptions = {
          apiKey: SECRET,
          models: [MODEL_A],
          backoffMs: [0, 0],
          modelCooldownMs: 60_000,
          fetchFn: fetchFn as unknown as typeof fetch,
          broadcast: () => {},
          logger,
        };

        await generateCommentaryForBall(ball1, options);
        expect(logs.filter((log) => log.entry.event === 'commentary_model_cooldown')).toHaveLength(0);

        await generateCommentaryForBall(ball2, options);
        const cooldowns = logs.filter((log) => log.entry.event === 'commentary_model_cooldown');
        expect(cooldowns).toHaveLength(1);
          expect(cooldowns[0].entry).toMatchObject({
            model: MODEL_A,
            reason: 'repeated_http_503',
            attempt: interruption === 'different_failure' ? 1 : 2,
          });
        },
      );

    it('atomically fails a pending ball whose attempts are exhausted and broadcasts once', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      await BallModel.updateOne(
        { _id: ball._id },
        { $set: { commentaryAttempts: MAX_COMMENTARY_ATTEMPTS } },
      );
      const broadcastEvents: Array<Record<string, unknown>> = [];
      const fetchFn = vi.fn(async () => okResponse('should not be called'));
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: (_matchId, event) => broadcastEvents.push(event),
        logger,
      };

      const result = await generateCommentaryForBall(ball, options);
      expect(result).toEqual({ status: 'failed', commentary: null });
      expect(fetchFn).not.toHaveBeenCalled();
      expect((await BallModel.findOne({ _id: ball._id }))?.commentaryStatus).toBe('failed');
      expect(broadcastEvents).toEqual([
        { type: 'commentary', seq: ball.seq, commentary: null, commentaryStatus: 'failed' },
      ]);
      expect(
        logs.some(
          (log) =>
            log.entry.event === 'commentary_marked_failed' &&
            log.entry.reason === 'attempts_exhausted' &&
            log.entry.seq === ball.seq,
        ),
      ).toBe(true);

      const duplicate = await generateCommentaryForBall(ball, options);
      expect(duplicate).toEqual({ status: 'failed', commentary: null });
      expect(broadcastEvents).toHaveLength(1);
    });

    it('recovers pending balls after a simulated crash with partial or exhausted attempts', async () => {
      await seedDemoMatch();
      const { ball: partialBall } = await commitDelivery('demo', normalDraft(1));
      const { ball: exhaustedBall } = await commitDelivery('demo', normalDraft(4));
      await BallModel.updateOne({ _id: partialBall._id }, { $set: { commentaryAttempts: 2 } });
      await BallModel.updateOne(
        { _id: exhaustedBall._id },
        { $set: { commentaryAttempts: MAX_COMMENTARY_ATTEMPTS } },
      );
      const broadcastEvents: Array<Record<string, unknown>> = [];
      const fetchFn = vi.fn(async () => okResponse('Recovered after crash'));
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        modelCooldownMs: 60_000,
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: (_matchId, event) => broadcastEvents.push(event),
      };

      const recovered = await recoverPendingCommentary('demo', options);
      expect(recovered).toBe(2);
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ _id: partialBall._id }))?.commentaryStatus).toBe('ready');
        expect((await BallModel.findOne({ _id: exhaustedBall._id }))?.commentaryStatus).toBe('failed');
      });
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(broadcastEvents).toEqual([
        { type: 'commentary', seq: exhaustedBall.seq, commentary: null, commentaryStatus: 'failed' },
        { type: 'commentary', seq: partialBall.seq, commentary: 'Recovered after crash', commentaryStatus: 'ready' },
      ]);
      expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'pending' })).toBe(0);
    });

    it('periodically recovers a ball rejected by a saturated queue and stops cleanly', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
        }
        return okResponse('Recovered from periodic sweep');
      });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
        maxConcurrentJobs: 1,
        maxQueueSize: 1,
        recoveryIntervalMs: 60,
        maxPendingMs: 5_000,
      };

      enqueueBallCommentary(ball1, options);
      enqueueBallCommentary(ball2, options);
      enqueueBallCommentary(ball3, options);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
      expect((await BallModel.findOne({ _id: ball3._id }))?.commentaryStatus).toBe('pending');

      const stop = startPeriodicCommentaryRecovery('demo', options);
      releaseFirst();
      await vi.waitFor(
        async () => {
          expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'ready' })).toBe(3);
        },
        { timeout: 5_000 },
      );
      stop();
      stopPeriodicCommentaryRecovery('demo');

      expect(logs.some((log) => log.entry.event === 'commentary_recovery_sweep_started')).toBe(true);
      expect(logs.some((log) => log.entry.event === 'commentary_recovery_sweep_completed')).toBe(true);
      expect(
        logs.some(
          (log) =>
            log.entry.event === 'commentary_recovery_job_enqueued' && log.entry.seq === ball3.seq,
        ),
      ).toBe(true);
      expect(JSON.stringify(logs)).not.toContain(SECRET);
    });

    it('prevents duplicate recovery jobs and overlapping recovery sweeps', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchFn = vi.fn(async () => {
        await gate;
        return okResponse('Only once');
      });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      };

      enqueueBallCommentary(ball, options);
      const [first, second] = await Promise.all([
        runCommentaryRecoverySweep('demo', options),
        runCommentaryRecoverySweep('demo', options),
      ]);
      expect(first.enqueued + second.enqueued).toBeLessThanOrEqual(1);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));

      release();
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ _id: ball._id }))?.commentaryStatus).toBe('ready');
      });
      expect(
        logs.filter(
          (log) => log.entry.event === 'commentary_job_enqueued' && log.entry.seq === ball.seq,
        ),
      ).toHaveLength(1);
    });

    it('prefers a healthy alternate model based on provider availability history', async () => {
      await seedDemoMatch();
      const { ball: degradedBall } = await commitDelivery('demo', normalDraft(1));
      const { ball: nextBall } = await commitDelivery('demo', normalDraft(4));
      const calledModels: string[] = [];
      let calls = 0;
      const fetchFn = vi.fn(async (url: string | URL) => {
        calls += 1;
        const model = String(url).includes(MODEL_A) ? MODEL_A : MODEL_B;
        calledModels.push(model);
        if (calls === 1) {
          return errorResponse(400);
        }
        return okResponse('Healthy alternate wins');
      });

      const first = await generateCommentaryForBall(degradedBall, {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
      });
      expect(first.status).toBe('failed');

      calledModels.length = 0;
      const second = await generateCommentaryForBall(nextBall, {
        apiKey: SECRET,
        models: MODELS,
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
      });
      expect(second.status).toBe('ready');
      expect(calledModels).toEqual([MODEL_B]);
    });

    it('fails a permanently saturated pending ball after the max pending wait', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
        }
        return okResponse('Line');
      });
      const broadcastEvents: Array<Record<string, unknown>> = [];
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: (_matchId, event) => broadcastEvents.push(event),
        logger,
        maxConcurrentJobs: 1,
        maxQueueSize: 1,
        maxPendingMs: 10,
      };

      enqueueBallCommentary(ball1, options);
      enqueueBallCommentary(ball2, options);
      enqueueBallCommentary(ball3, options);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
      expect(
        logs.some(
          (log) =>
            log.entry.event === 'commentary_queue_saturated' &&
            log.entry.seq === ball3.seq &&
            log.entry.activeJobs === 1 &&
            log.entry.queuedJobs === 1 &&
            log.entry.maxQueueSize === 1,
        ),
      ).toBe(true);

      releaseFirst();
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ _id: ball2._id }))?.commentaryStatus).toBe('ready');
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const result = await runCommentaryRecoverySweep('demo', options);
      expect(result.terminalized).toBe(1);
      expect((await BallModel.findOne({ _id: ball3._id }))?.commentaryStatus).toBe('failed');
      expect(broadcastEvents).toContainEqual({
        type: 'commentary',
        seq: ball3.seq,
        commentary: null,
        commentaryStatus: 'failed',
      });
      expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'pending' })).toBe(0);
      expect(JSON.stringify(logs)).not.toContain(SECRET);
    });

    it('emits structured lifecycle logs without leaking secrets', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { logs, logger } = captureLogs();
      const fetchFn = vi.fn(async () => errorResponse(503, '0'));
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      };

      enqueueBallCommentary(ball, options);
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ _id: ball._id }))?.commentaryStatus).toBe('failed');
      });

      const events = logs.map((log) => log.entry.event);
      expect(events).toContain('commentary_job_enqueued');
      expect(events).toContain('commentary_job_started');
      expect(events).toContain('commentary_attempt_started');
      expect(events).toContain('commentary_generation_failed');
      expect(events).toContain('commentary_retry_scheduled');
      expect(events).toContain('commentary_marked_failed');
      expect(logs.some((log) => log.entry.event === 'commentary_attempt_started' && log.entry.seq === ball.seq && log.entry.model === MODEL_A)).toBe(true);
      expect(logs.some((log) => log.entry.event === 'commentary_retry_scheduled' && log.entry.waitMs === 0)).toBe(true);
      expect(JSON.stringify(logs)).not.toContain(SECRET);
    });

    it('defines the compound commentary recovery index', async () => {
      expect(await BallModel.collection.indexExists('matchId_1_commentaryStatus_1_seq_1')).toBe(true);
    });

    it('reads a bounded shutdown grace period from the environment', () => {
      setEnv('COMMENTARY_SHUTDOWN_GRACE_MS', 'bad');
      expect(getCommentaryShutdownGraceMs()).toBe(5_000);
      setEnv('COMMENTARY_SHUTDOWN_GRACE_MS', '0');
      expect(getCommentaryShutdownGraceMs()).toBe(0);
      setEnv('COMMENTARY_SHUTDOWN_GRACE_MS', '30001');
      expect(getCommentaryShutdownGraceMs()).toBe(5_000);
      setEnv('COMMENTARY_SHUTDOWN_GRACE_MS', '1200');
      expect(getCommentaryShutdownGraceMs()).toBe(1_200);
    });

    it('reaches eligible pending records beyond the first batch without duplicate jobs', async () => {
      await seedDemoMatch();
      const balls = [];
      for (let i = 1; i <= 105; i += 1) {
        balls.push((await commitDelivery('demo', normalDraft(i))).ball);
      }
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchFn = vi.fn(async () => {
        await gate;
        return okResponse('Recovered deep ball');
      });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
        maxConcurrentJobs: 1,
        maxQueueSize: 200,
      };

      for (const ball of balls.slice(0, 100)) {
        enqueueBallCommentary(ball, options);
      }
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));

      const result = await runCommentaryRecoverySweep('demo', options);
      expect(result.enqueued).toBe(5);
      expect(result.inspected).toBe(105);
      expect(result.pages).toBeGreaterThanOrEqual(2);
      expect(
        logs.some((log) => log.entry.event === 'commentary_recovery_job_enqueued' && log.entry.seq === 101),
      ).toBe(true);
      expect(
        logs.some((log) => log.entry.event === 'commentary_recovery_job_enqueued' && log.entry.seq === 105),
      ).toBe(true);

      release();
      await vi.waitFor(
        async () => {
          expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'ready' })).toBe(105);
        },
        { timeout: 10_000 },
      );
      expect(fetchFn).toHaveBeenCalledTimes(105);
    });

    it('prunes stale saturation timestamps for balls that are no longer pending', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchFn = vi.fn(async () => {
        await gate;
        return okResponse('Line');
      });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
        maxConcurrentJobs: 1,
        maxQueueSize: 1,
        maxPendingMs: 10,
      };

      enqueueBallCommentary(ball1, options);
      enqueueBallCommentary(ball2, options);
      enqueueBallCommentary(ball3, options);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));
      expect(
        logs.some(
          (log) => log.entry.event === 'commentary_queue_saturated' && log.entry.seq === ball3.seq,
        ),
      ).toBe(true);

      await BallModel.updateOne({ _id: ball3._id }, { $set: { commentaryStatus: 'failed' } });
      release();
      await vi.waitFor(async () => {
        expect((await BallModel.findOne({ _id: ball2._id }))?.commentaryStatus).toBe('ready');
      });

      const result = await runCommentaryRecoverySweep('demo', options);
      expect(result.pruned).toBe(1);
      expect(logs.some((log) => log.entry.event === 'commentary_saturation_pruned' && log.entry.pruned === 1)).toBe(true);
      expect(logs.filter((log) => log.entry.event === 'commentary_marked_failed' && log.entry.seq === ball3.seq)).toHaveLength(0);
    });

    it('preserves active saturation entries while the rejected ball remains pending', async () => {
      await seedDemoMatch();
      const { ball: ball1 } = await commitDelivery('demo', normalDraft(1));
      const { ball: ball2 } = await commitDelivery('demo', normalDraft(4));
      const { ball: ball3 } = await commitDelivery('demo', normalDraft(6));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchFn = vi.fn(async () => {
        await gate;
        return okResponse('Line');
      });
      const broadcastEvents: Array<Record<string, unknown>> = [];
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: (_matchId, event) => broadcastEvents.push(event),
        logger,
        maxConcurrentJobs: 1,
        maxQueueSize: 1,
        maxPendingMs: 60_000,
      };

      enqueueBallCommentary(ball1, options);
      enqueueBallCommentary(ball2, options);
      enqueueBallCommentary(ball3, options);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));

      const first = await runCommentaryRecoverySweep('demo', options);
      expect(first.pruned).toBe(0);
      expect(first.terminalized).toBe(0);
      expect((await BallModel.findOne({ _id: ball3._id }))?.commentaryStatus).toBe('pending');

      const second = await runCommentaryRecoverySweep('demo', { ...options, maxPendingMs: 0 });
      expect(second.terminalized).toBe(1);
      expect((await BallModel.findOne({ _id: ball3._id }))?.commentaryStatus).toBe('failed');
      expect(broadcastEvents).toContainEqual({
        type: 'commentary',
        seq: ball3.seq,
        commentary: null,
        commentaryStatus: 'failed',
      });
      expect(logs.some((log) => log.entry.event === 'commentary_marked_failed' && log.entry.reason === 'queue_saturation_timeout')).toBe(true);

      release();
      await vi.waitFor(async () => {
        expect(await BallModel.countDocuments({ matchId: 'demo', commentaryStatus: 'ready' })).toBe(2);
      });
    });

    it('drains active commentary jobs within the grace period and stops accepting new work', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      const { ball: ignored } = await commitDelivery('demo', normalDraft(4));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchFn = vi.fn(async () => {
        await gate;
        return okResponse('Drained line');
      });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      };

      enqueueBallCommentary(ball, options);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));

      const drainPromise = shutdownCommentary(2_000, logger);
      enqueueBallCommentary(ignored, options);
      expect(await runCommentaryRecoverySweep('demo', options)).toMatchObject({
        inspected: 0,
        enqueued: 0,
        terminalized: 0,
        pruned: 0,
      });
      release();

      const result = await drainPromise;
      expect(result.finished).toBe(true);
      expect(result.remaining).toBe(0);
      expect(logs.some((log) => log.entry.event === 'commentary_shutdown_drain_completed')).toBe(true);
      expect((await BallModel.findOne({ _id: ball._id }))?.commentaryStatus).toBe('ready');
      expect((await BallModel.findOne({ _id: ignored._id }))?.commentaryStatus).toBe('pending');
    });

    it('bounds shutdown when active jobs do not finish within the grace period', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const fetchFn = vi.fn(async () => {
        await gate;
        return okResponse('Slow line');
      });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: fetchFn as unknown as typeof fetch,
        broadcast: () => {},
        logger,
      };

      enqueueBallCommentary(ball, options);
      await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));

      const startedAt = Date.now();
      try {
        const result = await shutdownCommentary(40, logger);
        expect(result.finished).toBe(false);
        expect(result.remaining).toBe(1);
        expect(Date.now() - startedAt).toBeLessThan(1_000);
        expect(logs.some((log) => log.entry.event === 'commentary_shutdown_drain_timeout')).toBe(true);
      } finally {
        release();
      }
    });

    it('stops the periodic recovery timer during shutdown', async () => {
      await seedDemoMatch();
      const { ball } = await commitDelivery('demo', normalDraft(4));
      await BallModel.updateOne({ _id: ball._id }, { $set: { commentaryAttempts: MAX_COMMENTARY_ATTEMPTS } });
      const { logs, logger } = captureLogs();
      const options: CommentaryOptions = {
        apiKey: SECRET,
        models: [MODEL_A],
        backoffMs: [0, 0],
        fetchFn: vi.fn() as unknown as typeof fetch,
        broadcast: () => {},
        logger,
        recoveryIntervalMs: 30,
      };

      startPeriodicCommentaryRecovery('demo', options);
      await vi.waitFor(
        () => expect(logs.filter((log) => log.entry.event === 'commentary_recovery_sweep_started').length).toBeGreaterThanOrEqual(1),
        { timeout: 2_000 },
      );
      await shutdownCommentary(100, logger);
      const sweepsAtShutdown = logs.filter((log) => log.entry.event === 'commentary_recovery_sweep_started').length;
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(logs.filter((log) => log.entry.event === 'commentary_recovery_sweep_started')).toHaveLength(sweepsAtShutdown);
      expect((await BallModel.findOne({ _id: ball._id }))?.commentaryStatus).toBe('failed');
    });
  });
});
