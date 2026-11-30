import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, loginCookie, requestOtp, seedOtp, sentEmails } from "../helpers/factories";

// REGRESSION for BUG-5: one-time codes and reset tokens must be single-use, short-lived and attempt-limited,
// including under CONCURRENT requests (the way a real attacker sends them).
beforeEach(resetDb);
afterAll(closeDb);

const wrongGuesses = (n: number, notThis: string) =>
  Array.from({ length: n }, (_, i) => String((Number(notThis) + 1 + i) % 1_000_000).padStart(6, "0"));

describe("REGRESSION BUG-5: attempts are limited", () => {
  it("5 wrong guesses burn the code: even the correct code is refused afterwards, and the DB shows it", async () => {
    const email = "burn@example.test";
    await seedOtp(email, "registration", "424242");
    for (const g of wrongGuesses(5, "424242")) {
      expect((await post("verify-otp", { body: { email, otp: g } })).status).toBe(400);
    }
    const right = await post("verify-otp", { body: { email, otp: "424242" } });
    expect(right.status).not.toBe(200);
    expect(right.json.verificationToken).toBeUndefined();
    const [row] = await q("select attempts, consumed_at from email_otps where email=$1", [email]);
    expect(row.attempts).toBe(5);
    expect(row.consumed_at).not.toBeNull();
  });

  it("30 guesses fired at the SAME moment still cost at most 5 attempts, and none can succeed once the limit is hit", async () => {
    const email = "parallel@example.test";
    await seedOtp(email, "registration", "424242");
    const results = await Promise.all(wrongGuesses(30, "424242").map((g) => post("verify-otp", { body: { email, otp: g } })));
    expect(results.every((r) => r.status !== 200)).toBe(true);
    const [row] = await q("select attempts from email_otps where email=$1", [email]);
    expect(row.attempts).toBeLessThanOrEqual(5); // atomic counter: parallelism cannot exceed the limit
    expect((await post("verify-otp", { body: { email, otp: "424242" } })).status).not.toBe(200);
  });

  it("the same limit protects the password-reset code", async () => {
    const u = await createUser();
    await seedOtp(u.email, "password_reset", "313131");
    for (const g of wrongGuesses(5, "313131")) await post("verify-reset-otp", { body: { email: u.email, otp: g } });
    const r = await post("verify-reset-otp", { body: { email: u.email, otp: "313131" } });
    expect(r.status).not.toBe(200);
    expect(r.json.resetToken).toBeUndefined();
  });

  it("malformed guesses (letters, too short, huge, objects) are refused cleanly and never crash", async () => {
    const email = "weird@example.test";
    await seedOtp(email, "registration", "424242");
    for (const otp of ["abcdef", "123", "9".repeat(5000), "12 3456", "١٢٣٤٥٦", { $gt: "" }, ["424242"]]) {
      const r = await post("verify-otp", { body: { email, otp } });
      expect(r.status, JSON.stringify(otp).slice(0, 30)).toBe(400);
    }
    expect((await post("verify-otp", { body: { email, otp: "424242" } })).status).toBe(200); // malformed guesses cost nothing
  });
});

