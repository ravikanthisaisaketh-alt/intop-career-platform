import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { del, get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createAdmin, createUser, firstOpportunityId } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

const valid = {
  title: "Backend Intern",
  company: "Acme Corp",
  type: "Internship",
  description: "Build and maintain internal APIs for the platform.",
  location: "Pune, Maharashtra",
  mode: "Hybrid",
  salary: "₹30,000 / month",
  skills: ["Node.js", "SQL"],
  deadline: "2027-03-01T00:00:00.000Z",
  applicationUrl: "https://acme.example/careers/1",
  featured: true,
  verified: false,
};

describe("FEATURE: admin manages opportunities (create / update / delete)", () => {
  it("only admins can create: anonymous 401, normal user 403, admin 201 with the row in the DB", async () => {
    const user = await createUser();
    const admin = await createAdmin();
    expect((await post("opportunities", { body: valid })).status).toBe(401);
    expect((await post("opportunities", { body: valid, cookie: user.cookie })).status).toBe(403);
    const r = await post("opportunities", { body: valid, cookie: admin.cookie });
    expect(r.status).toBe(201);
    const [row] = await q("select * from opportunities where id=$1", [r.json.opportunity.id]);
    expect(row.title).toBe("Backend Intern");
    expect(row.skills).toEqual(["Node.js", "SQL"]);
    expect(row.featured).toBe(true);
    expect(row.verified).toBe(false);
  });

  it("create rejects incomplete data with 400 and writes nothing", async () => {
    const admin = await createAdmin();
    const r = await post("opportunities", { body: { title: "x" }, cookie: admin.cookie });
    expect(r.status).toBe(400);
    expect(await q("select id from opportunities")).toHaveLength(0);
  });

  it("[BUG-8] create rejects javascript: and other non-http application links", async () => {
    const admin = await createAdmin();
    for (const url of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "ftp://x.example/a"]) {
      const r = await post("opportunities", { body: { ...valid, applicationUrl: url }, cookie: admin.cookie });
      expect(r.status, url).toBe(400);
    }
  });

  it("[BUG-6] updating one field leaves every other field unchanged", async () => {
    const admin = await createAdmin();
    const created = await post("opportunities", { body: valid, cookie: admin.cookie });
    const id = created.json.opportunity.id;
    const r = await put("opportunities", { id, body: { title: "Renamed Intern" }, cookie: admin.cookie });
    expect(r.status).toBe(200);
    const [row] = await q("select * from opportunities where id=$1", [id]);
    expect(row.title).toBe("Renamed Intern");
    expect(row.skills).toEqual(["Node.js", "SQL"]); // must not be reset to []
    expect(row.featured).toBe(true); // must not be reset to false
    expect(row.verified).toBe(false); // must not be reset to true
    expect(row.salary).toBe("₹30,000 / month");
  });

  it("update: non-admin 403, unknown id 404", async () => {
    const user = await createUser();
    const admin = await createAdmin();
    const id = await firstOpportunityId();
    expect((await put("opportunities", { id, body: { title: "Hacked title" }, cookie: user.cookie })).status).toBe(403);
    expect((await put("opportunities", { id: 99999, body: { title: "Whatever" }, cookie: admin.cookie })).status).toBe(404);
    expect((await q("select title from opportunities where id=$1", [id]))[0].title).not.toBe("Hacked title");
  });

  it("delete: non-admin 403 (row stays); admin deletes the row and its saved/application links cascade", async () => {
    const user = await createUser();
    const admin = await createAdmin();
    const id = await firstOpportunityId();
    await post("saved", { body: { opportunityId: id }, cookie: user.cookie });
    expect((await del("opportunities", { id, cookie: user.cookie })).status).toBe(403);
    expect(await q("select id from opportunities where id=$1", [id])).toHaveLength(1);
    expect((await del("opportunities", { id, cookie: admin.cookie })).status).toBe(200);
    expect(await q("select id from opportunities where id=$1", [id])).toHaveLength(0);
    expect(await q("select id from saved_opportunities where opportunity_id=$1", [id])).toHaveLength(0);
    expect((await get("opportunities", { id })).status).toBe(404);
  });
});
