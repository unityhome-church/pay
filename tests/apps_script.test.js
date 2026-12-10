// Runs apps_script/Code.gs inside a Node VM with mocked Apps Script services.
// Usage: node tests/apps_script.test.js        (CODE_GS=/path/to/Code.gs to test another version)
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const SRC = fs.readFileSync(process.env.CODE_GS || path.join(__dirname, '..', 'apps_script', 'Code.gs'), 'utf8');
const PROPS = { NOTIFY_EMAIL: 'owner@example.com', TURNSTILE_SECRET: 's', ALLOWED_HOSTNAMES: 'unityhome.github.io' };

function makeSheet(hooks) {
  return {
    rows: [],
    getLastRow() { return this.rows.length; },
    appendRow(r) { if (hooks.onAppend) hooks.onAppend(); this.rows.push(r.slice()); },
    setFrozenRows() {},
    deleteRow(i) { this.rows.splice(i - 1, 1); },
    getRange(r, c, nr, nc) {
      const self = this; nr = nr || 1; nc = nc || 1;
      return {
        getValues() { return self.rows.slice(r - 1, r - 1 + nr).map(row => row.slice(c - 1, c - 1 + nc)); },
        setValue(v) { self.rows[r - 1][c - 1] = v; },
      };
    },
  };
}

function makeEnv(props, opts) {
  opts = opts || {};
  const hooks = {};
  const sheets = {};
  const mails = [];
  const verifyCalls = [];
  const cache = {};
  const quota = { left: opts.quota == null ? 100 : opts.quota };
  const lockState = { held: false, refused: 0 };   // one script-wide mutex, like ScriptLock
  const triggers = [];
  props = props ? { ...props } : {};
  const ctx = {
    console: { error() {}, log() {} },
    LockService: { getScriptLock: () => ({
      tryLock: () => { if (lockState.held) { lockState.refused++; return false; } lockState.held = true; return true; },
      releaseLock: () => { lockState.held = false; },
    }) },
    CacheService: { getScriptCache: () => ({ get: k => cache[k] || null, put: (k, v) => { cache[k] = v; } }) },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => (props || {})[k] || null, setProperty: (k, v) => { props[k] = v; } }) },
    ScriptApp: {
      getProjectTriggers: () => triggers.slice(),
      deleteTrigger: t => triggers.splice(triggers.indexOf(t), 1),
      newTrigger: fn => { const b = { timeBased: () => b, everyMinutes: () => b, everyDays: () => b, atHour: () => b,
        create: () => triggers.push({ getHandlerFunction: () => fn }) }; return b; },
    },
    SpreadsheetApp: { getActiveSpreadsheet: () => ({
      getSheetByName: n => sheets[n] || null,
      insertSheet: n => (sheets[n] = makeSheet(hooks)),
    }) },
    MailApp: {
      getRemainingDailyQuota: () => quota.left,
      sendEmail: m => {
        if (hooks.onMail) hooks.onMail(m);
        if (opts.mailFailures && opts.mailFailures.n > 0) { opts.mailFailures.n--; throw new Error('Service error'); }
        quota.left--; mails.push(m);
      },
    },
    Utilities: { formatDate: () => '2026-11-28 12:00:00' },
    UrlFetchApp: { fetch: (url, opt) => {
      verifyCalls.push(opt.payload);
      const tok = opt.payload.response;
      const res = tok === 'good-token' ? { success: true, hostname: 'unityhome.github.io' }
        : tok === 'good-token-evil' ? { success: true, hostname: 'evil.example' }
        : { success: false };
      return { getContentText: () => JSON.stringify(res) };
    } },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: s => ({ body: s, setMimeType() { return this; } }) },
  };
  vm.createContext(ctx);
  vm.runInContext(SRC, ctx);
  const post = obj => JSON.parse(ctx.doPost({ postData: { contents: typeof obj === 'string' ? obj : JSON.stringify(obj) } }).body);
  const notify = sid => post({ action: 'notify', submission_id: sid });
  const dataRows = () => (sheets.Submissions ? sheets.Submissions.rows.slice(1) : []);
  return { ctx, sheets, mails, verifyCalls, post, notify, dataRows, lockState, hooks, quota, triggers, props };
}

const HEADERS = (() => { const c = {}; vm.createContext(c); vm.runInContext(SRC, c); return c.HEADERS_OK || []; })();
const col = name => HEADERS.indexOf(name);
const ST = () => col('Email status'), SID = () => col('Submission ID'), ISO = () => col('Received (UTC ISO)');
const ago = ms => new Date(Date.now() - ms).toISOString();

