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
