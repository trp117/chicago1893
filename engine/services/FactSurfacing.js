// Which pre-seeded technical facts SURFACED in a session — for Primary Sources scoping.
//
// WHY. Every reviewed technical fact is pre-seeded into every session of its scenario, whatever
// the role, so the closing screen listed every fact's source in every ending: the Steel Curtain
// artillery ending cited "Honor Bound: The Chauchat Machine Rifle" though the Chauchat is the
// forward infantryman's material. Nothing records which facts the narration actually used (all
// of them sit in every turn's prompt), so this reads it off the session's own text: the closing
// route's transcript — role brief, opening, every player input and every narrated turn.
//
// HOW. A fact surfaced when the text carries something SPECIFIC to it, compared against the
// scenario's other facts (a term two facts share still counts for both; three or more, it is
// scenario vocabulary and counts for none):
//   STRONG  a name or technical term — capitalized (Chauchat, CSRG, Lebel, Picardy, Hutier),
//           or a number with form (06:45, 1,600, 75mm, 82nd, 43.55). Plain integers and years
//           are not: "20" and "1918" turn up everywhere. Generic military capitals (Army,
//           Lieutenant, Division …) are not names.
//   PAIR    two adjacent content words of the fact (ground fault, green rocket, open magazine).
//   PLAIN   many single content words: at least 4, and at least 30% of the fact's own.
// One STRONG or one PAIR suffices. PLAIN alone is the weakest signal, hence the high bar —
// "hold", "ammunition" and "report" (3 of the Chauchat fact's 20) are ordinary narration.
// Words are compared on a light stem (s/es/ed/ing off), so "magazines" meets "magazine".
//
// BIAS. Toward inclusion: a fact whose terms reached the page keeps its source. A paraphrase
// that shares none of the fact's terms ("quarter to seven" for 06:45) drops it — the accepted
// cost of not citing material the player never saw.
//
// FAIL-OPEN. No text (transcript missing, empty, not a string) → every fact counts as surfaced:
// the list falls back to what it was before this module.

const STOP = new Set(('that this with from were was have been which their there they into than then when where ' +
  'while after before about would could should other these those also most more each such only over under ' +
  'between during within without through being because against among upon very used uses using first second ' +
  'third approximately roughly around given primary standard including included').split(' '));

// Capitalized but not names: ranks, formation words, nationalities, calendar and sentence words.
const GENERIC_CAPS = new Set(('the american french german british allied army armies division regiment infantry ' +
  'artillery field corps group operations general reserve lieutenant colonel captain major private sergeant ' +
  'world war first may june local village signal aef standard').split(' '));

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}'’:.,-]*[\p{L}\p{N}]|[\p{L}\p{N}]/gu;
const rawTokens = s => String(s || '').match(TOKEN_RE) || [];
const norm = t => t.toLowerCase().replace(/[’']s$/, '');
const stem = t => t.replace(/(ing|ed|es|s)$/, '');
const isYear = t => /^(1[0-9]|20)\d\d$/.test(t);
const isPlainInt = t => /^\d+$/.test(t);

function factTerms(content) {
  const strong = new Set(), plain = new Set(), pairs = new Set();
  let prev = null, sentenceStart = true;
  for (const r of rawTokens(content)) {
    const t = norm(r);
    const isContent = (t.length >= 4 || /\d/.test(t)) && !STOP.has(t) && !isYear(t) && !isPlainInt(t);
    // A capital opening a sentence is a name only when the word could not be ordinary prose:
    // hyphenated or digit-bearing (H-Hour) or an acronym (CSRG).
    const capitalized = /^\p{Lu}/u.test(r) && (!sentenceStart || /[-\d]/.test(r) || /^\p{Lu}{2,}/u.test(r));
    // At least three letters (not "U." or "AM"), counted anywhere: "H-Hour" is a name.
    const name   = capitalized && t.replace(/[^\p{L}]/gu, '').length >= 3 && !/^[\p{L}]{1,2}\.$/u.test(r) && !GENERIC_CAPS.has(t);
    const formed = /\d/.test(t) && !isPlainInt(t) && !isYear(t);
    if (name || formed) strong.add(stem(t));
    else if (isContent) plain.add(stem(t));
    if (isContent && prev) pairs.add(`${prev} ${stem(t)}`);
    prev = isContent ? stem(t) : null;
    sentenceStart = /[.;]$/.test(r) && !/\d[.:]\d+$/.test(r);
  }
  return { strong, plain, pairs };
}

function textIndex(text) {
  const words = rawTokens(text).map(r => stem(norm(r)));
  const uni = new Set(words), bi = new Set();
  for (let i = 1; i < words.length; i++) bi.add(`${words[i - 1]} ${words[i]}`);
  return { uni, bi };
}

// facts: [{ fact_id, content }]. Returns a Set of the fact_ids that surfaced in `text`.
// With `explain`, also returns per-fact evidence (for logs and tests).
export function surfacedFacts(facts, text, { explain = false } = {}) {
  const list = (facts || []).filter(f => f?.fact_id);
  if (typeof text !== 'string' || !text.trim()) {
    const all = new Set(list.map(f => f.fact_id));
    return explain ? { ids: all, why: new Map(list.map(f => [f.fact_id, 'no session text (fail-open)'])) } : all;
  }
  const terms = list.map(f => factTerms(f.content));
  const df = new Map();
  for (const t of terms) for (const k of new Set([...t.strong, ...t.plain, ...t.pairs])) df.set(k, (df.get(k) || 0) + 1);
  const ix = textIndex(text);
  const ids = new Set(), why = new Map();
  list.forEach((f, i) => {
    const { strong, plain, pairs } = terms[i];
    const s = [...strong].filter(k => df.get(k) <= 2 && ix.uni.has(k));
    const p = [...pairs].filter(k => df.get(k) <= 2 && ix.bi.has(k));
    const own = [...plain].filter(k => df.get(k) === 1);
    const w = own.filter(k => ix.uni.has(k));
    // A fact with no terms to look for (no content) cannot be judged: keep it, as before.
    const blank = !strong.size && !plain.size;
    const hit = blank || s.length > 0 || p.length > 0 || (w.length >= 4 && w.length / own.length >= 0.3);
    if (hit) ids.add(f.fact_id);
    why.set(f.fact_id, hit ? `strong[${s}] pair[${p}] plain ${w.length}/${own.length}` : `none (plain ${w.length}/${own.length})`);
  });
  return explain ? { ids, why } : ids;
}
