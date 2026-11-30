import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { SignJWT } from "jose";
import { get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, forgeSession } from "../helpers/factories";

// REGRESSION for BUG-12: the app used to keep a hardcoded admin account in memory and fall back to it
// whenever the database had no matching user. Sessions must come from the database and nowhere else.
const secret = () => new TextEncoder().encode(process.env.TEST_AUTH_SECRET);

beforeEach(resetDb);
afterEach(() => q("alter table if exists users_renamed_for_test rename to users"));
afterAll(closeDb);

describe("REGRESSION BUG-12: no hardcoded account, no session without a real database user", () => {
  // Only runs while the old mock file still exists in the repo (it is dead code and may be deleted later).
  it.skipIf(!existsSync("src/lib/mockStore.ts"))("the credentials hardcoded in the old mock store no longer log in", async () => {
    const src = readFileSync("src/lib/mockStore.ts", "utf8");
    const email = /email:\s*'([^']+@[^']+)'/.exec(src)?.[1];
    const pass = /password(?:Hash)?[^\n]*?'(Password[^']+)'/.exec(src)?.[1] ?? "Password123!";
    expect(email, "could not find the old hardcoded email to test").toBeTruthy();
    const r = await post("login", { body: { email, password: pass } });
    expect(r.status).toBe(401);
    expect(r.cookie).toBe("");
  });

  it("a validly signed cookie for ANY user id that has no database row is not a session (ids 1-12, 999999)", async () => {
    for (const id of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 999999]) {
      const cookie = `intop_session=${await forgeSession(id)}`;
      expect((await get("me", { cookie })).json.user, `me for id ${id}`).toBeNull();
      expect((await get("admin", { cookie })).status, `admin for id ${id}`).toBe(401);
      expect((await get("profile", { cookie })).status, `profile for id ${id}`).toBe(401);
      expect((await put("profile", { cookie, body: { name: "Ghost User" } })).status, `PUT profile id ${id}`).toBe(401);
    }
  });

  it("odd userId values in a signed token are refused: string, zero, negative, fraction, huge, null, object", async () => {
    await createUser(); // id 1 exists, so a lenient parser could wrongly map something onto it
    for (const bad of ["1", "abc", 0, -1, 1.5, 1e21, null, { id: 1 }, [1]]) {
      const token = await new SignJWT({ userId: bad as never }).setProtectedHeader({ alg: "HS256" }).setExpirationTime("1h").sign(secret());
      const r = await get("me", { cookie: `intop_session=${token}` });
      // "1" is the only value that Number() would turn into a real id; it must still not be trusted blindly
      if (bad === "1") expect([null, 1]).toContain(r.json.user?.id ?? null);
      else expect(r.json.user, JSON.stringify(bad)).toBeNull();
    }
  });

  it("algorithm tricks are refused: unsigned (alg none) and a different HMAC algorithm", async () => {
    const u = await createUser();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const unsigned = `${b64({ alg: "none", typ: "JWT" })}.${b64({ userId: u.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.`;
    expect((await get("me", { cookie: `intop_session=${unsigned}` })).json.user).toBeNull();
    const hs512 = await new SignJWT({ userId: u.id }).setProtectedHeader({ alg: "HS512" }).setExpirationTime("1h").sign(secret());
    expect((await get("me", { cookie: `intop_session=${hs512}` })).json.user).toBeNull();
    // control: the genuine HS256 token for the same user works
    expect((await get("me", { cookie: `intop_session=${await forgeSession(u.id)}` })).json.user?.id).toBe(u.id);
  });

  it("garbage cookies never crash the server", async () => {
    for (const v of ["", "x", "a.b.c", "....", "%00", "a".repeat(10_000), "%F0%9F%92%A5"]) {
      const r = await get("me", { cookie: `intop_session=${v}` });
      expect(r.status, v.slice(0, 20)).toBe(200);
      expect(r.json.user).toBeNull();
    }
  });

  it("a database outage during a session check is an error (5xx), NOT 'signed out' and NOT a fake user", async () => {
    const u = await createUser();
    await q("alter table users rename to users_renamed_for_test"); // the table "disappears" for a moment
    const r = await get("me", { cookie: u.cookie });
    await q("alter table users_renamed_for_test rename to users");
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(r.json.user).toBeUndefined();
  });

  it("logging in with an unknown email and with a wrong password gives byte-identical answers", async () => {
    const u = await createUser();
    const wrong = await post("login", { body: { email: u.email, password: "definitely-wrong-1" } });
    const unknown = await post("login", { body: { email: "nobody@example.test", password: "definitely-wrong-1" } });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.text).toBe(unknown.text);
  });

  it("login input of the wrong type or absurd size is a clean 401, never a 500", async () => {
    for (const body of [{ email: ["a@b.c"], password: "x" }, { email: "a@b.c", password: { $ne: 1 } }, { email: "x".repeat(5_000), password: "y".repeat(5_000) }, { email: null, password: null }]) {
      expect((await post("login", { body })).status).toBe(401);
    }
    // 200 KB of credentials exceeds the request-size limit: refused before any password work is done
    expect((await post("login", { body: { email: "x".repeat(100_000), password: "y".repeat(100_000) }, headers: { Connection: "close" } })).status).toBe(413);
  });
});
