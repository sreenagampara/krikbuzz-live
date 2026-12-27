import { BallModel } from '../../models/Ball.js';
import { deriveInningsLineupState } from '../matches/delivery.js';
import { getTeamRoster } from '../matches/rosters.js';
import { calculateInningsStats, type DeliveryFacts, type StoredBall } from '../matches/scoring.js';
import type { AskMetric } from './query-validator.service.js';
import type { TranslatedQuery } from './query-translator.service.js';

export type RankedPlayer = {
  name: string;
  value: number;
};

export type CurrentLineupSummary = {
  striker: string;
  nonStriker: string;
  currentBowler: string;
  dismissed: string[];
  historicalBatters: string[];
  historicalBowlers: string[];
};

export type InningsMetricResult = {
  innings: number;
  ballCount: number;
  value: number | string | RankedPlayer[] | CurrentLineupSummary | null;
  playerMatched?: string | null;
  excludedLegacyRecords?: boolean;
};

export function isLegacyPlaceholderName(name: string): boolean {
  return /\b(Batter|Bowler)\s+\d+$/i.test(name.trim());
}

export type ExecutedQueryResult = {
  metric: AskMetric;
  matchId: string;
  cycle: number;
  playerName: string | null;
  limit: number;
  inningsResults: InningsMetricResult[];
};

function selectTopWithTies(counts: Record<string, number>, limit: number): RankedPlayer[] {
  const sorted = Object.entries(counts)
    .map(([name, value]) => ({ name, value }))
    .sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
  if (sorted.length === 0) {
    return [];
  }
  if (sorted.length <= limit) {
    return sorted;
  }
  const cutoff = sorted[limit - 1].value;
  return sorted.filter((entry) => entry.value >= cutoff);
}

function resolvePlayerName(candidates: Iterable<string>, requestedName: string | null): string | null {
  if (!requestedName) {
    return null;
  }
  const needle = requestedName.trim().toLowerCase();
  if (!needle) {
    return null;
  }
  const list = [...new Set(candidates)];

  const exact = list.find((name) => name.toLowerCase() === needle);
  if (exact) {
    return exact;
  }

  const surnameMatches = list.filter((name) => {
    const parts = name.trim().toLowerCase().split(/\s+/);
    return parts.length > 1 && parts[parts.length - 1] === needle;
  });
  if (surnameMatches.length === 1) {
    return surnameMatches[0];
  }

  return null;
}

function findPlayerValue(
  counts: Record<string, number>,
  requestedName: string,
): { matched: string | null; value: number | null } {
  const matched = resolvePlayerName(Object.keys(counts), requestedName);
  if (matched) {
    return { matched, value: counts[matched] };
  }
  return { matched: null, value: null };
}

function filterNamedCounts(counts: Record<string, number>): {
  named: Record<string, number>;
  excludedLegacy: boolean;
} {
  const named: Record<string, number> = {};
  let excludedLegacy = false;
  for (const [name, value] of Object.entries(counts)) {
    if (isLegacyPlaceholderName(name)) {
      excludedLegacy = true;
    } else {
      named[name] = value;
    }
  }
  return { named, excludedLegacy };
}

function computeMetricForInnings(
  metric: AskMetric,
  balls: StoredBall[],
  innings: number,
  playerName: string | null,
  limit: number,
  teamA: string,
  teamB: string,
): InningsMetricResult {
  if (balls.length === 0) {
    return { innings, ballCount: 0, value: null };
  }

  const stats = calculateInningsStats(balls as DeliveryFacts[]);

  switch (metric) {
    case 'team_runs':
      return { innings, ballCount: balls.length, value: stats.runs };
    case 'team_wickets':
      return { innings, ballCount: balls.length, value: stats.wickets };
    case 'legal_balls':
      return { innings, ballCount: balls.length, value: stats.legalBalls };
    case 'overs':
      return { innings, ballCount: balls.length, value: stats.overs };
    case 'run_rate':
      return { innings, ballCount: balls.length, value: stats.runRate };
    case 'current_lineup': {
      const isFirstInnings = innings === 1;
      const battingRoster = getTeamRoster(
        isFirstInnings ? teamA : teamB,
        isFirstInnings ? 'A' : 'B',
      );
      const bowlingRoster = getTeamRoster(
        isFirstInnings ? teamB : teamA,
        isFirstInnings ? 'B' : 'A',
      );
      const lineup = deriveInningsLineupState(balls, battingRoster, bowlingRoster);
      const historicalBatters = [
        ...new Set(balls.map((ball) => ball.batter).filter((name) => !isLegacyPlaceholderName(name))),
      ];
      const historicalBowlers = [
        ...new Set(balls.map((ball) => ball.bowler).filter((name) => !isLegacyPlaceholderName(name))),
      ];
      return {
        innings,
        ballCount: balls.length,
        value: {
          striker: lineup.striker,
          nonStriker: lineup.nonStriker,
          currentBowler: lineup.currentBowler,
          dismissed: [...lineup.dismissed],
          historicalBatters,
          historicalBowlers,
        },
      };
    }
    case 'top_scorer': {
      const { named, excludedLegacy } = filterNamedCounts(stats.batterRuns);
      return {
        innings,
        ballCount: balls.length,
        value: selectTopWithTies(named, limit),
        ...(excludedLegacy ? { excludedLegacyRecords: true } : {}),
      };
    }
    case 'most_boundaries': {
      const { named, excludedLegacy } = filterNamedCounts(stats.boundaries);
      return {
        innings,
        ballCount: balls.length,
        value: selectTopWithTies(named, limit),
        ...(excludedLegacy ? { excludedLegacyRecords: true } : {}),
      };
    }
    case 'player_runs': {
      const matched = resolvePlayerName(balls.map((ball) => ball.batter), playerName);
      if (!matched) {
        return { innings, ballCount: balls.length, value: null, playerMatched: null };
      }
      const found = findPlayerValue(stats.batterRuns, matched);
      return { innings, ballCount: balls.length, value: found.value ?? 0, playerMatched: matched };
    }
    case 'bowler_wickets': {
      const matched = resolvePlayerName(balls.map((ball) => ball.bowler), playerName);
      if (!matched) {
        return { innings, ballCount: balls.length, value: null, playerMatched: null };
      }
      const found = findPlayerValue(stats.bowlerWickets, matched);
      return { innings, ballCount: balls.length, value: found.value ?? 0, playerMatched: matched };
    }
  }
}

/**
 * Executes a trusted read-only query descriptor against stored balls in the active cycle.
 */
export async function executeQuery(query: TranslatedQuery): Promise<ExecutedQueryResult> {
  const inningsResults: InningsMetricResult[] = [];

  for (const innings of query.inningsList) {
    const balls = await BallModel.find({
      matchId: query.matchId,
      cycle: query.cycle,
      innings,
    })
      .select(
        'seq cycle innings over deliveryInOver legalBallNumber batter bowler runsOffBat extraType extraRuns totalRuns isLegal isWicket wicketType playerOut isBoundary countsAsBowlerWicket',
      )
      .sort({ seq: 1 })
      .limit(query.maxDocsPerInnings)
      .maxTimeMS(query.maxTimeMs)
      .lean();

    inningsResults.push(
      computeMetricForInnings(
        query.metric,
        balls as StoredBall[],
        innings,
        query.playerName,
        query.limit,
        query.teamA,
        query.teamB,
      ),
    );
  }

  return {
    metric: query.metric,
    matchId: query.matchId,
    cycle: query.cycle,
    playerName: query.playerName,
    limit: query.limit,
    inningsResults,
  };
}
