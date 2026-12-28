import { BallModel, type BallDocument } from '../../models/Ball.js';
import { broadcastMatchEvent } from '../../websocket/registry.js';

export const DEFAULT_GENERATE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
export const MAX_COMMENTARY_ATTEMPTS = 3;
export const MAX_CONCURRENT_COMMENTARY_JOBS = 2;
export const COMMENTARY_BACKOFF_MS = [2000, 6000, 12000] as const;
export const DEFAULT_COMMENTARY_TIMEOUT_MS = 20_000;
export const DEFAULT_COMMENTARY_MAX_RETRY_DELAY_MS = 15_000;
export const DEFAULT_COMMENTARY_MODEL_COOLDOWN_MS = 15_000;
const DEFAULT_COMMENTARY_MAX_QUEUE_SIZE = 200;
const MAX_CONCURRENT_JOBS_LIMIT = 10;
const MAX_QUEUE_SIZE_LIMIT = 1000;
const MAX_COMMENTARY_LENGTH = 220;
const MAX_LOG_MESSAGE_LENGTH = 300;
const BACKOFF_JITTER = 0.25;
const REPEATED_503_THRESHOLD = 2;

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

export type LogLevel = 'info' | 'warn' | 'error';
export type CommentaryLogger = (level: LogLevel, entry: Record<string, unknown>) => void;

export type CommentaryOptions = {
  apiKey?: string;
  models?: string[];
  baseUrl?: string;
  fetchFn?: typeof fetch;
  backoffMs?: readonly number[];
  broadcast?: (matchId: string, event: Record<string, unknown>) => void;
  timeoutMs?: number;
  maxRetryDelayMs?: number;
  modelCooldownMs?: number;
  maxConcurrentJobs?: number;
  maxQueueSize?: number;
  logger?: CommentaryLogger;
  now?: () => number;
  jitter?: () => number;
};

export type CommentaryConfig = {
  maxConcurrentJobs: number;
  timeoutMs: number;
  maxRetryDelayMs: number;
  modelCooldownMs: number;
  maxQueueSize: number;
};

export class CommentaryProviderError extends Error {
  readonly httpStatus: number | null;
  readonly errorCode: string;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly durationMs: number;

  constructor(params: {
    message: string;
    httpStatus: number | null;
    errorCode: string;
    retryable: boolean;
    retryAfterMs?: number | null;
    durationMs: number;
  }) {
    super(params.message);
    this.name = 'CommentaryProviderError';
    this.httpStatus = params.httpStatus;
    this.errorCode = params.errorCode;
    this.retryable = params.retryable;
    this.retryAfterMs = params.retryAfterMs ?? null;
    this.durationMs = params.durationMs;
  }
}

const defaultLogger: CommentaryLogger = (level, entry) => {
  const line = JSON.stringify(entry);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.info(line);
  }
};

let roundRobinIndex = 0;
let activeJobs = 0;
const queuedJobs: Array<() => void> = [];
const inFlightKeys = new Set<string>();
const pendingSleepResolvers = new Set<() => void>();

type ModelCooldownState = {
  until: number;
  consecutive503: number;
};
const modelCooldowns = new Map<string, ModelCooldownState>();

function commentaryJobKey(ball: { matchId: string; cycle: number; innings: number; seq: number }): string {
  return `${ball.matchId}:${ball.cycle}:${ball.innings}:${ball.seq}`;
}

function sanitizeErrorMessage(raw: string, apiKey?: string): string {
  let message = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (apiKey && apiKey.length > 0) {
    message = message.split(apiKey).join('[redacted]');
  }
  message = message
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(x-goog-api-key|api[_-]?key|authorization|token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;"']+/gi, '$1=[redacted]')
    .replace(/\bkey=[^&\s]+/gi, 'key=[redacted]');
  return message.length > MAX_LOG_MESSAGE_LENGTH
    ? `${message.slice(0, MAX_LOG_MESSAGE_LENGTH - 1).trimEnd()}…`
    : message;
}

function readBoundedEnvInt(
  name: string,
  fallback: number,
  min: number,
  max: number,
  logger: CommentaryLogger,
): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    logger('warn', {
      event: 'commentary_config_invalid',
      name,
      value: sanitizeErrorMessage(raw),
      fallback,
    });
    return fallback;
  }
  return value;
}