describe("REGRESSION BUG-5: codes and tokens are single-use, even at the same instant", () => {
  it("the correct code, sent twice at once, succeeds exactly once", async () => {
    const email = "once@example.test";
    await seedOtp(email, "registration", "424242");
    const [a, b] = await Promise.all([post("verify-otp", { body: { email, otp: "424242" } }), post("verify-otp", { body: { email, otp: "424242" } })]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
  });

  it("a reset token, spent twice at once, changes the password exactly once", async () => {
    const u = await createUser();
    await seedOtp(u.email, "password_reset", "313131");
    const { json } = await post("verify-reset-otp", { body: { email: u.email, otp: "313131" } });
    const [a, b] = await Promise.all([
      post("reset-password", { body: { resetToken: json.resetToken, password: "FirstWinner99" } }),
      post("reset-password", { body: { resetToken: json.resetToken, password: "SecondLoser99" } }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 403]);
    const winner = a.status === 200 ? "FirstWinner99" : "SecondLoser99";
    const loser = a.status === 200 ? "SecondLoser99" : "FirstWinner99";
    expect(await loginCookie(u.email, winner)).toContain("intop_session=");
    expect((await post("login", { body: { email: u.email, password: loser } })).status).toBe(401);
    expect((await q("select used_at from password_reset_tokens where user_id=$1", [u.id]))[0].used_at).not.toBeNull();
  });

  it("an expired reset token is refused and the password is untouched", async () => {
    const u = await createUser();
    await seedOtp(u.email, "password_reset", "313131");
    const { json } = await post("verify-reset-otp", { body: { email: u.email, otp: "313131" } });
    await q("update password_reset_tokens set expires_at = (now() at time zone 'UTC') - interval '1 minute' where user_id=$1", [u.id]);
    const before = (await q("select password_hash from users where id=$1", [u.id]))[0].password_hash;
    expect((await post("reset-password", { body: { resetToken: json.resetToken, password: "TooLate12345" } })).status).toBe(403);
    expect((await q("select password_hash from users where id=$1", [u.id]))[0].password_hash).toBe(before);
  });

  it("a short new password is refused WITHOUT spending the token (the user can retry)", async () => {
    const u = await createUser();
    await seedOtp(u.email, "password_reset", "313131");
    const { json } = await post("verify-reset-otp", { body: { email: u.email, otp: "313131" } });
    expect((await post("reset-password", { body: { resetToken: json.resetToken, password: "short" } })).status).toBe(400);
    expect((await post("reset-password", { body: { resetToken: json.resetToken, password: "LongEnough123" } })).status).toBe(200);
  });

  it("asking for a new code makes the previous code useless", async () => {
    const email = "newer@example.test";
    await seedOtp(email, "registration", "111111");
    // an old row older than the cooldown, so the next request is allowed
    await q("update email_otps set created_at = (now() at time zone 'UTC') - interval '5 minutes' where email=$1", [email]);
    const fresh = await requestOtp("send-otp", email);
    expect((await post("verify-otp", { body: { email, otp: "111111" } })).status).toBe(400); // old one dead
    expect((await post("verify-otp", { body: { email, otp: fresh } })).status).toBe(200);
  });
});

describe("REGRESSION BUG-5: code requests are rate-limited (no email-bombing, no guess farming)", () => {
  it("a second code within a minute is refused with 429 and Retry-After; no second email is sent", async () => {
    const email = "bomb@example.test";
    await requestOtp("send-otp", email);
    const again = await post("send-otp", { body: { email } });
    expect(again.status).toBe(429);
    expect(again.headers.get("retry-after")).toBe("60");
    expect(sentEmails().filter((m) => m.to === email)).toHaveLength(1);
  });

  it("at most 5 codes per hour per email", async () => {
    const email = "hourly@example.test";
    for (let i = 0; i < 5; i++) {
      await q(`insert into email_otps (email, purpose, otp_hash, expires_at, attempts, created_at, consumed_at)
               values ($1,'registration',$2,(now() at time zone 'UTC') + interval '10 minutes',0,(now() at time zone 'UTC') - interval '5 minutes', now())`, [email, "a".repeat(64)]);
    }
    const r = await post("send-otp", { body: { email } });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("3600");
  });

  it("forgot-password: throttled, known and unknown emails all get the identical answer, and only one email goes out", async () => {
    const u = await createUser();
    const first = await post("forgot-password", { body: { email: u.email } });
    const second = await post("forgot-password", { body: { email: u.email } }); // inside the cooldown
    const unknown = await post("forgot-password", { body: { email: "ghost@example.test" } });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(second.json).toEqual(first.json);
    expect(unknown.json).toEqual(first.json);
    expect(sentEmails().filter((m) => m.to === u.email)).toHaveLength(1);
    expect(sentEmails().filter((m) => m.to === "ghost@example.test")).toHaveLength(0);
  });

  it("a failed delivery does not use up the user's allowance (they can retry immediately)", async () => {
    const email = "retry@example.test";
    const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const outbox = process.env.TEST_EMAIL_OUTBOX!;
    rmSync(outbox, { force: true });
    mkdirSync(outbox); // delivery now fails
    expect((await post("send-otp", { body: { email } })).status).toBe(503);
    rmSync(outbox, { recursive: true, force: true });
    writeFileSync(outbox, ""); // delivery works again
    expect((await post("send-otp", { body: { email } })).status).toBe(200); // not 429
    expect(await q("select id from email_otps where email=$1", [email])).toHaveLength(1);
  });
});
