export const DEFAULT_DECISIONS_API_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const DECISIONS_API_URL = DEFAULT_DECISIONS_API_URL;
const MODERATION_TIMEOUT_MS = 8000;

export class ModerationUnavailableError extends Error {
  status = 503;

  constructor(message = 'Chat moderation is temporarily unavailable') {
    super(message);
  }
}

export type ModerationResult = {
  allowed: boolean;
  confidence: number;
};

type DecisionsApiResponse = {
  answers?: {
    moderation?: {
      type?: string;
      choice?: string;
      confidence?: number;
      probabilities?: Record<string, number>;
    };
  };
};

export async function moderateChatMessage(
  text: string,
  options?: { apiKey?: string; model?: string; endpoint?: string; fetchFn?: typeof fetch },
): Promise<ModerationResult> {
  const apiKey = options?.apiKey ?? process.env.GOOGLE_AI_API_KEY?.trim();
  const model = options?.model ?? process.env.GEMINI_DECISION_MODEL?.trim();
  const endpoint = options?.endpoint ?? process.env.GEMINI_DECISIONS_API_URL?.trim() ?? DEFAULT_DECISIONS_API_URL;
  const fetchFn = options?.fetchFn ?? globalThis.fetch;

  if (!apiKey || !model) {
    throw new ModerationUnavailableError();
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODERATION_TIMEOUT_MS);

  let response: Response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        model,
        input: text,
        questions: {
          moderation: {
            type: 'choice',
            instructions:
              'Moderate this live cricket fan chat message. Allow normal sports banter, excitement, ordinary cricket criticism, and harmless disagreement about teams, players, or umpiring. Block hate speech, slurs, harassment, direct personal abuse, threats of violence, sexually explicit content, or spam/scams.',
            criteria: {
              allow:
                'Safe cricket fan chat including cheers, frustration, tactical criticism, and harmless disagreement.',
              block:
                'Abusive, hateful, harassing, threatening, sexually explicit, or spam content.',
            },
          },
        },
      }),
      signal: controller.signal,
    });
  } catch {
    throw new ModerationUnavailableError();
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    throw new ModerationUnavailableError();
  }

  let data: DecisionsApiResponse;
  try {
    data = (await response.json()) as DecisionsApiResponse;
  } catch {
    throw new ModerationUnavailableError();
  }

  const answer = data?.answers?.moderation;
  if (
    !answer ||
    answer.type !== 'choice' ||
    (answer.choice !== 'allow' && answer.choice !== 'block')
  ) {
    throw new ModerationUnavailableError();
  }

  const confidence = typeof answer.confidence === 'number' && Number.isFinite(answer.confidence)
    ? answer.confidence
    : null;
  if (confidence === null || confidence < 0 || confidence > 1) {
    throw new ModerationUnavailableError();
  }

  return {
    allowed: answer.choice === 'allow',
    confidence,
  };
}
