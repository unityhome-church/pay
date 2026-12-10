/**
 * Unity Home — client form receiver (Google Apps Script, bound to the Google Sheet).
 *
 * Script properties (Project Settings → Script properties):
 *   NOTIFY_EMAIL            required  address that receives a notification per submission
 *   TURNSTILE_SECRET        required* Cloudflare Turnstile secret key
 *   ALLOWED_HOSTNAMES       required* comma list of page hostnames, e.g. "unityhomechurch.github.io"
 *   ALLOW_NO_CAPTCHA        "true" disables the Turnstile requirement (*then the two above are not needed)
 *   GLOBAL_LIMIT_10MIN      optional  new submissions per 10 min, all visitors (default 50)
 *   RETENTION_DAYS          optional  days to keep Submissions rows (default 1095 ≈ 3 years)
 *   SUSPECT_RETENTION_DAYS  optional  days to keep Suspicious rows (default 30)
 *
 * Deploy: run setup() once, then Deploy → New deployment → Web app; Execute as: Me; Who has access: Anyone.
 * Update without changing the URL: Deploy → Manage deployments → Edit → Version: New version.
 *
 * Flow (the client waits only for step 1):
 *   1. action "submit": validate → Turnstile → save row with Email status "pending" → {"ok":true}.
 *      The browser redirects to the payment page immediately after this answer.
 *   2. action "notify": sent by the browser as a fire-and-forget beacon while it is redirecting;
 *      mails the saved row and sets "sent" / "failed: …" / "deferred: …".
 *   3. retryPendingEmails() (time trigger, every 5 min) mails anything still not "sent".
 * Mail problems (errors, daily Gmail quota) never block saving or the redirect.
 */

var CFG = {
  SHEET_OK: 'Submissions',
  SHEET_SUSPECT: 'Suspicious',
  TZ: 'Europe/Kyiv',
  MAX_BODY: 8000,           // bytes
  MIN_FILL_MS: 2000,        // faster than this = bot-like
  GLOBAL_LIMIT: 50,         // default new submissions per 10 min (override: GLOBAL_LIMIT_10MIN)
  EMAIL_LIMIT: 5,           // new submissions per client email per hour
  SUSPECT_LIMIT: 50,        // Suspicious rows per 10 min
  RETRY_BATCH: 20,
  PENDING_GRACE_MS: 2 * 60 * 1000,   // retry job leaves fresh "pending" rows to the beacon
  SENDING_STALE_MS: 10 * 60 * 1000,  // a "sending" mark older than this is treated as lost
  TRACKING_MAX_KEYS: 30,
  TRACKING_MAX_LEN: 500,
};

var HEADERS_OK = ['Received (Kyiv)', 'Full name', 'Email', 'Consent: service & terms', 'Consent: personal data',
  'Terms version', 'Language', 'Tracking params', 'Submission ID', 'Email status', 'Received (UTC ISO)'];
var HEADERS_SUSPECT = ['Received (Kyiv)', 'Received (UTC ISO)', 'Reason', 'Full name', 'Email', 'Fill ms',
  'Tracking params', 'Submission ID'];

function colOk_(name) { return HEADERS_OK.indexOf(name) + 1; }

function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) || '';
    if (!raw || raw.length > CFG.MAX_BODY) return json_({ ok: false, error: 'bad_request' });
    var d;
    try { d = JSON.parse(raw); } catch (err) { return json_({ ok: false, error: 'bad_request' }); }
    if (!d || typeof d !== 'object' || !validSid_(d.submission_id)) return json_({ ok: false, error: 'bad_request' });
    ensureTriggers_();
    if (d.action === 'notify') return json_(notifyBySid_(String(d.submission_id)));
    return json_(submit_(d));
  } catch (err) {
    console.error(err && err.stack || err);
    return json_({ ok: false, error: 'server' });
  }
}

function doGet() {
  return json_({ ok: true, service: 'unityhome-form' });
}

