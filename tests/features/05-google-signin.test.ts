import { afterAll, describe, expect, it } from "vitest";
import { get } from "../helpers/http";
import { closeDb } from "../helpers/db";

afterAll(closeDb);

// Real Google sign-in needs real Google credentials, which this project does not have.
// So we only test what we can prove: the app behaves safely when Google is NOT configured.
describe("FEATURE: Google sign-in (unconfigured behaviour only)", () => {
  it("me reports googleEnabled:false when no Google credentials are set", async () => {
    expect((await get("me")).json.googleEnabled).toBe(false);
  });

  it("starting Google sign-in redirects back to the app with a clear error, never to Google", async () => {
    const r = await get("google");
    expect([302, 303, 307, 308]).toContain(r.status);
    const loc = r.headers.get("location") ?? "";
    expect(loc).toContain("authError=");
    expect(loc).not.toContain("accounts.google.com");
  });

  it("the OAuth callback with no/forged state fails safely and creates no session", async () => {
    const r = await get("google-callback", { query: { code: "fake", state: "forged" } });
    expect([302, 303, 307, 308]).toContain(r.status);
    expect(r.headers.get("location") ?? "").toContain("authError=");
    expect(r.setCookie.join(";")).not.toMatch(/intop_session=[^;]+/);
  });
});
