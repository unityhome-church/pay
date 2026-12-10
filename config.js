// Public configuration. Everything here is visible to anyone who opens the page:
// never put secrets (passwords, tokens, Turnstile *secret* key) in this file.
window.UNITYHOME_CONFIG = {
  // Web app URL from Apps Script: Deploy → Manage deployments → Web app URL (ends with /exec).
  APPS_SCRIPT_URL: 'https://script.google.com/macros/s/AKfycbxmFPfFU8KlnNePHxijAKqD8Nnt9tRK52OUUNnOkPaDdIa5fcDiUsjWqrXm2gLMP6BAvA/exec',

  // Existing monobank self-service checkout page.
  PAY_URL: 'https://pay.mbnk.biz/mVUIXhkRVYf3',

  // URL parameters that are NOT forwarded to the payment page (and not stored). Everything else is,
  // e.g. utm_*, fbclid, gclid, and any future tag. Case-insensitive; '*' = any characters ('x-*').
  // Defaults: our own `lang`, plus control parameters the monobank checkout itself reacts to
  // (found in its code, see projects/unity_home_pay/resources/mono_checkout_snapshot_2026-11-28):
  // passing them by accident would change how the checkout behaves.
  BLOCKED_PARAMS: ['lang', 'mbnk', 'otqr', 'orderId', 'ticketData', 'tv', 'dark', 'wv', 'x-expirenza'],

  // Bump when the consent / privacy texts change; stored with every submission.
  TERMS_VERSION: '2026-11-28',

  // Cloudflare Turnstile site key (public). REQUIRED in production: the Apps Script refuses
  // submissions without a valid token unless ALLOW_NO_CAPTCHA=true (test only).
  // The matching secret goes to Apps Script → Script properties → TURNSTILE_SECRET.
  TURNSTILE_SITEKEY: '0x4AAAAAAGpq3fmew0SYol3A',

  // Default interface language: 'en' or 'uk'.
  DEFAULT_LANG: 'en',
};
