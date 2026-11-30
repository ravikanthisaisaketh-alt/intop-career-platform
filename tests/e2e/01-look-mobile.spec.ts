import { expect, test } from "@playwright/test";
import { resetDb } from "../helpers/db";
import { fakeGemini } from "../helpers/fakeGemini";
import { input, newSignedInUser, quietBrowser } from "./helpers";

test.beforeEach(async ({ context }) => { await resetDb(); await fakeGemini.reset(); await quietBrowser(context); });

test("@mobile screenshots: phone with bottom bar, full-screen chat", async ({ page, context }) => {
  await newSignedInUser(context, { name: "Asha Rao" });
  await fakeGemini.rule({ type: "ok", text: "Try the AI/ML Research Intern role at Microsoft. It matches Python and PyTorch." });
  await page.addInitScript(() => localStorage.setItem("intop_onboarded_hint", "1"));
  await page.goto("/");
  await page.getByRole("button", { name: /do this later/i }).click({ timeout: 8000 }).catch(() => undefined);
  await expect(page.getByTestId("chat-fab")).toBeVisible();
  await page.screenshot({ path: "test-results/screens/m1-phone-closed.png" });
  await page.getByTestId("chat-fab").click();
  await expect(page.getByTestId("chat-widget")).toBeVisible();
  await input(page).fill("Which role fits me?");
  await input(page).press("Enter");
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: "test-results/screens/m2-phone-open.png" });
});