let n = 0;
const base = () => ({
  submission_id: '11111111-2222-4333-8444-' + String(++n).padStart(12, '0'),
  full_name: '  Shevchenko   Taras  Hryhorovych ', email: 'Taras@Example.com',
  consent_service: true, consent_data: true, terms_version: '2026-11-28', lang: 'en',
  website: '', fill_ms: 15000, tracking: { utm_source: 'ig', fbclid: 'abc' }, turnstile_token: 'good-token',
});
const tests = [];
const test = (name, fn) => tests.push([name, fn]);

// ---- save step: the only thing the client waits for ----
test('submit saves a "pending" row and answers ok WITHOUT sending mail', () => {
  const e = makeEnv(PROPS);
  assert.deepStrictEqual(e.post(base()), { ok: true });
  const r = e.dataRows();
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0][col('Full name')], 'Shevchenko Taras Hryhorovych');
  assert.strictEqual(r[0][col('Email')], 'taras@example.com');
  assert.strictEqual(r[0][col('Terms version')], '2026-11-28');
  assert.strictEqual(r[0][col('Tracking params')], 'utm_source=ig&fbclid=abc');
  assert.strictEqual(r[0][ST()], 'pending');
  assert.strictEqual(e.mails.length, 0);
  assert.strictEqual(e.lockState.held, false);
});

test('notify beacon mails the saved row and marks it "sent"; repeated beacon sends nothing', () => {
  const e = makeEnv(PROPS);
  const d = base();
  e.post(d);
  assert.strictEqual(e.notify(d.submission_id).ok, true);
  assert.strictEqual(e.mails.length, 1);
  assert.strictEqual(e.mails[0].to, 'owner@example.com');
  assert.strictEqual(e.mails[0].replyTo, 'taras@example.com');
  assert.ok(e.mails[0].body.includes(d.submission_id));
  assert.strictEqual(e.dataRows()[0][ST()], 'sent');
  e.notify(d.submission_id);
  assert.strictEqual(e.mails.length, 1);
});

test('notify for an unknown submission_id does nothing', () => {
  const e = makeEnv(PROPS);
  assert.strictEqual(e.notify('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee').ok, true);
  assert.strictEqual(e.mails.length, 0);
});

test('client retry of submit is not duplicated and does not re-verify the token', () => {
  const e = makeEnv(PROPS);
  const d = base();
  e.post(d);
  assert.deepStrictEqual(e.post(d), { ok: true, duplicate: true });
  assert.strictEqual(e.dataRows().length, 1);
  assert.strictEqual(e.verifyCalls.length, 1);
});

// ---- mail problems never affect the client ----
test('mail error: row stays saved as "failed", retry job delivers it later', () => {
  const e = makeEnv(PROPS, { mailFailures: { n: 1 } });
  const d = base();
  e.post(d);
  assert.strictEqual(e.notify(d.submission_id).ok, true);
  assert.ok(e.dataRows()[0][ST()].startsWith('failed'));
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 1);
  assert.strictEqual(e.dataRows()[0][ST()], 'sent');
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 1, 'sent rows are not re-sent');
});

test('daily Gmail quota exhausted: rows still saved, status "deferred", sent after quota resets', () => {
  const e = makeEnv(PROPS, { quota: 0 });
  const ids = [base(), base(), base()].map(d => (e.post({ ...d, email: d.submission_id.slice(-4) + '@x.com' }), e.notify(d.submission_id), d.submission_id));
  assert.strictEqual(e.dataRows().length, 3);
  assert.ok(e.dataRows().every(r => r[ST()] === 'deferred: daily mail quota'));
  e.quota.left = 100;
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 3);
  assert.deepStrictEqual(e.dataRows().map(r => r[SID()]), ids);
});

test('lost beacon: retry job sends a "pending" row after the grace period, not before', () => {
  const e = makeEnv(PROPS);
  e.post(base());
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 0, 'fresh pending row is left to the beacon');
  e.dataRows()[0][ISO()] = ago(3 * 60 * 1000);
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 1);
});

test('a stuck "sending" mark is retried only after it is stale', () => {
  const e = makeEnv(PROPS);
  const d = base();
  e.post(d);
  e.dataRows()[0][ST()] = 'sending@' + ago(60 * 1000);
  e.notify(d.submission_id);
  assert.strictEqual(e.mails.length, 0, 'someone else is sending right now');
  e.dataRows()[0][ST()] = 'sending@' + ago(11 * 60 * 1000);
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 1);
});

