// The reading-level picker on the demo's entry screens (engine/demo/reading-level-*).
//
// THE CONTRACT: injected only when READING_LEVELS_ENABLED is on (ReadingLevel.js). Off, nothing
// here runs and no response changes by a byte. The page files on disk never change. It goes on the
// two pages that can show the control — the cold open, and /game with the direct start — and
// nowhere else: a page without the control must not default to a level the visitor cannot see.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// The level selected when the visitor has not chosen one: 'fifth' | 'high_school' | 'enthusiast'.
export const DEFAULT_READING_LEVEL = 'high_school';

// 'enthusiast' is the default prose: it appears in ?level= so the choice is explicit there, but
// the server is sent no level for it.
const NO_LEVEL = 'enthusiast';
const VALUES = ['fifth', 'high_school', NO_LEVEL];

// What the options are called. READING_LEVEL_LABELS picks the set ('grades' | 'accessibility');
// unset or unknown → DEFAULT_LABEL_SET. Display text only: the values above never change.
// Advanced carries no grade in either set: the default prose reads above grade 12.
export const READING_LEVEL_LABELS = {
  grades:        { fifth: 'Grades 4–5', high_school: 'Grades 8–9', [NO_LEVEL]: 'Advanced' },
  accessibility: { fifth: 'Easy',       high_school: 'Standard',   [NO_LEVEL]: 'Advanced' },
};
export const DEFAULT_LABEL_SET = 'grades';

export function readingLevelOptions(env = process.env) {
  const set = (env.READING_LEVEL_LABELS || '').trim().toLowerCase();
  const labels = READING_LEVEL_LABELS[Object.hasOwn(READING_LEVEL_LABELS, set) ? set : DEFAULT_LABEL_SET];
  return VALUES.map(value => ({ value, label: labels[value] }));
}

const DEMO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../demo');
const read = f => fs.readFileSync(path.join(DEMO_DIR, f), 'utf8');

const beforeTag = (html, at, add) => at === -1 ? html + add : html.slice(0, at) + add + html.slice(at);

export function injectReadingLevelPicker(html) {
  const config = { options: readingLevelOptions(), defaultLevel: DEFAULT_READING_LEVEL, noLevel: NO_LEVEL };
  const head = `<style id="reading-level-css">${read('reading-level-picker.css')}</style>
<script id="reading-level-boot">window.__READING_LEVEL_CONFIG__ = ${JSON.stringify(config)};
${read('reading-level-boot.js')}</script>
`;
  const out = beforeTag(html, html.indexOf('</head>'), head);
  return beforeTag(out, out.lastIndexOf('</body>'), `<script id="reading-level-js">${read('reading-level-picker.js')}</script>\n`);
}

// The card grid has no control, but a ?level= on its URL is kept for the story chosen from it.
export function injectReadingLevelCarry(html) {
  const values = JSON.stringify(VALUES);
  return beforeTag(html, html.lastIndexOf('</body>'), `<script id="reading-level-carry">(function () {
  try {
    var l = (new URLSearchParams(location.search).get('level') || '').trim().toLowerCase();
    if (${values}.indexOf(l) !== -1) sessionStorage.setItem('reading-level', l);
  } catch (e) {}
})();</script>
`);
}
