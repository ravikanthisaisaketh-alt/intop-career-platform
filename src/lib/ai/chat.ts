import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/db';
import { chatMessages, users } from '@/db/schema';
import { AI_HTTP, AiError, ChatError } from './errors';
import { getProvider } from './index';
import { classifyError, type ChatTurn } from './gemini';
import { ensureSeeded } from '@/lib/opportunities';
import { buildSystemPrompt } from './prompt';
import { findRelevantOpportunities } from './retrieval';

type User = typeof users.$inferSelect;

export const LIMITS = {
  maxMessageChars: 1_000, // longest question we accept
  perHour: 20, // questions per user per hour   (cost control)
  perDay: 100, // questions per user per 24 hours
  historyMessages: 12, // how many earlier messages are sent to the model
  historyChars: 6_000, // ...and at most this many characters of them
  storedPerUser: 200, // older messages are deleted
  replyChars: 4_000,
} as const;

// One question at a time per user (in this server process): stops someone from firing 50 parallel calls to burn quota.
const inFlight = new Set<number>();

// Everything both the normal and the streaming flow need before talking to the model: validation, usage limits,
// the recent conversation, the listings worth mentioning and the system prompt.
async function prepareChat(user: User, message: unknown) {
  if (typeof message !== 'string' || !message.trim()) throw new ChatError('Enter a message', 400);
  const text = message.normalize('NFC').trim();
  if (text.length > LIMITS.maxMessageChars) throw new ChatError(`Message is too long (max ${LIMITS.maxMessageChars} characters).`, 400);
  if (inFlight.has(user.id)) throw new ChatError('Please wait for the previous answer before sending another message.', 429, 3);
  inFlight.add(user.id); // released by the caller (always, in a finally / close())
  const release = () => { inFlight.delete(user.id); };
  try {
    const now = Date.now();
    const mine = (since: number) => db.$count(chatMessages, and(eq(chatMessages.userId, user.id), eq(chatMessages.role, 'user'), gt(chatMessages.createdAt, new Date(since))));
    if ((await mine(now - 3_600_000)) >= LIMITS.perHour) throw new ChatError('You have reached the hourly limit for assistant questions. Please try again later.', 429, 600);
    if ((await mine(now - 86_400_000)) >= LIMITS.perDay) throw new ChatError('You have reached the daily limit for assistant questions. Please try again tomorrow.', 429, 3600);
    const history = await loadHistory(user.id);
    await ensureSeeded(); // an empty database gets the demo listings first, as the rest of the app does
    const retrieved = await findRelevantOpportunities(text, user);
    return { text, history, retrieved, system: buildSystemPrompt(user, retrieved), release };
  } catch (err) {
    release();
    throw err;
  }
}

// Only listings the answer really talks about become clickable cards in the UI.
const cardsFor = (reply: string, retrieved: { op: { id: number; title: string } }[]) => {
  const lower = reply.toLowerCase();
  return retrieved.filter(({ op }) => lower.includes(op.title.toLowerCase())).slice(0, 3).map(({ op }) => op.id);
};

// The question and its answer are stored together, or not at all (a failed answer leaves no half conversation).
async function saveExchange(userId: number, question: string, reply: string, opportunityIds: number[]) {
  await db.transaction(async (tx) => {
    const at = new Date();
    await tx.insert(chatMessages).values([
      { userId, role: 'user', content: question, createdAt: at },
      { userId, role: 'assistant', content: reply, opportunityIds, createdAt: new Date(at.getTime() + 1) },
    ]);
    await tx.delete(chatMessages).where(and(eq(chatMessages.userId, userId), sql`${chatMessages.id} not in (select id from chat_messages where user_id = ${userId} order by id desc limit ${LIMITS.storedPerUser})`));
  });
}

export async function runChat(user: User, message: unknown) {
  const started = Date.now();
  const prep = await prepareChat(user, message);
  try {
    const result = await getProvider().generate({ system: prep.system, turns: [...prep.history, { role: 'user', text: prep.text }] }); // throws not_configured without a key
    const reply = result.text.slice(0, LIMITS.replyChars);
    const opportunityIds = cardsFor(reply, prep.retrieved);
    await saveExchange(user.id, prep.text, reply, opportunityIds);
    // Metrics only: never the question or the answer text.
    console.log(JSON.stringify({ level: 'info', event: 'ai_chat', userId: user.id, model: result.model, attempts: result.attempts, ms: Date.now() - started, inputTokens: result.inputTokens, outputTokens: result.outputTokens, historyMessages: prep.history.length, listings: prep.retrieved.length }));
    return { reply, opportunityIds, provider: `Google Gemini (${result.model})` };
  } catch (err) {
    if (err instanceof AiError) console.error(JSON.stringify({ level: 'error', event: 'ai_error', userId: user.id, kind: err.kind, detail: err.detail, ms: Date.now() - started }));
    throw err;
  } finally {
    prep.release();
  }
}

