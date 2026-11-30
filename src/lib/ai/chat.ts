import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { db } from '@/db';
import { chatMessages, users } from '@/db/schema';
import { AiError, ChatError } from './errors';
import { getProvider } from './index';
import type { ChatTurn } from './gemini';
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

export async function runChat(user: User, message: unknown) {
  if (typeof message !== 'string' || !message.trim()) throw new ChatError('Enter a message', 400);
  const text = message.normalize('NFC').trim();
  if (text.length > LIMITS.maxMessageChars) throw new ChatError(`Message is too long (max ${LIMITS.maxMessageChars} characters).`, 400);
  if (inFlight.has(user.id)) throw new ChatError('Please wait for the previous answer before sending another message.', 429, 3);

  inFlight.add(user.id);
  const started = Date.now();
  try {
    const now = Date.now();
    const mine = (since: number) => db.$count(chatMessages, and(eq(chatMessages.userId, user.id), eq(chatMessages.role, 'user'), gt(chatMessages.createdAt, new Date(since))));
    if ((await mine(now - 3_600_000)) >= LIMITS.perHour) throw new ChatError('You have reached the hourly limit for assistant questions. Please try again later.', 429, 600);
    if ((await mine(now - 86_400_000)) >= LIMITS.perDay) throw new ChatError('You have reached the daily limit for assistant questions. Please try again tomorrow.', 429, 3600);

    const history = await loadHistory(user.id);
    await ensureSeeded(); // an empty database gets the demo listings first, as the rest of the app does
    const retrieved = await findRelevantOpportunities(text, user);
    const provider = getProvider(); // throws not_configured when there is no key

    const result = await provider.generate({ system: buildSystemPrompt(user, retrieved), turns: [...history, { role: 'user', text }] });
    const reply = result.text.slice(0, LIMITS.replyChars);
    // Only listings the answer really talks about become clickable cards in the UI.
    const lower = reply.toLowerCase();
    const opportunityIds = retrieved.filter(({ op }) => lower.includes(op.title.toLowerCase())).slice(0, 3).map(({ op }) => op.id);

    // The question and its answer are stored together, or not at all (a failed answer leaves no half conversation).
    await db.transaction(async (tx) => {
      const at = new Date();
      await tx.insert(chatMessages).values([
        { userId: user.id, role: 'user', content: text, createdAt: at },
        { userId: user.id, role: 'assistant', content: reply, opportunityIds, createdAt: new Date(at.getTime() + 1) },
      ]);
      await tx.delete(chatMessages).where(and(eq(chatMessages.userId, user.id), sql`${chatMessages.id} not in (select id from chat_messages where user_id = ${user.id} order by id desc limit ${LIMITS.storedPerUser})`));
    });

    // Metrics only: never the question or the answer text.
    console.log(JSON.stringify({ level: 'info', event: 'ai_chat', userId: user.id, model: result.model, attempts: result.attempts, ms: Date.now() - started, inputTokens: result.inputTokens, outputTokens: result.outputTokens, historyMessages: history.length, listings: retrieved.length }));
    return { reply, opportunityIds, provider: `Google Gemini (${result.model})` };
  } catch (err) {
    if (err instanceof AiError) console.error(JSON.stringify({ level: 'error', event: 'ai_error', userId: user.id, kind: err.kind, detail: err.detail, ms: Date.now() - started }));
    throw err;
  } finally {
    inFlight.delete(user.id);
  }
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
