import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createAdmin, createUser, opportunityList } from "../helpers/factories";

// REGRESSION for BUG-6 (update wiped fields), BUG-8 (javascript: links), BUG-9 (% wildcard).
const valid = {
  title: "Platform Intern",
  company: "Example Corp",
  type: "Internship",
  description: "Work on the platform team and learn how APIs are built.",
  location: "Chennai, Tamil Nadu",
  mode: "Hybrid",
  salary: "₹25,000 / month",
  skills: ["Go", "SQL"],
  experience: "0-1 year",
  source: "Example Careers",
  responsibilities: "Write code.",
  requirements: "Curiosity.",
  eligibility: "Students.",
  deadline: "2027-05-01T00:00:00.000Z",
  applicationUrl: "https://example.test/jobs/1",
  featured: true,
  verified: false,
};

beforeEach(resetDb);
afterAll(closeDb);

async function created() {
  const admin = await createAdmin();
  const r = await post("opportunities", { body: valid, cookie: admin.cookie });
  expect(r.status, r.text).toBe(201);
  return { admin, id: r.json.opportunity.id as number };
}
const row = async (id: number) => (await q("select * from opportunities where id=$1", [id]))[0];

describe("REGRESSION BUG-6: an update changes only what was sent", () => {
  const changes: Record<string, unknown> = {
    title: "New Title Here", company: "New Company", type: "Job", description: "A brand new description text.", location: "Pune", mode: "Remote",
    salary: "Unpaid", skills: ["Rust"], experience: "Fresher", source: "Somewhere", responsibilities: "New", requirements: "New", eligibility: "New",
    deadline: "2028-01-01T00:00:00.000Z", applicationUrl: "https://example.test/new", featured: false, verified: true,
  };
  for (const [field, value] of Object.entries(changes)) {
    it(`changing only "${field}" leaves all 17 other fields exactly as they were`, async () => {
      const { admin, id } = await created();
      const before = await row(id);
      const r = await put("opportunities", { id, body: { [field]: value }, cookie: admin.cookie });
      expect(r.status, r.text).toBe(200);
      const after = await row(id);
      const snake = field.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase());
      for (const col of Object.keys(before)) {
        if (col === snake) continue;
        expect(after[col], `column ${col} changed while updating ${field}`).toEqual(before[col]);
      }
      expect(after[snake]).not.toEqual(before[snake]);
    });
  }

  it("an explicit empty list is a real change: skills can be cleared on purpose", async () => {
    const { admin, id } = await created();
    expect((await put("opportunities", { id, body: { skills: [] }, cookie: admin.cookie })).status).toBe(200);
    expect((await row(id)).skills).toEqual([]);
  });

  it("an empty update, a wrong type and an unknown-only body are refused and change nothing", async () => {
    const { admin, id } = await created();
    const before = await row(id);
    for (const body of [{}, { featured: "yes" }, { skills: "Go" }, { title: "x" }, { deadline: "not a date" }, { notAField: 1 }]) {
      const r = await put("opportunities", { id, body, cookie: admin.cookie });
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(await row(id)).toEqual(before);
  });

  it("create still applies defaults for the optional fields", async () => {
    const admin = await createAdmin();
    const minimal = { title: "Minimal Role", company: "Min Co", type: "Job", description: "A minimal but valid description.", location: "Delhi", mode: "Remote", salary: "TBD", deadline: "2027-06-01", applicationUrl: "https://example.test/min" };
    const r = await post("opportunities", { body: minimal, cookie: admin.cookie });
    expect(r.status, r.text).toBe(201);
    const x = await row(r.json.opportunity.id);
    expect(x).toMatchObject({ skills: [], experience: "Fresher", source: "Company careers", verified: true, featured: false, responsibilities: "" });
  });

  it("mass assignment: id, createdAt and unknown fields in the body are ignored", async () => {
    const admin = await createAdmin();
    const r = await post("opportunities", { body: { ...valid, id: 424242, createdAt: "2001-01-01", isAdmin: true }, cookie: admin.cookie });
    expect(r.status).toBe(201);
    expect(r.json.opportunity.id).not.toBe(424242);
    expect(new Date(r.json.opportunity.createdAt).getFullYear()).toBeGreaterThan(2020);
  });
});

