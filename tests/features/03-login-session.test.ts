import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { PASSWORD, createUser, forgeSession } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: login, logout and session (me)", () => {
  it("login succeeds with correct credentials, is case-insensitive on email, and never returns the hash", async () => {
    const u = await createUser({ email: "Lower@Example.test" });
    const r = await post("login", { body: { email: "LOWER@example.TEST", password: PASSWORD } });
    expect(r.status).toBe(200);
    expect(r.json.user.id).toBe(u.id);
    expect(r.json.user).not.toHaveProperty("passwordHash");
  });

  it("session cookie is HttpOnly, SameSite=Lax, path=/, lasts 14 days", async () => {
    const u = await createUser();
    const r = await post("login", { body: { email: u.email, password: PASSWORD } });
    const c = r.setCookie.find((x) => x.startsWith("intop_session="))!;
    expect(c).toMatch(/HttpOnly/i);
    expect(c).toMatch(/SameSite=lax/i);
    expect(c).toMatch(/Path=\//i);
    expect(c).toMatch(/Max-Age=1209600/);
  });

  it("wrong password and unknown email both give the same 401 message (no account enumeration)", async () => {
    const u = await createUser();
    const bad = await post("login", { body: { email: u.email, password: "wrong-password" } });
    const none = await post("login", { body: { email: "ghost@example.test", password: "whatever123" } });
    expect(bad.status).toBe(401);
    expect(none.status).toBe(401);
    expect(bad.json.error).toBe(none.json.error);
  });

  it("login with missing / non-string fields is refused cleanly (not a 500)", async () => {
    expect((await post("login", { body: {} })).status).toBe(401);
    expect((await post("login", { body: { email: { $ne: "" }, password: ["x"] } })).status).toBe(401);
    expect((await post("login", { raw: "{not json" })).status).toBe(401);
  });

  it("me returns the signed-in user; with no cookie it returns user:null", async () => {
    const u = await createUser();
    const me = await get("me", { cookie: u.cookie });
    expect(me.status).toBe(200);
    expect(me.json.user.email).toBe(u.email);
    expect((await get("me")).json.user).toBeNull();
  });

  it("logout clears the cookie and me then returns null", async () => {
    const u = await createUser();
    const out = await post("logout", { cookie: u.cookie });
    expect(out.status).toBe(200);
    const cleared = out.setCookie.find((x) => x.startsWith("intop_session="))!;
    expect(cleared).toMatch(/intop_session=;|Max-Age=0|Expires=Thu, 01 Jan 1970/i);
    expect((await get("me", { cookie: cleared.split(";")[0] })).json.user).toBeNull();
  });

  it("a tampered, wrongly-signed or expired cookie is rejected (and a valid forged-with-our-key one works, as control)", async () => {
    const u = await createUser();
    const good = u.cookie.split("=")[1];
    expect((await get("me", { cookie: `intop_session=${good}x` })).json.user).toBeNull(); // tampered
    const otherKey = await forgeSession(u.id, { secret: "a-different-secret-entirely-0123456789" });
    expect((await get("me", { cookie: `intop_session=${otherKey}` })).json.user).toBeNull(); // wrong key
    const expired = await forgeSession(u.id, { expires: Math.floor(Date.now() / 1000) - 60 });
    expect((await get("me", { cookie: `intop_session=${expired}` })).json.user).toBeNull(); // expired
    const valid = await forgeSession(u.id);
    expect((await get("me", { cookie: `intop_session=${valid}` })).json.user?.id).toBe(u.id); // control
  });

  it("[BUG-12] a valid cookie for a user that no longer exists is rejected, and never becomes someone else (e.g. the hardcoded mock admin)", async () => {
    const u = await createUser();
    const valid = await forgeSession(u.id);
    await q("delete from users where id=$1", [u.id]);
    const me = await get("me", { cookie: `intop_session=${valid}` });
    expect(me.json.user).toBeNull();
    // and the protected endpoints must agree
    expect((await get("admin", { cookie: `intop_session=${valid}` })).status).toBe(401);
  });

  it("protected endpoints answer 401 without a session", async () => {
    for (const res of ["saved", "applications", "notifications", "profile", "admin"]) {
      expect((await get(res)).status, res).toBe(401);
    }
  });
});
