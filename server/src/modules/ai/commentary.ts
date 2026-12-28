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
const DEFAULT_COMMENTARY_RECOVERY_INTERVAL_MS = 30_000;
const MIN_RECOVERY_INTERVAL_MS = 1_000;
const MAX_RECOVERY_INTERVAL_MS = 300_000;
const DEFAULT_COMMENTARY_SHUTDOWN_GRACE_MS = 5_000;
const MAX_COMMENTARY_SHUTDOWN_GRACE_MS = 30_000;
const MIN_MAX_PENDING_MS = 1_000;
const RECOVERY_BATCH_SIZE = 100;
const RECOVERY_MAX_SCAN_PAGES = 25;
const SATURATION_PRUNE_LIMIT = 100;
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
  recoveryIntervalMs?: number;
  maxPendingMs?: number;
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
  recoveryIntervalMs: number;
  maxPendingMs: number;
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
let acceptingCommentaryJobs = true;
const queuedJobs: Array<() => void> = [];
const queuedKeys = new Set<string>();
const activeJobPromises = new Set<Promise<void>>();
const inFlightKeys = new Set<string>();
const pendingSleepResolvers = new Set<() => void>();
const recoveryTimers = new Map<string, NodeJS.Timeout>();
const saturationFirstSeen = new Map<string, number>();
let recoverySweepActive = false;

type ModelCooldownState = {
  until: number;
  consecutive503: number;
};
const modelCooldowns = new Map<string, ModelCooldownState>();
const modelRecentFailures = new Map<string, number>();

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
  const recoveryIntervalMs = readBoundedEnvInt(
    'COMMENTARY_RECOVERY_INTERVAL_MS',
    DEFAULT_COMMENTARY_RECOVERY_INTERVAL_MS,
    MIN_RECOVERY_INTERVAL_MS,
    MAX_RECOVERY_INTERVAL_MS,
    logger,
  );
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
    recoveryIntervalMs,
    maxPendingMs: Math.max(recoveryIntervalMs * 3, MIN_MAX_PENDING_MS),
  };
}

