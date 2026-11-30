/* eslint-disable @typescript-eslint/no-explicit-any */
import { expect, test, type Page } from "@playwright/test";
import { closeDb, q, resetDb } from "../helpers/db";
import { fakeGemini } from "../helpers/fakeGemini";
import { input, lastBotText, newSignedInUser, openAssistant, quietBrowser } from "./helpers";

// SYSTEM TESTS for the floating chat assistant, in a real browser. The AI provider is the labelled fault-injecting fake
// (so every case is scripted and free); the last test uses the REAL Gemini model.
const PLAN = "A strong plan: build two projects with Python and PyTorch, then apply to the AI/ML Research Intern role at Microsoft. I can also review your resume.";
const send = async (page: Page, text: string) => { await input(page).fill(text); await input(page).press("Enter"); };
const stopButton = (page: Page) => page.getByRole("button", { name: "Stop the answer" });
const sendButton = (page: Page) => page.getByRole("button", { name: "Send message" });

test.beforeEach(async ({ context }) => { await resetDb(); await fakeGemini.reset(); await quietBrowser(context); });
test.afterAll(closeDb);

test.describe("the round bot button", () => {
  test("is on the landing page for visitors: a round button with the bot picture, bottom right, fully on screen", async ({ page }) => {
    await page.goto("/");
    const fab = page.getByTestId("chat-fab");
    await expect(fab).toBeVisible();
    const box = (await fab.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(56);
    expect(Math.abs(box.width - box.height)).toBeLessThan(1); // round
    const view = page.viewportSize()!;
    expect(box.x + box.width).toBeLessThanOrEqual(view.width);
    expect(box.y + box.height).toBeLessThanOrEqual(view.height);
    expect(box.x).toBeGreaterThan(view.width / 2);
    expect(box.y).toBeGreaterThan(view.height / 2); // bottom right
    expect(await fab.evaluate((el) => getComputedStyle(el).borderRadius)).toBe("50%");
    const loaded = await fab.locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
    expect(loaded).toBe(true); // the picture really loaded
    await expect(fab).toHaveAccessibleName("Open the career assistant");
    await expect(fab).toHaveAttribute("aria-expanded", "false");
  });

  test("first-time visitors get a small speech bubble once; dismissing it keeps it away", async ({ page, context }) => {
    await context.addInitScript(() => { // runs after quietBrowser's script: forget "seen" ONCE per tab, so a reload keeps what the user chose
      if (!sessionStorage.getItem("test_hint_reset")) { localStorage.removeItem("intop_chat_hint_seen"); sessionStorage.setItem("test_hint_reset", "1"); }
    });
    await page.goto("/");
    const hint = page.getByText("Need help finding your next opportunity?");
    await expect(hint).toBeVisible({ timeout: 8000 });
    await page.getByRole("button", { name: "Dismiss" }).first().click();
    await expect(hint).toBeHidden();
    await page.reload();
    await page.waitForTimeout(4500);
    await expect(hint).toBeHidden(); // remembered
  });

  test("is present on EVERY page of the app, not only the landing page", async ({ page, context }) => {
    await newSignedInUser(context, { name: "Every Page" });
    await page.goto("/");
    await expect(page.getByTestId("chat-fab")).toBeVisible();
    for (const view of ["Saved", "Application tracker", "AI career assistant", "Resume studio"]) {
      await page.getByRole("button", { name: view, exact: true }).first().click();
      await expect(page.getByTestId("chat-fab"), `on the ${view} page`).toBeVisible();
    }
    await page.getByRole("button", { name: /^Profile/ }).first().click().catch(() => undefined); // via the account menu or bottom bar
    await expect(page.getByTestId("chat-fab")).toBeVisible();
  });
});

test.describe("opening, closing and the keyboard", () => {
  test("click opens a dialog with the input focused; X, the button and Esc all close it, and focus returns to the button", async ({ page, context }) => {
    await newSignedInUser(context);
    await page.goto("/");
    const dialog = await openAssistant(page);
    await expect(dialog).toHaveAttribute("role", "dialog");
    await expect(dialog).toHaveAccessibleName("INTOP career assistant");
    await expect(page.getByTestId("chat-fab")).toHaveAttribute("aria-expanded", "true");
    await expect(input(page)).toBeFocused();
    await page.getByRole("button", { name: "Close chat" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("chat-fab")).toBeFocused();
    await page.getByTestId("chat-fab").click();
    await expect(dialog).toBeVisible();
    await page.getByTestId("chat-fab").click(); // the same button toggles
    await expect(dialog).toBeHidden();
    await page.getByTestId("chat-fab").click();
    await expect(input(page)).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(page.getByTestId("chat-fab")).toBeFocused();
  });

  test("Enter sends, Shift+Enter makes a new line; an empty message cannot be sent", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "Got it." });
    await page.goto("/");
    await openAssistant(page);
    await expect(sendButton(page)).toBeDisabled();
    await input(page).fill("   ");
    await expect(sendButton(page)).toBeDisabled();
    await input(page).fill("first line");
    await input(page).press("Shift+Enter");
    await input(page).pressSequentially("second line");
    await expect(input(page)).toHaveValue("first line\nsecond line");
    expect(await fakeGemini.log()).toHaveLength(0); // nothing was sent yet
    await input(page).press("Enter");
    await expect(page.getByTestId("chat-user").last()).toHaveText("first line\nsecond line");
    await expect(lastBotText(page)).toHaveText("Got it.");
    await expect(input(page)).toHaveValue("");
  });

  test("a message over 1000 characters shows a counter, is refused politely and never reaches the server", async ({ page, context }) => {
    await newSignedInUser(context);
    await page.goto("/");
    await openAssistant(page);
    await input(page).fill("x".repeat(850));
    await expect(page.getByText("850/1000")).toBeVisible();
    await input(page).fill("y".repeat(1100));
    await expect(page.getByText("1100/1000")).toHaveClass(/over/);
    await input(page).press("Enter");
    await expect(page.getByTestId("chat-error")).toContainText("under 1000 characters");
    expect(await fakeGemini.log()).toHaveLength(0);
  });
});

