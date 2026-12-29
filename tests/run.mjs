#!/usr/bin/env node
// Runs the archetype-gating safeguard suite, one file per build step.
//
//   npm test                      all four, in build order
//   node tests/gating.test.mjs    one on its own
//
// Each file exits non-zero on the first failing assertion set, and prints PASS/FAIL per
// assertion. They run SEQUENTIALLY and against the real data directory — several create a
// scratch role or edit one and restore it byte-for-byte, so do not run two at once.
//
// Requirements: confirm.test needs ANTHROPIC_API_KEY (it skips itself without one) and
// delete.test needs Supabase credentials to verify the dual write. degradation.test needs
// Supabase credentials for the scenario lookup (it skips itself without them) but makes NO
// model calls — it scripts api.anthropic.com so the /start failure paths can be forced.
import { spawnSync } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUITE = [
  ['step 1 — property + editor-save guard', 'guard.test.mjs'],
  ['step 3 — gating table (the safeguard)', 'gating.test.mjs'],
  ['step 4 — human-confirm UI',             'confirm.test.mjs'],
  ['step 5 — delete route + cleanup',       'delete.test.mjs'],
  ['step 5b — bulk inject gate',            'inject.test.mjs'],
  ['location reconciliation (a+b+c)',      'location.test.mjs'],
  ['anchored location: gate + proposer',    'anchor.test.mjs'],
  ['anchor dropdown: scope + None clears',  'anchor-scope.test.mjs'],
  ['graceful degradation on unusable output', 'degradation.test.mjs'],
  ['choice register: compat + fresh read',  'choice-register.test.mjs'],
  ['story-bound forks: opt-in gate',         'storybound.test.mjs'],
  ['epilogue: no cut-off sentences',         'epilogue.test.mjs'],
  ['scenes B1: storage only, round trip',    'scenes.test.mjs'],
  ['admin sessions: persistent store',       'session-store.test.mjs'],
  ['scenes B2a: tracking (state + DIAG)',    'scene-tracking.test.mjs'],
  ['B3a: timing confirmation (record)',      'timing-confirm.test.mjs'],
  ['B3c: fork at_scene binding',             'scene-binding.test.mjs'],
  ['B2b-PLAYER: scene header + bridge (jsdom)', 'scene-player.test.mjs'],
  ['TTS: narration speed on every request',  'tts-speed.test.mjs'],
  ['fork options: authored debrief + label',  'fork-debrief.test.mjs'],
  ['fork branch flag + debrief variants',     'fork-branch-flag.test.mjs'],
  ['Manchon witness crucible (Stage 2)',     'manchon-crucible.test.mjs'],
  ['decision hold: a chosen path sticks',     'decision-hold.test.mjs'],
  ['fork outcome: authored consequence + choice filter + recap ceiling', 'fork-outcome.test.mjs'],
  ['soft target + grace margin',              'grace.test.mjs'],
  ['Massieu witness crucible',                'massieu-crucible.test.mjs'],
  ['narrative salvage: no JSON on screen',     'narrative-salvage.test.mjs'],
  ['witness-crucible generator',              'witness-crucible-gen.test.mjs'],
  ['witness-crucible editor (jsdom)',        'witness-crucible-ui.test.mjs'],
  ['fact review: crucible export + injector', 'fact-review-crucible.test.mjs'],
  ['injector: CURRENT punctuation encoding', 'punct-match.test.mjs'],
  ['closing: documented-outcome floor (jsdom)', 'outcome-floor.test.mjs'],
  ['closing: reflection block (jsdom)',      'closing-reflection.test.mjs'],
  ['closing: loader → epilogue handoff (jsdom)', 'closing-loader-handoff.test.mjs'],
  ['presence: who is in the scene now',      'presence.test.mjs'],
  ['speaker names: never an id as a name',   'speaker-names.test.mjs'],
  ['player voice: own character never an NPC', 'player-voice.test.mjs'],
  ['avoid terms: per-scenario "never use" block', 'avoid-terms.test.mjs'],
  ['turn finish: streamed card reused (jsdom)', 'stream-finish.test.mjs'],
  ['turn loader: one at a time, no gap (jsdom)', 'turn-loader-handoff.test.mjs'],
  ['silent-npc: dialogue in any quote style', 'silent-npc-quotes.test.mjs'],
  ['fork arming: reviewed vs fires_live',  'fork-arming.test.mjs'],
  ['carried objects: codex follows player', 'codex-carry.test.mjs'],
  ['glossary markup: forms + dialogue (jsdom)', 'glossary-markup.test.mjs'],
  ['glossary: artifact link line (jsdom)',      'glossary-artifact-link.test.mjs'],
  ['glossary: underline cap per session (jsdom)', 'glossary-underline-cap.test.mjs'],
  ['glossary: not_before homograph exclusion (jsdom)', 'glossary-not-before.test.mjs'],
  ['primary sources: consolidation',        'bibliography.test.mjs'],
  ['primary sources: split + fact scoping', 'primary-sources-scope.test.mjs'],
  ['closing: composite/fictional note',     'composite-note.test.mjs'],
  ['DEMO_MODE: off = prod bytes; on = contained', 'demo-mode.test.mjs'],
  ['DEMO_MODE: budget, caps, rate, transcripts', 'demo-limits.test.mjs'],
  ['DEMO_MODE: per-demo branding + budget row', 'demo-branding.test.mjs'],
  ['DEMO_MODE: landing page-view tally', 'demo-pageviews.test.mjs'],
  ['DEMO_COLD_OPEN: zero-call entry + first-turn handoff', 'cold-open.test.mjs'],
  ['DEMO_COLD_OPEN: live role fields + fork on a baked start', 'cold-open-fork.test.mjs'],
  ['STORY CLOCK: arc-tracking time, canon, pacing', 'story-clock.test.mjs'],
  ['DEMO_READING_LAYOUT: column + cast rail, no reflow', 'reading-layout.test.mjs'],
  ['session id: one id per playthrough (jsdom)', 'session-id.test.mjs'],
  ['input-safety gate: self-harm, child safety, sexual violence', 'crisis-intercept.test.mjs'],
  ['scripture: quoted as words, no chapter:verse', 'scripture-citation.test.mjs'],
  ['narrative style: Focused lock (jsdom)', 'narrative-style-lock.test.mjs'],
  ['restore: snapshot-base version guard',  'restore-guard.test.mjs'],
  ['[UNVERIFIED] tag: strip + publish gate', 'unverified-tag.test.mjs'],
  ['READING_LEVELS: flag gate, byte-identical default, directive last', 'reading-level.test.mjs'],
  ['READING_LEVELS: entry-screen picker (jsdom, real router)', 'reading-level-picker.test.mjs'],
];

const results = [];
for (const [label, file] of SUITE) {
  console.log(`\n${'═'.repeat(78)}\n▶ ${label}   (tests/${file})\n${'═'.repeat(78)}`);
  const r = spawnSync(process.execPath, [path.join(HERE, file)], { stdio: 'inherit' });
  results.push([label, r.status === 0, r.status]);
}

console.log(`\n${'═'.repeat(78)}\nSUITE\n`);
for (const [label, ok, code] of results) console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  (exit ${code})`}`);
const failed = results.filter(r => !r[1]).length;
console.log(failed ? `\n${failed} suite(s) failed.` : '\nAll suites passed.');
process.exit(failed ? 1 : 0);