export function getCommentaryConfig(logger: CommentaryLogger = defaultLogger): CommentaryConfig {
  return {
    maxConcurrentJobs: readBoundedEnvInt(
      'COMMENTARY_MAX_CONCURRENT_JOBS',
      MAX_CONCURRENT_COMMENTARY_JOBS,
      1,
      MAX_CONCURRENT_JOBS_LIMIT,
      logger,
    ),
    timeoutMs: readBoundedEnvInt('COMMENTARY_TIMEOUT_MS', DEFAULT_COMMENTARY_TIMEOUT_MS, 1000, 120_000, logger),
    maxRetryDelayMs: readBoundedEnvInt(
      'COMMENTARY_MAX_RETRY_DELAY_MS',
      DEFAULT_COMMENTARY_MAX_RETRY_DELAY_MS,
      0,
      60_000,
      logger,
    ),
    modelCooldownMs: readBoundedEnvInt(
      'COMMENTARY_MODEL_COOLDOWN_MS',
      DEFAULT_COMMENTARY_MODEL_COOLDOWN_MS,
      1000,
      120_000,
      logger,
    ),
    maxQueueSize: readBoundedEnvInt(
      'COMMENTARY_MAX_QUEUE_SIZE',
      DEFAULT_COMMENTARY_MAX_QUEUE_SIZE,
      1,
      MAX_QUEUE_SIZE_LIMIT,
      logger,
    ),
  };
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

export function isHttpStatusRetryable(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function parseRetryAfterMs(header: string | null | undefined, nowMs = Date.now()): number | null {
  if (!header) {
    return null;
  }
  const value = header.trim();
  if (!value) {
    return null;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return seconds >= 0 ? Math.round(seconds * 1000) : null;
  }
  const dateMs = Date.parse(value);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - nowMs);
  }
  return null;
}

export function computeCommentaryBackoff(
  baseMs: number,
  jitter: () => number = Math.random,
  maxMs = DEFAULT_COMMENTARY_MAX_RETRY_DELAY_MS,
): number {
  if (baseMs <= 0) {
    return 0;
  }
  const factor = 1 - BACKOFF_JITTER + jitter() * BACKOFF_JITTER * 2;
  return Math.min(Math.round(baseMs * factor), Math.max(0, maxMs));
}

function toProviderError(
  error: unknown,
  model: string,
  startedAt: number,
  apiKey: string,
  nowMs: number,
): CommentaryProviderError {
  if (error instanceof CommentaryProviderError) {
    return error;
  }
  const durationMs = Math.max(0, nowMs - startedAt);
  const rawMessage = error instanceof Error ? error.message : String(error);
  const safeMessage = sanitizeErrorMessage(rawMessage, apiKey);
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    return new CommentaryProviderError({
      message: `Model ${model} request timed out: ${safeMessage}`,
      httpStatus: null,
      errorCode: 'TIMEOUT',
      retryable: true,
      durationMs,
    });
  }
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code.toUpperCase()
      : '';
  return new CommentaryProviderError({
    message: `Model ${model} network error${code ? ` (${code})` : ''}: ${safeMessage}`,
    httpStatus: null,
    errorCode: code ? `NETWORK_${code.replace(/[^A-Z0-9_]/g, '_')}` : 'NETWORK_ERROR',
    retryable: true,
    durationMs,
  });
}

