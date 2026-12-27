import type { FormEvent } from 'react';
import type { AuthUser, ChatMessage } from '../services/api.js';
import { formatChatTime } from '../utils/format.js';

type ChatCardProps = {
  user: AuthUser | null;
  messages: ChatMessage[];
  text: string;
  loading: boolean;
  sending: boolean;
  error: string | null;
  hasOlder: boolean;
  onChangeText: (value: string) => void;
  onLoadOlder: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
};

export function ChatCard({
  user,
  messages,
  text,
  loading,
  sending,
  error,
  hasOlder,
  onChangeText,
  onLoadOlder,
  onSubmit,
}: ChatCardProps) {
  return (
    <section id="chat" className="card" aria-label="Live fan chat">
      <div className="section-head">
        <h2>Fan chat</h2>
        <span className="muted">AI moderated</span>
      </div>

      {!user ? (
        <p className="muted empty-state">Sign up or log in to read and post in fan chat.</p>
      ) : (
        <>
          {hasOlder && (
            <button
              type="button"
              className="secondary chat-older"
              disabled={loading}
              onClick={onLoadOlder}
            >
              {loading ? 'Loading…' : 'Load older messages'}
            </button>
          )}
          {loading && messages.length === 0 ? (
            <p className="muted empty-state">Loading chat…</p>
          ) : messages.length === 0 ? (
            <p className="muted empty-state">No messages yet. Say hello!</p>
          ) : (
            <ul className="chat-list" aria-live="polite">
              {messages.map((msg) => (
                <li key={msg.id}>
                  <div className="chat-meta">
                    <strong>{msg.userName}</strong>
                    <time dateTime={msg.createdAt} className="chat-time">
                      {formatChatTime(msg.createdAt)}
                    </time>
                  </div>
                  <span className="chat-body">{msg.text}</span>
                </li>
              ))}
            </ul>
          )}
          {error && (
            <p className="error" role="alert">
              {error}
            </p>
          )}
          <form className="chat-form" onSubmit={onSubmit}>
            <input
              type="text"
              placeholder="Share your thoughts on the match…"
              maxLength={500}
              value={text}
              onChange={(event) => onChangeText(event.target.value)}
              aria-label="Chat message"
              disabled={sending}
            />
            <button type="submit" className="btn-primary" disabled={sending || !text.trim()}>
              {sending ? 'Sending…' : 'Send'}
            </button>
          </form>
        </>
      )}
    </section>
  );
}
