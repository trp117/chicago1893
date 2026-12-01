// PLAYER VOICE GUARD — the player's own character is never voiced as an NPC.
//
//   RELABEL   an npcMoment keyed to state.playerCharacterId (role.character_id) keeps its text,
//             loses its npc id, and is labelled PLAYER_SPEAKER — never the roster name
//   KEEP      every other line is labelled from the roster exactly as before; nothing is dropped
//   ID ONLY   the guard keys off the character id: a different id whose NAME matches is untouched
//   NO-OP     no playerCharacterId (fictional/composite role) → output byte-identical to before
//   STATE     targetNpc never becomes the player's character; met/present lists already exclude it
//
// Pure functions only — no server, no data directory, no model calls.

import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')).href;
const { attachSpeakerNames, relabelPlayerVoice, PLAYER_SPEAKER } = await import(`${ROOT}/engine/services/SpeakerNames.js`);
const { mergeState } = await import(`${ROOT}/engine/services/StateManager.js`);

let fails = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) fails++;
};
const head = t => console.log(`\n-- ${t} ${'-'.repeat(Math.max(0, 72 - t.length))}`);
const quiet = fn => { const w = console.warn, l = console.log; console.warn = console.log = () => {}; try { return fn(); } finally { console.warn = w; console.log = l; } };

const CHARS = [
  { id: 'syn_colonel', name: 'Colonel Ash' },          // the player's character
  { id: 'syn_captain', name: 'Captain Birch' },
  { id: 'syn_double',  name: 'Colonel Ash' },          // same NAME, different id
];
const PLAYER = 'syn_colonel';
const out = () => ({
  narrative: 'Birch looks up. "The wire is out." You answer him. "Then we send runners."',
  npcMoments: [
    { npc: 'syn_captain', text: 'The wire is out.' },
    { npc: PLAYER,        text: 'Then we send runners.' },
    { npc: 'syn_double',  text: 'Sir.' },
    { npc: 'syn_unknown', text: 'Who goes there?' },
  ],
});

head('RELABEL — the player-keyed line');
let o = quiet(() => attachSpeakerNames(out(), CHARS, { playerCharacterId: PLAYER }));
const pm = o.npcMoments[1];
check('text kept verbatim', pm.text === 'Then we send runners.');
check(`speaker is "${PLAYER_SPEAKER}", never the roster name`, pm.speaker === PLAYER_SPEAKER && pm.speaker !== 'Colonel Ash', pm.speaker);
check('npc id cleared — nothing downstream treats it as an NPC', pm.npc === null);
check('flagged player_voiced', pm.player_voiced === true);
check('no moment anywhere carries the player id', o.npcMoments.every(m => m.npc !== PLAYER));

head('KEEP — every other line, nothing dropped');
check('same number of lines', o.npcMoments.length === 4);
check('order preserved', o.npcMoments.map(m => m.text).join('|') === out().npcMoments.map(m => m.text).join('|'));
check('NPC labelled from roster', o.npcMoments[0].speaker === 'Captain Birch' && o.npcMoments[0].npc === 'syn_captain');
check('unknown id still resolves to UNKNOWN_SPEAKER', o.npcMoments[3].speaker === 'someone');
check('narrative untouched', o.narrative === out().narrative);

head('ID ONLY — a name match is not the player');
check('different id with the same name keeps its id and roster label',
  o.npcMoments[2].npc === 'syn_double' && o.npcMoments[2].speaker === 'Colonel Ash' && !o.npcMoments[2].player_voiced);

head('NO-OP — no playerCharacterId');
const before = JSON.stringify(attachSpeakerNames(out(), CHARS));
check('null id → identical to the pre-guard labelling', JSON.stringify(attachSpeakerNames(out(), CHARS, { playerCharacterId: null })) === before);
check('relabelPlayerVoice(null) returns 0', relabelPlayerVoice(out(), null) === 0);
check('no npcMoments → no throw, 0', relabelPlayerVoice({ narrative: 'x' }, PLAYER) === 0);

head('IDEMPOTENT — guard at retry time, then again at done');
o = out();
const first = quiet(() => relabelPlayerVoice(o, PLAYER));
const second = quiet(() => attachSpeakerNames(o, CHARS, { playerCharacterId: PLAYER }));
check('first pass relabels one, second finds none to relabel', first === 1 && relabelPlayerVoice(second, PLAYER) === 0);
check('speaker survives the second pass', second.npcMoments[1].speaker === PLAYER_SPEAKER);

