import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { post } from "../helpers/http";
import { closeDb, resetDb } from "../helpers/db";
import { createUser, opportunityList } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

// These tests describe the CONTRACT of the chatbot endpoint (what the UI relies on) and the
// behaviours a real AI assistant must have. They run against the *current* implementation
// (a keyword matcher). Real-model validation comes in Phase 2.
describe("FEATURE: AI assistant (chatbot)", () => {
  it("requires login (401) and a non-empty message (400)", async () => {
    const u = await createUser();
    expect((await post("assistant", { body: { message: "hello" } })).status).toBe(401);
    expect((await post("assistant", { body: { message: "   " }, cookie: u.cookie })).status).toBe(400);
    expect((await post("assistant", { body: {}, cookie: u.cookie })).status).toBe(400);
  });

  it("returns the response shape the UI expects: reply (string), opportunityIds (numbers), provider (string)", async () => {
    const u = await createUser();
    await opportunityList();
    const r = await post("assistant", { body: { message: "Find me a machine learning internship" }, cookie: u.cookie });
    expect(r.status).toBe(200);
    expect(typeof r.json.reply).toBe("string");
    expect(r.json.reply.length).toBeGreaterThan(10);
    expect(Array.isArray(r.json.opportunityIds)).toBe(true);
    expect(r.json.opportunityIds.every((n: unknown) => Number.isInteger(n))).toBe(true);
    expect(typeof r.json.provider).toBe("string");
  });

  it("huge input (100,000 characters) is handled without a server error", async () => {
    const u = await createUser();
    const r = await post("assistant", { body: { message: "internship ".repeat(10_000) }, cookie: u.cookie });
    expect(r.status).toBeLessThan(500);
  });

  it("[BUG-10] it is backed by a real language model, not a keyword engine", async () => {
    const u = await createUser();
    const r = await post("assistant", { body: { message: "hello" }, cookie: u.cookie });
    expect(r.json.provider).not.toMatch(/guidance engine|keyword|mock|fake/i);
  });

  it("[BUG-10] it remembers earlier turns of the conversation (multi-turn memory)", async () => {
    const u = await createUser();
    await post("assistant", { body: { message: "My name is Zaphod and I love quantum computing." }, cookie: u.cookie });
    const r = await post("assistant", { body: { message: "What is my name?" }, cookie: u.cookie });
    expect(r.json.reply).toMatch(/zaphod/i);
  });
});
