import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

const full = {
  name: "Ravi Student",
  college: "IIT Test",
  degree: "B.Tech",
  branch: "CSE",
  graduationYear: 2027,
  desiredRole: "Backend Engineer",
  domain: "Web Development",
  skills: ["Node.js", "SQL", "Python"],
  interests: ["AI/ML", "Cloud"],
  location: "Hyderabad",
  workMode: "Remote",
  experience: "Fresher",
  salaryPreference: 600000,
  opportunityTypes: ["Internship", "Job"],
  resumeName: "ravi.pdf",
  onboardingComplete: true,
};

describe("FEATURE: profile + onboarding", () => {
  it("GET profile returns the signed-in user without the password hash", async () => {
    const u = await createUser();
    const r = await get("profile", { cookie: u.cookie });
    expect(r.status).toBe(200);
    expect(r.json.user.email).toBe(u.email);
    expect(r.json.user).not.toHaveProperty("passwordHash");
  });

  it("PUT profile stores every field with the right database types (ints, arrays, boolean)", async () => {
    const u = await createUser();
    const r = await put("profile", { body: full, cookie: u.cookie });
    expect(r.status).toBe(200);
    const [row] = await q("select * from users where id=$1", [u.id]);
    expect(row.name).toBe("Ravi Student");
    expect(row.graduation_year).toBe(2027);
    expect(row.salary_preference).toBe(600000);
    expect(row.skills).toEqual(["Node.js", "SQL", "Python"]);
    expect(row.interests).toEqual(["AI/ML", "Cloud"]);
    expect(row.opportunity_types).toEqual(["Internship", "Job"]);
    expect(row.onboarding_complete).toBe(true);
    expect(row.email).toBe(u.email); // untouched
  });

  it("a partial update changes only the sent fields", async () => {
    const u = await createUser();
    await put("profile", { body: full, cookie: u.cookie });
    await put("profile", { body: { college: "NIT Other" }, cookie: u.cookie });
    const [row] = await q("select college, degree, skills from users where id=$1", [u.id]);
    expect(row.college).toBe("NIT Other");
    expect(row.degree).toBe("B.Tech");
    expect(row.skills).toEqual(["Node.js", "SQL", "Python"]);
  });

  it("invalid values are refused with 400 and the DB row is unchanged", async () => {
    const u = await createUser({ name: "Original Name" });
    const bad: Record<string, unknown>[] = [
      { name: "x" },
      { graduationYear: 1999 },
      { graduationYear: "not-a-year" },
      { skills: Array.from({ length: 31 }, (_, i) => `s${i}`) },
      { salaryPreference: -5 },
      { salaryPreference: 1.5 },
      { onboardingComplete: "yes" },
    ];
    for (const b of bad) expect((await put("profile", { body: b, cookie: u.cookie })).status, JSON.stringify(b)).toBe(400);
    const [row] = await q("select name, graduation_year, salary_preference from users where id=$1", [u.id]);
    expect(row.name).toBe("Original Name");
    expect(row.graduation_year).toBeNull();
  });

  it("a client cannot change its own role, email or id through profile", async () => {
    const u = await createUser();
    await put("profile", { body: { name: "Still Me", role: "admin", email: "evil@example.test", id: 999 }, cookie: u.cookie });
    const [row] = await q("select id, role, email from users where id=$1", [u.id]);
    expect(row).toEqual({ id: u.id, role: "user", email: u.email });
  });

  it("[BUG-3] when the database rejects an update, the API does not claim success", async () => {
    const u = await createUser({ name: "Keep Me" });
    const r = await put("profile", { body: { name: "Bad\u0000Name" }, cookie: u.cookie });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await q("select name from users where id=$1", [u.id]))[0].name).toBe("Keep Me");
  });

  it("requires login", async () => {
    expect((await put("profile", { body: { name: "Anon Person" } })).status).toBe(401);
  });
});
