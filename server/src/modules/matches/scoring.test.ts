import { describe, expect, it } from 'vitest';
import {
  BALLS_PER_INNINGS,
  type DeliveryFacts,
  type StoredBall,
  calculateInningsStats,
  calculateOverRuns,
  calculateRunRate,
  deriveMatchSnapshot,
  formatOvers,
  isInningsOver,
  isLegalExtra,
} from './scoring.js';

function delivery(overrides: Partial<DeliveryFacts> = {}): DeliveryFacts {
  return {
    batter: 'Batter A',
    bowler: 'Bowler A',
    runsOffBat: 0,
    extraType: null,
    extraRuns: 0,
    totalRuns: 0,
    isLegal: true,
    isWicket: false,
    wicketType: null,
    playerOut: null,
    isBoundary: false,
    countsAsBowlerWicket: false,
    ...overrides,
  };
}

function storedBall(seq: number, overrides: Partial<StoredBall> = {}): StoredBall {
  return {
    matchId: 'demo',
    seq,
    cycle: 1,
    innings: 1,
    over: 1,
    deliveryInOver: 1,
    legalBallNumber: seq,
    ...delivery(),
    ...overrides,
  };
}

describe('legality and basic calculations', () => {
  it('treats wides and no-balls as illegal and byes/leg-byes as legal', () => {
    expect(isLegalExtra(null)).toBe(true);
    expect(isLegalExtra('wide')).toBe(false);
    expect(isLegalExtra('no-ball')).toBe(false);
    expect(isLegalExtra('bye')).toBe(true);
    expect(isLegalExtra('leg-bye')).toBe(true);
  });

  it('formats overs from legal balls only', () => {
    expect(formatOvers(0)).toBe('0.0');
    expect(formatOvers(6)).toBe('1.0');
    expect(formatOvers(31)).toBe('5.1');
  });

  it('calculates run rate from legal balls', () => {
    expect(calculateRunRate(42, 0)).toBe(0);
    expect(calculateRunRate(42, 31)).toBe(8.13);
  });

  it('detects innings end at 120 legal balls or 10 wickets', () => {
    expect(isInningsOver(119, 5)).toBe(false);
    expect(isInningsOver(BALLS_PER_INNINGS, 5)).toBe(true);
    expect(isInningsOver(30, 9)).toBe(false);
    expect(isInningsOver(30, 10)).toBe(true);
  });
});

describe('innings statistics', () => {
  it('separates batter runs, extras and team total', () => {
    const stats = calculateInningsStats([
      delivery({ batter: 'Batter A', runsOffBat: 4, totalRuns: 4, isBoundary: true }),
      delivery({ batter: 'Batter A', extraType: 'wide', extraRuns: 1, totalRuns: 1, isLegal: false }),
      delivery({ batter: 'Batter A', extraType: 'no-ball', extraRuns: 1, runsOffBat: 6, totalRuns: 7, isLegal: false, isBoundary: true }),
      delivery({ batter: 'Batter B', extraType: 'bye', extraRuns: 2, totalRuns: 2, isLegal: true }),
      delivery({ batter: 'Batter B', extraType: 'leg-bye', extraRuns: 1, totalRuns: 1, isLegal: true }),
    ]);

    expect(stats.runs).toBe(15);
    expect(stats.batterRuns).toEqual({ 'Batter A': 10 });
    expect(stats.batterRuns['Batter B'] ?? 0).toBe(0);
    expect(stats.legalBalls).toBe(3);
    expect(stats.overs).toBe('0.3');
    expect(stats.runRate).toBe(30);
    expect(stats.boundaries).toEqual({ 'Batter A': 2 });
  });

  it('counts bowler wickets but excludes run-outs and other non-bowler dismissals', () => {
    const stats = calculateInningsStats([
      delivery({ bowler: 'Bowler A', isWicket: true, wicketType: 'bowled', playerOut: 'Batter A', countsAsBowlerWicket: true }),
      delivery({ bowler: 'Bowler B', isWicket: true, wicketType: 'caught', playerOut: 'Batter B', countsAsBowlerWicket: true }),
      delivery({ bowler: 'Bowler B', isWicket: true, wicketType: 'run_out', playerOut: 'Batter C', countsAsBowlerWicket: false }),
      delivery({ bowler: 'Bowler A', isWicket: true, wicketType: 'retired_hurt', playerOut: 'Batter D', countsAsBowlerWicket: false }),
    ]);

    expect(stats.wickets).toBe(4);
    expect(stats.bowlerWickets).toEqual({ 'Bowler A': 1, 'Bowler B': 1 });
  });

  it('sums over runs including extras', () => {
    const overBalls = [
      delivery({ runsOffBat: 4, totalRuns: 4 }),
      delivery({ extraType: 'wide', extraRuns: 1, totalRuns: 1, isLegal: false }),
      delivery({ runsOffBat: 3, totalRuns: 3 }),
    ];
    expect(calculateOverRuns(overBalls)).toBe(8);
  });
});

