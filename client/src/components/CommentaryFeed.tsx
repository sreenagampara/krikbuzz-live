import type { BallItem } from '../services/api.js';
import { getBallChipLabel, getBallKind } from '../utils/format.js';

type CommentaryFeedProps = {
  balls: BallItem[];
};

export function CommentaryFeed({ balls }: CommentaryFeedProps) {
  return (
    <section id="commentary" className="card" aria-label="Ball-by-ball commentary">
      <div className="section-head">
        <h2>Ball-by-ball commentary</h2>
        <span className="muted">{balls.length} recent</span>
      </div>

      {balls.length === 0 ? (
        <p className="muted empty-state">Waiting for the next delivery…</p>
      ) : (
        <ul className="ball-list" aria-live="polite">
          {balls.map((ball) => {
            const kind = getBallKind(ball);
            return (
              <li key={ball.seq} className={`ball-item ball-item-${kind}`}>
                <div className="ball-header">
                  <span className={`ball-chip ball-chip-${kind}`}>{getBallChipLabel(ball)}</span>
                  <strong className="ball-over">
                    {ball.over}.{ball.deliveryInOver}
                  </strong>
                  <span className="ball-fact">
                    {ball.batter} vs {ball.bowler}
                    {ball.extraType ? ` · ${ball.extraType}` : ''}
                    {ball.isWicket && ball.wicketType ? ` · ${ball.wicketType.replace('_', ' ')}` : ''}
                  </span>
                </div>
                <p
                  className={
                    ball.commentaryStatus === 'ready'
                      ? 'commentary-text'
                      : 'muted commentary-text'
                  }
                >
                  {ball.commentaryStatus === 'ready' && ball.commentary ? (
                    <>
                      <span className="ai-tag">AI</span> {ball.commentary}
                    </>
                  ) : ball.commentaryStatus === 'failed' ? (
                    'Commentary unavailable for this ball.'
                  ) : (
                    'Generating AI commentary…'
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
