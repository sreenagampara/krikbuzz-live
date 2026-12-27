import { describe, expect, it } from 'vitest';
import type { MatchSnapshot } from '../services/api.js';
import {
  EXAMPLE_ASK_QUESTIONS,
  formatChatTime,
  getBallChipLabel,
  getBallKind,
  getMatchStatusLabel,
} from './format.js';

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    id: 'demo',
    teamA: 'India',
    teamB: 'Australia',
    status: 'live',
    cycle: 1,
    currentInnings: 1,
    runs: 42,
    wickets: 2,
    legalBalls: 25,
    overs: '4.1',
    runRate: 10.08,
    lastSeq: 26,
    predictionOpenOver: 6,
    simulatorRunning: true,
    ...overrides,
  };
}

describe('UI formatting and classification helpers', () => {
  it('classifies wickets, boundaries, extras, dots, and normal runs accurately', () => {
    expect(getBallKind({ isWicket: true, isBoundary: false, runsOffBat: 0, extraType: null, totalRuns: 0 })).toBe('wicket');
    expect(getBallKind({ isWicket: false, isBoundary: true, runsOffBat: 6, extraType: null, totalRuns: 6 })).toBe('six');
    expect(getBallKind({ isWicket: false, isBoundary: true, runsOffBat: 4, extraType: null, totalRuns: 4 })).toBe('four');
    expect(getBallKind({ isWicket: false, isBoundary: false, runsOffBat: 4, extraType: null, totalRuns: 4 })).toBe('run');
    expect(getBallKind({ isWicket: false, isBoundary: false, runsOffBat: 0, extraType: 'wide', totalRuns: 1 })).toBe('extra');
    expect(getBallKind({ isWicket: false, isBoundary: false, runsOffBat: 0, extraType: null, totalRuns: 0 })).toBe('dot');
  });

  it('formats ball chip labels for wickets, extras, and runs', () => {
    expect(getBallChipLabel({ isWicket: true, extraType: null, totalRuns: 0 })).toBe('W');
    expect(getBallChipLabel({ isWicket: false, extraType: 'wide', totalRuns: 1 })).toBe('1wd');
    expect(getBallChipLabel({ isWicket: false, extraType: 'no-ball', totalRuns: 2 })).toBe('2nb');
    expect(getBallChipLabel({ isWicket: false, extraType: 'bye', totalRuns: 4 })).toBe('4b');
    expect(getBallChipLabel({ isWicket: false, extraType: 'leg-bye', totalRuns: 1 })).toBe('1lb');
    expect(getBallChipLabel({ isWicket: false, extraType: null, totalRuns: 6 })).toBe('6');
  });

  it('derives match status label from backend snapshot', () => {
    expect(getMatchStatusLabel(null)).toBe('SCHEDULED');
    expect(getMatchStatusLabel(makeSnapshot({ status: 'scheduled', simulatorRunning: false }))).toBe('SCHEDULED');
    expect(getMatchStatusLabel(makeSnapshot({ status: 'live', simulatorRunning: true }))).toBe('LIVE');
    expect(getMatchStatusLabel(makeSnapshot({ status: 'live', simulatorRunning: false }))).toBe('PAUSED');
    expect(getMatchStatusLabel(makeSnapshot({ status: 'completed', simulatorRunning: false }))).toBe('COMPLETED');
  });

  it('formats valid chat timestamps and handles invalid strings safely', () => {
    expect(formatChatTime('2026-12-27T12:30:00.000Z').length).toBeGreaterThan(0);
    expect(formatChatTime('not-a-date')).toBe('');
  });

  it('provides non-empty example Ask the Match questions', () => {
    expect(EXAMPLE_ASK_QUESTIONS.length).toBeGreaterThanOrEqual(3);
    for (const q of EXAMPLE_ASK_QUESTIONS) {
      expect(q.trim().length).toBeGreaterThan(5);
    }
  });
});
