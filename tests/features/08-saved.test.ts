import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { del, get, post, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser, opportunityList } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: saved opportunities (bookmarks + notes)", () => {
  it("save writes one row; saving the same item twice does not duplicate; list joins the opportunity", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    expect((await post("saved", { body: { opportunityId: op.id }, cookie: u.cookie })).status).toBe(200);
    expect((await post("saved", { body: { opportunityId: op.id }, cookie: u.cookie })).status).toBe(200);
    expect(await q("select * from saved_opportunities where user_id=$1", [u.id])).toHaveLength(1);
    const list = await get("saved", { cookie: u.cookie });
    expect(list.json.saved).toHaveLength(1);
    expect(list.json.saved[0].opportunity.title).toBe(op.title);
  });

  it("save needs login (401), a real opportunity (404), and a valid id (404)", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    expect((await post("saved", { body: { opportunityId: op.id } })).status).toBe(401);
    expect((await post("saved", { body: { opportunityId: 999999 }, cookie: u.cookie })).status).toBe(404);
    expect((await post("saved", { body: { opportunityId: "abc" }, cookie: u.cookie })).status).toBe(404);
    expect(await q("select id from saved_opportunities")).toHaveLength(0);
  });

  it("notes are saved by saved-row id and capped at 2000 characters", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    await post("saved", { body: { opportunityId: op.id }, cookie: u.cookie });
    const [row] = await q("select id from saved_opportunities where user_id=$1", [u.id]);
    expect((await put("saved", { id: row.id, body: { notes: "Call recruiter Friday" }, cookie: u.cookie })).status).toBe(200);
    expect((await q("select notes from saved_opportunities where id=$1", [row.id]))[0].notes).toBe("Call recruiter Friday");
    await put("saved", { id: row.id, body: { notes: "x".repeat(5000) }, cookie: u.cookie });
    expect((await q("select length(notes)::int l from saved_opportunities where id=$1", [row.id]))[0].l).toBe(2000);
  });

  it("delete removes the bookmark by opportunity id", async () => {
    const u = await createUser();
    const [op] = await opportunityList();
    await post("saved", { body: { opportunityId: op.id }, cookie: u.cookie });
    expect((await del("saved", { id: op.id, cookie: u.cookie })).status).toBe(200);
    expect(await q("select id from saved_opportunities where user_id=$1", [u.id])).toHaveLength(0);
  });

  it("ACCESS CONTROL: user B cannot see, edit or delete user A's saved items by guessing ids", async () => {
    const a = await createUser();
    const b = await createUser();
    const [op] = await opportunityList();
    await post("saved", { body: { opportunityId: op.id }, cookie: a.cookie });
    const [row] = await q("select id from saved_opportunities where user_id=$1", [a.id]);

    expect((await get("saved", { cookie: b.cookie })).json.saved).toEqual([]);
    expect((await put("saved", { id: row.id, body: { notes: "pwned" }, cookie: b.cookie })).status).toBe(404);
    await del("saved", { id: op.id, cookie: b.cookie });
    const after = await q("select notes from saved_opportunities where id=$1", [row.id]);
    expect(after).toHaveLength(1); // still there
    expect(after[0].notes).not.toBe("pwned");
  });
});
