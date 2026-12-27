import cors from 'cors';
import express, { type Express } from 'express';
import { createAskRouter } from './modules/ai/ask.routes.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createChatRouter } from './modules/chat/chat.routes.js';
import { createMatchesRouter } from './modules/matches/matches.routes.js';
import { createPredictionsRouter } from './modules/predictions/predictions.routes.js';

export function createApp(clientOrigin: string, jwtSecret: string): Express {
  const app = express();
  const allowedOrigins = clientOrigin
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.use(cors({ origin: allowedOrigins }));
  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api/auth', createAuthRouter(jwtSecret));
  app.use('/api/matches', createMatchesRouter(jwtSecret));
  app.use('/api/matches', createPredictionsRouter(jwtSecret));
  app.use('/api/matches', createChatRouter(jwtSecret));
  app.use('/api/matches', createAskRouter(jwtSecret));

  return app;
}
