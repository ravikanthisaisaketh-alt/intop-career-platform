import { afterEach, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { dummyPasswordHash, hashPassword, verifyPassword } from "@/lib/password";
import { authSecret } from "@/lib/secret";

describe("UNIT password hashing (BUG-11)", () => {
  it("a normal password is stored as plain bcrypt cost 12 and verifies; a wrong one does not", async () => {
    const h = await hashPassword("Correct-Horse-9");
    expect(h).toMatch(/^\$2[aby]\$12\$[./A-Za-z0-9]{53}$/);
    expect(await verifyPassword("Correct-Horse-9", h)).toBe(true);
    expect(await verifyPassword("Correct-Horse-8", h)).toBe(false);
  });

  it("backward compatible: a hash made by plain bcrypt (how old accounts were stored) still verifies", async () => {
    const legacy = await bcrypt.hash("Legacy-Pass-123", 12);
    expect(await verifyPassword("Legacy-Pass-123", legacy)).toBe(true);
    expect(await verifyPassword("Legacy-Pass-124", legacy)).toBe(false);
  });

  it("passwords longer than 72 bytes: every character counts (the old truncation bug)", async () => {
    const base = "a".repeat(72);
    const h = await hashPassword(base + "X");
    expect(await verifyPassword(base + "X", h)).toBe(true);
    expect(await verifyPassword(base + "Y", h)).toBe(false); // used to be accepted
    expect(await verifyPassword(base, h)).toBe(false);
  });

  it("the boundary: exactly 72 bytes behaves as before, 73 bytes uses the fingerprint, neither accepts the other", async () => {
    const p72 = "b".repeat(72);
    const h72 = await hashPassword(p72);
    expect(await verifyPassword(p72, h72)).toBe(true);
    expect(await verifyPassword(p72 + "Z", h72)).toBe(false); // 73 bytes must NOT unlock a 72-byte password
    const h73 = await hashPassword(p72 + "Z");
    expect(await verifyPassword(p72 + "Z", h73)).toBe(true);
    expect(await verifyPassword(p72, h73)).toBe(false);
  });

  it("counts BYTES, not characters: 40 emoji (160 bytes) differing only in the last emoji", async () => {
    const a = "🔐".repeat(40), b = "🔐".repeat(39) + "🔑";
    expect(a.length).toBeLessThan(100); // would look "short" if we counted characters
    const h = await hashPassword(a);
    expect(await verifyPassword(a, h)).toBe(true);
    expect(await verifyPassword(b, h)).toBe(false);
  });

  it("long hashes are still plain bcrypt strings (60 chars, $2b$12$) so no schema or tooling change is needed", async () => {
    const h = await hashPassword("z".repeat(100));
    expect(h).toHaveLength(60);
    expect(h.startsWith("$2")).toBe(true);
  });

  it("the dummy hash used for unknown emails is a real bcrypt hash and is computed only once", async () => {
    const [a, b] = [dummyPasswordHash(), dummyPasswordHash()];
    expect(a).toBe(b); // same promise: cached
    expect(await a).toMatch(/^\$2[aby]\$12\$/);
    expect(await verifyPassword("anything at all", await a)).toBe(false);
  });
});

describe("UNIT AUTH_SECRET safeguard (BUG-12 hardening)", () => {
  const saved = process.env.AUTH_SECRET;
  afterEach(() => {
    if (saved === undefined) delete process.env.AUTH_SECRET;
    else process.env.AUTH_SECRET = saved;
  });

  it("refuses to run with a missing, short or placeholder secret", () => {
    delete process.env.AUTH_SECRET;
    expect(() => authSecret()).toThrow(/AUTH_SECRET/);
    for (const bad of ["", "short", "x".repeat(31), "your_long_random_auth_secret_here", "change-me-" + "x".repeat(30), "development-only-change-me-padded-to-be-long"]) {
      process.env.AUTH_SECRET = bad;
      expect(() => authSecret(), JSON.stringify(bad)).toThrow(/AUTH_SECRET/);
    }
  });

  it("never falls back to DATABASE_URL", () => {
    delete process.env.AUTH_SECRET;
    process.env.DATABASE_URL = "postgresql://u:p@example.test:5432/some_long_database_name_over_32_chars";
    expect(() => authSecret()).toThrow();
  });

  it("accepts a strong secret (32+ chars)", () => {
    process.env.AUTH_SECRET = "k8Jx2nQ0vLzP4mRtYw7sBd1HfGc9AeUo";
    expect(authSecret()).toBeInstanceOf(Uint8Array);
    expect(authSecret().length).toBe(32);
  });
});
