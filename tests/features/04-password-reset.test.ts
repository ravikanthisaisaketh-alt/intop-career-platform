import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, loginCookie, requestOtp, seedOtp } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

async function getResetToken(email: string, otp = "424242") {
  await seedOtp(email, "password_reset", otp);
  const r = await post("verify-reset-otp", { body: { email, otp } });
  return r;
}

describe("FEATURE: forgot / reset password", () => {
  it("forgot-password stores a hashed reset code for an existing account", async () => {
    const u = await createUser();
    const r = await post("forgot-password", { body: { email: u.email } });
    expect(r.status).toBe(200);
    const rows = await q("select * from email_otps where email=$1 and purpose='password_reset'", [u.email]);
    expect(rows).toHaveLength(1);
    expect(rows[0].otp_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("[BUG-4] forgot-password never returns the code and answers identically for known and unknown emails", async () => {
    const u = await createUser();
    const known = await post("forgot-password", { body: { email: u.email } });
    const unknown = await post("forgot-password", { body: { email: "nobody@example.test" } });
    expect(JSON.stringify(known.json)).not.toMatch(/\b\d{6}\b/);
    expect(known.json.message).toBe(unknown.json.message);
  });

  it("verify-reset-otp rejects a wrong code (400) and accepts the right one with a one-time reset token", async () => {
    const u = await createUser();
    await seedOtp(u.email, "password_reset", "424242");
    expect((await post("verify-reset-otp", { body: { email: u.email, otp: "000000" } })).status).toBe(400);
    const ok = await post("verify-reset-otp", { body: { email: u.email, otp: "424242" } });
    expect(ok.status).toBe(200);
    expect(ok.json.resetToken).toMatch(/^[0-9a-f]{64}$/);
    const rows = await q("select * from password_reset_tokens where user_id=$1", [u.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toBe(ok.json.resetToken); // stored hashed
  });

  it("reset-password changes the password in the DB: new works, old fails, token can't be reused", async () => {
    const u = await createUser();
    const { json } = await getResetToken(u.email);
    const before = (await q("select password_hash from users where id=$1", [u.id]))[0].password_hash;

    const r = await post("reset-password", { body: { resetToken: json.resetToken, password: "BrandNewPass9" } });
    expect(r.status).toBe(200);
    const after = (await q("select password_hash from users where id=$1", [u.id]))[0].password_hash;
    expect(after).not.toBe(before);

    expect((await post("login", { body: { email: u.email, password: u.password } })).status).toBe(401);
    expect(await loginCookie(u.email, "BrandNewPass9")).toContain("intop_session=");

    const again = await post("reset-password", { body: { resetToken: json.resetToken, password: "AnotherPass77" } });
    expect(again.status).toBe(403);
  });

  it("reset-password refuses a missing/unknown token and a too-short password", async () => {
    const u = await createUser();
    expect((await post("reset-password", { body: { password: "LongEnough1" } })).status).toBe(403);
    expect((await post("reset-password", { body: { resetToken: "f".repeat(64), password: "LongEnough1" } })).status).toBe(403);
    const { json } = await getResetToken(u.email);
    expect((await post("reset-password", { body: { resetToken: json.resetToken, password: "short" } })).status).toBe(400);
  });

  it("[BUG-5] a reset OTP cannot be replayed after it was used (real forgot-password flow)", async () => {
    const u = await createUser();
    const code = await requestOtp("forgot-password", u.email);
    expect((await post("verify-reset-otp", { body: { email: u.email, otp: code } })).status).toBe(200);
    expect((await post("verify-reset-otp", { body: { email: u.email, otp: code } })).status).toBe(400);
  });
});
