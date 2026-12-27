import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { AskCard } from './components/AskCard.js';
import { ChatCard } from './components/ChatCard.js';
import { CommentaryFeed } from './components/CommentaryFeed.js';
import { LeaderboardCard } from './components/LeaderboardCard.js';
import { PredictionCard } from './components/PredictionCard.js';
import { Scoreboard } from './components/Scoreboard.js';
import {
  ApiError,
  askMatch,
  connectMatchStream,
  getBallsSince,
  getChatHistory,
  getLeaderboard,
  getMatch,
  getMyPrediction,
  getReconnectDelayMs,
  isFatalMatchStatus,
  login,
  predictionKey,
  sendChatMessage,
  signup,
  submitPrediction,
} from './services/api.js';
import type {
  AuthResponse,
  AuthUser,
  BallItem,
  ChatMessage,
  LeaderboardEntry,
  MatchSnapshot,
  PredictionBucket,
  SubmittedPrediction,
} from './services/api.js';
import { checkBackendHealth } from './services/health.js';

const MATCH_ID = 'demo';
const TOKEN_KEY = 'krikbuzz_token';
const USER_KEY = 'krikbuzz_user';

type Status = 'loading' | 'connected' | 'error';
type OpenTarget = { cycle: number; innings: number; over: number };
type LastOutcome = { text: string; cancelled: boolean };

function readStoredUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) {
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { id?: unknown }).id === 'string' &&
      typeof (parsed as { name?: unknown }).name === 'string' &&
      typeof (parsed as { role?: unknown }).role === 'string'
    ) {
      return parsed as AuthUser;
    }
    return null;
  } catch {
    return null;
  }
}

