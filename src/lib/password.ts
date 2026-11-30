import bcrypt from 'bcryptjs';
import { createHash } from 'node:crypto';

// bcrypt only reads the first 72 BYTES of a password: "a"*72 + "X" and "a"*72 + "Y" would hash identically (BUG-11).
// Passwords up to 72 bytes are hashed exactly as before (existing accounts keep working, the hash is still plain bcrypt).
// Longer passwords are first reduced to a fixed-length SHA-256 fingerprint (44 chars), so every character counts.
// The choice depends only on the candidate password's length, so no extra marker has to be stored.
const BCRYPT_COST = 12;
const MAX_BCRYPT_BYTES = 72;

const material = (password: string) =>
  Buffer.byteLength(password, 'utf8') <= MAX_BCRYPT_BYTES ? password : createHash('sha256').update(password, 'utf8').digest('base64');

export const hashPassword = (password: string) => bcrypt.hash(material(password), BCRYPT_COST);

export const verifyPassword = (password: string, storedHash: string) => bcrypt.compare(material(password), storedHash);

// Compared against when the email is unknown, so "unknown email" and "wrong password" take the same time
// and an attacker cannot use response time to discover which emails have accounts.
let dummy: Promise<string> | undefined;
export const dummyPasswordHash = () => (dummy ??= bcrypt.hash('not-a-real-password', BCRYPT_COST));
