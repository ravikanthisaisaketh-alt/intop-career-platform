// The signing secret must be set explicitly and be strong. There is NO fallback to the database URL or a
// built-in string: a guessable secret lets anyone forge a session cookie or a verification token.
const PLACEHOLDER_SECRET = /^(your_|change[-_ ]?me|development-only|secret$|password$)/i;

export function authSecret(): Uint8Array {
  const secret = process.env.AUTH_SECRET ?? '';
  if (secret.length < 32 || PLACEHOLDER_SECRET.test(secret)) {
    throw new Error('AUTH_SECRET is missing, too short (< 32 characters) or still a placeholder. Generate one with: openssl rand -base64 48');
  }
  return new TextEncoder().encode(secret);
}
