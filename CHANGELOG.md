# CHANGELOG

Each entry: what changed, why, and what was considered and NOT chosen.

## BUG-1: production build failed (23 type errors)
- **What:** `api()` in `src/app/page.tsx` now returns a loosely typed payload instead of `Record<string, unknown>`; it also tolerates a `null` JSON body.
- **Why:** every field the UI read from a response was typed `unknown`, so `next build` stopped at the type check and the app could not be deployed.
- **Not chosen:** casting at each of the 23 call sites (noisy, hides nothing); full per-endpoint response types (right long-term step, but a large refactor of a 100 KB single component, so deferred).
- **Proof:** `[BUG-1]` test green; `npm run build` exits 0.

## BUG-3: database failures were reported as success
- **What (`src/app/api/platform/route.ts`):**
  - Removed the `try { database } catch { fake in-memory data }` fallbacks from register, saved, applications, notifications, profile, opportunities, admin and the assistant.
  - Added a central error layer (`guarded` + `failure`): unique violation -> 409, bad values -> 400, database unreachable -> 503 with `Retry-After`, anything else -> 500 with a generic message. It logs one structured JSON line with the real cause and never the SQL parameters.
  - Any `\u0000` in a request body is rejected with 400 (Postgres cannot store it).
  - Register (user + welcome notification) and "track application" (application + notification) are now single transactions.
  - Empty updates return a clear answer instead of a 500.
- **Why:** a refused write used to produce "201 created" with a fake account whose id could match a different real user.
- **Not chosen:** keeping the fallback "for development" (it hides real failures and violates the no-mock rule); only validating NUL bytes (fixes the symptom, not the class of bug).
- **Left for later:** `login` and `getUser` still fall back to the mock store (BUG-12).
- **Proof:** the 3 `[BUG-3]` tests; 4 new regression tests that make Postgres fail with a trigger. They fail on the old code and pass on the fix.

## BUG-4: one-time codes leaked in responses and logs
- **What:** `send-otp` and `forgot-password` never return or log the code. `send-otp` answers 503 if the email cannot be sent. `forgot-password` gives the same answer for known and unknown emails. New development-only `EMAIL_CAPTURE_FILE` (ignored in production) writes emails to a file so local development and tests can read codes like an inbox. Delivery failures are logged without the code or the recipient.
- **Why:** anyone who could make delivery fail, or used an environment without email, could read the code. For password reset that means account takeover.
- **Not chosen:** returning the code only when `NODE_ENV=development` (one wrong env var in production re-opens the hole); a test-only API endpoint that reveals codes (a permanent back door).
- **Proof:** the 2 `[BUG-4]` tests; 4 regression tests including a real delivery failure.

## BUG-5: one-time codes and reset tokens were reusable and brute-forceable
- **What:** removed the in-memory copies of codes and reset tokens (the database is the only source of truth). Checking a code is atomic: an attempt is taken before comparing (max 5, then the code is burned), the comparison is constant-time, and "spend the code" can succeed only once even for simultaneous requests. A new code invalidates older ones. Requests are limited to one per 60 s and 5 per hour per email and purpose (HTTP 429 + `Retry-After`; the password-reset answer stays identical for all emails). The reset token is spent in the same transaction as the password change and only if it is unused and unexpired. OTP handlers accept strings only.
- **Why:** the in-memory copy was never marked used, so used codes and tokens worked again; the `attempts` column was never incremented, so a 6-digit code could be guessed freely.
- **Not chosen:** only deleting the in-memory copies (still allows unlimited guesses and races); a general rate limiter for the whole API (bigger change, tracked separately).
- **Proof:** the 3 given tests (2 tagged `[BUG-5]` plus the reset-token test); 13 regression tests including parallel guesses and double-spend. 11 of them fail on the old code.