head('STATE — mergeState never targets or meets the player');
const SC = { id: 'syn', sessionTargetMinutes: 30 };
const base = { scenarioId: 'syn', location: 'loc', visitedLocations: ['loc'], elapsedMinutes: 0, remainingMinutes: 30, act: 1,
  threat: 1, authorityTrust: 0, suspicion: {}, introducedNpcs: [], playerCharacterId: PLAYER, targetNpc: 'syn_captain' };
// Raw model output (before any relabel): the last line keyed to the player.
const s = quiet(() => mergeState(base, { npcMoments: [{ npc: 'syn_captain', text: 'a' }, { npc: PLAYER, text: 'b' }] }, SC, [], '', []));
check('targetNpc does not become the player', s.targetNpc === 'syn_captain', s.targetNpc);
check('player not added to introducedNpcs', !s.introducedNpcs.includes(PLAYER) && s.introducedNpcs.includes('syn_captain'));
const s2 = quiet(() => mergeState(base, { npcMoments: [{ npc: PLAYER, text: 'b' }, { npc: 'syn_captain', text: 'a' }] }, SC, [], '', []));
check('a real NPC last still becomes targetNpc', s2.targetNpc === 'syn_captain');

// ── ROUTE — the real /turn over a socket, scripted model ────────────────────
// Synthetic scenario, fake repos (no data dir, no Supabase). No sessionId → no session or
// transcript file is written.
head('ROUTE — /turn with a model reply keyed to the player');
const express = (await import('express')).default;
const RSC   = { id: 'syn_route', title: 'Synthetic', sessionTargetMinutes: 30, systems: {}, description: 'A command post.', genre: ['historical'] };
const RCHARS = [
  { id: 'syn_colonel', name: 'Colonel Ash', character_type: 'real', scenarioIds: [RSC.id] },
  { id: 'syn_captain', name: 'Captain Birch', scenarioIds: [RSC.id] },
];
const RLOCS = [{ id: 'syn_cp', name: 'Command post', description: 'A cellar.', linkedCharacterIds: ['syn_captain'] }];
const RROLE = { id: 'role_syn_colonel', name: 'Colonel Ash', character_id: 'syn_colonel', scenarioId: RSC.id };
const RSTATE = {
  scenarioId: RSC.id, playerRoleId: RROLE.id, playerCharacterId: 'syn_colonel', playerRoleName: 'Colonel Ash',
  location: 'syn_cp', visitedLocations: ['syn_cp'], elapsedMinutes: 6, remainingMinutes: 24, act: 1,
  threat: 1, authorityTrust: 1, discoveredClueIds: [], suspicion: {}, flags: {}, inventory: [],
  introducedNpcs: ['syn_captain'], targetNpc: 'syn_captain', resolved_threads: [],
  namedConspirators: [], escapedNpcs: [], physicalConflicts: [], chaseState: null, turnCount: 2,
};
const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
const realFetch = globalThis.fetch;
let script = [], calls = [];
const sseStream = text => new Response(new ReadableStream({ start(c) {
  const e = new TextEncoder();
  c.enqueue(e.encode(`data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`));
  c.enqueue(e.encode(`data: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })}\n\n`));
  c.close(); } }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
globalThis.fetch = async (url, opts) => {
  const u = typeof url === 'string' ? url : url?.url;
  if (!u?.startsWith(ANTHROPIC)) return realFetch(url, opts);
  const body = JSON.parse(opts.body); calls.push(body);
  const text = script.shift();
  if (text == null) throw new Error('player-voice.test: unscripted model call');
  return body.stream ? sseStream(text)
    : new Response(JSON.stringify({ content: [{ type: 'text', text }], stop_reason: 'end_turn' }), { headers: { 'Content-Type': 'application/json' } });
};
const repos = {
  scenarios:  { findById: async id => (id === RSC.id ? RSC : null), findPlayerRoles: () => [RROLE], findPlayerRole: id => (id === RROLE.id ? RROLE : null) },
  characters: { findAll: () => RCHARS },
  locations:  { findByScenario: () => RLOCS },
  clues:      { findByScenario: () => [] },
  storyArcs:  { findById: () => null },
};
const { createGameRouter } = await import(`${ROOT}/engine/server/gameRouter.js`);
const app = express();
app.use(express.json({ limit: '10mb' }));
app.use('/game/api', createGameRouter(repos, { anthropicApiKey: 'player-voice-test-key' }));
const server = app.listen(0);
await new Promise(r => server.once('listening', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
async function turn(...replies) {
  script = [...replies]; calls = [];
  const saved = [console.log, console.warn, console.error]; const warned = [];
  console.log = console.error = () => {}; console.warn = (...a) => warned.push(a.join(' '));
  try {
    const r = await realFetch(`${BASE}/game/api/turn`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state: RSTATE, playerInput: 'I ask Birch about the wire.', history: [] }) });
    const done = (await r.text()).split('\n\n').map(b => b.replace(/^data: /, '')).filter(Boolean)
      .map(b => { try { return JSON.parse(b); } catch { return null; } }).find(e => e?.type === 'done');
    return { done, calls: [...calls], warned };
  } finally { [console.log, console.warn, console.error] = saved; }
}
const reply = (narrative, moments) => JSON.stringify({ narrative, location: 'syn_cp', choices: ['Send runners', 'Wait', 'Go forward'], npcMoments: moments });
try {
  // Mixed: Birch speaks, the model also keys the player's own line to the player character.
  const a = await turn(reply('Birch looks up. "The wire is out, sir." You nod. "Then we send runners."',
    [{ npc: 'syn_captain', text: 'The wire is out, sir.' }, { npc: 'syn_colonel', text: 'Then we send runners.' }]));
  const ms = a.done?.output?.npcMoments || [];
  check('one model call (no retry)', a.calls.length === 1, `calls=${a.calls.length}`);
  check('both lines delivered — nothing dropped', ms.length === 2, JSON.stringify(ms));
  check('NPC line labelled normally', ms[0]?.speaker === 'Captain Birch' && ms[0]?.npc === 'syn_captain');
  check(`player line relabelled "${PLAYER_SPEAKER}", text kept`, ms[1]?.speaker === PLAYER_SPEAKER && ms[1]?.text === 'Then we send runners.' && ms[1]?.npc === null);
  check('"Colonel Ash" is never a speaker in the done event', !ms.some(m => m.speaker === 'Colonel Ash'));
  check('targetNpc stays the captain', a.done?.nextState?.targetNpc === 'syn_captain', a.done?.nextState?.targetNpc);
  check('player never in introducedNpcs / presentNpcs', !(a.done?.nextState?.introducedNpcs || []).includes('syn_colonel') && !(a.done?.nextState?.presentNpcs || []).includes('syn_colonel'));
  check('[PLAYER-VOICE] logged', a.warned.some(w => w.includes('[PLAYER-VOICE]')));

  // Only the player's line + no speech in narrative: the silent-NPC retry must NOT ask the model
  // to give the player's character a line.
  const b = await turn(reply('You stand at the map.', [{ npc: 'syn_colonel', text: 'Hold the line.' }]));
  check('no silent-NPC retry naming the player character', b.calls.length === 1 && !b.calls.some(c => JSON.stringify(c.messages || '').includes('dialogue from Colonel Ash')), `calls=${b.calls.length}`);
  check('the lone player line is still delivered, relabelled', b.done?.output?.npcMoments?.[0]?.speaker === PLAYER_SPEAKER);

  // Control: a silent real NPC still triggers the retry exactly as before.
  const c = await turn(reply('Birch stands at the door.', [{ npc: 'syn_captain', text: 'Sir.' }]),
                       reply('Birch: "Sir."', [{ npc: 'syn_captain', text: 'Sir.' }]));
  check('silent real NPC → retry still fires, naming that NPC', c.calls.length === 2 && JSON.stringify(c.calls[1].messages.at(-1).content).includes('dialogue from Captain Birch'));
} finally {
  globalThis.fetch = realFetch;
  server.closeAllConnections?.();
  await new Promise(r => server.close(r));
}

console.log(`\n${fails ? `${fails} FAILED` : 'ALL PASS'}`);
process.exitCode = fails ? 1 : 0;
