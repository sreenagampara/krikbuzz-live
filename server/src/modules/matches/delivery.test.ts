import { describe, expect, it } from 'vitest';
import { deriveInningsLineupState, generateDelivery } from './delivery.js';
import { DEMO_TEAM_A_ROSTER, DEMO_TEAM_B_ROSTER } from './rosters.js';
import type { MatchSnapshot, StoredBall } from './scoring.js';

function makeBall(seq: number, overrides: Partial<StoredBall> = {}): StoredBall {
  return {
    matchId: 'demo',
    seq,
    cycle: 1,
    innings: 1,
    over: 1,
    deliveryInOver: seq,
    legalBallNumber: seq,
    batter: DEMO_TEAM_A_ROSTER.players[0],
    bowler: DEMO_TEAM_B_ROSTER.bowlers[0],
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

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    cycle: 1,
    currentInnings: 1,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    overs: '0.0',
    runRate: 0,
    lastSeq: 0,
    status: 'live',
    predictionOpenOver: 1,
    deliveryInOver: 0,
    simulatorRunning: true,
    ...overrides,
  };
}

describe('delivery rosters and cricket lineup state', () => {
  it('uses verified India and Australia player names instead of placeholders', () => {
    const inn1 = generateDelivery(makeSnapshot({ currentInnings: 1 }), 'India', 'Australia', () => 0.5);
    expect(DEMO_TEAM_A_ROSTER.players).toContain(inn1.batter);
    expect(DEMO_TEAM_B_ROSTER.bowlers).toContain(inn1.bowler);
    expect(inn1.batter).not.toMatch(/Batter \d+/);
    expect(inn1.bowler).not.toMatch(/Bowler \d+/);

    const inn2 = generateDelivery(makeSnapshot({ currentInnings: 2 }), 'India', 'Australia', () => 0.5);
    expect(DEMO_TEAM_B_ROSTER.players).toContain(inn2.batter);
    expect(DEMO_TEAM_A_ROSTER.bowlers).toContain(inn2.bowler);
  });

  it('rotates strike on odd runs off the bat and on odd byes/leg-byes', () => {
    const opening = deriveInningsLineupState([], DEMO_TEAM_A_ROSTER, DEMO_TEAM_B_ROSTER);
    expect(opening.striker).toBe('Rohit Sharma');
    expect(opening.nonStriker).toBe('Yashasvi Jaiswal');

    const afterSingle = deriveInningsLineupState(
      [makeBall(1, { runsOffBat: 1, totalRuns: 1 })],
      DEMO_TEAM_A_ROSTER,
      DEMO_TEAM_B_ROSTER,
    );
    expect(afterSingle.striker).toBe('Yashasvi Jaiswal');
    expect(afterSingle.nonStriker).toBe('Rohit Sharma');

    const afterByeSingle = deriveInningsLineupState(
      [
        makeBall(1, { runsOffBat: 1, totalRuns: 1 }),
        makeBall(2, { extraType: 'leg-bye', extraRuns: 1, totalRuns: 1 }),
      ],
      DEMO_TEAM_A_ROSTER,
      DEMO_TEAM_B_ROSTER,
    );
    expect(afterByeSingle.striker).toBe('Rohit Sharma');
    expect(afterByeSingle.nonStriker).toBe('Yashasvi Jaiswal');
  });

  it('rotates strike and changes bowler at the end of a legal over', () => {
    const overBalls = Array.from({ length: 6 }, (_, i) =>
      makeBall(i + 1, { over: 1, deliveryInOver: i + 1, legalBallNumber: i + 1, runsOffBat: 0 }),
    );
    const state = deriveInningsLineupState(overBalls, DEMO_TEAM_A_ROSTER, DEMO_TEAM_B_ROSTER);
    expect(state.striker).toBe('Yashasvi Jaiswal');
    expect(state.nonStriker).toBe('Rohit Sharma');
    expect(state.currentBowler).toBe(DEMO_TEAM_B_ROSTER.bowlers[1]);
    expect(state.currentBowler).not.toBe(DEMO_TEAM_B_ROSTER.bowlers[0]);
  });

  it('replaces dismissed striker and non-striker without ever returning a dismissed batter', () => {
    const balls = [
      makeBall(1, { isWicket: true, wicketType: 'bowled', playerOut: 'Rohit Sharma', countsAsBowlerWicket: true }),
      makeBall(2, { isWicket: true, wicketType: 'run_out', playerOut: 'Yashasvi Jaiswal', countsAsBowlerWicket: false }),
    ];
    const state = deriveInningsLineupState(balls, DEMO_TEAM_A_ROSTER, DEMO_TEAM_B_ROSTER);
    expect(state.dismissed.has('Rohit Sharma')).toBe(true);
    expect(state.dismissed.has('Yashasvi Jaiswal')).toBe(true);
    expect(state.striker).toBe('Virat Kohli');
    expect(state.nonStriker).toBe('Suryakumar Yadav');
    expect(state.dismissed.has(state.striker)).toBe(false);
    expect(state.dismissed.has(state.nonStriker)).toBe(false);

    // Subsequent delivery must never bring back a dismissed batter.
    const next = generateDelivery(
      makeSnapshot({ legalBalls: 2, deliveryInOver: 2, wickets: 2 }),
      'India',
      'Australia',
      () => 0.5,
      balls,
    );
    expect(next.batter).toBe('Virat Kohli');
    expect(state.dismissed.has(next.batter)).toBe(false);
  });

  it('handles legacy placeholder balls gracefully without breaking lineup tracking', () => {
    const legacy = [
      makeBall(1, { batter: 'India Batter 1', bowler: 'Australia Bowler 1', runsOffBat: 4, totalRuns: 4 }),
    ];
    const state = deriveInningsLineupState(legacy, DEMO_TEAM_A_ROSTER, DEMO_TEAM_B_ROSTER);
    expect(state.striker).toBe('Rohit Sharma');
    expect(state.currentBowler).toBe('Mitchell Starc');
  });
});