## BUG-12: a deleted user's cookie became the hardcoded admin account
- **What:** `getUser()` and `login` now use the database only (the in-memory mock users are no longer read anywhere). A session counts only if the token is HS256-signed, its `userId` is a JSON number in the 32-bit range, and that user exists. A database outage during a session check is an error (5xx), not "signed out". Login always performs one bcrypt comparison (against a dummy hash for unknown emails) so timing does not reveal which emails exist. `AUTH_SECRET` is now required (>= 32 chars, not a placeholder) with no fallback to the database URL or a built-in string; one module (`src/lib/secret.ts`) is the only source.
- **Why:** with no DB row for an id, the old code returned a hardcoded admin account whose password was in the source.
- **Not chosen:** keeping the mock store "for development" (a backdoor with a real person's email); returning `null` on database errors (would log everyone out during an outage and hide the failure).
- **Left for approval:** `src/lib/mockStore.ts` is now dead code (still contains the old hardcoded credentials, and is in git history). Deleting it needs your OK.
- **Found by the new tests:** a token with `userId: 1e21` crashed the query, and `userId: [1]` was coerced to user 1. Both fixed; `validId()` for `?id=` values got the same range check.

## BUG-11: passwords were silently cut at 72 bytes
- **What:** `src/lib/password.ts`. Up to 72 bytes: plain bcrypt as before (old accounts keep working, hash format unchanged). Above 72 bytes: bcrypt of a SHA-256 fingerprint, so every character counts. The scheme depends only on the candidate's length, so nothing extra is stored. Register, reset and Google sign-up all use it.
- **Not chosen:** rejecting passwords over 72 bytes (the given test requires long passwords to be accepted and distinguished); marking hashes with a prefix (would break the given test that expects `$2b$12$` and old accounts); argon2 (a stack change you asked me not to make).
- **Known limit:** an account that was created with a password over 72 bytes before this fix has a hash of only the first 72 bytes; it must use "forgot password" once.

## BUG-8 / BUG-6: opportunity validation and updates
- **What:** links must be http(s) (checked on create AND update); fields are bounded; update uses a schema WITHOUT defaults, so changing one field changes only that field (create still fills defaults). Unknown fields are ignored.
- **Not chosen:** blacklisting `javascript:` (easy to bypass with case or whitespace tricks); patching the partial schema to remove defaults field by field.

## BUG-7 / BUG-9: status and search
- **What:** an unknown application status is a 400 (a missing one still means "Applied"). `%`, `_` and `\` in search/location are escaped, so they match literally; search text is capped at 100 characters.

## HARDENING: the database enforces the rules
- **What:** CHECK constraints on `users.role`, `applications.status`, `email_otps.purpose`; the allowed values are defined once in `schema.ts` and used by the app and the database. New indexes: notifications by user, OTP lookup.
- **To apply to a database that already exists:** `npx drizzle-kit push` (the test database is updated automatically).

## BUG-13: PDF upload failed
- **What:** `serverExternalPackages: ['pdf-parse', 'pdfjs-dist']` in `next.config.ts`, so Next loads them from node_modules instead of bundling them (webpack made `pdfjs-dist` crash with `Object.defineProperty called on non-object`).

## Security headers and config hygiene
- **What:** `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, `Permissions-Policy` on every response, HSTS in production only, no `X-Powered-By`. `next.config.ts` now uses `export default`.
- **Not done:** a Content-Security-Policy (needs a nonce setup for Next's inline scripts; tracked as future work).

## BUG-10: the chatbot was a keyword matcher
- **What:** a real assistant on Google Gemini (`@google/genai` 3.6.1, pinned).
  - `src/lib/ai/gemini.ts`: adapter with a per-attempt timeout (the SDK has none), a fallback model, and a **hedged request** (the fallback starts in parallel if the primary is slow; first success wins, the other is cancelled). Error classes were verified against the real API: bad key is HTTP 400 `API_KEY_INVALID`, overloaded 503, slow 504, retired model 404, timeout `AbortError`, unreachable `TypeError`.
  - `prompt.ts`: scope, grounding and anti-injection rules; the profile (first name only) and listings are fenced as DATA, sanitised (control characters, `<` `>`, length). `retrieval.ts`: at most ~90 rows read, no full-table scan. `chat.ts`: validation, limits (1000 chars; 20/hour and 100/day per user; one question at a time), history (12 messages / 6000 chars), atomic save of question + answer, prune to 200.
  - New table `chat_messages` (CHECK on role and length). Endpoints: POST (ask), GET (history), DELETE (new chat).
  - UI: loads the saved conversation, shows clickable cards for listings the answer mentions, "New chat" button, honest "Gemini AI" badge.
- **Model choice (measured, not assumed):** default `gemini-3.1-flash-lite` with thinking off, fallback `gemini-3.6-flash`. `gemini-3.6-flash` answered in 1.2-1.7 s (6.9 s with thinking on) but on the FREE tier it is limited to **20 requests per day per project** (Google's 429 `GenerateRequestsPerDayPerProjectPerModel-FreeTier`); the quota ran out during testing, so it is the fallback, not the primary. `gemini-3.1-flash-lite` was still answering in ~1 s. Several models in the model list (`gemini-2.5-flash`, `gemini-flash-latest`, `gemini-3-flash-preview`) answer 404 when called; `gemini-3.7/3.8-flash` returned 504 after ~18 s. On the day of testing the real service was also intermittently slow (504 after 30 s on `gemini-3.6-flash`), which is why the hedge exists.
- **Not chosen:** sequential "try the second model only after the first fails" (user waits the whole timeout first); a "latest" alias (silently changes behaviour); keeping thinking on (hidden reasoning tokens use up `maxOutputTokens` and can leave empty answers); an in-memory-only history (lost on restart, not shared between servers).
- **Test strategy:** the given tests run against the REAL model. Failure modes (bad key, 429, 503, 504, hang, empty, blocked, garbage, slow primary) use a fault-injecting proxy in front of the real API, which is the only fake and is labelled as such. Real-API error behaviour is proven separately by tests that call Google with a bad key, an unknown model, a 1 ms timeout and an unreachable server. If Google is degraded for a whole retry window, a real-model test is SKIPPED (visible), not passed. `SKIP_REAL_AI=1` skips all real calls.
- **Limits worth knowing:** the "one question at a time" guard and the hourly/daily counters are per server process / per database respectively; the in-flight guard is not shared between several server instances. Answers are plain text rendered as text (no HTML). Quality of recommendations depends on the 14 demo listings.

## BUG-14: search ignored the type/mode/location filters (found by the integration journey)
- **What:** when a search matched no text field, the code fell back to searching skills lists but read EVERY listing and ignored the filters, so "Internship + python" also returned Jobs and Hackathons. The fallback is now a second SQL query that applies the same filters.
- **Why it was missed:** each single-endpoint test passed; only a realistic journey (search "python" AND filter to Internship) exposed it.
- **Not chosen:** adding skills to the main text search (the given test requires every text-search result to contain the term in a text field; skills stay a fallback).
- **Proof:** 7 regression tests; 3 fail on the old code.

## Request size limits
- **What:** every endpoint refuses request bodies over 64 KB with HTTP 413; the resume upload allows 8 MB (a 5 MB file is about 6.7 MB as base64). Checked from the Content-Length header first and again while reading, so chunked uploads cannot bypass it.
- **Why:** the server used to read and parse any body size (10 MB sent to login was accepted), a cheap way to waste memory.
- **Not chosen:** relying on a reverse proxy only (the app would be unprotected anywhere it runs without one).
- **Note:** when the server refuses an upload early it closes the connection, which is standard; clients should not reuse that connection.

## Integration test suite (tests/integration)
- New-user journey (13 steps, database checked after each), password-reset journey, admin <-> user catalogue journey, role changes taking effect immediately, account deletion leaving no orphans, cross-user isolation across every feature (proved by byte-for-byte snapshots of the victim's rows), 7 concurrency tests, and a 1,000+ request hostile-input sweep over every endpoint as anonymous, user and admin (no 5xx, no HTML, no leaked internals, no privilege change).
- Known gap recorded as a visible TODO test: a password reset does not sign out sessions that already exist (JWT sessions are stateless).

## Streaming answers, the floating assistant, and browser tests
- **Streaming:** `POST /api/platform?resource=assistant&stream=1` answers as `text/event-stream` (events `delta`, `done`, `error`). Failures before the first word are ordinary JSON errors with the right HTTP status; after the first word they become an `error` event and nothing is saved. Stop (closing the connection) cancels the provider request and releases the one-at-a-time lock. The non-streaming call is unchanged. Both share the same checks, limits, fallback and hedging (`race()` in `gemini.ts`).
- **Widget:** a round button with the bot picture (`public/bot-avatar.svg`) on every page opens a chat panel (`src/components/chat/`): streaming text, typing dots, Stop, Try again, New chat, listing cards, sign-in prompt for guests, Esc/Enter/Shift+Enter, character counter, phone full screen. One shared conversation (a provider keyed by user) also drives the full-page assistant. Modals sit above the widget (z-index 60 < 70).
- **Not chosen:** typing the finished answer out letter by letter (would only pretend to stream); two separate chat implementations (the page and the widget would drift); closing the widget when a modal opens (z-index is simpler and keeps state).
- **Lint:** the React compiler lint rule `set-state-in-effect` flagged three startup effects that existed before this work (intro, first data load, per-user data load). They now carry a documented line-specific exception; the new chat code was restructured (provider keyed by user, `useSyncExternalStore`) instead of suppressed.
- **System tests (Playwright, 39 tests):** `tests/e2e/`. Same harness as the API tests (test database, e-mail outbox, fault-injecting AI proxy). One real Gemini answer in the real UI.
- **Other:** the test server now builds into `.next-test` so tests and `npm run dev` no longer kill each other; real calls to Google from tests are spaced 3 s apart; the toast moved to the bottom left (the widget uses the bottom right).
