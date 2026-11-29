import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, post } from "../helpers/http";
import { closeDb, resetDb } from "../helpers/db";
import { createAdmin, createUser, firstOpportunityId } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: admin dashboard", () => {
  it("anonymous gets 401, a normal user gets 403", async () => {
    const u = await createUser();
    expect((await get("admin")).status).toBe(401);
    expect((await get("admin", { cookie: u.cookie })).status).toBe(403);
  });

  it("admin sees all users, opportunities and applications, and no password hashes", async () => {
    const admin = await createAdmin();
    const u = await createUser();
    const id = await firstOpportunityId();
    await post("applications", { body: { opportunityId: id }, cookie: u.cookie });
    const r = await get("admin", { cookie: admin.cookie });
    expect(r.status).toBe(200);
    expect(r.json.users).toHaveLength(2);
    expect(r.json.opportunities).toHaveLength(14);
    expect(r.json.applications).toHaveLength(1);
    expect(JSON.stringify(r.json)).not.toMatch(/passwordHash|password_hash|\$2[aby]\$/);
  });
});