// ---------- step 1: save ----------
function submit_(d) {
  var v = validate_(d);
  if (v) return { ok: false, error: v };

  var sh = sheet_(CFG.SHEET_OK, HEADERS_OK);
  if (findRow_(sh, d.submission_id)) return { ok: true, duplicate: true };   // client retry

  var cache = CacheService.getScriptCache();
  var reason = botReason_(d);
  if (reason) {
    if (!overLimit_(cache, 'suspect', CFG.SUSPECT_LIMIT, 600)) withLock_(function () { appendSuspect_(d, reason); });
    return { ok: true };                 // no row, no email, no hint to the bot
  }

  var c = captcha_(d.turnstile_token);   // network call: done before taking the lock
  if (c) return { ok: false, error: c };

  var limit = Number(PropertiesService.getScriptProperties().getProperty('GLOBAL_LIMIT_10MIN')) || CFG.GLOBAL_LIMIT;
  if (overLimit_(cache, 'global', limit, 600)) return { ok: false, error: 'busy' };
  if (overLimit_(cache, 'mail:' + d.email, CFG.EMAIL_LIMIT, 3600)) return { ok: false, error: 'busy' };

  return withLock_(function () {
    if (findRow_(sh, d.submission_id)) return { ok: true, duplicate: true };
    var now = new Date();
    sh.appendRow([
      Utilities.formatDate(now, CFG.TZ, 'yyyy-MM-dd HH:mm:ss'), d.full_name, d.email, 'yes', 'yes',
      d.terms_version, d.lang, trackingText_(d.tracking), d.submission_id, 'pending', now.toISOString(),
    ].map(cell_));
    return { ok: true };
  }) || { ok: false, error: 'busy' };
}

// ---------- validation ----------
function validSid_(sid) { return /^[0-9a-f-]{16,40}$/i.test(String(sid || '')); }

function validate_(d) {
  var name = String(d.full_name || '').replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 120) return 'invalid_name';
  var email = String(d.email || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return 'invalid_email';
  if (d.consent_service !== true || d.consent_data !== true) return 'consent_required';
  d.submission_id = String(d.submission_id);
  d.full_name = name;
  d.email = email;
  d.lang = d.lang === 'uk' ? 'uk' : 'en';
  d.terms_version = String(d.terms_version || '').slice(0, 40);
  d.tracking = sanitizeTracking_(d.tracking);
  return null;
}

// Which parameters are forwarded is decided by BLOCKED_PARAMS in config.js; here we only bound sizes.
function sanitizeTracking_(t) {
  var out = {};
  if (!t || typeof t !== 'object') return out;
  Object.keys(t).slice(0, CFG.TRACKING_MAX_KEYS).forEach(function (k) {
    if (!/^[\w.\-\[\]]{1,60}$/.test(k)) return;
    out[k] = String(t[k]).slice(0, CFG.TRACKING_MAX_LEN);
  });
  return out;
}

function botReason_(d) {
  if (d.website) return 'honeypot';
  var ms = Number(d.fill_ms);
  if (!isFinite(ms) || ms < CFG.MIN_FILL_MS) return 'too_fast';
  return null;
}

function captcha_(token) {
  var p = PropertiesService.getScriptProperties();
  if (p.getProperty('ALLOW_NO_CAPTCHA') === 'true') return null;
  var secret = p.getProperty('TURNSTILE_SECRET');
  var hosts = String(p.getProperty('ALLOWED_HOSTNAMES') || '').split(',')
    .map(function (h) { return h.trim().toLowerCase(); }).filter(String);
  if (!secret || !hosts.length) return 'captcha_not_configured';
  if (!token || String(token).length > 2048) return 'captcha_failed';
  var r = UrlFetchApp.fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'post', payload: { secret: secret, response: String(token) }, muteHttpExceptions: true,
  });
  var res;
  try { res = JSON.parse(r.getContentText()); } catch (e) { return 'captcha_failed'; }
  if (!res || res.success !== true) return 'captcha_failed';
  if (hosts.indexOf(String(res.hostname || '').toLowerCase()) < 0) return 'captcha_failed';
  return null;
}

function overLimit_(cache, key, limit, ttl) {
  var k = 'rl:' + key;
  var n = Number(cache.get(k) || 0) + 1;
  cache.put(k, String(n), ttl);
  return n > limit;
}

// ---------- storage ----------
// Every sheet write (append, status update, row deletion) happens under the one ScriptLock,
// and rows are always re-located by Submission ID, never by a remembered row number.
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return null;
  try { return fn(); } finally { try { lock.releaseLock(); } catch (ignore) {} }
}

