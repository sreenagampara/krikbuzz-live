import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthenticatedRequest } from '../../middleware/auth.js';
import { MatchNotFoundError } from '../matches/matchService.js';
import { getLeaderboard, getMyPrediction, PredictionConflictError, submitPrediction } from './predictionService.js';
import { PREDICTION_BUCKETS } from './scoring.js';

const predictionBodySchema = z
  .object({
    bucket: z.enum(PREDICTION_BUCKETS),
  })
  .strict();

function handleError(error: unknown, res: Response): void {
  if (error instanceof MatchNotFoundError) {
    res.status(404).json({ error: error.message });
    return;
  }
  if (error instanceof PredictionConflictError) {
    res.status(409).json({ error: error.message });
    return;
  }
  console.error('Prediction request failed:', error instanceof Error ? error.message : error);
  res.status(500).json({ error: 'Unable to complete prediction request' });
}

export function createPredictionsRouter(jwtSecret: string): Router {
  const router = Router();

  router.post('/:id/predictions', requireAuth(jwtSecret), async (req: AuthenticatedRequest, res: Response) => {
    if (req.auth?.role !== 'fan') {
      res.status(403).json({ error: 'Only fans can submit predictions' });
      return;
    }

    const parsed = predictionBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid prediction input' });
      return;
    }

    try {
      const prediction = await submitPrediction(req.params.id, req.auth.userId, parsed.data.bucket);
      res.status(201).json({ prediction });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/:id/predictions/me', requireAuth(jwtSecret), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const prediction = await getMyPrediction(req.params.id, req.auth!.userId);
      res.status(200).json({ prediction });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/:id/leaderboard', async (req: Request, res: Response) => {
    try {
      const leaderboard = await getLeaderboard(req.params.id);
      res.status(200).json({ leaderboard });
    } catch (error) {
      handleError(error, res);
    }
  });

  return router;
}