test.describe("a live conversation", () => {
  test("starter questions adapt to the profile; a click sends one", async ({ page, context }) => {
    await newSignedInUser(context, { skills: ["Python", "PyTorch", "SQL"], desiredRole: "ML Engineer" });
    await fakeGemini.rule({ type: "ok", text: PLAN });
    await page.goto("/");
    await openAssistant(page);
    const starters = page.getByLabel("Suggested questions");
    await expect(starters.getByRole("button", { name: /match my skills \(Python, PyTorch\)/ })).toBeVisible();
    await expect(starters.getByRole("button", { name: /become a ML Engineer/ })).toBeVisible();
    await starters.getByRole("button", { name: /match my skills/ }).click();
    await expect(page.getByTestId("chat-user").last()).toContainText("Which listings match my skills");
    await expect(lastBotText(page)).toContainText("AI/ML Research Intern");
    await expect(starters).toBeHidden(); // the conversation has started
  });

  test("the answer appears gradually (typing dots first, then growing text, a Stop button while it writes), not all at once", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: PLAN + " " + PLAN, chunkDelayMs: 140, delayMs: 700 });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Give me a plan");
    await expect(page.getByLabel("The assistant is typing")).toBeVisible(); // before the first word
    await expect(stopButton(page)).toBeVisible();
    const lengths = new Set<number>();
    await expect.poll(async () => { lengths.add((await lastBotText(page).innerText()).length); return stopButton(page).count(); }, { timeout: 25_000, intervals: [50] }).toBe(0);
    expect(lengths.size).toBeGreaterThanOrEqual(5); // the text grew through several stages
    await expect(lastBotText(page)).toContainText("review your resume");
    await expect(page.getByLabel("The assistant is typing")).toBeHidden();
    await expect(sendButton(page)).toBeVisible();
  });

  test("remembers the conversation: the second answer is based on the first exchange", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "Nice to meet you, Zaphod." });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "My name is Zaphod");
    await expect(lastBotText(page)).toHaveText("Nice to meet you, Zaphod.");
    await send(page, "What is my name?");
    await expect(page.getByTestId("chat-assistant")).toHaveCount(2);
    const turns = (await fakeGemini.log())[1].body.contents.map((c: any) => c.parts[0].text);
    expect(turns).toEqual(["My name is Zaphod", "Nice to meet you, Zaphod.", "What is my name?"]);
  });

  test("a listing the answer mentions becomes a clickable card that opens that listing", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: PLAN });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Which internship fits me?");
    const card = page.getByRole("button", { name: "AI/ML Research Intern · Microsoft" });
    await expect(card).toBeVisible();
    await card.click();
    await expect(page.getByRole("heading", { name: /AI\/ML Research Intern/ }).first()).toBeVisible(); // the listing's detail page
    await expect(page.getByTestId("chat-fab")).toBeVisible(); // the assistant is still there
  });

  test("Stop ends the answer, keeps what was written marked '(stopped)', saves nothing, and the next question works", async ({ page, context }) => {
    const user = await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: PLAN + " " + PLAN, chunkDelayMs: 300 }, { times: 1 });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "A long answer please");
    await expect.poll(async () => (await lastBotText(page).innerText()).length, { timeout: 15_000 }).toBeGreaterThan(10);
    await stopButton(page).click();
    await expect(lastBotText(page)).toContainText("(stopped)");
    await expect(sendButton(page)).toBeVisible();
    await expect(stopButton(page)).toBeHidden();
    await page.waitForTimeout(700);
    expect(await q("select id from chat_messages where user_id=$1", [user.id])).toHaveLength(0);
    await fakeGemini.reset(); await fakeGemini.rule({ type: "ok", text: "Fresh answer." });
    await send(page, "Another question");
    await expect(lastBotText(page)).toHaveText("Fresh answer.");
  });

  test("New chat clears the screen and the saved conversation", async ({ page, context }) => {
    const user = await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "An answer." });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Hello there");
    await expect(lastBotText(page)).toHaveText("An answer.");
    expect(await q("select id from chat_messages where user_id=$1", [user.id])).toHaveLength(2);
    await page.getByRole("button", { name: "Start a new conversation" }).click();
    await expect(page.getByTestId("chat-user")).toHaveCount(0);
    await expect(page.getByLabel("Suggested questions")).toBeVisible(); // back to the start
    expect(await q("select id from chat_messages where user_id=$1", [user.id])).toHaveLength(0);
  });

  test("the conversation and the open window survive a page reload", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "Remember this answer." });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Remember this question");
    await expect(lastBotText(page)).toHaveText("Remember this answer.");
    await page.reload();
    await expect(page.getByTestId("chat-widget")).toBeVisible(); // still open in this tab
    await expect(page.getByTestId("chat-user").last()).toHaveText("Remember this question");
    await expect(lastBotText(page)).toHaveText("Remember this answer.");
  });

  test("it is the SAME conversation on the full-page Assistant", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "Shared answer." });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Shared question");
    await expect(lastBotText(page)).toHaveText("Shared answer.");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "AI career assistant", exact: true }).first().click();
    const pagePanel = page.locator(".assistant-layout").getByTestId("chat-panel");
    await expect(pagePanel.getByTestId("chat-user").last()).toHaveText("Shared question");
    await expect(pagePanel.getByTestId("chat-assistant").last()).toHaveText("Shared answer.");
  });
});

