/* eslint-disable @typescript-eslint/no-explicit-any */
// Helpers that create real rows in the test DB and real sessions through the real login API.
import bcrypt from "bcryptjs";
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
  await q(`insert into email_otps (email, purpose, otp_hash, expires_at, attempts) values ($1,$2,$3,$4,0)`, [
    email.toLowerCase(),
    purpose,
    hashOtp(otp),
    new Date(Date.now() + minutesFromNow * 60_000),
  ]);
}

/** Make sure the opportunities are seeded and return them. */
export async function opportunityList(): Promise<any[]> {
  const r = await get("opportunities");
  return r.json.opportunities;
}

export async function firstOpportunityId(): Promise<number> {
  return (await opportunityList())[0].id;
}
