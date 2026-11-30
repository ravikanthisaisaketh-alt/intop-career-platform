import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { PASSWORD, createUser, requestOtp, seedOtp, verificationToken } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: registration with email OTP", () => {
  it("send-otp stores a HASHED code that expires in ~10 minutes", async () => {
    const r = await post("send-otp", { body: { email: "New.Person@Example.test" } });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
    const rows = await q(
      // compare in UTC inside the database: expires_at is a naive UTC timestamp
      "select *, extract(epoch from (expires_at - (now() at time zone 'UTC')))/60 as ttl_min from email_otps where email = 'new.person@example.test'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].purpose).toBe("registration");
    expect(rows[0].otp_hash).toMatch(/^[0-9a-f]{64}$/); // sha256, never the raw 6 digits
    expect(Number(rows[0].ttl_min)).toBeGreaterThan(8);
    expect(Number(rows[0].ttl_min)).toBeLessThan(11);
  });

  it("[BUG-4] send-otp NEVER returns the code in the API response, even when email delivery fails", async () => {
    const r = await post("send-otp", { body: { email: "leak@example.test" } });
    expect(JSON.stringify(r.json)).not.toMatch(/\b\d{6}\b/);
  });

  it("send-otp rejects an invalid email (400) and an already-registered email (409)", async () => {
    expect((await post("send-otp", { body: { email: "not-an-email" } })).status).toBe(400);
    const u = await createUser();
    expect((await post("send-otp", { body: { email: u.email } })).status).toBe(409);
  });

  it("verify-otp accepts the right code, marks it consumed, and returns a verification token", async () => {
    await seedOtp("v@example.test", "registration", "123456");
    const r = await post("verify-otp", { body: { email: "v@example.test", otp: "123456" } });
    expect(r.status).toBe(200);
    expect(typeof r.json.verificationToken).toBe("string");
    const [row] = await q("select consumed_at from email_otps where email='v@example.test'");
    expect(row.consumed_at).not.toBeNull();
  });

  it("verify-otp rejects a wrong code and an expired code with 400", async () => {
    await seedOtp("w@example.test", "registration", "123456");
    expect((await post("verify-otp", { body: { email: "w@example.test", otp: "654321" } })).status).toBe(400);
    await seedOtp("old@example.test", "registration", "111111", -5);
    expect((await post("verify-otp", { body: { email: "old@example.test", otp: "111111" } })).status).toBe(400);
  });

  it("[BUG-5] a verified OTP cannot be used a second time (replay), using the REAL send-otp flow", async () => {
    // Real flow on purpose: the replay hole lives in the app's in-memory copy of the code,
    // which only exists when the code was created by send-otp (not when a test inserts a row).
    const email = "replay@example.test";
    const code = await requestOtp("send-otp", email);
    const first = await post("verify-otp", { body: { email, otp: code } });
    expect(first.status).toBe(200);
    const second = await post("verify-otp", { body: { email, otp: code } });
    expect(second.status).toBe(400);
  });

  it("[BUG-5] too many wrong guesses lock the code (brute-force protection)", async () => {
    await seedOtp("brute@example.test", "registration", "333333");
    for (let i = 0; i < 10; i++) await post("verify-otp", { body: { email: "brute@example.test", otp: String(100000 + i) } });
    const r = await post("verify-otp", { body: { email: "brute@example.test", otp: "333333" } });
    expect(r.status).not.toBe(200); // after 10 wrong tries even the right code must be refused
  });

  it("register creates the user row, a welcome notification, a bcrypt hash, and a session cookie", async () => {
    const email = "fresh@example.test";
    const r = await post("register", {
      body: { name: "  Fresh Student  ", email: "Fresh@Example.test", password: PASSWORD, verificationToken: await verificationToken(email) },
    });
    expect(r.status).toBe(201);
    expect(r.json.user.email).toBe(email);
    expect(r.json.user).not.toHaveProperty("passwordHash");
    expect(r.setCookie.join(";")).toMatch(/intop_session=/i);

    const [row] = await q("select * from users where email=$1", [email]);
    expect(row.name).toBe("Fresh Student"); // trimmed
    expect(row.role).toBe("user");
    expect(row.onboarding_complete).toBe(false);
    expect(row.password_hash).toMatch(/^\$2[aby]\$12\$/); // bcrypt, cost 12, not plaintext
    expect(row.password_hash).not.toContain(PASSWORD);
    const notes = await q("select title from notifications where user_id=$1", [row.id]);
    expect(notes.map((n) => n.title)).toContain("Welcome to INTOP");
  });

  it("register is refused without a verification token, with another email's token, or with a short password", async () => {
    const base = { name: "Nope Person", email: "nope@example.test", password: PASSWORD };
    expect((await post("register", { body: base })).status).toBe(403);
    const wrong = await verificationToken("someone-else@example.test");
    expect((await post("register", { body: { ...base, verificationToken: wrong } })).status).toBe(403);
    const ok = await verificationToken(base.email);
    expect((await post("register", { body: { ...base, password: "short", verificationToken: ok } })).status).toBe(400);
    expect(await q("select id from users")).toHaveLength(0);
  });
});
