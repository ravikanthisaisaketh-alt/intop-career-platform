/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get } from "../helpers/http";
import { closeDb, resetDb } from "../helpers/db";
import { opportunityList } from "../helpers/factories";

// REGRESSION for BUG-14 (found by the new-user integration journey): when a search matched no text field, the app fell back to
// searching skills lists but IGNORED the type/mode/location filters, so "Internship + python" also returned Jobs.
beforeEach(async () => { await resetDb(); await opportunityList(); });
afterAll(closeDb);

const search = async (query: Record<string, string>) => (await get("opportunities", { query })).json.opportunities as any[];

describe("REGRESSION BUG-14: filters always apply, whether the search matched text or only skills", () => {
  it("a skill search WITHOUT filters finds several kinds of listing (so the filter test below is meaningful)", async () => {
    const all = await search({ search: "python" });
    expect(new Set(all.map((o) => o.type)).size).toBeGreaterThan(1);
  });
  it("skill search + type filter returns only that type", async () => {
    const r = await search({ search: "python", type: "Internship" });
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((o) => o.type === "Internship")).toBe(true);
    expect(r.every((o) => o.skills.some((s: string) => /python/i.test(s)))).toBe(true);
  });
  it("skill search + mode filter, and + location filter, and all three together", async () => {
    const remote = await search({ search: "python", mode: "Remote" });
    expect(remote.length).toBeGreaterThan(0);
    expect(remote.every((o) => o.mode === "Remote")).toBe(true);
    const hyd = await search({ search: "python", location: "Hyderabad" });
    expect(hyd.length).toBeGreaterThan(0);
    expect(hyd.every((o) => /hyderabad/i.test(o.location))).toBe(true);
    const all3 = await search({ search: "python", type: "Internship", mode: "Hybrid", location: "Hyderabad" });
    expect(all3.every((o) => o.type === "Internship" && o.mode === "Hybrid" && /hyderabad/i.test(o.location))).toBe(true);
  });
  it("a filter that excludes every skill match gives an empty list, not the unfiltered matches", async () => {
    expect(await search({ search: "pytorch", type: "Job" })).toEqual([]); // the only PyTorch listing is an Internship
  });
  it("'All' and an absent filter mean no filter, in both search paths", async () => {
    const a = await search({ search: "pytorch", type: "All", mode: "All", location: "All" });
    const b = await search({ search: "pytorch" });
    expect(a.map((o) => o.id)).toEqual(b.map((o) => o.id));
    expect(a.length).toBeGreaterThan(0);
  });
  it("text matches still win over the skill fallback, and filters apply to them too", async () => {
    const r = await search({ search: "research", type: "Internship" });
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((o) => o.type === "Internship" && `${o.title} ${o.company} ${o.location} ${o.description}`.toLowerCase().includes("research"))).toBe(true);
  });
  it("nothing matches anywhere -> empty list (never everything)", async () => {
    expect(await search({ search: "zzz-no-such-thing-zzz" })).toEqual([]);
    expect(await search({ search: "zzz-no-such-thing-zzz", type: "Job" })).toEqual([]);
  });
});
