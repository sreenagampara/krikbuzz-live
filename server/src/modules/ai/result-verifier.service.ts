import type { ExecutedQueryResult, InningsMetricResult } from './query-executor.service.js';

export type VerifiedQueryResult = {
  ok: true;
  data: ExecutedQueryResult;
} | {
  ok: false;
  reason: string;
};

function hasUsableValue(item: InningsMetricResult): boolean {
  if (item.ballCount === 0 || item.value === null) {
    return false;
  }
  if (Array.isArray(item.value)) {
    return item.value.length > 0;
  }
  return true;
}

/**
 * Verifies executed database results are sufficient to answer the question
 * without inventing missing numbers or unknown players.
 */
export function verifyQueryResult(result: ExecutedQueryResult): VerifiedQueryResult {
  const withData = result.inningsResults.filter(hasUsableValue);
  if (withData.length === 0) {
    if (result.playerName) {
      return {
        ok: false,
        reason: `No matching data found for ${result.playerName} in the current cycle.`,
      };
    }
    return {
      ok: false,
      reason: 'Not enough match data is available yet to answer that question.',
    };
  }

  return {
    ok: true,
    data: {
      ...result,
      inningsResults: withData,
    },
  };
}
