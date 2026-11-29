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

## In progress / unresolved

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