test('mail is sent WITHOUT holding the lock (other submissions are not blocked)', () => {
  const e = makeEnv(PROPS);
  const d = base();
  e.post(d);
  let heldDuringMail = null;
  e.hooks.onMail = () => { heldDuringMail = e.lockState.held; };
  e.notify(d.submission_id);
  assert.strictEqual(heldDuringMail, false);
});

// ---- validation and bots ----
test('missing consent / invalid input rejected, nothing stored', () => {
  const e = makeEnv(PROPS);
  assert.strictEqual(e.post({ ...base(), consent_data: false }).error, 'consent_required');
  assert.strictEqual(e.post({ ...base(), email: 'nope' }).error, 'invalid_email');
  assert.strictEqual(e.post({ ...base(), full_name: 'x' }).error, 'invalid_name');
  assert.strictEqual(e.post('{bad').error, 'bad_request');
  assert.strictEqual(e.post('x'.repeat(9000)).error, 'bad_request');
  assert.strictEqual(e.post({ ...base(), submission_id: 'x' }).error, 'bad_request');
  assert.strictEqual(e.dataRows().length, 0);
});

test('honeypot / too fast → Suspicious sheet, no row, ok to client', () => {
  const e = makeEnv(PROPS);
  assert.deepStrictEqual(e.post({ ...base(), website: 'spam.com' }), { ok: true });
  assert.deepStrictEqual(e.post({ ...base(), fill_ms: 300 }), { ok: true });
  assert.strictEqual(e.sheets.Suspicious.rows.length, 3);
  assert.strictEqual(e.dataRows().length, 0);
});

test('direct requests without a valid token are refused; real client still passes', () => {
  const e = makeEnv(PROPS);
  for (let i = 0; i < 60; i++) assert.strictEqual(e.post({ ...base(), email: `bot${i}@x.com`, turnstile_token: '' }).error, 'captcha_failed');
  assert.strictEqual(e.post({ ...base(), turnstile_token: 'bad' }).error, 'captcha_failed');
  assert.strictEqual(e.post({ ...base(), turnstile_token: 'good-token-evil' }).error, 'captcha_failed');
  assert.strictEqual(e.dataRows().length, 0);
  assert.deepStrictEqual(e.post(base()), { ok: true });
});

test('without TURNSTILE_SECRET: refused, unless ALLOW_NO_CAPTCHA=true', () => {
  assert.strictEqual(makeEnv({ NOTIFY_EMAIL: 'o@x.com' }).post(base()).error, 'captcha_not_configured');
  assert.deepStrictEqual(makeEnv({ NOTIFY_EMAIL: 'o@x.com', ALLOW_NO_CAPTCHA: 'true' }).post({ ...base(), turnstile_token: '' }), { ok: true });
});

// ---- limits ----
test('global limit: 50 new submissions per 10 min by default', () => {
  const e = makeEnv(PROPS);
  const res = [];
  for (let i = 0; i < 52; i++) res.push(e.post({ ...base(), email: `c${i}@example.com` }));
  assert.strictEqual(res.filter(r => r.ok).length, 50);
  assert.strictEqual(res[50].error, 'busy');
  assert.strictEqual(e.dataRows().length, 50);
});

test('global limit is configurable via GLOBAL_LIMIT_10MIN', () => {
  const e = makeEnv({ ...PROPS, GLOBAL_LIMIT_10MIN: '80' });
  let ok = 0;
  for (let i = 0; i < 85; i++) if (e.post({ ...base(), email: `c${i}@example.com` }).ok) ok++;
  assert.strictEqual(ok, 80);
});

test('per-client-email limit: 5 per hour', () => {
  const e = makeEnv(PROPS);
  const res = [];
  for (let i = 0; i < 7; i++) res.push(e.post(base()));
  assert.strictEqual(e.dataRows().length, 5);
  assert.strictEqual(res[6].error, 'busy');
});

// ---- data hygiene ----
test('tracking: any parameter is stored (forwarding policy lives in config.js); keys/values bounded', () => {
  const e = makeEnv(PROPS);
  const t = { utm_source: 'ig', new_tag: 'x', email: 'a@b.c', 'bad key!': 'v', long: 'z'.repeat(900) };
  e.post({ ...base(), tracking: t });
  assert.strictEqual(e.dataRows()[0][col('Tracking params')], 'utm_source=ig&new_tag=x&email=a@b.c&long=' + 'z'.repeat(500));
});

