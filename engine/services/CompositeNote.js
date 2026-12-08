// "A note on the characters": the closing screen's and the transcript's disclosure of the
// invented people the player met. One wording, built here, so the screen, the transcript and
// the Historical Record prompt (gameRouter.js compositeRule) all use the same two terms.
//
// A character_fates entry's `classification` says what kind of person it is:
//   composite — stands in for real people of the time and place whose names were not recorded
//   fictional — created for the story
//   real      — a documented historical person (never listed here)
// An entry with no classification is not an invented character as far as this note knows.
// The scenario-level composite_disclosure list (names only) predates classification; its
// entries are composites.

export const INVENTED_KINDS = ['composite', 'fictional'];
export const isInvented = classification => INVENTED_KINDS.includes(classification);

// The phrase the record prompt must use for each kind, matching the note below.
export const KIND_PHRASE = { composite: 'a composite character', fictional: 'a fictional character' };

const joinNames = names => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);

// entries: [{ name, classification? }]. '' when there is nothing to disclose.
export function compositeNoteText(entries) {
  const byKind = { composite: [], fictional: [] };
  for (const e of entries || []) {
    if (!e?.name) continue;
    const kind = e.classification === 'fictional' ? 'fictional' : 'composite';
    if (!byKind[kind].includes(e.name)) byKind[kind].push(e.name);
  }
  const parts = [];
  const c = byKind.composite, f = byKind.fictional;
  if (c.length) parts.push(`${joinNames(c)} ${c.length > 1 ? 'are composite characters' : 'is a composite character'}, standing in for real people of this time and place whose names were not recorded.`);
  if (f.length) parts.push(`${joinNames(f)} ${f.length > 1 ? 'are fictional characters' : 'is a fictional character'}, created for this story.`);
  if (parts.length) parts.push(c.length + f.length > 1
    ? 'None of them is based on an identified historical individual.'
    : 'This character is not based on an identified historical individual.');
  return parts.join(' ');
}
