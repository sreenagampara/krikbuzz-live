import { BallModel } from '../../models/Ball.js';
import { calculateInningsStats, type DeliveryFacts } from '../matches/scoring.js';
import type { AskMetric } from './query-validator.service.js';
import type { TranslatedQuery } from './query-translator.service.js';

export type RankedPlayer = {
  name: string;
  value: number;
};

export type InningsMetricResult = {
  innings: number;
  ballCount: number;
  value: number | string | RankedPlayer[] | null;
  playerMatched?: string | null;
};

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

function computeMetricForInnings(
  metric: AskMetric,
  balls: DeliveryFacts[],
  innings: number,
  playerName: string | null,
  limit: number,
): InningsMetricResult {
  if (balls.length === 0) {
    return { innings, ballCount: 0, value: null };
  }

  const stats = calculateInningsStats(balls);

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
    case 'top_scorer':
      return { innings, ballCount: balls.length, value: selectTopWithTies(stats.batterRuns, limit) };
    case 'most_boundaries':
      return { innings, ballCount: balls.length, value: selectTopWithTies(stats.boundaries, limit) };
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
        'batter bowler runsOffBat extraType extraRuns totalRuns isLegal isWicket wicketType playerOut isBoundary countsAsBowlerWicket',
      )
      .sort({ seq: 1 })
      .limit(query.maxDocsPerInnings)
      .maxTimeMS(query.maxTimeMs)
      .lean();

    inningsResults.push(
      computeMetricForInnings(
        query.metric,
        balls as DeliveryFacts[],
        innings,
        query.playerName,
        query.limit,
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