test('formula injection is neutralised in the sheet', () => {
  const e = makeEnv(PROPS);
  e.post({ ...base(), full_name: '=HYPERLINK("http://evil","x")' });
  assert.ok(e.dataRows()[0][col('Full name')].startsWith("'="));
});

test('Submissions sheet stores no referrer / user agent', () => {
  assert.strictEqual(col('Referrer'), -1);
  assert.strictEqual(col('User agent'), -1);
});

test('REGRESSION: retry job delivers an old pending row beyond the newest 2000 rows', () => {
  const e = makeEnv(PROPS);
  const old = base();
  e.post(old);
  const sh = e.sheets.Submissions;
  e.dataRows()[0][ISO()] = ago(60 * 60 * 1000);
  const tpl = sh.rows[1];
  for (let i = 0; i < 2500; i++) {
    const r = tpl.slice(); r[SID()] = 'ffffffff-0000-4000-8000-' + String(i).padStart(12, '0'); r[ST()] = 'sent'; sh.rows.push(r);
  }
  e.ctx.retryPendingEmails();
  assert.strictEqual(e.mails.length, 1);
  assert.ok(e.mails[0].body.includes(old.submission_id));
  assert.strictEqual(e.dataRows()[0][ST()], 'sent');
  assert.deepStrictEqual(e.post(old), { ok: true, duplicate: true }, 'old submission_id is still recognised');
});

test('LIVE REGRESSION: setup() never run → first web request installs the triggers, exactly once', () => {
  const e = makeEnv(PROPS);
  assert.strictEqual(e.triggers.length, 0);
  e.post(base());
  const fns = e.triggers.map(t => t.getHandlerFunction()).sort();
  assert.deepStrictEqual(fns, ['purgeExpired', 'retryPendingEmails']);
  e.post(base()); e.notify('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  assert.strictEqual(e.triggers.length, 2, 'not re-installed');
  assert.strictEqual(e.lockState.held, false);
});

test('setup() does not duplicate self-installed triggers', () => {
  const e = makeEnv(PROPS);
  e.post(base());
  e.ctx.setup();
  assert.strictEqual(e.triggers.length, 2);
});

// ---- purge / concurrency ----
test('purgeExpired() deletes rows past retention', () => {
  const e = makeEnv({ ...PROPS, RETENTION_DAYS: '1095', SUSPECT_RETENTION_DAYS: '30' });
  e.post(base()); e.post(base());
  e.post({ ...base(), website: 'spam' });
  e.dataRows()[0][ISO()] = '2020-01-01T00:00:00.000Z';
  e.sheets.Suspicious.rows[1][1] = '2026-01-01T00:00:00.000Z';
  e.ctx.purgeExpired();
  assert.strictEqual(e.dataRows().length, 1);
  assert.strictEqual(e.sheets.Suspicious.rows.length, 1);
  assert.strictEqual(e.lockState.held, false);
});

test('purgeExpired() cannot run while a row is being appended', () => {
  const e = makeEnv({ ...PROPS, RETENTION_DAYS: '30' });
  e.post(base());
  e.dataRows()[0][ISO()] = '2020-01-01T00:00:00.000Z';
  let once = false;
  e.hooks.onAppend = () => { if (!once) { once = true; e.ctx.purgeExpired(); } };
  e.post(base());
  assert.ok(e.lockState.refused >= 1);
  assert.strictEqual(e.dataRows().length, 2);
});

test('row purged while its mail is in flight: no status lands on another row', () => {
  const e = makeEnv({ ...PROPS, RETENTION_DAYS: '30' });
  const a = base(), b = base();
  e.post(a); e.post(b);
  e.dataRows()[0][ISO()] = '2020-01-01T00:00:00.000Z';
  e.hooks.onMail = () => { e.hooks.onMail = null; e.ctx.purgeExpired(); };   // lock is free during mail
  e.notify(a.submission_id);
  assert.strictEqual(e.dataRows().length, 1);
  assert.strictEqual(e.dataRows()[0][SID()], b.submission_id);
  assert.strictEqual(e.dataRows()[0][ST()], 'pending', 'B keeps its own status');
});

let failed = 0;
for (const [name, fn] of tests) {
  try { fn(); console.log('PASS', name); } catch (err) { failed++; console.log('FAIL', name, '\n ', err.message); }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);
