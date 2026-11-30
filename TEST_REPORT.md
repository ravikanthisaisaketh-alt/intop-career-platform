# TEST REPORT

Every number below comes from a real run (dates and commands at the bottom). Nothing is estimated.
Branch `rebuild`. Environment: Node 22, Postgres 16 (local, test database `intop_test`), Chromium 159 (Playwright 1.65.1).

## 1. Result at a glance

| Check | Result |
|---|---|
| API / unit / integration / regression tests (Vitest, **with the real-model file enabled**, `REAL_AI=1`) | **313 tests: 312 passed, 0 failed, 0 skipped**, 1 TODO (a known gap, see section 6). 34 test files. About 7.5 minutes. Includes 8 real-Gemini behaviour tests and ~20 real Google calls |
| Browser system tests (Playwright, real Chromium) | **39 of 39 passed** (36 desktop, 3 phone), about 4 minutes |
| TypeScript | 0 errors |
| ESLint | 0 errors (a few warnings, none new) |
| Production build (`npm run build`) | succeeds |

## 2. The test pyramid

| Layer | What it is | Where | Count |
|---|---|---|---|
| **Unit** | Single functions/modules, no server: password hashing, secret safeguard, keyword search, prompt building, error classification, config, SSE parser | `tests/unit/` | 48 |
| **Feature** | One group of tests per feature, real HTTP + real Postgres, rows checked directly | `tests/features/` | 88 |
| **Integration** | Features working together: new-user journey, password reset, admin <-> user, account deletion, isolation across all features, concurrency, 1,000+ request hostile-input sweep, streaming, adapter fault drills, adapter vs the real Google API | `tests/integration/` | 59 |
| **Regression** | One set per fixed bug; each was shown to FAIL on the previous code | `tests/regression/` | 118 |
| **System (browser)** | A real browser clicking the real screens, database checked after each step | `tests/e2e/` | 39 |

Test databases are real (Postgres, wiped between tests). Nothing about the database is mocked.

## 3. What was verified, by area

