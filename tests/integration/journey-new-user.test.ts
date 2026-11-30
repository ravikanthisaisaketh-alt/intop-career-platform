/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { del, get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { requestOtp } from "../helpers/factories";
import { fakeGemini } from "../helpers/fakeGemini";

// INTEGRATION: one person's whole life in the app, through the REAL HTTP API and the REAL database.
// After every step the database is checked directly, because "the API said OK" is not proof that data is stored.
beforeEach(async () => { await resetDb(); await fakeGemini.reset(); });
afterAll(closeDb);

const EMAIL = "journey.student@example.test";
const PASSWORD = "Journey-Pass-2027!";
const count = async (table: string, where = "true", params: unknown[] = []) => (await q(`select count(*)::int c from ${table} where ${where}`, params))[0].c as number;

describe("INTEGRATION journey: a new student, from sign-up to coming back later", () => {
  it("register -> onboard -> explore -> save -> apply -> track -> notifications -> chat -> resume -> log out -> log back in; everything persists", async () => {
    // 1. e-mail verification: the code arrives by e-mail only, then is used exactly once
    const code = await requestOtp("send-otp", EMAIL);
    const verified = await post("verify-otp", { body: { email: EMAIL, otp: code } });
    expect(verified.status).toBe(200);
    expect((await q("select consumed_at from email_otps where email=$1", [EMAIL]))[0].consumed_at).not.toBeNull();

    // 2. register: user row, welcome notification, session cookie
    const reg = await post("register", { body: { name: "Journey Student", email: EMAIL, password: PASSWORD, verificationToken: verified.json.verificationToken } });
    expect(reg.status).toBe(201);
    const cookie = reg.cookie;
    const [userRow] = await q("select * from users where email=$1", [EMAIL]);
    expect(userRow).toMatchObject({ name: "Journey Student", role: "user", onboarding_complete: false });
    expect(await count("notifications", "user_id=$1", [userRow.id])).toBe(1);
    expect((await get("me", { cookie })).json.user.email).toBe(EMAIL);

    // 3. onboarding: the profile is stored with correct types and flips onboardingComplete
    const profile = { college: "IIT Journey", degree: "B.Tech", branch: "CSE", graduationYear: 2027, desiredRole: "ML Engineer", domain: "AI", skills: ["Python", "PyTorch"], interests: ["AI/ML"], location: "Hyderabad", workMode: "Hybrid", experience: "Fresher", salaryPreference: 500000, opportunityTypes: ["Internship"], onboardingComplete: true };
    expect((await put("profile", { body: profile, cookie })).status).toBe(200);
    expect(await q("select college, graduation_year, skills, onboarding_complete from users where id=$1", [userRow.id])).toEqual([{ college: "IIT Journey", graduation_year: 2027, skills: ["Python", "PyTorch"], onboarding_complete: true }]);

    // 4. explore: listings are personalised for this profile, search and filters work together
    const all = (await get("opportunities", { cookie })).json.opportunities as any[];
    expect(all).toHaveLength(14);
    const ml = all.find((o) => o.title === "AI/ML Research Intern")!;
    const anonymousScore = (await get("opportunities", { id: ml.id })).json.match;
    expect(ml.match).toBeGreaterThan(anonymousScore); // the profile raised the match
    const found = (await get("opportunities", { query: { search: "python", type: "Internship" }, cookie })).json.opportunities as any[];
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((o) => o.type === "Internship")).toBe(true);

    // 5. save with a note
    expect((await post("saved", { body: { opportunityId: ml.id }, cookie })).status).toBe(200);
    const [savedRow] = await q("select id from saved_opportunities where user_id=$1", [userRow.id]);
    expect((await put("saved", { id: savedRow.id, body: { notes: "Referral from Priya" }, cookie })).status).toBe(200);
    const savedList = (await get("saved", { cookie })).json.saved;
    expect(savedList).toHaveLength(1);
    expect(savedList[0]).toMatchObject({ notes: "Referral from Priya", opportunity: { title: "AI/ML Research Intern" } });

    // 6. apply, then move through the pipeline
    expect((await post("applications", { body: { opportunityId: ml.id }, cookie })).status).toBe(200);
    const [appRow] = await q("select id, status from applications where user_id=$1", [userRow.id]);
    expect(appRow.status).toBe("Applied");
    for (const status of ["Assessment", "Interview", "Offer"]) {
      expect((await put("applications", { id: appRow.id, body: { status, notes: `now ${status}` }, cookie })).status).toBe(200);
    }
    expect((await get("applications", { cookie })).json.applications[0]).toMatchObject({ status: "Offer", notes: "now Offer", opportunity: { id: ml.id } });

    // 7. notifications: welcome + application tracked, newest first; marking read changes only this user's rows
    const notes = (await get("notifications", { cookie })).json.notifications as any[];
    expect(notes.map((n) => n.title)).toEqual(["Application tracked", "Welcome to INTOP"]);
    expect(notes.every((n) => n.read === false)).toBe(true);
    await put("notifications", { cookie });
    expect(await count("notifications", "user_id=$1 and read=false", [userRow.id])).toBe(0);

    // 8. assistant: answer + saved conversation + clickable listing
    await fakeGemini.alwaysAnswer("The AI/ML Research Intern at Microsoft matches your PyTorch skills.");
    const chat = await post("assistant", { body: { message: "Which role fits my PyTorch skills?" }, cookie });
    expect(chat.status).toBe(200);
    expect(chat.json.opportunityIds).toEqual([ml.id]);
    expect((await get("assistant", { cookie })).json.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    const sent = (await fakeGemini.log())[0].body;
    expect(JSON.stringify(sent.systemInstruction)).toContain("PyTorch"); // the model saw the profile saved in step 3

    // 9. resume analysis uses the skills saved in step 3
    const resume = await post("resume", { body: { filename: "cv.pdf", content: readFileSync("tests/fixtures/resume.pdf").toString("base64") }, cookie });
    expect(resume.status).toBe(200);
    expect(resume.json.found).toContain("Python");

    // 10. log out: every protected feature locks; log back in: everything is still there
    const out = await post("logout", { cookie });
    const dead = out.setCookie.find((c) => c.startsWith("intop_session="))!.split(";")[0];
    for (const r of ["saved", "applications", "notifications", "profile", "assistant"]) expect((await get(r, { cookie: dead })).status, r).toBe(401);
    const back = await post("login", { body: { email: EMAIL, password: PASSWORD.toUpperCase() } });
    expect(back.status).toBe(401); // passwords are case-sensitive
    const again = (await post("login", { body: { email: EMAIL.toUpperCase(), password: PASSWORD } })).cookie; // e-mail is not
    expect(again).toContain("intop_session=");
    expect((await get("profile", { cookie: again })).json.user.skills).toEqual(["Python", "PyTorch"]);
    expect((await get("saved", { cookie: again })).json.saved).toHaveLength(1);
    expect((await get("applications", { cookie: again })).json.applications[0].status).toBe("Offer");
    expect((await get("assistant", { cookie: again })).json.messages).toHaveLength(2);

    // 11. clean-up of one item leaves the rest alone
    expect((await del("saved", { id: ml.id, cookie: again })).status).toBe(200);
    expect((await get("saved", { cookie: again })).json.saved).toEqual([]);
    expect((await get("applications", { cookie: again })).json.applications).toHaveLength(1);

    // 12. final consistency check across every table
    expect(await count("users")).toBe(1);
    expect(await count("applications")).toBe(1);
    expect(await count("saved_opportunities")).toBe(0);
    expect(await count("chat_messages")).toBe(2);
    expect(await count("opportunities")).toBe(14);
  }, 120_000);
});

describe("INTEGRATION journey: forgotten password", () => {
  it("forgot -> code by e-mail -> verify -> reset -> log in with the new password; old one and old token are dead; data untouched", async () => {
    const code0 = await requestOtp("send-otp", EMAIL);
    const v = await post("verify-otp", { body: { email: EMAIL, otp: code0 } });
    const reg = await post("register", { body: { name: "Forgetful Student", email: EMAIL, password: PASSWORD, verificationToken: v.json.verificationToken } });
    await put("profile", { body: { college: "Keep This College" }, cookie: reg.cookie });
    await q("update email_otps set created_at = (now() at time zone 'UTC') - interval '5 minutes'"); // let the throttle window pass

    const code = await requestOtp("forgot-password", EMAIL);
    const ver = await post("verify-reset-otp", { body: { email: EMAIL, otp: code } });
    expect(ver.status).toBe(200);
    const NEW = "Brand-New-Pass-99!";
    expect((await post("reset-password", { body: { resetToken: ver.json.resetToken, password: NEW } })).status).toBe(200);

    expect((await post("login", { body: { email: EMAIL, password: PASSWORD } })).status).toBe(401); // old password
    const fresh = await post("login", { body: { email: EMAIL, password: NEW } });
    expect(fresh.status).toBe(200);
    expect((await get("profile", { cookie: fresh.cookie })).json.user.college).toBe("Keep This College");
    expect((await post("reset-password", { body: { resetToken: ver.json.resetToken, password: "Another-Pass-77" } })).status).toBe(403); // token is single-use
    expect((await post("login", { body: { email: EMAIL, password: "Another-Pass-77" } })).status).toBe(401);
    expect(await count("users")).toBe(1);
  }, 120_000);

  // A real gap, listed so it is not forgotten: JWT sessions are stateless, so a session opened BEFORE a reset keeps
  // working until it expires (14 days). Fixing it needs a per-user "sessions valid after" marker.
  it.todo("a password reset signs out every session that existed before it");
});
