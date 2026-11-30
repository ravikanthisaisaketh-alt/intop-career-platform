import { afterAll, beforeEach } from "vitest";

// Runs in EVERY test file. The fault-injecting Gemini proxy keeps scripted answers until told to forget them, so a
// rule left behind by one test would make the next test (in any file) talk to the fake instead of the real model.
// Resetting before each test and after each file makes that impossible.
const reset = async () => {
  if (process.env.TEST_FAKE_GEMINI_URL) await fetch(`${process.env.TEST_FAKE_GEMINI_URL}/__reset`, { method: "POST" }).catch(() => undefined);
};
beforeEach(reset);
afterAll(reset);
