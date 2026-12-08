// "A note on the characters" (engine/services/CompositeNote.js): composite and fictional
// characters labelled in one wording, shared by the closing screen, the transcript and the
// Historical Record prompt.
import { compositeNoteText, isInvented, KIND_PHRASE } from '../engine/services/CompositeNote.js';

let pass = 0, fail = 0;
const check = (name, ok, detail = '') => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`); } };

check('composite and fictional are invented; real and missing are not',
  isInvented('composite') && isInvented('fictional') && !isInvented('real') && !isInvented(undefined));
check('record-prompt phrases', KIND_PHRASE.composite === 'a composite character' && KIND_PHRASE.fictional === 'a fictional character');
check('nothing to disclose → empty', compositeNoteText([]) === '' && compositeNoteText(null) === '');

const one = compositeNoteText([{ name: 'Private Desmond Wakely', classification: 'composite' }]);
check('one composite', one === 'Private Desmond Wakely is a composite character, standing in for real people of this time and place whose names were not recorded. This character is not based on an identified historical individual.', one);

const mixed = compositeNoteText([
  { name: 'Private Desmond Wakely', classification: 'composite' },
  { name: 'Captain Théodore Beaumont', classification: 'fictional' },
  { name: 'Lieutenant Ezra Hartney', classification: 'fictional' },
]);
check('mixed: each kind labelled, in its own sentence',
  mixed === 'Private Desmond Wakely is a composite character, standing in for real people of this time and place whose names were not recorded. Captain Théodore Beaumont and Lieutenant Ezra Hartney are fictional characters, created for this story. None of them is based on an identified historical individual.', mixed);

check('no classification (the scenario-level list) reads as composite',
  compositeNoteText([{ name: 'A' }, { name: 'B' }]).startsWith('A and B are composite characters'));
check('a name listed twice is named once',
  compositeNoteText([{ name: 'A', classification: 'fictional' }, { name: 'A', classification: 'fictional' }]).startsWith('A is a fictional character'));

console.log(fail ? `\n${fail} composite-note assertion(s) FAILED.` : '\nAll composite-note assertions passed.');
process.exit(fail ? 1 : 0);
