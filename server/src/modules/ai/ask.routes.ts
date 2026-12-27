import { Router, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthenticatedRequest } from '../../middleware/auth.js';
import { MatchNotFoundError, getMatchSnapshot } from '../matches/matchService.js';
import { getMatchKnownPlayers } from '../matches/rosters.js';
import { UNSUPPORTED_ANSWER, generateGroundedAnswer } from './answer-generator.service.js';
import { executeQuery } from './query-executor.service.js';
import { AskUnavailableError, generateQueryPlan, type AskModelOptions } from './query-planner.service.js';
import { translateQueryPlan } from './query-translator.service.js';
import { validateQueryPlan } from './query-validator.service.js';
import { verifyQueryResult } from './result-verifier.service.js';

const askBodySchema = z
  .object({
    question: z.string().trim().min(1).max(300),
  })
  .strict();

export async function answerMatchQuestion(
  matchId: string,
  question: string,
  options?: AskModelOptions,
): Promise<string> {
  const { match, snapshot } = await getMatchSnapshot(matchId);
  const knownPlayers = getMatchKnownPlayers(match.teamA, match.teamB);

  const rawPlan = await generateQueryPlan(question, {
    ...options,
    knownPlayers,
  });
  const validated = validateQueryPlan(rawPlan);
  if (!validated.ok || !validated.plan.supported) {
    return UNSUPPORTED_ANSWER;
  }

  const translated = translateQueryPlan(validated.plan, {
    matchId,
    cycle: snapshot.cycle,
    currentInnings: snapshot.currentInnings,
    teamA: match.teamA,
    teamB: match.teamB,
  });

  const executed = await executeQuery(translated);
  const verified = verifyQueryResult(executed);
  if (!verified.ok) {
    return verified.reason;
  }

  return generateGroundedAnswer(question, verified.data, options);
}

export function createAskRouter(jwtSecret: string): Router {
  const router = Router();

  router.post('/:id/ask', requireAuth(jwtSecret), async (req: AuthenticatedRequest, res: Response) => {
    const parsed = askBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid question' });
      return;
    }

    try {
      const answer = await answerMatchQuestion(req.params.id, parsed.data.question);
      res.status(200).json({ answer });
    } catch (error) {
      if (error instanceof MatchNotFoundError) {
        res.status(404).json({ error: error.message });
        return;
      }
      if (error instanceof AskUnavailableError) {
        res.status(503).json({ error: 'Ask the Match is temporarily unavailable' });
        return;
      }
      console.error('Ask request failed:', error instanceof Error ? error.message : error);
      res.status(500).json({ error: 'Unable to answer question' });
    }
  });

  return router;
}
