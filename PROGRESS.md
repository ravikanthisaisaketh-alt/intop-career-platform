# PROGRESS

Branch: `rebuild`. Last updated at the end of Phase 1 (first full test run, before any bug fixes).
Everything below is from real command output; nothing is assumed.

## Done

**Phase 0: app runs locally**
- `.gitignore` fixed (it was one broken line and would have committed `.env` and `node_modules`).
- Hardcoded Neon DB password removed: `drizzle.config.json` replaced by `drizzle.config.ts`, which reads `DATABASE_URL` (approved by you).
- `src/db/index.ts`: SSL is now controlled by `DATABASE_SSL` (BUG-2: the hardcoded SSL setting stopped the app connecting to a non-SSL database).
- Private local Postgres 16 on port 5433 at `~/.local/share/intop-pg16` (no sudo), with databases `intop_dev` and `intop_test`. Original `.env` backed up to `~/intop-original.env`.
- Verified: `/api/health` returned `{"ok":true}`, and 14 demo opportunities were seeded.
- README and `.env.example` updated with the real run steps and new variables.

**Phase 1: test harness and one-per-feature tests (written and run once)**
- Vitest 5.1.2 + coverage-v8 installed (verified on npm first). `npm test` runs everything.
- Harness (`tests/setup/global.ts`) refuses to run unless the DB name ends in `_test`, then starts a real copy of the app on port 3100 wired only to `intop_test`, with email, Google and AI disabled.
- 16 test files in `tests/features/`, 87 tests: health, register/OTP, login/session, password reset, Google (unconfigured only), opportunities, admin CRUD, saved, applications, notifications, profile, admin dashboard, resume, assistant, auth + data integrity, build gates.
- Real PDF and DOCX fixtures in `tests/fixtures/`.

## First full run (real output): 87 tests, 67 passed, 20 failed, 65 s

## Broken (confirmed by a failing test)

| ID | Problem | Severity |
|---|---|---|
| BUG-1 | `npm run build` fails: 23 type errors in `page.tsx`, all from `api()` returning `Record<string, unknown>` | High (cannot deploy) |
| BUG-3 | A database failure on register or profile update is hidden: API says 201/200 with no row saved; the session id can match a different real user | Critical |
| BUG-4 | OTP code returned in the API response (and logged) when email fails, for sign-up and password reset | Critical |
| BUG-5 | No OTP attempt limit (brute force possible). Password-reset token can be reused (returned 200 the second time) | Critical |
| BUG-6 | Admin PUT with one field wipes other fields (skills reset to `[]`, featured/verified reset) | High |
| BUG-7 | Invalid application status silently becomes "Applied" instead of an error | Low |
| BUG-8 | `javascript:` and `data:` links accepted as application URL | Medium |
| BUG-9 | `%` in search acts as a wildcard and returns everything | Low |
| BUG-10 | Chatbot is a keyword matcher: no LLM, no multi-turn memory | Broken feature |
| BUG-11 | Passwords are truncated at 72 bytes: a password differing only after byte 72 logs in | Medium |
| BUG-12 (new) | A valid cookie for a user id that no longer exists in the DB resolves to the hardcoded mock **admin** account | Critical |
| HARDENING | DB accepts any `role` and any application `status` value (no CHECK constraints) | Medium |

Cause of BUG-3, 5, 12: the `try { db } catch { mock store }` fallbacks all over `route.ts`, `auth.ts` and `mockStore.ts`. Removing them needs your approval (ask before touching).

## In progress / unresolved (SUPERSEDED: see "Update: Phase 1 finished" at the bottom)

- **Resume PDF returns 400** ("could not read this document"). DOCX works. The same `pdf-parse` call parses my fixture fine in plain Node, so the cause is inside the Next.js server (probably how the library is bundled), but I have not proven that. The route's `catch` swallows the error and the server log shows nothing. Not diagnosed further; stopped here on your instruction.
- **Three of the 20 failures are mistakes in my tests, not app bugs, and are NOT yet fixed:**
  1. OTP expiry test reads `timestamp without time zone` in local time (the machine is IST, so it was off by 330 minutes). Read it in UTC.
  2. `seedOtp` writes local time, so the "expired OTP" test cannot work. Write a UTC ISO string.
  3. The resume PDF failure above, which is a real app problem only if the cause is confirmed.
- Two test improvements not done: split the cookie test so BUG-12 is its own test; make the BUG-3 impersonation test deterministic (create several real users so a fake id must collide with one). The OTP-replay test uses seeded rows so it does not exercise the in-memory path; it needs the real send-otp flow.

## Next (not started)

