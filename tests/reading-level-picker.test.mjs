// READING_LEVELS_ENABLED — the reading-level picker on the entry screens.
//
//   node tests/reading-level-picker.test.mjs
//
// The real pages (as demoPageGuard serves them) in jsdom, against the real router, with
// api.anthropic.com scripted: what is checked is the prompt the model is actually handed.
//   OFF     every page is byte-identical to one built with no readingLevels option
//   COLD    the gate holds the cold open; each choice gives its cut, its first-turn directive and
//           its closing directive; Advanced gives the flag-off prompt, byte for byte
//   URL     ?level= preselects, is kept in step with the control, and unknown values fall back
//   RESTART the choice survives a restart and a new page in the same tab, and can be changed
//   DIRECT  /game's entry carries the control above Begin; /start is sent at the chosen level
//   SCOPE   a page that cannot show the control is left alone
// Needs restored content (Dog Green on disk); skips without it.
import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { JSDOM } from 'jsdom';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = pathToFileURL(REPO_DIR).href;
const p = (...s) => path.join(REPO_DIR, ...s);
let failed = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${!ok && detail ? `\n        ${detail}` : ''}`); if (!ok) failed++; };
async function until(fn, ms = 8000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (fn()) return true; } catch {} await new Promise(r => setTimeout(r, 20)); } return false; }

const CO = await import(`${ROOT}/engine/server/coldOpen.js`);
const DM = await import(`${ROOT}/engine/server/demoMode.js`);
const RP = await import(`${ROOT}/engine/server/readingLevelPicker.js`);
const RL = await import(`${ROOT}/engine/services/ReadingLevel.js`);

console.log('\nCONFIG');
delete process.env.READING_LEVEL_LABELS;   // the page tests below use the default set
const optionsAre = (env, labels) => JSON.stringify(RP.readingLevelOptions(env)) === JSON.stringify(['fifth', 'high_school', 'enthusiast'].map((value, i) => ({ value, label: labels[i] })));
const GRADES = ['Grades 4–5', 'Grades 8–9', 'Advanced'], ACCESS = ['Simpler', 'Standard', 'Advanced'];
check('labels: grade set by default, for "grades" and for an unknown name', [undefined, '', 'grades', 'nonsense', 'constructor'].every(v => optionsAre({ READING_LEVEL_LABELS: v }, GRADES)));
check('labels: READING_LEVEL_LABELS=accessibility → Simpler / Standard / Advanced, same values', optionsAre({ READING_LEVEL_LABELS: 'accessibility' }, ACCESS) && optionsAre({ READING_LEVEL_LABELS: ' Accessibility ' }, ACCESS));
check('the configured default is Standard / Grades 8–9 (high_school)', RP.DEFAULT_READING_LEVEL === 'high_school');
check('Simpler and Standard are the engine\'s levels; Advanced is no level', RL.READING_LEVEL_IDS.slice().sort().join() === 'fifth,high_school'
  && RL.normalizeReadingLevel('enthusiast', { READING_LEVELS_ENABLED: 'true' }) === null);
const DEFAULT = RP.DEFAULT_READING_LEVEL;

const SCENARIO_ID = 'dog_green_sector', ROLE_ID = 'role_battalion_medic';
const { JsonFileStore } = await import(`${ROOT}/engine/repositories/JsonFileStore.js`);
const store = new JsonFileStore(p('engine/data'));
const R = async f => new (await import(`${ROOT}/engine/repositories/${f}.js`))[f](store);
const repos = {
  characters: await R('CharacterRepository'), locations: await R('LocationRepository'), clues: await R('ClueRepository'),
  scenarios: await R('ScenarioRepository'), storyArcs: await R('StoryArcRepository'), players: await R('PlayerRepository'), sessions: await R('SessionRepository'),
};
let haveContent = false;
try { haveContent = !!repos.scenarios.findPlayerRoles(SCENARIO_ID).find(r => r.id === ROLE_ID); } catch {}
if (!haveContent) {
  console.log(`\nSKIP  the page tests — "${SCENARIO_ID}" content not on disk.`);
  process.exit(failed ? 1 : 0);
}

// ── Scripted api.anthropic.com ───────────────────────────────────────────────
const realFetch = globalThis.fetch;
const story = [];
const REPLY = JSON.stringify({ narrative: 'You crawl through the surf toward the nearest man.', choices: ['Press the wound', 'Drag him higher'], timeAdvance: 1 });
const sse = text => new Response([
  { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } },
].map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
globalThis.fetch = async (url, opts) => {
  const u = typeof url === 'string' ? url : url?.url;
  if (!u?.startsWith('https://api.anthropic.com/')) return realFetch(url, opts);
  const body = JSON.parse(opts.body);
  const json = text => new Response(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 20 } }), { status: 200 });
  if (body.model?.startsWith('claude-haiku')) return json('{}');
  story.push(body);
  return body.stream ? sse(REPLY) : json(REPLY);
};

const { createGameRouter, coldOpenFingerprintFor } = await import(`${ROOT}/engine/server/gameRouter.js`);
const { createMemoryDemoStore } = await import(`${ROOT}/engine/server/demoStore.js`);
const SWEEP = ['engine/data/sessions', 'engine/data/transcripts', 'data/sessions'];
const list = dir => { try { return fs.readdirSync(p(dir)); } catch { return []; } };
const before = Object.fromEntries(SWEEP.map(d => [d, new Set(list(d))]));
const servers = [], windows = [];
const listen = async app => { const s = app.listen(0); await new Promise(r => s.once('listening', r)); servers.push(s); return `http://127.0.0.1:${s.address().port}`; };
const prevFlag = process.env.READING_LEVELS_ENABLED;
const flag = on => { if (on) process.env.READING_LEVELS_ENABLED = 'true'; else delete process.env.READING_LEVELS_ENABLED; };

