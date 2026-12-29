// READING LEVEL picker, part 2 — the control. Injected last before </body>, after cold-open.js /
// direct-start.js, whose entry function (renderStreamlinedScreen1) it wraps. The page calls that
// function on load and again on every restart, so the control is offered before each playthrough
// and at no other time. The level itself lives in reading-level-boot.js.
//   Cold open page: a black title screen — story name, level, Begin — held until Begin; the cold
//     open is fetched and played only then, so the opening is the cut for the chosen level.
//   /game (direct start): the control sits above the entry's own Begin button.
(function () {
  'use strict';
  var RL = window.__readingLevel;
  if (!RL || typeof window.renderStreamlinedScreen1 !== 'function') return;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function control() {
    var label = el('label', 'level-control');
    label.appendChild(el('span', 'level-label', 'Reading level'));
    var select = el('select', 'level-select');
    RL.options.forEach(function (o) {
      var opt = el('option', null, o.label);
      opt.value = o.value;
      select.appendChild(opt);
    });
    select.value = RL.get();
    select.addEventListener('change', function () { RL.set(select.value); });
    label.appendChild(select);
    return label;
  }

  var enterPage = window.renderStreamlinedScreen1;

  if (window.__COLD_OPEN__) {
    window.renderStreamlinedScreen1 = function () {
      if (document.getElementById('level-gate')) return;
      var gate = el('div');
      gate.id = 'level-gate';
      gate.setAttribute('role', 'dialog');
      gate.setAttribute('aria-modal', 'true');
      var title = el('h1', 'level-title', (scenario && scenario.title) || '');
      title.id = 'level-gate-title';
      gate.setAttribute('aria-labelledby', title.id);
      var begin = el('button', 'level-begin', 'Begin');
      begin.type = 'button';
      gate.appendChild(title);
      gate.appendChild(control());
      gate.appendChild(begin);
      // The page behind is out of reach (Tab, screen readers) while the gate is up.
      var behind = [].filter.call(document.body.children, function (n) { return !n.hasAttribute('inert'); });
      behind.forEach(function (n) { n.setAttribute('inert', ''); });
      // Keys here are for the control; the cold open's own Enter/Space/Escape skip must not see them.
      gate.addEventListener('keydown', function (e) { e.stopPropagation(); });
      begin.addEventListener('click', function () {
        behind.forEach(function (n) { n.removeAttribute('inert'); });
        enterPage();       // puts the black opening overlay up first, so nothing shows in between
        gate.remove();
      });
      document.body.appendChild(gate);
      gate.querySelector('select').focus({ preventScroll: true });
    };
  } else if (window.__directStart) {
    window.renderStreamlinedScreen1 = function () {
      enterPage();
      // Absent on the role-choice screen: picking a role leads to the entry, which has it.
      var actions = document.querySelector('.ds-entry .ds-actions');
      if (actions && !actions.querySelector('.level-control')) actions.insertBefore(control(), actions.firstChild);
    };
  }
})();
