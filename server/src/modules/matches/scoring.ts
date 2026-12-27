export const BALLS_PER_INNINGS = 120;
export const WICKETS_PER_INNINGS = 10;
export const BALLS_PER_OVER = 6;
export const OVERS_PER_INNINGS = BALLS_PER_INNINGS / BALLS_PER_OVER;

const ILLEGAL_EXTRA_TYPES = new Set(['wide', 'no-ball']);
export const BOWLER_WICKET_TYPES = new Set(['bowled', 'caught', 'lbw', 'stumped', 'hit_wicket']);

export type DeliveryFacts = {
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
};

export type StoredBall = DeliveryFacts & {
  matchId: string;
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  deliveryInOver: number;
  legalBallNumber: number | null;
};

export type InningsStats = {
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  batterRuns: Record<string, number>;
  bowlerWickets: Record<string, number>;
  boundaries: Record<string, number>;
};

export type MatchSnapshot = {
  cycle: number;
  currentInnings: number;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  lastSeq: number;
  status: 'scheduled' | 'live';
  predictionOpenOver: number | null;
  deliveryInOver: number;
  simulatorRunning: boolean;
};

export function isLegalExtra(extraType: string | null): boolean {
  if (extraType === null) {
    return true;
  }
  return !ILLEGAL_EXTRA_TYPES.has(extraType);
}

export function formatOvers(legalBalls: number): string {
  return `${Math.floor(legalBalls / BALLS_PER_OVER)}.${legalBalls % BALLS_PER_OVER}`;
}

export function calculateRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) {
    return 0;
  }
  return Number((runs / (legalBalls / BALLS_PER_OVER)).toFixed(2));
}

export function isInningsOver(legalBalls: number, wickets: number): boolean {
  return legalBalls >= BALLS_PER_INNINGS || wickets >= WICKETS_PER_INNINGS;
}

export function calculateInningsStats(balls: DeliveryFacts[]): InningsStats {
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  const batterRuns: Record<string, number> = {};
  const bowlerWickets: Record<string, number> = {};
  const boundaries: Record<string, number> = {};

  for (const ball of balls) {
    runs += ball.totalRuns;
    if (ball.isLegal) {
      legalBalls += 1;
    }
    if (ball.isWicket) {
      wickets += 1;
      if (ball.countsAsBowlerWicket) {
        bowlerWickets[ball.bowler] = (bowlerWickets[ball.bowler] ?? 0) + 1;
      }
    }
    if (ball.runsOffBat > 0) {
      batterRuns[ball.batter] = (batterRuns[ball.batter] ?? 0) + ball.runsOffBat;
    }
    if (ball.isBoundary) {
      boundaries[ball.batter] = (boundaries[ball.batter] ?? 0) + 1;
    }
  }

  return {
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(runs, legalBalls),
    batterRuns,
    bowlerWickets,
    boundaries,
  };
}

export function calculateOverRuns(balls: DeliveryFacts[]): number {
  return balls.reduce((total, ball) => total + ball.totalRuns, 0);
}

export function deriveMatchSnapshot(
  balls: StoredBall[],
  existing?: { lastSeq?: number; status?: string; simulatorRunning?: boolean },
): MatchSnapshot {
  const sorted = [...balls].sort((a, b) => a.seq - b.seq);
  let cycle = 1;
  let currentInnings = 1;
  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let deliveryInOver = 0;
  let startedOvers = new Set<number>();
  let lastSeq = existing?.lastSeq ?? 0;

  for (const ball of sorted) {
    if (ball.seq > lastSeq) {
      lastSeq = ball.seq;
    }
    if (ball.cycle !== cycle || ball.innings !== currentInnings) {
      cycle = ball.cycle;
      currentInnings = ball.innings;
      runs = 0;
      wickets = 0;
      legalBalls = 0;
      deliveryInOver = 0;
      startedOvers = new Set<number>();
    }

    runs += ball.totalRuns;
    deliveryInOver += 1;
    startedOvers.add(ball.over);
    if (ball.isLegal) {
      legalBalls += 1;
    }
    if (ball.isWicket) {
      wickets += 1;
    }

    if (isInningsOver(legalBalls, wickets)) {
      if (currentInnings === 1) {
        currentInnings = 2;
      } else {
        currentInnings = 1;
        cycle += 1;
      }
      runs = 0;
      wickets = 0;
      legalBalls = 0;
      deliveryInOver = 0;
      startedOvers = new Set<number>();
    }
  }

  let predictionOpenOver: number | null = null;
  if (!isInningsOver(legalBalls, wickets)) {
    let nextOver = 1;
    while (startedOvers.has(nextOver)) {
      nextOver += 1;
    }
    predictionOpenOver = nextOver <= OVERS_PER_INNINGS ? nextOver : null;
  }

  const status = sorted.length > 0
    ? 'live'
    : existing?.status === 'live'
      ? 'live'
      : 'scheduled';

  return {
    cycle,
    currentInnings,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calculateRunRate(runs, legalBalls),
    lastSeq,
    status,
    predictionOpenOver,
    deliveryInOver,
    simulatorRunning: existing?.simulatorRunning ?? false,
  };
}
