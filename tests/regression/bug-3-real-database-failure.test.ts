import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { post } from "../helpers/http";
import { closeDb, q, resetDb } from "../helpers/db";
import { PASSWORD, createUser, firstOpportunityId, verificationToken } from "../helpers/factories";

// REGRESSION for BUG-3: the app used to catch database errors and answer "success" from fake in-memory data.
// Here Postgres is made to REALLY fail (a trigger that raises an error on every notification insert),
// which is what a full disk, a lock timeout or a bug in a trigger looks like to the app.
const FAIL_ON_NOTIFICATIONS = `
  create or replace function simulate_db_failure() returns trigger language plpgsql as
  $$ begin raise exception 'simulated database failure'; end $$;
  create trigger simulate_db_failure_trg before insert on notifications for each row execute function simulate_db_failure();`;

beforeEach(async () => {
  await resetDb();
  await q("drop trigger if exists simulate_db_failure_trg on notifications");
});
afterEach(() => q("drop trigger if exists simulate_db_failure_trg on notifications"));
afterAll(closeDb);

describe("REGRESSION BUG-3: real database failures are reported honestly and leave no half-saved data", () => {
  it("register: a failure while saving returns a 5xx, sets no cookie, and the user row is rolled back", async () => {
    await q(FAIL_ON_NOTIFICATIONS);
    const email = "rollback@example.test";
    const r = await post("register", { body: { name: "Roll Back", email, password: PASSWORD, verificationToken: await verificationToken(email) } });
    expect(r.status).toBe(500);
    expect(r.cookie).toBe("");
    expect(await q("select id from users where email=$1", [email])).toHaveLength(0); // atomic: no orphan user
  });

  it("track application: a failure rolls back the application too (no row without its notification)", async () => {
    const u = await createUser();
    const opId = await firstOpportunityId();
    await q(FAIL_ON_NOTIFICATIONS);
    const r = await post("applications", { body: { opportunityId: opId }, cookie: u.cookie });
    expect(r.status).toBe(500);
    expect(await q("select id from applications where user_id=$1", [u.id])).toHaveLength(0);
  });

  it("the error response leaks no SQL, no trigger text, and no password hash", async () => {
    await q(FAIL_ON_NOTIFICATIONS);
    const email = "leakcheck@example.test";
    const r = await post("register", { body: { name: "Leak Check", email, password: PASSWORD, verificationToken: await verificationToken(email) } });
    const text = r.text;
    expect(text).not.toMatch(/simulated|insert into|params|\$2[aby]\$|password_hash/i);
    expect(r.json.error).toMatch(/something went wrong/i);
  });

  it("the server log records the failure as structured JSON but never the password or its hash", async () => {
    await q(FAIL_ON_NOTIFICATIONS);
    const email = "logcheck@example.test";
    await post("register", { body: { name: "Log Check", email, password: PASSWORD, verificationToken: await verificationToken(email) } });
    await new Promise((r) => setTimeout(r, 300)); // let the log line reach the file
    const log = readFileSync("test-results/next-server.log", "utf8");
    expect(log).toMatch(/"event":"api_error"[^\n]*"resource":"register"/);
    expect(log).not.toContain(PASSWORD);
    expect(log).not.toMatch(/\$2[aby]\$12\$/); // no bcrypt hash anywhere in the log
  });
});