- **Accounts:** register with an e-mailed code, login (case-insensitive e-mail), logout, session cookie flags, forgot/reset password, onboarding. Verified through the API and through the browser, including the stored rows (lower-case e-mail, bcrypt hash, welcome notification, used-up codes).
- **Opportunities:** list, search (text and skills fallback, wildcard-safe), type/mode/location filters, admin create/edit/delete (partial update keeps other fields, http(s) links only), cascades.
- **Saved items, applications, notifications, profile, resume (PDF and DOCX), admin dashboard:** every endpoint, success and error paths, ownership checks (user B cannot touch user A's rows, proven by byte-for-byte snapshots).
- **Chatbot (Google Gemini):** see section 4.
- **Security checks that have tests:** no hardcoded/backdoor account; session tokens must be HS256, numeric id in range, existing user; `AUTH_SECRET` mandatory; OTP and reset token single use, 5 attempts, throttled; passwords over 72 bytes handled; `javascript:` links refused; request bodies over 64 KB refused (resume 12 MB); security headers; no internals or stack traces in error responses; prompt-injection attempts (real model); database CHECK constraints.
- **Robustness:** 12-15 parallel requests of the same kind (saves, applications, logins, registrations), mixed read/write storms, malformed JSON / wrong types / NUL bytes / huge input on every endpoint as anonymous, user and admin.

### API endpoint coverage (measured from the server log of the full run)

31 endpoints (method + resource) are defined in `route.ts`. **All 31 were called by the tests** (2,597 requests in one run), and every endpoint that can fail was called on both its success path and its error path. (The two Google sign-in routes only ever redirect, so they show 3xx.) The 5xx responses in that log are deliberate failure drills (scripted provider outage, a database trigger that fails), not bugs.

## 4. The chatbot

- **Real model:** Gemini through `@google/genai` 3.6.1. Primary `gemini-3.1-flash-lite`, fallback `gemini-3.6-flash`. Model names were chosen by calling the real API, not from documentation.
- **Streaming:** answers arrive piece by piece (Server-Sent Events). 19 streaming tests, including: pieces spread over time (not one burst), saved exactly once, failures before the first word are normal HTTP errors, a connection that breaks half way, Stop, one question at a time, and a **real** Gemini stream.
- **Failure handling (scripted provider outage drills, a labelled fake in front of the real API):** bad key, 403, 429, 503, 504, empty answer, blocked prompt, garbage, provider silent, slow primary, short rate limit (waits the 1-8 s Google asks for), daily quota (does not wait), retired model. Each returns a plain message, no provider details, saves nothing, releases the lock.
- **Real-API checks:** error classification against Google's real responses (wrong key = HTTP 400 `API_KEY_INVALID`, unknown model = 404, 1 ms timeout, unreachable server); fallback path; token usage.
- **Real-model behaviour (opt-in file, `REAL_AI=1`, 8 tests, all passed on their last runs):** sane format, remembers name/city/language across turns, uses profile and database listings, same question 3 times gives the same key facts, four prompt-extraction attacks and a profile-injection attack all failed, no invented listings, reply capped and saved equal to what was shown.
- **Browser:** 25 widget tests: round button on every page, open/close/Esc/focus, Enter vs Shift+Enter, 1000-character limit, starter questions that adapt to the profile, typing dots then growing text then Stop, memory, listing cards open the listing, Stop, New chat, survives reload, same conversation on the full page, provider down + Try again, answer breaks half way, hourly limit, network down, expired session, guests, sign-out clears the screen, modals cover the widget, phone full screen. Plus one real Gemini answer in the real UI.

## 5. Bugs found and fixed (all have regression tests)

BUG-1 build failed (23 type errors) | BUG-3 database failures reported as success / wrong-user session | BUG-4 one-time codes leaked in responses and logs | BUG-5 codes and reset tokens reusable and brute-forceable | BUG-6 editing one field wiped others | BUG-7 invalid status silently "Applied" | BUG-8 `javascript:` links | BUG-9 `%` wildcard in search | BUG-10 chatbot was a keyword matcher | BUG-11 passwords cut at 72 bytes | BUG-12 deleted user's cookie became a hardcoded admin | BUG-13 PDF upload crashed under the bundler | **BUG-14** search ignored filters when it fell back to skills (found by the integration journey) | request size limit missing (found by the hostile-input sweep) | assistant trusted the account name over what the user said (found by a real-model test) | adapter over-counted skipped retries. Details and rejected alternatives: `CHANGELOG.md`.

## 6. What is NOT verified, and known issues (read this)

**Coverage honesty.** The coverage tool only sees code that runs inside the test process (the unit tests): `prompt.ts` 100%, `index.ts` 58%, `errors.ts` 60%, `gemini.ts` 16%, and **0% for everything that runs inside the web server** (routes, database code, UI). Those files are tested, but through HTTP and a browser, which this tool cannot measure. Do NOT read the overall number (about 9-14%) as "untested". **Source-line coverage of the server code is not measured.** The endpoint coverage above is the honest substitute.

Not tested at all (deferred by you, or not possible here):
- Load / scalability (the 10,000-member target), a full OWASP review, ZAP/Semgrep/gitleaks scans, GitHub Actions, Prometheus/ELK/Grafana.
- Real e-mail delivery (tests capture e-mails in a file), real Google sign-in (no credentials).
- Browsers other than Chromium; accessibility beyond roles/labels/keyboard; screen readers.
- The browser tests run against the development server, not a production build.
- Your Neon database: the app was verified there (connection) but the new tables/constraints are **not applied until you run `npx drizzle-kit push`**.

Known gaps:
- A password reset does not sign out sessions that already exist (JWT is stateless). Recorded as a TODO test.
- No rate limit on password login; no Content-Security-Policy.
- `created_at` columns use the database's local time in a column without time zone (wrong by hours if Postgres is not on UTC).
- `src/lib/mockStore.ts` is dead code that still contains the old hardcoded credentials (you asked me to keep it for now).
- The "one question at a time" guard lives in one server process (not shared between several servers).
- Real-model tests depend on Google: its free tier allows only 20 requests/day on `gemini-3.6-flash` and rejects bursts. A failure there caused by Google's limits is not a code failure; the opt-in file skips (visibly) instead of passing.
- Accounts created before the fix with a password over 72 bytes must use "forgot password" once.

## 7. How to run everything

```
npm run test:unit | test:features | test:integration | test:regression   # one layer
npm test                      # all Vitest layers (~5 min; ~5 real Gemini calls)
REAL_AI=1 npm test            # also the opt-in real-model file (~15 more real calls)
SKIP_REAL_AI=1 npm test       # no real Google calls at all
npm run test:e2e              # browser tests (~4 min)
npm run test:all              # Vitest then Playwright
npm run typecheck && npm run lint && npm run build
```
The harness starts its own server on port 3100 in its own build folder (`.next-test`), so `npm run dev` can keep running.

## 8. What you should verify by hand
1. Run `npx drizzle-kit push` for your database(s), restart `npm run dev`, sign in, click the round bot button and ask a question.
2. Register with a real e-mail through the real SMTP settings (the tests never send real e-mail).
3. Look at the app on a real phone and in Firefox/Safari.
4. Rotate the credentials that were exposed (the original Neon password and the Gmail app password).

## 9. Runs this report is based on
The FINAL run (static checks, then Vitest with `REAL_AI=1`, then Playwright, one after another: 313 + 39 tests, all green) and, earlier, a full Vitest run with coverage (304 passed, 8 opt-in skipped) and a Playwright run, on 2026-11-30; the one browser failure (a test-precision mistake about listing cards inside the bubble) was fixed and re-run green. Logs are in `test-results/` (git-ignored).
