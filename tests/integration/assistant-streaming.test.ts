/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, post, stream } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser } from "../helpers/factories";
import { fakeGemini } from "../helpers/fakeGemini";

// STREAMING: the answer reaches the browser piece by piece while the model is still writing it.
// Failure modes use the fault-injecting proxy (a labelled fake); the real model is exercised at the bottom of the file.
const PRIMARY = "gemini-3.1-flash-lite";
const FALLBACK = "gemini-3.6-flash";
const LONG = "Here is a practical plan. First, build two projects that use Python and PyTorch. Second, write a short resume that shows measurable results. Third, apply to the AI/ML Research Intern role at Microsoft and prepare for the interview.";

beforeEach(async () => { await resetDb(); await fakeGemini.reset(); });
afterAll(closeDb);

const deltas = (o: { events: { event: any }[] }) => o.events.filter((e) => e.event.type === "delta").map((e) => e.event.text as string);
const doneOf = (o: { events: { event: any }[] }) => o.events.find((e) => e.event.type === "done")?.event;
const ask = (cookie: string, message: unknown, extra: { abortAfterEvents?: number } = {}) => stream("assistant", { body: { message }, cookie, ...extra });

describe("STREAMING: the answer really arrives piece by piece", () => {
  it("many small pieces spread over time, then one 'done' event whose text equals the pieces joined", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: LONG, chunkDelayMs: 150 });
    const r = await ask(u.cookie, "Give me a plan for an AI internship");
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/event-stream");
    expect(r.headers.get("cache-control")).toContain("no-transform"); // proxies must not hold the answer back
    const pieces = deltas(r);
    expect(pieces.length).toBeGreaterThanOrEqual(8);
    // proof it is REAL streaming and not one big answer sent at the end: first piece early, last piece much later
    const times = r.events.filter((e) => e.event.type === "delta").map((e) => e.t);
    expect(times[times.length - 1] - times[0]).toBeGreaterThanOrEqual(900);
    expect(times[0]).toBeLessThan(times[times.length - 1] - 700);
    const done = doneOf(r);
    expect(done.reply).toBe(pieces.join("").trim());
    expect(done.provider).toBe(`Google Gemini (${PRIMARY})`);
    expect(r.events[r.events.length - 1].event.type).toBe("done"); // 'done' is last, and the only terminal event
    expect(r.events.filter((e) => e.event.type !== "delta")).toHaveLength(1);
  });

  it("the finished answer is saved exactly once, in order, and the cards are the listings it mentions", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: LONG });
    const r = await ask(u.cookie, "plan please");
    const [ms] = await q("select id from opportunities where title='AI/ML Research Intern'");
    expect(doneOf(r).opportunityIds).toEqual([ms.id]);
    const rows = await q("select role, content from chat_messages where user_id=$1 order by id", [u.id]);
    expect(rows.map((x) => x.role)).toEqual(["user", "assistant"]);
    expect(rows[0].content).toBe("plan please");
    expect(rows[1].content).toBe(doneOf(r).reply);
    expect((await get("assistant", { cookie: u.cookie })).json.messages).toHaveLength(2);
  });

  it("memory works while streaming: the second question carries the first exchange to the model", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: "Nice to meet you, Zaphod." });
    await ask(u.cookie, "My name is Zaphod");
    await ask(u.cookie, "What is my name?");
    const calls = await fakeGemini.log();
    expect(calls.every((c) => c.stream && c.path.includes("streamGenerateContent"))).toBe(true);
    const turns = calls[1].body.contents.map((c: any) => [c.role, c.parts[0].text]);
    expect(turns).toEqual([["user", "My name is Zaphod"], ["model", "Nice to meet you, Zaphod."], ["user", "What is my name?"]]);
  });

  it("emoji, other scripts and quotes survive being cut into pieces", async () => {
    const u = await createUser();
    const text = 'Great! 🚀 "Python" और 日本語 — ready 🔥 to start 🎯 today ✨ with your résumé';
    await fakeGemini.rule({ type: "ok", text });
    const r = await ask(u.cookie, "hello");
    expect(deltas(r).join("").trim()).toBe(text);
    expect(doneOf(r).reply).toBe(text);
  });

  it("an answer longer than the cap (4000 characters) is cut at the cap, and what is saved equals what 'done' says", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: "word ".repeat(1500) }); // 7500 characters
    const r = await ask(u.cookie, "tell me everything");
    const done = doneOf(r);
    expect(done.reply.length).toBeLessThanOrEqual(4000);
    expect((await q("select content from chat_messages where role='assistant'"))[0].content).toBe(done.reply);
  });
});

