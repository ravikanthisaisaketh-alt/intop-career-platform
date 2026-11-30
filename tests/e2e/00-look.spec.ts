import { expect, test } from "@playwright/test";
import { resetDb } from "../helpers/db";
import { fakeGemini } from "../helpers/fakeGemini";
import { input, newSignedInUser, openAssistant, quietBrowser } from "./helpers";

// Screenshots of the chat widget, saved to test-results/screens/ so a human can LOOK at the real UI.
test.beforeEach(async ({ context }) => { await resetDb(); await fakeGemini.reset(); await quietBrowser(context); });

test("screenshots: visitor closed, visitor open, signed-in streamed answer", async ({ page, context }) => {
  await page.goto("/");
  await expect(page.getByTestId("chat-fab")).toBeVisible();
  await page.screenshot({ path: "test-results/screens/1-visitor-closed.png" });
  await openAssistant(page);
  await page.screenshot({ path: "test-results/screens/2-visitor-open.png" });
  await page.getByRole("button", { name: "Close chat" }).click();

  await newSignedInUser(context, { name: "Asha Rao", skills: ["Python", "PyTorch"], desiredRole: "ML Engineer" });
  await fakeGemini.rule({ type: "ok", text: "A strong plan: build two projects with Python and PyTorch, then apply to the AI/ML Research Intern role at Microsoft. I can also review your resume if you like.", chunkDelayMs: 90 });
  await page.reload();
  await openAssistant(page);
  await expect(input(page)).toBeFocused();
  await page.screenshot({ path: "test-results/screens/3-signed-in-open.png" });
  await input(page).fill("Which internship fits a PyTorch beginner?");
  await input(page).press("Enter");
  await expect(page.getByRole("button", { name: "Stop the answer" })).toBeVisible();
  await page.waitForTimeout(450);
  await page.screenshot({ path: "test-results/screens/4-streaming.png" });
  await expect(page.getByRole("button", { name: "Send message" })).toBeVisible({ timeout: 20_000 });
  await page.screenshot({ path: "test-results/screens/5-answer-with-card.png" });
});
