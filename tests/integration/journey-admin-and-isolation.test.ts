/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { del, get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createAdmin, createUser, opportunityList, seedOtp } from "../helpers/factories";
import { fakeGemini } from "../helpers/fakeGemini";

beforeEach(async () => { await resetDb(); await fakeGemini.reset(); });
afterAll(closeDb);

const count = async (table: string, where = "true", params: unknown[] = []) => (await q(`select count(*)::int c from ${table} where ${where}`, params))[0].c as number;
const newListing = { title: "Platform Engineer Intern", company: "Journey Co", type: "Internship", description: "Build the platform that other teams ship on.", location: "Hyderabad, Telangana", mode: "Hybrid", salary: "₹40,000 / month", skills: ["Go", "Postgres"], deadline: "2027-09-01T00:00:00.000Z", applicationUrl: "https://journey.example/jobs/1", featured: true };

describe("INTEGRATION journey: admin and users share one live catalogue", () => {
  it("admin publishes -> user finds, saves and applies -> admin edits (user sees it) -> admin deletes (user's links vanish, history stays)", async () => {
    const admin = await createAdmin(); const user = await createUser();
    await opportunityList(); // seed the 14 demo listings

    const created = await post("opportunities", { body: newListing, cookie: admin.cookie });
    expect(created.status).toBe(201);
    const id = created.json.opportunity.id;

    const found = (await get("opportunities", { query: { search: "Journey Co" }, cookie: user.cookie })).json.opportunities;
    expect(found.map((o: any) => o.id)).toEqual([id]);
    expect((await get("opportunities", { cookie: user.cookie })).json.opportunities[0].id).toBe(id); // featured -> listed first

    await post("saved", { body: { opportunityId: id }, cookie: user.cookie });
    await post("applications", { body: { opportunityId: id }, cookie: user.cookie });

    expect((await put("opportunities", { id, body: { title: "Platform Engineer Intern (Updated)", deadline: "2027-10-15T00:00:00.000Z" }, cookie: admin.cookie })).status).toBe(200);
    const seen = (await get("saved", { cookie: user.cookie })).json.saved[0].opportunity;
    expect(seen.title).toBe("Platform Engineer Intern (Updated)");
    expect(seen.company).toBe("Journey Co"); // untouched fields survived the edit (BUG-6)
    expect(seen.skills).toEqual(["Go", "Postgres"]);
    expect((await get("applications", { cookie: user.cookie })).json.applications[0].opportunity.title).toContain("(Updated)");

    const dash = (await get("admin", { cookie: admin.cookie })).json;
    expect([dash.users.length, dash.opportunities.length, dash.applications.length]).toEqual([2, 15, 1]);

    expect((await del("opportunities", { id, cookie: admin.cookie })).status).toBe(200);
    expect((await get("opportunities", { id, cookie: user.cookie })).status).toBe(404);
    expect((await get("saved", { cookie: user.cookie })).json.saved).toEqual([]);
    expect((await get("applications", { cookie: user.cookie })).json.applications).toEqual([]);
    expect((await get("notifications", { cookie: user.cookie })).json.notifications.map((n: any) => n.title)).toContain("Application tracked"); // history is kept
    const after = (await get("admin", { cookie: admin.cookie })).json;
    expect([after.opportunities.length, after.applications.length]).toEqual([14, 0]);
    // deleting something that is already gone is harmless and changes nothing
    expect((await del("opportunities", { id, cookie: admin.cookie })).status).toBe(200);
    expect(await count("opportunities")).toBe(14);
  }, 90_000);

  it("roles are read from the database on every request: promote -> instant admin powers; demote -> instantly gone", async () => {
    const user = await createUser();
    for (const call of [() => get("admin", { cookie: user.cookie }), () => post("opportunities", { body: newListing, cookie: user.cookie }), () => put("opportunities", { id: 1, body: { title: "Hacked title" }, cookie: user.cookie }), () => del("opportunities", { id: 1, cookie: user.cookie })]) {
      expect((await call()).status).toBe(403);
    }
    await q("update users set role='admin' where id=$1", [user.id]);
    expect((await get("admin", { cookie: user.cookie })).status).toBe(200); // same cookie, new power
    await q("update users set role='user' where id=$1", [user.id]);
    expect((await get("admin", { cookie: user.cookie })).status).toBe(403); // and revoked at once
    expect(await count("opportunities")).toBe(0);
  });

  it("an ordinary user cannot make themselves admin by any route (profile, register body, reset)", async () => {
    const user = await createUser();
    await put("profile", { body: { role: "admin", onboardingComplete: true }, cookie: user.cookie });
    await seedOtp(user.email, "password_reset", "313131");
    const { json } = await post("verify-reset-otp", { body: { email: user.email, otp: "313131" } });
    await post("reset-password", { body: { resetToken: json.resetToken, password: "New-Pass-12345", role: "admin" } });
    expect((await q("select role from users where id=$1", [user.id]))[0].role).toBe("user");
    expect((await get("admin", { cookie: user.cookie })).status).toBe(403);
  });
});

