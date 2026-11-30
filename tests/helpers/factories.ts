/* eslint-disable @typescript-eslint/no-explicit-any */
// Helpers that create real rows in the test DB and real sessions through the real login API.
import bcrypt from "bcryptjs";
import { readFileSync } from "node:fs";
import { SignJWT } from "jose";
import { hashOtp } from "@/lib/email";
import { get, post } from "./http";
import { q } from "./db";

export const PASSWORD = "Passw0rd!test";
let counter = 0;

export type TestUser = { id: number; email: string; name: string; password: string; role: string; cookie: string };

/** Insert a user row directly (fast bcrypt cost) and log in through the real API to get a real cookie. */
export async function createUser(over: Partial<{ email: string; name: string; password: string; role: string }> = {}): Promise<TestUser> {
  const n = ++counter;
  const email = (over.email ?? `user${n}-${Date.now()}@example.test`).toLowerCase();
  const name = over.name ?? `Test User ${n}`;
  const password = over.password ?? PASSWORD;
  const role = over.role ?? "user";
  const hash = await bcrypt.hash(password, 4);
  const [row] = await q<{ id: number }>(
    `insert into users (name, email, password_hash, role) values ($1,$2,$3,$4) returning id`,
    [name, email, hash, role],
  );
  const cookie = await loginCookie(email, password);
  return { id: row.id, email, name, password, role, cookie };
}

export const createAdmin = (over: Parameters<typeof createUser>[0] = {}) => createUser({ ...over, role: "admin" });

export async function loginCookie(email: string, password: string): Promise<string> {
  const r = await post("login", { body: { email, password } });
  if (r.status !== 200) throw new Error(`login helper failed for ${email}: HTTP ${r.status} ${r.text}`);
  return r.cookie;
}

const secretKey = () => new TextEncoder().encode(process.env.TEST_AUTH_SECRET);

/** A signed "email verified" token, same format the app issues after OTP verification. */
export function verificationToken(email: string, expires = "15m") {
  return new SignJWT({ purpose: "registration_verified", email: email.toLowerCase() })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(expires)
    .sign(secretKey());
}

/** A session cookie value signed with the test server's secret (or another one to test rejection). */
export function forgeSession(userId: number, opts: { secret?: string; expires?: string | number } = {}) {
  const key = opts.secret ? new TextEncoder().encode(opts.secret) : secretKey();
  return new SignJWT({ userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(opts.expires ?? "14d")
    .sign(key);
}

/** Insert a known OTP (stored hashed, exactly like the app does) so tests can complete the flow. */
export async function seedOtp(email: string, purpose: "registration" | "password_reset", otp: string, minutesFromNow = 10) {
  // The app stores times as "timestamp without time zone" holding UTC. Write UTC explicitly,
  // otherwise the machine's local timezone (IST here) shifts the value by hours.
  await q(`insert into email_otps (email, purpose, otp_hash, expires_at, attempts) values ($1,$2,$3,($4::timestamptz at time zone 'UTC'),0)`, [
    email.toLowerCase(),
    purpose,
    hashOtp(otp),
    new Date(Date.now() + minutesFromNow * 60_000).toISOString(),
  ]);
}

/**
 * Ask the REAL app for an OTP through the real endpoint, then read the code from the email "outbox"
 * the way a user reads their inbox. The API response itself never contains the code (BUG-4).
 */
export async function requestOtp(resource: "send-otp" | "forgot-password", email: string): Promise<string> {
  const outbox = process.env.TEST_EMAIL_OUTBOX!;
  const countBefore = readFileSync(outbox, "utf8").split("\n").filter(Boolean).length;
  const r = await post(resource, { body: { email } });
  if (r.status !== 200) throw new Error(`${resource} failed: HTTP ${r.status} ${r.text}`);
  const mails = readFileSync(outbox, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const mine = mails.slice(countBefore).filter((m) => m.to === email.toLowerCase());
  if (mine.length === 0) throw new Error(`No email was sent to ${email} after calling ${resource}`);
  const m = /\b(\d{6})\b/.exec(mine[mine.length - 1].text);
  if (!m) throw new Error(`No 6-digit code in the email text: ${mine[mine.length - 1].text}`);
  return m[1];
}

/** All emails captured so far (for tests that assert on what was or was not sent). */
export function sentEmails(): { to: string; subject: string; text: string }[] {
  return readFileSync(process.env.TEST_EMAIL_OUTBOX!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

/** Make sure the opportunities are seeded and return them. */
export async function opportunityList(): Promise<any[]> {
  const r = await get("opportunities");
  return r.json.opportunities;
}

export async function firstOpportunityId(): Promise<number> {
  return (await opportunityList())[0].id;
}
