import { Router, type Request, type Response } from 'express';
import { AuthError, login, signup } from './auth.service.js';
import { loginSchema, signupSchema } from './auth.validation.js';

export function createAuthRouter(jwtSecret: string): Router {
  const router = Router();

  router.post('/signup', async (req: Request, res: Response) => {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid signup input' });
      return;
    }

    try {
      const result = await signup(parsed.data, jwtSecret);
      res.status(201).json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      if (error instanceof Error && error.message.includes('E11000')) {
        res.status(409).json({ error: 'Email is already registered' });
        return;
      }
      console.error('Signup failed:', error instanceof Error ? error.message : error);
      res.status(500).json({ error: 'Unable to complete signup' });
    }
  });

  router.post('/login', async (req: Request, res: Response) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid login input' });
      return;
    }

    try {
      const result = await login(parsed.data, jwtSecret);
      res.status(200).json(result);
    } catch (error) {
      if (error instanceof AuthError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      console.error('Login failed:', error instanceof Error ? error.message : error);
      res.status(500).json({ error: 'Unable to complete login' });
    }
  });

  return router;
}
