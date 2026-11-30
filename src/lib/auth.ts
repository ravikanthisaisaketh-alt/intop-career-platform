import { cookies } from 'next/headers';
import { SignJWT, jwtVerify } from 'jose';
import { db } from '@/db';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { authSecret } from '@/lib/secret';

export { authSecret };

export const MAX_DB_ID = 2_147_483_647; // largest value of a Postgres `serial`/integer column

export async function createSession(userId: number) {
  const token = await new SignJWT({ userId }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime('14d').sign(authSecret());
  (await cookies()).set('intop_session', token, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', path: '/', maxAge: 60 * 60 * 24 * 14 });
}

// Returns the signed-in user, or null when there is no valid session.
// The database is the only source of truth: a valid cookie for a user that no longer exists is NOT a session (BUG-12).
// A database outage is NOT treated as "signed out": the error propagates and the API answers 503.
export async function getUser() {
  const token = (await cookies()).get('intop_session')?.value;
  if (!token) return null;
  const key = authSecret(); // outside the try: a misconfigured secret must be loud, not look like "logged out"
  let id: number;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] });
    // Accept exactly what createSession() issues: a JSON number. Number([1]), Number("1") and Number(true) would all turn into 1.
    if (typeof payload.userId !== 'number') return null;
    id = payload.userId;
  } catch {
    return null;
  }
  if (!Number.isInteger(id) || id <= 0 || id > MAX_DB_ID) return null; // outside the database's integer range: cannot be a real user
  const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return user ?? null;
}
export function publicUser(user: NonNullable<Awaited<ReturnType<typeof getUser>>>) {
  const { passwordHash: _passwordHash, ...safe } = user;
  void _passwordHash;
  return safe;
}
export function errorResponse(message: string, status = 400) { return Response.json({ error: message }, { status }); }
