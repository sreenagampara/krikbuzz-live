import { BallModel, type BallDocument } from '../../models/Ball.js';
import { broadcastMatchEvent } from '../../websocket/registry.js';

export const DEFAULT_GENERATE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
export const MAX_COMMENTARY_ATTEMPTS = 3;
export const MAX_CONCURRENT_COMMENTARY_JOBS = 5;
export const COMMENTARY_BACKOFF_MS = [2000, 5000] as const;
const COMMENTARY_TIMEOUT_MS = 12_000;
const MAX_COMMENTARY_LENGTH = 220;

export type CommentaryStatus = 'pending' | 'ready' | 'failed';

export type BallCommentaryInput = {
  matchId: string;
  cycle: number;
  innings: number;
  seq: number;
  over: number;
  deliveryInOver: number;
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraType?: string | null;
  extraRuns: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketType?: string | null;
  playerOut?: string | null;
  isBoundary: boolean;
};

type GenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
};

export type CommentaryOptions = {
  apiKey?: string;
  models?: string[];
  baseUrl?: string;
  fetchFn?: typeof fetch;
  backoffMs?: readonly number[];
  broadcast?: (matchId: string, event: Record<string, unknown>) => void;
};

let roundRobinIndex = 0;
let activeJobs = 0;
const queuedJobs: Array<() => void> = [];
const inFlightKeys = new Set<string>();

function commentaryJobKey(ball: { matchId: string; cycle: number; innings: number; seq: number }): string {
  return `${ball.matchId}:${ball.cycle}:${ball.innings}:${ball.seq}`;
}

export function getConfiguredCommentaryModels(): string[] {
  const models = [
    process.env.GEMMA_COMMENTARY_MODEL_A?.trim(),
    process.env.GEMMA_COMMENTARY_MODEL_B?.trim(),
  ].filter((value): value is string => Boolean(value));
  return [...new Set(models)];
}

export function buildBallCommentaryPrompt(ball: BallCommentaryInput): string {
  const lines = [
    'Write exactly ONE short, lively cricket commentary line describing only this delivery.',
    'Use ONLY the facts listed below. Do not invent match totals, partnerships, past balls, venue details, or player history.',
    'Return plain text only with no quotes, no markdown, and no bullet points.',
    `Over ${ball.over}.${ball.deliveryInOver} | Batter: ${ball.batter} | Bowler: ${ball.bowler}`,
    `Runs off bat: ${ball.runsOffBat} | Extra: ${ball.extraType ?? 'none'} (${ball.extraRuns}) | Total runs: ${ball.totalRuns}`,
    `Legal delivery: ${ball.isLegal ? 'yes' : 'no'} | Boundary: ${ball.isBoundary ? 'yes' : 'no'}`,
  ];
  if (ball.isWicket) {
    lines.push(
      `Wicket: yes | Type: ${ball.wicketType ?? 'out'} | Player out: ${ball.playerOut ?? ball.batter}`,
    );
  } else {
    lines.push('Wicket: no');
  }
  return lines.join('\n');
}

export function sanitizeCommentary(raw: string): string | null {
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();
  if (!cleaned) {
    return null;
  }
  return cleaned.length > MAX_COMMENTARY_LENGTH
    ? `${cleaned.slice(0, MAX_COMMENTARY_LENGTH - 1).trimEnd()}…`
    : cleaned;
}

function selectOrderedModels(models: string[]): string[] {
  if (models.length === 0) {
    return [];
  }
  const start = roundRobinIndex % models.length;
  roundRobinIndex = (roundRobinIndex + 1) % models.length;
  return [...models.slice(start), ...models.slice(0, start)];
}

