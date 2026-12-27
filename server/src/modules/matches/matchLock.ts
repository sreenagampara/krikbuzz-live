const locks = new Map<string, Promise<void>>();

/**
 * Serializes async operations for a single match within this Node.js process.
 * Prevents TOCTOU races between prediction submission, delivery commit, and recovery.
 */
export async function withMatchLock<T>(matchId: string, operation: () => Promise<T>): Promise<T> {
  const previous = locks.get(matchId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  locks.set(matchId, chained);

  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (locks.get(matchId) === chained) {
      locks.delete(matchId);
    }
  }
}
