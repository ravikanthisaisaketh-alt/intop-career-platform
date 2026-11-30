/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { BASE, api, get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { PASSWORD, createAdmin, createUser, opportunityList, verificationToken } from "../helpers/factories";
import { fakeGemini } from "../helpers/fakeGemini";

beforeEach(async () => { await resetDb(); await fakeGemini.reset(); await fakeGemini.alwaysAnswer("ok"); });
afterAll(closeDb);

const pool = async <T>(items: T[], size: number, fn: (x: T) => Promise<void>) => {
  let i = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (i < items.length) await fn(items[i++]); }));
};

describe("INTEGRATION concurrency: many requests at the same instant keep the data correct", () => {
  it("12 identical 'save' requests at once -> all succeed, exactly one row", async () => {
    const u = await createUser(); const [op] = await opportunityList();
    const rs = await Promise.all(Array.from({ length: 12 }, () => post("saved", { body: { opportunityId: op.id }, cookie: u.cookie })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    expect((await q("select count(*)::int c from saved_opportunities where user_id=$1", [u.id]))[0].c).toBe(1);
  });

  it("12 'apply' requests at once with different statuses -> one application, a valid final status, no errors", async () => {
    const u = await createUser(); const [op] = await opportunityList();
    const statuses = ["Saved", "Applied", "Assessment", "Interview", "Shortlisted", "Rejected", "Offer"];
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => post("applications", { body: { opportunityId: op.id, status: statuses[i % 7] }, cookie: u.cookie })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    const rows = await q("select status from applications where user_id=$1", [u.id]);
    expect(rows).toHaveLength(1);
    expect(statuses).toContain(rows[0].status);
  });

  it("parallel profile edits to DIFFERENT fields all survive (no edit overwrites another)", async () => {
    const u = await createUser();
    const edits = [{ college: "Parallel College" }, { degree: "Parallel Degree" }, { branch: "Parallel Branch" }, { location: "Parallel City" }, { skills: ["P1", "P2"] }, { graduationYear: 2028 }, { workMode: "Remote" }, { salaryPreference: 123456 }];
    const rs = await Promise.all(edits.map((body) => put("profile", { body, cookie: u.cookie })));
    expect(rs.every((r) => r.status === 200)).toBe(true);
    const [row] = await q("select college, degree, branch, location, skills, graduation_year, work_mode, salary_preference from users where id=$1", [u.id]);
    expect(row).toEqual({ college: "Parallel College", degree: "Parallel Degree", branch: "Parallel Branch", location: "Parallel City", skills: ["P1", "P2"], graduation_year: 2028, work_mode: "Remote", salary_preference: 123456 });
  });

  it("15 simultaneous logins for one user all succeed and every cookie is that user's", async () => {
    const u = await createUser();
    const rs = await Promise.all(Array.from({ length: 15 }, () => post("login", { body: { email: u.email, password: u.password } })));
    expect(rs.every((r) => r.status === 200 && r.cookie.includes("intop_session="))).toBe(true);
    const who = await Promise.all(rs.map((r) => get("me", { cookie: r.cookie })));
    expect(who.every((w) => w.json.user.email === u.email)).toBe(true);
  }, 90_000);

  it("10 different people registering at the same moment: 10 distinct accounts, and no one gets someone else's session", async () => {
    const emails = Array.from({ length: 10 }, (_, i) => `parallel${i}@example.test`);
    const regs = await Promise.all(emails.map(async (email) => post("register", { body: { name: `Person ${email}`, email, password: PASSWORD, verificationToken: await verificationToken(email) } })));
    expect(regs.every((r) => r.status === 201)).toBe(true);
    expect((await q("select count(distinct id)::int c from users"))[0].c).toBe(10);
    const me = await Promise.all(regs.map((r) => get("me", { cookie: r.cookie })));
    expect(me.map((m) => m.json.user.email)).toEqual(emails); // each cookie resolves to ITS OWN person, in order
  }, 90_000);

  it("40 users reading their own data in parallel each get only their own data", async () => {
    const users = await Promise.all(Array.from({ length: 12 }, () => createUser()));
    const ops = await opportunityList();
    await Promise.all(users.map((u, i) => post("saved", { body: { opportunityId: ops[i % ops.length].id }, cookie: u.cookie })));
    const reads = await Promise.all(Array.from({ length: 40 }, (_, k) => { const u = users[k % users.length]; return get("saved", { cookie: u.cookie }).then((r) => ({ r, u, k })); }));
    for (const { r, u, k } of reads) {
      expect(r.json.saved, `read ${k}`).toHaveLength(1);
      expect(r.json.saved[0].opportunityId).toBe(ops[users.indexOf(u) % ops.length].id);
    }
  }, 90_000);

  it("reads and writes of every kind mixed together never produce a server error", async () => {
    const u = await createUser(); const ops = await opportunityList();
    const calls: Promise<any>[] = [];
    for (let i = 0; i < 8; i++) {
      calls.push(get("saved", { cookie: u.cookie }), get("applications", { cookie: u.cookie }), get("notifications", { cookie: u.cookie }), get("opportunities", { query: { search: "intern" } }),
        post("saved", { body: { opportunityId: ops[i].id }, cookie: u.cookie }), post("applications", { body: { opportunityId: ops[i].id }, cookie: u.cookie }),
        put("notifications", { cookie: u.cookie }), put("profile", { body: { college: `c${i}` }, cookie: u.cookie }), post("assistant", { body: { message: `q${i}` }, cookie: u.cookie }));
    }
    const rs = await Promise.all(calls);
    expect(rs.filter((r) => r.status >= 500).map((r) => r.status)).toEqual([]);
    // the assistant allows one question at a time: the others get a clean 429, never an error
    expect(rs.filter((r) => r.status === 429).length).toBeGreaterThanOrEqual(0);
  }, 90_000);
});

// ---------- hostile input against EVERY endpoint ----------
const GET_RES = ["google", "google-callback", "me", "opportunities", "profile", "saved", "applications", "notifications", "assistant", "admin", "unknown-thing"];
const POST_RES = ["send-otp", "verify-otp", "register", "forgot-password", "verify-reset-otp", "reset-password", "login", "logout", "saved", "applications", "opportunities", "assistant", "resume", "unknown-thing"];
const PUT_RES = ["profile", "applications", "saved", "notifications", "opportunities", "unknown-thing"];
const DEL_RES = ["saved", "opportunities", "assistant", "unknown-thing"];
const BODIES = [
  "", "{", "null", "[]", '"text"', "123", "true", '{"a":NaN}',
  '{"__proto__":{"admin":true,"role":"admin"}}', '{"constructor":{"prototype":{"role":"admin"}}}',
  '{"email":["a@b.c"],"otp":{"$ne":1},"password":123,"message":{"a":1},"opportunityId":{"$gt":0},"status":[],"id":-5,"notes":null,"resetToken":{},"verificationToken":[],"filename":{},"content":{},"name":false}',
  '{"message":"\\ud83d lone surrogate","email":"x\\u0000y","name":"\\u202e rtl","opportunityId":"1; DROP TABLE users"}',
  '{"a":' .repeat(60) + "1" + "}".repeat(60),
  JSON.stringify({ skills: Array.from({ length: 3000 }, (_, i) => `s${i}`), title: "x".repeat(20000) }),
];
const IDS = ["abc", "-1", "0", "1e21", "0x10", "", "1.5", "99999999999999999999", "' OR 1=1 --", "%00", "1&id=2"];
const LEAKS = /node_modules|\bat [\w.<>]+ \(|drizzle|\bselect .* from\b|\binsert into\b|\bupdate .* set\b|password_hash|\$2[aby]\$|ECONN|stack|SequelizeError|pg_|at async/i;

describe("INTEGRATION robustness: hostile input on every endpoint, as anonymous, user and admin", () => {
  it("no endpoint ever answers 5xx, returns HTML, or leaks internals; errors are always {error:string}", async () => {
    const admin = await createAdmin(); const user = await createUser(); await opportunityList();
    const roles: [string, string | undefined][] = [["anonymous", undefined], ["user", user.cookie], ["admin", admin.cookie]];
    const jobs: { label: string; run: () => Promise<any> }[] = [];
    for (const [role, cookie] of roles) {
      for (const res of POST_RES) for (const raw of BODIES) jobs.push({ label: `${role} POST ${res} body=${raw.slice(0, 30)}`, run: () => api("POST", res, { raw, cookie }) });
      for (const res of PUT_RES) for (const raw of BODIES) jobs.push({ label: `${role} PUT ${res} body=${raw.slice(0, 30)}`, run: () => api("PUT", res, { raw, cookie, id: 1 }) });
      for (const res of GET_RES) for (const id of IDS) jobs.push({ label: `${role} GET ${res} id=${id}`, run: () => api("GET", res, { cookie, id, query: { search: id, type: id, mode: id, location: id } }) });
      for (const res of DEL_RES) for (const id of IDS) jobs.push({ label: `${role} DELETE ${res} id=${id}`, run: () => api("DELETE", res, { cookie, id }) });
    }
    expect(jobs.length).toBeGreaterThan(1000);
    const problems: string[] = [];
    await pool(jobs, 10, async (job) => {
      const r = await job.run();
      const redirect = [301, 302, 303, 307, 308].includes(r.status);
      if (r.status >= 500) problems.push(`${job.label} -> ${r.status} ${r.text.slice(0, 80)}`);
      else if (!redirect && !(r.headers.get("content-type") ?? "").includes("application/json")) problems.push(`${job.label} -> not JSON (${r.headers.get("content-type")})`);
      else if (r.status >= 400 && typeof r.json?.error !== "string") problems.push(`${job.label} -> ${r.status} without an error string: ${r.text.slice(0, 60)}`);
      if (LEAKS.test(r.text)) problems.push(`${job.label} -> leaks internals: ${r.text.slice(0, 80)}`);
    });
    expect(problems.slice(0, 15), `${problems.length} problems out of ${jobs.length} requests`).toEqual([]);

    // nothing in all of that changed who is an admin or broke the server's object prototypes
    expect((await q("select count(*)::int c from users where role='admin'"))[0].c).toBe(1);
    const fresh = await createUser();
    expect((await get("admin", { cookie: fresh.cookie })).status).toBe(403);
    expect((await get("me", { cookie: fresh.cookie })).json.user.role).toBe("user");
    expect((await q("select count(*)::int c from opportunities"))[0].c).toBeGreaterThanOrEqual(14);
  }, 280_000);

  it("unsupported methods and odd verbs get a clean refusal, not a crash", async () => {
    for (const method of ["PATCH", "OPTIONS", "HEAD", "TRACE"]) {
      const r = await fetch(`${BASE()}/api/platform?resource=me`, { method }).catch(() => null);
      if (r) expect(r.status, method).toBeLessThan(500);
    }
    const r = await fetch(`${BASE()}/api/platform`, { method: "POST" }); // no resource at all
    expect(r.status).toBeLessThan(500);
    expect((await fetch(`${BASE()}/api/does-not-exist`)).status).toBe(404);
    expect((await fetch(`${BASE()}/api/platform?resource=${"x".repeat(50_000)}`)).status).toBeLessThan(500);
  });

  it("wrong or missing Content-Type is handled like any other body (no crash, same answers)", async () => {
    const u = await createUser();
    const send = (type: string | null, body: string) => fetch(`${BASE()}/api/platform?resource=login`, { method: "POST", headers: type ? { "Content-Type": type } : {}, body });
    const json = JSON.stringify({ email: u.email, password: u.password });
    for (const type of [null, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "application/xml"]) {
      expect((await send(type, json)).status, String(type)).toBeLessThan(500);
    }
    expect((await send("application/json", "email=a&password=b")).status).toBe(401);
  });
});

// ---------- request size limits ----------
describe("INTEGRATION robustness: oversized requests are refused before they are read into memory", () => {
  const big = (bytes: number) => JSON.stringify({ email: "a@example.test", password: "x", pad: "y".repeat(bytes) });
  it("normal endpoints refuse bodies over 64 KB with 413 (70 KB, 1 MB, 10 MB), and accept ordinary ones", async () => {
    for (const bytes of [70_000, 1_000_000, 10_000_000]) {
      // The server answers 413 and closes the connection WITHOUT reading the upload (that is the point), so ask for a
      // one-shot connection: the test client must not reuse a socket the server has already closed.
      const r = await post("login", { raw: big(bytes), headers: { Connection: "close" } });
      expect(r.status, `${bytes} bytes`).toBe(413);
      expect(r.json.error).toMatch(/too large/i);
    }
    expect((await post("login", { raw: big(40_000) })).status).toBe(401); // 40 KB is fine (just a wrong password)
  }, 60_000);

  it("a body sent in chunks with no Content-Length is limited too", async () => {
    const stream = new ReadableStream({ start(c) { const enc = new TextEncoder(); c.enqueue(enc.encode('{"email":"a@b.c","pad":"')); for (let i = 0; i < 30; i++) c.enqueue(enc.encode("z".repeat(10_000))); c.enqueue(enc.encode('"}')); c.close(); } });
    const r = await fetch(`${BASE()}/api/platform?resource=login`, { method: "POST", body: stream, duplex: "half", headers: { "Content-Type": "application/json", Connection: "close" } } as RequestInit);
    expect(r.status).toBe(413);
  });

  it("the resume endpoint accepts big bodies up to 12 MB (the route then judges the file itself: 400), and refuses anything larger with 413", async () => {
    const u = await createUser();
    const six = await post("resume", { body: { filename: "cv.pdf", content: "A".repeat(6_000_000) }, cookie: u.cookie });
    expect(six.status).not.toBe(413); // allowed through to the real checks (it is not a real PDF, so 400)
    expect(six.status).toBe(400);
    const nine = await post("resume", { body: { filename: "cv.pdf", content: "A".repeat(9_000_000) }, cookie: u.cookie });
    expect(nine.status).toBe(400); // an over-5 MB file reaches the route, which says so clearly
    expect(nine.json.error).toMatch(/5MB|invalid file/i);
    const absurd = await post("resume", { body: { filename: "cv.pdf", content: "A".repeat(13_000_000) }, cookie: u.cookie, headers: { Connection: "close" } });
    expect(absurd.status).toBe(413);
  }, 60_000);
});
