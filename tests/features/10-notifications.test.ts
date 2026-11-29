import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { get, put } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { createUser } from "../helpers/factories";

beforeEach(resetDb);
afterAll(closeDb);

describe("FEATURE: notifications", () => {
  it("lists only the signed-in user's notifications, newest first", async () => {
    const a = await createUser();
    const b = await createUser();
    await q(`insert into notifications (user_id, title, message, created_at) values ($1,'old','m', now() - interval '1 hour'), ($1,'new','m', now()), ($2,'b-only','m', now())`, [a.id, b.id]);
    const r = await get("notifications", { cookie: a.cookie });
    expect(r.status).toBe(200);
    expect(r.json.notifications.map((n: any) => n.title)).toEqual(["new", "old"]);
    expect(r.json.notifications.every((n: any) => n.userId === a.id)).toBe(true);
  });

  it("mark-all-read updates only the caller's rows", async () => {
    const a = await createUser();
    const b = await createUser();
    await q(`insert into notifications (user_id, title, message) values ($1,'a1','m'), ($1,'a2','m'), ($2,'b1','m')`, [a.id, b.id]);
    expect((await put("notifications", { cookie: a.cookie })).status).toBe(200);
    const aRows = await q("select read from notifications where user_id=$1", [a.id]);
    const bRows = await q("select read from notifications where user_id=$1", [b.id]);
    expect(aRows.every((n) => n.read === true)).toBe(true);
    expect(bRows.every((n) => n.read === false)).toBe(true); // B untouched
  });

  it("requires login", async () => {
    expect((await get("notifications")).status).toBe(401);
    expect((await put("notifications")).status).toBe(401);
  });
});
