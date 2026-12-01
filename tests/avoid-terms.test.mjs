#!/usr/bin/env node
// AVOID TERMS — scenario.avoid_terms renders a "never use" block into the turn system prompt,
// per scenario, and nothing at all for a scenario without it.
import { buildAvoidTermsBlock, buildNarrativeStyleRules, buildSystemPrompt } from '../engine/services/PromptComposer.js';

let pass = 0, fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${label}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? `\n        ${detail}` : ''}`); }
};

const CORDITE = {
  term: 'cordite',
  use_instead: ['burnt powder', 'spent powder', 'powder smoke'],
  reason: 'Cordite was the British propellant; the American, French and German guns at Cantigny did not use it.',
};

console.log('\nBLOCK');
const block = buildAvoidTermsBlock({ avoid_terms: [CORDITE] });
check('names the term', block.includes('Never "cordite"'), block);
check('carries the reason', block.includes('British propellant'));
check('lists the replacements', block.includes('"burnt powder", "spent powder", "powder smoke"'));
check('covers dialogue and choices', /DIALOGUE/.test(block) && /CHOICES/.test(block));

console.log('\nABSENT / MALFORMED → nothing');
check('no field → ""', buildAvoidTermsBlock({}) === '');
check('empty list → ""', buildAvoidTermsBlock({ avoid_terms: [] }) === '');
check('not an array → ""', buildAvoidTermsBlock({ avoid_terms: 'cordite' }) === '');
check('blank term skipped', buildAvoidTermsBlock({ avoid_terms: [{ term: '  ' }, null] }) === '');
check('term without replacements still renders', buildAvoidTermsBlock({ avoid_terms: [{ term: 'x' }] }).includes('Never "x" (or any form of it).'));

console.log('\nWIRED INTO THE PROMPT');
const base = { title: 'T', genre: ['war'] };
const withTerms = { ...base, avoid_terms: [CORDITE] };
check('style rules carry the block', buildNarrativeStyleRules(withTerms).includes('Never "cordite"'));
check('style rules unchanged without it', buildNarrativeStyleRules(base) === buildNarrativeStyleRules({ ...base, avoid_terms: [] }));
check('system prompt carries the block', buildSystemPrompt(withTerms, [], []).includes('Never "cordite"'));
check('system prompt without it has no block', !buildSystemPrompt(base, [], []).includes('WORDS THIS WORLD NEVER USES'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
