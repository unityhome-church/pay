(function () {
  'use strict';
  var CFG = window.UNITYHOME_CONFIG;
  var I18N = window.UNITYHOME_I18N;
  var LANGS = ['en', 'uk'];
  var params = new URLSearchParams(window.location.search);
  var startedAt = Date.now();
  var turnstileToken = '';

  // ---------- language ----------
  function pickLang() {
    var fromUrl = params.get('lang');
    if (LANGS.indexOf(fromUrl) >= 0) return fromUrl;
    try { var saved = localStorage.getItem('uh_lang'); if (LANGS.indexOf(saved) >= 0) return saved; } catch (e) {}
    return CFG.DEFAULT_LANG || 'en';
  }
  var lang = pickLang();

  function t(key) { return (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key; }

  function applyLang() {
    document.documentElement.lang = lang === 'uk' ? 'uk' : 'en';
    document.title = t('doc_title');
    document.querySelectorAll('[data-i18n]').forEach(function (el) { el.textContent = t(el.getAttribute('data-i18n')); });
    // Only our own trusted strings from i18n.js are rendered as HTML.
    document.querySelectorAll('[data-i18n-html]').forEach(function (el) { el.innerHTML = t(el.getAttribute('data-i18n-html')); });
    document.querySelectorAll('a[data-keep-lang]').forEach(function (a) {
      a.href = a.getAttribute('href').split('?')[0] + '?lang=' + lang;
    });
    try { localStorage.setItem('uh_lang', lang); } catch (e) {}
  }

  // ---------- tracking params passthrough ----------
  // Every parameter of the landing URL is carried over to mono and stored, EXCEPT those matching
  // a mask in CFG.BLOCKED_PARAMS (config.js). Masks are case-insensitive; '*' matches any characters.
  function maskToRegExp(mask) {
    var esc = String(mask).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp('^' + esc + '$', 'i');
  }
  var BLOCKED = (CFG.BLOCKED_PARAMS || []).map(maskToRegExp);
  function isBlocked(key) { return BLOCKED.some(function (re) { return re.test(key); }); }
  function trackingParams() {
    var out = new URLSearchParams();
    params.forEach(function (v, k) { if (!isBlocked(k)) out.append(k, v); });
    return out;
  }
  function payUrl() {
    var url = new URL(CFG.PAY_URL);
    trackingParams().forEach(function (v, k) { if (!url.searchParams.has(k)) url.searchParams.append(k, v); });
    return url.toString();
  }
  function trackingObject() {
    var o = {};
    trackingParams().forEach(function (v, k) { if (Object.keys(o).length < 30) o[k.slice(0, 60)] = v.slice(0, 500); });
    return o;
  }

  // ---------- helpers ----------
  function uuid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (crypto.getRandomValues(new Uint8Array(1))[0] & 15);
      return (c === 'x' ? r : (r & 3) | 8).toString(16);
    });
  }
  var submissionId = uuid(); // one per page load → server de-duplicates retries

  var $ = function (id) { return document.getElementById(id); };
  var form = $('form'), btn = $('submit'), errBox = $('error'), fallback = $('fallback');

  function showError(key, withFallback) {
    errBox.textContent = t(key);
    errBox.hidden = false;
    fallback.hidden = !withFallback;
    if (withFallback) fallback.href = payUrl();
  }
  function clearError() { errBox.hidden = true; fallback.hidden = true; }

  function validate(d) {
    var name = d.full_name.replace(/\s+/g, ' ').trim();
    if (name.length < 2 || name.length > 120) return 'err_name';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email) || d.email.length > 254) return 'err_email';
    if (!d.consent_service || !d.consent_data) return 'err_consent';
    if (CFG.TURNSTILE_SITEKEY && !d.turnstile_token) return 'err_captcha';
    return null;
  }

  function send(payload) {
    // text/plain keeps this a "simple" CORS request: no preflight, which Apps Script cannot answer.
    return fetch(CFG.APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store',
    }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (j) {
      if (!j || j.ok !== true) throw new Error((j && j.error) || 'bad response');
      return j;
    });
  }

  // Fire-and-forget: asks the Apps Script to mail the saved submission. `keepalive` lets it survive the
  // page navigation; if it is lost anyway, the retryPendingEmails() trigger sends the mail within minutes.
  // No sendBeacon: it always sends cookies, and live test showed beacon requests from a browser signed in
  // to Google never reached doPost. credentials:'omit' is the same mode as the (working) submit request.
  function notifyLater(sid) {
    var body = JSON.stringify({ action: 'notify', submission_id: sid });
    try {
      fetch(CFG.APPS_SCRIPT_URL, { method: 'POST', mode: 'no-cors', keepalive: true, credentials: 'omit',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: body }).catch(function () {});
    } catch (e) {}
  }

  function sendWithRetry(payload) {
    return send(payload).catch(function (err) {
      if (/^captcha/.test(err.message)) throw err;   // token is single-use: retrying cannot help
      return new Promise(function (res) { setTimeout(res, 1500); }).then(function () { return send(payload); });
    });
  }

  // ---------- Cloudflare Turnstile (required by the Apps Script in production) ----------
  function initTurnstile() {
    if (!CFG.TURNSTILE_SITEKEY) return;
    window.uhTurnstileReady = function () {
      window.turnstile.render('#captcha', {
        sitekey: CFG.TURNSTILE_SITEKEY,
        language: lang,
        callback: function (tok) { turnstileToken = tok; },
        'expired-callback': function () { turnstileToken = ''; },
      });
    };
    var s = document.createElement('script');
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?onload=uhTurnstileReady&render=explicit';
    s.async = true; s.defer = true;
    document.head.appendChild(s);
  }

  // ---------- wiring ----------
  $('lang').addEventListener('click', function () {
    lang = lang === 'en' ? 'uk' : 'en';
    applyLang();
    if (!errBox.hidden) clearError();
  });

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    clearError();
    var data = {
      full_name: $('full_name').value,
      email: $('email').value.trim().toLowerCase(),
      consent_service: $('consent_service').checked,
      consent_data: $('consent_data').checked,
      turnstile_token: turnstileToken,
    };
    var problem = validate(data);
    if (problem) { showError(problem, false); return; }

    var payload = {
      submission_id: submissionId,
      full_name: data.full_name.replace(/\s+/g, ' ').trim(),
      email: data.email,
      consent_service: data.consent_service,
      consent_data: data.consent_data,
      terms_version: CFG.TERMS_VERSION,
      lang: lang,
      website: $('website').value,           // honeypot
      fill_ms: Date.now() - startedAt,        // time spent on the page
      tracking: trackingObject(),
      turnstile_token: data.turnstile_token,
    };

    btn.disabled = true;
    btn.textContent = t('sending');
    // The client waits only for the row to be saved; the email is sent in the background.
    sendWithRetry(payload).then(function () {
      notifyLater(submissionId);
      window.location.assign(payUrl());
    }).catch(function (err) {
      btn.disabled = false;
      btn.textContent = t('submit');
      if (/^captcha_failed/.test(err.message)) {
        turnstileToken = '';
        if (window.turnstile) window.turnstile.reset('#captcha');
        showError('err_captcha', false);
      } else {
        showError('err_send', true);
      }
    });
  });

  applyLang();
  initTurnstile();

  // Exposed for automated tests only.
  window.__uh = { payUrl: payUrl, trackingObject: trackingObject, validate: validate, isBlocked: isBlocked };
})();
