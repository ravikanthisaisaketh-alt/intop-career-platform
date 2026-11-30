'use client';
import { useEffect, useRef, type KeyboardEvent } from 'react';
import Image from 'next/image';
import { ArrowUp, ArrowUpRight, Sparkles, Square, X } from 'lucide-react';
import { useChatContext } from './ChatProvider';
import { MAX_MESSAGE_CHARS } from './useChat';

// The chat window: used inside the floating widget AND on the full-page assistant (same conversation, same look).
type ListingLink = { id: number; title: string; company: string };

export function ChatPanel({ listings, onOpenListing, starters, onNeedAuth, onClose, autoFocus = false }: {
  listings: ListingLink[];
  onOpenListing: (id: number) => void;
  starters: string[];
  onNeedAuth: () => void;
  onClose?: () => void;
  autoFocus?: boolean;
}) {
  const chat = useChatContext();
  const { messages, busy, input, setInput, signedIn } = chat;
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stickToBottom = useRef(true);

  // Keep the newest words in view, unless the reader scrolled up to re-read something.
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages]);
  useEffect(() => {
    if (messages[messages.length - 1]?.role === 'user') stickToBottom.current = true; // they just sent something: follow the answer
  }, [messages]);
  useEffect(() => { if (autoFocus && signedIn) inputRef.current?.focus(); }, [autoFocus, signedIn]);
  useEffect(() => { // grow the box with the text (up to 5 lines)
    const el = inputRef.current;
    if (el) { el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, 120)}px`; }
  }, [input]);

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { // Enter sends, Shift+Enter makes a new line
      e.preventDefault();
      void chat.send();
    }
  };
  const lastBotId = [...messages].reverse().find((m) => m.role === 'assistant')?.id;
  const length = input.length;

  return (
    <div className="chat-panel" data-testid="chat-panel">
      <div className="chat-head">
        <span className="ai-avatar ai-photo"><Image src="/bot-avatar.svg" alt="" width={36} height={36} unoptimized /></span>
        <div>
          <strong>INTOP Assistant</strong>
          <small><span className="live-dot" /> Powered by Gemini · online</small>
        </div>
        <button type="button" className="chat-reset" onClick={() => void chat.reset()} disabled={busy || messages.length === 0} aria-label="Start a new conversation">New chat</button>
        {onClose && <button type="button" className="chat-close" onClick={onClose} aria-label="Close chat"><X size={17} /></button>}
      </div>

      <div className="chat-messages" role="log" aria-live="polite" aria-label="Conversation" ref={listRef}
        onScroll={(e) => { const el = e.currentTarget; stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90; }}>
        {messages.length === 0 && (
          <>
            <div className="chat-message assistant">
              <span className="ai-avatar small ai-photo"><Image src="/bot-avatar.svg" alt="" width={25} height={25} unoptimized /></span>
              <div>{signedIn ? 'Hi! I’m your career co-pilot. Tell me what you’re working toward, and we’ll find your next move together.' : 'Hi! I’m your career co-pilot. Sign in and I can match you with internships and jobs, review your resume and prepare you for interviews.'}</div>
            </div>
            {signedIn && chat.historyLoaded && starters.length > 0 && (
              <div className="chat-starters" aria-label="Suggested questions">
                {starters.map((q) => <button type="button" key={q} onClick={() => void chat.send(q)} disabled={busy}>{q}</button>)}
              </div>
            )}
          </>
        )}
        {messages.map((m) => (
          <div className={`chat-message ${m.role}`} key={m.id} data-testid={`chat-${m.role}`}>
            {m.role === 'assistant' && <span className="ai-avatar small ai-photo"><Image src="/bot-avatar.svg" alt="" width={25} height={25} unoptimized /></span>}
            <div>
              {m.text ? <span className="chat-text">{m.text}</span> : m.streaming ? <span className="typing" aria-label="The assistant is typing"><i /><i /><i /></span> : null}
              {m.streaming && m.text && <span className="chat-caret" aria-hidden="true" />}
              {m.stopped && <em className="chat-note">{m.text ? ' (stopped)' : 'Stopped'}</em>}
              {m.error && (
                <div className="chat-error" role="alert" data-testid="chat-error">
                  {m.error}
                  {m.retryText && m.id === lastBotId && <button type="button" onClick={() => chat.retry(m.id)}>Try again</button>}
                </div>
              )}
              {m.ops && m.ops.length > 0 && (
                <div className="chat-cards">
                  {m.ops.map((id) => { const o = listings.find((x) => x.id === id); return o ? <button type="button" key={id} className="chat-card" onClick={() => onOpenListing(id)}>{o.title} · {o.company}</button> : null; })}
                </div>
              )}
            </div>
          </div>
        ))}
      </div>

      {signedIn ? (
        <form className="chat-input" onSubmit={(e) => { e.preventDefault(); void chat.send(); }}>
          <textarea ref={inputRef} rows={1} value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={onKeyDown}
            placeholder="Ask about opportunities, skills, interviews..." aria-label="Message the assistant" maxLength={MAX_MESSAGE_CHARS + 200} />
          {length > MAX_MESSAGE_CHARS * 0.8 && <span className={`chat-count${length > MAX_MESSAGE_CHARS ? ' over' : ''}`} aria-live="polite">{length}/{MAX_MESSAGE_CHARS}</span>}
          {busy
            ? <button type="button" className="chat-stop" onClick={chat.stop} aria-label="Stop the answer"><Square size={14} fill="currentColor" /></button>
            : <button type="submit" disabled={!input.trim()} aria-label="Send message"><ArrowUp size={18} /></button>}
        </form>
      ) : (
        <div className="chat-guest">
          <button type="button" className="btn btn-primary" onClick={onNeedAuth}>Sign in to chat</button>
        </div>
      )}
    </div>
  );
}

// The "Try asking..." buttons on the full-page assistant.
export function SuggestionButtons({ questions }: { questions: string[] }) {
  const chat = useChatContext();
  return <>{questions.map((q) => <button key={q} onClick={() => void chat.send(q)}><Sparkles size={16} />{q}<ArrowUpRight size={16} /></button>)}</>;
}