export function getCommentaryShutdownGraceMs(logger: CommentaryLogger = defaultLogger): number {
  return readBoundedEnvInt(
    'COMMENTARY_SHUTDOWN_GRACE_MS',
    DEFAULT_COMMENTARY_SHUTDOWN_GRACE_MS,
    0,
    MAX_COMMENTARY_SHUTDOWN_GRACE_MS,
    logger,
  );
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

function selectAttemptModels(
  orderedModels: string[],
  nowMs: number,
  lastFailedModel: string | null = null,
  failureCounts?: Map<string, number>,
  globalFailureCounts?: Map<string, number>,
): string[] {
  const eligible = orderedModels.filter((model) => !isModelCoolingDown(model, nowMs));
  if (eligible.length > 0) {
    return [...eligible].sort((a, b) => {
      const countDiff = (failureCounts?.get(a) ?? 0) - (failureCounts?.get(b) ?? 0);
      if (countDiff !== 0) {
        return countDiff;
      }
      const globalDiff = (globalFailureCounts?.get(a) ?? 0) - (globalFailureCounts?.get(b) ?? 0);
      if (globalDiff !== 0) {
        return globalDiff;
      }
      const lastFailedDiff = (a === lastFailedModel ? 1 : 0) - (b === lastFailedModel ? 1 : 0);
      if (lastFailedDiff !== 0) {
        return lastFailedDiff;
      }
      return orderedModels.indexOf(a) - orderedModels.indexOf(b);
    });
  }
  return [...orderedModels].sort(
    (a, b) => cooldownUntil(a, nowMs) - cooldownUntil(b, nowMs) || orderedModels.indexOf(a) - orderedModels.indexOf(b),
  );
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
  maxPendingMs: number,
  context: { matchId: string; cycle: number; innings: number; seq: number },
  logger: CommentaryLogger,
): 'started' | 'queued' | 'rejected' {
  const start = () => {
    activeJobs += 1;
    const key = commentaryJobKey(context);
    queuedKeys.delete(key);
    saturationFirstSeen.delete(key);
    logger('info', {
      event: 'commentary_job_started',
      ...context,
      activeJobs,
      queuedJobs: queuedJobs.length,
      maxQueueSize,
    });
    let promise: Promise<void> | undefined;
    promise = Promise.resolve()
      .then(task)
      .catch(() => {})
      .finally(() => {
        activeJobs = Math.max(0, activeJobs - 1);
        if (promise) {
          activeJobPromises.delete(promise);
        }
        const next = queuedJobs.shift();
        if (next && acceptingCommentaryJobs) {
          next();
        }
      });
    activeJobPromises.add(promise);
  };

  if (activeJobs < maxJobs) {
    start();
    return 'started';
  }
  if (queuedJobs.length >= maxQueueSize) {
    const key = commentaryJobKey(context);
    const nowMs = Date.now();
    const firstSeen = saturationFirstSeen.get(key) ?? nowMs;
    saturationFirstSeen.set(key, firstSeen);
    logger('warn', {
      event: 'commentary_queue_saturated',
      ...context,
      activeJobs,
      queuedJobs: queuedJobs.length,
      maxQueueSize,
      maxPendingMs,
      alreadyWaitingMs: nowMs - firstSeen,
    });
    return 'rejected';
  }
  saturationFirstSeen.delete(commentaryJobKey(context));
  queuedJobs.push(start);
  return 'queued';
}

async function markBallFailed(
  input: BallCommentaryInput,
  broadcast: (matchId: string, event: Record<string, unknown>) => void,
  logger: CommentaryLogger,
  startedAt: number,
  errorCode: string | null,
  reason: string,
  now: () => number,
): Promise<{ status: CommentaryStatus; commentary: string | null }> {
  const context = { matchId: input.matchId, cycle: input.cycle, innings: input.innings, seq: input.seq };
  const failed = await BallModel.findOneAndUpdate(
    {
      matchId: input.matchId,
      cycle: input.cycle,
      innings: input.innings,
      seq: input.seq,
      commentaryStatus: 'pending',
    },
    { $set: { commentary: null, commentaryStatus: 'failed' } },
    { returnDocument: 'after' },
  );
  if (failed) {
    saturationFirstSeen.delete(commentaryJobKey(input));
    logger('error', {
      event: 'commentary_marked_failed',
      ...context,
      reason,
      errorCode,
      durationMs: Math.max(0, now() - startedAt),
    });
    broadcast(input.matchId, {
      type: 'commentary',
      seq: input.seq,
      commentary: null,
      commentaryStatus: 'failed',
    });
    return { status: 'failed', commentary: null };
  }
  const latest = await BallModel.findOne({ matchId: input.matchId, seq: input.seq })
    .select('commentary commentaryStatus')
    .lean();
  return {
    status: (latest?.commentaryStatus as CommentaryStatus | undefined) ?? 'failed',
    commentary: latest?.commentary ?? null,
  };
}

function toBallCommentaryInput(ball: BallDocument): BallCommentaryInput {
  return {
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
  const startedAt = now();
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
  if (existing.commentaryStatus === 'failed') {
    return { status: 'failed', commentary: null };
  }
  if (existing.commentaryAttempts >= MAX_COMMENTARY_ATTEMPTS) {
    return markBallFailed(ball, broadcast, logger, startedAt, null, 'attempts_exhausted', now);
  }

  const prompt = buildBallCommentaryPrompt(ball);
  const orderedModels = apiKey && models.length > 0 ? selectOrderedModels(models, now()) : [];
  const maxProviderCalls = Math.max(0, MAX_COMMENTARY_ATTEMPTS - existing.commentaryAttempts);
  let providerCalls = 0;
  let lastFailure: CommentaryProviderError | null = null;
  let lastFailedModel: string | null = null;
  const modelFailureCounts = new Map<string, number>();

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
    let previousModel: string | null = null;
    let successfulModel: string | null = null;
    const attemptNumber = claimed.commentaryAttempts;
    const attemptTried = new Set<string>();

    while (providerCalls < maxProviderCalls) {
      const nowMs = now();
      const candidates: string[] = selectAttemptModels(
        orderedModels,
        nowMs,
        lastFailedModel,
        modelFailureCounts,
        modelRecentFailures,
      ).filter((model) => !attemptTried.has(model));
      const model = candidates[0];
      if (!model) {
        break;
      }
      attemptTried.add(model);
      providerCalls += 1;
      logger('info', {
        event: 'commentary_attempt_started',
        ...context,
        model,
        attempt: attemptNumber,
        providerCall: providerCalls,
      });

      try {
        generated = await callModel(model, prompt, apiKey ?? '', baseUrl, fetchFn, timeoutMs);
        modelCooldowns.delete(model);
        modelRecentFailures.delete(model);
        successfulModel = model;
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
          providerCall: providerCalls,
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
        lastFailedModel = model;
        modelFailureCounts.set(model, (modelFailureCounts.get(model) ?? 0) + 1);
        modelRecentFailures.set(model, (modelRecentFailures.get(model) ?? 0) + 1);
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
        saturationFirstSeen.delete(commentaryJobKey(ball));
        logger('info', {
          event: 'commentary_completed',
          ...context,
          model: successfulModel,
          attempt: attemptNumber,
          providerCalls,
          durationMs: Math.max(0, now() - startedAt),
        });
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
    logger('info', {
      event: 'commentary_retry_scheduled',
      ...context,
      attempt: attemptNumber,
      waitMs,
      errorCode: lastFailure?.errorCode ?? null,
      retryAfterMs: lastFailure?.retryAfterMs ?? null,
    });
    if (waitMs > 0) {
      await sleep(waitMs);
    }
  }

  return markBallFailed(
    ball,
    broadcast,
    logger,
    startedAt,
    lastFailure?.errorCode ?? null,
    lastFailure ? 'provider_exhausted' : 'no_eligible_models',
    now,
  );
}

export function enqueueBallCommentary(ball: BallDocument, options?: CommentaryOptions): void {
  if (!acceptingCommentaryJobs) {
    return;
  }
  const input = toBallCommentaryInput(ball);
  const key = commentaryJobKey(input);
  if (inFlightKeys.has(key)) {
    return;
  }

  const logger = options?.logger ?? defaultLogger;
  const config = getCommentaryConfig(logger);
  const maxJobs = options?.maxConcurrentJobs ?? config.maxConcurrentJobs;
  const maxQueueSize = options?.maxQueueSize ?? config.maxQueueSize;
  const maxPendingMs = options?.maxPendingMs ?? config.maxPendingMs;
  const context = { matchId: input.matchId, cycle: input.cycle, innings: input.innings, seq: input.seq };
  const admitted = runWithConcurrencyCap(
    async () => {
      try {
        await generateCommentaryForBall(input, options);
      } catch (error) {
        logger('error', {
          event: 'commentary_job_error',
          ...context,
          errorCode: 'UNEXPECTED_ERROR',
          errorMessage: sanitizeErrorMessage(
            error instanceof Error ? error.message : String(error),
            options?.apiKey,
          ),
        });
      } finally {
        inFlightKeys.delete(key);
        queuedKeys.delete(key);
      }
    },
    maxJobs,
    maxQueueSize,
    maxPendingMs,
    context,
    logger,
  );
  if (admitted !== 'rejected') {
    inFlightKeys.add(key);
    if (admitted === 'queued') {
      queuedKeys.add(key);
    }
    logger('info', {
      event: 'commentary_job_enqueued',
      ...context,
      activeJobs,
      queuedJobs: queuedJobs.length,
      maxQueueSize,
      queued: admitted === 'queued',
    });
  }
}

async function pruneSaturationTracking(matchId: string, logger: CommentaryLogger, limit: number): Promise<number> {
  const prefix = `${matchId}:`;
  const candidates = [...saturationFirstSeen.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .sort((a, b) => a[1] - b[1])
    .slice(0, limit);
  if (candidates.length === 0) {
    return 0;
  }
  const selectors = candidates.map(([key]) => {
    const [cycle, innings, seq] = key.slice(prefix.length).split(':').map(Number);
    return { cycle, innings, seq };
  });
  const pending = await BallModel.find({ matchId, commentaryStatus: 'pending', $or: selectors })
    .select('cycle innings seq')
    .lean();
  const pendingKeys = new Set(
    pending.map((ball) => commentaryJobKey({ matchId, cycle: ball.cycle, innings: ball.innings, seq: ball.seq })),
  );
  let removed = 0;
  for (const [key] of candidates) {
    if (!pendingKeys.has(key)) {
      saturationFirstSeen.delete(key);
      removed += 1;
    }
  }
  logger('info', { event: 'commentary_saturation_pruned', matchId, pruned: removed, inspected: candidates.length });
  return removed;
}

export async function runCommentaryRecoverySweep(
  matchId: string,
  options?: CommentaryOptions,
): Promise<{ inspected: number; enqueued: number; terminalized: number; pruned: number; pages: number }> {
  if (recoverySweepActive || !acceptingCommentaryJobs) {
    return { inspected: 0, enqueued: 0, terminalized: 0, pruned: 0, pages: 0 };
  }
  recoverySweepActive = true;
  const logger = options?.logger ?? defaultLogger;
  const broadcast = options?.broadcast ?? broadcastMatchEvent;
  const config = getCommentaryConfig(logger);
  const maxPendingMs = options?.maxPendingMs ?? config.maxPendingMs;
  const startedAt = Date.now();
  logger('info', { event: 'commentary_recovery_sweep_started', matchId });
  try {
    let cursorSeq = 0;
    let inspected = 0;
    let handled = 0;
    let pages = 0;
    let enqueued = 0;
    let terminalized = 0;

    while (handled < RECOVERY_BATCH_SIZE && pages < RECOVERY_MAX_SCAN_PAGES) {
      const page = await BallModel.find({
        matchId,
        commentaryStatus: 'pending',
        seq: { $gt: cursorSeq },
      })
        .sort({ seq: 1 })
        .limit(RECOVERY_BATCH_SIZE);
      pages += 1;
      if (page.length === 0) {
        break;
      }
      for (const ball of page) {
        inspected += 1;
        cursorSeq = ball.seq;
        const input = toBallCommentaryInput(ball);
        const key = commentaryJobKey(input);
        const context = { matchId: input.matchId, cycle: input.cycle, innings: input.innings, seq: input.seq };
        if (inFlightKeys.has(key)) {
          continue;
        }
        handled += 1;
        if (ball.commentaryAttempts >= MAX_COMMENTARY_ATTEMPTS) {
          const result = await markBallFailed(
            input,
            broadcast,
            logger,
            startedAt,
            null,
            'attempts_exhausted_recovery',
            Date.now,
          );
          if (result.status === 'failed') {
            terminalized += 1;
          }
          saturationFirstSeen.delete(key);
        } else {
          const firstSeen = saturationFirstSeen.get(key);
          if (firstSeen !== undefined && Date.now() - firstSeen >= maxPendingMs) {
            const result = await markBallFailed(
              input,
              broadcast,
              logger,
              firstSeen,
              null,
              'queue_saturation_timeout',
              Date.now,
            );
            if (result.status === 'failed') {
              terminalized += 1;
            }
            saturationFirstSeen.delete(key);
          } else {
            enqueueBallCommentary(ball, options);
            if (inFlightKeys.has(key)) {
              enqueued += 1;
              logger('info', {
                event: 'commentary_recovery_job_enqueued',
                ...context,
                attempts: ball.commentaryAttempts,
                activeJobs,
                queuedJobs: queuedJobs.length,
                maxQueueSize: options?.maxQueueSize ?? config.maxQueueSize,
              });
            }
          }
        }
        if (handled >= RECOVERY_BATCH_SIZE) {
          break;
        }
      }
      if (page.length < RECOVERY_BATCH_SIZE) {
        break;
      }
    }

    let pruned = 0;
    try {
      pruned = await pruneSaturationTracking(matchId, logger, SATURATION_PRUNE_LIMIT);
    } catch (error) {
      logger('warn', {
        event: 'commentary_saturation_prune_error',
        matchId,
        errorMessage: sanitizeErrorMessage(error instanceof Error ? error.message : String(error), options?.apiKey),
      });
    }
    logger('info', {
      event: 'commentary_recovery_sweep_completed',
      matchId,
      inspected,
      enqueued,
      terminalized,
      pruned,
      pages,
      durationMs: Date.now() - startedAt,
    });
    return { inspected, enqueued, terminalized, pruned, pages };
  } finally {
    recoverySweepActive = false;
  }
}

export function startPeriodicCommentaryRecovery(
  matchId: string,
  options?: CommentaryOptions,
): () => void {
  stopPeriodicCommentaryRecovery(matchId);
  const logger = options?.logger ?? defaultLogger;
  const config = getCommentaryConfig(logger);
  const intervalMs = options?.recoveryIntervalMs ?? config.recoveryIntervalMs;
  const timer = setInterval(() => {
    void runCommentaryRecoverySweep(matchId, options).catch((error) => {
      logger('error', {
        event: 'commentary_recovery_sweep_error',
        matchId,
        errorMessage: sanitizeErrorMessage(error instanceof Error ? error.message : String(error), options?.apiKey),
      });
    });
  }, intervalMs);
  recoveryTimers.set(matchId, timer);
  return () => stopPeriodicCommentaryRecovery(matchId);
}

export function stopPeriodicCommentaryRecovery(matchId: string): void {
  const timer = recoveryTimers.get(matchId);
  if (timer) {
    clearInterval(timer);
    recoveryTimers.delete(matchId);
  }
}

export async function recoverPendingCommentary(
  matchId: string,
  options?: CommentaryOptions,
): Promise<number> {
  const result = await runCommentaryRecoverySweep(matchId, options);
  return result.enqueued + result.terminalized;
}

export type CommentaryShutdownResult = {
  finished: boolean;
  remaining: number;
  droppedQueued: number;
  graceMs: number;
};

export async function shutdownCommentary(
  graceMs: number = getCommentaryShutdownGraceMs(),
  logger: CommentaryLogger = defaultLogger,
): Promise<CommentaryShutdownResult> {
  acceptingCommentaryJobs = false;
  for (const timer of recoveryTimers.values()) {
    clearInterval(timer);
  }
  recoveryTimers.clear();

  const droppedQueued = queuedJobs.length;
  queuedJobs.length = 0;
  for (const key of queuedKeys) {
    inFlightKeys.delete(key);
    saturationFirstSeen.delete(key);
  }
  queuedKeys.clear();

  const active = [...activeJobPromises];
  const boundedGraceMs = Math.max(0, graceMs);
  if (active.length === 0) {
    logger('info', {
      event: 'commentary_shutdown_drain_completed',
      activeJobs: 0,
      remaining: 0,
      droppedQueued,
      graceMs: boundedGraceMs,
    });
    return { finished: true, remaining: 0, droppedQueued, graceMs: boundedGraceMs };
  }

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), boundedGraceMs);
  });
  const outcome = await Promise.race([
    Promise.allSettled(active).then(() => 'drained' as const),
    timeout,
  ]);
  if (timer) {
    clearTimeout(timer);
  }
  const finished = outcome === 'drained';
  const remaining = activeJobPromises.size;
  logger(finished ? 'info' : 'warn', {
    event: finished ? 'commentary_shutdown_drain_completed' : 'commentary_shutdown_drain_timeout',
    remaining,
    droppedQueued,
    graceMs: boundedGraceMs,
  });
  return { finished, remaining, droppedQueued, graceMs: boundedGraceMs };
}

export function resetCommentaryState(): void {
  roundRobinIndex = 0;
  acceptingCommentaryJobs = true;
  inFlightKeys.clear();
  queuedJobs.length = 0;
  queuedKeys.clear();
  activeJobPromises.clear();
  activeJobs = 0;
  modelCooldowns.clear();
  modelRecentFailures.clear();
  recoverySweepActive = false;
  saturationFirstSeen.clear();
  for (const timer of recoveryTimers.values()) {
    clearInterval(timer);
  }
  recoveryTimers.clear();
  for (const resolve of [...pendingSleepResolvers]) {
    resolve();
  }
  pendingSleepResolvers.clear();
}