function App() {
  const [status, setStatus] = useState<Status>('loading');
  const [fatalMatchError, setFatalMatchError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<MatchSnapshot | null>(null);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [leaderboardLoading, setLeaderboardLoading] = useState(true);
  const [leaderboardError, setLeaderboardError] = useState<string | null>(null);
  const [streamOpen, setStreamOpen] = useState(false);
  const [streamTarget, setStreamTarget] = useState<OpenTarget | null>(null);
  const [lockedKey, setLockedKey] = useState<string | null>(null);
  const [lastOutcome, setLastOutcome] = useState<LastOutcome | null>(null);
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [user, setUser] = useState<AuthUser | null>(readStoredUser);
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('signup');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authError, setAuthError] = useState<string | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [selectedBucket, setSelectedBucket] = useState<PredictionBucket | null>(null);
  const [submittedPrediction, setSubmittedPrediction] = useState<SubmittedPrediction | null>(null);
  const [predictionError, setPredictionError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatText, setChatText] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [chatSending, setChatSending] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatHasOlder, setChatHasOlder] = useState(false);
  const [recentBalls, setRecentBalls] = useState<BallItem[]>([]);
  const [askQuestion, setAskQuestion] = useState('');
  const [askHistory, setAskHistory] = useState<Array<{ question: string; answer: string }>>([]);
  const [askLoading, setAskLoading] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);

  const lastSeqRef = useRef(0);
  const snapshotRef = useRef<MatchSnapshot | null>(null);
  const tokenRef = useRef<string | null>(token);
  const fatalMatchErrorRef = useRef<boolean>(false);

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  const clearAuth = useCallback((message?: string) => {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    tokenRef.current = null;
    setToken(null);
    setUser(null);
    setSubmittedPrediction(null);
    setSelectedBucket(null);
    setPredictionError(null);
    setChatMessages([]);
    setChatError(null);
    setChatHasOlder(false);
    if (message) {
      setAuthError(message);
    }
  }, []);

  const loadChat = useCallback(
    async (activeToken?: string | null) => {
      const authToken = activeToken ?? tokenRef.current;
      if (!authToken) {
        setChatMessages([]);
        setChatHasOlder(false);
        return;
      }
      setChatLoading(true);
      setChatError(null);
      try {
        const messages = await getChatHistory(MATCH_ID, authToken, { limit: 50 });
        setChatMessages(messages);
        setChatHasOlder(messages.length === 50);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          clearAuth('Your session expired. Please log in again.');
          return;
        }
        setChatError(error instanceof Error ? error.message : 'Unable to load chat');
      } finally {
        setChatLoading(false);
      }
    },
    [clearAuth],
  );

  const loadMyPrediction = useCallback(
    async (activeToken?: string | null) => {
      const authToken = activeToken ?? tokenRef.current;
      if (!authToken) {
        setSubmittedPrediction(null);
        return;
      }
      try {
        const current = await getMyPrediction(MATCH_ID, authToken);
        setSubmittedPrediction(current);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          clearAuth('Your session expired. Please log in again.');
        }
      }
    },
    [clearAuth],
  );

  const loadBalls = useCallback(async (since?: number) => {
    try {
      const startSince = since ?? Math.max(0, (snapshotRef.current?.lastSeq ?? 0) - 20);
      const balls = await getBallsSince(MATCH_ID, startSince);
      if (balls.length === 0) {
        return;
      }
      setRecentBalls((current) => {
        const bySeq = new Map<number, BallItem>();
        for (const item of current) {
          bySeq.set(item.seq, item);
        }
        for (const item of balls) {
          bySeq.set(item.seq, item);
        }
        return [...bySeq.values()].sort((a, b) => b.seq - a.seq).slice(0, 20);
      });
    } catch {
      return;
    }
  }, []);

  const loadSnapshot = useCallback(async () => {
    try {
      const next = await getMatch(MATCH_ID);
      const previous = snapshotRef.current;
      const inningsChanged =
        previous !== null &&
        (previous.cycle !== next.cycle || previous.currentInnings !== next.currentInnings);
      const openOverChanged =
        previous !== null && previous.predictionOpenOver !== next.predictionOpenOver;

      if (inningsChanged) {
        setStreamTarget(null);
        setLockedKey(null);
        setLastOutcome(null);
      } else if (openOverChanged) {
        setStreamTarget(null);
        setLockedKey(null);
      }

      fatalMatchErrorRef.current = false;
      setFatalMatchError(null);
      snapshotRef.current = next;
      lastSeqRef.current = Math.max(lastSeqRef.current, next.lastSeq);
      setSnapshot(next);
      setStatus('connected');
      return next;
    } catch (error) {
      if (error instanceof ApiError && isFatalMatchStatus(error.status)) {
        fatalMatchErrorRef.current = true;
        setFatalMatchError(error.message);
      }
      setStatus('error');
      return null;
    }
  }, []);

  const loadLeaderboard = useCallback(async () => {
    setLeaderboardLoading(true);
    setLeaderboardError(null);
    try {
      setLeaderboard(await getLeaderboard(MATCH_ID));
    } catch (error) {
      setLeaderboardError(error instanceof Error ? error.message : 'Unable to load leaderboard');
    } finally {
      setLeaderboardLoading(false);
    }
  }, []);

  useEffect(() => {
    checkBackendHealth()
      .then((ok) => setStatus((current) => (current === 'error' ? 'error' : ok ? 'connected' : 'error')))
      .catch(() => setStatus('error'));
    void loadSnapshot().then((next) => {
      if (next) {
        void loadBalls(Math.max(0, next.lastSeq - 20));
      }
    });
    void loadLeaderboard();
    void loadMyPrediction();
    void loadChat();
  }, [loadSnapshot, loadBalls, loadLeaderboard, loadMyPrediction, loadChat]);

  useEffect(() => {
    if (fatalMatchError) {
      return;
    }

    let disposed = false;
    let reconnectTimer: number | undefined;
    let refreshTimer: number | undefined;
    let socket: WebSocket | undefined;
    let reconnectAttempt = 0;
    let hasOpenedOnce = false;

    const connect = () => {
      if (disposed || fatalMatchErrorRef.current) {
        return;
      }
      socket = connectMatchStream(
        MATCH_ID,
        lastSeqRef.current,
        (event) => {
          if (event.type === 'ball') {
            const seq = Number(event.seq);
            if (!Number.isFinite(seq) || seq <= lastSeqRef.current) {
              return;
            }
            lastSeqRef.current = seq;
            if (typeof event.ball === 'object' && event.ball !== null) {
              const incomingBall = { ...(event.ball as BallItem), seq };
              setRecentBalls((current) => {
                if (current.some((item) => item.seq === seq)) {
                  return current;
                }
                return [incomingBall, ...current].sort((a, b) => b.seq - a.seq).slice(0, 20);
              });
            }
            if (refreshTimer === undefined) {
              refreshTimer = window.setTimeout(() => {
                refreshTimer = undefined;
                void loadSnapshot();
              }, 150);
            }
            return;
          }
          if (event.type === 'commentary') {
            const seq = Number(event.seq);
            const commentaryStatus = String(event.commentaryStatus) as BallItem['commentaryStatus'];
            const commentary =
              typeof event.commentary === 'string' ? event.commentary : null;
            if (Number.isFinite(seq) && (commentaryStatus === 'ready' || commentaryStatus === 'failed')) {
              setRecentBalls((current) =>
                current.map((item) =>
                  item.seq === seq ? { ...item, commentary, commentaryStatus } : item,
                ),
              );
            }
            return;
          }
          if (event.type === 'prediction:opened') {
            const cycle = Number(event.cycle);
            const innings = Number(event.innings);
            const over = Number(event.over);
            setStreamTarget({ cycle, innings, over });
            setLockedKey(null);
            setLastOutcome(null);
            setPredictionError(null);
            return;
          }
          if (event.type === 'prediction:locked') {
            const cycle = Number(event.cycle);
            const innings = Number(event.innings);
            const over = Number(event.over);
            setStreamTarget(null);
            setLockedKey(predictionKey({ cycle, innings, over }));
            return;
          }
          if (event.type === 'prediction:result') {
            const over = Number(event.over);
            const overRuns = Number(event.overRuns);
            const actualBucket = String(event.actualBucket);
            setLastOutcome({ text: `Over ${over}: ${overRuns} runs (${actualBucket})`, cancelled: false });
            return;
          }
          if (event.type === 'prediction:cancelled') {
            const over = Number(event.over);
            setLastOutcome({ text: `Over ${over} cancelled — innings ended`, cancelled: true });
            return;
          }
          if (event.type === 'leaderboard:updated') {
            void loadLeaderboard();
            return;
          }
          if (event.type === 'chat' && typeof event.message === 'object' && event.message !== null) {
            const incoming = event.message as ChatMessage;
            if (typeof incoming.id === 'string') {
              setChatMessages((current) =>
                current.some((item) => item.id === incoming.id) ? current : [...current, incoming],
              );
            }
          }
        },
        () => {
          reconnectAttempt = 0;
          setStreamOpen(true);
          if (hasOpenedOnce) {
            setStreamTarget(null);
            setLockedKey(null);
            void loadSnapshot().then((next) => {
              if (next) {
                void loadBalls(Math.max(0, next.lastSeq - 20));
              }
            });
            void loadLeaderboard();
            void loadMyPrediction();
            void loadChat();
          }
          hasOpenedOnce = true;
        },
        () => {
          setStreamOpen(false);
          if (!disposed && !fatalMatchErrorRef.current) {
            const delay = getReconnectDelayMs(reconnectAttempt);
            reconnectAttempt += 1;
            reconnectTimer = window.setTimeout(connect, delay);
          }
        },
      );
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer !== undefined) {
        window.clearTimeout(reconnectTimer);
      }
      if (refreshTimer !== undefined) {
        window.clearTimeout(refreshTimer);
      }
      socket?.close();
    };
  }, [fatalMatchError, loadSnapshot, loadBalls, loadLeaderboard, loadMyPrediction, loadChat]);

  const inningsKey = snapshot ? `${snapshot.cycle}-${snapshot.currentInnings}` : '';
  const lockedForInnings = lockedKey !== null && lockedKey.startsWith(`${inningsKey}-`);
  const snapshotTarget: OpenTarget | null =
    snapshot && snapshot.predictionOpenOver !== null
      ? {
          cycle: snapshot.cycle,
          innings: snapshot.currentInnings,
          over: snapshot.predictionOpenOver,
        }
      : null;
  const openTarget =
    streamTarget &&
    snapshot &&
    streamTarget.cycle === snapshot.cycle &&
    streamTarget.innings === snapshot.currentInnings
      ? streamTarget
      : lockedForInnings
        ? null
        : snapshotTarget;
  const overKey = openTarget ? predictionKey(openTarget) : null;
  const submittedKey = submittedPrediction ? predictionKey(submittedPrediction) : null;
  const hasSubmitted = overKey !== null && submittedKey === overKey;

  useEffect(() => {
    setPredictionError(null);
  }, [overKey]);

  useEffect(() => {
    if (token && overKey) {
      void loadMyPrediction(token);
    }
  }, [token, overKey, loadMyPrediction]);

  function persistAuth(result: AuthResponse) {
    localStorage.setItem(TOKEN_KEY, result.token);
    localStorage.setItem(USER_KEY, JSON.stringify(result.user));
    tokenRef.current = result.token;
    setToken(result.token);
    setUser(result.user);
    setPassword('');
    setName('');
    setAuthError(null);
    void loadMyPrediction(result.token);
    void loadChat(result.token);
  }

  async function handleAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError(null);
    try {
      const result =
        authMode === 'signup'
          ? await signup(name.trim(), email.trim(), password)
          : await login(email.trim(), password);
      persistAuth(result);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Authentication failed');
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleAskSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = askQuestion.trim();
    if (!token || !trimmed || askLoading) {
      return;
    }
    setAskLoading(true);
    setAskError(null);
    try {
      const answer = await askMatch(MATCH_ID, trimmed, token);
      setAskHistory((current) => [{ question: trimmed, answer }, ...current].slice(0, 10));
      setAskQuestion('');
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearAuth('Your session expired. Please log in again.');
        return;
      }
      setAskError(error instanceof Error ? error.message : 'Unable to answer question');
    } finally {
      setAskLoading(false);
    }
  }

  async function handleLoadOlderChat() {
    if (!token || chatMessages.length === 0 || chatLoading) {
      return;
    }
    const oldest = chatMessages[0];
    setChatLoading(true);
    setChatError(null);
    try {
      const older = await getChatHistory(MATCH_ID, token, {
        beforeCreatedAt: oldest.createdAt,
        beforeId: oldest.id,
        limit: 50,
      });
      setChatHasOlder(older.length === 50);
      setChatMessages((current) => {
        const existingIds = new Set(current.map((item) => item.id));
        return [...older.filter((item) => !existingIds.has(item.id)), ...current];
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearAuth('Your session expired. Please log in again.');
        return;
      }
      setChatError(error instanceof Error ? error.message : 'Unable to load older messages');
    } finally {
      setChatLoading(false);
    }
  }

  async function handleSendChat(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = chatText.trim();
    if (!token || !trimmed || chatSending) {
      return;
    }
    setChatSending(true);
    setChatError(null);
    try {
      const message = await sendChatMessage(MATCH_ID, trimmed, token);
      setChatText('');
      setChatMessages((current) =>
        current.some((item) => item.id === message.id) ? current : [...current, message],
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearAuth('Your session expired. Please log in again.');
        return;
      }
      setChatError(error instanceof Error ? error.message : 'Unable to send message');
    } finally {
      setChatSending(false);
    }
  }

  async function handlePrediction() {
    if (!token || !openTarget || !selectedBucket || hasSubmitted) {
      return;
    }
    setSubmitting(true);
    setPredictionError(null);
    try {
      const prediction = await submitPrediction(MATCH_ID, selectedBucket, token);
      setSubmittedPrediction(prediction);
      setSelectedBucket(null);
      await loadLeaderboard();
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        clearAuth('Your session expired. Please log in again.');
        return;
      }
      setPredictionError(error instanceof Error ? error.message : 'Prediction failed');
      void loadSnapshot();
      void loadMyPrediction();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="app-wrap">
      <header className="site-header">
        <div className="header-inner">
          <div className="brand-group">
            <span className="brand-mark" aria-hidden="true">K</span>
            <div>
              <h1>Krikbuzz Live</h1>
              <p className="brand-sub">AI Cricket Match Centre</p>
            </div>
          </div>

          <span
            className={`conn-badge ${
              status === 'connected' ? (streamOpen ? 'conn-live' : 'conn-sync') : 'conn-error'
            }`}
            role="status"
          >
            {status === 'loading'
              ? 'Connecting…'
              : status === 'connected'
                ? streamOpen
                  ? 'Live stream'
                  : 'Reconnecting…'
                : fatalMatchError ?? 'Offline'}
          </span>
        </div>

        <nav className="section-nav" aria-label="Match centre sections">
          <a href="#commentary">Commentary</a>
          <a href="#predictions">Predict</a>
          <a href="#leaderboard">Leaderboard</a>
          <a href="#ask">Ask AI</a>
          <a href="#chat">Fan Chat</a>
        </nav>
      </header>

      <main className="shell">
        <div className="top-region">
          <Scoreboard snapshot={snapshot} recentBalls={recentBalls} streamOpen={streamOpen} />

          {user ? (
            <section className="card auth-row" aria-label="Account profile">
              <div>
                <p className="eyebrow">Signed in as</p>
                <strong>{user.name}</strong>
                <span className="role-tag">{user.role}</span>
              </div>
              <button type="button" className="secondary" onClick={() => clearAuth()}>
                Log out
              </button>
            </section>
          ) : (
            <section className="card" aria-label="Account sign in">
              <div className="tabs" role="tablist" aria-label="Authentication mode">
                <button
                  type="button"
                  role="tab"
                  aria-selected={authMode === 'signup'}
                  className={authMode === 'signup' ? 'tab active' : 'tab'}
                  onClick={() => setAuthMode('signup')}
                >
                  Sign up
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={authMode === 'login'}
                  className={authMode === 'login' ? 'tab active' : 'tab'}
                  onClick={() => setAuthMode('login')}
                >
                  Log in
                </button>
              </div>
              <form className="auth-form" onSubmit={handleAuth}>
                {authMode === 'signup' && (
                  <input
                    type="text"
                    placeholder="Display name"
                    aria-label="Display name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    required
                  />
                )}
                <input
                  type="email"
                  placeholder="Email address"
                  aria-label="Email address"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  required
                />
                <input
                  type="password"
                  placeholder="Password"
                  aria-label="Password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  required
                />
                <button type="submit" className="btn-primary" disabled={authBusy}>
                  {authBusy
                    ? 'Please wait…'
                    : authMode === 'signup'
                      ? 'Create fan account'
                      : 'Log in'}
                </button>
              </form>
              {authError && (
                <p className="error" role="alert">
                  {authError}
                </p>
              )}
            </section>
          )}
        </div>

        <div className="main-grid">
          <div className="grid-col">
            <CommentaryFeed balls={recentBalls} />
            <AskCard
              user={user}
              question={askQuestion}
              history={askHistory}
              loading={askLoading}
              error={askError}
              onChangeQuestion={setAskQuestion}
              onSubmit={handleAskSubmit}
            />
          </div>

          <div className="grid-col">
            <PredictionCard
              user={user}
              openTarget={openTarget}
              selectedBucket={selectedBucket}
              submittedPrediction={submittedPrediction}
              hasSubmitted={hasSubmitted}
              submitting={submitting}
              predictionError={predictionError}
              lastOutcome={lastOutcome}
              onSelectBucket={setSelectedBucket}
              onSubmit={() => void handlePrediction()}
            />
            <LeaderboardCard
              entries={leaderboard}
              loading={leaderboardLoading}
              error={leaderboardError}
              onRetry={() => void loadLeaderboard()}
            />
            <ChatCard
              user={user}
              messages={chatMessages}
              text={chatText}
              loading={chatLoading}
              sending={chatSending}
              error={chatError}
              hasOlder={chatHasOlder}
              onChangeText={setChatText}
              onLoadOlder={() => void handleLoadOlderChat()}
              onSubmit={handleSendChat}
            />
          </div>
        </div>
      </main>
    </div>
  );
}

export default App;
