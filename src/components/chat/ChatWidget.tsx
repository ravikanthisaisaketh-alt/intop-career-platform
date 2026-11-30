'use client';
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from 'react';
import Image from 'next/image';
import { X } from 'lucide-react';
import { ChatPanel } from './ChatPanel';

// The floating assistant: a small round button with the bot's picture in the corner of EVERY page.
// Click it to open the chat; Esc or the X closes it. The conversation lives in the shared useChat state, so it
// survives page changes and is the same one shown on the full-page assistant.
const OPEN_KEY = 'intop_chat_open';
const HINT_KEY = 'intop_chat_hint_seen';

// Whether the panel is open is remembered for this browser tab. useSyncExternalStore is React's tool for reading something outside
// React (here sessionStorage) safely: the server renders it closed, the browser then shows the stored value.
let memoryOpen = false; // used if the browser blocks storage
const listeners = new Set<() => void>();
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };
const readOpen = () => { try { const v = sessionStorage.getItem(OPEN_KEY); return v === null ? memoryOpen : v === '1'; } catch { return memoryOpen; } };
const writeOpen = (open: boolean) => { memoryOpen = open; try { sessionStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch { /* ignore */ } listeners.forEach((l) => l()); };
const hintSeen = () => { try { return localStorage.getItem(HINT_KEY) === '1'; } catch { return true; } };

export function ChatWidget({ listings, onOpenListing, starters, onNeedAuth }: {
  listings: { id: number; title: string; company: string }[];
  onOpenListing: (id: number) => void;
  starters: string[];
  onNeedAuth: () => void;
}) {
  const open = useSyncExternalStore(subscribe, readOpen, () => false);
  const [hint, setHint] = useState(false);
  const fab = useRef<HTMLButtonElement>(null);

  // Greet first-time visitors once, a few seconds in, with a small speech bubble.
  useEffect(() => {
    if (readOpen() || hintSeen()) return;
    const t = setTimeout(() => setHint(true), 3500);
    return () => clearTimeout(t);
  }, []);

  const dismissHint = () => { setHint(false); try { localStorage.setItem(HINT_KEY, '1'); } catch { /* ignore */ } };
  const close = () => { writeOpen(false); fab.current?.focus(); };
  const toggle = () => { dismissHint(); writeOpen(!open); };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => { if (e.key === 'Escape') { e.stopPropagation(); close(); } };

  return (
    <>
      {open && (
        <div className="chat-widget" role="dialog" aria-label="INTOP career assistant" data-testid="chat-widget" onKeyDown={onKeyDown}>
          <ChatPanel listings={listings} onOpenListing={onOpenListing} starters={starters} onNeedAuth={onNeedAuth} onClose={close} autoFocus />
        </div>
      )}
      {hint && !open && (
        <div className="chat-hint" role="status">
          <button type="button" className="chat-hint-text" onClick={toggle}>Hi! Need help finding your next opportunity?</button>
          <button type="button" className="chat-hint-x" onClick={dismissHint} aria-label="Dismiss"><X size={13} /></button>
        </div>
      )}
      <button ref={fab} type="button" className={`chat-fab${open ? ' is-open' : ''}`} onClick={toggle} data-testid="chat-fab"
        aria-label={open ? 'Close the career assistant' : 'Open the career assistant'} aria-expanded={open} aria-haspopup="dialog">
        <Image src="/bot-avatar.svg" alt="" width={60} height={60} unoptimized priority />
        <span className="chat-fab-dot" aria-hidden="true" />
      </button>
    </>
  );
}
