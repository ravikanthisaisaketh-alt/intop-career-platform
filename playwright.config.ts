import "dotenv/config"; // GEMINI_API_KEY etc. must be known before the specs are read
import { defineConfig, devices } from "@playwright/test";

// SYSTEM tests: a real browser clicking through the real app (the same test server, test database, e-mail outbox and
// fault-injecting AI proxy that the API tests use; see tests/setup/global.ts).
const port = Number(process.env.TEST_PORT ?? 3100);

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: /.*\.spec\.ts/,
  globalSetup: "./tests/e2e/global-setup.ts",
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1, // all tests share one database
  fullyParallel: false,
  retries: 0, // a flaky test is a bug to understand, not something to hide with retries
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  outputDir: "test-results/playwright",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] }, grepInvert: /@mobile/ },
    { name: "mobile", use: { ...devices["Pixel 7"] }, grep: /@mobile/ },
  ],
});