describe("INTEGRATION: deleting an account leaves no trace and touches nobody else", () => {
  it("every table that references a user is emptied for them; the other user and the catalogue are intact", async () => {
    const leaving = await createUser(); const staying = await createUser();
    const ops = await opportunityList();
    await fakeGemini.alwaysAnswer("Hello!");
    for (const u of [leaving, staying]) {
      await post("saved", { body: { opportunityId: ops[0].id }, cookie: u.cookie });
      await post("applications", { body: { opportunityId: ops[1].id }, cookie: u.cookie });
      await post("assistant", { body: { message: "hi" }, cookie: u.cookie });
    }
    await seedOtp(leaving.email, "password_reset", "313131");
    await post("verify-reset-otp", { body: { email: leaving.email, otp: "313131" } }); // creates a reset-token row
    const tables = ["saved_opportunities", "applications", "notifications", "chat_messages", "password_reset_tokens"];
    for (const t of tables) expect(await count(t, "user_id=$1", [leaving.id]), t).toBeGreaterThan(0);

    await q("delete from users where id=$1", [leaving.id]);
    for (const t of tables) expect(await count(t, "user_id=$1", [leaving.id]), t).toBe(0);
    for (const t of ["saved_opportunities", "applications", "notifications", "chat_messages"]) expect(await count(t, "user_id=$1", [staying.id]), t).toBeGreaterThan(0);
    expect(await count("opportunities")).toBe(14);
    expect((await get("me", { cookie: leaving.cookie })).json.user).toBeNull(); // the old session is dead
    expect((await get("saved", { cookie: staying.cookie })).json.saved).toHaveLength(1);
  });
});

describe("INTEGRATION: user B can never reach user A's data, across EVERY feature at once", () => {
  async function snapshotOf(userId: number) {
    const out: Record<string, unknown> = {};
    for (const t of ["saved_opportunities", "applications", "notifications", "chat_messages"]) out[t] = await q(`select * from ${t} where user_id=$1 order by id`, [userId]);
    out.user = await q("select id,name,email,role,college,skills,password_hash from users where id=$1", [userId]);
    return JSON.stringify(out);
  }

  it("B's reads show only B's data; B's writes, aimed at every id A owns, change nothing of A's", async () => {
    const a = await createUser({ name: "Alice Owner" }); const b = await createUser({ name: "Bob Intruder" });
    const ops = await opportunityList();
    await fakeGemini.alwaysAnswer("Answer for A.");
    await put("profile", { body: { college: "Alice College", skills: ["Secret Skill"] }, cookie: a.cookie });
    await post("saved", { body: { opportunityId: ops[0].id }, cookie: a.cookie });
    await post("applications", { body: { opportunityId: ops[1].id, status: "Interview" }, cookie: a.cookie });
    await post("assistant", { body: { message: "my private question" }, cookie: a.cookie });
    await post("saved", { body: { opportunityId: ops[2].id }, cookie: b.cookie });
    const before = await snapshotOf(a.id);

    // reads: only B's own rows, nothing of A's anywhere in any response
    const reads = await Promise.all(["saved", "applications", "notifications", "assistant", "profile"].map((r) => get(r, { cookie: b.cookie })));
    for (const r of reads) {
      expect(r.status).toBe(200);
      for (const secret of ["Alice College", "Secret Skill", "my private question", a.email, "Answer for A."]) expect(r.text, secret).not.toContain(secret);
    }
    expect((await get("saved", { cookie: b.cookie })).json.saved).toHaveLength(1);

    // writes: every row id A owns, plus a sweep of neighbouring ids, attacked with every id-based verb
    // (ids 1..8 cover every row id that exists in these tables, so every one of A's rows is attacked)
    for (let id = 1; id <= 8; id++) {
      await put("saved", { id, body: { notes: "pwned" }, cookie: b.cookie });
      await put("applications", { id, body: { status: "Rejected", notes: "pwned" }, cookie: b.cookie });
    }
    await del("saved", { id: ops[0].id, cookie: b.cookie }); // same opportunity A saved: must only remove B's own bookmark (if any)
    await put("notifications", { cookie: b.cookie });
    await del("assistant", { cookie: b.cookie });
    await put("profile", { body: { college: "Bob was here", skills: ["pwned"] }, cookie: b.cookie });
    for (const r of [() => get("admin", { cookie: b.cookie }), () => del("opportunities", { id: ops[0].id, cookie: b.cookie })]) expect((await r()).status).toBe(403);

    // the proof: A's data is byte-for-byte what it was
    expect(await snapshotOf(a.id)).toBe(before);
  }, 90_000);
});