describe('match snapshot reconstruction', () => {
  it('derives score, overs and prediction-open over from stored balls', () => {
    const balls = [
      storedBall(1, { runsOffBat: 4, totalRuns: 4, isBoundary: true }),
      storedBall(2, { extraType: 'wide', extraRuns: 1, totalRuns: 1, isLegal: false, deliveryInOver: 2, legalBallNumber: null }),
      storedBall(3, { runsOffBat: 6, totalRuns: 6, isBoundary: true, over: 2, deliveryInOver: 1, legalBallNumber: 2 }),
    ];
    const snapshot = deriveMatchSnapshot(balls);

    expect(snapshot.status).toBe('live');
    expect(snapshot.runs).toBe(11);
    expect(snapshot.legalBalls).toBe(2);
    expect(snapshot.overs).toBe('0.2');
    expect(snapshot.runRate).toBe(33);
    expect(snapshot.lastSeq).toBe(3);
    expect(snapshot.predictionOpenOver).toBe(3);
  });

  it('computes predictionOpenOver as the next not-yet-started over', () => {
    expect(deriveMatchSnapshot([]).predictionOpenOver).toBe(1);
    expect(
      deriveMatchSnapshot([
        storedBall(1, { over: 1, extraType: 'wide', extraRuns: 1, totalRuns: 1, isLegal: false, legalBallNumber: null }),
      ]).predictionOpenOver,
    ).toBe(2);
    expect(
      deriveMatchSnapshot([
        storedBall(1, { over: 1, runsOffBat: 1, totalRuns: 1, isLegal: true, legalBallNumber: 1 }),
      ]).predictionOpenOver,
    ).toBe(2);

    const overOne = Array.from({ length: 6 }, (_, i) =>
      storedBall(i + 1, { over: 1, deliveryInOver: i + 1, legalBallNumber: i + 1 }),
    );
    expect(deriveMatchSnapshot(overOne).predictionOpenOver).toBe(2);

    const nineteenOvers = Array.from({ length: 114 }, (_, i) =>
      storedBall(i + 1, {
        over: Math.floor(i / 6) + 1,
        deliveryInOver: (i % 6) + 1,
        legalBallNumber: i + 1,
      }),
    );
    expect(deriveMatchSnapshot(nineteenOvers).predictionOpenOver).toBe(20);

    const startedOverTwenty = [
      ...nineteenOvers,
      storedBall(115, { over: 20, deliveryInOver: 1, legalBallNumber: 115 }),
    ];
    expect(deriveMatchSnapshot(startedOverTwenty).predictionOpenOver).toBeNull();
  });

  it('transitions from innings 1 to innings 2 on the 120th legal ball', () => {
    const balls: StoredBall[] = [];
    for (let i = 1; i <= BALLS_PER_INNINGS; i += 1) {
      balls.push(storedBall(i, {
        over: Math.floor((i - 1) / 6) + 1,
        deliveryInOver: ((i - 1) % 6) + 1,
        legalBallNumber: i,
        runsOffBat: 1,
        totalRuns: 1,
      }));
    }

    const snapshot = deriveMatchSnapshot(balls);
    expect(snapshot.status).toBe('live');
    expect(snapshot.cycle).toBe(1);
    expect(snapshot.currentInnings).toBe(2);
    expect(snapshot.runs).toBe(0);
    expect(snapshot.legalBalls).toBe(0);
    expect(snapshot.lastSeq).toBe(BALLS_PER_INNINGS);
    expect(snapshot.predictionOpenOver).toBe(1);
  });

  it('transitions to cycle 2 after the second innings ends at 10 wickets', () => {
    const firstInnings: StoredBall[] = [];
    for (let i = 1; i <= 10; i += 1) {
      firstInnings.push(storedBall(i, {
        over: i,
        deliveryInOver: 1,
        legalBallNumber: i,
        isWicket: true,
        wicketType: 'bowled',
        countsAsBowlerWicket: true,
      }));
    }
    const secondInnings: StoredBall[] = firstInnings.map((ball, index) => ({
      ...ball,
      seq: 11 + index,
      cycle: 1,
      innings: 2,
      over: index + 1,
      deliveryInOver: 1,
      legalBallNumber: index + 1,
    }));

    const snapshot = deriveMatchSnapshot([...firstInnings, ...secondInnings]);
    expect(snapshot.cycle).toBe(2);
    expect(snapshot.currentInnings).toBe(1);
    expect(snapshot.wickets).toBe(0);
    expect(snapshot.legalBalls).toBe(0);
    expect(snapshot.lastSeq).toBe(20);
    expect(snapshot.predictionOpenOver).toBe(1);
  });

  it('preserves lastSeq as the maximum stored value and leaves status scheduled with no balls', () => {
    expect(deriveMatchSnapshot([], { lastSeq: 12, status: 'scheduled' }).status).toBe('scheduled');
    expect(deriveMatchSnapshot([storedBall(5)], { lastSeq: 9 }).lastSeq).toBe(9);
  });
});
