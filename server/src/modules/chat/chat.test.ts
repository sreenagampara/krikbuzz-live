import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../../app.js';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { ChatModel } from '../../models/Chat.js';
import { MatchModel } from '../../models/Match.js';
import { UserModel } from '../../models/User.js';
import { closeAllViewers } from '../../websocket/registry.js';
import { connectViewer, startTestServer } from '../../websocket/testHelpers.js';
import { seedDemoMatch } from '../matches/matchService.js';
import { shutdownSimulators } from '../simulator/simulator.js';
import { DECISIONS_API_URL, moderateChatMessage, ModerationUnavailableError } from './moderation.js';
import { resetChatRateLimits } from './rateLimit.js';

const JWT_SECRET = 'phase5-chat-test-secret';
const app = createApp('http://localhost:5173', JWT_SECRET);

let emailSequence = 0;

async function createFan(name: string): Promise<{ id: string; token: string; name: string }> {
  emailSequence += 1;
  const response = await request(app)
    .post('/api/auth/signup')
    .send({ name, email: `chatfan${emailSequence}@example.com`, password: 'password123' });
  expect(response.status).toBe(201);
  return { id: response.body.user.id, token: response.body.token, name };
}

function mockDecision(choice: 'allow' | 'block', confidence = 0.96) {
  const probabilities =
    choice === 'allow'
      ? { allow: confidence, block: Number((1 - confidence).toFixed(2)) }
      : { allow: Number((1 - confidence).toFixed(2)), block: confidence };
  return vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        answers: {
          moderation: {
            type: 'choice',
            choice,
            probabilities,
            confidence,
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ),
  );
}

