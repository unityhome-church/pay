// End-to-end browser test of the static page with mocked Apps Script and monobank.
// Usage: (cd tests && npm i) && node tests/frontend.test.js
'use strict';
const path = require('path');
const http = require('http');
const fs = require('fs');
const assert = require('assert');
const { chromium } = require('playwright-core');

const ROOT = path.join(__dirname, '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

function serve() {
  return new Promise(res => {
    const s = http.createServer((req, rsp) => {
      const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/^\/$/, '/index.html'));
      if (!p.startsWith(ROOT) || !fs.existsSync(p)) { rsp.writeHead(404); return rsp.end(); }
      let body = fs.readFileSync(p);
      // Never hit the real deployment or Cloudflare from tests: mocked Apps Script URL, Turnstile off.
      if (p.endsWith('config.js')) body = Buffer.from(body.toString()
        .replace(/APPS_SCRIPT_URL:\s*'[^']*'/, "APPS_SCRIPT_URL: 'https://script.google.com/macros/s/TEST/exec'")
        .replace(/TURNSTILE_SITEKEY:\s*'[^']*'/, "TURNSTILE_SITEKEY: ''"));
      rsp.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
      rsp.end(body);
    }).listen(0, () => res(s));
  });
}

function findChromium() {
  const base = path.join(process.env.HOME, 'Library/Caches/ms-playwright');
  const dir = fs.readdirSync(base).find(d => d.startsWith('chromium_headless_shell-'));
  const root = path.join(base, dir);
  const sub = fs.readdirSync(root).find(d => d.startsWith('chrome-'));
  return path.join(root, sub, 'chrome-headless-shell');
}

