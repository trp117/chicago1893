// PRIMARY SOURCES: standalone split + fact scoping (Bibliography.js assembleBibliography,
// FactSurfacing.js surfacedFacts).
//
// Frozen fixtures only (tests/fixtures/primary-sources): Steel Curtain v140's 18 technical
// facts and McCormick's fate source, the text of two scripted Limen artillery sessions
// (dc782f98 never mentions the Chauchat; 7da6387c does — a runner reports it jammed, turn 9),
// and the forward infantryman's brief.

import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = pathToFileURL(path.resolve(HERE, '..')).href;
const { assembleBibliography, consolidateBibliography } = await import(`${ROOT}/engine/services/Bibliography.js`);
const { surfacedFacts } = await import(`${ROOT}/engine/services/FactSurfacing.js`);

const FX = path.join(HERE, 'fixtures', 'primary-sources');
const SC = JSON.parse(fs.readFileSync(path.join(FX, 'steel-curtain-v140.json'), 'utf8'));
const read = f => fs.readFileSync(path.join(FX, f), 'utf8');
const ART_NO_CHAUCHAT = read('artillery-dc782f98.md');
const ART_CHAUCHAT    = read('artillery-7da6387c.md');
const INFANTRY        = read('infantry-brief.md');

let fails = 0;
const check = (name, cond, detail = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond || !detail ? '' : `  — ${detail}`}`); if (!cond) fails++; };
const head = t => console.log(`\n-- ${t} ${'-'.repeat(Math.max(0, 72 - t.length))}`);

const scenario = { technical_facts: { facts: SC.facts }, epilogue: { character_fates: [SC.mccormick_fate] } };
const state    = { technicalFacts: SC.facts.map(f => ({ ...f, status: 'current', pre_seeded: true })) };
const bib = (text, met = []) => assembleBibliography(scenario, { interacted_characters: met }, state, text).map(e => e.citation);

const AAR       = '1st Division After Action Report, May 1918';
const HONOR     = "Demaison, Gerard and Buffetaut, Yves, 'Honor Bound: The Chauchat Machine Rifle,' 1995";
const ORDNANCE  = 'AEF Ordnance Department Reports, 1917–1918';

// The 21 distinct works of the 16 combined citations, Honor Bound aside — the list the user
// approved on 8 Dec 2026 (every distinct source kept, the ";" doubling and repeats gone).
const ALL_WORKS_BUT_HONOR = [
  AAR,
  '1st Division Artillery Brigade After Action Report, May 1918',
  '1st Division Field Orders No. 18, 26 May 1918',
  '1st Division operational maps, May 1918, U.S. National Archives',
  ORDNANCE,
  'AEF Signal Corps Standing Operating Procedures, 1918',
  "Bullard, Robert L., 'Personalities and Reminiscences of the War,' 1925",
  "French Artillery Technical Manual, Matériel d'artillerie, 1917 edition",
  "Hogg, Ian V., 'Allied Artillery of World War One,' 1998",
  "Lanza, Conrad H., 'The Artillery Support of the Infantry at Cantigny,' Field Artillery Journal, 1935",
  "Marshall, George C., 'Memoirs of My Services in the World War,' written 1923, published 1976",
  "Pogue, Forrest C., 'George C. Marshall: Education of a General,' 1963",
  'Royal Engineers Signal Service technical notes on ground fault conditions, France 1916–1918',
  'The Battle of Cantigny, The Army Historical Foundation (armyhistory.org)',
  "U.S. Army Center of Military History, 'The United States Army in the World War 1917–1919,' Vol. 4",
  'U.S. Army Center of Military History, 1st Division order of battle records',
  'U.S. Army Center of Military History, Cantigny operational records',
  'U.S. Army Signal Corps Equipment Specifications, 1917–1918',
  'U.S. Army Signal Corps Historical Records, National Archives, RG 120',
  'U.S. Army Signal Corps Technical Manual, Field Wire and Cable, 1917',
  'U.S. War Department, General Staff, "Histories of Two Hundred and Fifty-One Divisions of the German Army which Participated in the War (1914–1918)" (Washington: Government Printing Office, 1920) — 82d Reserve Division and 25th Reserve Division entries',
];

head('standalone split: the 16 combined Steel Curtain citations');
{
  const got = consolidateBibliography([...new Set(SC.facts.map(f => f.source.citation))].map(c => ({ citation: c, url: null, access_note: null }))).map(e => e.citation);
  const want = [...ALL_WORKS_BUT_HONOR, HONOR].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }));
  check('16 combined citations → 22 single works, exactly', JSON.stringify(got) === JSON.stringify(want), '\n' + got.join('\n'));
  check('no entry carries a ";"', got.every(c => !c.includes(';')));
  check('After Action Report listed once (was in 5 citations)', got.filter(c => c === AAR).length === 1);
  const before = SC.facts.flatMap(f => f.source.citation.split(';').map(s => s.trim()));
  check('no work lost', before.every(s => got.includes(s.replace(/\.$/, ''))));
}

head('fact scoping: artillery session that never meets the Chauchat (dc782f98)');
{
  const got = bib(ART_NO_CHAUCHAT);
  check('no Honor Bound', !got.includes(HONOR));
  check('no AEF Ordnance Reports (the Chauchat fact\'s other source)', !got.includes(ORDNANCE));
  check('After Action Report exactly once', got.filter(c => c === AAR).length === 1, got.join(' | '));
  check('no entry carries a ";"', got.every(c => !c.includes(';')));
  check('artillery sources kept: Lanza, Signal Corps manual, SOPs',
    got.some(c => c.startsWith('Lanza')) && got.includes('U.S. Army Signal Corps Technical Manual, Field Wire and Cable, 1917') && got.includes('AEF Signal Corps Standing Operating Procedures, 1918'), got.join(' | '));
  check('every entry is one of the approved works', got.every(c => ALL_WORKS_BUT_HONOR.includes(c)), got.filter(c => !ALL_WORKS_BUT_HONOR.includes(c)).join(' | '));
}

head('fact scoping: artillery session where the Chauchat DID come up (7da6387c)');
{
  const ids = surfacedFacts(SC.facts, ART_CHAUCHAT);
  check('Chauchat fact surfaced (runner reports it jammed; player names it)', ids.has('chauchat_open_magazine_failure_mode'));
  const got = bib(ART_CHAUCHAT);
  check('so its sources are cited', got.includes(HONOR) && got.includes(ORDNANCE));
}

head('fact scoping: forward infantryman');
{
  const got = bib(INFANTRY);
  check('Honor Bound cited', got.includes(HONOR), got.join(' | '));
  check('AEF Ordnance Reports cited', got.includes(ORDNANCE));
}

head('fail-open and unchanged paths');
{
  for (const t of [undefined, null, '', '   ']) {
    check(`no session text (${JSON.stringify(t)}) → every fact's works`, JSON.stringify(bib(t)) === JSON.stringify([...ALL_WORKS_BUT_HONOR, HONOR].sort((a, b) => a.localeCompare(b, 'en', { sensitivity: 'base' }))));
  }
  const withFate = bib(ART_NO_CHAUCHAT, ['char_mccormick']);
  check('a met character\'s fate source still listed, whatever the text',
    withFate.includes('First Division Museum at Cantigny — Robert R. McCormick biography') && withFate.includes('Robert R. McCormick, wartime diary, 1918'), withFate.join(' | '));
  check('unmet character\'s fate source not listed', !bib(ART_NO_CHAUCHAT).some(c => c.includes('McCormick')));
  const blank = surfacedFacts([{ fact_id: 'x', content: '' }], 'anything at all');
  check('a fact with no content is kept (cannot be judged)', blank.has('x'));
}