function sheet_(name, headers) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(name) || ss.insertSheet(name);
  if (sh.getLastRow() === 0) { sh.appendRow(headers); sh.setFrozenRows(1); }
  return sh;
}

// Searches the whole Submission ID column (one range read; newest rows first). No window limit:
// the retry job may pick old rows, and delivery must find them wherever they are.
function findRow_(sh, sid) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var ids = sh.getRange(2, colOk_('Submission ID'), last - 1, 1).getValues();
  for (var i = ids.length - 1; i >= 0; i--) if (String(ids[i][0]) === sid) return i + 2;
  return 0;
}

function rowObject_(sh, row) {
  var vals = sh.getRange(row, 1, 1, HEADERS_OK.length).getValues()[0];
  var o = {};
  HEADERS_OK.forEach(function (h, i) { o[h] = plain_(vals[i]); });
  return o;
}

function setStatus_(sh, sid, value) {
  var r = findRow_(sh, sid);
  if (r) sh.getRange(r, colOk_('Email status')).setValue(cell_(value));
}

// Prevent spreadsheet formula injection: values starting with = + - @ are stored as text.
function cell_(v) {
  var s = String(v == null ? '' : v);
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function plain_(v) {
  var s = String(v == null ? '' : v);
  return s.charAt(0) === "'" ? s.slice(1) : s;
}

function trackingText_(t) {
  return Object.keys(t).map(function (k) { return k + '=' + t[k]; }).join('&');
}

function appendSuspect_(d, reason) {
  var now = new Date();
  sheet_(CFG.SHEET_SUSPECT, HEADERS_SUSPECT).appendRow([
    Utilities.formatDate(now, CFG.TZ, 'yyyy-MM-dd HH:mm:ss'), now.toISOString(), reason,
    d.full_name, d.email, d.fill_ms, trackingText_(d.tracking), d.submission_id,
  ].map(cell_));
}

// ---------- step 2/3: mail ----------
function isDue_(status, receivedIso, now, forRetryJob) {
  if (status === 'sent') return false;
  if (status.indexOf('sending@') === 0) return now - new Date(status.slice(8)).getTime() > CFG.SENDING_STALE_MS;
  if (status === 'pending' && forRetryJob) return now - new Date(receivedIso).getTime() > CFG.PENDING_GRACE_MS;
  return true;   // pending (beacon), failed: …, deferred: …
}

// Claims the row under the lock, mails WITHOUT holding the lock, then records the outcome under the lock.
function deliverSid_(sh, sid, forRetryJob) {
  var claimed = withLock_(function () {
    var row = findRow_(sh, sid);
    if (!row) return null;
    var o = rowObject_(sh, row);
    if (!isDue_(o['Email status'], o['Received (UTC ISO)'], Date.now(), forRetryJob)) return null;
    setStatus_(sh, sid, 'sending@' + new Date().toISOString());
    return o;
  });
  if (!claimed) return { ok: true };

  var outcome;
  try {
    if (MailApp.getRemainingDailyQuota() < 1) {
      outcome = 'deferred: daily mail quota';
    } else {
      notify_(claimed);
      outcome = 'sent';
    }
  } catch (err) {
    console.error(err && err.stack || err);
    outcome = 'failed: ' + String(err && err.message || err).slice(0, 120);
  }
  withLock_(function () { setStatus_(sh, sid, outcome); });
  return { ok: true, email: outcome === 'sent' ? 'sent' : 'later' };
}

function notifyBySid_(sid) {
  return deliverSid_(sheet_(CFG.SHEET_OK, HEADERS_OK), sid, false);
}

function notify_(o) {
  var to = PropertiesService.getScriptProperties().getProperty('NOTIFY_EMAIL');
  if (!to) throw new Error('NOTIFY_EMAIL script property is not set');
  var body = [
    'New client form submission',
    '',
    'Received (Kyiv): ' + o['Received (Kyiv)'],
    'Full name:       ' + o['Full name'],
    'Email:           ' + o['Email'],
    'Consents:        service & terms = yes; personal data = yes',
    'Terms version:   ' + o['Terms version'],
    'Language:        ' + o['Language'],
    'Tracking:        ' + (o['Tracking params'] || '-'),
    'Submission ID:   ' + o['Submission ID'],
    '',
    'The client was redirected to the monobank payment page right after submitting.',
    'Match the payment by time in the monobank statement.',
  ].join('\n');
  MailApp.sendEmail({
    to: to,
    subject: 'Client form: ' + o['Full name'] + ' — ' + o['Received (Kyiv)'],
    body: body,                 // plain text only: no HTML injection possible
    replyTo: o['Email'],
    name: 'Unity Home form',
  });
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ---------- scheduled jobs (installed by setup) ----------
function retryPendingEmails() {
  var sh = sheet_(CFG.SHEET_OK, HEADERS_OK);
  var due = withLock_(function () {
    var last = sh.getLastRow();
    if (last < 2) return [];
    var vals = sh.getRange(2, 1, last - 1, HEADERS_OK.length).getValues();
    var iSid = HEADERS_OK.indexOf('Submission ID'), iSt = HEADERS_OK.indexOf('Email status');
    var iIso = HEADERS_OK.indexOf('Received (UTC ISO)'), now = Date.now();
    return vals.filter(function (r) { return isDue_(plain_(r[iSt]), String(r[iIso]), now, true); })
      .map(function (r) { return String(r[iSid]); }).slice(0, CFG.RETRY_BATCH);
  }) || [];
  if (due.length && MailApp.getRemainingDailyQuota() < 1) return;   // try again after the quota resets
  due.forEach(function (sid) { deliverSid_(sh, sid, true); });
}

// Deleting rows shifts row numbers: runs under the same ScriptLock; if busy, it runs next time.
function purgeExpired() {
  var p = PropertiesService.getScriptProperties();
  withLock_(function () {
    purgeSheet_(CFG.SHEET_OK, HEADERS_OK, Number(p.getProperty('RETENTION_DAYS') || 1095));
    purgeSheet_(CFG.SHEET_SUSPECT, HEADERS_SUSPECT, Number(p.getProperty('SUSPECT_RETENTION_DAYS') || 30));
  });
}

function purgeSheet_(name, headers, days) {
  if (!(days > 0)) return;
  var sh = sheet_(name, headers);
  var last = sh.getLastRow();
  if (last < 2) return;
  var cutoff = Date.now() - days * 86400000;
  var c = headers.indexOf('Received (UTC ISO)') + 1;
  var vals = sh.getRange(2, c, last - 1, 1).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    var t = new Date(vals[i][0]).getTime();
    if (isFinite(t) && t < cutoff) sh.deleteRow(i + 2);
  }
}

// ---------- triggers ----------
// Installed by setup(), and self-installed on the first web request if setup() was never run
// (the background mail retry must not depend on a manual step being remembered).
function installTriggers_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var f = t.getHandlerFunction();
    if (f === 'retryPendingEmails' || f === 'purgeExpired') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('retryPendingEmails').timeBased().everyMinutes(5).create();
  ScriptApp.newTrigger('purgeExpired').timeBased().everyDays(1).atHour(3).create();
  PropertiesService.getScriptProperties().setProperty('TRIGGERS_INSTALLED', '1');
}

function ensureTriggers_() {
  if (PropertiesService.getScriptProperties().getProperty('TRIGGERS_INSTALLED') === '1') return;
  try {
    withLock_(function () {
      if (PropertiesService.getScriptProperties().getProperty('TRIGGERS_INSTALLED') !== '1') installTriggers_();
    });
  } catch (err) { console.error(err && err.stack || err); }   // never blocks saving a submission
}

// ---------- manual helper (run once from the editor) ----------
function setup() {
  sheet_(CFG.SHEET_OK, HEADERS_OK);
  sheet_(CFG.SHEET_SUSPECT, HEADERS_SUSPECT);
  var p = PropertiesService.getScriptProperties();
  var required = ['NOTIFY_EMAIL'];
  if (p.getProperty('ALLOW_NO_CAPTCHA') !== 'true') required.push('TURNSTILE_SECRET', 'ALLOWED_HOSTNAMES');
  required.forEach(function (k) {
    if (!p.getProperty(k)) throw new Error('Set ' + k + ' in Project Settings → Script properties, then run setup() again.');
  });
  installTriggers_();
  MailApp.getRemainingDailyQuota();   // makes the editor request the mail permission during setup
}