(async () => {
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || findChromium() });
  let failed = 0;
  const run = async (name, fn) => {
    const page = await browser.newPage();
    const posts = [];
    let scriptMode = 'ok';
    await page.route('https://script.google.com/**', async route => {
      posts.push({ headers: route.request().headers(), body: route.request().postData(), at: Date.now() });
      const isNotify = /"action":"notify"/.test(route.request().postData() || '');
      if (isNotify) await new Promise(r => setTimeout(r, 8000));   // mail is slow; must not delay redirect
      if (scriptMode === 'fail') return route.fulfill({ status: 500, body: 'x' });
      return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"ok":true}' });
    });
    await page.route('https://pay.mbnk.biz/**', route => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>mono</h1>' }));
    try { await fn(page, posts, m => { scriptMode = m; }); console.log('PASS', name); }
    catch (e) { failed++; console.log('FAIL', name, '\n ', e.message); }
    await page.close();
  };

  const fill = async page => {
    await page.fill('#full_name', 'Shevchenko Taras Hryhorovych');
    await page.fill('#email', 'taras@example.com');
    await page.check('#consent_service');
    await page.check('#consent_data');
    await page.waitForTimeout(2100);
  };

  await run('default English, switch to Ukrainian and back', async page => {
    await page.goto(origin + '/');
    assert.strictEqual(await page.textContent('#submit'), 'Continue to payment');
    await page.click('#lang');
    assert.strictEqual(await page.textContent('#submit'), 'Перейти до оплати');
    assert.strictEqual(await page.getAttribute('html', 'lang'), 'uk');
    assert.ok((await page.getAttribute('a[href^="privacy.html"]', 'href')).endsWith('?lang=uk'));
    await page.click('#lang');
    assert.strictEqual(await page.textContent('#submit'), 'Continue to payment');
  });

  await run('?lang=uk opens Ukrainian', async page => {
    await page.goto(origin + '/?lang=uk');
    assert.strictEqual(await page.textContent('h1'), 'Ваші дані');
  });

  await run('checkboxes start unchecked; submit without consent is blocked', async (page, posts) => {
    await page.goto(origin + '/');
    assert.strictEqual(await page.isChecked('#consent_service'), false);
    assert.strictEqual(await page.isChecked('#consent_data'), false);
    await page.fill('#full_name', 'Test Name');
    await page.fill('#email', 'a@example.com');
    await page.click('#submit');
    assert.ok(await page.isVisible('#error'));
    assert.strictEqual(posts.length, 0);
  });

  await run('submit → POST to Apps Script (simple CORS) → redirect to mono with utm params', async (page, posts) => {
    await page.goto(origin + '/?utm_source=ig&utm_medium=social&utm_content=link_in_bio&fbclid=XYZ&lang=en');
    await fill(page);
    const t0 = Date.now();
    await Promise.all([page.waitForURL(/pay\.mbnk\.biz/), page.click('#submit')]);
    assert.ok(Date.now() - t0 < 4000, 'redirect must not wait for the (slow) mail beacon');
    const u = new URL(page.url());
    assert.strictEqual(u.origin + u.pathname, 'https://pay.mbnk.biz/mVUIXhkRVYf3');
    assert.strictEqual(u.searchParams.get('utm_source'), 'ig');
    assert.strictEqual(u.searchParams.get('utm_medium'), 'social');
    assert.strictEqual(u.searchParams.get('utm_content'), 'link_in_bio');
    assert.strictEqual(u.searchParams.get('fbclid'), 'XYZ');
    assert.strictEqual(u.searchParams.get('lang'), null);
    await page.waitForTimeout(300);
    const submits = posts.filter(p => !/"action":"notify"/.test(p.body));
    const notifies = posts.filter(p => /"action":"notify"/.test(p.body));
    assert.strictEqual(submits.length, 1);
    assert.strictEqual(notifies.length, 1, 'notify beacon fired');
    assert.ok(submits[0].headers['content-type'].startsWith('text/plain'));
    const b = JSON.parse(submits[0].body);
    assert.strictEqual(JSON.parse(notifies[0].body).submission_id, b.submission_id);
    assert.strictEqual(b.full_name, 'Shevchenko Taras Hryhorovych');
    assert.strictEqual(b.email, 'taras@example.com');
    assert.strictEqual(b.consent_service, true);
    assert.strictEqual(b.consent_data, true);
    assert.strictEqual(b.terms_version, '2026-11-28');
    assert.deepStrictEqual(b.tracking, { utm_source: 'ig', utm_medium: 'social', utm_content: 'link_in_bio', fbclid: 'XYZ' });
    assert.ok(b.fill_ms >= 2000);
    assert.strictEqual(b.website, '');
  });

  await run('all params reach mono except BLOCKED_PARAMS masks (lang, mono control params)', async (page, posts) => {
    await page.goto(origin + '/?utm_source=ig&new_tag=1&email=a%40b.com&lang=uk&mbnk=off&OTQR=1&x-expirenza=true&gclid=G1');
    await fill(page);
    await Promise.all([page.waitForURL(/pay\.mbnk\.biz/), page.click('#submit')]);
    const u = new URL(page.url());
    assert.deepStrictEqual([...u.searchParams.keys()], ['utm_source', 'new_tag', 'email', 'gclid']);
    assert.strictEqual(u.searchParams.get('email'), 'a@b.com');
    const b = JSON.parse(posts.find(p => !/"action":"notify"/.test(p.body)).body);
    assert.deepStrictEqual(Object.keys(b.tracking), ['utm_source', 'new_tag', 'email', 'gclid']);
    assert.strictEqual(b.referrer, undefined);
    assert.strictEqual(b.user_agent, undefined);
  });

  await run('BLOCKED_PARAMS masks: case-insensitive, exact unless "*" is used', async page => {
    await page.goto(origin + '/');
    assert.strictEqual(await page.evaluate(() => window.__uh.isBlocked('LANG')), true);
    assert.strictEqual(await page.evaluate(() => window.__uh.isBlocked('language')), false);
    assert.strictEqual(await page.evaluate(() => window.__uh.isBlocked('utm_source')), false);
  });

  await run('Apps Script down → error + "continue anyway" link keeps utm', async (page, posts, mode) => {
    mode('fail');
    await page.goto(origin + '/?utm_source=ig');
    await fill(page);
    await page.click('#submit');
    await page.waitForSelector('#fallback:not([hidden])', { timeout: 8000 });
    assert.strictEqual(posts.length, 2, 'one retry expected, no notify beacon');
    assert.strictEqual(await page.getAttribute('#fallback', 'href'), 'https://pay.mbnk.biz/mVUIXhkRVYf3?utm_source=ig');
    assert.strictEqual(await page.isDisabled('#submit'), false);
  });

  await run('privacy page follows language', async page => {
    await page.goto(origin + '/privacy.html?lang=uk');
    assert.ok(await page.isVisible('section[data-lang="uk"]'));
    assert.ok(!(await page.isVisible('section[data-lang="en"]')));
  });

  await browser.close();
  server.close();
  console.log(failed ? `\n${failed} failed` : '\nall passed');
  process.exit(failed ? 1 : 0);
})();
