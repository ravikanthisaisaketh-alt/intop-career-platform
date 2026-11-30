'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createSseParser } from '@/lib/sse';

// The chat brain, shared by the floating widget and the full-page assistant (one conversation, one source of truth).
// It talks to /api/platform?resource=assistant. Answers STREAM in: each piece is appended as the model writes it.

export type ChatMsg = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  ops?: number[]; // listings the answer mentions (shown as clickable cards)
  streaming?: boolean; // the answer is still being written
  stopped?: boolean; // the user pressed Stop
  error?: string; // why this answer failed (safe text from the server)
  retryText?: string; // the question to resend on "Try again"
};
export const MAX_MESSAGE_CHARS = 1000;

export type ChatApi = {
  signedIn: boolean;
  messages: ChatMsg[];
  input: string;
  setInput: (value: string) => void;
  busy: boolean;
  historyLoaded: boolean;
  send: (text?: string) => Promise<void>;
  stop: () => void;
  retry: (id: number) => void;
  reset: () => Promise<void>;
};

export function useChat({ signedIn, onNeedAuth }: { signedIn: boolean; onNeedAuth: () => void }): ChatApi {
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const busyRef = useRef(false); // true immediately, so a double click cannot start two answers
  const nextId = useRef(1);
  const messagesRef = useRef<ChatMsg[]>([]);
  messagesRef.current = messages; // always the latest list, readable from event handlers

  // Signing out or in remounts the provider (see ChatProvider), so a fresh instance always starts empty. Stop any running answer on unmount.
  useEffect(() => () => abort.current?.abort(), []);

  // Load the saved conversation once, when signed in.
  useEffect(() => {
    if (!signedIn) return;
    let live = true;
    fetch('/api/platform?resource=assistant')
      .then((r) => (r.ok ? r.json() : { messages: [] }))
      .then((d) => {
        if (!live) return;
        const past: ChatMsg[] = (d.messages ?? []).map((m: { role: 'user' | 'assistant'; text: string; opportunityIds?: number[] }) => ({ id: nextId.current++, role: m.role, text: m.text, ops: m.opportunityIds?.length ? m.opportunityIds : undefined }));
        setMessages((now) => (now.length ? now : past)); // never overwrite what was typed while loading
        setHistoryLoaded(true);
      })
      .catch(() => live && setHistoryLoaded(true));
    return () => { live = false; };
  }, [signedIn]);

  const send = useCallback(async (raw?: string) => {
    const text = (raw ?? input).trim();
    if (!text || busyRef.current) return;
    if (!signedIn) { onNeedAuth(); return; }
    if (text.length > MAX_MESSAGE_CHARS) {
      const id = nextId.current++;
      setMessages((m) => [...m, { id, role: 'assistant', text: '', error: `Please keep your message under ${MAX_MESSAGE_CHARS} characters (it is ${text.length}).` }]);
      return;
    }
    setInput('');
    busyRef.current = true;
    setBusy(true);
    const botId = nextId.current + 1;
    setMessages((m) => [...m, { id: nextId.current, role: 'user', text }, { id: botId, role: 'assistant', text: '', streaming: true }]);
    nextId.current += 2;
    const patch = (fn: (m: ChatMsg) => ChatMsg) => setMessages((all) => all.map((x) => (x.id === botId ? fn(x) : x)));
    const controller = new AbortController();
    abort.current = controller;
    try {
      const res = await fetch('/api/platform?resource=assistant&stream=1', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text }), signal: controller.signal });
      if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
        // refused before the first word (limits, bad input, provider down...): the server sends a normal JSON error
        let message = 'Something went wrong. Please try again.';
        try { const j = await res.json(); if (j?.error) message = String(j.error); } catch { /* keep the generic message */ }
        if (res.status === 401) { message = 'Your session ended. Please sign in again.'; onNeedAuth(); }
        patch((x) => ({ ...x, streaming: false, error: message, retryText: res.status === 401 || res.status === 429 || res.status === 400 || res.status === 413 ? undefined : text }));
        return;
      }
      let finished = false;
      const parser = createSseParser((event) => {
        const e = event as { type: string; text?: string; reply?: string; opportunityIds?: number[]; message?: string };
        if (e.type === 'delta') patch((x) => ({ ...x, text: x.text + (e.text ?? '') }));
        else if (e.type === 'done') { finished = true; patch((x) => ({ ...x, text: e.reply ?? x.text, ops: e.opportunityIds?.length ? e.opportunityIds : undefined, streaming: false })); }
        else if (e.type === 'error') { finished = true; patch((x) => ({ ...x, streaming: false, error: e.message ?? 'The answer was interrupted.', retryText: text })); }
      });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.feed(decoder.decode(value, { stream: true }));
      }
      if (!finished) patch((x) => ({ ...x, streaming: false, error: 'The connection was lost before the answer finished.', retryText: text }));
    } catch {
      if (controller.signal.aborted) patch((x) => ({ ...x, streaming: false, stopped: true }));
      else patch((x) => ({ ...x, streaming: false, error: 'Could not reach the server. Check your connection and try again.', retryText: text }));
    } finally {
      busyRef.current = false;
      abort.current = null;
      setBusy(false);
    }
  }, [input, signedIn, onNeedAuth]);

  const stop = useCallback(() => { abort.current?.abort(); }, []);

  // "Try again": drop the failed pair and ask the same question again.
  const retry = useCallback((id: number) => {
    const all = messagesRef.current;
    const i = all.findIndex((m) => m.id === id);
    const again = i > 0 ? all[i].retryText : undefined;
    if (!again || busyRef.current) return;
    setMessages((cur) => cur.filter((m) => m.id !== id && m.id !== all[i - 1].id)); // queued before send() adds the new pair
    void send(again);
  }, [send]);

  const reset = useCallback(async () => {
    if (busyRef.current) return;
    try {
      const res = await fetch('/api/platform?resource=assistant', { method: 'DELETE' });
      if (res.ok) setMessages([]);
    } catch { /* offline: keep the conversation on screen */ }
  }, []);

  return { signedIn, messages, input, setInput, busy, historyLoaded, send, stop, retry, reset };
}