test.describe("when things go wrong, the user is told plainly and can recover", () => {
  test("provider down: a clear message and 'Try again'; once it recovers, Try again gives the answer and leaves no duplicate", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "error", status: 503, body: { error: { code: 503, message: "x", status: "UNAVAILABLE" } } }, { times: 20 });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Are you there?");
    const alert = page.getByTestId("chat-error");
    await expect(alert).toContainText("temporarily unavailable");
    await expect(alert).not.toContainText(/gemini|google/i); // no provider names
    await expect(alert).not.toContainText(/\b503\b|UNAVAILABLE|RESOURCE_EXHAUSTED/); // no raw status codes (upper case: the normal word "unavailable" is fine)
    await fakeGemini.reset(); await fakeGemini.rule({ type: "ok", text: "Yes, I am back." });
    await alert.getByRole("button", { name: "Try again" }).click();
    await expect(lastBotText(page)).toHaveText("Yes, I am back.");
    await expect(page.getByTestId("chat-user")).toHaveCount(1); // the failed attempt was replaced, not duplicated
    await expect(page.getByTestId("chat-error")).toHaveCount(0);
  });

  test("the answer breaks off half way: the words so far stay, with a message and Try again", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "stream_break", text: PLAN, afterChunks: 4, chunkDelayMs: 100 }, { times: 5 });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Plan please");
    await expect(page.getByTestId("chat-error")).toBeVisible({ timeout: 20_000 });
    await expect(lastBotText(page)).toContainText("A strong plan"); // the beginning was kept
    await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(sendButton(page)).toBeVisible(); // the box is usable again
  });

  test("the hourly limit: a clear message, no 'Try again' (retrying cannot help)", async ({ page, context }) => {
    const user = await newSignedInUser(context);
    for (let i = 0; i < 20; i++) await q("insert into chat_messages (user_id, role, content, created_at) values ($1,'user','old',(now() at time zone 'UTC') - interval '10 minutes')", [user.id]);
    await page.goto("/");
    await openAssistant(page);
    await send(page, "One too many");
    await expect(page.getByTestId("chat-error")).toContainText("hourly limit");
    await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
  });

  test("the server cannot be reached at all: a network message and Try again", async ({ page, context }) => {
    await newSignedInUser(context);
    await page.goto("/");
    await openAssistant(page);
    await page.route("**/api/platform?resource=assistant&stream=1", (route) => route.abort("connectionrefused"));
    await send(page, "Hello?");
    await expect(page.getByTestId("chat-error")).toContainText("Could not reach the server");
    await page.unroute("**/api/platform?resource=assistant&stream=1");
    await fakeGemini.rule({ type: "ok", text: "Connected again." });
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(lastBotText(page)).toHaveText("Connected again.");
  });

  test("an expired session during a chat: told to sign in again, and the sign-in dialog opens", async ({ page, context }) => {
    await newSignedInUser(context);
    await page.goto("/");
    await openAssistant(page);
    await context.clearCookies(); // the session disappears while the chat is open
    await send(page, "Still there?");
    await expect(page.getByTestId("chat-error")).toContainText("sign in again");
    await expect(page.locator("input[type=email]").first()).toBeVisible(); // the sign-in dialog
  });
});

