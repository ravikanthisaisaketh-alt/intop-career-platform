import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { PASSWORD, createUser, verificationToken } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

const register = async (name: string, email: string, password = PASSWORD, extra: object = {}) =>
  post("register", { body: { name, email, password, verificationToken: await verificationToken(email), ...extra } });

// The rule being tested everywhere here: "if the API says it worked, the database must agree".
describe("AUTH + DATA INTEGRITY: what the API says must match what the database holds", () => {
  it("[BUG-3] register: a 201 always means a real row exists, and the session belongs to THAT user", async () => {
    await createUser({ email: "existing@example.test" }); // occupies user id 1
    const r = await register("Bad\u0000Name", "nul@example.test"); // Postgres refuses NUL bytes in text
    const rows = await q("select id from users where email='nul@example.test'");
    if (r.status === 201) {
      expect(rows).toHaveLength(1); // success claimed => row must exist
      const me = await get("me", { cookie: r.cookie });
      expect(me.json.user.email).toBe("nul@example.test"); // and the cookie must be for this user
    } else {
      expect(r.status).toBeGreaterThanOrEqual(400); // otherwise an honest error
      expect(rows).toHaveLength(0);
    }
  });

  it("[BUG-3] the session cookie after a failed register never identifies a different, real user", async () => {
    // The fake in-memory account gets some small id. Create enough real users that ANY small id
    // belongs to someone real, so a wrong identity cannot hide behind "that id was unused".
    const real = [];
    for (let i = 0; i < 8; i++) real.push(await createUser({ email: `real${i}@example.test` }));
    const realEmails = real.map((u) => u.email);
    const r = await register("Bad\u0000Name", "attacker@example.test");
    if (r.cookie) {
      const me = await get("me", { cookie: r.cookie });
      expect(realEmails).not.toContain(me.json.user?.email);
    }
  });

  it("two simultaneous registrations of the same email: exactly one wins, exactly one row", async () => {
    const email = "race@example.test";
    const [a, b] = await Promise.all([register("Race One", email), register("Race Two", email)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await q("select id from users where email=$1", [email])).toHaveLength(1);
  });

  it("emails are stored lowercase and a different-case duplicate is refused (409)", async () => {
    expect((await register("Mixed Case", "Mixed.Case@Example.TEST")).status).toBe(201);
    expect((await q("select email from users"))[0].email).toBe("mixed.case@example.test");
    expect((await register("Other Person", "MIXED.CASE@example.test")).status).toBe(409);
    expect(await q("select id from users")).toHaveLength(1);
  });

  it("a role sent during registration is ignored: the new user is always role 'user'", async () => {
    const r = await register("Sneaky Admin", "sneaky@example.test", PASSWORD, { role: "admin" });
    expect(r.status).toBe(201);
    expect((await q("select role from users where email='sneaky@example.test'"))[0].role).toBe("user");
  });

  it("[BUG-11] a long password is not silently truncated: two passwords differing after byte 72 are different", async () => {
    const base = "a".repeat(72);
    expect((await register("Long Pass", "long@example.test", base + "X")).status).toBe(201);
    const r = await post("login", { body: { email: "long@example.test", password: base + "Y" } });
    expect(r.status).toBe(401);
  });

  it("unicode names, apostrophes and SQL-looking text round-trip exactly (parameterised queries)", async () => {
    const name = "Zoë O'Brien-नमस्ते \"; DROP TABLE users; --";
    expect((await register(name, "uni@example.test")).status).toBe(201);
    expect((await q("select name from users where email='uni@example.test'"))[0].name).toBe(name);
    expect((await q("select count(*)::int c from users"))[0].c).toBe(1); // table still there
  });

  it("[HARDENING] the database itself rejects an invalid role value", async () => {
    const u = await createUser();
    await expect(q("update users set role='superadmin-typo' where id=$1", [u.id])).rejects.toThrow();
  });

  it("[HARDENING] the database itself rejects an invalid application status", async () => {
    const u = await createUser();
    await get("opportunities");
    const [op] = await q("select id from opportunities limit 1");
    await expect(q("insert into applications (user_id, opportunity_id, status) values ($1,$2,'Banana')", [u.id, op.id])).rejects.toThrow();
  });

  it("deleting a user cascades to their saved items, applications and notifications (no orphans)", async () => {
    const u = await createUser();
    await get("opportunities");
    const [op] = await q("select id from opportunities limit 1");
    await post("saved", { body: { opportunityId: op.id }, cookie: u.cookie });
    await post("applications", { body: { opportunityId: op.id }, cookie: u.cookie });
    await q("delete from users where id=$1", [u.id]);
    for (const t of ["saved_opportunities", "applications", "notifications"]) {
      expect((await q(`select count(*)::int c from ${t} where user_id=$1`, [u.id]))[0].c, t).toBe(0);
    }
  });

  it("the unique constraints really exist in the database (email, one save and one application per user+job)", async () => {
    const u = await createUser({ email: "dupe@example.test" });
    await expect(q("insert into users (name,email,password_hash) values ('x','dupe@example.test','h')")).rejects.toThrow(/unique|duplicate/i);
    await get("opportunities");
    const [op] = await q("select id from opportunities limit 1");
    await q("insert into saved_opportunities (user_id, opportunity_id) values ($1,$2)", [u.id, op.id]);
    await expect(q("insert into saved_opportunities (user_id, opportunity_id) values ($1,$2)", [u.id, op.id])).rejects.toThrow(/unique|duplicate/i);
  });
});