try {
  // Bake the opening through the real /start, as scripts/cold-open-bake.mjs does.
  flag(false);
  const bakeBase = await listen(express().use(express.json({ limit: '10mb' })).use('/game/api', createGameRouter(repos, { anthropicApiKey: 'test-key' })));
  const baked = (await realFetch(`${bakeBase}/game/api/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scenarioId: SCENARIO_ID, roleId: ROLE_ID, narrativeStyle: 'focused', onboardingFlow: 'streamlined' }) })
    .then(r => r.text())).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6))).find(e => e.type === 'done');
  const cut = t => ({ narrative: `${t} The ramp drops.`, instruction: 'Your move:', choices: ['Crawl to the man', 'Call for help'] });
  const CUT = { enthusiast: 'LEAN CUT.', high_school: 'STANDARD CUT.', fifth: 'SIMPLER CUT.' };
  const row = { scenario_id: SCENARIO_ID, role_id: ROLE_ID, status: 'ready', content: {
    intro: { name: 'Dog Green', place: 'Omaha Beach', date: 'June 6, 1944', wide: 'The first wave.', role: 'Battalion Medic', character: 'Too many wounded.' },
    lean: cut(CUT.enthusiast), levels: { fifth: cut(CUT.fifth), high_school: cut(CUT.high_school) },
    baked: { state: baked.nextState, output: baked.output, fingerprint: await coldOpenFingerprintFor(repos, SCENARIO_ID, ROLE_ID, baked.nextState), source: '/start' },
  } };
  const FAST = { titleIn: 1, quoteIn: 2, s1out: 3, s2in: 4, charIn: 5, s2out: 6, reveal: 7, skipHint: 1, fade: 1, dissolve: 1 };
  const coldOpen = CO.createColdOpenRuntime({
    config: CO.readColdOpenConfig({ DEMO_COLD_OPEN: 'true', DEMO_FEATURED_SCENARIO: SCENARIO_ID, DEMO_FEATURED_ROLE: ROLE_ID }, { demoMode: true, demoScenarios: [SCENARIO_ID, 'unbaked_s'] }),
    store: CO.createColdOpenStore({ fetchRows: async sid => sid === SCENARIO_ID ? [row] : [] }),
    fingerprintFor: (s, r, st) => coldOpenFingerprintFor(repos, s, r, st), timings: FAST,
  });
  const router = createGameRouter(repos, { anthropicApiKey: 'test-key', demoMode: true, demoScenarios: [SCENARIO_ID], demoStore: createMemoryDemoStore(), demoLimits: { dailyStartsPerIp: 1000, globalPerMin: 1000, ipPerMin: 1000 }, coldOpen });
  const site = opts => listen(express().use(express.json({ limit: '10mb' }))
    .use(DM.demoPageGuard({ gameHtmlPath: p('engine/game/index.html'), cacheControl: 'no-cache', coldOpen, readingLayout: true, ...opts })).use('/game/api', router));
  const plain = await site({}), offSite = await site({ readingLevels: false }), on = await site({ readingLevels: true }), native = await site({ readingLevels: true, readingLayout: false });
  const page = (base, url) => realFetch(base + url, { redirect: 'manual' }).then(async r => ({ status: r.status, location: r.headers.get('location'), text: await r.text() }));

  // ── OFF ────────────────────────────────────────────────────────────────────
  console.log('\nOFF — nothing rendered, nothing changed');
  for (const url of ['/', '/?level=fifth', `/?scenarioId=${SCENARIO_ID}`, `/game?scenarioId=${SCENARIO_ID}&roleId=${ROLE_ID}&level=fifth`, '/moments', '/?scenarioId=unbaked_s&level=fifth']) {
    const a = await page(plain, url), b = await page(offSite, url);
    check(`${url}: identical, no picker`, JSON.stringify(a) === JSON.stringify(b) && !/reading-level-(boot|js|css|carry)|level-gate|Grades 4/.test(b.text));
  }
  check('the redirect to a normal start is as before', (await page(offSite, '/?scenarioId=unbaked_s&level=fifth')).location === '/game?scenarioId=unbaked_s');

  // ── SCOPE ──────────────────────────────────────────────────────────────────
  console.log('\nSCOPE — flag on');
  check('/game without the reading layout (no place for the control): page unchanged', (await page(native, '/game')).text === DM.injectDemoIntoGameHtml(fs.readFileSync(p('engine/game/index.html'), 'utf8')));
  check('the redirect to a normal start keeps ?level=', (await page(on, '/?scenarioId=unbaked_s&level=fifth')).location === '/game?scenarioId=unbaked_s&level=fifth');

  // ── Pages in jsdom ─────────────────────────────────────────────────────────
  async function open(base, url, { saved = null } = {}) {
    const log = { urls: [], bodies: [], turns: 0 };
    const dom = new JSDOM((await page(base, url)).text, { url: base + url, runScripts: 'dangerously', pretendToBeVisual: true,
      beforeParse(w) {
        if (saved) w.sessionStorage.setItem('reading-level', saved);
        w.fetch = async (u, o) => {
          const href = new URL(u, base).href;
          log.urls.push(href.slice(base.length));
          if (o?.body) log.bodies.push(JSON.parse(o.body));
          const r = await realFetch(href, o);
          if (/\/(turn|start)$/.test(href)) r.clone().text().then(t => { if (t.includes('"type":"done"')) log.turns++; });
          return r;
        };
        w.matchMedia = q => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {} });
        w.scrollTo = () => {}; w.HTMLElement.prototype.scrollIntoView = () => {};
        w.speechSynthesis ??= { getVoices: () => [], cancel() {}, speak() {} };
        w.console.error = () => {};
      } });
    const w = dom.window, d = w.document;
    windows.push(w);
    return { w, d, log, select: () => d.querySelector('.level-select'), urlLevel: () => new URL(w.location.href).searchParams.get('level'),
      choose(v) { const s = d.querySelector('.level-select'); s.value = v; s.dispatchEvent(new w.Event('change', { bubbles: true })); } };
  }
  const lastPrompt = b => b.messages.at(-1).content;
  const coldOpenTurn = pg => pg.log.bodies.filter(b => b.coldOpen).at(-1);
  // Begin → the scene is up → first action → the first-turn request the model got.
  async function playColdOpen(pg) {
    pg.d.querySelector('.level-begin').click();
    await until(() => pg.d.querySelector('.co-instruction') && pg.d.getElementById('co-overlay').hidden);
    const opening = pg.d.getElementById('story').textContent;
    const n = story.length, t = pg.log.turns;
    pg.w.submitTurn('Crawl to the man');
    await until(() => pg.log.turns > t);
    return { opening, turn: story[n] };
  }
  async function closing(pg, base) {
    const sid = coldOpenTurn(pg).sessionId, n = story.length;
    await realFetch(`${base}/game/api/closing-prose?sessionId=${sid}&roleId=${ROLE_ID}`).then(r => r.text());
    return story[n].messages[0].content;
  }

  // The flag-off playthrough: what Advanced must reproduce exactly.
  const offPage = await open(offSite, '/');
  await until(() => offPage.d.querySelector('.co-instruction'));
  check('OFF: the cold open starts by itself, no gate', !offPage.d.getElementById('level-gate'));
  let n0 = story.length;
  offPage.w.submitTurn('Crawl to the man');
  await until(() => offPage.log.turns > 0);
  const offTurn = story[n0];

  // ── COLD ───────────────────────────────────────────────────────────────────
  flag(true);
  console.log('\nCOLD — flag on, the cold-open entry');
  {
    const pg = await open(on, '/');
    await until(() => pg.select());
    const gate = pg.d.getElementById('level-gate');
    check('the gate is up before the cold open: nothing but the scenario fetched', !!gate && pg.log.urls.every(u => u.startsWith('/game/api/bootstrap')), pg.log.urls.join(' '));
    check('it is visible while the page behind is still blacked out', pg.d.documentElement.classList.contains('co-pending') && pg.w.getComputedStyle(gate).visibility === 'visible');
    check('it is a named dialog with a labelled select', gate.getAttribute('role') === 'dialog' && !!pg.d.getElementById(gate.getAttribute('aria-labelledby')).textContent && /^Reading level/.test(pg.select().labels[0].textContent));
    check('options: Grades 4–5 / Grades 8–9 / Advanced', JSON.stringify([...pg.select().options].map(o => o.textContent)) === JSON.stringify(GRADES));
    check(`the default is preselected and in the URL (${DEFAULT})`, pg.select().value === DEFAULT && pg.urlLevel() === DEFAULT);
    check('the page behind is inert', pg.d.getElementById('co-overlay').hasAttribute('inert'));
    pg.select().dispatchEvent(new pg.w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    check('Enter on the control does not start or skip anything', !!pg.d.getElementById('level-gate') && !pg.log.urls.some(u => u.includes('cold-open')));

    // Three playthroughs on one page, restarting in between.
    for (const level of ['high_school', 'fifth', 'enthusiast']) {
      pg.choose(level);
      check(`${level}: chosen → ?level=${level}`, pg.urlLevel() === level);
      const { opening, turn } = await playColdOpen(pg);
      const text = lastPrompt(turn);
      check(`${level}: gate gone, page usable, opening is "${CUT[level]}"`, !pg.d.getElementById('level-gate') && !pg.d.querySelector('body > [inert]') && opening.includes(CUT[level]), opening.slice(0, 120));
      check(`${level}: the model is given the opening the player read`, turn.messages[1].content.startsWith(CUT[level]));
      const close = await closing(pg, on);
      if (level === 'enthusiast') {
        check('enthusiast: no level is sent, on any request', !('level' in coldOpenTurn(pg).coldOpen) && !/level=/.test(pg.log.urls.filter(u => u.includes('/cold-open?')).at(-1)));
        check('enthusiast: the whole first-turn request is byte-identical to flag-off', JSON.stringify(turn) === JSON.stringify(offTurn));
        check('enthusiast: closing has no level directive', !close.includes('READING LEVEL'));
      } else {
        check(`${level}: the first-turn prompt = flag-off prompt + its directive`, text === `${lastPrompt(offTurn)}\n\n${RL.READING_LEVEL_TURN_DIRECTIVES[level]}`);
        check(`${level}: closing prompt ends with its closing directive`, close.endsWith(RL.READING_LEVEL_CLOSING_DIRECTIVES[level]));
      }
      pg.w.restartGame();
      check(`RESTART after ${level}: asked again, ${level} still selected and in the URL`, pg.select()?.value === level && pg.urlLevel() === level);
    }
  }

  // ── URL ────────────────────────────────────────────────────────────────────
  console.log('\nURL — preselect and persistence');
  for (const [url, saved, want, why] of [
    ['/?level=fifth', null, 'fifth', '?level=fifth'],
    ['/?level=high_school', null, 'high_school', '?level=high_school'],
    ['/?level=enthusiast', null, 'enthusiast', '?level=enthusiast'],
    ['/?level=FIFTH', null, 'fifth', 'upper case is accepted, as the server does'],
    ['/?level=grade5', null, DEFAULT, 'an unknown level → the default'],
    ['/', 'enthusiast', 'enthusiast', 'no param, new page in the same tab → the saved choice'],
    ['/?level=fifth', 'enthusiast', 'fifth', 'param and saved choice differ → the param'],
    ['/', 'junk', DEFAULT, 'an unknown saved value → the default'],
  ]) {
    const pg = await open(on, url, { saved });
    await until(() => pg.select());
    check(`${why} → ${want}`, pg.select()?.value === want && pg.urlLevel() === want && pg.w.sessionStorage.getItem('reading-level') === want, `${pg.select()?.value} / ${pg.urlLevel()}`);
  }
  {
    const pg = await open(on, '/?level=fifth');
    await until(() => pg.select());
    const { opening } = await playColdOpen(pg);
    check('?level=fifth, control untouched → plays Simpler', opening.includes(CUT.fifth));
    const grid = await open(on, '/moments?level=fifth');
    check('?level= on the card grid is kept for the story picked from it', grid.w.sessionStorage.getItem('reading-level') === 'fifth');
    const gridPlain = await open(on, '/moments');
    check('…and without it nothing is stored', gridPlain.w.sessionStorage.getItem('reading-level') === null);
  }

  // ── DIRECT ─────────────────────────────────────────────────────────────────
  console.log('\nDIRECT — /game (direct start)');
  for (const level of ['fifth', 'high_school', 'enthusiast']) {
    const pg = await open(on, `/game?scenarioId=${SCENARIO_ID}&roleId=${ROLE_ID}`);
    await until(() => pg.select());
    check(`${level}: control above Begin, default preselected, /start not sent`, pg.select()?.value === DEFAULT && pg.d.querySelector('.ds-actions').firstElementChild.matches('.level-control') && !pg.log.urls.some(u => u.includes('/start')));
    pg.choose(level);
    const n = story.length;
    pg.d.querySelector('.ds-begin').click();
    await until(() => pg.log.turns > 0);
    const body = pg.log.bodies[0], text = lastPrompt(story[n]);
    check(`${level}: /start sent at that level`, level === 'enthusiast' ? !('readingLevel' in body) && !text.includes('READING LEVEL') : body.readingLevel === level && text.endsWith(RL.READING_LEVEL_TURN_DIRECTIVES[level]));
    check(`${level}: no control during play`, !pg.select());
    pg.w.restartGame();
    check(`${level}: still selected after a restart`, pg.select()?.value === level && pg.urlLevel() === level);
  }
  {
    const pg = await open(on, `/game?scenarioId=${SCENARIO_ID}&level=fifth`);
    await until(() => pg.d.querySelector('.ds-select'));
    check('role-choice screen: no control yet, and the level goes with the role link', !pg.select() && pg.w.__directStart.roleHref(ROLE_ID).endsWith('&level=fifth'));
  }
} finally {
  if (prevFlag == null) delete process.env.READING_LEVELS_ENABLED; else process.env.READING_LEVELS_ENABLED = prevFlag;
  windows.forEach(w => w.close());
  servers.forEach(s => s.close());
  await new Promise(r => setTimeout(r, 500));
  for (const d of SWEEP) for (const f of list(d)) if (!before[d].has(f)) fs.rmSync(p(d, f), { force: true });
}
console.log(failed ? `\n${failed} assertion(s) FAILED` : '\nAll reading-level picker assertions passed.');
process.exit(failed ? 1 : 0);
