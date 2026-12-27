import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectToDatabase, disconnectFromDatabase } from './db.js';

describe('MongoDB connection', () => {
  let mongoServer: MongoMemoryServer;

  beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
  }, 300000);

  afterAll(async () => {
    await disconnectFromDatabase();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  it('connects to MongoDB with Mongoose', async () => {
    await connectToDatabase(mongoServer.getUri());
    expect(mongoose.connection.readyState).toBe(1);
  });
});
