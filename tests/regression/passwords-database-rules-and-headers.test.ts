import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { BASE, get, post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, loginCookie, seedOtp, verificationToken } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

const register = async (email: string, password: string) =>
  post("register", { body: { name: "Pass Tester", email, password, verificationToken: await verificationToken(email) } });

describe("REGRESSION BUG-11 through the real API: long and unusual passwords", () => {
  it("a 100-character password registers and logs in; one wrong character at the very end is refused", async () => {
    const pw = "Aa1!".repeat(25); // exactly 100 characters
    expect((await register("long100@example.test", pw)).status).toBe(201);
    expect(await loginCookie("long100@example.test", pw)).toContain("intop_session=");
    expect((await post("login", { body: { email: "long100@example.test", password: pw.slice(0, 99) + "Z" } })).status).toBe(401);
    expect((await post("login", { body: { email: "long100@example.test", password: pw.slice(0, 72) } })).status).toBe(401); // the old truncated form
  });

  it("101 characters is refused at registration (400), 7 characters too", async () => {
    expect((await register("toolong@example.test", "x".repeat(101))).status).toBe(400);
    expect((await register("tooshort@example.test", "x".repeat(7))).status).toBe(400);
    expect(await q("select id from users")).toHaveLength(0);
  });

  it("unicode passwords work and are compared exactly (including combining characters)", async () => {
    const pw = "पासवर्ड-密码-🔐-Ünï";
    expect((await register("uni@example.test", pw)).status).toBe(201);
    expect(await loginCookie("uni@example.test", pw)).toContain("intop_session=");
    expect((await post("login", { body: { email: "uni@example.test", password: "पासवर्ड-密码-🔑-Ünï" } })).status).toBe(401);
  });

  it("an old-style account (plain bcrypt of a short password) still logs in after the change", async () => {
    const u = await createUser({ password: "Old-School-Pass-1" }); // created with plain bcrypt, like every pre-fix account
    expect(await loginCookie(u.email, "Old-School-Pass-1")).toContain("intop_session=");
  });

  it("password reset applies the same rules: a long new password works, a longer-than-100 one is refused", async () => {
    const u = await createUser();
    await seedOtp(u.email, "password_reset", "313131");
    const { json } = await post("verify-reset-otp", { body: { email: u.email, otp: "313131" } });
    expect((await post("reset-password", { body: { resetToken: json.resetToken, password: "q".repeat(101) } })).status).toBe(400);
    const longPw = "Zz9?".repeat(24);
    expect((await post("reset-password", { body: { resetToken: json.resetToken, password: longPw } })).status).toBe(200);
    expect(await loginCookie(u.email, longPw)).toContain("intop_session=");
    expect((await post("login", { body: { email: u.email, password: longPw.slice(0, 80) + "!!" } })).status).toBe(401);
  });
});

describe("REGRESSION HARDENING: the database enforces the same rules as the app", () => {
  it("users.role accepts 'user' and 'admin' only", async () => {
    await expect(q("insert into users (name,email,password_hash,role) values ('a','r1@example.test','h','user')")).resolves.toBeDefined();
    await expect(q("insert into users (name,email,password_hash,role) values ('a','r2@example.test','h','admin')")).resolves.toBeDefined();
    for (const role of ["superadmin", "Admin", "", "root", "user "]) {
      await expect(q("insert into users (name,email,password_hash,role) values ('a',$1,'h',$2)", [`r-${Math.random()}@example.test`, role]), role).rejects.toThrow(/check|violates/i);
    }
  });
  it("applications.status accepts the 7 real statuses only", async () => {
    const u = await createUser();
    await get("opportunities");
    const ops = await q("select id from opportunities order by id limit 8");
    const good = ["Saved", "Applied", "Assessment", "Interview", "Shortlisted", "Rejected", "Offer"];
    for (let i = 0; i < good.length; i++) {
      await expect(q("insert into applications (user_id, opportunity_id, status) values ($1,$2,$3)", [u.id, ops[i].id, good[i]]), good[i]).resolves.toBeDefined();
    }
    await expect(q("insert into applications (user_id, opportunity_id, status) values ($1,$2,'Banana')", [u.id, ops[7].id])).rejects.toThrow(/check|violates/i);
  });
  it("email_otps.purpose accepts only the two known purposes", async () => {
    await expect(q("insert into email_otps (email,purpose,otp_hash,expires_at) values ('a@b.test','login',$1, now())", ["a".repeat(64)])).rejects.toThrow(/check|violates/i);
    await expect(q("insert into email_otps (email,purpose,otp_hash,expires_at) values ('a@b.test','registration',$1, now())", ["a".repeat(64)])).resolves.toBeDefined();
  });
  it("the lookup indexes exist (notifications by user, OTP by email+purpose)", async () => {
    const idx = (await q("select indexname from pg_indexes where schemaname='public'")).map((r) => r.indexname);
    expect(idx).toEqual(expect.arrayContaining(["notifications_user_idx", "email_otps_lookup_idx"]));
  });
});

describe("REGRESSION security headers", () => {
  it("every response carries the basic protective headers and does not advertise the framework", async () => {
    for (const path of ["/", "/api/health", "/api/platform?resource=me"]) {
      const r = await fetch(`${BASE()}${path}`);
      expect(r.headers.get("x-content-type-options"), path).toBe("nosniff");
      expect(r.headers.get("x-frame-options"), path).toBe("DENY");
      expect(r.headers.get("referrer-policy"), path).toBe("strict-origin-when-cross-origin");
      expect(r.headers.get("permissions-policy"), path).toContain("camera=()");
      expect(r.headers.get("x-powered-by"), path).toBeNull();
    }
  });
  it("HSTS is not sent over plain http in development (it only applies in production)", async () => {
    expect((await fetch(`${BASE()}/`)).headers.get("strict-transport-security")).toBeNull();
  });
});