head('matcher bounds');
{
  const F = [
    { fact_id: 'chauchat', content: 'The Chauchat (CSRG) automatic rifle used an open-sided magazine; mud fouling caused stoppages in field conditions, documented in reports.' },
    { fact_id: 'wire',     content: 'A resistance reading above baseline indicated a ground fault on the line.' },
    { fact_id: 'chalk',    content: 'Chalk water in shell craters creates a ground fault path to earth.' },
    { fact_id: 'rank1',    content: 'Lieutenant Colonel George Marshall planned the assault.' },
    { fact_id: 'rank2',    content: 'The Lieutenant Colonel of the brigade held the reserve.' },
    { fact_id: 'rank3',    content: 'A Lieutenant Colonel commanded the regiment.' },
  ];
  check('ordinary words alone do not surface a fact ("hold … report … conditions")',
    !surfacedFacts(F, 'Hold the line. Report the conditions. The mud is everywhere.').has('chauchat'));
  check('one name surfaces it', surfacedFacts(F, 'The squad Chauchat will not cycle.').has('chauchat'));
  check('a shared pair counts for both facts that share it',
    ['wire', 'chalk'].every(id => surfacedFacts(F, 'It is a ground fault, sir.').has(id)));
  check('generic rank capitals are not names', !surfacedFacts(F, 'Lieutenant Hartney and the Colonel.').has('rank1'));
  check('a real name is', surfacedFacts(F, 'Marshall wants the schedule.').has('rank1'));
  check('a plain year or integer is not a name', !surfacedFacts([{ fact_id: 'y', content: 'Founded in 1918 with 20 guns, the battery fired.' }], 'In 1918 there were 20 of us.').has('y'));
  check('a formed number is (06:45)', surfacedFacts([{ fact_id: 'h', content: 'H-Hour was 06:45 local time.' }], 'We go at 06:45.').has('h'));
}

console.log(fails ? `\n${fails} failure(s).` : '\nAll passed.');
process.exit(fails ? 1 : 0);