// ---- streaming ----
export type ChatEvent =
  | { type: 'delta'; text: string } // a piece of the answer, as the model writes it
  | { type: 'done'; reply: string; opportunityIds: number[]; provider: string } // the final, saved answer
  | { type: 'error'; message: string; status: number }; // the answer broke off; nothing was saved
export type ChatStream = { events: AsyncGenerator<ChatEvent, void, void>; close: () => void };

// Same checks and the same fallback logic as runChat. Anything wrong BEFORE the first token (bad input, limits, no key, every model
// failing) is thrown as a normal error, so the HTTP answer has the right status. After the first token, problems become an 'error' event.
export async function streamChat(user: User, message: unknown, signal?: AbortSignal): Promise<ChatStream> {
  const started = Date.now();
  const prep = await prepareChat(user, message);
  let stream: Awaited<ReturnType<ReturnType<typeof getProvider>['generateStream']>>;
  try {
    stream = await getProvider().generateStream({ system: prep.system, turns: [...prep.history, { role: 'user', text: prep.text }] }, signal);
  } catch (err) {
    prep.release();
    if (err instanceof AiError && !signal?.aborted) console.error(JSON.stringify({ level: 'error', event: 'ai_error', userId: user.id, kind: err.kind, detail: err.detail, ms: Date.now() - started, stream: true }));
    throw err;
  }
  const ttftMs = Date.now() - started;
  let closed = false;
  const close = () => { // idempotent: releases the one-at-a-time lock and stops the provider request
    if (closed) return;
    closed = true;
    stream.cancel();
    prep.release();
  };
  async function* events(): AsyncGenerator<ChatEvent, void, void> {
    let reply = '';
    try {
      for await (const piece of stream.text) {
        reply += piece;
        if (reply.length > LIMITS.replyChars) { reply = reply.slice(0, LIMITS.replyChars); break; } // stop a runaway answer
        yield { type: 'delta', text: piece };
      }
      reply = reply.trim();
      if (!reply) throw new AiError('empty', 'The provider returned no text');
      const opportunityIds = cardsFor(reply, prep.retrieved);
      await saveExchange(user.id, prep.text, reply, opportunityIds);
      const usage = stream.usage();
      console.log(JSON.stringify({ level: 'info', event: 'ai_chat', stream: true, userId: user.id, model: stream.model, attempts: stream.attempts, ttftMs, ms: Date.now() - started, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, historyMessages: prep.history.length, listings: prep.retrieved.length }));
      yield { type: 'done', reply, opportunityIds, provider: `Google Gemini (${stream.model})` };
    } catch (err) {
      if (signal?.aborted) return; // the user pressed Stop or left: nothing to report, nothing is saved
      const failure = err instanceof AiError ? err : classifyError(err);
      console.error(JSON.stringify({ level: 'error', event: 'ai_error', userId: user.id, kind: failure.kind, detail: failure.detail, ms: Date.now() - started, stream: true, midStream: true }));
      yield { type: 'error', message: AI_HTTP[failure.kind].message, status: AI_HTTP[failure.kind].status };
    } finally {
      close();
    }
  }
  return { events: events(), close };
}

// Earlier messages for the model: newest 12 within a character budget, oldest first, starting with a user message.
async function loadHistory(userId: number): Promise<ChatTurn[]> {
  const rows = await db.select({ role: chatMessages.role, content: chatMessages.content }).from(chatMessages).where(eq(chatMessages.userId, userId)).orderBy(desc(chatMessages.id)).limit(LIMITS.historyMessages);
  const kept: ChatTurn[] = [];
  let chars = 0;
  for (const r of rows) {
    chars += r.content.length;
    if (chars > LIMITS.historyChars) break;
    kept.unshift({ role: r.role === 'assistant' ? 'assistant' : 'user', text: r.content });
  }
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return kept;
}

export async function getChatHistory(userId: number) {
  const rows = await db.select().from(chatMessages).where(eq(chatMessages.userId, userId)).orderBy(desc(chatMessages.id)).limit(50);
  return rows.reverse().map((r) => ({ id: r.id, role: r.role as 'user' | 'assistant', text: r.content, opportunityIds: r.opportunityIds, createdAt: r.createdAt }));
}

export async function clearChatHistory(userId: number) {
  await db.delete(chatMessages).where(eq(chatMessages.userId, userId));
}
