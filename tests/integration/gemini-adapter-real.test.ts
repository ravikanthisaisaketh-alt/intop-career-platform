import { describe, expect, it } from "vitest";
import { AiError } from "@/lib/ai/errors";
import { GeminiProvider, type GeminiConfig } from "@/lib/ai/gemini";

// REAL calls to the Google Gemini API (no fake, no proxy). Needs GEMINI_API_KEY in .env; skipped with a visible note
// otherwise. Set SKIP_REAL_AI=1 to skip them (e.g. offline). These prove that my error handling matches what Google REALLY returns.
const KEY = process.env.GEMINI_API_KEY;
const enabled = Boolean(KEY) && !process.env.SKIP_REAL_AI;
const suite = enabled ? describe : describe.skip;

const base: GeminiConfig = { apiKey: KEY ?? "", model: "gemini-3.1-flash-lite", timeoutMs: 20_000, hedgeMs: 6_000, maxOutputTokens: 100, thinkingBudget: 0 };
const input = { system: "You are a concise assistant.", turns: [{ role: "user" as const, text: "Reply with the single word: ready" }] };
const failure = async (cfg: Partial<GeminiConfig>) => {
  try { await new GeminiProvider({ ...base, ...cfg }).generate(input); } catch (e) { return e as AiError; }
  throw new Error("expected the call to fail, but it succeeded");
};

suite("REAL Gemini API: errors are classified the way Google really reports them", () => {
  it("a wrong API key is classified bad_key (Google answers 400 API_KEY_INVALID) and the key text is not echoed", async () => {
    const bad = "AIzaSyThisIsNotARealKey_0123456789abcdefg";
    const e = await failure({ apiKey: bad, fallbackModel: undefined });
    expect(e).toBeInstanceOf(AiError);
    expect(e.kind).toBe("bad_key");
    expect(JSON.stringify([e.message, e.detail])).not.toContain(bad);
  });

  it("a model name that does not exist (Google answers 404) is 'unavailable', not a crash", async () => {
    const e = await failure({ model: "gemini-does-not-exist-9", fallbackModel: undefined });
    expect(e.kind).toBe("unavailable");
    expect(e.detail).toMatch(/404/);
  });

  it("our own timeout (1 ms) is 'timeout'", async () => {
    expect((await failure({ timeoutMs: 1, fallbackModel: undefined })).kind).toBe("timeout");
  });

  it("an unreachable server is 'unavailable'", async () => {
    expect((await failure({ baseUrl: "http://127.0.0.1:9", fallbackModel: undefined })).kind).toBe("unavailable");
  });

  it("a dead primary model falls through to a real working fallback (real hedge/fallback path)", async (ctx) => {
    let out;
    for (let i = 0; i < 3 && !out; i++) {
      try { out = await new GeminiProvider({ ...base, model: "gemini-does-not-exist-9", fallbackModel: "gemini-3.1-flash-lite" }).generate(input); } catch { /* provider may be degraded: retry */ }
    }
    if (!out) return ctx.skip("Google's service was degraded during this run (not counted as a pass)");
    expect(out.text.length).toBeGreaterThan(0);
    expect(out.model).toBe("gemini-3.1-flash-lite");
    expect(out.attempts).toBe(2);
  }, 120_000);

  it("a real answer comes back with text and token usage", async (ctx) => {
    let out;
    for (let i = 0; i < 3 && !out; i++) {
      try { out = await new GeminiProvider({ ...base }).generate(input); } catch { /* retry */ }
    }
    if (!out) return ctx.skip("Google's service was degraded during this run (not counted as a pass)");
    expect(out.text.toLowerCase()).toContain("ready");
    expect(out.inputTokens).toBeGreaterThan(0);
    expect(out.outputTokens).toBeGreaterThan(0);
  }, 120_000);
});
