import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

export function loadServerEnv(): void {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const serverEnvPath = path.resolve(currentDir, '../../.env');
  dotenv.config({ path: serverEnvPath });
}

loadServerEnv();

export function getEnv() {
  const port = Number(process.env.PORT ?? '4000');
  const mongoUri = process.env.MONGODB_URI;
  const clientOrigin = process.env.CLIENT_ORIGIN ?? 'http://localhost:5173';
  const jwtSecret = process.env.JWT_SECRET;

  if (!Number.isInteger(port) || port <= 0) {
    throw new Error('PORT must be a positive integer');
  }
  if (!mongoUri) {
    throw new Error('MONGODB_URI is required');
  }
  if (!jwtSecret) {
    throw new Error('JWT_SECRET is required');
  }

  return { port, mongoUri, clientOrigin, jwtSecret };
}
