import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, opportunityList } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

const STATUSES = ["Saved", "Applied", "Assessment", "Interview", "Shortlisted", "Rejected", "Offer"];

describe("FEATURE: application tracker", () => {
  it("tracking an opportunity creates one row (default 'Applied') and a notification", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    expect((await post("applications", { body: { opportunityId: op.id }, cookie: u.cookie })).status).toBe(200);
    const rows = await q("select * from applications where user_id=$1", [u.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("Applied");
    const notes = await q("select message from notifications where user_id=$1", [u.id]);
    expect(notes.some((n) => n.message.includes(op.title))).toBe(true);
  });

  it("tracking the same opportunity again updates the status instead of creating a duplicate", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    await post("applications", { body: { opportunityId: op.id }, cookie: u.cookie });
    await post("applications", { body: { opportunityId: op.id, status: "Interview" }, cookie: u.cookie });
    const rows = await q("select status from applications where user_id=$1", [u.id]);
    expect(rows).toEqual([{ status: "Interview" }]);
  });

  it("every allowed status can be set and persisted; an invalid status is refused (400)", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    await post("applications", { body: { opportunityId: op.id }, cookie: u.cookie });
    const [{ id }] = await q("select id from applications where user_id=$1", [u.id]);
    for (const s of STATUSES) {
      const r = await put("applications", { id, body: { status: s, notes: `now ${s}` }, cookie: u.cookie });
      expect(r.status, s).toBe(200);
      const [row] = await q("select status, notes from applications where id=$1", [id]);
      expect(row).toEqual({ status: s, notes: `now ${s}` });
    }
    expect((await put("applications", { id, body: { status: "Hired!!" }, cookie: u.cookie })).status).toBe(400);
    expect((await q("select status from applications where id=$1", [id]))[0].status).toBe("Offer");
  });

  it("[BUG-7] creating with an invalid status is refused instead of silently becoming 'Applied'", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    const r = await post("applications", { body: { opportunityId: op.id, status: "Hacked" }, cookie: u.cookie });
    expect(r.status).toBe(400);
  });

  it("tracking needs login (401) and a real opportunity (404); list joins the opportunity", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    expect((await post("applications", { body: { opportunityId: op.id } })).status).toBe(401);
    expect((await post("applications", { body: { opportunityId: 424242 }, cookie: u.cookie })).status).toBe(404);
    await post("applications", { body: { opportunityId: op.id }, cookie: u.cookie });
    const list = await get("applications", { cookie: u.cookie });
    expect(list.json.applications).toHaveLength(1);
    expect(list.json.applications[0].opportunity.id).toBe(op.id);
  });

  it("ACCESS CONTROL: user B cannot read or change user A's applications by guessing ids", async () => {
    const a = await createUser();
    const b = await createUser();
    const [op] = await opportunityList();
    await post("applications", { body: { opportunityId: op.id }, cookie: a.cookie });
    const [{ id }] = await q("select id from applications where user_id=$1", [a.id]);
    expect((await get("applications", { cookie: b.cookie })).json.applications).toEqual([]);
    expect((await put("applications", { id, body: { status: "Rejected", notes: "pwned" }, cookie: b.cookie })).status).toBe(404);
    expect((await q("select status, notes from applications where id=$1", [id]))[0]).toEqual({ status: "Applied", notes: "" });
  });
});