test.describe("visitors who are not signed in", () => {
  test("see a friendly welcome and a 'Sign in to chat' button that opens the sign-in dialog; no way to send", async ({ page }) => {
    await page.goto("/");
    await openAssistant(page);
    await expect(page.getByText(/Sign in and I can match you/)).toBeVisible();
    await expect(input(page)).toHaveCount(0);
    await page.getByRole("button", { name: "Sign in to chat" }).click();
    await expect(page.locator("input[type=email]").first()).toBeVisible();
  });

  test("the sign-in dialog and other modals cover the widget (the widget never sits on top of a dialog)", async ({ page }) => {
    await page.goto("/");
    await openAssistant(page);
    await page.getByRole("button", { name: "Sign in to chat" }).click();
    const modalZ = await page.locator(".modal-backdrop").first().evaluate((el) => Number(getComputedStyle(el).zIndex));
    const widgetZ = await page.getByTestId("chat-widget").evaluate((el) => Number(getComputedStyle(el).zIndex));
    expect(modalZ).toBeGreaterThan(widgetZ);
  });

  test("signing out removes the conversation from the screen (the next person does not see it)", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "Private answer." });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "Private question");
    await expect(lastBotText(page)).toHaveText("Private answer.");
    await context.clearCookies();
    await page.goto("/"); // signed out. The panel is still open in this tab (that is remembered), so just look at it
    await expect(page.getByTestId("chat-widget")).toBeVisible();
    await expect(page.getByText("Private question")).toHaveCount(0);
    await expect(page.getByText("Private answer.")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in to chat" })).toBeVisible();
  });
});

