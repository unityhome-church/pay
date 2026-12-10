(function () {
  var p = new URLSearchParams(location.search).get('lang');
  var lang = p === 'uk' || p === 'en' ? p : (function () { try { return localStorage.getItem('uh_lang'); } catch (e) { return null; } })() || 'en';
  document.documentElement.lang = lang;
  document.querySelectorAll('[data-lang]').forEach(function (s) { s.hidden = s.getAttribute('data-lang') !== lang; });
})();
