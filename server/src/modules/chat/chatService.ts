import mongoose from 'mongoose';
import { ChatModel, type ChatDocument } from '../../models/Chat.js';
import { MatchModel } from '../../models/Match.js';
import { UserModel } from '../../models/User.js';
import { MatchNotFoundError } from '../matches/matchService.js';
import { moderateChatMessage } from './moderation.js';
import { checkAndConsumeChatRateLimit } from './rateLimit.js';

export const DEFAULT_CHAT_LIMIT = 50;
export const MAX_CHAT_LIMIT = 100;

export class ChatRateLimitError extends Error {
  status = 429;

  constructor(message = 'Rate limit exceeded. Maximum 5 messages per 10 seconds.') {
    super(message);
  }
}

export class ChatBlockedError extends Error {
  status = 422;

  constructor(message = 'Message blocked by moderation') {
    super(message);
  }
}

export class ChatValidationError extends Error {
  status = 400;

  constructor(message: string) {
    super(message);
  }
}

export type ChatMessageResponse = {
  id: string;
  matchId: string;
  userId: string;
  userName: string;
  text: string;
  createdAt: string;
};

export function toChatMessageResponse(doc: ChatDocument): ChatMessageResponse {
  return {
    id: String(doc._id),
    matchId: doc.matchId,
    userId: String(doc.userId),
    userName: doc.userName,
    text: doc.text,
    createdAt: doc.createdAt.toISOString(),
  };
}

export async function listChatMessages(
  matchId: string,
  options: { beforeCreatedAt?: string; beforeId?: string; limit?: number },
): Promise<ChatMessageResponse[]> {
  const exists = await MatchModel.exists({ matchId });
  if (!exists) {
    throw new MatchNotFoundError();
  }

  const hasCreatedAt = options.beforeCreatedAt !== undefined;
  const hasId = options.beforeId !== undefined;
  if (hasCreatedAt !== hasId) {
    throw new ChatValidationError('Both beforeCreatedAt and beforeId are required for pagination');
  }

  const limit = options.limit ?? DEFAULT_CHAT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHAT_LIMIT) {
    throw new ChatValidationError(`limit must be an integer between 1 and ${MAX_CHAT_LIMIT}`);
  }

  const filter: Record<string, unknown> = { matchId };
  if (hasCreatedAt && hasId) {
    const cursorDate = new Date(options.beforeCreatedAt!);
    if (Number.isNaN(cursorDate.getTime())) {
      throw new ChatValidationError('Invalid beforeCreatedAt timestamp');
    }
    if (!mongoose.Types.ObjectId.isValid(options.beforeId!)) {
      throw new ChatValidationError('Invalid beforeId parameter');
    }
    const cursorId = new mongoose.Types.ObjectId(options.beforeId!);
    filter.$or = [
      { createdAt: { $lt: cursorDate } },
      { createdAt: cursorDate, _id: { $lt: cursorId } },
    ];
  }

  const docs = await ChatModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit);

  return docs.reverse().map(toChatMessageResponse);
}

export async function postChatMessage(
  matchId: string,
  userId: string,
  text: string,
): Promise<ChatMessageResponse> {
  const exists = await MatchModel.exists({ matchId });
  if (!exists) {
    throw new MatchNotFoundError();
  }

  if (!checkAndConsumeChatRateLimit(userId)) {
    throw new ChatRateLimitError();
  }

  const moderation = await moderateChatMessage(text);
  if (!moderation.allowed) {
    throw new ChatBlockedError();
  }

  const user = await UserModel.findById(userId).select('name').lean();
  const userName = user?.name ?? 'Fan';

  const saved = await ChatModel.create({
    matchId,
    userId,
    userName,
    text,
  });

  return toChatMessageResponse(saved);
}
