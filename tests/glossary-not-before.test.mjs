// GLOSSARY not_before — a per-term exclusion for a homograph (engine/game/index.html
// glossEntryPattern / glossAlternation).
//
// "lift" in Steel Curtain is the barrage lift, but the narration also uses the verb ("Wakely lifts
// the spare test set", "You lift the primary handset"). Measured 8 Dec 2026 on 39 stored demo
// sessions: 644 matches, 24 of them the physical sense, and in 14 sessions a physical "lift" took
// one of the term's three underlines. not_before on that ONE entry removes all 24, no barrage use.
//
// Two guarantees, both checked here against the REAL page in jsdom (no model calls):
//   1. UNCHANGED  every live glossary term (519 terms, 28 scenarios, frozen in
//                 tests/fixtures/glossary/live-patterns-20261208.json from master 7708b08,
//                 before this change) builds the same pattern, byte for byte, and each
//                 scenario's whole alternation hashes the same. A malformed not_before is inert.
//   2. LIFT       the frozen real sentences: physical senses are not wrapped, barrage senses
//                 are, and the 3-underline cap goes to barrage uses only.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const head  = s => console.log(`\n── ${s}`);
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  — ${detail}`}`); if (!ok) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const json  = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });

const BOOT = { scenario: { id: 'nb_test', title: 'NB Test', sessionTargetMinutes: 15, playerRoleOptions: [] }, locations: [], characters: [], cluesCatalog: [] };
const dom = new JSDOM(fs.readFileSync(path.join(REPO_DIR, 'engine/game/index.html'), 'utf8'), {
  url: 'http://localhost/game?scenarioId=nb_test', runScripts: 'dangerously', pretendToBeVisual: true,
  beforeParse(win) {
    win.fetch = async u => (String(u).includes('/bootstrap') ? json(BOOT) : json({}));
    win.scrollTo = () => {};
    win.HTMLElement.prototype.scrollIntoView = () => {};
    win.speechSynthesis ??= { getVoices: () => [], cancel() {}, speak() {} };
    win.console.error = () => {};
  },
});
const win = dom.window;
await new Promise(r => win.addEventListener('load', r, { once: true }));
const ready = () => { try { return !!win.eval('typeof scenario !== "undefined" && scenario'); } catch { return false; } };
for (let i = 0; i < 100 && !ready(); i++) await sleep(50);
if (!ready()) { console.error('page never loaded the stubbed bootstrap'); process.exit(1); }
const setGlossary = g => win.eval(`gameState = ${JSON.stringify({ scenarioId: 'nb_test', location: 'loc_a', act: 1, remainingMinutes: 25, elapsedMinutes: 5, turnCount: 1, npc_states: {}, discoveredFacts: [], visitedLocations: ['loc_a'], glossary: g })};`);

// ── 1. Every live term unchanged ─────────────────────────────────────────────
const FROZEN = JSON.parse(fs.readFileSync(path.join(REPO_DIR, 'tests/fixtures/glossary/live-patterns-20261208.json'), 'utf8'));
head(`unchanged: ${FROZEN.scenarios.length} scenarios, ${FROZEN.scenarios.reduce((n, s) => n + s.terms.length, 0)} live terms (frozen pre-change)`);
let termsChecked = 0, termDiffs = [], altDiffs = [];
for (const s of FROZEN.scenarios) {
  setGlossary(s.terms.map(term => ({ term, definition: 'D' })));
  const uniq = win.glossaryUniqTerms();
  for (const t of uniq) {
    termsChecked++;
    if (win.glossEntryPattern(t) !== s.patterns[t.term]) termDiffs.push(`${s.id}: ${t.term}`);
  }
  const sha = crypto.createHash('sha256').update(win.glossAlternation(uniq)).digest('hex');
  if (sha !== s.alternationSha256) altDiffs.push(s.id);
}
check(`every term's pattern byte-identical (${termsChecked} distinct)`, termDiffs.length === 0, termDiffs.slice(0, 5).join('; '));
check('every scenario\'s full alternation hashes the same', altDiffs.length === 0, altDiffs.join(', '));

head('a malformed not_before is inert');
const base = win.glossTermPattern('lift');
for (const [label, nb] of [['absent', undefined], ['empty list', []], ['a string', 'the'], ['numbers', [1, 2]], ['phrases / regex', ['the lid', '.*', '']]]) {
  check(`${label} → same pattern`, win.glossEntryPattern({ term: 'lift', not_before: nb }) === base);
}

// ── 2. "lift" in Steel Curtain ───────────────────────────────────────────────
const LIFT_NB = ['the', 'his', 'her', 'its', 'it', 'out', 'up', 'him', 'them', 'your', 'my', 'their'];
const SC = FROZEN.scenarios.find(s => s.id === 'steel_curtain_cantigny');
const scGloss = SC.terms.map(term => ({ term, definition: term.toLowerCase() === 'lift' ? 'DEF-lift' : `DEF-${term}`, ...(term.toLowerCase() === 'lift' ? { not_before: LIFT_NB } : {}) }));
setGlossary(scGloss);
const liftSpans = text => [...win.markupGlossaryTerms(text).matchAll(/<span class="gloss-term" data-def="DEF-lift">([^<]*)<\/span>/g)].map(m => m[1]);

