import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, opportunityList } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: browse, search and filter opportunities", () => {
  it("first request seeds exactly 14 opportunities; a second request does not duplicate them", async () => {
    expect(await opportunityList()).toHaveLength(14);
    expect(await opportunityList()).toHaveLength(14);
    const [{ count }] = await q("select count(*)::int as count from opportunities");
    expect(count).toBe(14);
  });

  it("every listed opportunity has the fields the UI needs and a match score 0-99", async () => {
    for (const o of await opportunityList()) {
      expect(typeof o.title).toBe("string");
      expect(typeof o.company).toBe("string");
      expect(Array.isArray(o.skills)).toBe(true);
      expect(o.applicationUrl).toMatch(/^https?:\/\//);
      expect(o.match).toBeGreaterThan(0);
      expect(o.match).toBeLessThanOrEqual(99);
    }
  });

  it("search matches title/company/description (case-insensitive) and falls back to skills", async () => {
    await opportunityList();
    const byTitle = await get("opportunities", { query: { search: "research" } });
    expect(byTitle.json.opportunities.length).toBeGreaterThan(0);
    for (const o of byTitle.json.opportunities) {
      expect(`${o.title} ${o.company} ${o.location} ${o.description}`.toLowerCase()).toContain("research");
    }
    const bySkill = await get("opportunities", { query: { search: "pytorch" } });
    expect(bySkill.json.opportunities.length).toBeGreaterThan(0);
    expect(bySkill.json.opportunities.every((o: any) => o.skills.some((s: string) => s.toLowerCase().includes("pytorch")))).toBe(true);
    const none = await get("opportunities", { query: { search: "zzzz-no-such-thing" } });
    expect(none.json.opportunities).toEqual([]);
  });

  it("type and mode filters return only matching rows; 'All' means no filter", async () => {
    const all = await opportunityList();
    const type = all[0].type;
    const t = await get("opportunities", { query: { type } });
    expect(t.json.opportunities.length).toBeGreaterThan(0);
    expect(t.json.opportunities.every((o: any) => o.type === type)).toBe(true);
    const m = await get("opportunities", { query: { mode: "Remote" } });
    expect(m.json.opportunities.every((o: any) => o.mode === "Remote")).toBe(true);
    expect((await get("opportunities", { query: { type: "All", mode: "All", location: "All" } })).json.opportunities).toHaveLength(14);
  });

  it("[BUG-9] search treats % and _ as plain text, not SQL wildcards", async () => {
    await opportunityList();
    const r = await get("opportunities", { query: { search: "%" } });
    expect(r.json.opportunities).toEqual([]); // no listing contains a literal percent sign
  });

  it("opportunity by id returns the row + match; unknown or non-numeric ids give 404", async () => {
    const [first] = await opportunityList();
    const ok = await get("opportunities", { id: first.id });
    expect(ok.status).toBe(200);
    expect(ok.json.opportunity.id).toBe(first.id);
    expect(typeof ok.json.match).toBe("number");
    expect((await get("opportunities", { id: 999999 })).status).toBe(404);
    expect((await get("opportunities", { id: "abc" })).status).toBe(404);
    expect((await get("opportunities", { id: "1; drop table users" })).status).toBe(404);
    expect((await q("select count(*)::int c from information_schema.tables where table_name='users'"))[0].c).toBe(1);
  });

  it("match score is higher for a profile whose skills overlap the listing", async () => {
    const list = await opportunityList();
    const target = list.find((o: any) => o.skills.length > 0)!;
    const u = await createUser();
    const before = (await get("opportunities", { id: target.id, cookie: u.cookie })).json.match;
    await put("profile", { cookie: u.cookie, body: { skills: target.skills, opportunityTypes: [target.type] } });
    const after = (await get("opportunities", { id: target.id, cookie: u.cookie })).json.match;
    expect(after).toBeGreaterThan(before);
    expect(after).toBeLessThanOrEqual(99);
  });
});
