import { NextRequest } from 'next/server';
import { db } from '@/db';
import { users, opportunities, savedOpportunities, applications, notifications, emailOtps, passwordResetTokens, APPLICATION_STATUSES } from '@/db/schema';
import { and, eq, desc, ilike, or, gt, lt, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { createSession, getUser, publicUser, errorResponse, authSecret, MAX_DB_ID } from '@/lib/auth';
import { ensureSeeded, matchOpportunity } from '@/lib/opportunities';
import { generateOtp, hashOtp, generateResetToken, hashResetToken, sendEmail, renderRegistrationOtpEmail, renderPasswordResetOtpEmail } from '@/lib/email';
import { hashPassword, verifyPassword, dummyPasswordHash } from '@/lib/password';
import { runChat, streamChat, getChatHistory, clearChatHistory, type ChatStream } from '@/lib/ai/chat';
import { encodeEvent } from '@/lib/sse';
import { AiError, ChatError, AI_HTTP } from '@/lib/ai/errors';
import { like } from '@/lib/sql';
import { cookies } from 'next/headers';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, SignJWT } from 'jose';
export const dynamic = 'force-dynamic';
// Hosts that cap serverless functions (e.g. Vercel) need to know a request may run up to 60 s: a chat answer that waits for a slow
// model (per-attempt timeout 15 s, up to 3 attempts, plus streaming) must not be cut off mid-sentence. Ignored when self-hosting.
export const maxDuration = 60;
// ---- Honest failures: never report success when the database said no (BUG-3) ----
class InputError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}
// Postgres cannot store a NUL character (\u0000) in text. Reject it up front with a clear 400
// instead of letting the database fail later.
const hasNul = (v: unknown, depth = 0): boolean => {
  if (depth > 20) return true; // absurdly deep JSON is not a real request
  if (typeof v === 'string') return v.includes('\u0000');
  if (Array.isArray(v)) return v.some(x => hasNul(x, depth + 1));
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => k.includes('\u0000') || hasNul(x, depth + 1));
  return false;
};
// Accept only real strings from the request body (String(["x"]) would silently turn arrays/objects into text).
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
// Largest request body we will read. Ordinary requests are tiny (a profile, a question, a login), so 64 KB is generous.
// Only the resume upload (a 5 MB file sent as base64, about 6.7 MB) gets more, with headroom so oversize files reach the route's own clear error. Checked from the Content-Length header
// first, and again while reading, so a client that sends chunks without a length cannot slip past.
const MAX_BODY_BYTES = 64 * 1024;
const MAX_UPLOAD_BODY_BYTES = 12 * 1024 * 1024; // above the resume route's own 5 MB-file check (which answers 400); this only stops absurd bodies
async function readLimited(req: NextRequest, limit: number): Promise<string> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) throw new InputError('Request body is too large.', 413);
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) { await reader.cancel().catch(() => undefined); throw new InputError('Request body is too large.', 413); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const body = async (req: NextRequest, limit = MAX_BODY_BYTES): Promise<Record<string, any>> => {
  let data: unknown;
  try { data = JSON.parse(await readLimited(req, limit)); } catch (err) { if (err instanceof InputError) throw err; return {}; } // unreadable JSON counts as an empty body, as before
  if (hasNul(data)) throw new InputError('Request contains invalid characters.');
  return (data && typeof data === 'object' && !Array.isArray(data) ? data : {}) as Record<string, any>;
};
type PgLike = { code?: string; message?: string; cause?: unknown; name?: string };
// Turns any unexpected error into an honest HTTP answer and logs the real cause.
function failure(req: NextRequest, err: unknown) {
  if (err instanceof InputError) return errorResponse(err.message, err.status);
  if (err instanceof ChatError) {
    const res = errorResponse(err.message, err.status);
    if (err.retryAfter) res.headers.set('Retry-After', String(err.retryAfter));
    return res;
  }
  if (err instanceof AiError) {
    // Provider details were already logged by the chat flow; the user only gets the safe message for this kind of failure.
    const http = AI_HTTP[err.kind];
    const res = errorResponse(http.message, http.status);
    if (http.retryAfter) res.headers.set('Retry-After', String(http.retryAfter));
    return res;
  }
  // Drizzle wraps the driver error; the real Postgres error (with its SQLSTATE code) is in .cause.
  const wrapped = err as PgLike;
  const root = (wrapped?.cause ?? err) as PgLike;
  const code = String(root?.code ?? '');
  let status = 500;
  let message = 'Something went wrong. Please try again.';
  if (code === '23505') { status = 409; message = 'This record already exists.'; }
  else if (code === '23503') { status = 409; message = 'A related record no longer exists.'; }
  else if (['22021', '22P05', '22P02', '22001', '22003', '22007', '22008'].includes(code)) { status = 400; message = 'Some of the submitted values are not valid.'; }
  else if (/^(08|53|57)/.test(code) || ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EPIPE'].includes(code) || /timeout|terminated|ECONN/i.test(String(root?.message ?? ''))) { status = 503; message = 'The service is temporarily unavailable. Please try again shortly.'; }
  // Log the cause only. A raw Drizzle message contains the SQL parameters (names, password hashes), so never log that.
  const safeMessage = wrapped?.name === 'DrizzleQueryError' && !wrapped.cause ? 'database query failed' : String(root?.message ?? 'unknown error');
  console.error(JSON.stringify({ level: 'error', event: 'api_error', method: req.method, path: req.nextUrl.pathname, resource: req.nextUrl.searchParams.get('resource'), status, code: code || undefined, error: safeMessage.slice(0, 200) }));
  const res = errorResponse(message, status);
  if (status === 503) res.headers.set('Retry-After', '5');
  return res;
}
// Email delivery failed. Log what went wrong, never the one-time code and never the recipient (BUG-4).
const logEmailFailure = (flow: string, err: unknown) => {
  const e = err as { code?: string; name?: string; message?: string };
  console.error(JSON.stringify({ level: 'error', event: 'email_send_failed', flow, code: e?.code ?? e?.name ?? 'unknown', error: String(e?.message ?? '').slice(0, 150) }));
};
// ---- One-time codes (OTP): short-lived, single-use, attempt-limited, DB is the only source of truth (BUG-5) ----
const OTP_TTL_MS = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS = 5;          // wrong guesses allowed per code, then the code is burned
const OTP_COOLDOWN_MS = 60 * 1000;   // minimum gap between two codes for the same email + purpose
const MAX_OTPS_PER_HOUR = 5;         // codes per email + purpose per hour (stops email-bombing / guess farming)
const RESET_TOKEN_TTL_MS = 15 * 60 * 1000;
type OtpPurpose = 'registration' | 'password_reset';
const sameHash = (a: string, b: string) => {
  const x = Buffer.from(a, 'hex'), y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y); // constant-time compare
};
// Is this email asking for codes too fast?
async function otpThrottle(email: string, purpose: OtpPurpose): Promise<'ok' | 'wait' | 'limit'> {
  const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
  const recent = await db.select({ createdAt: emailOtps.createdAt }).from(emailOtps)
    .where(and(eq(emailOtps.email, email), eq(emailOtps.purpose, purpose), gt(emailOtps.createdAt, hourAgo)))
    .orderBy(desc(emailOtps.createdAt));
  if (recent.length >= MAX_OTPS_PER_HOUR) return 'limit';
  if (recent[0] && Date.now() - recent[0].createdAt.getTime() < OTP_COOLDOWN_MS) return 'wait';
  return 'ok';
}
const throttledResponse = (why: 'wait' | 'limit') => {
  const res = errorResponse(why === 'wait' ? 'Please wait a minute before requesting another code.' : 'Too many codes requested. Please try again in an hour.', 429);
  res.headers.set('Retry-After', why === 'wait' ? '60' : '3600');
  return res;
};
// Create a new code. Older unused codes for the same email + purpose stop working.
async function issueOtp(email: string, purpose: OtpPurpose) {
  const otp = generateOtp();
  const [row] = await db.transaction(async (tx) => {
    await tx.update(emailOtps).set({ consumedAt: new Date() }).where(and(eq(emailOtps.email, email), eq(emailOtps.purpose, purpose), isNull(emailOtps.consumedAt)));
    // createdAt is set from JS (UTC) on purpose: the column default uses the database's local timezone.
    return tx.insert(emailOtps).values({ email, purpose, otpHash: hashOtp(otp), expiresAt: new Date(Date.now() + OTP_TTL_MS), createdAt: new Date(), attempts: 0 }).returning({ id: emailOtps.id });
  });
  return { otp, id: row.id };
}
// Check a guess. 'ok' only once per code, ever, even if two requests arrive at the same instant.
async function checkOtp(email: string, purpose: OtpPurpose, code: string): Promise<'ok' | 'invalid' | 'locked'> {
  if (!/^\d{6}$/.test(code)) return 'invalid';
  const [record] = await db.select().from(emailOtps)
    .where(and(eq(emailOtps.email, email), eq(emailOtps.purpose, purpose), isNull(emailOtps.consumedAt)))
    .orderBy(desc(emailOtps.createdAt)).limit(1);
  if (!record || new Date() > record.expiresAt) return 'invalid';
  // Take one attempt atomically BEFORE comparing, so parallel guesses cannot exceed the limit.
  const [taken] = await db.update(emailOtps).set({ attempts: sql`${emailOtps.attempts} + 1` })
    .where(and(eq(emailOtps.id, record.id), isNull(emailOtps.consumedAt), lt(emailOtps.attempts, MAX_OTP_ATTEMPTS)))
    .returning({ attempts: emailOtps.attempts });
  if (!taken) return 'locked';
  if (!sameHash(hashOtp(code), record.otpHash)) {
    if (taken.attempts >= MAX_OTP_ATTEMPTS) await db.update(emailOtps).set({ consumedAt: new Date() }).where(eq(emailOtps.id, record.id)); // burn it
    return 'invalid';
  }
  // Correct code: flip "unused" to "used". Only ONE concurrent request can win this update.
  const [won] = await db.update(emailOtps).set({ consumedAt: new Date() }).where(and(eq(emailOtps.id, record.id), isNull(emailOtps.consumedAt))).returning({ id: emailOtps.id });
  return won ? 'ok' : 'invalid';
}
// Turn a chat stream into a live HTTP response. If the browser goes away (tab closed, Stop pressed) the stream is cancelled:
// the provider request is aborted and the "one question at a time" lock is released.
function sseResponse(chat: ChatStream): Response {
  const encoder = new TextEncoder();
  const events = chat.events[Symbol.asyncIterator]();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await events.next();
        if (done) controller.close();
        else controller.enqueue(encoder.encode(encodeEvent(value)));
      } catch {
        controller.close(); // events() never throws (it reports errors as events); this is only a last safety net
        chat.close();
      }
    },
    async cancel() {
      await events.return?.(undefined);
      chat.close();
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } });
}
const guarded = (fn: (req: NextRequest) => Promise<Response>) => async (req: NextRequest): Promise<Response> => {
  try { return await fn(req); } catch (err) { return failure(req, err); }
};
const params = (req: NextRequest) => {
  const p = new URLSearchParams(req.nextUrl.searchParams);
  const parts = req.nextUrl.pathname.split('/').filter(Boolean);
  if (!p.has('resource') && parts[0] === 'api' && parts[1] !== 'platform') {
    p.set('resource', parts[1] === 'auth' ? (parts[2] === 'google' && parts[3] === 'callback' ? 'google-callback' : parts[2] || '') : parts[1]);
    if (parts[1] !== 'auth' && parts[2]) p.set('id', parts[2]);
  }
  return p;
};
const validId = (v: string | null | undefined) => { const n = Number(v); return Number.isInteger(n) && n > 0 && n <= MAX_DB_ID ? n : 0; };
const accountSchema = z.object({ name: z.string().trim().min(2).max(100), email: z.email().max(200), password: z.string().min(8).max(100) });
// http(s) only: a "javascript:" or "data:" link would run script when someone clicks "Apply" (BUG-8).
const httpUrl = z.url().max(2000).refine((u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } }, 'Only http(s) links are allowed');
const opportunityFields = z.object({
  title: z.string().trim().min(3).max(200), company: z.string().trim().min(2).max(200), type: z.string().trim().min(2).max(50),
  description: z.string().trim().min(10).max(5000), location: z.string().trim().min(2).max(200), mode: z.string().trim().min(2).max(50),
  salary: z.string().trim().min(1).max(100), skills: z.array(z.string().trim().min(1).max(50)).max(30), experience: z.string().trim().max(100),
  deadline: z.coerce.date(), applicationUrl: httpUrl, source: z.string().trim().max(200),
  responsibilities: z.string().max(5000), requirements: z.string().max(5000), eligibility: z.string().max(5000),
  verified: z.boolean(), featured: z.boolean(),
});
// CREATE fills in defaults for the optional fields. UPDATE must not: a default would silently overwrite stored data (BUG-6).
const opportunityCreateSchema = opportunityFields.extend({
  skills: opportunityFields.shape.skills.default([]), experience: opportunityFields.shape.experience.default('Fresher'),
  source: opportunityFields.shape.source.default('Company careers'), responsibilities: opportunityFields.shape.responsibilities.default(''),
  requirements: opportunityFields.shape.requirements.default(''), eligibility: opportunityFields.shape.eligibility.default(''),
  verified: opportunityFields.shape.verified.default(true), featured: opportunityFields.shape.featured.default(false),
});
const opportunityUpdateSchema = opportunityFields.partial();
const statuses: readonly string[] = APPLICATION_STATUSES;
const publicOrigin = (req: NextRequest) => process.env.APP_URL?.replace(/\/$/, '') || `${req.headers.get('x-forwarded-proto') || (process.env.NODE_ENV === 'production' ? 'https' : 'http')}://${req.headers.get('x-forwarded-host') || req.headers.get('host') || req.nextUrl.host}`;
async function handleGet(req: NextRequest) {
  const p = params(req), root = p.get('resource'), id = p.get('id');
  if (root === 'google') {
    if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return Response.redirect(new URL('/?authError=Google%20sign-in%20is%20not%20configured%20on%20this%20deployment', publicOrigin(req)));
    const state = randomBytes(24).toString('hex');
    (await cookies()).set('intop_oauth_state', state, { httpOnly:true, secure:process.env.NODE_ENV==='production', sameSite:'lax', maxAge:600, path:'/' });
    const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    auth.searchParams.set('client_id', process.env.GOOGLE_CLIENT_ID);
    auth.searchParams.set('redirect_uri', `${publicOrigin(req)}/api/auth/google/callback`);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('scope', 'openid email profile');
    auth.searchParams.set('state', state);
    auth.searchParams.set('prompt', 'select_account');
    return Response.redirect(auth);
  }
  if (root === 'google-callback') {
    const jar = await cookies();
    const state = jar.get('intop_oauth_state')?.value;
    jar.delete('intop_oauth_state');
    const fail = () => Response.redirect(new URL('/?authError=Google%20sign-in%20could%20not%20be%20completed', publicOrigin(req)));
    if (!state || state !== p.get('state') || !p.get('code') || !process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET) return fail();
    try {
      const response = await fetch('https://oauth2.googleapis.com/token', { method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'}, body:new URLSearchParams({code:p.get('code')!,client_id:process.env.GOOGLE_CLIENT_ID,client_secret:process.env.GOOGLE_CLIENT_SECRET,redirect_uri:`${publicOrigin(req)}/api/auth/google/callback`,grant_type:'authorization_code'}) });
      if (!response.ok) return fail();
      const tokens = await response.json();
      const jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
      const { payload } = await jwtVerify(tokens.id_token, jwks, { audience:process.env.GOOGLE_CLIENT_ID, issuer:['https://accounts.google.com','accounts.google.com'] });
      if (payload.email_verified !== true || typeof payload.email !== 'string') return fail();
      const email = payload.email.toLowerCase();
      let [account] = await db.select().from(users).where(eq(users.email, email)).limit(1);
      if (!account) {
        [account] = await db.insert(users).values({name:typeof payload.name==='string'?payload.name:email.split('@')[0], email, passwordHash:await hashPassword(randomBytes(32).toString('hex'))}).returning();
        await db.insert(notifications).values({userId:account.id,title:'Welcome to INTOP',message:'Complete your profile to discover opportunities that match your ambitions.'});
      }
      await createSession(account.id);
      return Response.redirect(new URL('/', publicOrigin(req)));
    } catch { return fail(); }
  }
  const user = await getUser();
  if (root === 'me') return Response.json({ user: user ? publicUser(user) : null, googleEnabled:!!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) });
  if (root === 'opportunities') {
    await ensureSeeded();
    if (id) {
      const [item] = await db.select().from(opportunities).where(eq(opportunities.id, validId(id))).limit(1);
      return item ? Response.json({ opportunity: item, match: matchOpportunity(item, user) }) : errorResponse('Opportunity not found', 404);
    }
    const search = p.get('search')?.trim().slice(0, 100), type = p.get('type'), location = p.get('location'), mode = p.get('mode');
    const filters = [];
    if (type && type !== 'All') filters.push(eq(opportunities.type, type));
    if (location && location !== 'All') filters.push(ilike(opportunities.location, like(location)));
    if (mode && mode !== 'All') filters.push(eq(opportunities.mode, mode));
    const textMatch = search ? or(ilike(opportunities.title, like(search)), ilike(opportunities.company, like(search)), ilike(opportunities.location, like(search)), ilike(opportunities.description, like(search)))! : undefined;
    const conds = textMatch ? [textMatch, ...filters] : filters;
    const order = [desc(opportunities.featured), desc(opportunities.createdAt)] as const;
    const rows = await db.select().from(opportunities).where(conds.length ? and(...conds) : undefined).orderBy(...order);
    // Nothing matched the text fields: look in the skills lists instead. The type/mode/location filters STILL apply
    // (this fallback used to read every listing and ignore them, so "Internship + python" returned Jobs too: BUG-14).
    const filtered = search && rows.length === 0
      ? await db.select().from(opportunities).where(and(sql`array_to_string(${opportunities.skills}, ' ') ilike ${like(search)}`, ...filters)).orderBy(...order)
      : rows;
    return Response.json({ opportunities: filtered.map(o => ({ ...o, match: matchOpportunity(o, user) })) });
  }
  if (!user) return errorResponse('Please sign in to continue', 401);
  if (root === 'profile') return Response.json({ user: publicUser(user) });
  if (root === 'saved') {
    const rows = await db.select({ id:savedOpportunities.id, opportunityId:savedOpportunities.opportunityId, notes:savedOpportunities.notes, createdAt:savedOpportunities.createdAt, opportunity:opportunities }).from(savedOpportunities).innerJoin(opportunities, eq(savedOpportunities.opportunityId, opportunities.id)).where(eq(savedOpportunities.userId, user.id)).orderBy(desc(savedOpportunities.createdAt));
    return Response.json({ saved: rows });
  }
  if (root === 'applications') {
    const rows = await db.select({ id:applications.id, opportunityId:applications.opportunityId, status:applications.status, notes:applications.notes, appliedAt:applications.appliedAt, opportunity:opportunities }).from(applications).innerJoin(opportunities, eq(applications.opportunityId, opportunities.id)).where(eq(applications.userId, user.id)).orderBy(desc(applications.appliedAt));
    return Response.json({ applications: rows });
  }
  if (root === 'notifications') {
    return Response.json({ notifications: await db.select().from(notifications).where(eq(notifications.userId, user.id)).orderBy(desc(notifications.createdAt)) });
  }
  if (root === 'assistant') return Response.json({ messages: await getChatHistory(user.id) });
  if (root === 'admin') {
    if (user.role !== 'admin') return errorResponse('Administrator access required', 403);
    const [people, items, apps] = await Promise.all([db.select().from(users), db.select().from(opportunities), db.select().from(applications)]);
    return Response.json({ users: people.map(publicUser), opportunities: items, applications: apps });
  }
  return errorResponse('Not found', 404);
}
async function handlePost(req: NextRequest) {
  const root = params(req).get('resource'), data = await body(req, params(req).get('resource') === 'resume' ? MAX_UPLOAD_BODY_BYTES : MAX_BODY_BYTES);
  // 1. Send OTP for Registration
  if (root === 'send-otp' || root === 'register-send-otp') {
    const emailRaw = str(data.email).trim().toLowerCase();
    const emailParsed = z.email().max(200).safeParse(emailRaw);
    if (!emailParsed.success) return errorResponse('Please enter a valid email address.');
    const email = emailParsed.data;

    const [existing] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    if (existing) return errorResponse('An account with this email already exists. Please log in.', 409);

    const throttle = await otpThrottle(email, 'registration');
    if (throttle !== 'ok') return throttledResponse(throttle);

    const { otp, id } = await issueOtp(email, 'registration');
    // The code is delivered ONLY by email: never returned in the response, never logged (BUG-4).
    try {
      const emailContent = renderRegistrationOtpEmail(otp);
      await sendEmail({ to: email, subject: emailContent.subject, html: emailContent.html, text: emailContent.text });
    } catch (err) {
      await db.delete(emailOtps).where(eq(emailOtps.id, id)); // nobody received it, so it must not count against the user
      logEmailFailure('send-otp', err);
      return errorResponse('We could not send the verification email right now. Please try again in a few minutes.', 503);
    }
    return Response.json({ ok: true, message: 'Verification code sent to your email.' });
  }

  // 2. Verify OTP for Registration
  if (root === 'verify-otp' || root === 'register-verify-otp') {
    const emailRaw = str(data.email).trim().toLowerCase();
    const otpRaw = str(data.otp).trim();
    if (!emailRaw || !otpRaw) return errorResponse('Email and OTP are required.');

    const outcome = await checkOtp(emailRaw, 'registration', otpRaw);
    if (outcome === 'locked') return errorResponse('Too many incorrect attempts. Please request a new code.', 429);
    if (outcome !== 'ok') return errorResponse('Invalid or expired verification code. Please check the code and try again.', 400);

    const regSecret = authSecret();
    const verificationToken = await new SignJWT({ email: emailRaw, purpose: 'registration_verified' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(regSecret);

    return Response.json({ ok: true, verificationToken, message: 'Email verified successfully.' });
  }

  // 3. Register user (requires verified OTP token)
  if (root === 'register') {
    const parsed = accountSchema.safeParse(data);
    if (!parsed.success) return errorResponse('Enter a valid name, email and password (at least 8 characters).');
    const email = parsed.data.email.toLowerCase();

    const token = String(data.verificationToken || '');
    if (!token) return errorResponse('Please verify your email address with OTP before creating an account.', 403);

    const regSecret = authSecret();
    try {
      const { payload } = await jwtVerify(token, regSecret);
      if (payload.purpose !== 'registration_verified' || String(payload.email).toLowerCase() !== email) {
        return errorResponse('Invalid verification token. Please verify your email again.', 403);
      }
    } catch {
      return errorResponse('Verification expired or invalid. Please verify your email again.', 403);
    }

    const passwordHash = await hashPassword(parsed.data.password);
    const createdUser = await db.transaction(async (tx) => {
      const [existing] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
      if (existing) throw new InputError('An account with this email already exists', 409);
      const [user] = await tx.insert(users).values({ name: parsed.data.name, email, passwordHash }).returning();
      await tx.insert(notifications).values({
        userId: user.id,
        title: 'Welcome to INTOP',
        message: 'Your next chapter starts here. Complete your profile to unlock better matches.',
      });
      return user;
    });
    // A concurrent duplicate sign-up loses at the UNIQUE(email) constraint -> 23505 -> honest 409 via failure().
    await createSession(createdUser.id);
    return Response.json({ user: publicUser(createdUser) }, { status: 201 });
  }

  // 4. Forgot Password - Send OTP
  if (root === 'forgot-password') {
    const emailRaw = str(data.email).trim().toLowerCase();
    const emailParsed = z.email().max(200).safeParse(emailRaw);
    if (!emailParsed.success) return errorResponse('Please enter a valid email address.');
    const email = emailParsed.data;

    const [userFound] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
    // Unknown emails, throttled requests and delivery failures all get the SAME answer below,
    // so an attacker cannot learn which accounts exist.
    if (userFound && (await otpThrottle(email, 'password_reset')) === 'ok') {
      const { otp, id } = await issueOtp(email, 'password_reset');
      try {
        const emailContent = renderPasswordResetOtpEmail(otp);
        await sendEmail({ to: email, subject: emailContent.subject, html: emailContent.html, text: emailContent.text });
      } catch (err) {
        await db.delete(emailOtps).where(eq(emailOtps.id, id));
        logEmailFailure('forgot-password', err);
      }
    }

    return Response.json({ ok: true, message: 'If an account exists with this email, a verification code has been sent.' });
  }

  // 5. Verify Password Reset OTP
  if (root === 'verify-reset-otp') {
    const emailRaw = str(data.email).trim().toLowerCase();
    const otpRaw = str(data.otp).trim();
    if (!emailRaw || !otpRaw) return errorResponse('Email and OTP are required.');

    const outcome = await checkOtp(emailRaw, 'password_reset', otpRaw);
    if (outcome === 'locked') return errorResponse('Too many incorrect attempts. Please request a new code.', 429);
    const [user] = outcome === 'ok' ? await db.select({ id: users.id }).from(users).where(eq(users.email, emailRaw)).limit(1) : [];
    if (!user) return errorResponse('Invalid or expired code. Please request a new code.');

    const resetToken = generateResetToken();
    const tokenHash = hashResetToken(resetToken);
    await db.transaction(async (tx) => {
      // Only the newest reset token is valid.
      await tx.update(passwordResetTokens).set({ usedAt: new Date() }).where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));
      await tx.insert(passwordResetTokens).values({ userId: user.id, tokenHash, expiresAt: new Date(Date.now() + RESET_TOKEN_TTL_MS) });
    });

    return Response.json({ ok: true, resetToken, message: 'Code verified. You can now set your new password.' });
  }

  // 6. Reset Password with verified reset token
  if (root === 'reset-password') {
    const resetToken = String(data.resetToken || '').trim();
    if (!resetToken) return errorResponse('Missing reset authorization token. Please verify your OTP again.', 403);
    const password = accountSchema.shape.password.safeParse(String(data.password ?? ''));
    if (!password.success) return errorResponse('Password must be between 8 and 100 characters.');

    const tokenHash = hashResetToken(resetToken);
    const newPasswordHash = await hashPassword(password.data);
    // Use the token and change the password in ONE transaction. The token can be spent exactly once,
    // even when two requests arrive together, and it is not spent if the password update fails.
    const userId = await db.transaction(async (tx) => {
      const [spent] = await tx.update(passwordResetTokens).set({ usedAt: new Date() })
        .where(and(eq(passwordResetTokens.tokenHash, tokenHash), isNull(passwordResetTokens.usedAt), gt(passwordResetTokens.expiresAt, new Date())))
        .returning({ userId: passwordResetTokens.userId });
      if (!spent) return 0;
      await tx.update(users).set({ passwordHash: newPasswordHash }).where(eq(users.id, spent.userId));
      return spent.userId;
    });
    if (!userId) return errorResponse('Reset authorization expired or already used. Please request a new code.', 403);

    return Response.json({ ok: true, message: 'Password has been reset successfully. Please log in with your new password.' });
  }

  // 7. Login
  if (root === 'login') {
    const email = str(data.email).toLowerCase().trim();
    const password = str(data.password).slice(0, 100); // 100 is the maximum accepted at registration
    const [found] = email ? await db.select().from(users).where(eq(users.email, email)).limit(1) : [];
    // ONE bcrypt comparison always runs, even for unknown emails, so response time does not reveal which emails have accounts.
    const passwordOk = await verifyPassword(password, found?.passwordHash ?? (await dummyPasswordHash()));
    if (!found || !passwordOk) return errorResponse('Invalid email or password', 401);

    await createSession(found.id);
    return Response.json({ user: publicUser(found) });
  }

  if (root === 'logout') { (await cookies()).delete('intop_session'); return Response.json({ ok:true }); }
  const user = await getUser();
  if (!user) return errorResponse('Please sign in to continue', 401);

  if (root === 'saved') {
    const opportunityId = validId(String(data.opportunityId));
    const [op] = await db.select({id:opportunities.id}).from(opportunities).where(eq(opportunities.id, opportunityId)).limit(1);
    if (!op) return errorResponse('Opportunity not found', 404);
    await db.insert(savedOpportunities).values({ userId:user.id, opportunityId }).onConflictDoNothing();
    return Response.json({ ok:true });
  }

  if (root === 'applications') {
    const opportunityId = validId(String(data.opportunityId));
    if (data.status !== undefined && !statuses.includes(data.status)) return errorResponse('Invalid application status');
    const status: string = data.status ?? 'Applied';
    const [op] = await db.select({id:opportunities.id, title:opportunities.title}).from(opportunities).where(eq(opportunities.id, opportunityId)).limit(1);
    if (!op) return errorResponse('Opportunity not found', 404);
    // The application and its notification are saved together or not at all.
    await db.transaction(async (tx) => {
      await tx.insert(applications).values({ userId:user.id, opportunityId, status }).onConflictDoUpdate({ target:[applications.userId, applications.opportunityId], set:{ status } });
      await tx.insert(notifications).values({ userId:user.id, title:'Application tracked', message:`${op.title} was added to your tracker.` });
    });
    return Response.json({ ok:true });
  }
  if (root === 'opportunities') {
    if (user.role !== 'admin') return errorResponse('Administrator access required', 403);
    const parsed = opportunityCreateSchema.safeParse(data);
    if (!parsed.success) return errorResponse('Please complete all required opportunity fields.');
    const [item] = await db.insert(opportunities).values(parsed.data).returning();
    return Response.json({ opportunity:item }, { status:201 });
  }
  if (root === 'assistant') {
    // ?stream=1 answers piece by piece (text/event-stream) as the model writes it; without it the whole answer comes back as JSON.
    if (params(req).get('stream') === '1') return sseResponse(await streamChat(user, data.message, req.signal));
    return Response.json(await runChat(user, data.message));
  }
  if (root === 'resume') {
    const filename = String(data.filename || '').slice(0, 200);
    if (!/\.(pdf|docx)$/i.test(filename)) return errorResponse('Upload a PDF or DOCX resume.');
    const encoded = String(data.content || '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length > 7000000 || encoded.length < 100) return errorResponse('Invalid file or file exceeds 5MB.');
    const buffer = Buffer.from(encoded, 'base64');
    if (buffer.length > 5 * 1024 * 1024) return errorResponse('File must be under 5MB.');
    const isPdf = filename.toLowerCase().endsWith('.pdf');
    if (isPdf ? buffer.subarray(0, 4).toString() !== '%PDF' : buffer.subarray(0, 2).toString() !== 'PK') return errorResponse('File content does not match its extension.');
    let text = '';
    try {
      if (isPdf) {
        const { PDFParse } = await import('pdf-parse');
        const parser = new PDFParse({ data: new Uint8Array(buffer) });
        try { text = (await parser.getText()).text; } finally { await parser.destroy(); }
      } else {
        const mammoth = await import('mammoth');
        text = (await mammoth.extractRawText({ buffer })).value;
      }
    } catch { return errorResponse('We could not read this document. Try another PDF or DOCX file.'); }
    if (text.trim().length < 50) return errorResponse('Not enough readable text found. Try a text-based resume instead of a scanned image.');
    text = text.slice(0, 30000);
    const lower = text.toLowerCase();
    const found = (user.skills || []).filter(skill => lower.includes(skill.toLowerCase()));
    const evidence = ['experience','education','projects','skills'].filter(section => lower.includes(section));
    const impact = /\d+%|\d+\s*(users|customers|projects|hours|people)/i.test(text);
    const score = Math.min(96, 42 + evidence.length * 8 + Math.min(found.length, 4) * 5 + (impact ? 10 : 0) + (text.length > 1200 ? 5 : 0));
    const suggestions = [!impact ? 'Quantify project outcomes with measurable results.' : 'Great use of measurable impact. Keep your strongest results near the top.', evidence.length < 3 ? 'Add clear headings for experience, education, projects, and skills.' : 'Your key sections are present. Tailor their order to each role.', found.length < 2 ? 'Make your relevant technical skills easier to find.' : 'Highlight hands-on projects using your strongest skills.'];
    return Response.json({ score, found, suggestions, note:'Heuristic analysis of extracted resume text. Your file is processed in memory and is not stored.' });
  }
  return errorResponse('Not found', 404);
}
async function handlePut(req: NextRequest) {
  const root = params(req).get('resource'), id = params(req).get('id'), user = await getUser();
  if (!user) return errorResponse('Please sign in to continue', 401);
  const data = await body(req);
  if (root === 'profile') {
    const schema = z.object({ name:z.string().min(2).max(100).optional(), college:z.string().max(150).optional(), degree:z.string().max(100).optional(), branch:z.string().max(100).optional(), graduationYear:z.coerce.number().int().min(2020).max(2045).nullable().optional(), desiredRole:z.string().max(100).optional(), domain:z.string().max(100).optional(), skills:z.array(z.string().max(50)).max(30).optional(), interests:z.array(z.string().max(50)).max(30).optional(), location:z.string().max(100).optional(), workMode:z.string().max(30).optional(), experience:z.string().max(50).optional(), salaryPreference:z.number().int().min(0).optional(), opportunityTypes:z.array(z.string()).optional(), resumeName:z.string().max(200).optional(), onboardingComplete:z.boolean().optional() });
    const parsed = schema.safeParse(data);
    if (!parsed.success) return errorResponse('Please check your profile details.');
    if (Object.keys(parsed.data).length === 0) return Response.json({ user:publicUser(user) });
    const [updated] = await db.update(users).set(parsed.data).where(eq(users.id, user.id)).returning();
    // No row means the account no longer exists (deleted since the session was issued).
    if (!updated) return errorResponse('Account not found. Please sign in again.', 404);
    return Response.json({ user:publicUser(updated) });
  }
  if (root === 'applications') {
    const status = String(data.status || '');
    if (!statuses.includes(status)) return errorResponse('Invalid application status');
    const [item] = await db.update(applications).set({ status, notes:String(data.notes ?? '').slice(0, 2000) }).where(and(eq(applications.id, validId(id)), eq(applications.userId, user.id))).returning();
    return item ? Response.json({ application:item }) : errorResponse('Application not found', 404);
  }
  if (root === 'saved') {
    const [item] = await db.update(savedOpportunities).set({ notes:String(data.notes || '').slice(0, 2000) }).where(and(eq(savedOpportunities.id, validId(id)), eq(savedOpportunities.userId, user.id))).returning();
    return item ? Response.json({ saved:item }) : errorResponse('Saved item not found', 404);
  }
  if (root === 'notifications') {
    await db.update(notifications).set({ read:true }).where(eq(notifications.userId, user.id));
    return Response.json({ ok:true });
  }
  if (root === 'opportunities') {
    if (user.role !== 'admin') return errorResponse('Administrator access required', 403);
    const parsed = opportunityUpdateSchema.safeParse(data);
    if (!parsed.success) return errorResponse('Invalid opportunity details');
    if (Object.keys(parsed.data).length === 0) return errorResponse('Nothing to update');
    const [item] = await db.update(opportunities).set(parsed.data).where(eq(opportunities.id, validId(id))).returning();
    return item ? Response.json({ opportunity:item }) : errorResponse('Opportunity not found', 404);
  }
  return errorResponse('Not found', 404);
}
async function handleDelete(req: NextRequest) {
  const root = params(req).get('resource'), id = params(req).get('id'), user = await getUser();
  if (!user) return errorResponse('Please sign in to continue', 401);
  if (root === 'saved') {
    await db.delete(savedOpportunities).where(and(eq(savedOpportunities.opportunityId, validId(id)), eq(savedOpportunities.userId, user.id)));
    return Response.json({ ok:true });
  }
  if (root === 'assistant') {
    await clearChatHistory(user.id);
    return Response.json({ ok:true });
  }
  if (root === 'opportunities') {
    if (user.role !== 'admin') return errorResponse('Administrator access required', 403);
    await db.delete(opportunities).where(eq(opportunities.id, validId(id)));
    return Response.json({ ok:true });
  }
  return errorResponse('Not found', 404);
}

export const GET = guarded(handleGet);
export const POST = guarded(handlePost);
export const PUT = guarded(handlePut);
export const DELETE = guarded(handleDelete);
