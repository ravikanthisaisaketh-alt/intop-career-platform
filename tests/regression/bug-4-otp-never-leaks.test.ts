import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, requestOtp, sentEmails } from "../helpers/factories";

// REGRESSION for BUG-4: the one-time code used to be returned in the API response (and logged)
// whenever email delivery failed. It must travel by email only.
const outbox = () => process.env.TEST_EMAIL_OUTBOX!;
const serverLog = () => readFileSync("test-results/next-server.log", "utf8");

/** Make email delivery REALLY fail: the capture file becomes a directory, so writing to it throws EISDIR. */
function breakEmailDelivery() {
  rmSync(outbox(), { force: true });
  mkdirSync(outbox());
}
function repairEmailDelivery() {
  rmSync(outbox(), { recursive: true, force: true });
  writeFileSync(outbox(), "");
}

beforeEach(resetDb);
afterEach(repairEmailDelivery);
afterAll(closeDb);

describe("REGRESSION BUG-4: verification codes never appear in responses or logs", () => {
  it("send-otp: when email delivery fails the answer is an honest 503 with no code anywhere", async () => {
    breakEmailDelivery();
    const r = await post("send-otp", { body: { email: "nodelivery@example.test" } });
    expect(r.status).toBe(503);
    expect(r.json.ok).not.toBe(true);
    expect(r.text).not.toMatch(/\d{6}/);
    expect(r.text).not.toMatch(/Code:/i);
    await new Promise((res) => setTimeout(res, 300));
    const log = serverLog();
    expect(log).toMatch(/"event":"email_send_failed","flow":"send-otp"/); // failure is logged...
    expect(log).not.toMatch(/INTOP (Verification|Password Reset) OTP/); // ...but without the code
    expect(log).not.toContain("nodelivery@example.test"); // and without the recipient address
  });

  it("forgot-password: a failed delivery looks exactly like an unknown email (same status, same message)", async () => {
    const u = await createUser();
    breakEmailDelivery();
    const known = await post("forgot-password", { body: { email: u.email } });
    const unknown = await post("forgot-password", { body: { email: "nobody-at-all@example.test" } });
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.json).toEqual(unknown.json);
    expect(known.text).not.toMatch(/\d{6}/);
  });

  it("when delivery works: the code is in the EMAIL, not in the API response and not in the server log", async () => {
    const email = "delivered@example.test";
    const code = await requestOtp("send-otp", email); // reads the code from the captured email
    expect(code).toMatch(/^\d{6}$/);
    expect(sentEmails().some((m) => m.to === email && m.text.includes(code))).toBe(true);
    const again = await post("send-otp", { body: { email: "second@example.test" } });
    expect(again.text).not.toMatch(/\d{6}/);
    await new Promise((res) => setTimeout(res, 300));
    expect(serverLog()).not.toContain(code);
  });

  it("the stored code is still only a hash (sha256) in the database", async () => {
    const email = "hashed@example.test";
    const code = await requestOtp("send-otp", email);
    const rows = await q("select otp_hash from email_otps where email=$1", [email]);
    expect(rows).toHaveLength(1);
    expect(rows[0].otp_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0].otp_hash).not.toContain(code);
  });
});
