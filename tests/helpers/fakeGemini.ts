/* eslint-disable @typescript-eslint/no-explicit-any */
// Test-side remote control for the fault-injecting Gemini proxy (see fakeGeminiServer.ts).
const base = () => process.env.TEST_FAKE_GEMINI_URL!;

export type FakeAction = Record<string, unknown> & { type: string };

export const fakeGemini = {
  /** Back to "forward to the real Gemini" and forget recorded requests. Call in beforeEach. */
  reset: async () => { await fetch(`${base()}/__reset`, { method: "POST" }); },
  /** Script the next answers. `times` limits how many requests the rule applies to; `model` restricts it to one model. */
  rule: async (action: FakeAction, opts: { model?: string; times?: number } = {}) => {
    await fetch(`${base()}/__rules`, { method: "POST", body: JSON.stringify([{ action, ...opts }]) });
  },
  /** Everything the app sent to "Gemini" since the last reset. */
  log: async (): Promise<{ model: string; path: string; stream: boolean; hasKeyHeader: boolean; body: any }[]> => (await fetch(`${base()}/__log`)).json(),
  /** Shorthand: every call succeeds instantly with this text (no real API call, no cost). */
  alwaysAnswer: async (text = "Sure, here is some help.") => { await fakeGemini.rule({ type: "ok", text }); },
};