1. Fix the test-side mistakes above and re-run. Then finish Phase 1: the final working/broken table.
2. Phase 2, with your approvals: BUG-3/5/12 (remove mock fallbacks), BUG-4 (stop leaking OTPs; add a safe way for tests to read the code), BUG-1, BUG-6/7/8/9/11, the PDF issue, then rebuild the chatbot on Gemini (verify the SDK and model name against current docs first).
3. Phase 3: unit, system (Playwright), regression tests, honest coverage.
4. `DEVOPS_HANDOFF.md`. GitHub Actions, Prometheus, ELK and Grafana are deferred to you.

## What you need to do

- Put your Gemini key in `.env` after `GEMINI_API_KEY=` (never in chat or code).
- Ask your friend to rotate the Neon password and the Gmail app password; they were in plain files.
- To run tests, stop any `npm run dev` on port 3000 first (Next.js allows one dev server per folder).

## State of this machine

- The private Postgres on port 5433 is running. Stop it: `/usr/lib/postgresql/16/bin/pg_ctl -D ~/.local/share/intop-pg16/data stop`.
- No dev server is running. The test server is stopped after each run.
- After a computer restart the private Postgres must be started again (`pg_ctl ... start`, see above); the data survives.

## Update: Phase 1 finished (second full run, real output)

88 tests: **68 passed, 20 failed**, 63 s. All 20 failures are now confirmed real app defects; none is a test mistake.

- Fixed my test mistakes: OTP times are now read and written in UTC; replay tests use the real send-otp / forgot-password flow; BUG-12 is its own test; the wrong-user-session test now creates 8 real users so a fake id cannot hide.
- **PDF resolved (BUG-13):** webpack bundles `pdfjs-dist` (the engine inside `pdf-parse`), which crashes on load with `TypeError: Object.defineProperty called on non-object`. Plain Node works. Fix for Phase 2: tell Next to load `pdf-parse`/`pdfjs-dist` natively via `serverExternalPackages` in `next.config.ts`. Found with a temporary log line that was reverted (no diff in `src/`).
- New confirmations: a failed register's session identified a different real user (BUG-3); a used sign-up code worked a second time (BUG-5); a reset token worked twice (BUG-5); a deleted user's cookie became the hardcoded admin (BUG-12).
- Nothing in `src/` has been changed since the first commit except by the first-commit fixes (SSL setting, drizzle config).
- The fixes to tests in this update are not committed yet.

## Update: BUG-1, BUG-3, BUG-4, BUG-5 fixed (Phase 2, part 1)

Latest full run: **109 tests, 98 passed, 11 failed** (was 88 / 68 / 20). Type errors 0, lint errors 0, `npm run build` succeeds.
Details and rejected alternatives are in CHANGELOG.md. 21 new regression tests live in `tests/regression/`; each was shown to fail on the previous code.

Still failing (all belong to bugs not started): BUG-6, 7, 8, 9, 10 (x2), 11, 12, BUG-13 (PDF), HARDENING (x2).

