import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { BASE } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { opportunityList } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: health check", () => {
  it("GET /api/health returns 200 {ok:true} when the database is reachable", async () => {
    const r = await fetch(`${BASE()}/api/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ ok: true });
  });

  it("the test server writes to the TEST database (isolation check)", async () => {
    // First opportunities request seeds 14 rows. They must land in intop_test, not intop_dev.
    const list = await opportunityList();
    expect(list.length).toBe(14);
    const [{ count }] = await q<{ count: string }>("select count(*) from opportunities");
    expect(Number(count)).toBe(14);
    const [{ current_database }] = await q<{ current_database: string }>("select current_database()");
    expect(current_database).toBe("intop_test");
  });
});
