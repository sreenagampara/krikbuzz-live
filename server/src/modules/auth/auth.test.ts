import bcrypt from 'bcryptjs';
import express from 'express';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../app.js';
import { disconnectFromDatabase } from '../../config/db.js';
import { requireAdmin, requireAuth } from '../../middleware/auth.js';
import { UserModel } from '../../models/User.js';
import { signup } from './auth.service.js';

const jwtSecret = 'phase1-test-secret';

describe('authentication', () => {
  let mongoServer: MongoMemoryServer;
  const app = createApp('http://localhost:5173', jwtSecret);

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    const { connectToDatabase } = await import('../../config/db.js');
    await connectToDatabase(mongoServer.getUri());
    await UserModel.syncIndexes();
  }, 300000);

  afterEach(async () => {
    await UserModel.deleteMany({});
  });

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('signs up a fan, hashes the password and never returns the hash', async () => {
    const response = await request(app).post('/api/auth/signup').send({
      name: 'Cricket Fan',
      email: ' Fan@Example.com ',
      password: 'strong-password',
    });

    expect(response.status).toBe(201);
    expect(response.body.token).toBeTypeOf('string');
    expect(response.body.user).toEqual({
      id: expect.any(String),
      name: 'Cricket Fan',
      email: 'fan@example.com',
      role: 'fan',
    });
    expect(response.body.user.passwordHash).toBeUndefined();

    const stored = await UserModel.findOne({ email: 'fan@example.com' }).select('+passwordHash');
    expect(stored?.passwordHash).toBeTruthy();
    expect(stored?.passwordHash).not.toBe('strong-password');
  });

  it('rejects duplicate emails regardless of case', async () => {
    await signup({ name: 'First', email: 'fan@example.com', password: 'strong-password' }, jwtSecret);
    const response = await request(app).post('/api/auth/signup').send({
      name: 'Second',
      email: 'FAN@EXAMPLE.COM',
      password: 'another-password',
    });

    expect(response.status).toBe(409);
  });

  it('rejects client-supplied role and invalid input', async () => {
    const withRole = await request(app).post('/api/auth/signup').send({
      name: 'Sneaky',
      email: 'sneaky@example.com',
      password: 'strong-password',
      role: 'admin',
    });
    expect(withRole.status).toBe(400);

    const shortPassword = await request(app).post('/api/auth/signup').send({
      name: 'Short',
      email: 'short@example.com',
      password: 'short',
    });
    expect(shortPassword.status).toBe(400);
  });

  it('logs in with valid credentials and rejects wrong password or unknown email', async () => {
    await signup({ name: 'Cricket Fan', email: 'fan@example.com', password: 'strong-password' }, jwtSecret);

    const ok = await request(app).post('/api/auth/login').send({
      email: 'FAN@example.com',
      password: 'strong-password',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.token).toBeTypeOf('string');
    expect(ok.body.user.role).toBe('fan');
    expect(ok.body.user.passwordHash).toBeUndefined();

    const wrongPassword = await request(app).post('/api/auth/login').send({
      email: 'fan@example.com',
      password: 'wrong-password',
    });
    expect(wrongPassword.status).toBe(401);

    const unknownEmail = await request(app).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'strong-password',
    });
    expect(unknownEmail.status).toBe(401);
  });

  it('enforces authentication and admin role on the server', async () => {
    const fan = await signup({ name: 'Fan', email: 'fan@example.com', password: 'strong-password' }, jwtSecret);
    await UserModel.create({
      name: 'Admin',
      email: 'admin@example.com',
      passwordHash: await bcrypt.hash('admin-password', 10),
      role: 'admin',
    });
    const adminLogin = await request(app).post('/api/auth/login').send({
      email: 'admin@example.com',
      password: 'admin-password',
    });
    expect(adminLogin.status).toBe(200);

    const guarded = express();
    guarded.get('/protected', requireAuth(jwtSecret), requireAdmin, (_req, res) => {
      res.status(200).json({ status: 'ok' });
    });

    const noToken = await request(guarded).get('/protected');
    expect(noToken.status).toBe(401);

    const badToken = await request(guarded).get('/protected').set('Authorization', 'Bearer invalid');
    expect(badToken.status).toBe(401);

    const fanToken = await request(guarded)
      .get('/protected')
      .set('Authorization', `Bearer ${fan.token}`);
    expect(fanToken.status).toBe(403);

    const adminToken = await request(guarded)
      .get('/protected')
      .set('Authorization', `Bearer ${adminLogin.body.token}`);
    expect(adminToken.status).toBe(200);
  });
});
