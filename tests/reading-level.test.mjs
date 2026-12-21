// READING LEVELS — READING_LEVELS_ENABLED (default OFF), engine-wide.
//
//   FLAG     off: every reader returns null/'' — a level in the request or in the state is ignored
//   SAME     no level / enthusiast / unknown / flag off → composeTurnPrompt byte-identical to a
//            prompt composed with no readingLevel key at all
//   LEVEL    flag on + valid level → the directive is the LAST thing in the prompt, and the
//            readingLevel key never appears in STATE_JSON
//   CLOSING  the closing directive follows the same gate
//   COLD     coldOpenCut serves content.levels[level] only when on, valid and complete; lean otherwise
//
// Synthetic fixtures only: nothing is read from or written to the data directory.

import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const ROOT = pathToFileURL(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')).href;
const RL = await import(`${ROOT}/engine/services/ReadingLevel.js`);
const { composeTurnPrompt } = await import(`${ROOT}/engine/services/PromptComposer.js`);

let fails = 0;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  if (!cond) fails++;
};
const head = t => console.log(`\n-- ${t} ${'-'.repeat(Math.max(0, 72 - t.length))}`);
const quiet = fn => { const l = console.log, w = console.warn; console.log = console.warn = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; } };

const ON = { READING_LEVELS_ENABLED: 'true' }, OFF = {};
const withEnv = (v, fn) => { const prev = process.env.READING_LEVELS_ENABLED; if (v == null) delete process.env.READING_LEVELS_ENABLED; else process.env.READING_LEVELS_ENABLED = v; try { return fn(); } finally { if (prev == null) delete process.env.READING_LEVELS_ENABLED; else process.env.READING_LEVELS_ENABLED = prev; } };

const SC = { id: 'syn_level', title: 'Level', sessionTargetMinutes: 30, systems: {} };
const LOCS = [{ id: 'syn_trench', name: 'Trench', linkedCharacterIds: ['syn_sgt'] }];
const CHARS = [{ id: 'syn_sgt', name: 'The Sergeant', role: 'Section chief', scenarioIds: [SC.id] }];
const base = () => ({ scenarioId: SC.id, location: 'syn_trench', visitedLocations: ['syn_trench'], elapsedMinutes: 6, remainingMinutes: 24, act: 1,
  threat: 1, authorityTrust: 0, suspicion: {}, introducedNpcs: [], playerRoleId: 'syn_role', playerRoleName: 'The Gunner' });
const prompt = st => quiet(() => composeTurnPrompt(st, 'I check the guns.', { scenario: SC, characters: CHARS, locations: LOCS, clues: [] }));

head('FLAG — off ignores everything');
check('flag off: normalize → null', RL.normalizeReadingLevel('fifth', OFF) === null);
check('flag "TRUE" (not exactly "true") counts as off', RL.normalizeReadingLevel('fifth', { READING_LEVELS_ENABLED: 'TRUE' }) === null);
check('flag on: fifth / high_school accepted', RL.normalizeReadingLevel('fifth', ON) === 'fifth' && RL.normalizeReadingLevel(' High_School ', ON) === 'high_school');
check('flag on: enthusiast / blank / unknown / non-string → null',
  [ 'enthusiast', '', 'grade5', null, undefined, 5, {} ].every(v => RL.normalizeReadingLevel(v, ON) === null));
check('flag off: closing directive empty', RL.readingLevelClosingDirective('fifth', OFF) === '');
check('flag on: closing directive per level', RL.readingLevelClosingDirective('fifth', ON).startsWith('READING LEVEL — ELEMENTARY')
  && RL.readingLevelClosingDirective('high_school', ON).startsWith('READING LEVEL — HIGH SCHOOL'));

head('SAME — default prompt byte-identical');
const plain = withEnv(null, () => prompt(base()));
for (const [label, env, level] of [
  ['flag off, no key', null, undefined],
  ['flag off, level fifth in state', null, 'fifth'],
  ['flag off, level high_school in state', null, 'high_school'],
  ['flag on, no key', 'true', undefined],
  ['flag on, enthusiast', 'true', 'enthusiast'],
  ['flag on, unknown level', 'true', 'grade_12'],
]) {
  const st = base(); if (level !== undefined) st.readingLevel = level;
  const p = withEnv(env, () => prompt(st));
  check(`${label} → identical`, p === plain, p === plain ? '' : `len ${p.length} vs ${plain.length}`);
}

head('LEVEL — directive last, key stripped');
for (const level of RL.READING_LEVEL_IDS) {
  const st = { ...base(), readingLevel: level };
  const p = withEnv('true', () => prompt(st));
  const dir = RL.READING_LEVEL_TURN_DIRECTIVES[level];
  check(`${level}: prompt = default + "\\n\\n" + directive`, p === `${plain}\n\n${dir}`);
  check(`${level}: no readingLevel key in the prompt`, !p.includes('readingLevel') && !p.includes(`"${level}"`));
}
check('the input state is not mutated', (() => { const st = { ...base(), readingLevel: 'fifth' }; withEnv('true', () => prompt(st)); return st.readingLevel === 'fifth'; })());

head('COLD — leveled cut gate');
const lean = { narrative: 'Lean.', instruction: 'Your move', choices: ['a', 'b'] };
const fifth = { narrative: 'Fifth.', instruction: 'Your move', choices: ['a', 'b'] };
const content = { lean, levels: { fifth } };
check('on + authored → leveled cut', RL.coldOpenCut(content, 'fifth', ON).cut === fifth);
check('on + not authored (high_school) → lean', RL.coldOpenCut(content, 'high_school', ON).cut === lean);
check('off + authored → lean', RL.coldOpenCut(content, 'fifth', OFF).cut === lean);
check('no level → lean', RL.coldOpenCut(content, undefined, ON).cut === lean);
check('on + incomplete cut (no choices) → lean', RL.coldOpenCut({ lean, levels: { fifth: { narrative: 'x', instruction: 'y', choices: [] } } }, 'fifth', ON).cut === lean);
check('row without levels → lean', RL.coldOpenCut({ lean }, 'fifth', ON).cut === lean);

console.log(`\n${fails ? `FAIL — ${fails} assertion(s)` : 'PASS — all assertions'}`);
process.exit(fails ? 1 : 0);