async function callModel(
  model: string,
  prompt: string,
  apiKey: string,
  baseUrl: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
): Promise<string> {
  const controller = new AbortController();
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new CommentaryProviderError({
          message: `Model ${model} request timed out after ${timeoutMs}ms`,
          httpStatus: null,
          errorCode: 'TIMEOUT',
          retryable: true,
          durationMs: Math.max(0, Date.now() - startedAt),
        }),
      );
    }, timeoutMs);
  });

  const request = async (): Promise<string> => {
    const response = await fetchFn(`${baseUrl}/${encodeURIComponent(model)}:generateContent`, {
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

    if (!response.ok) {
      const retryAfterHeader =
        typeof response.headers?.get === 'function' ? response.headers.get('Retry-After') : null;
      let reason = '';
      try {
        reason = sanitizeErrorMessage(await response.text(), apiKey);
      } catch {
        reason = '';
      }
      const safeReason = reason
        ? `: ${reason.length > 200 ? `${reason.slice(0, 199).trimEnd()}…` : reason}`
        : '';
      throw new CommentaryProviderError({
        message: `Model ${model} failed with HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${safeReason}`,
        httpStatus: response.status,
        errorCode: `HTTP_${response.status}`,
        retryable: isHttpStatusRetryable(response.status),
        retryAfterMs: parseRetryAfterMs(retryAfterHeader, Date.now()),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    }

    let data: GenerateContentResponse;
    try {
      data = (await response.json()) as GenerateContentResponse;
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw new CommentaryProviderError({
        message: `Model ${model} returned invalid JSON: ${sanitizeErrorMessage(rawMessage, apiKey)}`,
        httpStatus: response.status,
        errorCode: 'INVALID_RESPONSE',
        retryable: false,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    }
    const rawText =
      data?.candidates?.[0]?.content?.parts
        ?.filter((part) => part.thought !== true)
        .map((part) => part.text ?? '')
        .join(' ') ?? '';
    const sanitized = sanitizeCommentary(rawText);
    if (!sanitized) {
      throw new CommentaryProviderError({
        message: `Model ${model} returned empty commentary`,
        httpStatus: response.status,
        errorCode: 'EMPTY_RESPONSE',
        retryable: true,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    }
    return sanitized;
  };

  try {
    return await Promise.race([request(), timeoutPromise]);
  } catch (error) {
    if (error instanceof CommentaryProviderError) {
      throw error;
    }
    throw toProviderError(error, model, startedAt, apiKey, Date.now());
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function cooldownUntil(model: string, nowMs: number): number {
  const until = modelCooldowns.get(model)?.until ?? 0;
  return until > nowMs ? until : 0;
}

function isModelCoolingDown(model: string, nowMs: number): boolean {
  return cooldownUntil(model, nowMs) > 0;
}

function applyModelCooldown(model: string, cooldownMs: number, nowMs: number): number {
  const state = modelCooldowns.get(model) ?? { until: 0, consecutive503: 0 };
  state.until = Math.max(state.until, nowMs + cooldownMs);
  modelCooldowns.set(model, state);
  return state.until;
}

function applyCooldownPolicy(
  model: string,
  error: CommentaryProviderError,
  nowMs: number,
  modelCooldownMs: number,
  context: { matchId: string; cycle: number; innings: number; seq: number; attempt: number },
  logger: CommentaryLogger,
): void {
  if (error.httpStatus === 429) {
    const until = applyModelCooldown(model, modelCooldownMs, nowMs);
    const state = modelCooldowns.get(model);
    if (state) {
      state.consecutive503 = 0;
    }
    logger('warn', {
      event: 'commentary_model_cooldown',
      ...context,
      model,
      reason: 'http_429',
      cooldownMs: modelCooldownMs,
      until,
    });
    return;
  }
  if (error.httpStatus === 503) {
    const state = modelCooldowns.get(model) ?? { until: 0, consecutive503: 0 };
    state.consecutive503 = isModelCoolingDown(model, nowMs) ? 1 : state.consecutive503 + 1;
    modelCooldowns.set(model, state);
    if (state.consecutive503 >= REPEATED_503_THRESHOLD) {
      const until = applyModelCooldown(model, modelCooldownMs, nowMs);
      state.consecutive503 = 0;
      logger('warn', {
        event: 'commentary_model_cooldown',
        ...context,
        model,
        reason: 'repeated_http_503',
        cooldownMs: modelCooldownMs,
        until,
      });
    }
    return;
  }
  const state = modelCooldowns.get(model);
  if (state) {
    state.consecutive503 = 0;
  }
}

function selectOrderedModels(models: string[], nowMs: number): string[] {
  if (models.length === 0) {
    return [];
  }
  const start = roundRobinIndex % models.length;
  roundRobinIndex = (roundRobinIndex + 1) % models.length;
  return [...models.slice(start), ...models.slice(0, start)];
}

function selectAttemptModels(orderedModels: string[], nowMs: number): string[] {
  const eligible = orderedModels.filter((model) => !isModelCoolingDown(model, nowMs));
  if (eligible.length > 0) {
    return eligible;
  }
  return [...orderedModels].sort((a, b) => cooldownUntil(a, nowMs) - cooldownUntil(b, nowMs));
}

export function computeCommentaryWaitMs(
  error: CommentaryProviderError | null,
  attempt: number,
  backoffMs: readonly number[],
  maxRetryDelayMs: number,
  jitter: () => number,
): number {
  const base = backoffMs[attempt - 1] ?? backoffMs[backoffMs.length - 1] ?? 0;
  const jittered = computeCommentaryBackoff(base, jitter, maxRetryDelayMs);
  if (error && (error.httpStatus === 429 || error.httpStatus === 503) && error.retryAfterMs !== null) {
    return Math.min(Math.max(jittered, error.retryAfterMs), maxRetryDelayMs);
  }
  return jittered;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const finish = () => {
      if (done) {
        return;
      }
      done = true;
      pendingSleepResolvers.delete(finish);
      if (timer) {
        clearTimeout(timer);
      }
      resolve();
    };
    timer = setTimeout(finish, ms);
    pendingSleepResolvers.add(finish);
  });
}

function runWithConcurrencyCap(
  task: () => Promise<void>,
  maxJobs: number,
  maxQueueSize: number,
  context: { matchId: string; cycle: number; innings: number; seq: number },
  logger: CommentaryLogger,
): boolean {
  const start = () => {
    activeJobs += 1;
    void Promise.resolve()
      .then(task)
      .catch(() => {})
      .finally(() => {
        activeJobs = Math.max(0, activeJobs - 1);
        const next = queuedJobs.shift();
        if (next) {
          next();
        }
      });
  };

  if (activeJobs < maxJobs) {
    start();
    return true;
  }
  if (queuedJobs.length >= maxQueueSize) {
    logger('warn', {
      event: 'commentary_queue_saturated',
      ...context,
      activeJobs,
      queuedJobs: queuedJobs.length,
      maxQueueSize,
    });
    return false;
  }
  queuedJobs.push(start);
  return true;
}

export async function generateCommentaryForBall(
  ball: BallCommentaryInput,
  options?: CommentaryOptions,
): Promise<{ status: CommentaryStatus; commentary: string | null }> {
  const logger = options?.logger ?? defaultLogger;
  const config = getCommentaryConfig(logger);
  const apiKey = options?.apiKey ?? process.env.GOOGLE_AI_API_KEY?.trim();
  const models = options?.models ?? getConfiguredCommentaryModels();
  const baseUrl = options?.baseUrl ?? DEFAULT_GENERATE_BASE_URL;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const backoffMs = options?.backoffMs ?? COMMENTARY_BACKOFF_MS;
  const broadcast = options?.broadcast ?? broadcastMatchEvent;
  const timeoutMs = options?.timeoutMs ?? config.timeoutMs;
  const maxRetryDelayMs = options?.maxRetryDelayMs ?? config.maxRetryDelayMs;
  const modelCooldownMs = options?.modelCooldownMs ?? config.modelCooldownMs;
  const now = options?.now ?? Date.now;
  const jitter = options?.jitter ?? Math.random;
  const context = { matchId: ball.matchId, cycle: ball.cycle, innings: ball.innings, seq: ball.seq };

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
  const orderedModels = apiKey && models.length > 0 ? selectOrderedModels(models, now()) : [];
  const maxProviderCalls = Math.max(0, MAX_COMMENTARY_ATTEMPTS - existing.commentaryAttempts);
  let providerCalls = 0;

  for (
    let attempt = existing.commentaryAttempts;
    attempt < MAX_COMMENTARY_ATTEMPTS && providerCalls < maxProviderCalls;
    attempt += 1
  ) {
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
    let lastFailure: CommentaryProviderError | null = null;
    let previousModel: string | null = null;
    const attemptNumber = claimed.commentaryAttempts;
    const attemptTried = new Set<string>();

    while (providerCalls < maxProviderCalls) {
      const nowMs = now();
      const candidates =
        attemptTried.size === 0
          ? selectAttemptModels(orderedModels, nowMs)
          : orderedModels.filter((model) => !attemptTried.has(model) && !isModelCoolingDown(model, nowMs));
      const model = candidates[0];
      if (!model) {
        break;
      }
      attemptTried.add(model);
      providerCalls += 1;

      try {
        generated = await callModel(model, prompt, apiKey ?? '', baseUrl, fetchFn, timeoutMs);
        modelCooldowns.delete(model);
        if (attemptTried.size > 1) {
          logger('info', {
            event: 'commentary_model_fallback_succeeded',
            ...context,
            attempt: attemptNumber,
            previousModel,
            model,
            previousErrorCode: lastFailure?.errorCode ?? null,
          });
        }
        break;
      } catch (error) {
        const providerError = toProviderError(error, model, now(), apiKey ?? '', now());
        logger('warn', {
          event: 'commentary_generation_failed',
          ...context,
          model,
          httpStatus: providerError.httpStatus,
          errorCode: providerError.errorCode,
          errorMessage: sanitizeErrorMessage(providerError.message, apiKey),
          durationMs: providerError.durationMs,
          attempt: attemptNumber,
          retryable: providerError.retryable,
          retryAfterMs: providerError.retryAfterMs,
        });
        applyCooldownPolicy(
          model,
          providerError,
          now(),
          modelCooldownMs,
          { ...context, attempt: attemptNumber },
          logger,
        );
        lastFailure = providerError;
        previousModel = model;
        if (!providerError.retryable && attemptTried.size >= 2) {
          break;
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

    if (lastFailure && !lastFailure.retryable) {
      logger('error', {
        event: 'commentary_exhausted',
        ...context,
        attempt: attemptNumber,
        errorCode: lastFailure.errorCode,
        httpStatus: lastFailure.httpStatus,
      });
      break;
    }
    if (
      providerCalls >= maxProviderCalls ||
      claimed.commentaryAttempts >= MAX_COMMENTARY_ATTEMPTS ||
      !apiKey ||
      models.length === 0
    ) {
      break;
    }
    const waitMs = computeCommentaryWaitMs(
      lastFailure,
      claimed.commentaryAttempts,
      backoffMs,
      maxRetryDelayMs,
      jitter,
    );
    if (waitMs > 0) {
      await sleep(waitMs);
    }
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

  const logger = options?.logger ?? defaultLogger;
  const config = getCommentaryConfig(logger);
  const maxJobs = options?.maxConcurrentJobs ?? config.maxConcurrentJobs;
  const maxQueueSize = options?.maxQueueSize ?? config.maxQueueSize;
  const context = { matchId: input.matchId, cycle: input.cycle, innings: input.innings, seq: input.seq };
  const admitted = runWithConcurrencyCap(
    async () => {
      try {
        await generateCommentaryForBall(input, options);
      } catch (error) {
        logger('error', {
          event: 'commentary_job_error',
          matchId: input.matchId,
          cycle: input.cycle,
          innings: input.innings,
          seq: input.seq,
          errorCode: 'UNEXPECTED_ERROR',
          errorMessage: sanitizeErrorMessage(
            error instanceof Error ? error.message : String(error),
            options?.apiKey,
          ),
        });
      } finally {
        inFlightKeys.delete(key);
      }
    },
    maxJobs,
    maxQueueSize,
    context,
    logger,
  );
  if (admitted) {
    inFlightKeys.add(key);
  }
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
  activeJobs = 0;
  modelCooldowns.clear();
  for (const resolve of [...pendingSleepResolvers]) {
    resolve();
  }
  pendingSleepResolvers.clear();
}
