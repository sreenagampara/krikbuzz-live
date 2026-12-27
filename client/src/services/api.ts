export type MatchSnapshot = {
  id: string;
  teamA: string;
  teamB: string;
  status: 'scheduled' | 'live' | 'completed';
  cycle: number;
  currentInnings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  lastSeq: number;
  predictionOpenOver: number | null;
  simulatorRunning: boolean;
};

export type PredictionBucket = '0-5' | '6-10' | '11+';

export type AuthUser = {
  id: string;
  name: string;
  email: string;
  role: 'fan' | 'admin';
};

export type AuthResponse = {
  token: string;
  user: AuthUser;
};

export type LeaderboardEntry = {
  userId: string;
  name: string;
  points: number;
};

export type SubmittedPrediction = {
  matchId: string;
  cycle: number;
  innings: number;
  over: number;
  bucket: PredictionBucket;
  points: number;
  status: string;
};

export type ChatMessage = {
  id: string;
  matchId?: string;
  userId: string;
  userName: string;
  text: string;
  createdAt: string;
};

export type BallItem = {
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  deliveryInOver: number;
  legalBallNumber: number | null;
  batter: string;
  bowler: string;
  runsOffBat: number;
  extraType: string | null;
  extraRuns: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
  playerOut: string | null;
  isBoundary: boolean;
  countsAsBowlerWicket: boolean;
  commentary: string | null;
  commentaryStatus: 'pending' | 'ready' | 'failed';
  createdAt?: string;
};

export type MatchStreamEvent = { type: string } & Record<string, unknown>;

export const PREDICTION_BUCKETS: PredictionBucket[] = ['0-5', '6-10', '11+'];

export const INITIAL_RECONNECT_DELAY_MS = 1000;
export const MAX_RECONNECT_DELAY_MS = 15000;

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function isFatalMatchStatus(status: number): boolean {
  return status === 400 || status === 404;
}

export function getReconnectDelayMs(attempt: number): number {
  const safeAttempt = Math.max(0, attempt);
  return Math.min(INITIAL_RECONNECT_DELAY_MS * 2 ** safeAttempt, MAX_RECONNECT_DELAY_MS);
}

export function predictionKey(target: { cycle: number; innings: number; over: number }): string {
  return `${target.cycle}-${target.innings}-${target.over}`;
}

export function buildStreamUrl(
  protocol: string,
  host: string,
  matchId: string,
  since: number,
  configuredWsUrl?: string,
): string {
  const safeSince = Number.isInteger(since) && since >= 0 ? since : 0;
  const trimmedWsUrl = configuredWsUrl?.trim();
  if (trimmedWsUrl) {
    const url = new URL(trimmedWsUrl);
    url.searchParams.set('matchId', matchId);
    url.searchParams.set('since', String(safeSince));
    return url.toString();
  }
  const wsProtocol = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProtocol}//${host}/ws?matchId=${encodeURIComponent(matchId)}&since=${safeSince}`;
}

async function requestJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error =
      typeof body === 'object' && body !== null && 'error' in body
        ? String((body as { error: unknown }).error)
        : `Request failed (${response.status})`;
    throw new ApiError(error, response.status);
  }
  return body as T;
}

export async function getMatch(matchId = 'demo'): Promise<MatchSnapshot> {
  const data = await requestJson<{ match: MatchSnapshot }>(`/api/matches/${matchId}`);
  return data.match;
}

export async function getBallsSince(matchId = 'demo', since = 0): Promise<BallItem[]> {
  const safeSince = Number.isInteger(since) && since >= 0 ? since : 0;
  const data = await requestJson<{ balls: BallItem[] }>(
    `/api/matches/${matchId}/balls?since=${safeSince}`,
  );
  return data.balls;
}

export async function getMyPrediction(
  matchId: string,
  token: string,
): Promise<SubmittedPrediction | null> {
  const data = await requestJson<{ prediction: SubmittedPrediction | null }>(
    `/api/matches/${matchId}/predictions/me`,
    {
      headers: { Authorization: `Bearer ${token}` },
    },
  );
  return data.prediction;
}

export async function getLeaderboard(matchId = 'demo'): Promise<LeaderboardEntry[]> {
  const data = await requestJson<{ leaderboard: LeaderboardEntry[] }>(
    `/api/matches/${matchId}/leaderboard`,
  );
  return data.leaderboard;
}

export async function login(email: string, password: string): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/api/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  });
}

export async function signup(name: string, email: string, password: string): Promise<AuthResponse> {
  return requestJson<AuthResponse>('/api/auth/signup', {
    method: 'POST',
    body: JSON.stringify({ name, email, password }),
  });
}

export async function submitPrediction(
  matchId: string,
  bucket: PredictionBucket,
  token: string,
): Promise<SubmittedPrediction> {
  const data = await requestJson<{ prediction: SubmittedPrediction }>(
    `/api/matches/${matchId}/predictions`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ bucket }),
    },
  );
  return data.prediction;
}

export async function getChatHistory(
  matchId: string,
  token: string,
  options?: { beforeCreatedAt?: string; beforeId?: string; limit?: number },
): Promise<ChatMessage[]> {
  const params = new URLSearchParams();
  if (options?.limit !== undefined) {
    params.set('limit', String(options.limit));
  }
  if (options?.beforeCreatedAt && options?.beforeId) {
    params.set('beforeCreatedAt', options.beforeCreatedAt);
    params.set('beforeId', options.beforeId);
  }
  const query = params.toString();
  const url = `/api/matches/${matchId}/chat${query ? `?${query}` : ''}`;
  const data = await requestJson<{ messages: ChatMessage[] }>(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return data.messages;
}

export async function sendChatMessage(
  matchId: string,
  text: string,
  token: string,
): Promise<ChatMessage> {
  const data = await requestJson<{ message: ChatMessage }>(`/api/matches/${matchId}/chat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ text }),
  });
  return data.message;
}

export async function askMatch(
  matchId: string,
  question: string,
  token: string,
): Promise<string> {
  const data = await requestJson<{ answer: string }>(`/api/matches/${matchId}/ask`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: JSON.stringify({ question }),
  });
  return data.answer;
}

export function connectMatchStream(
  matchId: string,
  since: number,
  onEvent: (event: MatchStreamEvent) => void,
  onOpen: () => void,
  onClose: () => void,
): WebSocket {
  const url = buildStreamUrl(
    window.location.protocol,
    window.location.host,
    matchId,
    since,
    import.meta.env.VITE_WS_URL,
  );
  const socket = new WebSocket(url);
  socket.onopen = onOpen;
  socket.onmessage = (message) => {
    try {
      const event: unknown = JSON.parse(String(message.data));
      if (typeof event === 'object' && event !== null && typeof (event as { type?: unknown }).type === 'string') {
        onEvent(event as MatchStreamEvent);
      }
    } catch {
      return;
    }
  };
  socket.onclose = onClose;
  return socket;
}
