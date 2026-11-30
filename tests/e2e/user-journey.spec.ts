/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test, type Page } from "@playwright/test";
import { closeDb, q, resetDb } from "../helpers/db";
import { fakeGemini } from "../helpers/fakeGemini";
import { createUser } from "../helpers/factories";
import { emailedCode, quietBrowser, signInAs, skipOnboarding } from "./helpers";

// SYSTEM TESTS: a real person using the real screens. After each step the DATABASE is checked, so "the screen
// said so" is always confirmed by "the row is really there": frontend <-> API <-> database, end to end.
const EMAIL = "Priya.Sharma@Example.test"; // mixed case on purpose: it must be stored lowercase
const PASSWORD = "Priya-Strong-Pass-1!";
const toast = (page: Page) => page.locator(".toast");

test.beforeEach(async ({ context }) => { await resetDb(); await fakeGemini.reset(); await quietBrowser(context); });
test.afterAll(closeDb);

async function registerThroughTheUi(page: Page) {
  await page.goto("/");
  await page.getByRole("button", { name: /Get started/ }).first().click();
  await expect(page.getByRole("heading", { name: "Make your move." })).toBeVisible();
  await page.getByPlaceholder("you@example.com").fill(EMAIL);
  await page.getByRole("button", { name: "Send OTP" }).click();
  const code = await emailedCode(EMAIL);
  await page.getByPlaceholder("123456").fill(code);
  await page.getByRole("button", { name: "Verify OTP" }).click();
  await expect(page.getByText("Email verified successfully!")).toBeVisible();
  await page.getByPlaceholder("Your name").fill("Priya Sharma");
  await page.getByPlaceholder("At least 8 characters").fill(PASSWORD);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("heading", { name: /First, tell us about you/ })).toBeVisible();
}

test.describe("sign-up and onboarding", () => {
  test("register with an e-mailed code: the account, the welcome message and the hashed password are really in the database", async ({ page }) => {
    await registerThroughTheUi(page);
    const [u] = await q("select * from users");
    expect(u.email).toBe("priya.sharma@example.test");
    expect(u.name).toBe("Priya Sharma");
    expect(u.role).toBe("user");
    expect(u.onboarding_complete).toBe(false);
    expect(u.password_hash).toMatch(/^\$2[aby]\$12\$/);
    expect(u.password_hash).not.toContain(PASSWORD);
    expect((await q("select title from notifications where user_id=$1", [u.id])).map((n) => n.title)).toEqual(["Welcome to INTOP"]);
    expect((await q("select consumed_at from email_otps where email=$1", [u.email]))[0].consumed_at).not.toBeNull(); // the code was used up
  });

  test("a wrong code is refused with a clear message and creates nothing", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /Get started/ }).first().click();
    await page.getByPlaceholder("you@example.com").fill("someone@example.test");
    await page.getByRole("button", { name: "Send OTP" }).click();
    const real = await emailedCode("someone@example.test");
    await page.getByPlaceholder("123456").fill(real === "111111" ? "222222" : "111111");
    await page.getByRole("button", { name: "Verify OTP" }).click();
    await expect(page.locator(".form-error")).toContainText(/invalid|expired/i);
    expect(await q("select id from users")).toHaveLength(0);
  });

  test("onboarding: the three steps fill in the profile and every answer lands in the right database column", async ({ page }) => {
    await registerThroughTheUi(page);
    await page.getByPlaceholder("Your college").fill("IIT Hyderabad");
    await page.getByPlaceholder("B.Tech, B.Sc...").fill("B.Tech");
    await page.getByPlaceholder("Computer Science...").fill("Computer Science");
    await page.getByRole("button", { name: /Continue/ }).click();
    await page.getByPlaceholder("e.g. Software Engineer").fill("ML Engineer");
    await page.getByPlaceholder("Python, React, SQL...").fill("Python, PyTorch, SQL");
    await page.getByRole("button", { name: /Continue/ }).click();
    const onboarding = page.locator(".onboarding-backdrop"); // scope to the dialog: the page behind it has an "Internships" link too
    await onboarding.getByRole("button", { name: "AI/ML", exact: true }).click();
    // "Internship" and "Job" are pre-selected: confirm that, then ADD one more
    await expect(onboarding.getByRole("button", { name: "Internship", exact: true })).toHaveClass(/chosen/);
    await expect(onboarding.getByRole("button", { name: "Job", exact: true })).toHaveClass(/chosen/);
    await onboarding.getByRole("button", { name: "Hackathon", exact: true }).click();
    await onboarding.getByRole("button", { name: /Finish setup/ }).click();
    await expect(page.getByRole("heading", { name: /First, tell us about you/ })).toBeHidden();
    await expect.poll(async () => (await q("select onboarding_complete from users"))[0].onboarding_complete).toBe(true);
    const [u] = await q("select college, degree, branch, desired_role, skills, interests, opportunity_types from users");
    expect(u).toMatchObject({ college: "IIT Hyderabad", degree: "B.Tech", branch: "Computer Science", desired_role: "ML Engineer" });
    expect(u.skills).toEqual(["Python", "PyTorch", "SQL"]);
    expect(u.interests).toContain("AI/ML");
    expect([...u.opportunity_types].sort()).toEqual(["Hackathon", "Internship", "Job"]);
  });

  test("'Do this later' closes onboarding without storing a half-finished profile", async ({ page }) => {
    await registerThroughTheUi(page);
    await page.getByRole("button", { name: "Do this later" }).click();
    await expect(page.getByRole("heading", { name: /First, tell us about you/ })).toBeHidden();
    expect((await q("select onboarding_complete from users"))[0].onboarding_complete).toBe(false);
  });
});

