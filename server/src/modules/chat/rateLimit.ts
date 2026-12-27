export const CHAT_RATE_LIMIT_MAX = 5;
export const CHAT_RATE_LIMIT_WINDOW_MS = 10_000;

const timestampsByUser = new Map<string, number[]>();

/**
 * Enforces a rolling 10-second window of at most 5 chat attempts per user.
 * Call before moderation so blocked messages still consume a rate-limit slot.
 */
export function checkAndConsumeChatRateLimit(userId: string, now = Date.now()): boolean {
  const cutoff = now - CHAT_RATE_LIMIT_WINDOW_MS;
  const recent = (timestampsByUser.get(userId) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= CHAT_RATE_LIMIT_MAX) {
    timestampsByUser.set(userId, recent);
    return false;
  }
  recent.push(now);
  timestampsByUser.set(userId, recent);
  return true;
}

export function resetChatRateLimits(): void {
  timestampsByUser.clear();
}