// Physical sense — every one a real sentence from a stored Steel Curtain demo session.
const PHYSICAL = [
  'Captain Théodore Beaumont lifts his eyes from the coordination agreement.',
  'he forces it with his palm — and lifts the instrument out wrapped in oilcloth.',
  'Wakely lifts the spare test set free and sets it on the shelf.',
  'You lift it from its hook and hold it to your ear.',
  '*He lifts the lid with both hands, rummages past the cable reels.*',
  'The cordite smell sharpens as he lifts the gas blanket.',
  'He pulls the chest lid back and lifts out a second instrument, smaller than the first.',
  'He lifts out two coils of twisted pair and sets them on the table.',
  'Wakely lifts the spare from the chest, checks its battery.',
  'He pulls the chest open with one hand and lifts the reel with the other.',
  'You lift the primary handset and key the magneto.',
  'then lifts out a canvas-wrapped instrument.',
  'Wakely lifts the spare test set\nfrom the chest.',
];
// Barrage sense — real sentences, including the followers that must NOT be excluded.
const BARRAGE = [
  ['The lift schedule is pinned to the map table.', 'lift'],
  ['Green rocket: barrage on target, continue lift. Red: short round, hold.', 'lift'],
  ['The third lift fires at 06:09.', 'lift'],
  ['Lift one at 6:43, lift two two minutes behind it.', 'Lift'],
  ['Lift two is twenty-two minutes behind you.', 'Lift'],
  ['fifty meters left on Lift 3, the transition lift off the German wire.', 'Lift'],
  ['If your heavy pieces delay a lift, the French batteries advance.', 'lift'],
  ['Seven lifts, two rockets.', 'lifts'],
  ['all seven lifts walked and done, the last shell in.', 'lifts'],
  ['The pyrotechnic signal authorizes the lift hold.', 'lift'],
  ['Without the transition lift, the east cellar position was not won.', 'lift'],
  ['the lift schedule\'s third line — the eastern sector.', 'lift'],
];
head('physical sense: not underlined');
for (const s of PHYSICAL) check(JSON.stringify(s.slice(0, 60)), liftSpans(s).length === 0, win.markupGlossaryTerms(s));
head('barrage sense: still underlined');
for (const [s, want] of BARRAGE) check(JSON.stringify(s.slice(0, 60)), liftSpans(s).includes(want), win.markupGlossaryTerms(s));
head('known limit, documented: "off" is not excluded (it also follows the barrage sense)');
check('"pencil lifts off the paper" still matches', liftSpans('*Beaumont\'s pencil lifts off the paper.*').length === 1);
head('other terms in the same scenario unaffected by lift\'s not_before');
const others = SC.terms.filter(t => t.toLowerCase() !== 'lift' && /^[A-Za-z][A-Za-z -]*$/.test(t)).slice(0, 8);
for (const t of others) {
  const html = win.markupGlossaryTerms(`and the ${t} the`);
  check(`"${t}" followed by "the" still matches`, html.includes(`>${t}</span>`), html);
}

// ── 3. The 3-underline cap goes to barrage uses ──────────────────────────────
head('underline cap: excluded occurrences take no slot');
win.eval(`ttsEnabled = false; sessionId = 'nb-test'; glossTurnKeys = []; glossTurnsCommitted = 0;`);
const render = narrative => win.eval(`renderOutput(${JSON.stringify({ narrative, choices: ['Go on'] })}); [...document.querySelectorAll('#story .scene-card')].pop()`);
const liftMarks = card => [...card.querySelectorAll('.gloss-term, .gloss-capped')].filter(s => /^lift/i.test(s.textContent)).map(s => `${s.textContent}:${s.classList.contains('gloss-term') ? 'U' : 'P'}`);
const c0 = render('Wakely lifts the spare test set from the chest. The lift schedule is pinned to the map table. You lift the primary handset.');
const c1 = render('The third lift fires at 06:09. Seven lifts, two rockets.');
const c2 = render('Continue lift.');
check('opening: the two physical lifts get no span; the barrage lift is underlined', JSON.stringify(liftMarks(c0)) === JSON.stringify(['lift:U']), JSON.stringify(liftMarks(c0)));
check('turn 2: two more barrage lifts, both underlined (slots 2 and 3)', JSON.stringify(liftMarks(c1)) === JSON.stringify(['lift:U', 'lifts:U']), JSON.stringify(liftMarks(c1)));
check('turn 3: fourth barrage lift is capped', JSON.stringify(liftMarks(c2)) === JSON.stringify(['lift:P']), JSON.stringify(liftMarks(c2)));
check('cap keyer still names the term for an inflected span', win.glossTermKeyer()('lifts') === 'lift');

console.log(`\n${fails ? `${fails} FAILED` : 'ALL PASS'}`);
process.exit(fails ? 1 : 0);
