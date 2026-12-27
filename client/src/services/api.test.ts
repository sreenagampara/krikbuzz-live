import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  MAX_RECONNECT_DELAY_MS,
  askMatch,
  buildStreamUrl,
  getBallsSince,
  getChatHistory,
  getLeaderboard,
  getMyPrediction,
  getReconnectDelayMs,
  isFatalMatchStatus,
  predictionKey,
  sendChatMessage,
  submitPrediction,
} from './api.js';

describe('client API and reconnect helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds WebSocket URL with since parameter to avoid unnecessary full-history replay', () => {
    expect(buildStreamUrl('http:', 'localhost:5173', 'demo', 42)).toBe(
      'ws://localhost:5173/ws?matchId=demo&since=42',
    );
    expect(buildStreamUrl('https:', 'krikbuzz.example', 'demo', 0)).toBe(
      'wss://krikbuzz.example/ws?matchId=demo&since=0',
    );
    expect(buildStreamUrl('http:', 'localhost:5173', 'demo', -5)).toBe(
      'ws://localhost:5173/ws?matchId=demo&since=0',
    );
  });

  it('uses configured VITE_WS_URL for production WebSocket connections and falls back to same-origin when blank', () => {
    expect(
      buildStreamUrl(
        'https:',
        'krikbuzz-live.vercel.app',
        'demo',
        12,
        'wss://krikbuzz-live-pipe.onrender.com/ws',
      ),
    ).toBe('wss://krikbuzz-live-pipe.onrender.com/ws?matchId=demo&since=12');

    expect(
      buildStreamUrl(
        'https:',
        'krikbuzz-live.vercel.app',
        'demo',
        -3,
        'wss://krikbuzz-live-pipe.onrender.com/ws',
      ),
    ).toBe('wss://krikbuzz-live-pipe.onrender.com/ws?matchId=demo&since=0');

    expect(buildStreamUrl('http:', 'localhost:5173', 'demo', 5, '   ')).toBe(
      'ws://localhost:5173/ws?matchId=demo&since=5',
    );
  });

  it('computes exponential reconnect backoff capped at MAX_RECONNECT_DELAY_MS', () => {
    expect(getReconnectDelayMs(0)).toBe(1000);
    expect(getReconnectDelayMs(1)).toBe(2000);
    expect(getReconnectDelayMs(2)).toBe(4000);
    expect(getReconnectDelayMs(3)).toBe(8000);
    expect(getReconnectDelayMs(10)).toBe(MAX_RECONNECT_DELAY_MS);
  });

  it('treats 400 and 404 match statuses as fatal and stops retrying', () => {
    expect(isFatalMatchStatus(400)).toBe(true);
    expect(isFatalMatchStatus(404)).toBe(true);
    expect(isFatalMatchStatus(500)).toBe(false);
    expect(isFatalMatchStatus(503)).toBe(false);
  });

  it('restores submitted prediction from GET /predictions/me for reload recovery', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          prediction: {
            matchId: 'demo',
            cycle: 1,
            innings: 1,
            over: 2,
            bucket: '6-10',
            points: 0,
            status: 'submitted',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const prediction = await getMyPrediction('demo', 'valid-token');
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/matches/demo/predictions/me',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer valid-token' }),
      }),
    );
    expect(prediction).toEqual({
      matchId: 'demo',
      cycle: 1,
      innings: 1,
      over: 2,
      bucket: '6-10',
      points: 0,
      status: 'submitted',
    });
    expect(predictionKey(prediction!)).toBe('1-1-2');
  });

  it('surfaces HTTP 401 ApiError so stale JWT auth state can be cleared', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Invalid token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(getMyPrediction('demo', 'stale-token')).rejects.toMatchObject({
      name: 'Error',
      status: 401,
      message: 'Invalid token',
    });
  });

  it('surfaces HTTP 409 ApiError on duplicate prediction submission', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Prediction already submitted' }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const promise = submitPrediction('demo', '0-5', 'valid-token');
    await expect(promise).rejects.toBeInstanceOf(ApiError);
    await expect(promise).rejects.toMatchObject({ status: 409 });
  });

  it('throws on leaderboard fetch failure instead of silently swallowing errors', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Unable to load leaderboard' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(getLeaderboard('demo')).rejects.toMatchObject({
      status: 500,
      message: 'Unable to load leaderboard',
    });
  });

  it('fetches paginated chat history with compound cursor and auth header', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          messages: [
            {
              id: 'm1',
              userId: 'u1',
              userName: 'Fan',
              text: 'Great six!',
              createdAt: '2026-12-27T12:00:00.000Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const messages = await getChatHistory('demo', 'chat-token', {
      beforeCreatedAt: '2026-12-27T12:01:00.000Z',
      beforeId: 'm2',
      limit: 50,
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/matches/demo/chat?limit=50&beforeCreatedAt=2026-12-27T12%3A01%3A00.000Z&beforeId=m2',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer chat-token' }),
      }),
    );
    expect(messages[0].text).toBe('Great six!');
  });

  it('surfaces 422, 429, and 503 ApiError statuses on chat submission', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Message blocked by moderation' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Chat moderation is temporarily unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    await expect(sendChatMessage('demo', 'bad', 'tok')).rejects.toMatchObject({ status: 422 });
    await expect(sendChatMessage('demo', 'fast', 'tok')).rejects.toMatchObject({ status: 429 });
    await expect(sendChatMessage('demo', 'down', 'tok')).rejects.toMatchObject({ status: 503 });
  });

  it('fetches balls since a sequence cursor including commentary status', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          balls: [
            {
              seq: 5,
              cycle: 1,
              innings: 1,
              over: 1,
              deliveryInOver: 5,
              legalBallNumber: 5,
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
              countsAsBowlerWicket: false,
              commentary: 'Crisp cover drive for four!',
              commentaryStatus: 'ready',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const balls = await getBallsSince('demo', 4);
    expect(fetchSpy).toHaveBeenCalledWith('/api/matches/demo/balls?since=4', expect.anything());
    expect(balls).toHaveLength(1);
    expect(balls[0].commentary).toBe('Crisp cover drive for four!');
    expect(balls[0].commentaryStatus).toBe('ready');
  });

  it('sends authenticated Ask the Match requests and surfaces 503 errors', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ answer: 'Innings 1 has 42 runs.' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'Ask the Match is temporarily unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const answer = await askMatch('demo', 'What is the score?', 'ask-token');
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/matches/demo/ask',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer ask-token' }),
      }),
    );
    expect(answer).toBe('Innings 1 has 42 runs.');

    await expect(askMatch('demo', 'Score?', 'ask-token')).rejects.toMatchObject({ status: 503 });
  });
});
