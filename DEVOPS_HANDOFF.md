# DEVOPS HANDOFF

For whoever builds CI/CD and monitoring next (GitHub Actions, Prometheus, ELK, Grafana). Everything here describes what the project does TODAY. Nothing in this file has been built or tested as pipeline code: CI files, Docker and the monitoring stack do not exist yet.

## 1. How the app is built and run

| Need | Value |
|---|---|
| Runtime | Node 22 (the Gemini SDK requires >= 22), npm 10 |
| Install | `npm ci` |
| Build | `npm run build` (must succeed; run `npm run typecheck` and `npm run lint` too) |
| Start (production) | `npm start` (after build). Needs the environment variables in section 2 |
| Database | PostgreSQL 16. Schema is applied with `npx drizzle-kit push` (reads `DATABASE_URL`). There is no migration history: `drizzle/0000_*.sql` is stale |
| Health | `GET /api/health` returns `{"ok":true}` (200) or `{"ok":false}` (500). It checks the **database only**, not the AI provider |
| Port | 3000 (Next.js default) |
| Network note | The app prefers IPv4 for the database (`src/db/network.ts`) because some networks have no working IPv6 and connections time out. Set `DATABASE_IPV4_ONLY=off` to disable |

## 2. Environment variables

Secrets (GitHub Secrets / the host's secret store, NEVER in git): `DATABASE_URL`, `AUTH_SECRET`, `GEMINI_API_KEY`, `SMTP_PASS` or `RESEND_API_KEY`, `GOOGLE_CLIENT_SECRET`.
Plain configuration (variables): the rest.

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | Postgres connection string. Use a pooled URL on serverless hosts |
| `DATABASE_SSL` | no | `off` / `require` / `verify`. Unset = off for localhost, `require` elsewhere. Prefer `verify` in production |
| `AUTH_SECRET` | **yes** | >= 32 random characters. The app refuses to start sessions with a short or placeholder secret. No fallback exists. Generate: `openssl rand -base64 48` |
| `APP_URL` | yes | Public URL (used for OAuth redirects) |
| `GEMINI_API_KEY` | for the chatbot | Without it the chatbot answers 503 "not available right now" |
| `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`, `GEMINI_TIMEOUT_MS`, `GEMINI_HEDGE_MS`, `GEMINI_MAX_OUTPUT_TOKENS`, `GEMINI_THINKING_BUDGET` | no | Defaults in `.env.example`. Models are pinned on purpose |
| `SMTP_HOST/PORT/SECURE/USER/PASS`, `EMAIL_FROM` or `RESEND_API_KEY` | yes (sign-up needs e-mail) | Without a provider, sign-up answers 503 |
| `GOOGLE_CLIENT_ID/SECRET` | no | Google sign-in is disabled when empty |
| `EMAIL_CAPTURE_FILE` | **never in production** | Development/test only: writes e-mails to a file. Ignored when `NODE_ENV=production`, but do not set it |
| `GEMINI_BASE_URL` | tests only | Ignored in production |
| `NEXT_DIST_DIR` | tests only | Build folder used by the test server (`.next-test`) |

## 3. Tests: what to run in CI and what each needs

| Step | Command | Needs |
|---|---|---|
| Static checks | `npm run typecheck`, `npm run lint`, `npm run build` | nothing external (build needs `DATABASE_URL` to be *set*, not reachable) |
| API/unit/integration/regression | `npm test` (~5 min) | a Postgres service container (`postgres:16`) and a second database whose name ends in `_test`. Set `DATABASE_URL_TEST`. The harness REFUSES to run unless that name ends in `_test` and differs from `DATABASE_URL`. It creates the tables itself |
| Browser tests | `npx playwright install --with-deps chromium` then `npm run test:e2e` (~4 min) | same Postgres; Chromium (cache `~/.cache/ms-playwright`); port 3100 free |
| Real Gemini calls | enabled when `GEMINI_API_KEY` is set | **Free tier: `gemini-3.6-flash` allows only 20 requests/day and bursts are rejected.** Default `npm test` makes ~5 real calls. In CI set `SKIP_REAL_AI=1` for pull requests and run the real-model checks (`REAL_AI=1 npm test`) on a schedule, with a billing-enabled key |

Notes for the pipeline author:
- The harness starts its own app server on port **3100** with its own build folder, plus an in-process fault-injecting Gemini proxy (a labelled fake in front of the real API, used to force failures). Nothing else to start.
- Tests never send real e-mail and never call Google sign-in.
- Playwright config: `playwright.config.ts` (1 worker, no retries). Reports: `playwright-report/`, traces on failure in `test-results/playwright/` (upload as artifacts).
- If `DATABASE_URL_TEST` points at the same server as `DATABASE_URL`, make sure they are different databases.
- Suggested jobs: (1) install + typecheck + lint + build, (2) vitest with Postgres service, (3) playwright with Postgres service, (4) dependency audit (`npm audit`, currently reports known vulnerabilities in transitive packages: not reviewed), (5) secret scan on the full history (the repo history contains a hardcoded mock admin password in `mockStore.ts`; the original database password was never committed).
- Load testing and ZAP must target a **staging** copy only, never production. Chatbot load tests must use a fake provider or they spend real quota.

## 4. Logging (for ELK)

The app writes one JSON object per line to the process output (stdout/stderr). Fields:

| `event` | level | when | notable fields |
|---|---|---|---|
| `api_error` | error | any unexpected error in an API handler | `method`, `path`, `resource`, `status`, `code` (Postgres SQLSTATE or Node code), `error` (short cause; SQL parameters are never logged) |
| `email_send_failed` | error | e-mail could not be sent | `flow` (`send-otp`/`forgot-password`), `code`, `error` (no recipient, no code) |
| `ai_chat` | info | an assistant answer was produced | `userId`, `model`, `attempts`, `ms`, `ttftMs` (time to first token, streaming only), `stream`, `inputTokens`, `outputTokens`, `historyMessages`, `listings` |
| `ai_error` | error | the assistant failed | `userId`, `kind` (`bad_key`, `rate_limited`, `timeout`, `unavailable`, `blocked`, `empty`, `bad_request`, `not_configured`), `detail` (status text only), `ms`, `stream`, `midStream` |

Never logged: passwords, hashes, one-time codes, message or answer text, API keys, recipient addresses.
Next.js also prints its own access lines (`POST /api/platform?resource=login 200 in 317ms`). They are plain text, not JSON.
What does NOT exist yet: request ids, a metrics endpoint, a log shipper config.

## 5. Monitoring ideas (not built)

- Uptime check on `/api/health`. It does not check the AI provider: add a cheap cached provider check if you want that in the same probe.
- Prometheus: nothing exposes `/metrics`. Useful counters derived from the logs above: `ai_error` rate by `kind`, `ai_chat` latency (`ms`, `ttftMs`), `api_error` rate by `resource`, 429 responses (`Retry-After` is set), sign-up failures (`email_send_failed`).
- Alerts worth having: `ai_error` with `kind=bad_key` or `not_configured` (the key is wrong/missing), sustained `rate_limited` (quota), 5xx rate on `/api/platform`, database connection errors (`code` 08xxx/ECONNREFUSED).
- Cost/abuse controls already in the app: 1,000 characters per question, 20 questions/hour and 100/day per user, one question at a time per user (per server process), 64 KB request bodies.

## 6. Things that will surprise you

1. **Only one `next dev` per build folder.** Tests use `.next-test` so they can run beside `npm run dev`.
2. **Free-tier Gemini quota** (see section 3). A "failure" from Google's rate limit is not a code failure.
3. **Router/ISP DNS** was refusing lookups for the database host during development. Symptom: `EAI_AGAIN` and login errors. Use reliable DNS (1.1.1.1 / 8.8.8.8) on build machines if you see it.
4. **`drizzle-kit push` fails silently when the database is unreachable** (it prints "Pulling schema..." and exits 1). Check connectivity first.
5. **Schema changes are not applied automatically** to non-test databases. After pulling this branch run `npx drizzle-kit push` for each database (adds `chat_messages`, CHECK constraints on `role`/`status`/OTP purpose, and indexes).
6. The test server logs to `test-results/next-server.log`; e-mails go to `test-results/email-outbox.jsonl`.

## 7. Open issues relevant to operations

See `TEST_REPORT.md` section 6. The ones that matter most for a deployment: no Content-Security-Policy, no rate limit on password login, sessions are not revoked after a password reset, `created_at` columns depend on the database time zone (use UTC), exposed credentials from the original zip must be rotated.