async function callModel(
  model: string,
  prompt: string,
  apiKey: string,
  baseUrl: string,
  fetchFn: typeof fetch,
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), COMMENTARY_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchFn(`${baseUrl}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 256,
          thinkingConfig: {
            thinkingLevel: 'MINIMAL',
          },
        },
      }),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new Error(`Model ${model} failed with HTTP ${response.status}`);
  }

  const data = (await response.json()) as GenerateContentResponse;
  const rawText = data?.candidates?.[0]?.content?.parts
    ?.filter((part) => part.thought !== true)
    .map((part) => part.text ?? '')
    .join(' ') ?? '';
  const sanitized = sanitizeCommentary(rawText);
  if (!sanitized) {
    throw new Error(`Model ${model} returned empty commentary`);
  }
  return sanitized;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function runWithConcurrencyCap(task: () => Promise<void>): void {
  const start = () => {
    activeJobs += 1;
    void task().finally(() => {
      activeJobs -= 1;
      const next = queuedJobs.shift();
      if (next) {
        next();
      }
    });
  };

  if (activeJobs < MAX_CONCURRENT_COMMENTARY_JOBS) {
    start();
  } else {
    queuedJobs.push(start);
  }
}

export async function generateCommentaryForBall(
  ball: BallCommentaryInput,
  options?: CommentaryOptions,
): Promise<{ status: CommentaryStatus; commentary: string | null }> {
  const apiKey = options?.apiKey ?? process.env.GOOGLE_AI_API_KEY?.trim();
  const models = options?.models ?? getConfiguredCommentaryModels();
  const baseUrl = options?.baseUrl ?? DEFAULT_GENERATE_BASE_URL;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const backoffMs = options?.backoffMs ?? COMMENTARY_BACKOFF_MS;
  const broadcast = options?.broadcast ?? broadcastMatchEvent;

  const existing = await BallModel.findOne({
    matchId: ball.matchId,
    cycle: ball.cycle,
    innings: ball.innings,
    seq: ball.seq,
  })
    .select('commentary commentaryStatus commentaryAttempts')
    .lean();

  if (!existing) {
    return { status: 'failed', commentary: null };
  }
  if (existing.commentaryStatus === 'ready') {
    return { status: 'ready', commentary: existing.commentary ?? null };
  }
  if (existing.commentaryStatus === 'failed' || existing.commentaryAttempts >= MAX_COMMENTARY_ATTEMPTS) {
    return { status: 'failed', commentary: null };
  }

  const prompt = buildBallCommentaryPrompt(ball);

  for (let attempt = existing.commentaryAttempts; attempt < MAX_COMMENTARY_ATTEMPTS; attempt += 1) {
    const claimed = await BallModel.findOneAndUpdate(
      {
        matchId: ball.matchId,
        cycle: ball.cycle,
        innings: ball.innings,
        seq: ball.seq,
        commentaryStatus: 'pending',
        commentaryAttempts: { $lt: MAX_COMMENTARY_ATTEMPTS },
      },
      { $inc: { commentaryAttempts: 1 } },
      { returnDocument: 'after' },
    );
    if (!claimed) {
      const latest = await BallModel.findOne({ matchId: ball.matchId, seq: ball.seq })
        .select('commentary commentaryStatus')
        .lean();
      return {
        status: (latest?.commentaryStatus as CommentaryStatus | undefined) ?? 'failed',
        commentary: latest?.commentary ?? null,
      };
    }

    let generated: string | null = null;
    if (apiKey && models.length > 0) {
      const orderedModels = selectOrderedModels(models);
      for (const model of orderedModels) {
        try {
          generated = await callModel(model, prompt, apiKey, baseUrl, fetchFn);
          break;
        } catch {
          // Try the alternate model on quota/rate-limit/provider errors.
        }
      }
    }

    if (generated) {
      const saved = await BallModel.findOneAndUpdate(
        {
          matchId: ball.matchId,
          cycle: ball.cycle,
          innings: ball.innings,
          seq: ball.seq,
          commentaryStatus: 'pending',
        },
        { $set: { commentary: generated, commentaryStatus: 'ready' } },
        { returnDocument: 'after' },
      );
      if (saved) {
        broadcast(ball.matchId, {
          type: 'commentary',
          seq: ball.seq,
          commentary: generated,
          commentaryStatus: 'ready',
        });
        return { status: 'ready', commentary: generated };
      }
      const latest = await BallModel.findOne({ matchId: ball.matchId, seq: ball.seq })
        .select('commentary commentaryStatus')
        .lean();
      return {
        status: (latest?.commentaryStatus as CommentaryStatus | undefined) ?? 'ready',
        commentary: latest?.commentary ?? generated,
      };
    }

    if (claimed.commentaryAttempts >= MAX_COMMENTARY_ATTEMPTS || !apiKey || models.length === 0) {
      break;
    }
    const waitMs = backoffMs[claimed.commentaryAttempts - 1] ?? backoffMs[backoffMs.length - 1] ?? 0;
    await sleep(waitMs);
  }

  const failed = await BallModel.findOneAndUpdate(
    {
      matchId: ball.matchId,
      cycle: ball.cycle,
      innings: ball.innings,
      seq: ball.seq,
      commentaryStatus: 'pending',
    },
    { $set: { commentary: null, commentaryStatus: 'failed' } },
    { returnDocument: 'after' },
  );
  if (failed) {
    broadcast(ball.matchId, {
      type: 'commentary',
      seq: ball.seq,
      commentary: null,
      commentaryStatus: 'failed',
    });
  }
  return { status: 'failed', commentary: null };
}

export function enqueueBallCommentary(ball: BallDocument, options?: CommentaryOptions): void {
  const input: BallCommentaryInput = {
    matchId: ball.matchId,
    cycle: ball.cycle,
    innings: ball.innings,
    seq: ball.seq,
    over: ball.over,
    deliveryInOver: ball.deliveryInOver,
    batter: ball.batter,
    bowler: ball.bowler,
    runsOffBat: ball.runsOffBat,
    extraType: ball.extraType ?? null,
    extraRuns: ball.extraRuns,
    totalRuns: ball.totalRuns,
    isLegal: ball.isLegal,
    isWicket: ball.isWicket,
    wicketType: ball.wicketType ?? null,
    playerOut: ball.playerOut ?? null,
    isBoundary: ball.isBoundary,
  };
  const key = commentaryJobKey(input);
  if (inFlightKeys.has(key)) {
    return;
  }
  inFlightKeys.add(key);

  runWithConcurrencyCap(async () => {
    try {
      await generateCommentaryForBall(input, options);
    } catch (error) {
      console.error(
        `Commentary failed for ${input.matchId}#${input.seq}:`,
        error instanceof Error ? error.message : error,
      );
    } finally {
      inFlightKeys.delete(key);
    }
  });
}

export async function recoverPendingCommentary(
  matchId: string,
  options?: CommentaryOptions,
): Promise<number> {
  const pendingBalls = await BallModel.find({
    matchId,
    commentaryStatus: 'pending',
  }).sort({ seq: 1 });

  for (const ball of pendingBalls) {
    enqueueBallCommentary(ball, options);
  }
  return pendingBalls.length;
}

export function resetCommentaryState(): void {
  roundRobinIndex = 0;
  inFlightKeys.clear();
  queuedJobs.length = 0;
}
