# unityhome-form

Stage-1 client form for Unity Home (sole proprietor Oleksandr But).
The client enters full name and email, confirms two checkboxes, and is redirected to the existing monobank
self-service checkout (`pay.mbnk.biz/mVUIXhkRVYf3`). They enter the amount there. Each submission goes to a Google Sheet and triggers an email to Oleksandr.

```
1. browser ──POST submit (text/plain JSON)──▶ Apps Script: Turnstile check → row "pending" → {"ok":true}
2. browser ──redirect at once──▶ pay.mbnk.biz/…?<all landing params except BLOCKED_PARAMS>
   browser ──beacon notify (fire-and-forget)──▶ Apps Script: mail → "sent" / "failed: …" / "deferred: …"
3. trigger every 5 min ──▶ mails rows still not "sent" (lost beacon, mail error, daily Gmail quota)
```
The client waits only for step 1. Mail never blocks saving or the redirect.
Bots: honeypot/timer → sheet "Suspicious"; no valid Turnstile token → refused.

## Files
| Path | Role |
|---|---|
| `index.html`, `main.js`, `styles.css` | form page |
| `i18n.js` | EN / UK texts (EN default, `?lang=uk` or toggle) |
| `config.js` | public config: Apps Script URL, pay URL, `BLOCKED_PARAMS`, `TERMS_VERSION`, Turnstile site key |
| `privacy.html`, `terms.html`, `doc.js` | DRAFT legal pages; fill `[BRACKETS]` before launch |
| `apps_script/Code.gs` | receiver; paste into the Sheet's Apps Script editor |
| `tests/` | Node tests (Apps Script with mocks; browser E2E with Playwright) |

## Deploy
1. Google Sheet (Oleksandr's account) → Extensions → Apps Script → paste `apps_script/Code.gs`.
2. Cloudflare (free) → Turnstile → add widget for the Pages hostname → get site key + secret key.
3. Project Settings → Script properties: `NOTIFY_EMAIL` (`unityhomechurch@gmail.com`), `TURNSTILE_SECRET`,
   `ALLOWED_HOSTNAMES` (e.g. `unityhomechurch.github.io`); optional `GLOBAL_LIMIT_10MIN` (default 50),
   `RETENTION_DAYS` (default 1095), `SUSPECT_RETENTION_DAYS` (default 30).
   `ALLOW_NO_CAPTCHA=true` runs without Turnstile (then the two Turnstile properties are not needed).
4. Run `setup()` once and grant permissions (Sheets, send email, external requests, triggers).
   It installs `retryPendingEmails` (every 5 min) and `purgeExpired` (daily).
5. Deploy → New deployment → Web app: Execute as **Me**, Who has access **Anyone**. Copy the `/exec` URL.
6. Put the URL in `config.js` → `APPS_SCRIPT_URL` and the site key in `TURNSTILE_SITEKEY`; push; GitHub repo → Settings → Pages → Deploy from branch `main` / root.
7. Code updates: Deploy → Manage deployments → Edit → Version: New version (URL stays the same).
8. Changed legal texts → bump `TERMS_VERSION` in `config.js`.

## Tests
```
node tests/apps_script.test.js
(cd tests && npm i) && node tests/frontend.test.js   # uses a local Playwright Chromium, or CHROMIUM=/path
```
