import type { FormEvent } from 'react';
import type { AuthUser } from '../services/api.js';
import { EXAMPLE_ASK_QUESTIONS } from '../utils/format.js';

type AskCardProps = {
  user: AuthUser | null;
  question: string;
  history: Array<{ question: string; answer: string }>;
  loading: boolean;
  error: string | null;
  onChangeQuestion: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
};

export function AskCard({
  user,
  question,
  history,
  loading,
  error,
  onChangeQuestion,
  onSubmit,
}: AskCardProps) {
  return (
    <section id="ask" className="card" aria-label="Ask the Match AI">
      <h2>Ask the Match</h2>
      {!user ? (
        <p className="muted empty-state">
          Sign up or log in to ask questions about the current match.
        </p>
      ) : (
        <>
          <div className="chip-row" aria-label="Example questions">
            {EXAMPLE_ASK_QUESTIONS.map((example) => (
              <button
                key={example}
                type="button"
                className="chip-btn"
                disabled={loading}
                onClick={() => onChangeQuestion(example)}
              >
                {example}
              </button>
            ))}
          </div>

          <form className="chat-form" onSubmit={onSubmit}>
            <input
              type="text"
              placeholder="Ask about scores, top scorers, wickets…"
              maxLength={300}
              value={question}
              onChange={(event) => onChangeQuestion(event.target.value)}
              aria-label="Ask the Match question"
              disabled={loading}
            />
            <button type="submit" className="btn-primary" disabled={loading || !question.trim()}>
              {loading ? 'Asking…' : 'Ask'}
            </button>
          </form>

          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}

          {history.length === 0 ? (
            <p className="muted ask-empty">
              Answers come strictly from stored match data and refuse unsupported questions.
            </p>
          ) : (
            <ul className="ask-list" aria-live="polite">
              {history.map((item, idx) => (
                <li key={`${idx}-${item.question}`}>
                  <strong className="ask-q">Q: {item.question}</strong>
                  <p className="ask-a">{item.answer}</p>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
