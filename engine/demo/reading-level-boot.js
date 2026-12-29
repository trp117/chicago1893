// READING LEVEL picker, part 1 — runs in <head>, before every page script, on the pages that show
// the picker (readingLevelPicker.js). Injected only when READING_LEVELS_ENABLED is on.
//
// It owns the page's one reading level. The control (reading-level-picker.js), the page URL and
// every request read and write it here, so they cannot disagree:
//   - on load: a known ?level= wins, then this tab's saved choice, then the configured default;
//   - on every change: saved for the tab (sessionStorage) and written back to ?level=;
//   - on every request that carries a level (/cold-open, the cold open's first /turn, /start,
//     /closing-prose): the current level replaces whatever the page script put there, because the
//     page scripts read ?level= once, at load. Advanced sends no level at all.
// Later turns need nothing: the server keeps the level in the session's state.
(function () {
  'use strict';
  var CFG = window.__READING_LEVEL_CONFIG__;
  var KEY = 'reading-level';
  function known(v) {
    v = String(v == null ? '' : v).trim().toLowerCase();
    return CFG.options.some(function (o) { return o.value === v; }) ? v : null;
  }
  function fromUrl() { try { return known(new URLSearchParams(location.search).get('level')); } catch (e) { return null; } }
  function saved() { try { return known(sessionStorage.getItem(KEY)); } catch (e) { return null; } }

  var current;
  function set(v) {
    current = known(v) || CFG.defaultLevel;
    try { sessionStorage.setItem(KEY, current); } catch (e) {}
    try {
      var u = new URL(location.href);
      u.searchParams.set('level', current);
      history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    } catch (e) {}
  }
  set(fromUrl() || saved());
  // What the server is sent: null for the default prose (Advanced).
  function sent() { return current === CFG.noLevel ? null : current; }

  function put(obj, key) { if (sent()) obj[key] = sent(); else delete obj[key]; }
  var pageFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      if (typeof input === 'string') {
        var path = input.split('?')[0];
        if (/\/game\/api\/(cold-open|closing-prose)$/.test(path)) {
          var q = new URLSearchParams(input.split('?')[1] || '');
          if (sent()) q.set('level', sent()); else q.delete('level');
          input = path + '?' + q;
        } else if (/\/game\/api\/(start|turn)$/.test(path) && init && typeof init.body === 'string') {
          var body = JSON.parse(init.body);
          if (/start$/.test(path)) put(body, 'readingLevel');
          else if (body.coldOpen) put(body.coldOpen, 'level');
          init = Object.assign({}, init, { body: JSON.stringify(body) });
        }
      }
    } catch (e) {}
    return pageFetch.call(window, input, init);
  };

  window.__readingLevel = { options: CFG.options, get: function () { return current; }, set: set };
})();
