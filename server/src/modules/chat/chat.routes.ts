import { Router, type Response } from 'express';
import { z } from 'zod';
import { requireAuth, type AuthenticatedRequest } from '../../middleware/auth.js';
import { broadcastMatchEvent } from '../../websocket/registry.js';
import { MatchNotFoundError } from '../matches/matchService.js';
import {
  ChatBlockedError,
  ChatRateLimitError,
  ChatValidationError,
  DEFAULT_CHAT_LIMIT,
  MAX_CHAT_LIMIT,
  listChatMessages,
  postChatMessage,
} from './chatService.js';
import { ModerationUnavailableError } from './moderation.js';

const chatBodySchema = z
  .object({
    text: z.string().trim().min(1).max(500),
  })
  .strict();

function parseLimit(raw: unknown): { ok: true; value: number } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: DEFAULT_CHAT_LIMIT };
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return { ok: false };
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_CHAT_LIMIT) {
    return { ok: false };
  }
  return { ok: true, value };
}

function handleError(error: unknown, res: Response): void {
  if (error instanceof MatchNotFoundError) {
    res.status(404).json({ error: error.message });
    return;
  }
  if (error instanceof ChatValidationError) {
    res.status(400).json({ error: error.message });
    return;
  }
  if (error instanceof ChatBlockedError) {
    res.status(422).json({ error: error.message });
    return;
  }
  if (error instanceof ChatRateLimitError) {
    res.status(429).json({ error: error.message });
    return;
  }
  if (error instanceof ModerationUnavailableError) {
    res.status(503).json({ error: error.message });
    return;
  }
  console.error('Chat request failed:', error instanceof Error ? error.message : error);
  res.status(500).json({ error: 'Unable to complete chat request' });
}

export function createChatRouter(jwtSecret: string): Router {
  const router = Router();

  router.get('/:id/chat', requireAuth(jwtSecret), async (req: AuthenticatedRequest, res: Response) => {
    const parsedLimit = parseLimit(req.query.limit);
    if (!parsedLimit.ok) {
      res.status(400).json({ error: `limit must be an integer between 1 and ${MAX_CHAT_LIMIT}` });
      return;
    }

    const beforeCreatedAt =
      typeof req.query.beforeCreatedAt === 'string' && req.query.beforeCreatedAt.length > 0
        ? req.query.beforeCreatedAt
        : undefined;
    const beforeId =
      typeof req.query.beforeId === 'string' && req.query.beforeId.length > 0
        ? req.query.beforeId
        : undefined;

    try {
      const messages = await listChatMessages(req.params.id, {
        beforeCreatedAt,
        beforeId,
        limit: parsedLimit.value,
      });
      res.status(200).json({ messages });
    } catch (error) {
      handleError(error, res);
    }
  });

  router.post('/:id/chat', requireAuth(jwtSecret), async (req: AuthenticatedRequest, res: Response) => {
    const parsed = chatBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid chat message' });
      return;
    }

    try {
      const message = await postChatMessage(req.params.id, req.auth!.userId, parsed.data.text);
      broadcastMatchEvent(req.params.id, {
        type: 'chat',
        message: {
          id: message.id,
          userId: message.userId,
          userName: message.userName,
          text: message.text,
          createdAt: message.createdAt,
        },
      });
      res.status(201).json({ message });
    } catch (error) {
      handleError(error, res);
    }
  });

  return router;
}