describe("STREAMING: failures before the first piece are ordinary HTTP errors (the browser never sees a broken stream)", () => {
  const E = (status: number, st: string) => ({ type: "error", status, body: { error: { code: status, message: "scripted", status: st } } });

  it("primary overloaded, fallback answers: the user just gets the answer (from the fallback model)", async () => {
    const u = await createUser();
    await fakeGemini.rule(E(503, "UNAVAILABLE"), { model: PRIMARY });
    await fakeGemini.rule({ type: "ok", text: "Fallback streamed answer here." });
    const r = await ask(u.cookie, "hello");
    expect(r.status).toBe(200);
    expect(doneOf(r).provider).toContain(FALLBACK);
    expect(doneOf(r).reply).toBe("Fallback streamed answer here.");
  });

  it("primary silent (no first piece), fallback fast: the hedge starts the fallback and the first piece arrives within ~5 s", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "hang" }, { model: PRIMARY });
    await fakeGemini.rule({ type: "ok", text: "Quick fallback answer." });
    const r = await ask(u.cookie, "hello");
    expect(r.status).toBe(200);
    expect(r.events[0].t).toBeLessThan(7000);
    expect(doneOf(r).provider).toContain(FALLBACK);
  });

  const failures: { name: string; rule: any; status: number; msg: RegExp }[] = [
    { name: "bad key", rule: { type: "error", status: 400, body: { error: { code: 400, message: "API key not valid", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } } }, status: 503, msg: /not available/i },
    { name: "every model overloaded", rule: E(503, "UNAVAILABLE"), status: 503, msg: /temporarily unavailable/i },
    { name: "every model rate limited", rule: E(429, "RESOURCE_EXHAUSTED"), status: 503, msg: /very busy/i },
    { name: "prompt blocked", rule: { type: "blocked" }, status: 422, msg: /can't help/i },
    { name: "empty answer from every model", rule: { type: "empty" }, status: 502, msg: /could not produce/i },
    { name: "garbage from every model", rule: { type: "garbage" }, status: 503, msg: /unavailable|not available/i },
  ];
  for (const f of failures) {
    it(`${f.name}: plain JSON error with the right status, nothing saved`, async () => {
      const u = await createUser();
      await fakeGemini.rule(f.rule, { times: 20 });
      const r = await ask(u.cookie, "hello");
      expect(r.status).toBe(f.status);
      expect(r.headers.get("content-type")).toContain("application/json");
      expect(r.json.error).toMatch(f.msg);
      expect(r.events).toEqual([]);
      expect(await q("select id from chat_messages")).toHaveLength(0);
      expect(r.text).not.toMatch(/gemini|google|api key/i);
      expect(r.text).not.toMatch(/API_KEY|UNAVAILABLE|RESOURCE_EXHAUSTED|INVALID_ARGUMENT/); // raw provider codes (upper case)
    });
  }

  it("bad input, no login and exceeded limits are refused before the stream starts, with ZERO provider calls", async () => {
    const u = await createUser();
    await fakeGemini.alwaysAnswer();
    expect((await stream("assistant", { body: { message: "hi" } })).status).toBe(401);
    for (const message of [undefined, "", "   ", 42, ["hi"], { a: 1 }, "x".repeat(1001), "bad\u0000byte"]) {
      const r = await ask(u.cookie, message);
      expect(r.status, JSON.stringify(message)?.slice(0, 20)).toBe(400);
      expect(r.json.error).toBeTruthy();
    }
    expect((await stream("assistant", { raw: "y".repeat(100_000), cookie: u.cookie, headers: { Connection: "close" } })).status).toBe(413);
    for (let i = 0; i < 20; i++) await q("insert into chat_messages (user_id, role, content, created_at) values ($1,'user','old',(now() at time zone 'UTC') - interval '10 minutes')", [u.id]);
    const limited = await ask(u.cookie, "one too many");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(await fakeGemini.log()).toHaveLength(0);
  });
});

