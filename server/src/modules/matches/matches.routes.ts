import { Router, type Request, type Response } from 'express';
import { parseSince } from '../../config/validation.js';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import { startSimulator } from '../simulator/simulator.js';
import {
  MatchNotFoundError,
  getBallsSince,
  getMatchSnapshot,
  listMatches,
  toBallResponse,
  toMatchResponse,
} from './matchService.js';

function handleError(error: unknown, res: Response): void {
  if (error instanceof MatchNotFoundError) {
    res.status(404).json({ error: error.message });
    return;
  }
  console.error('Match request failed:', error instanceof Error ? error.message : error);
  res.status(500).json({ error: 'Unable to complete match request' });
}

export function createMatchesRouter(jwtSecret: string): Router {
  const router = Router();

  router.get('/', async (_req: Request, res: Response) => {
    try {
      const matches = await listMatches();
      res.status(200).json({
        matches: matches.map((match) => ({
          id: match.matchId,
          teamA: match.teamA,
          teamB: match.teamB,
          status: match.status,
        })),
      });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/:id', async (req: Request, res: Response) => {
    try {
      const { match, snapshot } = await getMatchSnapshot(req.params.id);
      res.status(200).json({ match: toMatchResponse(match, snapshot) });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.get('/:id/balls', async (req: Request, res: Response) => {
    const since = parseSince(req.query.since);
    if (!since.ok) {
      res.status(400).json({ error: 'Invalid since parameter' });
      return;
    }

    try {
      const balls = await getBallsSince(req.params.id, since.value);
      res.status(200).json({ balls: balls.map(toBallResponse) });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.post('/:id/simulate', requireAuth(jwtSecret), requireAdmin, async (req: Request, res: Response) => {
    try {
      await startSimulator(req.params.id);
      res.status(200).json({ status: 'running', matchId: req.params.id });
    } catch (error) {
      handleError(error, res);
    }
  });

  return router;
}
