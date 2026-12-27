import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { UserModel } from '../../models/User.js';
import type { AuthResponse, AuthUser } from './auth.types.js';
import type { LoginInput, SignupInput } from './auth.validation.js';

const PASSWORD_SALT_ROUNDS = 10;

export class AuthError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function toAuthUser(user: { _id: unknown; name: string; email: string; role: 'fan' | 'admin' }): AuthUser {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
  };
}

function createToken(user: AuthUser, jwtSecret: string): string {
  return jwt.sign({ role: user.role }, jwtSecret, {
    subject: user.id,
    expiresIn: '7d',
  });
}

export async function signup(input: SignupInput, jwtSecret: string): Promise<AuthResponse> {
  const existing = await UserModel.findOne({ email: input.email });
  if (existing) {
    throw new AuthError(409, 'Email is already registered');
  }

  const passwordHash = await bcrypt.hash(input.password, PASSWORD_SALT_ROUNDS);
  const created = await UserModel.create({
    name: input.name,
    email: input.email,
    passwordHash,
    role: 'fan',
  });

  const user = toAuthUser(created);
  return { token: createToken(user, jwtSecret), user };
}

export async function login(input: LoginInput, jwtSecret: string): Promise<AuthResponse> {
  const found = await UserModel.findOne({ email: input.email }).select('+passwordHash');
  if (!found) {
    throw new AuthError(401, 'Invalid email or password');
  }

  const passwordMatches = await bcrypt.compare(input.password, found.passwordHash);
  if (!passwordMatches) {
    throw new AuthError(401, 'Invalid email or password');
  }

  const user = toAuthUser(found);
  return { token: createToken(user, jwtSecret), user };
}