describe('Phase 5 fan chat, rate limiting and Gemini Decision 2 moderation', () => {
  let mongoServer: import('mongodb-memory-server').MongoMemoryServer;
  let testServer: Awaited<ReturnType<typeof startTestServer>> | undefined;
  const originalKey = process.env.GOOGLE_AI_API_KEY;
  const originalModel = process.env.GEMINI_DECISION_MODEL;

  beforeAll(async () => {
    mongoServer = await import('mongodb-memory-server').then(({ MongoMemoryServer }) =>
      MongoMemoryServer.create(),
    );
    await connectToDatabase(mongoServer.getUri());
    await UserModel.syncIndexes();
    await MatchModel.syncIndexes();
    await ChatModel.syncIndexes();
  }, 300000);

  beforeEach(() => {
    process.env.GOOGLE_AI_API_KEY = 'test-api-key';
    process.env.GEMINI_DECISION_MODEL = 'gemini-decision-2';
    resetChatRateLimits();
  });

  afterEach(async () => {
    closeAllViewers();
    shutdownSimulators();
    await new Promise((resolve) => setTimeout(resolve, 40));
    vi.restoreAllMocks();
    await ChatModel.deleteMany({});
    await MatchModel.deleteMany({});
    await UserModel.deleteMany({});
    if (testServer) {
      await testServer.close();
      testServer = undefined;
    }
    if (originalKey === undefined) {
      delete process.env.GOOGLE_AI_API_KEY;
    } else {
      process.env.GOOGLE_AI_API_KEY = originalKey;
    }
    if (originalModel === undefined) {
      delete process.env.GEMINI_DECISION_MODEL;
    } else {
      process.env.GEMINI_DECISION_MODEL = originalModel;
    }
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('defines the compound index for newest-first chat pagination', () => {
    const indexes = ChatModel.schema.indexes();
    expect(indexes).toContainEqual([{ matchId: 1, createdAt: -1, _id: -1 }, expect.any(Object)]);
  });

  it('enforces authentication and input validation on chat routes', async () => {
    await seedDemoMatch();
    const fan = await createFan('Auth Fan');

    expect((await request(app).get('/api/matches/demo/chat')).status).toBe(401);
    expect((await request(app).post('/api/matches/demo/chat').send({ text: 'Hello' })).status).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/matches/demo/chat')
          .set('Authorization', `Bearer ${fan.token}`)
          .send({ text: '   ' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/matches/demo/chat')
          .set('Authorization', `Bearer ${fan.token}`)
          .send({ text: 'Hello', role: 'admin' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post('/api/matches/missing/chat')
          .set('Authorization', `Bearer ${fan.token}`)
          .send({ text: 'Hello' })
      ).status,
    ).toBe(404);
    expect(
      (await request(app).get('/api/matches/missing/chat').set('Authorization', `Bearer ${fan.token}`))
        .status,
    ).toBe(404);
  });

  it('saves and broadcasts allowed messages including ordinary cricket criticism', async () => {
    await seedDemoMatch();
    const fan = await createFan('Cricket Fan');
    testServer = await startTestServer();
    const viewer = await connectViewer(testServer.port, 'matchId=demo');

    const fetchSpy = mockDecision('allow', 0.99);
    const response = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan.token}`)
      .send({ text: 'That bowling line was too short, terrible field placement.' });

    expect(response.status).toBe(201);
    expect(fetchSpy).toHaveBeenCalledWith(
      DECISIONS_API_URL,
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ 'x-goog-api-key': 'test-api-key' }),
      }),
    );
    expect(response.body.message).toMatchObject({
      matchId: 'demo',
      userId: fan.id,
      userName: 'Cricket Fan',
      text: 'That bowling line was too short, terrible field placement.',
    });

    const event = await viewer.waitFor((item) => item.type === 'chat');
    expect(event).toEqual({
      type: 'chat',
      message: {
        id: response.body.message.id,
        userId: fan.id,
        userName: 'Cricket Fan',
        text: 'That bowling line was too short, terrible field placement.',
        createdAt: response.body.message.createdAt,
      },
    });
    expect(await ChatModel.countDocuments({ matchId: 'demo' })).toBe(1);
  });

  it('blocks abusive messages with HTTP 422 without saving or broadcasting', async () => {
    await seedDemoMatch();
    const fan = await createFan('Blocked Fan');
    testServer = await startTestServer();
    const viewer = await connectViewer(testServer.port, 'matchId=demo');

    mockDecision('block', 0.97);
    const response = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan.token}`)
      .send({ text: 'Abusive message content' });

    expect(response.status).toBe(422);
    expect(response.body).toEqual({ error: 'Message blocked by moderation' });
    expect(await ChatModel.countDocuments({ matchId: 'demo' })).toBe(0);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(viewer.events.filter((item) => item.type === 'chat')).toEqual([]);
  });

  it('enforces 5 messages per 10 seconds per user, counting blocked messages', async () => {
    await seedDemoMatch();
    const fan = await createFan('Fast Fan');
    const other = await createFan('Other Fan');

    for (let i = 0; i < 4; i += 1) {
      mockDecision('allow');
      const res = await request(app)
        .post('/api/matches/demo/chat')
        .set('Authorization', `Bearer ${fan.token}`)
        .send({ text: `Message ${i + 1}` });
      expect(res.status).toBe(201);
    }

    // 5th attempt is blocked but MUST consume the 5th rate-limit slot.
    mockDecision('block');
    const fifth = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan.token}`)
      .send({ text: 'Blocked fifth message' });
    expect(fifth.status).toBe(422);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const sixth = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan.token}`)
      .send({ text: 'Should hit rate limit' });
    expect(sixth.status).toBe(429);
    expect(fetchSpy).not.toHaveBeenCalled();

    // A different user has an independent rate-limit bucket.
    mockDecision('allow');
    const otherRes = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${other.token}`)
      .send({ text: 'Hello from another fan' });
    expect(otherRes.status).toBe(201);
  });

  it('fails closed with HTTP 503 when Decisions API is missing config or unavailable', async () => {
    await seedDemoMatch();
    const fan = await createFan('FailClosed Fan');
    testServer = await startTestServer();
    const viewer = await connectViewer(testServer.port, 'matchId=demo');

    // Missing API key
    delete process.env.GOOGLE_AI_API_KEY;
    const missingKey = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan.token}`)
      .send({ text: 'Should fail closed' });
    expect(missingKey.status).toBe(503);

    // Provider 500 error
    process.env.GOOGLE_AI_API_KEY = 'test-api-key';
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'internal error' }), { status: 500 }),
    );
    const providerErr = await request(app)
      .post('/api/matches/demo/chat')
      .set('Authorization', `Bearer ${fan.token}`)
      .send({ text: 'Provider failed' });
    expect(providerErr.status).toBe(503);

    // Malformed response (missing answer)
    await expect(
      moderateChatMessage('hello', {
        apiKey: 'key',
        model: 'gemini-decision-2',
        fetchFn: async () => new Response(JSON.stringify({ answers: {} }), { status: 200 }),
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    // Invalid/missing confidence fails closed
    await expect(
      moderateChatMessage('hello', {
        apiKey: 'key',
        model: 'gemini-decision-2',
        fetchFn: async () =>
          new Response(
            JSON.stringify({ answers: { moderation: { type: 'choice', choice: 'allow' } } }),
            { status: 200 },
          ),
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    // Out-of-range confidence fails closed
    await expect(
      moderateChatMessage('hello', {
        apiKey: 'key',
        model: 'gemini-decision-2',
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              answers: { moderation: { type: 'choice', choice: 'allow', confidence: 1.2 } },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    // Wrong question type fails closed
    await expect(
      moderateChatMessage('hello', {
        apiKey: 'key',
        model: 'gemini-decision-2',
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              answers: { moderation: { type: 'noul', choice: 'allow', confidence: 0.95 } },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    // Regression: response containing only legacy `selected` (without `choice`) must be rejected
    await expect(
      moderateChatMessage('hello', {
        apiKey: 'key',
        model: 'gemini-decision-2',
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              answers: { moderation: { type: 'choice', selected: 'allow', confidence: 0.98 } },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    // Unknown choice value fails closed
    await expect(
      moderateChatMessage('hello', {
        apiKey: 'key',
        model: 'gemini-decision-2',
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              answers: { moderation: { type: 'choice', choice: 'review', confidence: 0.9 } },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toBeInstanceOf(ModerationUnavailableError);

    expect(await ChatModel.countDocuments({ matchId: 'demo' })).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(viewer.events.filter((item) => item.type === 'chat')).toEqual([]);
  });

  it('paginates chat history oldest-to-newest per page with equal-timestamp cursor tie-breaking', async () => {
    await seedDemoMatch();
    const fan = await createFan('History Fan');
    const sharedTime = new Date('2026-12-27T12:00:00.000Z');
    const laterTime = new Date('2026-12-27T12:00:05.000Z');

    const docs = await ChatModel.insertMany([
      { matchId: 'demo', userId: fan.id, userName: fan.name, text: 'M1', createdAt: sharedTime },
      { matchId: 'demo', userId: fan.id, userName: fan.name, text: 'M2', createdAt: sharedTime },
      { matchId: 'demo', userId: fan.id, userName: fan.name, text: 'M3', createdAt: sharedTime },
      { matchId: 'demo', userId: fan.id, userName: fan.name, text: 'M4', createdAt: laterTime },
    ]);

    // Partial cursor rejected
    expect(
      (
        await request(app)
          .get(`/api/matches/demo/chat?beforeCreatedAt=${sharedTime.toISOString()}`)
          .set('Authorization', `Bearer ${fan.token}`)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .get(`/api/matches/demo/chat?beforeId=${String(docs[0]._id)}`)
          .set('Authorization', `Bearer ${fan.token}`)
      ).status,
    ).toBe(400);

    // Page 1: newest 2 messages, returned oldest-to-newest
    const page1 = await request(app)
      .get('/api/matches/demo/chat?limit=2')
      .set('Authorization', `Bearer ${fan.token}`);
    expect(page1.status).toBe(200);
    const firstPage = page1.body.messages as { id: string; text: string; createdAt: string }[];
    expect(firstPage).toHaveLength(2);
    expect(firstPage[1].text).toBe('M4');

    // Page 2 using compound cursor (equal timestamps between M1/M2/M3)
    const oldest = firstPage[0];
    const page2 = await request(app)
      .get(
        `/api/matches/demo/chat?limit=2&beforeCreatedAt=${encodeURIComponent(oldest.createdAt)}&beforeId=${oldest.id}`,
      )
      .set('Authorization', `Bearer ${fan.token}`);
    expect(page2.status).toBe(200);
    const secondPage = page2.body.messages as { id: string; text: string; createdAt: string }[];
    expect(secondPage).toHaveLength(2);

    const allIds = [...secondPage, ...firstPage].map((m) => m.id);
    expect(new Set(allIds).size).toBe(4);
    expect([...secondPage, ...firstPage].map((m) => m.text).sort()).toEqual(['M1', 'M2', 'M3', 'M4']);
  });
});
