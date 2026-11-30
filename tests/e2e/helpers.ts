import { expect, type BrowserContext, type Page } from "@playwright/test";
import { createUser, type TestUser } from "../helpers/factories";
import { put } from "../helpers/http";

/** Skip the first-visit intro animation and the chat's one-time hint bubble, unless a test wants them. */
export async function quietBrowser(context: BrowserContext, opts: { hint?: boolean } = {}) {
  await context.addInitScript((showHint) => {
    try {
      sessionStorage.setItem("intop_intro_seen", "1");
      if (!showHint) localStorage.setItem("intop_chat_hint_seen", "1");
    } catch { /* ignore */ }
  }, Boolean(opts.hint));
}

/** Make the browser "signed in" as a user created through the real API (a real session cookie from the real login). */
export async function signInAs(context: BrowserContext, user: TestUser) {
  const value = user.cookie.split("=").slice(1).join("=");
  await context.addCookies([{ name: "intop_session", value, url: process.env.PLAYWRIGHT_BASE_URL ?? `http://localhost:${process.env.TEST_PORT ?? 3100}` }]);
}

/** A signed-in user who has finished onboarding (otherwise the onboarding dialog covers the page, as it should). */
export async function newSignedInUser(context: BrowserContext, over: Parameters<typeof createUser>[0] & { skills?: string[]; desiredRole?: string; onboarded?: boolean } = {}) {
  const { skills, desiredRole, onboarded = true, ...userOver } = over;
  const user = await createUser(userOver);
  if (onboarded || skills || desiredRole) {
    const r = await put("profile", { cookie: user.cookie, body: { onboardingComplete: onboarded, ...(skills ? { skills } : {}), ...(desiredRole ? { desiredRole } : {}) } });
    if (r.status !== 200) throw new Error(`profile setup failed: ${r.text}`);
  }
  await signInAs(context, user);
  return user;
}

export async function openAssistant(page: Page) {
  await page.getByTestId("chat-fab").click();
  await expect(page.getByTestId("chat-widget")).toBeVisible();
  return page.getByTestId("chat-widget");
}

export const input = (page: Page) => page.getByRole("textbox", { name: "Message the assistant" });
export const lastBotText = (page: Page) => page.getByTestId("chat-assistant").last();

/** The 6-digit code from the newest e-mail sent to this address (the test server writes e-mails to a file instead of sending them). */
export async function emailedCode(email: string, timeoutMs = 15_000): Promise<string> {
  const { readFileSync } = await import("node:fs");
  const end = Date.now() + timeoutMs;
  for (;;) {
    const mails = readFileSync(process.env.TEST_EMAIL_OUTBOX!, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((m) => m.to === email.toLowerCase());
    const code = mails.length ? /\b(\d{6})\b/.exec(mails[mails.length - 1].text)?.[1] : undefined;
    if (code) return code;
    if (Date.now() > end) throw new Error(`no e-mail with a code arrived for ${email}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Dismiss the onboarding dialog if it is showing (new accounts get it right after sign-up). */
export async function skipOnboarding(page: Page) {
  const later = page.getByRole("button", { name: "Do this later" });
  if (await later.isVisible().catch(() => false)) await later.click();
}
