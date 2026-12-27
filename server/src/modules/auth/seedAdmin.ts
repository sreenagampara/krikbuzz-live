import bcrypt from 'bcryptjs';
import { connectToDatabase, disconnectFromDatabase } from '../../config/db.js';
import { loadServerEnv } from '../../config/env.js';
import { UserModel } from '../../models/User.js';

loadServerEnv();

async function main() {
  const mongoUri = process.env.MONGODB_URI;
  const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const adminPassword = process.env.ADMIN_PASSWORD;

  if (!mongoUri || !adminEmail || !adminPassword) {
    throw new Error('MONGODB_URI, ADMIN_EMAIL and ADMIN_PASSWORD are required to seed the admin');
  }
  if (adminPassword.length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters');
  }

  await connectToDatabase(mongoUri);
  const existing = await UserModel.findOne({ email: adminEmail });
  if (existing) {
    if (existing.role === 'admin') {
      console.log('Admin account already exists');
    } else {
      existing.role = 'admin';
      await existing.save();
      console.log('Existing account promoted to admin');
    }
  } else {
    const passwordHash = await bcrypt.hash(adminPassword, 10);
    await UserModel.create({
      name: 'Admin',
      email: adminEmail,
      passwordHash,
      role: 'admin',
    });
    console.log('Admin account created');
  }
  await disconnectFromDatabase();
}

main().catch(async (error) => {
  console.error('Admin seed failed:', error instanceof Error ? error.message : error);
  try {
    await disconnectFromDatabase();
  } catch {
    process.exitCode = 1;
  }
  process.exit(1);
});