describe("STREAMING: a stream that breaks, and a user who leaves", () => {
  it("the connection drops half way: the user sees the pieces so far, then an honest 'error' event; nothing is saved; the next question works", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "stream_break", text: LONG, afterChunks: 3, chunkDelayMs: 100 }, { times: 5 });
    const r = await ask(u.cookie, "plan please");
    expect(r.status).toBe(200); // the stream had already started
    expect(deltas(r).length).toBeGreaterThanOrEqual(1);
    const last = r.events[r.events.length - 1].event;
    expect(last.type).toBe("error");
    expect(last.message).toMatch(/assistant/i);
    expect(JSON.stringify(last)).not.toMatch(/gemini|google|ECONN|socket/i);
    expect(doneOf(r)).toBeUndefined();
    expect(await q("select id from chat_messages")).toHaveLength(0); // no half conversation
    await fakeGemini.reset(); await fakeGemini.rule({ type: "ok", text: "Back to normal." });
    const again = await ask(u.cookie, "try again");
    expect(doneOf(again).reply).toBe("Back to normal."); // the lock was released
  });

  it("the user presses Stop (closes the connection) in the middle: nothing is saved and the lock is released at once", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: LONG, chunkDelayMs: 300 }, { times: 1 });
    const r = await ask(u.cookie, "plan please", { abortAfterEvents: 2 });
    expect(deltas(r).length).toBeGreaterThanOrEqual(2);
    await new Promise((res) => setTimeout(res, 800)); // give the server a moment to notice the closed connection
    expect(await q("select id from chat_messages")).toHaveLength(0);
    await fakeGemini.reset(); await fakeGemini.rule({ type: "ok", text: "Fresh answer." });
    const next = await ask(u.cookie, "new question");
    expect(next.status).toBe(200); // not 429 "please wait": the stopped request freed the lock
    expect(doneOf(next).reply).toBe("Fresh answer.");
  }, 60_000);

  it("one question at a time also applies to streams: a second one while the first is streaming gets 429", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: LONG, chunkDelayMs: 200 }, { times: 1 });
    const first = ask(u.cookie, "first");
    await new Promise((res) => setTimeout(res, 700));
    const second = await ask(u.cookie, "second");
    expect(second.status).toBe(429);
    expect(doneOf(await first).reply).toContain("practical plan");
  }, 60_000);

  it("a stream and a normal request share the same rules and the same saved conversation", async () => {
    const u = await createUser();
    await fakeGemini.rule({ type: "ok", text: "Answer from the stream." });
    await ask(u.cookie, "streamed question");
    const plain = await post("assistant", { body: { message: "plain question" }, cookie: u.cookie });
    expect(plain.status).toBe(200);
    expect((await get("assistant", { cookie: u.cookie })).json.messages.map((m: any) => m.text)).toEqual(["streamed question", "Answer from the stream.", "plain question", "Answer from the stream."]);
  });
});

// ---- the real model, streaming (a few real calls; skipped, visibly, if Google is unreachable or the quota is used up) ----
const REAL = Boolean(process.env.GEMINI_API_KEY) && !process.env.SKIP_REAL_AI;
(REAL ? describe : describe.skip)("STREAMING with the REAL Gemini model", () => {
  it("a real answer arrives as several pieces and the joined pieces equal the final saved answer", async (ctx) => {
    const u = await createUser();
    let r;
    for (let i = 0; i < 3; i++) {
      r = await ask(u.cookie, "In three short sentences, why do projects help when applying for internships?");
      if (r.status === 200) break;
      await new Promise((res) => setTimeout(res, 2500));
    }
    if (!r || r.status !== 200) return ctx.skip("Google's service was unavailable during this run (not counted as a pass)");
    const pieces = deltas(r);
    expect(pieces.length).toBeGreaterThanOrEqual(2); // a real model streams in several pieces
    const done = doneOf(r);
    expect(done.reply).toBe(pieces.join("").trim());
    expect(done.provider).toMatch(/^Google Gemini \(gemini-/);
    expect(done.reply.length).toBeGreaterThan(40);
    expect((await q("select content from chat_messages where role='assistant'"))[0].content).toBe(done.reply);
    expect(r.events[0].t).toBeLessThan(r.events[r.events.length - 1].t); // the first piece came before the end
  }, 120_000);
});
