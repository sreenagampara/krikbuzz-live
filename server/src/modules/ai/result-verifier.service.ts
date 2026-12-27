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
    const hasLegacyOnly = result.inningsResults.some((item) => item.excludedLegacyRecords === true);
    if (hasLegacyOnly) {
      return {
        ok: false,
        reason:
          'Historical player identity is unavailable for the earlier legacy deliveries in this innings.',
      };
    }
    if (result.playerName) {
      return {
        ok: false,
        reason: `No matching data found for ${result.playerName} in the current cycle.`,
      };
    }
    return {
      ok: false,
      reason: "I can't answer that from the match data currently available.",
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