test.describe("on a phone", () => {
  test("@mobile the chat is full screen, the button hides while it is open, and the old duplicate AI shortcut is gone", async ({ page, context }) => {
    await newSignedInUser(context);
    await page.goto("/");
    await expect(page.locator(".mobile-ai")).toBeHidden();
    const fab = page.getByTestId("chat-fab");
    const box = (await fab.boundingBox())!;
    const nav = (await page.locator(".bottom-nav").boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(nav.y + 1); // sits above the app's bottom bar, not on it
    await fab.click();
    const dialog = page.getByTestId("chat-widget");
    await expect(dialog).toBeVisible();
    const view = page.viewportSize()!;
    await expect.poll(async () => { const d = (await dialog.boundingBox())!; return [Math.round(d.x), Math.round(d.y), Math.round(d.width), Math.round(d.height)]; }).toEqual([0, 0, view.width, view.height]);
    await expect(fab).toBeHidden();
    await page.getByRole("button", { name: "Close chat" }).click();
    await expect(dialog).toBeHidden();
    await expect(fab).toBeVisible();
  });

  test("@mobile a question can be asked and answered on a phone", async ({ page, context }) => {
    await newSignedInUser(context);
    await fakeGemini.rule({ type: "ok", text: "Phone answer." });
    await page.goto("/");
    await page.getByTestId("chat-fab").click();
    await send(page, "From my phone");
    await expect(lastBotText(page)).toHaveText("Phone answer.");
  });
});

// ---- the REAL model, in the browser (skipped, visibly, when there is no key, Google is down, or SKIP_REAL_AI is set) ----
test.describe("with the real Gemini model", () => {
  test.skip(!process.env.GEMINI_API_KEY || Boolean(process.env.SKIP_REAL_AI), "needs GEMINI_API_KEY (and not SKIP_REAL_AI)");
  test("a real streamed answer, in the real UI", async ({ page, context }) => {
    await newSignedInUser(context, { skills: ["Python", "PyTorch"], desiredRole: "ML Engineer" });
    await page.goto("/");
    await openAssistant(page);
    await send(page, "In two short sentences, why do projects help when applying for internships?");
    const outcome = await Promise.race([
      lastBotText(page).getByText(/\w{4,}/).first().waitFor({ timeout: 45_000 }).then(() => "text"),
      page.getByTestId("chat-error").waitFor({ timeout: 45_000 }).then(() => "alert"),
    ]);
    test.skip(outcome === "alert", "Google's service was unavailable or rate limited during this run (not counted as a pass)");
    await expect(sendButton(page)).toBeVisible({ timeout: 60_000 });
    const text = await lastBotText(page).locator(".chat-text").innerText(); // the answer itself (listing cards are shown under it, not part of it)
    expect(text.length).toBeGreaterThan(40);
    expect(text).not.toMatch(/<[a-z]+>|\bundefined\b|\[object/i);
    const saved = await q("select content from chat_messages where role='assistant'");
    expect(saved[0].content.trim()).toBe(text.trim()); // what the user saw is what was saved
  });
});