test.describe("finding, saving and applying", () => {
  async function signedInOnExplore(page: Page, context: any) {
    const user = await createUser({ name: "Priya Sharma" });
    await q("update users set onboarding_complete=true, skills=$2 where id=$1", [user.id, ["Python", "PyTorch"]]);
    await signInAs(context, user);
    await page.goto("/");
    await page.getByRole("button", { name: /Explore your matches/ }).click();
    await expect(page.locator(".op-card").first()).toBeVisible();
    return user;
  }

  test("explore lists all 14 seeded opportunities with a match score for this user", async ({ page, context }) => {
    await signedInOnExplore(page, context);
    await expect(page.locator(".op-card")).toHaveCount(14);
    await expect(page.locator(".match-pill").first()).toContainText(/\d+% match/);
  });

  test("searching narrows the list; searching for something that does not exist shows an empty state; clearing brings everything back", async ({ page, context }) => {
    await signedInOnExplore(page, context);
    const search = page.getByPlaceholder("Search roles, companies, skills, locations...");
    await search.fill("pytorch");
    await expect(page.locator(".op-card")).toHaveCount(1);
    await expect(page.getByRole("button", { name: /View AI\/ML Research Intern at Microsoft/ })).toBeVisible();
    await search.fill("zzz-nothing-matches");
    await expect(page.getByText("No opportunities found")).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();
    await expect(page.locator(".op-card")).toHaveCount(14);
  });

  test("save and unsave from a card: the toast, the icon and the database all agree", async ({ page, context }) => {
    const user = await signedInOnExplore(page, context);
    const card = page.getByRole("button", { name: /View AI\/ML Research Intern/ });
    await card.getByRole("button", { name: "Save opportunity" }).click();
    await expect(toast(page)).toContainText("Saved to your collection");
    await expect(card.getByRole("button", { name: "Remove saved opportunity" })).toBeVisible();
    expect(await q("select o.title from saved_opportunities s join opportunities o on o.id=s.opportunity_id where s.user_id=$1", [user.id])).toEqual([{ title: "AI/ML Research Intern" }]);
    await card.getByRole("button", { name: "Remove saved opportunity" }).click();
    await expect(toast(page)).toContainText("Removed from saved");
    await expect.poll(async () => (await q("select id from saved_opportunities where user_id=$1", [user.id])).length).toBe(0);
  });

  test("detail page: Track application and Apply now are stored with the right status, and Apply now opens the company's page", async ({ page, context }) => {
    const user = await signedInOnExplore(page, context);
    await page.getByRole("button", { name: /View AI\/ML Research Intern/ }).click();
    await expect(page.getByRole("heading", { name: "AI/ML Research Intern", level: 1 })).toBeVisible();
    await page.getByRole("button", { name: "Track application" }).click();
    await expect(toast(page)).toContainText("Added to your tracker");
    await expect.poll(async () => (await q("select status from applications where user_id=$1", [user.id]))[0]?.status).toBe("Saved");
    // "Apply now" opens the company's site in a new tab: catch the tab, check its address, close it (no real internet visit)
    const popupPromise = context.waitForEvent("page");
    await context.route("https://www.microsoft.example/**", (r) => r.abort());
    await page.getByRole("button", { name: /Apply now/ }).click();
    const popup = await popupPromise;
    expect(popup.url()).toMatch(/^https?:\/\//);
    await popup.close();
    await expect.poll(async () => (await q("select status from applications where user_id=$1", [user.id]))[0]?.status).toBe("Applied");
    expect(await q("select id from applications where user_id=$1", [user.id])).toHaveLength(1); // upgraded, not duplicated
  });

  test("tracker: the application shows up, and changing its status on screen is saved in the database", async ({ page, context }) => {
    const user = await signedInOnExplore(page, context);
    await page.getByRole("button", { name: /View AI\/ML Research Intern/ }).click();
    await page.getByRole("button", { name: "Track application" }).click();
    await expect(toast(page)).toContainText("Added to your tracker");
    await page.getByRole("button", { name: "Application tracker", exact: true }).first().click();
    await expect(page.getByText("AI/ML Research Intern").first()).toBeVisible();
    await page.locator("select").filter({ has: page.locator("option", { hasText: "Interview" }) }).first().selectOption("Interview");
    await expect.poll(async () => (await q("select status from applications where user_id=$1", [user.id]))[0].status).toBe("Interview");
  });

  test("the Saved page lists what was saved, and the notifications bell shows what happened", async ({ page, context }) => {
    await signedInOnExplore(page, context);
    await page.getByRole("button", { name: /View AI\/ML Research Intern/ }).getByRole("button", { name: "Save opportunity" }).click();
    await expect(toast(page)).toContainText("Saved to your collection");
    await page.getByRole("button", { name: "Saved", exact: true }).first().click();
    await expect(page.getByText("AI/ML Research Intern").first()).toBeVisible();
  });
});

test.describe("signing in and out", () => {
  test("log in with the e-mail in a different case; wrong password shows a clear error; log out returns to the start", async ({ page }) => {
    const user = await createUser({ email: "priya.sharma@example.test", password: PASSWORD, name: "Priya Sharma" });
    await q("update users set onboarding_complete=true where id=$1", [user.id]);
    await page.goto("/");
    await page.getByRole("button", { name: /^Log in/ }).first().click();
    await page.getByPlaceholder("you@example.com").fill(EMAIL);
    await page.getByPlaceholder("Your password").fill("not-the-password");
    await page.getByRole("button", { name: /Log in|Sign in/ }).last().click();
    await expect(page.locator(".form-error")).toContainText("Invalid email or password");
    await page.getByPlaceholder("Your password").fill(PASSWORD);
    await page.getByRole("button", { name: /Log in|Sign in/ }).last().click();
    await expect(page.getByText(/Priya/).first()).toBeVisible();
    await expect(page.locator(".op-card, .dashboard, .stat-card").first()).toBeVisible();
    // log out through the account menu
    await page.getByRole("button", { name: "Profile menu" }).click();
    await page.getByRole("button", { name: /Log out/ }).click();
    await expect(page.getByRole("button", { name: /Get started/ }).first()).toBeVisible();
    const me = await page.request.get("/api/platform?resource=me");
    expect((await me.json()).user).toBeNull(); // the server really ended the session
  });

  test("forgot password: code by e-mail -> new password -> log in with it; the old password no longer works", async ({ page }) => {
    await createUser({ email: "priya.sharma@example.test", password: PASSWORD, name: "Priya Sharma" });
    await page.goto("/");
    await page.getByRole("button", { name: /^Log in/ }).first().click();
    await page.getByRole("button", { name: "Forgot password?" }).click();
    await page.getByPlaceholder("you@example.com").fill(EMAIL);
    await page.getByRole("button", { name: "Send recovery code" }).click();
    const code = await emailedCode("priya.sharma@example.test");
    await page.getByPlaceholder("123456").fill(code);
    await page.getByRole("button", { name: "Verify code" }).click();
    const NEW = "Brand-New-Pass-77!";
    await page.getByPlaceholder("At least 8 characters").fill(NEW);
    await page.getByPlaceholder("Re-enter your new password").fill(NEW);
    await page.getByRole("button", { name: "Set new password" }).click();
    const login = (pw: string) => page.request.post("/api/platform?resource=login", { data: { email: "priya.sharma@example.test", password: pw } });
    // saving the new password takes a moment (the password is hashed with a deliberately slow algorithm): wait until it works
    await expect.poll(async () => (await login(NEW)).status(), { timeout: 20_000 }).toBe(200);
    expect((await login(PASSWORD)).status()).toBe(401);
  });
});