New findings while fixing (not fixed, not in anyone's list yet):
- `created_at` columns use the database's `now()` into a timestamp WITHOUT time zone; if Postgres is not on UTC, times read back shifted (seen here as +5:30). The OTP table now sets times from the app in UTC to avoid it; the other tables still use the default.
- Session cookies are not revoked after a password reset (JWT is stateless).
- `AUTH_SECRET` still falls back to `DATABASE_URL` or a public string.
- No rate limit on password login. `forgot-password` still differs in response time for known vs unknown emails.
- Local registration now needs real SMTP or `EMAIL_CAPTURE_FILE` in `.env` (see `.env.example`). Your current `.env` has SMTP set, so registering locally sends real emails; set `EMAIL_CAPTURE_FILE=.dev-emails.jsonl` to avoid that.

All of this is uncommitted.

## Update: round 2 (BUG-6, 7, 8, 9, 11, 12, 13 + hardening)

Latest full run: **170 tests, 168 passed, 2 failed**. Type errors 0, lint errors 0, `npm run build` succeeds.
Only failing: `[BUG-10]` x2 (the chatbot is still the keyword matcher).
New this round: 61 tests (10 unit, 51 regression). 39 of the 51 regression tests fail on the previous code (the other 12 guard protections that already held).

Needs you:
- Run `npx drizzle-kit push` for your local `intop_dev` and for Neon (adds CHECK constraints and two indexes).
- Decide whether `src/lib/mockStore.ts` (dead code with old hardcoded credentials) may be deleted.
- Accounts made before the fix with a password longer than 72 bytes must use "forgot password" once.

Open (not started): BUG-10 chatbot; login rate limit; Content-Security-Policy; sessions are not revoked after a password reset; `created_at` timezone default; forgot-password timing difference.

## Update: BUG-10 (the chatbot) solved. All 13 listed bugs are fixed.

Latest full run: **251 tests: 243 passed, 0 failed, 8 skipped** (the 8 skipped are the opt-in real-model file; run separately with `REAL_AI=1`: all 8 passed, in two runs because Google's free tier rate-limited a burst). Type errors 0, lint errors 0, build succeeds.

Chatbot facts that matter:
- Google Gemini via `@google/genai` 3.6.1 (exact version). Primary `gemini-3.1-flash-lite`, fallback `gemini-3.6-flash`, thinking off. Up to 3 hedged attempts; a bad key or a blocked prompt stops at once; quota (429), retired model (404) and rejected requests are not retried.
- **Free-tier quota:** `gemini-3.6-flash` allows only 20 requests/day per project (it ran out during testing; resets in ~18 h), and bursts of calls hit per-minute limits. A normal `npm test` makes ~5 real calls. `REAL_AI=1 npm test` makes ~15 more.
- The only fake is a fault-injecting proxy in front of the real API (tests/helpers/fakeGeminiServer.ts), used to force failures. A harness bug where one test's fake rules leaked into the next file was found and fixed (reset before every test).
- Conversation memory is stored in `chat_messages`; the UI loads it, shows listing cards and has a "New chat" button.

Needs you: `npx drizzle-kit push` for `intop_dev` and Neon (new table `chat_messages`, CHECK constraints, indexes). Not browser-tested yet.

## Update: integration testing round (Phase 3)

- **New:** integration journeys (new user, password reset, admin <-> user, account deletion, isolation across every feature, concurrency, a 1,000+ request hostile-input sweep). They found **BUG-14** (search ignored the type/mode/location filters when it fell back to skills) and the missing **request size limit** (a 10 MB body was accepted); both fixed with regression tests. A real-model test also exposed that the assistant trusted the account's first name over what the user said in the chat; the prompt now says the conversation outranks the profile. The adapter's `attempts` metric over-counted skipped retries; fixed and pinned with exact tests.
- **Resilience added to the assistant:** a short per-minute rate limit (Google says "retry in N s", N <= 8) is waited out once; a long one (the daily quota) is not waited for.
- **Test harness:** the test server now builds into its own folder (`.next-test`), so `npm run dev` and `npm test` can run at the same time (they used to kill each other: Next.js allows one dev server per build folder). Fake-AI rules are reset before every test.
- **The "database login" errors on your dev server were a network problem, not a code bug:** your router's DNS (192.168.29.1) answered REFUSED for the Neon hostname (public DNS resolved it fine), so the app could not find the database and login/health failed. With your approval the Wi-Fi connection "VijayGokhale_5G" now uses 1.1.1.1 / 8.8.8.8 (undo: `nmcli connection modify "VijayGokhale_5G" ipv4.dns "" ipv4.ignore-auto-dns no ipv6.dns "" ipv6.ignore-auto-dns no && nmcli device reapply wlp0s20f3`). The same flaky resolver probably caused part of the "Google is overloaded" failures seen earlier today.
- Known gap kept as a visible TODO test: a password reset does not sign out sessions that already exist.

## Update: streaming assistant, floating widget, browser tests (2026-11-30)

**Done:** Phase 0, 1, 2 and 3 of the approved plan. All 13 listed bugs plus BUG-14 are fixed. The assistant streams, lives in a floating round-button widget on every page, and has a shared full-page view. Test pyramid complete: unit (48), feature (88), integration (59), regression (118), browser system tests (39). Reports: `TEST_REPORT.md`, `DEVOPS_HANDOFF.md`, `CHANGELOG.md`.

**Latest results:** Vitest 313 tests: 304 passed, 0 failed, 8 opt-in skipped, 1 TODO. Playwright 39 of 39 passed. Types 0, lint 0 errors, build OK. All 31 API endpoints exercised on success and error paths (measured from the server log). Source-line coverage of the server code is NOT measurable with the tool in use (see TEST_REPORT.md section 6).

**Needs you:** `npx drizzle-kit push` for `intop_dev` and for Neon (the chatbot's table `chat_messages`, 3 CHECK constraints, indexes are missing there today); restart `npm run dev`; rotate the exposed credentials; decide about deleting `src/lib/mockStore.ts`.

**Not started (deferred by you):** Phases 4-7 (load testing, full security review/scans, GitHub Actions, Prometheus/ELK/Grafana).

## FINAL TEST ROUND (before deployment)

Static: typecheck 0 errors, lint 0 errors, production build OK. Vitest (all layers + real-model file): **313 tests, 312 passed, 0 failed, 0 skipped, 1 TODO**. Playwright: **39 of 39 passed**. Google sign-in is configured correctly (Google accepted the client ID, the return address and the client secret); the real sign-in with a test-user Gmail is the one thing left for you to try by hand.
New this round: `DEPLOY_CHECKLIST.md`; `maxDuration = 60` on the API route so slow chat answers are not cut off on hosts that cap functions; your Neon database received the chatbot table, 5 CHECK rules and 3 indexes (`drizzle-kit push`).
