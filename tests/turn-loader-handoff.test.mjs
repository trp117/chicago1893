// ONE TURN LOADER AT A TIME (engine/game/index.html submitTurn).
//
// A turn has two waits: the narrative generating, then — after it has streamed in — the choices
// still generating (the server sends `narrative_end` when the narrative field closes; the choices
// and the post-checks come before `done`). The feed's thinking-dots cover the first wait; the
// bottom-bar #stream-options-dots cover the second. Showing both on submit stacked two identical
// loaders; showing neither after the narrative left the choices wait looking like a hang.
//
// Drives the REAL page in jsdom (bootstrap stubbed, /turn scripted event by event) and asserts,
// at every phase, that exactly the expected loader is up. No model calls, no data.
//
//   node tests/turn-loader-handoff.test.mjs

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { JSDOM } from 'jsdom';

const REPO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let fails = 0;
const head  = s => console.log(`\n── ${s}`);
const check = (name, ok, detail = '') => { console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${ok || !detail ? '' : `  — ${detail}`}`); if (!ok) fails++; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const BOOT = {
  scenario: { id: 'loader_test', title: 'Loader Test', sessionTargetMinutes: 15, playerRoleOptions: [] },
  locations: [{ id: 'loc_a', name: 'Hall A' }],
  characters: [], cluesCatalog: [],
};
const json = o => new Response(JSON.stringify(o), { headers: { 'Content-Type': 'application/json' } });

async function boot() {
  const io = { queue: [] };
  const dom = new JSDOM(fs.readFileSync(path.join(REPO_DIR, 'engine/game/index.html'), 'utf8'), {
    url: 'http://localhost/game?scenarioId=loader_test', runScripts: 'dangerously', pretendToBeVisual: true,
    beforeParse(win) {
      win.fetch = async u => {
        const url = String(u);
        if (url.includes('/bootstrap')) return json(BOOT);
        if (url.includes('/turn'))      return io.queue.shift()();
        return json({});
      };
      win.scrollTo = () => {};
      win.HTMLElement.prototype.scrollIntoView = () => {};
      win.speechSynthesis ??= { getVoices: () => [], cancel() {}, speak() {} };
      win.TextDecoder ??= TextDecoder;
      win.console.error = () => {};
    },
  });
  const win = dom.window;
  await new Promise(r => win.addEventListener('load', r, { once: true }));
  const ready = () => { try { return !!win.eval('typeof scenario !== "undefined" && scenario'); } catch { return false; } };
  for (let i = 0; i < 100 && !ready(); i++) await sleep(50);
  if (!ready()) throw new Error('turn-loader-handoff.test: page never loaded the stubbed bootstrap');
  win.eval(`ttsEnabled = false;
    gameState = { scenarioId: 'loader_test', location: 'loc_a', act: 1, remainingMinutes: 20, elapsedMinutes: 2, turnCount: 1, npc_states: {}, discoveredFacts: [], visitedLocations: ['loc_a'], glossary: [] };
    sessionId = 'turn-loader-test';
    renderOutput({ narrative: 'Opening narration.', choices: ['Wait'] });`);
  return { win, io };
}

function controlledTurn(io) {
  let ctl;
  const enc  = new TextEncoder();
  const body = new ReadableStream({ start(c) { ctl = c; } });
  io.queue.push(() => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  return {
    send:  evt => ctl.enqueue(enc.encode(`data: ${JSON.stringify(evt)}\n\n`)),
    close: () => ctl.close(),
    fail:  () => ctl.error(new Error('network dropped')),
  };
}

const next = turnCount => ({ scenarioId: 'loader_test', location: 'loc_a', act: 1, remainingMinutes: 18, elapsedMinutes: 4, turnCount, npc_states: {}, discoveredFacts: [], visitedLocations: ['loc_a'], glossary: [] });

// What loaders are up right now, and are the choices showing.
function state(win) {
  const doc = win.document;
  const feed   = doc.querySelectorAll('#story .thinking-dots').length;
  const bottom = !doc.getElementById('stream-options-dots').classList.contains('hidden');
  const choicesShown = !doc.getElementById('choices-area-wrap')?.classList.contains('hidden')
    && !win.eval('choicesAreaWrapEl.classList.contains("hidden")');
  return { feed, bottom, choicesShown, label: `feed=${feed} bottom=${bottom} choices=${choicesShown}` };
}
const oneAtMost = s => (s.feed > 0 ? 1 : 0) + (s.bottom ? 1 : 0) <= 1;

const { win, io } = await boot();
let turn = 2;

head('clean turn — thinking-dots → narrative → bottom dots → choices');
{
  const t = controlledTurn(io);
  const p = win.eval(`submitTurn('Go on.')`);
  await sleep(450);
  let s = state(win);
  check('narrative generating: feed thinking-dots only', s.feed === 1 && !s.bottom && !s.choicesShown, s.label);
  t.send({ type: 'chunk', text: 'The hall is quiet.\n' });
  await sleep(50);
  s = state(win);
  check('narrative streaming: no loader (the text is the progress), choices hidden', s.feed === 0 && !s.bottom && !s.choicesShown, s.label);
  t.send({ type: 'chunk', text: 'A door shuts somewhere.' });
  t.send({ type: 'narrative_end' });
  await sleep(50);
  s = state(win);
  check('narrative in, choices loading: bottom-bar dots only', s.feed === 0 && s.bottom && !s.choicesShown, s.label);
  t.send({ type: 'done', output: { narrative: 'The hall is quiet.\nA door shuts somewhere.', choices: ['Listen', 'Leave'] }, nextState: next(turn++) });
  t.close();
  await p;
  s = state(win);
  check('choices rendered: no loader', s.feed === 0 && !s.bottom && s.choicesShown, s.label);
}

head('held stream (typed-reversal guard) — narrative_end with no chunks keeps thinking-dots alone');
{
  const t = controlledTurn(io);
  const p = win.eval(`submitTurn('Actually, go back.')`);
  await sleep(450);
  t.send({ type: 'narrative_end' });
  await sleep(50);
  const s = state(win);
  check('never two loaders: thinking-dots stay, bottom dots stay hidden', s.feed === 1 && !s.bottom, s.label);
  t.send({ type: 'done', output: { narrative: 'You hold your course.', choices: ['Continue'] }, nextState: next(turn++) });
  t.close();
  await p;
  const e = state(win);
  check('choices rendered: no loader', e.feed === 0 && !e.bottom && e.choicesShown, e.label);
}

head('error after narrative_end — bottom dots cleared');
{
  const t = controlledTurn(io);
  const p = win.eval(`submitTurn('Try.')`);
  await sleep(450);
  t.send({ type: 'chunk', text: 'Something begins.' });
  t.send({ type: 'narrative_end' });
  await sleep(50);
  check('bottom dots up while choices load', state(win).bottom, state(win).label);
  t.send({ type: 'error', error: 'boom' });
  t.close();
  await p;
  const s = state(win);
  check('after an error event: no loader', s.feed === 0 && !s.bottom, s.label);
}

head('stream throws after narrative_end — bottom dots cleared by finally');
{
  const t = controlledTurn(io);
  const p = win.eval(`submitTurn('Try again.')`).catch(() => {});
  await sleep(450);
  t.send({ type: 'chunk', text: 'Something begins.' });
  t.send({ type: 'narrative_end' });
  await sleep(50);
  t.fail();
  await p;
  await sleep(20);
  const s = state(win);
  check('after a thrown stream: bottom dots hidden', !s.bottom, s.label);
}

head('the original double-loader bug cannot recur');
check('submitTurn never un-hides #stream-options-dots on submit',
  !/choicesAreaWrapEl\.classList\.add\('hidden'\);\s*\n\s*streamOptionsDots\.classList\.remove\('hidden'\)/.test(fs.readFileSync(path.join(REPO_DIR, 'engine/game/index.html'), 'utf8')));

console.log(fails ? `\n${fails} FAILED` : '\nALL PASS');
process.exit(fails ? 1 : 0);
