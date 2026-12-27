import type { AskMetric, SupportedQueryPlan } from './query-validator.service.js';

export type ServerMatchContext = {
  matchId: string;
  cycle: number;
  currentInnings: number;
  teamA?: string;
  teamB?: string;
};

export type TranslatedQuery = {
  metric: AskMetric;
  matchId: string;
  cycle: number;
  inningsList: number[];
  playerName: string | null;
  limit: number;
  maxTimeMs: number;
  maxDocsPerInnings: number;
  teamA: string;
  teamB: string;
};

export const ASK_QUERY_TIMEOUT_MS = 3000;
export const ASK_MAX_DOCS_PER_INNINGS = 500;

/**
 * Converts a validated QueryPlan into a safe read-only query descriptor.
 * Always injects matchId and cycle from server state, never from the model.
 */
export function translateQueryPlan(
  plan: SupportedQueryPlan,
  context: ServerMatchContext,
): TranslatedQuery {
  let inningsList: number[];
  if (plan.innings === 'current') {
    inningsList = [context.currentInnings];
  } else if (plan.innings === '1') {
    inningsList = [1];
  } else if (plan.innings === '2') {
    inningsList = [2];
  } else {
    inningsList = [1, 2];
  }

  return {
    metric: plan.metric,
    matchId: context.matchId,
    cycle: context.cycle,
    inningsList,
    playerName: plan.playerName,
    limit: plan.limit,
    maxTimeMs: ASK_QUERY_TIMEOUT_MS,
    maxDocsPerInnings: ASK_MAX_DOCS_PER_INNINGS,
    teamA: context.teamA ?? 'India',
    teamB: context.teamB ?? 'Australia',
  };
}
