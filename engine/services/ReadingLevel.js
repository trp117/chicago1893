// READING LEVELS — engine-wide narration leveling, behind READING_LEVELS_ENABLED (default OFF).
//
// A session may carry state.readingLevel: 'high_school' | 'fifth'. It is set once, at session
// start (/start body.readingLevel, or the cold open's coldOpen.level), and only when the flag is
// on and the value is one of the levels below. 'enthusiast', blank, or anything unknown means
// the default: no key is stored, no directive is appended, and the turn prompt is byte-for-byte
// what it was before this feature existed.
//
// FLAG OFF is the rollback switch: every reader here returns null/'' when it is off, so a
// session that somehow carries a level (a client-held state from while the flag was on) plays
// exactly as today. composeTurnPrompt strips the key from STATE_JSON either way.
//
// Read at call time, not module load, so a test can flip it without re-importing.

export const READING_LEVEL_IDS = Object.freeze(['high_school', 'fifth']);

export const READING_LEVEL_TURN_DIRECTIVES = Object.freeze({
  high_school: 'READING LEVEL — HIGH SCHOOL (about U.S. grade 8-9). Write the narration in clear, direct sentences. Keep MOST sentences between 10 and 18 words, and vary the length — a few may run longer for rhythm; avoid a string of very short sentences. Use common, concrete words. Keep every period and military term; do NOT define or explain them — let the action and nearby words make them clear, as the existing rules require. Keep present tense, second person, the sensory detail, and the stakes. Keep the usual amount of narration for the turn; do not make the turn shorter. Do not add, drop, or change any fact. The JSON output format is unchanged.',
  fifth: 'READING LEVEL — ELEMENTARY (about U.S. grade 4-5). Write the narration in short, plain sentences. Keep MOST sentences between 6 and 12 words, and vary the length so it does not read as a choppy list. Use common everyday words. Keep period and military terms, but use the simplest true wording and let the action make them clear — never stop to define or explain a word. Keep present tense, second person, concrete sensory detail, and the stakes. Keep the usual amount of narration for the turn; do not make the turn shorter. Handle danger and casualties gently: the threat is real, but do not describe wounds or death graphically. Do not add, drop, or change any fact. The JSON output format is unchanged.',
});

// The closing prose (the user's wording, 2026-12-21). For a leveled session the level's sentence
// count SUPERSEDES the default "2-3 sentences" (gameRouter's /closing-prose swaps that line out),
// so a short-sentence closing keeps the default's weight instead of coming out thin.
export const READING_LEVEL_CLOSING_DIRECTIVES = Object.freeze({
  high_school: 'READING LEVEL — HIGH SCHOOL (about U.S. grade 8–9), CLOSING PROSE. Write the closing in clear, direct sentences, most 10 to 18 words, varied in length. Keep it a full closing paragraph with the same weight as the default — about 3 to 5 sentences. Common, concrete words. Keep every period and military term; do not define or explain them. Do not add, drop, or change any fact.',
  fifth: 'READING LEVEL — ELEMENTARY (about U.S. grade 4–5), CLOSING PROSE. Write the closing in short, plain sentences, most 6 to 12 words, common everyday words, present tense and second person. Keep it a full, resonant final paragraph with the same weight as the default — use about 4 to 6 short sentences rather than 2 to 3, so it does not come out thin. Keep period and military terms; do not define or explain them. Handle danger and casualties gently. Do not add, drop, or change any fact.',
});

export function readingLevelsEnabled(env = process.env) {
  return env.READING_LEVELS_ENABLED === 'true';
}

// A request value → a stored level id, or null (default/enthusiast/unknown/flag off).
export function normalizeReadingLevel(value, env = process.env) {
  if (!readingLevelsEnabled(env)) return null;
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return READING_LEVEL_IDS.includes(v) ? v : null;
}

// The level in force for a session's state, or null.
export function activeReadingLevel(state, env = process.env) {
  return normalizeReadingLevel(state?.readingLevel, env);
}

export function readingLevelTurnDirective(state, env = process.env) {
  const level = activeReadingLevel(state, env);
  return level ? READING_LEVEL_TURN_DIRECTIVES[level] : '';
}

export function readingLevelClosingDirective(level, env = process.env) {
  const l = normalizeReadingLevel(level, env);
  return l ? READING_LEVEL_CLOSING_DIRECTIVES[l] : '';
}

// The cold open's display text for a level: content.levels[level] when the flag is on, the level
// is valid and the row carries a complete cut for it; otherwise content.lean (the default).
export function coldOpenCut(content, level, env = process.env) {
  const l = normalizeReadingLevel(level, env);
  const cut = l ? content?.levels?.[l] : null;
  const ok = cut && typeof cut.narrative === 'string' && cut.narrative.trim()
    && typeof cut.instruction === 'string' && cut.instruction.trim()
    && Array.isArray(cut.choices) && cut.choices.length >= 1 && cut.choices.length <= 4
    && cut.choices.every(c => typeof c === 'string' && c.trim());
  return ok ? { cut, level: l } : { cut: content.lean, level: null };
}
