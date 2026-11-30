# DEPLOY CHECKLIST

Read together with `TEST_REPORT.md` (what is and is not tested) and `DEVOPS_HANDOFF.md` (commands, logs). Tick every box before pointing real users at the app.
Nothing here has been run against a production host: I only had your laptop. Items marked (check) depend on your hosting provider's current rules, which I could not verify.

## A. Before anything else: secrets that must be replaced

- [ ] **Your friend's original Neon database password.** It was written in plain text in the zip (`drizzle.config.json`) and was printed once during development. Treat it as public and have it reset in the Neon dashboard (Project > Roles).
- [ ] **The Gmail app password in the original `.env`** (SMTP). Same reason. Create a new one, revoke the old.
- [ ] **A NEW `AUTH_SECRET` for production** (`openssl rand -base64 48`). Never reuse the development one. If it leaks, anyone can forge a login.
- [ ] Never commit `.env`. It is git-ignored; check `git status` before every commit.

## B. Production database

- [ ] A separate production database (not the one you develop against). Use Neon's **pooled** hostname (`...-pooler...`) for the app.
- [ ] Create the tables: `DATABASE_URL="<production url>" npx drizzle-kit push` (run it from your laptop; if it prints "Pulling schema..." and exits with an error, the database is unreachable: check the network first). This adds `chat_messages`, the CHECK rules and the indexes.
- [ ] `DATABASE_SSL=verify` in production, and confirm the app still connects (the health check returns `{"ok":true}`).
- [ ] Make the database use **UTC** (Neon does by default). Several `created_at` columns rely on the database clock.
- [ ] Turn on Neon's backups / point-in-time restore for the plan you use (check).

## C. Environment variables on the host (as secrets where marked)

| Variable | Secret | Value |
|---|---|---|
| `DATABASE_URL` | yes | production (pooled) URL |
| `DATABASE_SSL` | no | `verify` |
| `AUTH_SECRET` | yes | new, >= 32 random characters |
| `APP_URL` | no | `https://your-domain` (no trailing slash). Used for Google sign-in |
| `GEMINI_API_KEY` | yes | your key (see section F) |
| E-mail: `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM` (or `RESEND_API_KEY`) | `SMTP_PASS`/key yes | see section E |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | secret yes | see section D |

- [ ] **Do NOT set** `EMAIL_CAPTURE_FILE`, `GEMINI_BASE_URL`, `NEXT_DIST_DIR`, `TEST_*`, `DATABASE_URL_TEST`. (The app ignores the first two in production, but they should not exist.)
- [ ] `NODE_ENV=production` (hosts set this automatically; it turns on HSTS and secure cookies).

## D. Google sign-in for the real domain

- [ ] In Google Cloud > Auth Platform > Clients, add to your client (or create a production one): authorized JavaScript origin `https://your-domain` and redirect URI `https://your-domain/api/auth/google/callback` (exact match).
- [ ] Audience: while the app is in **Testing**, only the listed test users can sign in. Publish it to **In production** when ready (the sign-in scopes `openid email profile` are the basic ones; Google may still ask for a homepage and privacy-policy link) (check).
- [ ] Put the production client ID/secret in the host's variables. Test it once with a real account.

## E. E-mail (sign-up and password reset depend on it)

- [ ] Sign-up cannot work without a working mail provider: the app answers 503 "could not send the verification email".
- [ ] A personal Gmail account has low daily sending limits and weak deliverability: fine for a demo, not for real users. A transactional provider with your own domain (Resend, SES, ...) is the usual choice (check).
- [ ] Send yourself a real sign-up and a real password-reset e-mail from the deployed app and read the code from the inbox.

## F. The chatbot (Google Gemini)

- [ ] **The free tier is not enough for real users.** `gemini-3.6-flash` allows only 20 requests per day and bursts are rejected. Enable billing on the Google project behind your key before launch, and set a budget alert (check Google's current quotas).
- [ ] Per-user limits already in the app: 20 questions/hour, 100/day, 1,000 characters, one at a time. A cost cap on your side is still advised.
- [ ] The API route declares a 60 s maximum duration (`maxDuration`) so a slow model is not cut off mid-answer. Check your plan's real maximum function duration (check).
- [ ] The "one question at a time per user" guard is per server process: with several instances a user could run a few in parallel. The hourly/daily limits are in the database and are shared.

## F2. Hosting notes (check each against your provider)

- [ ] Node 22 (the Gemini SDK requires it). Build: `npm run build`. Start: `npm start`.
- [ ] Serverless: each instance may open up to 10 database connections; use the pooled database URL.
- [ ] HTTPS only (providers do this). The app sends HSTS in production.
- [ ] Streaming responses must not be buffered by a proxy in front of the app (the app sends `Cache-Control: no-transform` and `X-Accel-Buffering: no`).

## G. First administrator

- [ ] Register a normal account, then promote it in the database: `update users set role = 'admin' where email = 'you@example.com';` (it takes effect on the next request; the app reads the role from the database every time).

## H. Clean-up decisions

- [ ] **Delete `src/lib/mockStore.ts`** before the code becomes public. It is unused, but it still contains the old hardcoded admin e-mail and password. (It remains in git history either way; rotate/disable that account if it ever existed anywhere.)
- [ ] Delete `package-lock.json.bak` if it is still in your folder (it is git-ignored).

## I. Smoke test on the deployed site (10 minutes, by hand)

1. `https://your-domain/api/health` returns `{"ok":true}`.
2. Register with a real e-mail (code arrives, account created, onboarding shows).
3. Log out, log in; try a wrong password (clear error).
4. Forgot password end to end with a real e-mail.
5. Continue with Google (with a test user or a published app).
6. Explore, search, save, track, apply; open the tracker and notifications.
7. Chatbot: the round bot button, a streamed answer, Stop, New chat; ask something off-topic and see it steer back.
8. Admin page with your admin account (and a normal user cannot open it).
9. `curl -I https://your-domain/` shows `strict-transport-security`, `x-content-type-options`, `x-frame-options`, and no `x-powered-by`.
10. Look at the host's logs for lines containing `"event":"api_error"` or `"event":"ai_error"` and understand each.
11. Open the site on a real phone.

## J. Known limitations you are accepting at launch

(from `TEST_REPORT.md` section 6)
- No Content-Security-Policy header.
- No rate limit on password login attempts.
- A password reset does not sign out sessions that already exist (they expire after 14 days).
- Only Chromium was used for browser tests; Firefox/Safari untested.
- No load test: the 10,000-member target is unproven. Treat the first weeks as a soft launch.
- Real e-mail delivery, real Google sign-in and the production host itself were never exercised by the automated tests.

## K. If something goes wrong

- Redeploy the previous version. The database changes of this release are additive (a table, constraints, indexes), so the older code still works with the newer schema.
- Disable only the chatbot by removing `GEMINI_API_KEY`: the rest of the app keeps working and the chat answers "not available right now".
- Disable only Google sign-in by emptying its two variables: the button then tells people to use e-mail.
