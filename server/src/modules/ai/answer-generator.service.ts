import { callAskModels, type AskModelOptions } from './query-planner.service.js';
import type { ExecutedQueryResult } from './query-executor.service.js';

export const UNSUPPORTED_ANSWER =
  "I can't answer that from the match data currently available.";

export function buildAnswerPrompt(question: string, verifiedData: ExecutedQueryResult): string {
  return [
    'Answer the cricket question concisely in 1 or 2 plain-text sentences using ONLY the verified match data JSON below.',
    'Do not invent players, scores, overs, totals, or statistics not present in the JSON.',
    'When innings 1 and innings 2 are both present, report them separately and do not combine them into a single total.',
    'For current_lineup data, distinguish striker, nonStriker, currentBowler, dismissed players, and historical batters/bowlers clearly.',
    'If excludedLegacyRecords is true, mention briefly that earlier legacy placeholder records without real player names were excluded from player rankings.',
    'For ties, list every tied player.',
    `Question: ${question}`,
    `Verified data: ${JSON.stringify(verifiedData)}`,
  ].join('\n');
}

export async function generateGroundedAnswer(
  question: string,
  verifiedData: ExecutedQueryResult,
  options?: AskModelOptions,
): Promise<string> {
  const answer = await callAskModels(buildAnswerPrompt(question, verifiedData), {
    ...options,
    jsonMode: false,
    maxOutputTokens: 180,
  });
  return answer.replace(/\s+/g, ' ').trim();
}
