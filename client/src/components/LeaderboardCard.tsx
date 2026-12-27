import type { LeaderboardEntry } from '../services/api.js';

type LeaderboardCardProps = {
  entries: LeaderboardEntry[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
};

export function LeaderboardCard({ entries, loading, error, onRetry }: LeaderboardCardProps) {
  return (
    <section id="leaderboard" className="card" aria-label="Prediction leaderboard">
      <h2>Leaderboard</h2>
      {loading ? (
        <p className="muted empty-state">Loading leaderboard…</p>
      ) : error ? (
        <div className="error-box" role="alert">
          <p className="error">{error}</p>
          <button type="button" className="secondary" onClick={onRetry}>
            Retry
          </button>
        </div>
      ) : entries.length === 0 ? (
        <p className="muted empty-state">No scored predictions yet.</p>
      ) : (
        <ol className="leaderboard">
          {entries.map((entry, index) => (
            <li key={entry.userId}>
              <span className="leader-name">
                <span className="leader-rank">{index + 1}</span>
                <span>{entry.name}</span>
              </span>
              <strong className="leader-pts">{entry.points} pts</strong>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