describe("REGRESSION BUG-8: application links must be http(s), on create AND update", () => {
  const bad = ["javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "javascript://%0aalert(1)", "data:text/html,<script>alert(1)</script>", "vbscript:msgbox(1)", "file:///etc/passwd", "ftp://example.test/a", "//evil.example/x", "not a url", "", "https://" + "a".repeat(2100) + ".test"];
  it("create refuses every dangerous or malformed link", async () => {
    const admin = await createAdmin();
    for (const u of bad) expect((await post("opportunities", { body: { ...valid, applicationUrl: u }, cookie: admin.cookie })).status, u.slice(0, 40)).toBe(400);
    expect(await q("select id from opportunities")).toHaveLength(0);
  });
  it("update refuses them too (the second door)", async () => {
    const { admin, id } = await created();
    for (const u of bad) expect((await put("opportunities", { id, body: { applicationUrl: u }, cookie: admin.cookie })).status, u.slice(0, 40)).toBe(400);
    expect((await row(id)).application_url).toBe(valid.applicationUrl);
  });
  it("normal http and https links are accepted", async () => {
    const admin = await createAdmin();
    for (const u of ["http://example.test/a", "https://example.test/a?b=1#c", "HTTPS://EXAMPLE.TEST/UPPER"]) {
      expect((await post("opportunities", { body: { ...valid, applicationUrl: u }, cookie: admin.cookie })).status, u).toBe(201);
    }
  });
  it("other fields are bounded too: oversize title/description, too many skills, wrong types", async () => {
    const admin = await createAdmin();
    for (const patch of [{ title: "t".repeat(201) }, { description: "d".repeat(5001) }, { skills: Array.from({ length: 31 }, (_, i) => `s${i}`) }, { skills: [""] }, { skills: [5] }, { featured: "true" }]) {
      expect((await post("opportunities", { body: { ...valid, ...patch }, cookie: admin.cookie })).status, JSON.stringify(patch).slice(0, 40)).toBe(400);
    }
  });
});

describe("REGRESSION BUG-9: search treats % _ \\ as plain text", () => {
  async function seedSpecial() {
    const admin = await createAdmin();
    for (const title of ["Save 100% Remote Job", "Data_Engineer Intern", "Back\\slash Role"]) {
      expect((await post("opportunities", { body: { ...valid, title }, cookie: admin.cookie })).status).toBe(201);
    }
    return admin;
  }
  const titles = async (search: string) => (await get("opportunities", { query: { search } })).json.opportunities.map((o: { title: string }) => o.title).sort();

  it("a lone % finds only titles that really contain a percent sign (not everything)", async () => {
    await seedSpecial();
    expect(await titles("%")).toEqual(["Save 100% Remote Job"]);
    expect(await titles("100%")).toEqual(["Save 100% Remote Job"]);
  });
  it("_ matches a literal underscore, not 'any single character'", async () => {
    await seedSpecial();
    expect(await titles("_")).toEqual(["Data_Engineer Intern"]);
    expect(await titles("Data_Eng")).toEqual(["Data_Engineer Intern"]);
    expect(await titles("Data Eng")).toEqual([]); // a space is not an underscore
  });
  it("a backslash is searched literally", async () => {
    await seedSpecial();
    expect(await titles("\\")).toEqual(["Back\\slash Role"]);
  });
  it("hostile and huge search text never causes an error and never leaks everything", async () => {
    await opportunityList();
    for (const s of ["' OR 1=1 --", "\"; DROP TABLE users; --", "%' OR '%'='", "a".repeat(5000), "\u0000", "%%%%", "____"]) {
      const r = await get("opportunities", { query: { search: s } });
      expect(r.status, s.slice(0, 20)).toBeLessThan(500);
      if (s !== "\u0000") expect(r.json.opportunities.length, s.slice(0, 20)).toBeLessThan(14);
    }
    expect((await q("select count(*)::int c from users"))[0].c).toBeGreaterThanOrEqual(0); // users table still exists
  });
  it("location filter escapes wildcards too", async () => {
    await opportunityList();
    expect((await get("opportunities", { query: { location: "%" } })).json.opportunities).toEqual([]);
    expect((await get("opportunities", { query: { location: "Hyderabad" } })).json.opportunities.length).toBeGreaterThan(0);
  });
});

describe("REGRESSION BUG-7: application status is validated, not silently replaced", () => {
  it("every unknown status is refused with 400 and nothing is created", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    for (const status of ["Hacked", "applied", "APPLIED", "", " Applied", null, 1, ["Applied"], { a: 1 }, "Applied; drop table users"]) {
      const r = await post("applications", { body: { opportunityId: op.id, status }, cookie: u.cookie });
      expect(r.status, JSON.stringify(status)).toBe(400);
    }
    expect(await q("select id from applications")).toHaveLength(0);
    expect(await q("select id from notifications where user_id=$1 and title='Application tracked'", [u.id])).toHaveLength(0);
  });
  it("no status means 'Applied'; each real status is accepted on create", async () => {
    const u = await createUser();
    const ops = await opportunityList();
    const statuses = ["Saved", "Applied", "Assessment", "Interview", "Shortlisted", "Rejected", "Offer"];
    expect((await post("applications", { body: { opportunityId: ops[0].id }, cookie: u.cookie })).status).toBe(200);
    expect((await q("select status from applications where opportunity_id=$1", [ops[0].id]))[0].status).toBe("Applied");
    for (let i = 0; i < statuses.length; i++) {
      expect((await post("applications", { body: { opportunityId: ops[i + 1].id, status: statuses[i] }, cookie: u.cookie })).status, statuses[i]).toBe(200);
      expect((await q("select status from applications where opportunity_id=$1", [ops[i + 1].id]))[0].status).toBe(statuses[i]);
    }
  });
});
