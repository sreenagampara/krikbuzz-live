import { PREDICTION_BUCKETS } from '../services/api.js';
import type { AuthUser, PredictionBucket, SubmittedPrediction } from '../services/api.js';

type OpenTarget = { cycle: number; innings: number; over: number };
type LastOutcome = { text: string; cancelled: boolean };

type PredictionCardProps = {
  user: AuthUser | null;
  openTarget: OpenTarget | null;
  selectedBucket: PredictionBucket | null;
  submittedPrediction: SubmittedPrediction | null;
  hasSubmitted: boolean;
  submitting: boolean;
  predictionError: string | null;
  lastOutcome: LastOutcome | null;
  onSelectBucket: (bucket: PredictionBucket) => void;
  onSubmit: () => void;
};

export function PredictionCard({
  user,
  openTarget,
  selectedBucket,
  submittedPrediction,
  hasSubmitted,
  submitting,
  predictionError,
  lastOutcome,
  onSelectBucket,
  onSubmit,
}: PredictionCardProps) {
  return (
    <section id="predictions" className="card" aria-label="Over predictions">
      <div className="section-head">
        <h2>Predict the next over</h2>
        {openTarget && (
          <span className="pill-subtle">
            Over {openTarget.over}
          </span>
        )}
      </div>

      {!user ? (
        <p className="muted empty-state">Sign up or log in as a fan to submit predictions.</p>
      ) : user.role !== 'fan' ? (
        <p className="muted empty-state">Predictions are available to fan accounts only.</p>
      ) : !openTarget ? (
        <p className="muted empty-state">
          Predictions are locked right now. Wait for the next over to open.
        </p>
      ) : (
        <>
          <p className="muted">
            Cycle {openTarget.cycle} · Innings {openTarget.innings} · Over {openTarget.over}
          </p>
          <div className="buckets" role="group" aria-label="Select predicted runs for the over">
            {PREDICTION_BUCKETS.map((value) => {
              const isSelected =
                selectedBucket === value || (hasSubmitted && submittedPrediction?.bucket === value);
              return (
                <button
                  key={value}
                  type="button"
                  aria-pressed={isSelected}
                  className={isSelected ? 'bucket selected' : 'bucket'}
                  disabled={submitting || hasSubmitted}
                  onClick={() => onSelectBucket(value)}
                >
                  {value} runs
                </button>
              );
            })}
          </div>
          {hasSubmitted && submittedPrediction && (
            <p className="ok" role="status">
              Locked in: <strong>{submittedPrediction.bucket} runs</strong> for over {openTarget.over}
              {submittedPrediction.points > 0 ? ` · ${submittedPrediction.points} pts earned` : ''}.
            </p>
          )}
          {predictionError && (
            <p className="error" role="alert">
              {predictionError}
            </p>
          )}
          <button
            type="button"
            className="submit"
            disabled={submitting || hasSubmitted || !selectedBucket}
            onClick={onSubmit}
          >
            {submitting
              ? 'Submitting…'
              : hasSubmitted
                ? 'Prediction submitted'
                : 'Submit prediction'}
          </button>
          <p className="hint">Exact 10 pts · Adjacent 3 pts · Other 0 pts</p>
        </>
      )}

      {lastOutcome && (
        <p className={lastOutcome.cancelled ? 'muted result' : 'result'} role="status">
          Last over: {lastOutcome.text}
        </p>
      )}
    </section>
  );
}
