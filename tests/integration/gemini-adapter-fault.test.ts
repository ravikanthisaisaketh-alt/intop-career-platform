import { afterAll, describe, expect, it } from "vitest";
import { AiError } from "@/lib/ai/errors";
import { GeminiProvider, type GeminiConfig } from "@/lib/ai/gemini";
import { fakeGemini } from "../helpers/fakeGemini";

// The adapter itself (no web server, no database) against the FAULT-INJECTING proxy, so every attempt is scripted and exact.
// The proxy is a labelled fake used only to force failures; real-API behaviour is covered in gemini-adapter-real.test.ts.
const cfg = (over: Partial<GeminiConfig> = {}): GeminiConfig => ({ apiKey: "test-key-not-real", model: "primary-model", fallbackModel: "fallback-model", baseUrl: process.env.TEST_FAKE_GEMINI_URL, timeoutMs: 5000, hedgeMs: 400, maxOutputTokens: 50, thinkingBudget: 0, ...over });
const input = { system: "s", turns: [{ role: "user" as const, text: "hi" }] };
const E = (status: number, st: string) => ({ type: "error", status, body: { error: { code: status, message: "scripted", status: st } } });
afterAll(() => fakeGemini.reset());

describe("adapter attempts are counted by REQUESTS SENT, not plan positions", () => {
  it("success on the first request -> attempts 1", async () => {
    await fakeGemini.reset(); await fakeGemini.rule({ type: "ok", text: "fine" });
    const r = await new GeminiProvider(cfg()).generate(input);
    expect([r.model, r.attempts]).toEqual(["primary-model", 1]);
    expect(await fakeGemini.log()).toHaveLength(1);
  });
  it("retired primary (404) then a working fallback -> attempts 2, and NO third request is sent", async () => {
    await fakeGemini.reset(); await fakeGemini.rule(E(404, "NOT_FOUND"), { model: "primary-model" }); await fakeGemini.rule({ type: "ok", text: "fine" });
    const r = await new GeminiProvider(cfg()).generate(input);
    expect([r.model, r.attempts]).toEqual(["fallback-model", 2]); // used to say 3
    expect((await fakeGemini.log()).map((c) => c.model)).toEqual(["primary-model", "fallback-model"]);
  });
  it("brief outage on the primary, fallback quota spent, primary recovers -> attempts 3 (primary, fallback, primary)", async () => {
    await fakeGemini.reset();
    await fakeGemini.rule(E(503, "UNAVAILABLE"), { model: "primary-model", times: 1 });
    await fakeGemini.rule(E(429, "RESOURCE_EXHAUSTED"), { model: "fallback-model" });
    await fakeGemini.rule({ type: "ok", text: "recovered" }, { model: "primary-model" });
    const r = await new GeminiProvider(cfg()).generate(input);
    expect([r.model, r.attempts]).toEqual(["primary-model", 3]);
  });
  it("everything fails with outages -> a single typed error after exactly 3 requests", async () => {
    await fakeGemini.reset(); await fakeGemini.rule(E(503, "UNAVAILABLE"), { times: 20 });
    const e = await new GeminiProvider(cfg()).generate(input).catch((x) => x as AiError);
    expect(e).toBeInstanceOf(AiError);
    expect((e as AiError).kind).toBe("unavailable");
    expect(await fakeGemini.log()).toHaveLength(3);
  });
  it("with no fallback configured: one try, plus one retry of the same model for a brief outage", async () => {
    await fakeGemini.reset(); await fakeGemini.rule(E(503, "UNAVAILABLE"), { times: 1 }); await fakeGemini.rule({ type: "ok", text: "second time lucky" });
    const r = await new GeminiProvider(cfg({ fallbackModel: undefined })).generate(input);
    expect([r.model, r.attempts]).toEqual(["primary-model", 2]);
  });
});
