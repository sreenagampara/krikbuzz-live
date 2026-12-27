import type { BallItem, MatchSnapshot } from '../services/api.js';
import { getBallChipLabel, getBallKind, getMatchStatusLabel } from '../utils/format.js';

type ScoreboardProps = {
  snapshot: MatchSnapshot | null;
  recentBalls: BallItem[];
  streamOpen: boolean;
};

export function Scoreboard({ snapshot, recentBalls, streamOpen }: ScoreboardProps) {
  const statusLabel = getMatchStatusLabel(snapshot);
  const stripBalls = [...recentBalls].slice(0, 6).reverse();

  return (
    <section className="card scoreboard" aria-label="Live match scoreboard">
      <div className="scoreboard-head">
        <div>
          <p className="eyebrow">
            {snapshot
              ? `Simulated demo · Cycle ${snapshot.cycle} · Innings ${snapshot.currentInnings}`
              : 'Simulated demo · Match Centre'}
          </p>
          <h2 className="match-title">
            {snapshot ? `${snapshot.teamA} vs ${snapshot.teamB}` : 'Loading match…'}
          </h2>
        </div>
        <span
          className={`status-pill status-${statusLabel.toLowerCase()}`}
          aria-label={`Match status: ${statusLabel}`}
        >
          {statusLabel === 'LIVE' && <span className="live-dot" aria-hidden="true" />}
          {statusLabel}
        </span>
      </div>

      {snapshot ? (
        <>
          <div className="score-main">
            <span className="score-value">
              {snapshot.runs}/{snapshot.wickets}
            </span>
            <span className="score-overs">{snapshot.overs} ov</span>
          </div>

          <dl className="stat-grid">
            <div>
              <dt>Run Rate</dt>
              <dd>{snapshot.runRate.toFixed(2)}</dd>
            </div>
            <div>
              <dt>Wickets</dt>
              <dd>{snapshot.wickets}/10</dd>
            </div>
            <div>
              <dt>Last Ball</dt>
              <dd>#{snapshot.lastSeq}</dd>
            </div>
            <div>
              <dt>Feed</dt>
              <dd>{streamOpen ? 'Live' : 'Syncing'}</dd>
            </div>
          </dl>

          {stripBalls.length > 0 && (
            <div className="ball-strip-wrap">
              <span className="ball-strip-label">Recent</span>
              <ol className="ball-strip" aria-label="Recent deliveries">
                {stripBalls.map((ball) => (
                  <li key={ball.seq} className={`ball-chip ball-chip-${getBallKind(ball)}`}>
                    {getBallChipLabel(ball)}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      ) : (
        <p className="muted">Fetching live match data from server…</p>
      )}
    </section>
  );
}
