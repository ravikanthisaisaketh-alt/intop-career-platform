import "dotenv/config";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { startFakeGemini } from "../helpers/fakeGeminiServer";

const PORT = Number(process.env.TEST_PORT ?? 3100);
const ROOT = process.cwd();
let server: ChildProcess | undefined;
let fakeGemini: { url: string; stop: () => Promise<void> } | undefined;

function portInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(true));
    s.once("listening", () => s.close(() => resolve(false)));
    s.listen(port, "127.0.0.1");
  });
}

async function waitForHealth(timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const r = await fetch(`http://localhost:${PORT}/api/health`);
      if (r.ok) return;
    } catch {
      /* server not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Test server did not become healthy within ${timeoutMs / 1000}s. See test-results/next-server.log`);
}

export async function setup() {
  // ---- SAFETY GUARDS: tests wipe data, so they may only touch a *_test database ----
  const testUrl = process.env.DATABASE_URL_TEST;
  if (!testUrl) throw new Error("DATABASE_URL_TEST is not set (see .env.example).");
  const dbName = new URL(testUrl).pathname.slice(1);
  if (!dbName.endsWith("_test")) {
    throw new Error(`Refusing to run: test database name "${dbName}" must end with "_test".`);
  }
  if (testUrl === process.env.DATABASE_URL) {
    throw new Error("Refusing to run: DATABASE_URL_TEST must differ from DATABASE_URL.");
  }
  if (await portInUse(PORT)) {
    throw new Error(`Port ${PORT} is already in use. Stop whatever is using it or set TEST_PORT.`);
  }
  // The test server builds into its OWN folder (.next-test), so your `npm run dev` (which uses .next) can keep running.
  const testDist = path.join(ROOT, ".next-test");
  rmSync(testDist, { recursive: true, force: true }); // always start from a clean build folder

  // A throwaway signing secret for this run only. Tests read it to forge cookies/tokens.
  const authSecret = randomBytes(32).toString("hex");
  process.env.TEST_AUTH_SECRET = authSecret;
  process.env.TEST_PORT = String(PORT);

  // ---- 1) create tables in the test DB ----
  const push = spawnSync("npx", ["drizzle-kit", "push", "--force"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: testUrl },
    encoding: "utf8",
  });
  if (push.status !== 0) throw new Error(`drizzle-kit push failed:\n${push.stdout}\n${push.stderr}`);

  // ---- 2) start the real app, wired ONLY to the test DB, with email/Google/AI disabled ----
  mkdirSync(path.join(ROOT, "test-results"), { recursive: true });
  // The test server never sends real email. It writes each email to this file (see EMAIL_CAPTURE_FILE in
  // src/lib/email.ts) and tests read the verification code from it, like a user reading an inbox.
  const outbox = path.join(ROOT, "test-results", "email-outbox.jsonl");
  writeFileSync(outbox, "");
  process.env.TEST_EMAIL_OUTBOX = outbox;
  // A fault-injecting proxy in front of the REAL Gemini API (forwards by default, fails on demand).
  fakeGemini = await startFakeGemini();
  process.env.TEST_FAKE_GEMINI_URL = fakeGemini.url;
  const logFd = openSync(path.join(ROOT, "test-results", "next-server.log"), "w");
  const nextBin = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
  server = spawn(process.execPath, [nextBin, "dev", "--webpack", "-p", String(PORT)], {
    cwd: ROOT,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      DATABASE_URL: testUrl,
      DATABASE_SSL: "off",
      AUTH_SECRET: authSecret,
      APP_URL: `http://localhost:${PORT}`,
      // Never send real email or call real providers from the default test run.
      SMTP_HOST: "",
      SMTP_USER: "",
      SMTP_PASS: "",
      RESEND_API_KEY: "",
      EMAIL_CAPTURE_FILE: outbox,
      GEMINI_BASE_URL: fakeGemini.url, // all assistant traffic goes through the proxy
      GEMINI_TIMEOUT_MS: "20000", // generous: the real provider is sometimes slow, and real-model tests must not fail on that
      GEMINI_HEDGE_MS: "3500",
      GOOGLE_CLIENT_ID: "",
      GOOGLE_CLIENT_SECRET: "",
      NEXT_TELEMETRY_DISABLED: "1",
      NEXT_DIST_DIR: ".next-test",
    },
  });
  closeSync(logFd);
  await waitForHealth(180_000);
  // warm up the big route so the first real test is not slow (dev mode compiles on demand)
  await fetch(`http://localhost:${PORT}/api/platform?resource=me`);
}

export async function teardown() {
  await fakeGemini?.stop();
  if (server?.pid) {
    try {
      process.kill(-server.pid, "SIGTERM"); // kill the whole process group
    } catch {
      /* already gone */
    }
  }
}
