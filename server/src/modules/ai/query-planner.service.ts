import { ALLOWED_INNINGS, ALLOWED_METRICS } from './query-validator.service.js';

export const DEFAULT_ASK_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const ASK_TIMEOUT_MS = 10_000;

export class AskUnavailableError extends Error {
  status = 503;

  constructor(message = 'Ask the Match is temporarily unavailable') {
    super(message);
  }
}

export type AskModelOptions = {
  apiKey?: string;
  models?: string[];
  baseUrl?: string;
  fetchFn?: typeof fetch;
};

type GenerateContentResponse = {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string; thought?: boolean }>;
    };
  }>;
};

export function getConfiguredAskModels(): string[] {
  const models = [
    process.env.GEMINI_ASK_MODEL_PRIMARY?.trim(),
    process.env.GEMINI_ASK_MODEL_BACKUP?.trim(),
  ].filter((value): value is string => Boolean(value));
  return [...new Set(models)];
}

export async function callAskModels(
  prompt: string,
  options?: AskModelOptions & { jsonMode?: boolean; maxOutputTokens?: number },
): Promise<string> {
  const apiKey = options?.apiKey ?? process.env.GOOGLE_AI_API_KEY?.trim();
  const models = options?.models ?? getConfiguredAskModels();
  const baseUrl = options?.baseUrl ?? DEFAULT_ASK_BASE_URL;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;

  if (!apiKey || models.length === 0) {
    throw new AskUnavailableError();
  }

  for (const model of models) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ASK_TIMEOUT_MS);
    try {
      const generationConfig: Record<string, unknown> = {
        temperature: 0,
        maxOutputTokens: options?.maxOutputTokens ?? 256,
      };
      if (options?.jsonMode) {
        generationConfig.responseMimeType = 'application/json';
      }

      const response = await fetchFn(`${baseUrl}/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig,
        }),
        signal: controller.signal,
      });

      if (!response.ok) {
        continue;
      }

      const data = (await response.json()) as GenerateContentResponse;
      const text =
        data?.candidates?.[0]?.content?.parts
          ?.filter((part) => part.thought !== true)
          .map((part) => part.text ?? '')
          .join('')
          .trim() ?? '';
      if (text.length > 0) {
        return text;
      }
    } catch {
      // Try backup model on timeout, network, or provider error.
    } finally {
      clearTimeout(timer);
    }
  }

  throw new AskUnavailableError();
}

export function buildPlannerPrompt(question: string, knownPlayers: string[] = []): string {
  const lines = [
    'Convert the cricket match question into a strict JSON query plan.',
    'Do not include markdown, code fences, or explanations. Return JSON only.',
    'Return {"supported": false} if the question asks about previous cycles, weather, player careers, predictions, venue history, opinions, or any metric not listed below.',
    `Allowed metrics: ${ALLOWED_METRICS.join(', ')}`,
    `Allowed innings: ${ALLOWED_INNINGS.join(', ')}`,
    'Rules:',
    '- Return {"supported": true, "metric": "...", "innings": "...", "playerName": null | "<name>", "limit": 1..5}',
    '- "playerName" is required ONLY for "player_runs" and "bowler_wickets"; otherwise it must be null.',
    '- "limit" may be 1 to 5 ONLY for "top_scorer" and "most_boundaries"; otherwise it must be 1.',
    '- Use "both" when the user asks to compare innings 1 and innings 2.',
    '- Use "current_lineup" with innings "current", playerName null, and limit 1 for questions like "Who is batting now?", "Who is on strike?", "Who is the non-striker?", "Who is bowling now?", "Who is the current batsman?", or "Which players are at the crease?".',
    '- Never include matchId, cycle, collection names, or MongoDB operators.',
  ];
  if (knownPlayers.length > 0) {
    lines.push(
      `- If the user refers to a player by surname or partial name, map it to the matching full name from this active roster: ${knownPlayers.join(', ')}`,
    );
  }
  lines.push(`Question: ${question}`);
  return lines.join('\n');
}

function stripJsonFences(raw: string): string {
  return raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

export async function generateQueryPlan(
  question: string,
  options?: AskModelOptions & { knownPlayers?: string[] },
): Promise<unknown> {
  const raw = await callAskModels(buildPlannerPrompt(question, options?.knownPlayers), {
    ...options,
    jsonMode: true,
    maxOutputTokens: 160,
  });

  try {
    return JSON.parse(stripJsonFences(raw));
  } catch {
    return { supported: false };
  }
}
