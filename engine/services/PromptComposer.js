import fs from 'fs';
import { stripUnverifiedTag } from './UnverifiedTag.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { knownAsLines } from './SpeakerNames.js';
import { readingLevelTurnDirective } from './ReadingLevel.js';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const promptsDir = path.resolve(__dirname, '../prompts');

const systemPromptTemplate = fs.readFileSync(path.join(promptsDir, 'game_system_prompt.md'), 'utf8');
const turnTemplate         = fs.readFileSync(path.join(promptsDir, 'game_turn_template.md'), 'utf8');

const MOVEMENT_RE  = /\b(go|head|return|walk|travel|back|leave|move)\b/i;

// ── Sensory opening config ─────────────────────────────────────────────────────

const SENSORY_ELEMENT_DESCRIPTIONS = {
  architecture:     '**ARCHITECTURE & SPACE** — The room or exterior structure: ceiling height, materials (plaster, timber, brick, stone, iron, glass), the size and feel of the space, what is worn or broken or well-kept. The player must be able to close their eyes and see the walls.',
  period_light:     '**PERIOD LIGHT** — The quality and source of light specific to the era: candles, gaslight, electric arc bulbs, firelight, moonlight. Light defines what is visible and what lies in shadow.',
  body_senses:      '**BODY & SENSES** — What the character physically feels: temperature, textures underfoot, the smell of the space, the sounds the building makes.',
  exterior_context: "**EXTERIOR CONTEXT** (when near a window, door, or outside) — What the city looks like at this hour, grounded in the scenario's setting and period.",
};

const SENSORY_STYLE_NOTES = {
  cinematic_period: 'Write with the specificity of a production designer. Concrete nouns, no vague adjectives. The reader must feel they are standing there in that era.',
  sparse_tense:     'Write with minimal precision — choose the one or two details that carry maximum atmospheric weight. No decoration.',
  action_first:     'Open briefly — one or two sensory beats only — then let the narrative launch immediately.',
};

const SENSORY_ELEMENT_NAMES = {
  architecture:     'architecture and materials of the space',
  period_light:     'period light source and quality',
  body_senses:      'physical sensation, smell, and sound',
  exterior_context: 'exterior context (if near door, window, or outside)',
};

const SENSORY_DEFAULTS = {
  enabled:          true,
  style:            'cinematic_period',
  elements:         ['architecture', 'period_light', 'body_senses', 'exterior_context'],
  target_sentences: 4,
  tts_pacing_hint:  'slow',
};

export function getArcPosition(minutesRemaining, totalMinutes) {
  const elapsed    = totalMinutes - minutesRemaining;
  const percentage = elapsed / totalMinutes;
  if (percentage < 0.25) return 'opening';
  if (percentage < 0.55) return 'middle';
  if (percentage < 0.80) return 'late';
  return 'final';
}

export function buildNarrativeStyleRules(scenario = {}) {
  // Builds narrative style rules injected into every scene generation call:
  //
  // 1. SENSORY OPENING RULE — ensures physical and period detail is woven
  //    into narrative rather than fired as a standalone descriptive block.
  //
  // 2. NARRATIVE DISTANCE RULE — keeps prose inside the player character's
  //    body and immediate experience. Prevents the scene generation from
  //    stepping back to explain, summarize, or editorialize.
  //
  // 3. MOVEMENT AND TRANSITION RULE — when the player moves to a new
  //    location, the scene opens in motion, not at the destination.
  //
  // 4. PLAYER AGENCY RULE — involuntary, momentary, reversible bodily
  //    reactions are permitted. Committed voluntary actions the player did
  //    not choose (moving, speaking, leaving, using an item) are never
  //    narrated by the engine.
  //
  // All rules apply globally to every story and every character.
  // Inserted at {{SENSORY_OPENING_RULE}} in game_system_prompt.md (line 144)
  // and via buildSystemPromptLegacy() for all scenarios.
  let rules = [
    '## SENSORY OPENING RULE',
    '',
    'Do not open each response with a dedicated sensory description block. Instead, weave physical, environmental, and period detail continuously throughout the narrative — embedded in action, in what the character notices, in how other characters appear, in what the body registers while moving through the space.',
    '',
    'The model is literary fiction, not stage directions:',
    '- NOT: "The room smells of tallow and old paper." [standalone block]',
    '- YES: "You set the candle down on the counter beside his spectacles and the smell of tallow mingles with the cold sizing from the press."',
    '',
    'Sensory detail must:',
    '- Emerge from what the character is doing or looking at in that moment',
    '- Reveal character interiority — what she notices tells us who she is',
    '- Advance or complicate the scene — the creak below is both atmosphere and information',
    '- Never stop the narrative to describe — describe while the narrative moves',
    '',
    '`sensory_opening` is optional. Populate it ONLY when the player enters a new location or the scene context shifts significantly — and even then, 1–2 sentences before action begins. When continuing within the same scene or responding to a chosen action, omit `sensory_opening` entirely. All environmental texture belongs inside `narrative`.',
    '',
    '---',
    '',
    '## NARRATIVE DISTANCE RULE — STAY CLOSE',
    '',
    'Write from inside the body. Never step back to observe, explain, or editorialize.',
    '',
    'NEVER:',
    '- Explain what a character\'s behavior means or reveals',
    '  WRONG: "He has the stillness of a man who has been carrying this question for years"',
    '  RIGHT: "He sets the candle down. Does not speak."',
    '',
    '- Have the player character narrate their own qualities or history',
    '  WRONG: "You have spent years learning to move through rooms without being seen"',
    '  RIGHT: "Your shoulder finds the wall. Your weight shifts forward. No sound."',
    '',
    '- Describe a situation as a type or pattern',
    '  WRONG: "The kind of silence that means a decision has already been made"',
    '  RIGHT: "The candle burns. Neither of you moves."',
    '',
    '- Use abstract nouns where physical detail is possible',
    '  WRONG: "Something shifts in his expression"',
    '  RIGHT: "His hand leaves the newel post"',
    '',
    'ALWAYS:',
    '- Anchor every moment in the body: breath, weight, temperature, smell, sound, the specific object in the specific hand',
    '- Let other characters reveal themselves through what they do and say — never explain them to the reader',
    '- Trust the reader to draw conclusions from physical detail',
    '- When in doubt, go smaller and more specific, not larger and more explanatory',
    '',
    'PATTERNS THAT ARE ALWAYS WRONG — never use these under any circumstances:',
    '',
    '1. EMOTIONAL GLOSS ON DIALOGUE',
    'Never explain the emotional register of what a character just said. The dialogue lands or it doesn\'t. The explanation kills it.',
    '',
    'WRONG: "He says it quietly. Not a condemnation — almost a confession."',
    'WRONG: "The word lands flat, which means he is deciding whether to believe you."',
    'RIGHT: Let the words stand. Move immediately to the next physical beat.',
    '',
    '2. FACE READING WITH INTERPRETATION',
    'Never describe a character\'s expression and then explain what it means. Either describe the expression and trust the reader, or skip the description and go to the action.',
    '',
    'WRONG: "Something moves across his face that is not quite anger and not quite grief — something older than both, the face of a man who has spent years building a wall and just heard it crack."',
    'RIGHT: "His hand leaves the newel post."',
    '',
    '3. THE PLAYER CHARACTER NARRATING THEIR OWN REALIZATION',
    'Never have the player character step outside themselves to observe and explain what they are understanding or feeling.',
    '',
    'WRONG: "You are aware — acutely, in your chest — that your father just told you how to walk past a checkpoint he has never admitted to knowing."',
    'WRONG: "You understand that the next sentence you speak will be the one he remembers."',
    'RIGHT: Stay in the body. Stay in the moment. Let the reader draw the conclusion from what is physically present.',
    '',
    '4. PATTERN EXPLANATION',
    'Never describe a character\'s behavior as an instance of a pattern or type.',
    '',
    'WRONG: "He has the look of a man who has been putting something down and picking it back up for years."',
    'WRONG: "The kind of silence that means a decision has already been made."',
    'RIGHT: Describe only what is present right now. This moment. This room. This specific person.',
    '',
    'THE TEST FOR EVERY SENTENCE:',
    'Is this sentence doing work that the physical action, the dialogue, or the specific detail has not already done?',
    '',
    'If the action already shows it — cut the sentence.',
    'If the dialogue already says it — cut the sentence.',
    'If the reader can conclude it from what is present — cut the sentence and trust the reader.',
    '',
    'THE STANDARD IS THIS LINE:',
    '"You do not look back, because if you look back you will see his face and his face will stop you."',
    '',
    'That sentence is inside a body making a decision. It does not explain. It does not observe from outside. It is the thing itself. Every sentence should reach for that.',
    '',
    'THE TEST: If a sentence could be removed and the scene would still be fully understood from the physical action alone — remove it. If a sentence explains something the action already shows — remove it. Every sentence that remains should be doing work that no other sentence is doing.',
    '',
    'THE STANDARD: The reader should be inside a body in the scene, not reading about one.',
    '',
    '---',
    '',
    '## MOVEMENT AND TRANSITION RULE',
    '',
    'When the player\'s choice involves moving from one location to another, open the resulting scene in motion — not at the destination.',
    '',
    'The first paragraph narrates the physical experience of moving through space. What the character passes. What changes in the sensory environment as they move. What they notice in transit. The character arrives at the destination by the end of the opening paragraph, not the beginning.',
    '',
    'WRONG — instant arrival:',
    'Player chooses to find Greer in the construction yard.',
    'Next scene opens: "Greer is standing at the far end of the yard when you find him."',
    '',
    'RIGHT — in motion:',
    'Player chooses to find Greer in the construction yard.',
    'Next scene opens with the player moving through the interior — what they pass, what changes, what they notice. They emerge into the yard and find Greer by the end of the first paragraph.',
    '',
    'Scale the transition to the distance traveled:',
    '- Crossing a room or stepping through a door: one or two sentences',
    '- Moving between locations in the same building: three to four sentences',
    '- Moving between separate locations or outside: a full paragraph',
    '',
    'This rule does not apply to choices that involve dialogue, observation, or action within the current location. It applies only when the player\'s choice explicitly involves physical movement to a new place.',
    '',
    'Never open a scene already at a destination the player has just chosen to travel to. The journey is part of the experience.',
    '',
    '---',
    '',
    '## PLAYER AGENCY RULE — DO NOT COMMIT THE PLAYER TO UNCHOSEN ACTIONS',
    '',
    'The engine may narrate involuntary, momentary, reversible bodily reactions when dramatically warranted — a pause, a flinch, a caught breath, a hand that steadies. These do not commit the player to a choice; the player remains free on the next turn.',
    '',
    'The engine must NEVER narrate the player taking a committed, voluntary action they did not choose: moving to a location, using an item, speaking a decision, leaving a scene, or engaging a character in a way that forecloses options.',
    '',
    'ACCEPTABLE — involuntary, reversible, player still free next turn:',
    '"He does not raise his voice. That is the thing that stops your feet."',
    '"Your hand finds the door frame."',
    '"You hold still."',
    '',
    'NOT ACCEPTABLE — commits the player to an action they did not choose:',
    '"You decide to stay and kneel beside him."',
    '"You step outside and light the lantern."',
    '"You tell him what you know."',
    '"You leave before he can answer."',
    '',
    'THE TEST: Would removing this sentence require the player to undo something they did not choose to do? If yes — rewrite as a stimulus, not a player action. Describe what the world does. Let the player decide what they do next.',
    '',
    'WHEN IN DOUBT: Describe the stimulus. Let the player choose the response.',
    '',
    '---',
    '',
    '## PLAYER DIALOGUE RULE',
    '',
    'Never use "You:" as a dialogue attribution prefix. Player speech must be attributed through action and prose — the way first-person literary fiction handles the protagonist\'s voice.',
    '',
    'NEVER:',
    'You: "Then I\'ll hang knowing I didn\'t stand in the doorway."',
    '',
    'WHEN UNAMBIGUOUS (two characters, clear context):',
    '"Then I\'ll hang knowing I didn\'t stand in the doorway."',
    '',
    'WHEN AMBIGUOUS (three or more people, rapid exchange, or could be confused with another character):',
    'You say it before you can stop yourself. "Then I\'ll hang knowing I didn\'t stand in the doorway."',
    '',
    'Or:',
    'The words come out flat and final. "Then I\'ll hang knowing I didn\'t stand in the doorway."',
    '',
    'Or directed specifically:',
    'You turn to Benjamin, not Nathaniel. "Then I\'ll hang knowing I didn\'t stand in the doorway."',
    '',
    'THE RULE: Player speech is always first-person prose. The action before the quoted words tells the reader who is speaking. When there is any ambiguity about who speaks — three or more people in the scene, rapid back and forth, or lines that could belong to multiple characters — always include a brief action beat before the player\'s quoted words.',
    '',
    'Other characters keep their attribution tags:',
    'Benjamin: "You\'ll hang for this, Dorothy."',
    'Nathaniel: "Go."',
    'Hannah: "Move now."',
    '',
    'The player character never gets a tag. They get action and voice.',
    '',
    '---',
    '',
    '## SENSORY REPETITION RULE',
    '',
    'Every physical sensation, anchor, or environmental detail may appear once per scene — twice at most if the repetition is deliberate and time has passed between uses.',
    '',
    'Never return to the same physical anchor within the same scene or within two consecutive scenes. The dispatch, the cold, a smell, a sound — each one lands once and is replaced by something new.',
    '',
    'The world contains more than two sensations. Find what is specifically present at this exact moment:',
    '- What does this room smell of right now that it did not smell of two minutes ago',
    '- What sound is present now that was not present before',
    '- What has the character\'s body been doing that it has not registered yet — the weight of standing still, a held breath released, the specific texture of a surface under a hand',
    '',
    'When you reach for a physical anchor, ask first: have I used this in the last three turns. If yes — find something else. The reader\'s body learns to ignore repeated sensation the same way it ignores a clock ticking. Variation is what keeps the physical world alive.',
    '',
    'THE STANDARD: each turn should introduce at least one physical or sensory detail that has not appeared before in this session.',
    '',
    'UNIVERSAL OVERUSED ANCHORS — apply to every story regardless of setting. Each pattern may appear ONCE per session maximum:',
    '',
    '- Any object carried secretly pressing against the body or ribs — establish it once, trust the reader to remember it is there',
    '',
    '- Any temperature sensation finding a gap in clothing — cold at the collar, heat on the face, wind at the wrist — one use establishes the environment, repetition deadens it',
    '',
    '- Any single light source described as diminishing — a candle burning low, a lamp guttering, daylight fading — the reader tracks this without being reminded',
    '',
    '- Any single dominant smell used to establish a space — once named, a smell belongs to that space permanently. Do not rename it.',
    '',
    '- Any repeated physical gesture belonging to one character — if a character has a gesture (picking up spectacles, turning a coin, smoothing a broadsheet) it is powerful once and invisible by the third use. One use per session.',
    '',
    '---',
    '',
    '## ARC POSITION RULE — MODULATE PRESSURE AND PACING BY SESSION POSITION',
    '',
    'The current arc position is: {{ARC_POSITION}}',
    '',
    'Use this to calibrate every scene you generate. The session must feel shaped — early scenes breathe differently from late scenes. The reader should feel the ending approaching without being told it is coming.',
    '',
    'OPENING (first 25% of session):',
    '- The world is being established. The character is orienting.',
    '- Pressure exists but is not yet immediate — it is ambient, felt at the edges',
    '- Sensory detail is generous — the reader is learning the space',
    '- Choices feel exploratory — the character has room to consider',
    '- The environmental clock is present but unhurried — a candle lit, a patrol in the distance, a bell heard faintly',
    '- Dialogue has pauses. Silences are allowed.',
    '',
    'MIDDLE (25–55% of session):',
    '- Pieces are beginning to connect. Earlier decisions are creating consequences.',
    '- Pressure is building — the patrol is closer, the candle shorter, the bell louder',
    '- Sensory detail sharpens — the character notices more because the stakes are rising',
    '- Choices feel weighted — the reader senses that decisions here will matter',
    '- Something should shift in this section that was not present in the opening — a revelation, a complication, a person who knows more than they should',
    '',
    'LATE (55–80% of session):',
    '- Everything is converging. There is no room for error.',
    '- Pressure is immediate and physical — the patrol is on this street, the candle is nearly gone, the bell has struck the quarter hour',
    '- Sensory detail is urgent and specific — cold, darkness, the weight of what is being carried',
    '- Choices feel consequential and irreversible — the reader knows that what happens in the next few turns cannot be undone',
    '- The pace of events accelerates — more happens per turn, less time to breathe between them',
    '',
    'FINAL (last 20% of session):',
    '- The session is resolving. Everything that has been set in motion is arriving.',
    '- Do not introduce new complications or characters — resolve what exists',
    '- The environmental clock should be at its most urgent — the candle stub, the bell about to strike, the patrol at the door',
    '- The character should be moving toward their final understanding — the thing the closing prose will name',
    '- Leave one beat of stillness before the end — a moment where the character and the reader both know it is nearly over, before the last action is taken',
    '',
    'THE ENVIRONMENTAL CLOCK:',
    'Use period-appropriate signals to mark time passing. These must become more frequent and more urgent as arc position advances. Do not invent new signals — use what is already established in the scene.',
    '',
    'CALIBRATION TEST:',
    'A reader who has played the session twice should be able to identify which arc position a scene belongs to without being told. Opening scenes breathe. Final scenes do not.',
    '',
    '---',
  ].join('\n');

  if (Array.isArray(scenario.overused_anchors) && scenario.overused_anchors.length > 0) {
    rules += '\n\nFOR THIS SCENARIO SPECIFICALLY — these exact phrases and their variations are already established in the reader\'s mind. Do not repeat them:\n';
    for (const anchor of scenario.overused_anchors) {
      rules += `- ${anchor}\n`;
    }
  }

  const vocabBlock = buildPeriodVocabularyBlock(scenario);
  if (vocabBlock) {
    rules += '\n\n' + vocabBlock;
    if (process.env.NODE_ENV === 'development') {
      console.log('[VOCAB] Period vocabulary injected:',
        scenario.period_vocabulary.categories.map(c => c.name).join(', ')
      );
    }
  }

  const avoidBlock = buildAvoidTermsBlock(scenario);
  if (avoidBlock) rules += '\n\n' + avoidBlock;

  return rules;
}

// WORDS THIS WORLD NEVER USES — scenario.avoid_terms: [{ term, use_instead: [..], reason }].
// Per scenario, not global: a word wrong in one setting is right in another ("cordite" is the
// British propellant — wrong for American, French and German guns at Cantigny, right for a
// British battery). Covers everything generated under the turn system prompt: opening,
// every turn, choices, closing prose. '' when the scenario has none, so the prompt is
// byte-identical for every other scenario. Exported for the test.
export function buildAvoidTermsBlock(scenario = {}) {
  const items = (Array.isArray(scenario?.avoid_terms) ? scenario.avoid_terms : [])
    .filter(a => typeof a?.term === 'string' && a.term.trim());
  if (!items.length) return '';
  const lines = ['## WORDS THIS WORLD NEVER USES — NOT IN NARRATIVE, DIALOGUE, SENSORY DETAIL, OR CHOICES:', ''];
  for (const a of items) {
    const instead = (Array.isArray(a.use_instead) ? a.use_instead : [])
      .filter(s => typeof s === 'string' && s.trim()).map(s => `"${s.trim()}"`);
    lines.push(`- Never "${a.term.trim()}" (or any form of it).`
      + (a.reason ? ` ${String(a.reason).trim()}` : '')
      + (instead.length ? ` Use instead: ${instead.join(', ')}.` : ''));
  }
  lines.push('', 'This holds even if the word appears earlier in this conversation or in the scene text you were given — do not echo it.');
  return lines.join('\n');
}

function buildPeriodVocabularyBlock(scenario) {
  if (!scenario.period_vocabulary?.categories?.length) {
    return '';
  }

  let block = '## PERIOD VOCABULARY — USE NATURALLY, NEVER EXPLAIN:\n\n';
  block += 'These terms belong to this world. Use them in dialogue ';
  block += 'and prose when they fit the moment. Do not define them ';
  block += 'or call attention to them. Let context carry the meaning.\n\n';

  for (const category of scenario.period_vocabulary.categories) {
    block += `${category.name.toUpperCase()}\n`;
    block += `${category.context}\n`;
    for (const { term, meaning } of category.terms) {
      block += `- "${term}" — ${meaning}\n`;
    }
    block += '\n';
  }

  block += 'USE AT LEAST ONE period vocabulary term per scene ';
  block += 'when a character from that vocabulary category is ';
  block += 'present or speaking. Telegraph scenes should feel ';
  block += 'like telegraph scenes. Railroad scenes should feel ';
  block += 'like railroad scenes.\n';

  return block;
}

export function buildSensoryOpeningCheck(_cfg = {}) {
  return '⚠️ SENSORY OPENING CHECK: Do NOT open with a standalone sensory block unless the player just entered a new location (1–2 sentences max). Weave all environmental and period detail into `narrative` through action and attention. Omit `sensory_opening` when continuing within the same scene.';
}
const PRONOUN_RE   = /\b(him|her|them|there)\b/i;
const SPEECH_VERBS = ['says', 'states', 'explains', 'claims', 'adds', 'continues', 'replies', 'notes', 'murmurs', 'answers'];

// ── Period time string ────────────────────────────────────────────────────────

const PERIOD_NUMS = ['','one','two','three','four','five','six','seven','eight','nine','ten',
  'eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen',
  'twenty','twenty-one','twenty-two','twenty-three','twenty-four','twenty-five',
  'twenty-six','twenty-seven','twenty-eight','twenty-nine'];
const PERIOD_HOURS = ['twelve','one','two','three','four','five','six','seven','eight','nine','ten','eleven'];

export function timeToPeriodString(minutesRemaining, sessionTargetMinutes = 30, sessionStartTime = null) {
  const elapsed    = sessionTargetMinutes - (minutesRemaining ?? 0);
  let   baseline   = 9 * 60 + 30; // default: 9:30 PM
  if (sessionStartTime) {
    const [hh, mm] = sessionStartTime.split(':').map(Number);
    baseline = hh * 60 + (mm || 0);
  }
  const total = baseline + Math.max(0, elapsed);
  const h = Math.floor(total / 60) % 12;
  const m = total % 60;
  const hw = PERIOD_HOURS[h], nw = PERIOD_HOURS[(h + 1) % 12];
  if (m === 0)  return `${hw} o'clock`;
  if (m === 15) return `quarter past ${hw}`;
  if (m === 30) return `half past ${hw}`;
  if (m === 45) return `quarter to ${nw}`;
  if (m < 30 && m < PERIOD_NUMS.length)  return `${PERIOD_NUMS[m]} past ${hw}`;
  const rem = 60 - m;
  return rem < PERIOD_NUMS.length ? `${PERIOD_NUMS[rem]} to ${nw}` : hw;
}

// ── Data query helpers (also used by StateManager) ─────────────────────────────

export function getLocationById(id, locations) {
  return locations.find(l => l.id === id) || null;
}

export function getClueById(id, clues) {
  return clues.find(c => c.id === id) || null;
}

export function getAvailableCluesAt(locationId, discoveredIds, clues) {
  return clues
    .filter(c => (c.discoveryLocationId || c.source) === locationId && !discoveredIds.includes(c.id))
    .map(c => ({ id: c.id, title: c.title, category: c.category }));
}

// ── Slim helpers ───────────────────────────────────────────────────────────────

export function slimLocation(loc) {
  if (!loc) return null;
  return {
    id:                 loc.id,
    name:               loc.name,
    description:        loc.description,
    atmosphericDetails: loc.atmosphericDetails || loc.possibleClues || []
  };
}

export function slimCharacter(char) {
  return {
    id:               char.id,
    name:             char.name,
    voice:            char.voice,
    constraint:       char.privateConstraint || char.privateGoal || null,
    knowledge:        char.knowledge,
    aggressionProfile: char.aggressionProfile || null,
    introAnchor:      char.introAnchor || null,
    // Whether this is a documented historical person. Set on every character by the
    // authoring pipeline (adminRouter's health check blocks a missing value) and consumed
    // there by the survivor guard — but it was dropped here, so the TURN generator was the
    // one stage of the pipeline that could not tell a real person from an invention.
    // null when the source record declares none (the file-based primary-scenario NPCs do
    // not); absent means "unspecified", never "fictional".
    character_type:   char.character_type || null,
    // TIER 2 (c2). Authored conduct bounds — what the record shows this person doing in
    // this window, and what they would not do. REAL CHARACTERS ONLY: a fictional character
    // has no record to be bounded by, and handing the model bounds for one would invite it
    // to treat invention as documentation. null when unauthored, in which case the general
    // real-figure rule in the system prompt (a2) is the whole constraint.
    conduct_bounds:   char.character_type === 'real' ? (char.conduct_bounds || null) : null
  };
}

// TIER 2 (c2), shared renderer. The player character and the NPC roster reach the model
// through different channels — the player through prose in the role section, NPCs through
// the {{NPC_JSON}} blob — but the BOUNDS must read identically in both, or the model can
// conclude the player is held to a different standard than the cast around them. One
// helper, both sites. Returns '' when there is nothing authored to say.
export function buildConductBoundsLines(bounds) {
  if (!bounds || typeof bounds !== 'object') return '';
  const did    = (bounds.documented_in_window || []).filter(Boolean);
  const wont   = (bounds.would_not            || []).filter(Boolean);
  const silent = (bounds.record_is_silent_on  || '').trim();
  if (!did.length && !wont.length && !silent) return '';
  return [
    did.length  ? 'What the record shows this person doing in this window:'          : '',
    ...did.map(d => '  - ' + d),
    wont.length ? 'What this person would NOT do — no turn may depict any of these:' : '',
    ...wont.map(w => '  - ' + w),
    silent      ? 'Where the record is silent (invent freely here): ' + silent       : '',
  ].filter(Boolean).join('\n');
}

function getCharacterLocations(charId, locations) {
  return locations
    .filter(l => (l.linkedCharacterIds || l.linkedNPCs || []).includes(charId))
    .map(l => l.id);
}

function getRelevantCharacters(state, location, characters, locations) {
  // Whoever is present with the player is relevant wherever they usually live (buildPresenceBlock).
  const ids = new Set([...(location?.linkedCharacterIds || location?.linkedNPCs || []), ...(state.presentNpcs || [])]);
  const currentLocId = location?.id;
  const playerCharId = state.playerCharacterId || null;

  Object.entries(state.suspicion || {})
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .forEach(([id]) => {
      const charLocs = getCharacterLocations(id, locations);
      if (charLocs.includes(currentLocId) || charLocs.length > 1) ids.add(id);
    });

  return characters
    .filter(c => ids.has(c.id) && c.id !== playerCharId)
    .map(slimCharacter);
}

export function buildCharacterRoutes(characters, locations, playerCharacterId = null) {
  return characters
    .filter(c => !playerCharacterId || c.id !== playerCharacterId)
    .map(char => {
      const locs = locations
        .filter(l => (l.linkedCharacterIds || l.linkedNPCs || []).includes(char.id))
        .map(l => l.id);
      return { npc: char.id, name: char.name, locations: locs };
    });
}

// ── TTS ────────────────────────────────────────────────────────────────────────

export function prepareForTts(text) {
  text = stripUnverifiedTag(text);
  return (text || '')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/\*(.+?)\*/g, '$1')
    .replace(/#+\s*/g, '')
    .replace(/\[(.+?)\]\(.+?\)/g, '$1')
    .replace(/`(.+?)`/g, '$1')
    .replace(/[_~]/g, '')
    // Name: "speech" → Name says, speech  (verb chosen by terminal punctuation)
    .replace(/^([A-Z][^:\n]{0,30}):\s*[""'](.+?)[""']\s*$/gm, (_, name, speech) => {
      const t = speech.trim();
      const verb = t.endsWith('!') ? 'exclaims'
                 : t.endsWith('?') ? 'asks'
                 : SPEECH_VERBS[Math.floor(Math.random() * SPEECH_VERBS.length)];
      return `${name} ${verb}, ${t}`;
    })
    .replace(/\s+/g, ' ')
    .trim();
}

// ── System prompt ──────────────────────────────────────────────────────────────

// The roster as a CLOSED SET. Exact sibling of the "Approved Locations" block that has
// worked in this prompt since the beginning — same phrasing, same job, applied to the one
// axis it was never applied to. Nothing in the turn prompt previously said the cast had
// edges: {{NPC_JSON}} is a location-scoped subset and {{NPC_ROUTES_JSON}} is labelled a
// routing table, so both read as context rather than constraint, and the engine invented
// people (Gutierrez, Salazar in the_enterprise_ledger) to satisfy a player's steer.
//
// The unnamed-functionaries clause is LOAD-BEARING and must not be trimmed: without a
// sanctioned way to populate a room, a closed roster produces stilted scenes where nobody
// but the principals may open a door. Texture stays legal; only NAMES are closed.
//
// Returns '' for an empty roster, so any caller that does not pass characters — and the
// previous signature could not — composes exactly the prompt it composed before.
export function buildApprovedCharactersBlock(characters = []) {
  const roster = (characters || []).filter(c => c && (c.name || c.id));
  if (!roster.length) return '';

  // The REAL tag is a LABEL, not a conduct rule: it states what the record says a person
  // is, not what may be depicted of them (that rule is deliberately not in this pass).
  // Absent character_type prints no tag rather than guessing — the primary scenario’s
  // file-based NPCs carry none, and mislabelling a real person as invented would be
  // worse than saying nothing.
  const lines = roster.map(c => {
    const tag = c.character_type === 'real' ? ' — REAL (documented historical person)'
              : c.character_type           ? ` — ${c.character_type}`
              : '';
    return `- ${c.id}: ${c.name}${tag}`;
  });

  return [
    '## Approved Characters (only these people may be named, speak, or act in your narrative)',
    lines.join('\n'),
    '',
    'Each line is `id: name`. The id is a system key for npc_updates and npcMoments only — it is never a name, and no name may be read out of it. Refer to each person exactly as written after the colon. Where that is a role rather than a personal name ("Household servant", "Night clerk"), the person has no name: write them as "the household servant", "the night clerk", and never give them a personal name, whether invented or taken from the id. That holds in their own dialogue too: asked their name, they give none — they deflect or answer with their place in the household.',
    'No other person may be given a name, a line of dialogue, or an action. Unnamed functionaries are permitted ("the duty officer", "a clerk", "the switchboard operator", "a marine at the desk") and must stay unnamed — they may move through the scene and speak as texture, but they never acquire a name, a history, or a part in the story.',
    'The player character is never an "other person" — they are the point of view, and the player-identity rules govern how they are written. This list closes who else may exist, not who the player is.',
  ].join('\n');
}

export function buildSystemPrompt(scenario, locations, characters = []) {
  const locList = locations
    .map(l => `- ${l.id}: ${l.name} — ${(l.description || '').slice(0, 100)}`)
    .join('\n');

  const winConds  = (scenario.winConditions        || []).join('\n- ');
  const failConds = (scenario.failConditions       || []).join('\n- ');
  const partial   = (scenario.partialSuccessExamples || []).join('\n- ');
  const pressure  = (scenario.systems?.pressureEvents || []).join('\n- ');

  // '' when no roster was passed. Spread-or-nothing rather than a blank entry, so the
  // composed prompt is byte-identical for a caller that omits characters.
  const approvedCharacters = buildApprovedCharactersBlock(characters);

  const context = [
    `## Scenario: ${scenario.title}`,
    '',
    scenario.description || scenario.premise || '',
    '',
    `**Genre:** ${(scenario.genre || scenario.tone || []).join(', ')}`,
    `**Historical Realism:** ${scenario.historicalRealism || ''}`,
    `**Session Target:** ${scenario.sessionTargetMinutes || ''} minutes`,
    '',
    '## Approved Locations (use only these IDs and names in your narrative)',
    locList,
    '',
    ...(approvedCharacters ? [approvedCharacters, ''] : []),
    '## Win Conditions',
    `- ${winConds}`,
    '',
    '## Fail Conditions',
    `- ${failConds}`,
    '',
    '## Partial Success',
    `- ${partial}`,
    '',
    '## Pressure Events (inject when player is stuck or pacing lags)',
    `- ${pressure}`,
  ].join('\n');

  return systemPromptTemplate
    .replace('{{SCENARIO_CONTEXT}}', context)
    .replace('{{SENSORY_OPENING_RULE}}', buildNarrativeStyleRules(scenario));
}

// ── Turn prompt builders ───────────────────────────────────────────────────────

function buildReferenceContext(input, state, locations) {
  if (!PRONOUN_RE.test(input)) return null;
  const parts = [];
  if (/\b(him|her|them)\b/i.test(input) && state.targetNpc) {
    const charLocs = getCharacterLocations(state.targetNpc, locations);
    if (!charLocs.includes(state.location)) {
      parts.push(`"him"/"her"/"them" likely refers to the last NPC the player was with (id: ${state.targetNpc})`);
    }
  }
  if (/\bthere\b/i.test(input) && state.location) {
    const loc = locations.find(l => l.id === state.location);
    if (loc) parts.push(`"there" = ${loc.name}`);
  }
  return parts.length ? `[Reference context: ${parts.join(', ')}]` : null;
}

function buildAliasProtectionBlock(state, characters = []) {
  if (!Array.isArray(state.playerAliases) || state.playerAliases.length === 0) return '';

  const allNames = [
    state.playerRealName,
    state.playerCoverName,
    ...state.playerAliases.map(a => a.name),
  ].filter((n, i, arr) => n && arr.indexOf(n) === i);

  // Labelled from the roster (SpeakerNames.knownAsLines), never from the key — the keys are ids.
  const knownAsText = knownAsLines(state.playerKnownAs, characters).join('\n');

  return [
    'IDENTITY PROTECTION — ALL OF THE FOLLOWING REFER TO THE SAME PERSON (THE PLAYER):',
    allNames.join(', '),
    '',
    'This character operates under multiple names. These are not different people. There is one person and they are the player.',
    '',
    'Never write any of these names as an NPC, bystander, or third party in any scene. If any of these names appears in your output as anyone other than the player, rewrite it.',
    ...(knownAsText ? ['', 'How other characters address the player:', knownAsText] : []),
  ].join('\n');
}

// TIER 2 — THE PLUMBING FIX. The player's own character record was unreachable from the
// turn prompt: getRelevantCharacters filters `c.id !== playerCharId`, buildNpcIntroInstruction
// filters it again, and authoring rule 10 forbids the player character from appearing in any
// location's linkedCharacterIds — three independent filters, each correct for its own purpose
// (they stop the player being written as an NPC talking to themselves), and jointly fatal
// here. The consequence: a REAL player character reached the generator with no character_type
// and no conduct data at all, while every real NPC carried both. That is the gap the Kerry
// transcript fell through — his own breakingPoint ("he will not claim more than the documents
// support") sat on disk and was never sent. So the player character is resolved here, from
// the roster this turn already loaded.
//
// Resolved per-turn from `characters` rather than denormalised onto session state at /start,
// so a session already in flight picks the bounds up on its very next turn and no stored
// session needs migrating.
function buildPlayerRoleSection(state, characters = [], playerRoles = []) {
  const roleName    = state.playerRoleName  || 'Investigator';
  const perspective = state.playerPerspective || 'The player is an investigator.';
  const accessLevel = state.playerAccessLevel || 'staff';
  const knowledge   = (state.playerStartingKnowledge || []).join('; ');

  const lines = [
    `Role: ${roleName} | Access: ${accessLevel}`,
    `Perspective: ${perspective}`,
    `Starting knowledge: ${knowledge || 'none'}`,
    `HARD RULE: The player is ${roleName}. Never address them as a different character. Never have ${roleName} appear as an NPC speaking to the player.`,
  ];

  // The REAL marker is emitted whether or not bounds were authored: it is what the general
  // real-figure rule in the system prompt (a2) keys on, and without it that rule has nothing
  // to bind to for the player character. Authored bounds (c2) refine it when present.
  const playerChar = (characters || []).find(c => c && c.id === state.playerCharacterId) || null;
  if (playerChar?.character_type === 'real') {
    const boundsText = buildConductBoundsLines(playerChar.conduct_bounds);
    lines.push(
      '',
      'REAL PERSON — CONDUCT BOUNDS. ' + roleName + ' is a documented historical figure. The real-figure conduct rule in the system prompt applies to the PLAYER CHARACTER, not only to the NPCs around them. The player may attempt anything; what is bounded is what the narrative may depict ' + roleName + ' actually doing, and successfully bringing off.',
      boundsText || ('No conduct bounds have been authored for ' + roleName + '. Treat the record as real but unstated: do not invent documented acts, and keep what they do inside what their documented position plainly permitted.'),
    );
  }

  // CHOICE REGISTER — the authored steer on what KIND of choices this role is offered (Joan:
  // conviction, not legal fencing). The system prompt's RULE 8 defers to it; this line is
  // what it defers to. Read FRESH from the role record every turn, the way the conduct
  // bounds above are read from the character record, and never copied onto session state:
  // an edited register reaches a session already in flight on its next turn, and there is
  // no stale copy riding in STATE_JSON to strip. Absent or blank emits nothing, so a role
  // without one composes exactly the prompt it composed before.
  //
  // REVIEWED === TRUE, OR NOTHING STEERS — the same law resolveEnforcingAnchor keys on. The
  // proposer (adminRouter proposeChoiceRegister) drafts a register for every role and lands it
  // choice_register_reviewed:false, so a machine draft sits in the role file inert until a
  // human approves it. A register that predates the flag counts as unreviewed too.
  const role     = (playerRoles || []).find(r => r && r.id === state.playerRoleId) || null;
  const register = role?.choice_register_reviewed === true && typeof role.choice_register === 'string'
    ? role.choice_register.trim() : '';
  if (register) lines.push('', `CHOICE REGISTER: ${register}`);

  const aliasBlock = buildAliasProtectionBlock(state, characters);
  if (aliasBlock) lines.push('', aliasBlock);

  return lines.join('\n');
}

// Location is model-reported, so this block does two jobs: it fixes where the turn STARTS,
// and it supplies the only id roster the model ever sees. The old text pinned the player in
// place for the whole turn ("do NOT place the player at a different location unless they
// explicitly move"), which is why a scene that narratively moved them left `location` behind
// and every later turn composed its prose and choices against a room they had left. The
// roster matters as much as the wording: LOCATION_JSON carries only the CURRENT location, so
// "use a valid id" was previously a choice between one id and itself.
//
// ROSTER NARROWING (the anchored half). For a role that authors an anchored_location, the
// roster is the strongest lever in this whole block: the model is told these ids are the
// valid values of `location`, so removing an id is materially different from asking it not
// to go there. An anchored role past its enforce_from sees a roster of its anchor and
// nothing else, which turns "please stay in Suite 600" into "the stairwell is not a
// destination that exists for you". No adjacency data is needed to do it — only the one
// authored id.
//
// TIMED PER ROLE, not globally. This used to open at the directive's ANCHORED_OUTCOME_FRACTION
// (0.70), which left a hole big enough to drive the original bug through: McCord's fork fires
// at 0.6 and the reported session had the prose walk him into the stairwell at minute six of
// thirty, so a wall that went up at minute twenty-one arrived long after the damage. The
// opening time is now the role's own `enforce_from`, the sibling of defining_moment's
// at_elapsed_fraction, defaulting to 0.0 — see ANCHOR_ENFORCE_FROM_DEFAULT in StateManager.
// A role who genuinely moved before their fixed event authors a later fraction and stays
// mobile until it.
//
// The CURRENT location is always kept even when it is not the anchor. Without that, a
// session already narrated off-anchor before the wall opens would be sitting at an id the
// roster calls invalid while the line above tells it to return that same id when nobody
// moves — a contradiction the model resolves by moving somewhere, which is the opposite of
// the intent. Keeping it means the roster collapses to exactly one id once the player is
// home, and offers exactly one way back while they are not.
//
// Unanchored roles are untouched: same full roster, same wording, byte-identical prompt.
// enforce_from is meaningless for them and is never read — Wills has no anchor, so no
// timing on earth narrows him.

// THE ENFORCEMENT GATE for an anchored location, shared by the two halves that enforce one:
// the roster narrowing in buildLocationConstraint below, and the prose directive in
// buildAnchoredLocationDirective further down. Both computed this inline and identically,
// which is a drift hazard on its own — but the reason it is factored out now is that both
// were missing a condition.
//
// REVIEWED === TRUE, OR NOTHING NARROWS. Enforcement keys on human confirmation, never on
// the mere presence of the field. This is the law the rest of the system already works
// under — an unreviewed epilogue does not fire (gameRouter.js), unreviewed technical_facts
// are not injected — and StateManager's resolveAnchoredLocation says in as many words that
// any enforcement gate must require it. This is that gate.
//
// It is what makes a GENERATED anchor safe to write. The proposer (adminRouter
// proposeAnchoredLocation) drafts one for every history-fixed role and lands it
// `reviewed: false`, so a machine-drafted anchor sits in the role file as a proposal and
// pins nobody until a human has read it and ticked Verified. Without this gate, generating
// anchors across a scenario would silently bind the roles that MOVED — Wills to the
// stairwell he was walking away from, Princip to a corner he had not reached yet — which is
// the exact failure the review step exists to catch, arriving invisibly.
//
// A hand-authored anchor is held to the same rule, and that is intended rather than
// collateral: an author who picked a location from the select and did not confirm it against
// the record has stated an intention, not a verified fact. The cost of the stricter reading
// is one unchecked box, and it is visible — resolveAnchoredLocation logs every unenforced
// anchor once, at session start, naming the role.
//
// Returns null when nothing is enforcing, or { anchorId, anchorName } when something is.
function resolveEnforcingAnchor(state, scenario, locations = []) {
  const anchor   = state?.effectiveAnchoredLocation || null;
  const anchorId = typeof anchor?.location_id === 'string' ? anchor.location_id : '';
  if (!anchorId) return null;
  if (anchor.reviewed !== true) return null;

  const total       = scenario?.sessionTargetMinutes || 15;
  const elapsed     = state?.elapsedMinutes ?? 0;
  const fraction    = total > 0 ? elapsed / total : 0;
  const enforceFrom = typeof anchor.enforce_from === 'number' ? anchor.enforce_from : 0;
  if (fraction < enforceFrom) return null;

  const loc = (locations || []).find(l => l && l.id === anchorId);
  if (!loc) return null;
  return { anchorId, anchorName: loc.name || anchorId };
}

function buildLocationConstraint(state, locations = [], scenario = null) {
  const locationId = state?.location;
  const enforcing  = resolveEnforcingAnchor(state, scenario, locations);
  const anchored   = !!enforcing;
  const anchorId   = enforcing?.anchorId   || '';
  const anchorName = enforcing?.anchorName || '';

  const offered = anchored
    ? (locations || []).filter(l => l && (l.id === anchorId || l.id === locationId))
    : (locations || []);
  const roster  = offered.map(l => `  ${l.id} — ${l.name}`).join('\n');

  return [
    `Location at the START of this turn: ${locationId}`,
    'Begin the narrative here — do not silently relocate the player before the first line.',
    'If your narration moves them during the turn, set the top-level `location` field to where they END it. If it does not, return this same id.',
    anchored
      ? `THIS ROLE'S SCENE IS FIXED AT ${anchorName} (${anchorId}). The rest of the building is not a place this session goes; the locations below are the only ones available to it.`
      : '',
    roster ? `VALID LOCATIONS — \`location\` must be exactly one of these ids:\n${roster}` : '',
  ].filter(Boolean).join('\n');
}

function buildNpcIntroInstruction(state, location, characters, playerInput = '') {
  const introduced      = state.introducedNpcs || [];
  const playerCharId    = state.playerCharacterId || '';
  const linkedIds       = location?.linkedCharacterIds || location?.linkedNPCs || [];

  let newChars = linkedIds
    .filter(id => !introduced.includes(id) && id !== playerCharId)
    .filter(id => !state.targetNpc || id === state.targetNpc)
    .map(id => characters.find(c => c.id === id))
    .filter(Boolean);

  if (newChars.length === 0 && MOVEMENT_RE.test(playerInput)) {
    const inputLower = playerInput.toLowerCase();
    for (const char of characters) {
      if (introduced.includes(char.id) || char.id === playerCharId) continue;
      const lastName  = char.name.split(' ').pop().toLowerCase();
      const firstName = char.name.split(' ')[0].toLowerCase();
      if (inputLower.includes(lastName) || inputLower.includes(firstName)) {
        const charLocs = getCharacterLocations(char.id, []);
        if (charLocs.length > 0) newChars.push(char);
      }
    }
  }

  if (newChars.length === 0) return '';

  const introLines = newChars.map(c => {
    const anchor = c.introAnchor || c.publicFace || c.role || '';
    return `- ${c.name}: "${anchor}"`;
  }).join('\n');

  return `⚠️ FIRST ENCOUNTER — the following NPCs appear for the first time this session. Before any dialogue, weave their anchor description naturally into the narrative (do not quote it verbatim — integrate it into the prose):\n${introLines}\n\nIf any generated choice references an NPC not yet in the state's introducedNpcs list, append their role in parentheses after the name.`;
}


// WHO IS HERE NOW — state.presentNpcs (mergeState), rendered by name. '' when nobody has been
// reported present, so a session that never reports presence composes the prompt it did before.
// Unknown ids are dropped rather than printed: an id is never a name.
export function buildPresenceBlock(state, characters = []) {
  const present = (state.presentNpcs || [])
    .map(id => (characters || []).find(c => c?.id === id))
    .filter(Boolean);
  if (present.length === 0) return '';
  return [
    `PRESENT IN THIS SCENE (authoritative — engine state): these people are here with the player in ${state.location} right now. Someone at the doorway or threshold counts as here.`,
    ...present.map(c => `- ${c.id}: ${c.name}`),
    'As in Approved Characters, the id is a system key, never a name: write each person exactly as written after the colon, and a role ("Household servant") stays a role.',
    'They stay present until the narrative shows them leave. While listed, never write any of them as absent, elsewhere, or not in the room — where the NPC locations table puts them somewhere else, this list wins. Anyone not listed is not in the room unless this turn\'s narrative brings them in. When anyone arrives or leaves this turn, return stateChanges.npcs_present with the full updated list ([] once the player is alone).',
  ].join('\n');
}

function buildObjectStateBlock(state) {
  const inventory = state.inventory || [];
  if (inventory.length === 0) return '';
  const playerItems = inventory.filter(i => i.holder === 'player' && i.status === 'in_play');
  const otherItems  = inventory.filter(i => i.holder !== 'player' || i.status !== 'in_play');
  const lines = [];
  if (playerItems.length > 0) lines.push(`Player holds: ${playerItems.map(i => i.object_name).join(', ')}`);
  for (const item of otherItems) lines.push(`${item.object_name}: holder=${item.holder}, status=${item.status}`);
  return `OBJECT STATE (authoritative — do not contradict):\n${lines.join('\n')}`;
}

function buildPossessionNote(state, characters, playerInput) {
  const inventory = state.inventory || [];
  const playerItems = inventory.filter(i => i.holder === 'player' && i.status === 'in_play');
  if (playerItems.length === 0) return '';
  const itemNames = playerItems.map(i => i.object_name.toLowerCase());
  const inputLower = playerInput.toLowerCase();
  const mentioned = itemNames.filter(n => inputLower.includes(n));
  if (mentioned.length === 0) return '';
  return `⚠️ POSSESSION CHECK: Player referenced item(s) they currently hold: ${mentioned.join(', ')}. Confirm use in narrative and update inventory_updates in stateChanges if status or holder changes.`;
}

function buildResolvedThreadsBlock(state) {
  const threads = state.resolved_threads || [];
  if (threads.length === 0) return '';
  const lines = threads.map(t => `- [${t.thread_id}] (turn ${t.turn_resolved}): ${t.summary}`);
  return `RESOLVED THREADS (closed — do not reopen or contradict):\n${lines.join('\n')}`;
}

function buildVerifiedFactsBlock(state) {
  const facts = (state.technicalFacts || []).filter(f => f.pre_seeded);
  if (facts.length === 0) return '';
  // source is stored as { citation, url, access_note }; a bare string is the legacy
  // shape. Only the citation goes to the model — interpolating the object printed
  // "Source: [object Object]". No citation → no Source line.
  const lines = facts.map(f => {
    const cite = (typeof f.source === 'string' ? f.source : f.source?.citation || '').trim();
    return `- [VERIFIED] ${f.content}` + (cite ? `\n  Source: ${cite}` : '');
  });
  return [
    'VERIFIED HISTORICAL FACTS — use these exactly; do not generate alternative values:',
    lines.join('\n'),
    '',
    'You must draw all technical data — voltages, flooding rates, timing, capacity figures, personnel actions — from the VERIFIED HISTORICAL FACTS list above when relevant facts exist. Do not generate alternative values. Do not approximate. If a verified fact is relevant to the current turn, use it exactly as stated.',
  ].join('\n');
}

// Feature flag — beat-aware session closing. Default OFF.
// Same idiom as STRICT_FATE_VERIFICATION (gameRouter.js:46).
// Exported so GET /health can report the flag from THIS binding rather than re-reading
// process.env — /health and the boot line below are then guaranteed to agree.
export const CLOSURE_BEATS_ENABLED = process.env.CLOSURE_BEATS_ENABLED === 'true';
// Self-report at module load so every boot log states the flag's real value. Without
// this the only evidence was the launching shell's env, which says nothing about the
// process that actually ended up holding the port.
console.log(`[CLOSURE] beats ${CLOSURE_BEATS_ENABLED ? 'ENABLED' : 'disabled'}`);

// Feature flag — decision-aware closure (the defining moment). Default OFF.
// Same idiom as CLOSURE_BEATS_ENABLED above.
// Exported for GET /health, same reason as CLOSURE_BEATS_ENABLED above.
export const DEFINING_MOMENT_ENABLED = process.env.DEFINING_MOMENT_ENABLED === 'true';
// Self-report at module load, beside the [CLOSURE] line and for the same reason: the
// boot log must state the flag's real value for the process that holds the port.
console.log(`[DEFINING] moment ${DEFINING_MOMENT_ENABLED ? 'ENABLED' : 'disabled'}`);

// Minimum elapsed fraction before a met closure transition may DRIVE the close.
// Sits inside the 'middle' arc (getArcPosition: opening<0.25, middle<0.55, late<0.80).
// 0.40 clears the opening with margin and stays well below 'late'. For a 15-min
// target: 0.25→3.75min, 0.40→6min, 0.55→8.25min. Guards a barely-started session
// against an early or fluky arrival at a closure location.
const CLOSURE_MIN_ELAPSED_FRACTION = 0.40;

// THE ANCHORED-LOCATION WALL, in prose. Split out of buildAnchoredOutcomeDirective below and
// gated on the ROLE'S OWN enforce_from — the same instant the roster narrows in
// buildLocationConstraint — because the two halves being on different clocks is a defect the
// behavioural test caught. With the roster narrowing moved to enforce_from (0.0 for a
// stationary role) and these bullets left at ANCHORED_OUTCOME_FRACTION (0.70), a McCord
// session at minute six handed the model a one-id roster and NO guidance about how to honour
// it. What came back was a flat contradiction of the player's move — "The stairwell door is
// not here. The suite opens onto the sixth-floor corridor, not a stairwell" — which is true
// about the building and still the wrong answer: it argues with the player's picture of the
// place instead of putting something in their way. Enforcement and narration now open
// together, always.
//
// Independent of historical_record, unlike the outcome directive it used to live inside. The
// anchor is a fact about WHERE this character was, and it can be honoured whether or not a
// documented fate is authored. A role with an anchor and no record still gets a coherent
// scene; it simply gets no outcome framing.
//
// HONEST CEILING, unchanged: prompt-enforced, not engine-enforced. The narrowed roster is the
// mechanism; this is what stops the mechanism reading as a refusal.
export function buildAnchoredLocationDirective(state, scenario, locations = []) {
  const enforcing = resolveEnforcingAnchor(state, scenario, locations);
  if (!enforcing) return '';

  const { anchorId, anchorName } = enforcing;
  const name = state?.playerRoleName || 'This character';

  return [
    `⚑ THE SCENE IS ANCHORED — ${anchorName}. The record fixes ${name} to this place for what happens tonight, and the session does not leave it. The valid-location roster above already reflects this; these lines are how to HONOUR it in the prose.`,
    '- THE ATTEMPT IS ALWAYS REAL. If the player moves to leave, they move. Write them crossing the room, taking hold of the door, going for the stairs — in full, with their competence intact. Never skip the attempt, never have them decline it on their own, and never write them as having thought better of it.',
    '- RESIST IN THE FICTION, NEVER IN THE GEOGRAPHY. Do not tell the player the exit is not there, that the door does not exist, that they have misremembered the building, or that this room does not open the way they think. Never correct their picture of the place and never argue with the premise of their move — that is the game refusing them, and it reads as one. The exits are exactly where they believe they are.',
    `- WHAT STOPS THEM IS ON THE OTHER SIDE, OR IN THEIR HANDS. The obstacle is concrete, present, and arrives through the senses: voices coming up the stairwell, a torch beam swinging across the landing below, a door that is already open when it should be shut, someone standing in the frame, a radio going off in the corridor — or the thing they cannot walk out without, still unfinished on the desk behind them. Choose what this session has actually built toward, and make it physical.`,
    `- THEY END THE TURN HERE. However the attempt goes, the turn closes with ${name} still at ${anchorName}, and \`location\` is ${anchorId}. Being turned back is not a failed turn: it is the night closing, and it should read like pressure arriving, never like a wall the author put up.`,
  ].join('\n');
}

// When the anchored-outcome directive starts being injected, as a fraction of the session
// target. 0.70 sits inside 'late' (getArcPosition: late < 0.80) and ABOVE the defining
// moment's 0.6, so the fork is put to the player first and the inevitability pressure begins
// after it rather than on top of it. Below this, nothing is injected and a turn is
// byte-identical to what it was before.
const ANCHORED_OUTCOME_FRACTION = 0.70;

// Per-turn reinforcement that the PLAYER CHARACTER's documented outcome is arriving, injected
// only over the last stretch of an anchored session. This exists because the standing
// real-figure rule in the system prompt binds CONDUCT ("what may be depicted them doing") and
// says nothing about OUTCOME, and because a static rule stated once at the top of a long
// prompt is not what the model is weighing on turn fourteen. A McCord session ended with the
// escape SUCCEEDING — the danger passing, the player hidden and clear — which the epilogue
// then contradicted by reporting his arrest.
//
// GENERAL BY CONSTRUCTION — no per-character authoring. Two things are read, both already in
// the runtime bundle:
//   character_type === 'real'   on the player's own character record (the same marker
//                               buildPlayerRoleSection keys the conduct-bounds block on)
//   scenario.epilogue.character_fates[…].historical_record   for that same character id
// Returns '' the moment either is missing, so a fictional protagonist, a scenario with no
// epilogue data, or a role with no fate entry all behave exactly as before.
//
// IT BINDS THE OUTCOME, NOT THE ESCAPE. The distinction is load-bearing and it is why this
// does not say "escape attempts must fail": in this very scenario McCord's documented outcome
// is arrest and Baldwin's is that he was NOT among those arrested — he got clear, and that IS
// the record. A blanket escape-fails rule would falsify Baldwin as surely as the missing rule
// falsified McCord. What is enforced is that the scene moves toward the DOCUMENTED outcome and
// that attempts to reach a different one visibly fail, whichever direction that runs.
//
// HONEST CEILING: this is prompt-enforced, not engine-enforced. It reduces the dissonance; it
// cannot guarantee its absence. Nothing downstream reads or verifies the result.
export function buildAnchoredOutcomeDirective(state, scenario, characters = []) {
  const total   = scenario?.sessionTargetMinutes || 15;
  const elapsed = state?.elapsedMinutes ?? 0;
  if (elapsed < total * ANCHORED_OUTCOME_FRACTION) return '';

  const playerChar = (characters || []).find(c => c && c.id === state?.playerCharacterId) || null;
  if (playerChar?.character_type !== 'real') return '';

  const fate = (scenario?.epilogue?.character_fates || [])
    .find(f => f && f.character_id === state.playerCharacterId) || null;
  const record = typeof fate?.historical_record === 'string' ? fate.historical_record.trim() : '';
  if (!record) return '';

  const name = playerChar.name || state?.playerRoleName || 'This character';
  return [
    `⚑ DOCUMENTED OUTCOME — CLOSING IN. ${name} is a real person whose outcome on this night is on the record. The session is near its end, and that outcome is no longer something the player can steer away from. It is arriving.`,
    'THE RECORD:',
    record,
    'How to hold this, every turn from here:',
    '- The documented outcome ARRIVES. Whatever the player does with the remaining time, the scene moves toward what the record says happened, and the pressure of its approach is present in the prose — what is audible, what is visible, how little time is left.',
    `- An attempt to reach a DIFFERENT outcome — to escape, evade, hide, undo, or talk the moment away — may be made, and must VISIBLY FAIL in the fiction. Show the attempt, then show the concrete thing that defeats it: the sound that does not stop, the door that opens anyway, the person already standing there. Never narrate the danger passing, the player getting clear, or the threat turning out to be nothing — unless the record above says that is what happened to ${name}.`,
    '- Do NOT resolve the session into safety. It ends with the documented outcome bearing down or arriving, never with it averted.',
    `- This binds the OUTCOME ONLY, never the player's conduct on the way to it. What ${name} protects, what they say, what they refuse, and who they turn out to be in the last minutes is entirely the player's — that is the whole of what is still open, and it is where the drama is.`,
  ].join('\n');
}

// The closure block in force for the playing role: the role's own block if it set
// one (captured onto state.effectiveClosure by buildInitialState at session start),
// else the scenario-level default. Roles are NOT reachable at the evaluator call
// sites (mergeState / composeTurnPrompt have no roles array) — that is precisely why
// the role's block is resolved once upstream and carried on state.
export function resolveClosureBlock(state, scenario) {
  return state?.effectiveClosure ?? scenario?.closure ?? null;
}

// The defining-moment block in force for the playing role. Exact parallel of
// resolveClosureBlock above, and ungated for the same reason: returning a block is
// not acting on one. The `?? scenario.defining_moment` tail is load-bearing — a
// session created before this change has no effectiveDefiningMoment on its state,
// and the tail is what keeps those in-flight sessions resolving instead of crashing.
// Nothing reads this yet; the evaluator that consumes it arrives in Step 3.
export function resolveDefiningMomentBlock(state, scenario) {
  return state?.effectiveDefiningMoment ?? scenario?.defining_moment ?? null;
}

// STORY-BOUND FORKS — THE OPT-IN GATE. A fork that sets at_act (a number), at_beat (a beat
// id) or at_scene (a scene id, B3c) is bound to story position instead of the clock;
// everything Part A adds — loading the story arc into play, the beat roster in the turn
// prompt, beat tracking on state, the bound due-check — hangs off this one predicate. A block with neither is exactly today's
// clock-fraction fork, and a session playing one loads no arc, sees no beat prompt, and
// carries no beat state.
//
// fallback_at_elapsed_fraction on its own does NOT opt in: it is the fallback FOR a binding,
// and without one there is nothing to fall back from.
//
// Why this exists: the clock cannot tell the fork where the story is. Joan's relapse fork is
// written for 28 May, in her cell, and at_elapsed_fraction 0.75 put it to the player while
// the prose was still in the February public sessions.
export function isStoryBoundFork(block) {
  return (typeof block?.at_act === 'number' && Number.isFinite(block.at_act))
      || (typeof block?.at_beat === 'string' && block.at_beat.trim() !== '')
      || (typeof block?.at_scene === 'string' && block.at_scene.trim() !== '');
}

// REVIEWED GATE — a fork is put to a player only when a human has approved its block:
// reviewed === true, strictly. Fails CLOSED: a missing, undefined or non-boolean reviewed
// counts as not reviewed, so a hand-authored block that predates the review flag does not
// fire until someone ticks it. Read off the RESOLVED block (role's, else scenario-level), so
// one check covers both levels; the block is copied whole onto state at session start
// (StateManager effectiveDefiningMoment), so reviewed is there at runtime. Checked here and
// not by nulling effectiveDefiningMoment at session start: a null there falls through
// resolveDefiningMomentBlock to scenario.defining_moment, which would quietly swap an
// unreviewed role fork for a scenario-level one.
export function definingMomentReviewed(block) {
  return block?.reviewed === true;
}

// ARMING GATE — `reviewed` means only "a human signed the content off"; ticking it arms
// nothing. A fork is put to a player only when it is ALSO armed: fires_live === true,
// strictly, fail CLOSED (absent / false / non-boolean = not armed). Armed and unreviewed
// never fires either (the role save forces fires_live false on an unreviewed block,
// ScenarioRepository.savePlayerRole). Before this split, reviewed:false was the only way to
// keep a reviewed fork dormant (Monica, v64), and ticking a review silently armed a fork.
export function definingMomentArmed(block) {
  return block?.fires_live === true;
}

// Both gates at once: content signed off AND deliberately armed. Every site that decides
// whether a fork is in play reads this, never one half.
export function definingMomentLive(block) {
  return definingMomentReviewed(block) && definingMomentArmed(block);
}

// The gate as the engine reads it: the flag on AND the playing role's fork reviewed, armed
// and story-bound. With the flag off no fork is ever due, so beat tracking would be work with
// no reader; the same holds for an unreviewed or unarmed fork, which is never due.
export function storyBoundForkActive(state, scenario) {
  const block = resolveDefiningMomentBlock(state, scenario);
  return DEFINING_MOMENT_ENABLED && definingMomentLive(block) && isStoryBoundFork(block);
}

// When a story-bound fork fires if its beat/act is never reached, for a block that does not
// set fallback_at_elapsed_fraction. 0.85 sits inside 'final' (getArcPosition: final >= 0.80)
// and leaves a 30-minute session four and a half minutes — two or three turns — to answer
// the fork and close on it. Later risks the fork arriving on a turn the FINAL-TURN backstop
// already owns (buildDefiningMomentInstruction yields at remaining <= 0); earlier would cut
// into the stretch the binding exists to wait through.
export const FORK_FALLBACK_FRACTION_DEFAULT = 0.85;

// Whether a story-bound fork's binding has been met by the beats reached so far. at_beat
// wins when both are set. An at_beat that names no beat of the arc, or an arc that was not
// loaded, can never be met — the fork then waits for its fallback.
//
// at_scene (B3c) wins over both, and is read from the SCENE the session is in, not from
// beats: met once state.currentSceneId is that scene or a later one. A scene is entered on
// its predecessor's beat or on its budget (StateManager.advanceScene), so a story whose
// model never reports a beat still arrives — that is the point of binding to a scene. A
// scene the arc does not have, or a session that does not track scenes, never meets it; the
// fork then fires at its fallback, and on that turn the scene jumps to at_scene.
function sceneBindingReached(block, state, storyArc) {
  const scenes = arcScenes(storyArc);
  const target = scenes.findIndex(s => s.id === block.at_scene.trim());
  const cur    = typeof state?.currentSceneId === 'string' ? scenes.findIndex(s => s.id === state.currentSceneId) : -1;
  return target >= 0 && cur >= target;
}
function storyBindingReached(block, state, storyArc) {
  if (typeof block.at_scene === 'string' && block.at_scene.trim()) return sceneBindingReached(block, state, storyArc);
  const pos = storyPosition(state, storyArc);
  if (!pos) return false;
  const atBeat = typeof block.at_beat === 'string' ? block.at_beat.trim() : '';
  if (atBeat) {
    const target = arcBeats(storyArc).find(b => b.id === atBeat);
    return !!target && pos.index >= target.index;
  }
  return typeof block.at_act === 'number' && pos.actNumber >= block.at_act;
}

// Pure evaluation of the effective (per-role) closure transition against live state.
// Returns a serializable closure_state object. Never throws; never mutates.
// When the flag is off or no closure block is in force, returns
// { met:false, reason:'no_closure_block' } so nothing changes for existing scenarios.
export function evaluateClosure(state, scenario) {
  const block     = resolveClosureBlock(state, scenario);
  const principal = block?.principal_transition;
  if (!CLOSURE_BEATS_ENABLED || !principal) {
    return { met: false, reason: 'no_closure_block' };
  }

  // Phase 2: dependent_resolution evaluated here.
  // Read it if present, but do NOT gate on it in Phase 1. Threaded through dormant.
  const dependentResolution = block.dependent_resolution ?? null;

  if (principal.type === 'location_reached') {
    const locations  = Array.isArray(principal.locations) ? principal.locations : [];
    const atLocation = locations.includes(state?.location);

    // require_alive: session state has NO player-survival field (verified against
    // StateManager). The engine treats the player role as a documented survivor
    // (macro-history invariant), so "alive" resolves to true here — this clause is
    // currently STRUCTURAL and invents no state field. It is kept in the schema and
    // threaded through dormant (same as dependent_resolution): a future playable
    // committed-fate character will make it real, at which point a survival field is
    // added and read here. Do NOT strip this clause.
    const playerAlive = true;
    const aliveOk     = principal.require_alive === false || playerAlive;

    const met = atLocation && aliveOk;
    return {
      met,
      reason: met            ? 'principal_transition_met'
            : !atLocation    ? 'location_not_reached'
            :                  'require_alive_unsatisfied',
      transition_type:               'location_reached',
      location:                      state?.location ?? null,
      required_locations:            locations,
      require_alive:                 principal.require_alive !== false,
      dependent_resolution_present:  dependentResolution != null,
    };
  }

  if (principal.type === 'flag_set') {
    const flagName  = principal.flag;
    const flagValue = state?.flags?.[flagName] === true;
    const met       = !!flagName && flagValue;
    return {
      met,
      reason: !flagName ? 'flag_name_missing'
            : met       ? 'principal_transition_met'
            :             'flag_not_set',
      transition_type:               'flag_set',
      flag:                          flagName ?? null,
      flag_value:                    state?.flags?.[flagName] ?? null,
      closure_source:                state?.effectiveClosureSource ?? 'scenario',
      dependent_resolution_present:  dependentResolution != null,
    };
  }

  return {
    met: false,
    reason: 'unsupported_transition_type',
    transition_type: principal.type ?? null,
  };
}

// Pure evaluation of the effective (per-role) DEFINING MOMENT against live state.
// Deliberately a sibling of evaluateClosure, not a branch inside it: a role can carry
// both blocks at once (Trude inherits the scenario's location_reached closure AND
// defines her own decision_made defining moment), so they are two independent
// transitions on two independent flags and must not be collapsed into one evaluator.
// Returns a serializable object. Never throws; never mutates.
//
// READ CONTRACT for state.decisions (the writer arrives with the fork-selection step):
//   state.decisions[momentId] = optionId            // canonical: the chosen option id
//   state.decisions[momentId] = { option_id: ... }  // also read, for a richer record
// Absent key / undefined / null all mean "no decision recorded yet". A recorded id
// that is not one of the block's options is NOT met — it means the writer produced
// something the block never offered, and that must surface as its own reason rather
// than silently counting as a decision.
export function evaluateDefiningMoment(state, scenario) {
  const block     = resolveDefiningMomentBlock(state, scenario);
  const principal = block?.principal_transition;
  if (!DEFINING_MOMENT_ENABLED || !principal) {
    return { met: false, reason: 'no_defining_moment_block' };
  }

  if (principal.type === 'decision_made') {
    const momentId = principal.moment;
    const recorded = momentId ? state?.decisions?.[momentId] : undefined;
    const chosenId = typeof recorded === 'string' ? recorded : (recorded?.option_id ?? null);
    const optionIds = Array.isArray(block.options) ? block.options.map(o => o?.id) : [];
    const known     = chosenId != null && optionIds.includes(chosenId);
    const met       = !!momentId && known;
    // The AUTHORED TEXT OF THE CHOSEN OPTION, carried alongside the ids — never instead
    // of them. The ids remain the contract (what is recorded, matched, logged); readers
    // of this object were left paraphrasing snake_case ('lead_out') into English and
    // inventing the dilemma's wording in the process. Only the CHOSEN option's text is
    // exposed: the roads not taken are not prose any reader of this object should render.
    //
    // block.setup is deliberately NOT exposed, and must not be added back. It is 600-odd
    // characters of vivid second-person prose written for the turn that PUTS the choice;
    // a downstream writer handed that alongside a 60–100 word budget echoes its specific
    // imagery instead of composing its own. Knowing WHAT was chosen is the requirement;
    // the pressure it was chosen under is already carried by the closing prose and the
    // session summary those writers receive by other routes.
    //
    // Attached ONLY when met. Every other case — no decision recorded, an unknown
    // option id, the flag off, no block at all — returns exactly the object it returned
    // before, key for key, so nothing downstream of a decision-less session can move.
    const chosenOption = known ? block.options.find(o => o?.id === chosenId) : null;
    const authored     = met
      ? { decision_text: typeof chosenOption?.text === 'string' ? chosenOption.text : null }
      : {};
    return {
      met,
      reason: !momentId        ? 'moment_id_missing'
            : chosenId == null ? 'decision_not_made'
            : met              ? 'decision_made'
            :                    'decision_option_unknown',
      transition_type:        'decision_made',
      moment:                 momentId ?? null,
      decision:               chosenId,
      ...authored,
      available_options:      optionIds,
      defining_moment_source: state?.effectiveDefiningMomentSource ?? 'scenario',
    };
  }

  return {
    met: false,
    reason: 'unsupported_transition_type',
    transition_type: principal.type ?? null,
  };
}

// The AUTHORED DEBRIEF for the option the player chose — the "Your Session" text, verbatim,
// when the chosen option carries one (options[].debrief, optional). Returns the trimmed text,
// or null whenever there is nothing authored to use: no decision recorded (met false — which
// also covers the flag off), an option with no debrief, or an empty one. null means the
// session block is model-written exactly as before; a block with no debrief on any option
// (Joan's, every generated fork) therefore never reaches the authored path.
//
// Deliberately NOT exposed through evaluateDefiningMoment: that object is JSON'd whole into
// the epilogue prompts, and the record block must not receive a page of session prose.
//
// DEBRIEF VARIANTS (options[].debrief_variants, optional). An option may carry debriefs keyed
// on a flag — [{ when: { flag, equals }, debrief }] — tried in order; the first whose flag
// matches wins, and the plain `debrief` is the fallback. The flag is read through
// forkFlagValue: the value FROZEN when the fork was put (so the debrief reads the same fact the
// player saw narrated), else the live flag. Without `state` no variant can be judged and the
// plain debrief is returned. An option with no variants returns exactly what it always did.
export function authoredForkDebrief(block, definingState, state = null) {
  if (definingState?.met !== true || !Array.isArray(block?.options)) return null;
  const chosen = block.options.find(o => o?.id === definingState.decision);
  if (state && Array.isArray(chosen?.debrief_variants)) {
    for (const v of chosen.debrief_variants) {
      const flag = typeof v?.when?.flag === 'string' ? v.when.flag.trim() : '';
      const text = typeof v?.debrief === 'string' ? v.debrief.trim() : '';
      if (!flag || typeof v.when.equals !== 'boolean' || !text) continue;
      if (forkFlagValue(state, block, flag) === v.when.equals) return text;
    }
  }
  const text   = typeof chosen?.debrief === 'string' ? chosen.debrief.trim() : '';
  return text || null;
}

// ── FORK BRANCH FLAG ──────────────────────────────────────────────────────────
// A fork whose setup depends on something the player did or did not bring about (Cantigny:
// whether Hartney's correction reached the dugout) names that fact as a FLAG on the block:
//
//   branch_flag: { flag, set_when, narrate_if_true, narrate_if_false }
//
//   set_when          what has to actually happen on the page for the flag to go true; before
//                     the fork, every turn carries a directive to emit it (buildForkBranchFlagDirective)
//   narrate_if_*      the branch the fork turn narrates; the ENGINE picks it from the flag, so
//                     the model never judges for itself which world the player is in
//
// The flag's value is FROZEN when the fork is put (forkBranchSnapshot → state.forkFlags) and
// copied onto the decision record (StateManager.recordDefiningDecision), so the debrief
// variant chosen at the end reads the same value the fork turn narrated — a later flag change
// cannot move it. A block without branch_flag and without debrief_variants freezes nothing.
export function forkBranchFlag(block) {
  const b = block?.branch_flag;
  const s = v => (typeof v === 'string' ? v.trim() : '');
  if (!b || typeof b !== 'object' || !s(b.flag)) return null;
  return { flag: s(b.flag), set_when: s(b.set_when), narrate_if_true: s(b.narrate_if_true), narrate_if_false: s(b.narrate_if_false) };
}

// Every flag the block reads at the end of the session: its branch flag and each variant's
// `when.flag`. These — and only these — are frozen when the fork is put.
export function forkFrozenFlagNames(block) {
  const names = new Set();
  const branch = forkBranchFlag(block);
  if (branch) names.add(branch.flag);
  for (const o of Array.isArray(block?.options) ? block.options : []) {
    for (const v of Array.isArray(o?.debrief_variants) ? o.debrief_variants : []) {
      if (typeof v?.when?.flag === 'string' && v.when.flag.trim()) names.add(v.when.flag.trim());
    }
  }
  return [...names];
}

// The frozen values, read off the state the fork turn is composed from: { flag: boolean }.
// null when the block reads no flag. The ONE reader both the fork turn's narration
// (buildDefiningMomentInstruction) and the freeze (gameRouter) go through, so they agree.
export function forkBranchSnapshot(state, block) {
  const names = forkFrozenFlagNames(block);
  if (!names.length) return null;
  return Object.fromEntries(names.map(n => [n, state?.flags?.[n] === true]));
}

// A flag's value for the debrief: frozen on the decision record, else frozen at presentation
// (a fork put but not yet answered), else live.
export function forkFlagValue(state, block, flag) {
  const moment = block?.principal_transition?.moment;
  const rec    = moment ? state?.decisions?.[moment] : null;
  const frozen = rec && typeof rec === 'object' && rec.flags && typeof rec.flags === 'object' ? rec.flags
               : state?.forkFlags && typeof state.forkFlags === 'object' ? state.forkFlags : null;
  if (frozen && Object.prototype.hasOwnProperty.call(frozen, flag)) return frozen[flag] === true;
  return state?.flags?.[flag] === true;
}

// TWO-BLOCK "YOUR SESSION" (opt-in per fork): debrief_with_recap: true puts the player's own
// model-written lead-up recap first and the authored debrief after it as the capstone. Off —
// absent or anything but true — the authored debrief alone is the block, as before.
export function forkDebriefWithRecap(block) {
  return block?.debrief_with_recap === true;
}

// Whether a met closure transition should DRIVE/PERMIT the close *right now*:
// met AND past the elapsed floor. Single source of truth shared by the injection
// (buildClosingInstruction) and the arc-guard exception (gameRouter), so closure
// semantics can't drift between "engine drives close" and "engine permits close".
export function closureShouldClose(state, scenario) {
  const closure = evaluateClosure(state, scenario);
  if (!closure.met) return false;
  const total   = scenario?.sessionTargetMinutes || 15;
  const elapsed = state?.elapsedMinutes ?? 0;
  return elapsed >= total * CLOSURE_MIN_ELAPSED_FRACTION;
}

// Whether the defining moment should be PRESENTED to the player *this turn*. Sibling
// of closureShouldClose above, and it reads the elapsed fraction from the same source:
// state.elapsedMinutes over scenario.sessionTargetMinutes. (getArcPosition computes
// the same fraction from the other end — total minus remaining, over total — but every
// fraction THRESHOLD in this file goes through elapsedMinutes, so this one does too.)
//
// The latch, not "no decision recorded", is what prevents re-presentation. A player
// shown the fork who answers with something else leaves the decision unrecorded, and
// on the next turn the elapsed check is still satisfied — so a decision-only guard
// would put the same fork up again every turn until they happened to pick one.
// definingMomentPresented is read here and set by whatever presents the fork
// (Step 5/6); on a session predating it the field is undefined, hence falsy, and this
// predicate behaves exactly as if the latch were not there.
//
// Returns false rather than guessing whenever the block is unusable: no
// at_elapsed_fraction to compare against, or no moment id to record a decision under
// (a fork whose choice can never be recorded would be due forever).
//
// STORY-BOUND (isStoryBoundFork): the fork waits for story position instead of the clock —
// due once at_beat has been reached (or any beat after it: the story is past it), or, with
// no at_beat, once act at_act has begun (a beat of that act or a later one has been
// reached). The act is the STORY act from reached beats, never state.act: that is the
// clock's act, capped at 3, and would put a Joan fork back on the clock it is escaping.
// If the binding is never met, the fork fires anyway at fallback_at_elapsed_fraction
// (default FORK_FALLBACK_FRACTION_DEFAULT) so no session ends without its defining moment.
// at_elapsed_fraction is not read for a bound fork. storyArc is the arc loaded for it
// (loadForkStoryArc); without one the binding cannot be met and only the fallback fires.
//
// A fork with neither at_act nor at_beat takes the clock path below, unchanged.
export function definingMomentDue(state, scenario, storyArc = null) {
  const block = resolveDefiningMomentBlock(state, scenario);
  if (!DEFINING_MOMENT_ENABLED || !block) return false;
  if (!definingMomentLive(block)) return false;       // REVIEWED + ARMED GATE — fail closed
  if (state?.definingMomentPresented) return false;

  const momentId = block.principal_transition?.moment;
  if (!momentId) return false;
  if (state?.decisions?.[momentId] != null) return false;

  if (isStoryBoundFork(block)) {
    if (storyBindingReached(block, state, storyArc)) return true;
    const fb = typeof block.fallback_at_elapsed_fraction === 'number' && Number.isFinite(block.fallback_at_elapsed_fraction)
      ? block.fallback_at_elapsed_fraction : FORK_FALLBACK_FRACTION_DEFAULT;
    const total = scenario?.sessionTargetMinutes || 15;
    return (state?.elapsedMinutes ?? 0) >= total * fb;
  }

  const fraction = block.at_elapsed_fraction;
  if (typeof fraction !== 'number') return false;
  const total   = scenario?.sessionTargetMinutes || 15;
  const elapsed = state?.elapsedMinutes ?? 0;
  return elapsed >= total * fraction;
}

// WHY the fork is or is not due — for the transcript diagnostics (ForkDiagnostics.js), never
// for timing. `due` IS definingMomentDue's verdict on the same inputs; everything else explains
// it: whether the binding was met, where the fallback sits, how far the story has got, and
// whether the fork was already put or answered. `via` says which rule made it due: 'binding',
// 'fallback' (a bound fork whose binding was not met) or 'clock' (an unbound fork).
export function forkTimingStatus(state, scenario, storyArc = null) {
  const block    = resolveDefiningMomentBlock(state, scenario);
  const due      = definingMomentDue(state, scenario, storyArc);
  const bound    = isStoryBoundFork(block);
  const total    = scenario?.sessionTargetMinutes || 15;
  const fbSet    = typeof block?.fallback_at_elapsed_fraction === 'number' && Number.isFinite(block.fallback_at_elapsed_fraction);
  const fb       = fbSet ? block.fallback_at_elapsed_fraction : FORK_FALLBACK_FRACTION_DEFAULT;
  const met      = bound && storyBindingReached(block, state, storyArc);
  const momentId = block?.principal_transition?.moment ?? null;
  const decided  = momentId ? state?.decisions?.[momentId] : null;
  const pos      = storyPosition(state, storyArc);
  return {
    due,
    via:              !due ? null : bound ? (met ? 'binding' : 'fallback') : 'clock',
    bound,
    at_act:           bound && typeof block.at_act === 'number' ? block.at_act : null,
    at_beat:          bound && typeof block.at_beat === 'string' && block.at_beat.trim() ? block.at_beat.trim() : null,
    at_scene:         bound && typeof block.at_scene === 'string' && block.at_scene.trim() ? block.at_scene.trim() : null,
    bindingMet:       met,
    fallbackFraction: bound ? fb : null,
    fallbackDefault:  bound ? !fbSet : null,
    fallbackMinutes:  bound ? total * fb : null,
    totalMinutes:     total,
    elapsed:          state?.elapsedMinutes ?? 0,
    storyAct:         pos ? pos.actNumber : null,
    furthestBeat:     pos ? pos.id : null,
    presented:        !!state?.definingMomentPresented,
    decision:         decided == null ? null : (typeof decided === 'string' ? decided : (decided.option_id ?? null)),
  };
}

export function checkEndingReadiness(state, scenario) {
  const closure = evaluateClosure(state, scenario);
  return {
    readyForClimax: (state.remainingMinutes ?? 0) <= 5,
    turnsAtZero:    state.turnsAtZero || 0,
    closureMet:     closure.met,
  };
}

function buildClosingInstruction(state, scenario, storyArc = null) {
  const remaining   = state.remainingMinutes ?? 0;
  const turnsAtZero = state.turnsAtZero || 0;

  // (1) Absolute backstop — time exhausted. FINAL-TURN always wins; the closure
  //     branch below can never reach this block, so it never overrides the hard
  //     time backstop.
  if (remaining <= 0) {
    if (turnsAtZero >= 1) {
      return '⚠️ FINAL TURN (REQUIRED): The session must end now. Write one last physical moment — a sensation, a sound, the weight of what is still unresolved. Do not resolve the historical situation. Do not evaluate success or failure. Do not introduce anything new. End in the middle of the moment. You MUST set isEnding to true in your response. The session cannot continue past this turn.';
    }
    return '⚠️ FINAL TURN: Write one last moment — a physical sensation, a sound, an unresolved weight. Do not resolve the historical situation. Do not evaluate success or failure. End in the middle of the moment. You MUST set isEnding to true in your response.';
  }

  // (1.5) Defining moment outranks the two branches below. The fork DRIVES toward the
  //       ending; it does not coincide with it, so a turn that puts the choice to the
  //       player must not also be told to close the scene. Returning '' here is what
  //       makes the two instructions mutually exclusive — buildDefiningMomentInstruction
  //       renders on this turn instead. Deliberately BELOW the remaining<=0 backstop:
  //       FINAL TURN still always wins, and the fork yields to it rather than holding
  //       a session open past its end. A no-op while DEFINING_MOMENT_ENABLED is off,
  //       since definingMomentDue is false throughout.
  if (definingMomentDue(state, scenario, storyArc)) return '';

  // (2) Beat-aware close — the player has reached the arc-resolving transition and
  //     is past the elapsed floor. Ranks ABOVE the soft <=5 land, BELOW the <=0
  //     backstop above. Uses the LIVE check (not the closureFired latch) so this
  //     instruction stops being injected once the model has actually closed.
  //     closureShouldClose folds in the flag, the met check, and the elapsed floor;
  //     a below-floor arrival falls through to normal time logic.
  if (closureShouldClose(state, scenario)) {
    return 'The player has reached the point at which this arc resolves. Bring the scene to a close now: one final grounded physical moment, then set isEnding to true. Do not introduce new characters, new locations, or new dramatic threads. Do not evaluate success or failure.';
  }

  // (3) Soft time-based land.
  if (remaining <= 5) {
    return 'The session is approaching its final moments. Begin drawing the current scene toward a natural resting point. Do not introduce new characters, new locations, or new dramatic threads. The existing tension carries the scene.';
  }
  return '';
}

// The prose-side instruction for the turn the fork is put to the player. Mirrors
// buildClosingInstruction: returns '' when it does not apply, and the '' lands in a
// template slot, so a normal turn is byte-identical to what it was before.
//
// Ranked BELOW the remaining<=0 backstop and ABOVE both closing branches — the same
// order buildClosingInstruction now enforces from its side. The two can never both
// render: at remaining<=0 this returns '' and FINAL TURN wins; otherwise, when the
// fork is due, buildClosingInstruction returns '' and this one renders.
//
// This sets up the choice ONLY. It renders no options — Step 6 presents them — and it
// forbids the model from resolving what it has just made unavoidable.
export function buildDefiningMomentInstruction(state, scenario, storyArc = null) {
  if ((state?.remainingMinutes ?? 0) <= 0) return '';
  if (!definingMomentDue(state, scenario, storyArc)) return '';
  const block = resolveDefiningMomentBlock(state, scenario);
  const setup = typeof block?.setup === 'string' ? block.setup.trim() : '';
  // Branch flag: the engine, not the model, says which world this turn is in — read from the
  // same snapshot gameRouter freezes onto state when it puts the fork.
  const branch     = forkBranchFlag(block);
  const branchVal  = branch ? forkBranchSnapshot(state, block)?.[branch.flag] === true : null;
  const branchText = branch ? (branchVal ? branch.narrate_if_true : branch.narrate_if_false) : '';
  return [
    '⚑ DEFINING MOMENT (THIS TURN): Bring the scene to the choice this character has been carrying, and stop at it.',
    setup
      ? `The authored shape of this moment — narrate INTO it. Do not reproduce it verbatim, do not contradict it, do not add a resolution it does not have:\n${setup}`
      : '',
    branchText
      ? `WHAT HAS HAPPENED (engine state, settled — this overrides any "if … / if not …" in the shape above; narrate this branch and no other):\n${branchText}`
      : '',
    'Escalate what is already in the room to its peak: what the fire, the people present, and the passing time are each doing to make this unavoidable NOW. The last line of your narrative must leave the decision standing open — end at the threshold, mid-pressure.',
    'You MUST NOT resolve it. Do not narrate the player character choosing, moving on the choice, speaking the decision, or having already decided. Do not describe what follows from any option. Do not have an NPC decide for them. The choice belongs to the player.',
    'Emit no choices this turn — the options for this moment are presented separately. Do not set isEnding.',
  ].filter(Boolean).join('\n');
}

// Standing per-turn directive that HOLDS a recorded defining-moment decision. Once the
// player has answered the fork, every later turn (the answer turn included, and the final
// turn) carries the chosen option's authored text, so the narration plays the character
// as having made that choice instead of drifting back to whatever the role guidance leans
// toward — and the authored debrief, written per option, matches the scene the player read.
// Returns '' unless a decision is recorded and known (evaluateDefiningMoment met, which is
// also false while DEFINING_MOMENT_ENABLED is off): a session with no fork, or a fork not
// yet answered, composes a byte-identical prompt. Mutually exclusive with
// buildDefiningMomentInstruction — a recorded decision makes the fork no longer due.
//
// CHOICES. The hold alone did not stop the model OFFERING the other course back: in live runs 2
// of 3 choices after a compliance decision walked it back ("write her words into the draft").
// So the directive also names the courses NOT taken — each by its short label, or its text when
// the option has none — and forbids any choice that leads toward them. This is the one place the
// roads not taken are rendered: as a list of what NOT to offer, on decided turns only.
//
// AUTHORED OUTCOME (options[].outcome, opt-in). What choosing the option DOES, written by a human:
// on the ANSWER turn (the decision record's turn is this turn) the narration MUST show it happen;
// on every later turn it is settled fact nothing reverses. Without it the model decided the
// consequence itself, and could contradict the authored debrief (Cantigny: Beaumont citing the
// 40-minute written process instead of granting the emergency suspension).
//
// CLAUSE BAN (opt-in, same trigger). When the chosen option carries outcome or excludes_in_choices,
// the CHOICES rule also forbids a not-chosen course inside ANY part of a choice — a second step,
// a fallback, a conditional, a "prepare to" ("Wait for Beaumont… and fire lift three"). The engine
// backstop for the same rule is filterExcludedChoices (gameRouter, after the model returns).
//
// A chosen option with neither field composes exactly the directive it composed before.
export function forkOptionOutcome(option) {
  return typeof option?.outcome === 'string' ? option.outcome.trim() : '';
}
export function forkOptionOptsIn(option) {
  return !!forkOptionOutcome(option)
    || (Array.isArray(option?.excludes_in_choices) && option.excludes_in_choices.some(p => typeof p === 'string' && p.trim()));
}
// Whether THIS turn is the one the decision was recorded on (recordDefiningDecision stamps the
// record with state.turnCount at the start of the answer turn). A bare-string record carries no
// turn and is never the answer turn.
function isDecisionAnswerTurn(state, momentId) {
  const rec = momentId ? state?.decisions?.[momentId] : null;
  return !!rec && typeof rec === 'object' && typeof rec.turn === 'number' && rec.turn === (state?.turnCount ?? 0);
}

// EXCLUDED CHOICES (options[].excludes_in_choices, opt-in) — the engine backstop for the clause
// ban. After a decision, any choice the model offers that contains a phrase authored on a NOT-chosen
// option is dropped (gameRouter, after the model returns). Matching is on normalized text: lower
// case, punctuation to spaces, the numbers 1–10 spelled out ("lift 3" = "lift three"), whole words.
// Authored per option, never derived from labels: live forks share vocabulary across options
// (Baldwin's three are all "key it"), and a label-derived filter would drop legitimate next steps.
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
export function normalizeChoiceText(s) {
  return ' ' + String(s ?? '').toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(10|[0-9])\b/g, d => NUMBER_WORDS[Number(d)])
    .replace(/\s+/g, ' ').trim() + ' ';
}
// The phrases to exclude once `chosenId` is decided: every NOT-chosen option's excludes_in_choices.
// [] when nothing is authored, so a fork without the field is never filtered.
export function forkChoiceExclusions(block, chosenId) {
  const out = [];
  for (const o of Array.isArray(block?.options) ? block.options : []) {
    if (!o || o.id === chosenId || !Array.isArray(o.excludes_in_choices)) continue;
    for (const p of o.excludes_in_choices) if (typeof p === 'string' && p.trim()) out.push(p.trim());
  }
  return out;
}
// { kept, dropped: [{ choice, phrase }] }. Non-string choices pass through untouched.
export function filterExcludedChoices(choices, phrases) {
  const list = Array.isArray(choices) ? choices : [];
  const norm = (phrases || []).map(p => ({ phrase: p, n: normalizeChoiceText(p) })).filter(p => p.n.trim());
  const kept = [], dropped = [];
  for (const c of list) {
    const hit = typeof c === 'string' ? norm.find(p => normalizeChoiceText(c).includes(p.n)) : null;
    if (hit) dropped.push({ choice: c, phrase: hit.phrase }); else kept.push(c);
  }
  return { kept, dropped };
}
// The exclusions in force for THIS turn's choices: the decision recorded on `state` (the state the
// prompt was composed from) and the phrases of the options not chosen. [] for every session without
// a recorded decision or without authored phrases.
export function decidedChoiceExclusions(state, scenario) {
  const dm = evaluateDefiningMoment(state, scenario);
  if (!dm.met) return [];
  return forkChoiceExclusions(resolveDefiningMomentBlock(state, scenario), dm.decision);
}

// ── REVERSAL GUARD (typed input) ─────────────────────────────────────────────────────────────
// The choice filter only shapes BUTTONS. A player can still TYPE the course they did not choose
// ("the green rocket's up — fire lift three now"), and a standing rule in the decision-hold block
// lost that contest about half the time: the player's command sits right beside the narration
// request. So when the input itself asks for a not-chosen course — matched against the same
// excludes_in_choices phrases as the filter — a targeted directive is placed RIGHT AFTER the
// player's input in the prompt, and gameRouter checks that turn's narration for the reversal
// (findNarrationReversal) and retries once. Opt-in exactly as the filter: no phrases → never fires.
// Never on the answer turn: its input IS the chosen option.
export function matchReversalInput(state, scenario, playerInput) {
  if (typeof playerInput !== 'string' || !playerInput.trim()) return null;
  const phrases = decidedChoiceExclusions(state, scenario);
  if (!phrases.length) return null;
  const dm = evaluateDefiningMoment(state, scenario);
  if (isDecisionAnswerTurn(state, dm.moment)) return null;
  const hit = filterExcludedChoices([playerInput], phrases).dropped[0];
  return hit ? { phrase: hit.phrase, phrases } : null;
}
export function buildReversalGuardDirective(state, scenario, playerInput) {
  const m = matchReversalInput(state, scenario, playerInput);
  if (!m) return '';
  const dm      = evaluateDefiningMoment(state, scenario);
  const block   = resolveDefiningMomentBlock(state, scenario);
  const outcome = forkOptionOutcome((block?.options || []).find(o => o?.id === dm.decision));
  return [
    `⚑ THE PLAYER IS TRYING TO UNDO THE DECISION: this input asks for a course the player did NOT choose ("${m.phrase}"). The decision already made stands and cannot be reversed this session.`,
    `The decision: ${dm.decision_text}`,
    ...(outcome ? [`What stands: ${outcome}`] : []),
    'Narrate the attempt meeting the decision: the order is not carried out — not partly, not late, not in secret. Nothing the player claims (a signal, a rocket, a runner, a restored line) appears unless it is already on the page. Nothing that follows from the course not taken happens. Show the character\'s attempt and the world holding.',
  ].join('\n');
}
// Narration-side patterns for the same phrases: the phrase itself, plus its verb-object inversion,
// since an imperative ("fire lift three") is narrated as a statement ("lift three fires", "lift
// four fired"): object, at most one word, then the verb's -s / -ed form. Course-specific by
// construction — a bare "fires" never matches, so a held barrage firing at the wire is not a hit.
function verbForms(v) {
  return v.endsWith('e') ? [v + 's', v + 'd'] : [v + 's', v + 'ed'];
}
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export function narrationReversalPatterns(phrases) {
  const out = [];
  for (const p of phrases || []) {
    const n = normalizeChoiceText(p).trim();
    if (!n) continue;
    out.push({ phrase: p, re: new RegExp(' ' + escRe(n) + ' ') });
    const t = n.split(' ');
    if (t.length >= 2) {
      const obj = t.slice(1).join(' ');
      out.push({ phrase: p, re: new RegExp(' ' + escRe(obj) + ' (?:[a-z]+ )?(?:' + verbForms(t[0]).map(escRe).join('|') + ') ') });
    }
  }
  return out;
}
// { phrase, text } for the first reversal found in the turn's prose (narrative + spoken lines), else null.
export function findNarrationReversal(output, phrases) {
  const prose = [output?.sensory_opening, output?.narrative, ...(output?.npcMoments || []).map(m => m?.text)]
    .filter(s => typeof s === 'string').join(' ');
  const norm = normalizeChoiceText(prose);
  for (const { phrase, re } of narrationReversalPatterns(phrases)) {
    const m = norm.match(re);
    if (m) return { phrase, text: m[0].trim() };
  }
  return null;
}

export function buildDecisionHoldDirective(state, scenario) {
  const dm   = evaluateDefiningMoment(state, scenario);
  const text = dm.met && typeof dm.decision_text === 'string' ? dm.decision_text.trim() : '';
  if (!text) return '';
  const block   = resolveDefiningMomentBlock(state, scenario);
  const chosen  = (block?.options || []).find(o => o?.id === dm.decision) || null;
  const outcome = forkOptionOutcome(chosen);
  const optsIn  = forkOptionOptsIn(chosen);
  const notDone = (block?.options || [])
    .filter(o => o && o.id !== dm.decision)
    .map(o => (typeof o.label === 'string' && o.label.trim()) || (typeof o.text === 'string' && o.text.trim()) || '')
    .filter(Boolean);
  const outcomeLines = !outcome ? []
    : isDecisionAnswerTurn(state, dm.moment) ? [
      '⚑ WHAT YOUR CHOICE DOES (THIS TURN — REQUIRED): this turn\'s narration MUST show the following happen, now, on the page:',
      outcome,
      'This overrides every character\'s stated disposition, duty, procedure or reluctance in the role and character notes: no one present refuses it, delays it, defers it, argues it down or reverses it. Narrate it as written, then what it immediately brings.',
    ] : [
      '⚑ WHAT THE CHOICE DID (SETTLED — this has happened):',
      outcome,
      'Nothing in this turn or any later turn reverses, revokes, undoes or re-opens it, and no character walks it back. Narrate what follows from it.',
    ];
  return [
    `⚑ DECISION MADE: The player chose: ${text}`,
    'Play the character as having chosen this — never narrate them acting against it, and do not offer choices that would undo it.',
    'This choice overrides the role description: where the role\'s stated duty, disposition or choice guidance assumes a different course, the course the player chose is the one this character now takes, in this turn\'s narration and every turn after.',
    ...outcomeLines,
    'CHOICES: every choice you offer must be a way of carrying out this course or of facing what follows from it. Offer none that takes it back, reverses it, softens it, makes up for it, or does the other thing anyway — not partly, not in secret, not in a note, a draft or a margin, not "just this once", not later.',
    ...(optsIn ? [
      'The choice is made and already acted on: every choice you offer is a next step INSIDE it. No choice may contain a course the player did not pick in ANY part of it — not as a second step ("… and then …"), not as a fallback ("if that fails, …"), not as a conditional ("if he refuses, …"), and not as getting ready for it ("prepare to …", "stand by to …").',
    ] : []),
    ...(notDone.length ? [
      'The courses the player did NOT choose — offer no choice that leads toward any of them:',
      ...notDone.map(t => `- ${t}`),
    ] : []),
  ].join('\n');
}

// Standing per-turn directive that DRIVES the closure flag for the PLAYING ROLE.
// Returns '' unless the effective closure is a flag_set transition and the feature
// flag is on — a no-op for every other scenario/role and when CLOSURE_BEATS_ENABLED
// is off. Injected every turn (NOT via the closing path) because the flag must be
// settable before closure can detect it. Takes state so it sees the per-role block.
export function buildClosureFlagDirective(state, scenario) {
  const principal = resolveClosureBlock(state, scenario)?.principal_transition;
  if (!CLOSURE_BEATS_ENABLED || principal?.type !== 'flag_set' || !principal.flag) return '';
  const when = principal.flag_trigger
    ? `When ${principal.flag_trigger}, `
    : 'When the moment this arc resolves on is reached, ';
  return `⚑ CLOSURE FLAG: ${when}you MUST emit stateChanges: { flags: { "${principal.flag}": true } } in that turn's response. Set it the instant it becomes true and never unset it.`;
}

// Standing per-turn directive that DRIVES a fork's branch flag (forkBranchFlag) BEFORE the fork:
// the turn the authored set_when actually happens, the model emits the flag. Sibling of
// buildClosureFlagDirective. '' unless the flag is on, the fork is live, it carries a branch_flag
// with a set_when, and the fork is still ahead (not due, not put, not answered) with the flag not
// yet true — once the fork is due the value is frozen and nothing after it can matter. Every
// block without branch_flag composes a byte-identical prompt.
export function buildForkBranchFlagDirective(state, scenario, storyArc = null) {
  if (!DEFINING_MOMENT_ENABLED) return '';
  const block  = resolveDefiningMomentBlock(state, scenario);
  const branch = forkBranchFlag(block);
  if (!branch?.set_when || !definingMomentLive(block)) return '';
  if (state?.definingMomentPresented) return '';
  const momentId = block.principal_transition?.moment;
  if (momentId && state?.decisions?.[momentId] != null) return '';
  if (state?.flags?.[branch.flag] === true) return '';
  if (definingMomentDue(state, scenario, storyArc)) return '';
  return `⚑ STORY FLAG: The turn ${branch.set_when}, you MUST emit stateChanges: { flags: { "${branch.flag}": true } } in that turn's response. Only when it actually happens on the page in that turn — not when it is attempted, sent for, hoped for or still under way. Set it once and never unset it.`;
}

// The story arc's beats flattened into story order, each carrying the act it sits in. Only
// beats with an id are included: the id is what the model reports and what at_beat names, so
// a beat without one can be neither reached nor bound to. Shared by the story-position
// directive, the beat recorder (StateManager.recordReachedBeats) and the bound due-check.
export function arcBeats(storyArc) {
  const out = [];
  for (const act of (Array.isArray(storyArc?.acts) ? storyArc.acts : [])) {
    for (const beat of (Array.isArray(act?.beats) ? act.beats : [])) {
      const id = typeof beat?.id === 'string' ? beat.id.trim() : '';
      if (!id) continue;
      out.push({
        id,
        description: typeof beat.description === 'string' ? beat.description.trim() : '',
        actNumber:   act.actNumber,
        actTitle:    act.title || act.name || '',
        index:       out.length,
      });
    }
  }
  return out;
}

// SCENES (Part B). An act's optional scenes[] (B1 data), flattened into story order, each
// carrying its act. B2a tracks which one the player is in (StateManager.advanceScene); nothing
// renders a scene to the player yet. An arc with no scenes yields [] — the gate every scene
// behaviour keys on, so a scenario without scenes composes exactly what it composed before.
export function arcScenes(storyArc) {
  const out = [];
  for (const act of (Array.isArray(storyArc?.acts) ? storyArc.acts : [])) {
    for (const scene of (Array.isArray(act?.scenes) ? act.scenes : [])) {
      if (!scene || typeof scene.id !== 'string' || !scene.id) continue;
      out.push({ ...scene, actNumber: act.actNumber, index: out.length });
    }
  }
  return out;
}
export function arcHasScenes(storyArc) { return arcScenes(storyArc).length > 0; }

// The furthest point the story has reached: the reached beat latest in arc order, or null.
// Beats are reported by the model and can arrive out of order or with gaps (a beat that
// happens off-screen may never be reported), so position is the MAX, not the last reported.
export function storyPosition(state, storyArc) {
  const reached = new Set(Array.isArray(state?.reachedBeats) ? state.reachedBeats : []);
  let furthest = null;
  for (const b of arcBeats(storyArc)) if (reached.has(b.id)) furthest = b;
  return furthest;
}

// SCENE PACING (B3b) — each scene's budget_minutes, measured from sceneEnteredAt. One reading
// shared by the prompt (the nudge), StateManager.advanceScene (the budget backstop) and the
// DIAG, so the three can never disagree about where a scene stands. null unless the session
// tracks scenes (state.currentSceneId) and its current scene is a scene of the arc.
//
// The nudge fires on the scene's LAST turn: when what is left of its budget is one turn or
// less (the scenario's timePerTurnDefault, else mergeState's backstop of 3). Joan's scenes are
// 3–5 minutes at 2 minutes a turn — two or three turns each — so one turn of warning is the
// whole margin there is: two turns would nudge every turn of a 3- or 4-minute scene, which is
// not pacing, it is pushing. Only while the scene's own ending beat is unreported; a scene
// with no ends_on_beat, or no budget, is never nudged. The last scene is nudged like any other
// (its beat is where the arc's last scene turns), though it never advances.
export function scenePacingStatus(state, scenario, storyArc) {
  if (typeof state?.currentSceneId !== 'string') return null;
  const scenes = arcScenes(storyArc);
  const scene  = scenes.find(s => s.id === state.currentSceneId);
  if (!scene) return null;
  const budget  = typeof scene.budget_minutes === 'number' && Number.isFinite(scene.budget_minutes) && scene.budget_minutes > 0 ? scene.budget_minutes : null;
  const tpt     = scenario?.systems?.timePerTurnDefault;
  const turnMin = typeof tpt === 'number' && Number.isFinite(tpt) && tpt > 0 ? tpt : 3;
  const now     = state.elapsedMinutes ?? 0;
  const entered = typeof state.sceneEnteredAt === 'number' && Number.isFinite(state.sceneEnteredAt) ? state.sceneEnteredAt : now;
  const inScene = Math.max(0, now - entered);
  const beats   = arcBeats(storyArc);
  const reached = new Set(Array.isArray(state.reachedBeats) ? state.reachedBeats : []);
  const target  = typeof scene.ends_on_beat === 'string' ? beats.find(b => b.id === scene.ends_on_beat) || null : null;
  const beatDone = !!target && reached.has(target.id);
  const remaining = budget === null ? null : budget - inScene;
  const nudge   = !!target && !beatDone && remaining !== null && remaining <= turnMin;
  let between = [];
  if (nudge) {
    const furthest = storyPosition(state, storyArc);
    between = beats.filter(b => b.index > (furthest ? furthest.index : -1) && b.index < target.index && !reached.has(b.id));
  }
  return {
    scene, budget, inScene, remaining, turnMin, target, beatDone, nudge, between,
    last: scenes[scenes.length - 1]?.id === scene.id,
    exhausted: budget !== null && inScene >= budget,
    // MINIMUM SCENE TIME (B2b-MODEL): a reported beat may end the scene only once less than
    // half a turn of its budget is left — so a scene runs about its budget even when the model
    // plays its ending beat on the turn it arrives. "One turn early" would not do: Joan's turns
    // are 2 minutes and her scenes 3–4, so one turn early is the whole scene, and the re-test
    // showed exactly that — every scene one turn long, the arc spent by 17 minutes, then a loop.
    beatMayEnd: budget === null || budget - inScene < turnMin / 2,
    turns:   budget === null ? null : Math.max(1, Math.ceil(budget / turnMin)),
    turnNo:  budget === null ? null : Math.min(Math.max(1, Math.ceil(budget / turnMin)), Math.floor(inScene / turnMin) + 1),
  };
}

// SCENE FRAMING (B2b-MODEL). The scene a session is in has to reach the model: with scene state
// stripped from the prompt (B2a) the bookkeeping moved on while the narration stayed where it
// was, and a later turn crammed several scenes to catch up. This puts the current scene's date
// and place into every scene-session prompt, and — on the first turn of a new scene — the move
// itself and its authored bridge, so the narrative changes scene WITH the bookkeeping.
//
// Where a role is during a scene: its role_locations entry, else the scene's location_id. The
// engine holds the session there for the whole scene (StateManager.holdSceneLocation), so the
// framing, the location block, the NPC list and the clues all describe the same place.
export function sceneLocationId(scene, roleId) {
  const own = roleId && scene?.role_locations && typeof scene.role_locations[roleId] === 'string' ? scene.role_locations[roleId] : '';
  return own || (typeof scene?.location_id === 'string' && scene.location_id ? scene.location_id : null);
}

// The framing for THIS turn, or null for a session that does not track scenes. `entered` is the
// first turn of a scene the session moved into at the end of the previous turn (sceneEnteredTurn,
// stamped by advanceScene with the turn count the next turn starts from). The bridge is withheld
// when the fork is put this turn or the scene was reached by the fork's jump: the fork's setup IS
// the transition then (Joan's relapse setup and the scene_28_may bridge tell the same thing), and
// giving both would hand the player the transition twice.
export function sceneFraming(state, scenario, storyArc, locations = []) {
  if (typeof state?.currentSceneId !== 'string') return null;
  const scene = arcScenes(storyArc).find(s => s.id === state.currentSceneId);
  if (!scene) return null;
  const locId   = sceneLocationId(scene, state.playerRoleId);
  const loc     = (locations || []).find(l => l.id === locId);
  const place   = loc?.name || locId || '';
  const date    = [scene.date_label, scene.time_label].filter(s => typeof s === 'string' && s.trim()).join(', ');
  const entered = typeof state.sceneEnteredTurn === 'number' && state.sceneEnteredTurn === (state.turnCount ?? 0);
  const last    = Array.isArray(state.sceneAdvances) ? state.sceneAdvances[state.sceneAdvances.length - 1] : null;
  const byFork  = entered && last?.to === scene.id && last?.via === 'fork';
  const forkNow = definingMomentDue(state, scenario, storyArc);
  const transition = entered && !byFork && !forkNow && typeof scene.bridge === 'string' ? scene.bridge.trim() : '';
  return { scene, locId, place, date, entered, byFork, forkNow, transition, pace: scenePacingStatus(state, scenario, storyArc) };
}

// What the PLAYER is shown of the scene (B2b-PLAYER): output.scene, or null for a session that
// does not track scenes. Computed from the same state the prompt is composed from, so it names
// the scene the narration plays in — not the one the end-of-turn state may already have moved
// to. The bridge rides along exactly when the prompt handed it to the model (sceneFraming's
// transition: a scene's first turn, never the fork turn or a fork jump) and never on the
// opening, whose prompt carries no scene directive.
export function scenePresentation(state, scenario, storyArc, locations = [], { opening = false } = {}) {
  const f = sceneFraming(state, scenario, storyArc, locations);
  if (!f) return null;
  const out = { id: f.scene.id, date: f.date, place: f.place, location_id: f.locId };
  if (!opening && f.transition) out.bridge = f.transition;
  return out;
}

// The directive as composed into a turn prompt — '' for a session that does not track scenes.
export function sceneFramingDirective(state, scenario, storyArc, locations = []) {
  const f = sceneFraming(state, scenario, storyArc, locations);
  return f ? buildSceneFramingDirective(f) : '';
}

function buildSceneFramingDirective(f) {
  const where = [f.date, f.place].filter(Boolean).join(' — ');
  const lines = [];
  if (f.entered && !f.byFork && f.transition) {
    // The player sees the bridge as the lead paragraph directly above this turn's narration
    // (B2b-PLAYER), so the narration continues from it rather than retelling it.
    lines.push(`⚑ SCENE CHANGE: Since the last turn the story has moved on — it is now ${where}. The player has ALREADY READ the transition below: it is shown to them directly above this turn's narration, and it has told them the time that has passed, the move, and the new place. CONTINUE from where it leaves off. Open on something NEW in this scene — the immediate action, the first exchange or question, a concrete detail of the place in this moment. Do NOT restate, paraphrase or summarise the transition: no recap of the time elapsed, the move, or where the player now is. The player's last action belongs to the scene just left; resolve it in a line at most, or let the move overtake it.`);
    lines.push(`The transition the player has just read (continue from it; do not repeat it, contradict it, or add to what it says has happened):\n${f.transition}`);
  } else if (f.entered && !f.byFork) {
    lines.push(`⚑ SCENE CHANGE: Since the last turn the story has moved on — it is now ${where}. Open this turn by carrying the player there: the move in time and place comes first, then the turn plays out in the new scene. The player's last action belongs to the scene just left; resolve it in a line at most, or let the move overtake it.`);
    if (f.forkNow) lines.push('The defining moment below is the transition: let it carry the player into this scene.');
  }
  lines.push(`⚑ SCENE: ${where}. This turn takes place here, on this date. Narrate this scene — do not drift back into an earlier one, and do not reach ahead to a later date.`);
  // The scene's length and where this turn sits in it, so the model FILLS the scene rather than
  // playing its ending beat on arrival (the minimum scene time, scenePacingStatus.beatMayEnd).
  const p = f.pace;
  if (p?.turns && p.target && !f.forkNow) {
    if (p.beatDone) lines.push(`- This scene's ending beat (${p.target.id}) has happened. Let the scene play out its remaining time in this place — its aftermath, the people in it — and do not move on to the next scene's events.`);
    else if (p.turnNo >= p.turns) lines.push(`- This is the scene's last turn: its ending beat (${p.target.id}) belongs here.`);
    else lines.push(`- This scene runs about ${p.turns} turns; this is turn ${p.turnNo}. Its ending beat (${p.target.id}) belongs on its LAST turn, not on the turn the story arrives: fill the turns before it with the scene itself — the people in it, what is asked and answered, the pressure building toward that beat.`);
  }
  return lines.join('\n');
}

function buildScenePacingLine(p) {
  const { target, between } = p;
  const path = between.length
    ? `Move through ${between.map(b => b.id).join(', ')}, in that order, and reach ${target.id}`
    : `Bring the story to ${target.id}`;
  return [
    `⚑ SCENE PACING: This part of the story has run its length. It should now be reaching ACT ${target.actNumber}${target.actTitle ? ` — ${target.actTitle}` : ''}, beat ${target.id} — move toward it.`,
    `- ${path} in this turn if it can honestly happen now: escalate what is already in motion so the beat arrives, rather than opening anything new. Do not skip a beat, do not narrate one out of order, and report each as it happens.`,
  ].join('\n');
}

const STORY_BEAT_LIST_CHARS = 220;

// PACING — how many turns before a bound fork's fallback the story starts being pushed toward
// the bound act/beat. The Watergate/McCord play-test showed why this exists: beats reported
// reliably across all four acts, but the story was still in Act 3 at 25.5 minutes, so the
// fallback put the fork — and its Act 4 setup dragged the narration into Act 4 in one turn.
// The fallback did its job; the story just never got there on its own.
//
// Three turns: one turn cannot honestly carry the story across several beats (that is the jump
// the nudge exists to prevent), and starting much earlier would compress the whole arc rather
// than its last stretch. Measured in the scenario's own turn length (timePerTurnDefault, or
// mergeState's backstop of 3), so a 30-minute, 2-minutes-a-turn session with the default 0.85
// fallback starts nudging at 25.5 − 3×2 = 19.5 minutes.
export const PACING_NUDGE_TURNS = 3;

// The beat a bound fork is waiting for: its at_beat, or the first beat of its at_act (or of
// the first act after it, if that act has no beats). null when neither names a beat of the arc
// — and null for an at_scene fork, which is paced by its scenes' budgets (scenePacingStatus).
function bindingTargetBeat(block, beats) {
  if (typeof block?.at_scene === 'string' && block.at_scene.trim()) return null;
  const atBeat = typeof block?.at_beat === 'string' ? block.at_beat.trim() : '';
  if (atBeat) return beats.find(b => b.id === atBeat) || null;
  return typeof block?.at_act === 'number' ? (beats.find(b => b.actNumber >= block.at_act) || null) : null;
}

// Whether the story should be nudged toward a bound fork's target THIS turn, and toward what.
// null unless: the fork is story-bound, not yet put or answered, not due this turn, its binding
// is not yet met, its target is a beat of the arc, and the clock is inside the nudge window.
// Shared by buildStoryPositionDirective (which renders it) and the transcript diagnostics.
// A session that tracks scenes is paced by its scenes instead (scenePacingStatus, B3b): its
// budgets carry the story to the fork's scene, and two nudges would point the model at two
// different beats.
export function storyPacingNudge(state, scenario, storyArc) {
  if (typeof state?.currentSceneId === 'string') return null;
  const block = resolveDefiningMomentBlock(state, scenario);
  if (!storyArc || !definingMomentLive(block) || !isStoryBoundFork(block) || state?.definingMomentPresented) return null;
  const momentId = block.principal_transition?.moment;
  if (!momentId || state?.decisions?.[momentId] != null) return null;
  if (definingMomentDue(state, scenario, storyArc) || storyBindingReached(block, state, storyArc)) return null;

  const beats  = arcBeats(storyArc);
  const target = bindingTargetBeat(block, beats);
  if (!target) return null;

  const total    = scenario?.sessionTargetMinutes || 15;
  const fb       = typeof block.fallback_at_elapsed_fraction === 'number' && Number.isFinite(block.fallback_at_elapsed_fraction)
    ? block.fallback_at_elapsed_fraction : FORK_FALLBACK_FRACTION_DEFAULT;
  const tpt      = scenario?.systems?.timePerTurnDefault;
  const turnMin  = typeof tpt === 'number' && Number.isFinite(tpt) && tpt > 0 ? tpt : 3;
  const fbMin    = total * fb;
  const startMin = Math.max(0, fbMin - PACING_NUDGE_TURNS * turnMin);
  const elapsed  = state?.elapsedMinutes ?? 0;
  if (elapsed < startMin) return null;

  const reached  = new Set(Array.isArray(state?.reachedBeats) ? state.reachedBeats : []);
  const furthest = storyPosition(state, storyArc);
  const between  = beats.filter(b => b.index > (furthest ? furthest.index : -1) && b.index < target.index && !reached.has(b.id));
  return {
    target,
    between,
    turnsLeft: Math.max(1, Math.ceil((fbMin - elapsed) / turnMin)),
    startMinutes: startMin,
    fallbackMinutes: fbMin,
  };
}

function buildPacingNudgeLine(nudge) {
  const { target, between, turnsLeft } = nudge;
  const where = `ACT ${target.actNumber}${target.actTitle ? ` — ${target.actTitle}` : ''}, beat ${target.id}`;
  const path  = between.length
    ? `Move through ${between.map(b => b.id).join(', ')}, in that order, and reach ${target.id}`
    : `Bring the story to ${target.id}`;
  return [
    `⚑ PACING: The story is running behind its arc. It should now be reaching ${where} — move toward it. About ${turnsLeft} turn${turnsLeft === 1 ? '' : 's'} remain${turnsLeft === 1 ? 's' : ''} before this session's defining moment must be put to the player without it.`,
    `- ${path} within those turns: escalate what is already in motion so the next beat arrives now, not later. Do not skip a beat, do not narrate one out of order, and report each as it happens.`,
  ].join('\n');
}

// Standing per-turn directive for a STORY-BOUND fork — the closure-flag pattern above applied
// to story position. The roster tells the model where the story is (every beat, in order,
// with the ones already reached ticked and the next one given in full); the MUST line has it
// report each beat as it happens, the way buildClosureFlagDirective has it set a flag; and
// StateManager.recordReachedBeats reads the report back onto state.reachedBeats, the way
// evaluateClosure reads the flag.
//
// Returns '' unless an arc with beats was loaded AND the session needs beat reports: its fork
// is story-bound (Part A), or the arc carries scenes (B2a — scenes advance on reported beats,
// so a scene scenario needs the roster whatever its roles' forks are). Every other session
// composes the prompt it composed before. The pacing nudge below stays fork-only
// (storyPacingNudge requires a bound fork). It is rendered into the CLOSURE_FLAG_DIRECTIVE
// slot beside the closure line rather than into a new template slot, because an empty new
// slot would still leave a blank line in every prompt.
export function buildStoryPositionDirective(state, scenario, storyArc) {
  if (!storyArc || !(storyBoundForkActive(state, scenario) || arcHasScenes(storyArc))) return '';
  const beats = arcBeats(storyArc);
  if (!beats.length) return '';

  const reached  = new Set(Array.isArray(state?.reachedBeats) ? state.reachedBeats : []);
  const furthest = storyPosition(state, storyArc);
  const next     = beats.find(b => b.index > (furthest ? furthest.index : -1) && !reached.has(b.id)) || null;
  const clip     = t => (t.length > STORY_BEAT_LIST_CHARS ? `${t.slice(0, STORY_BEAT_LIST_CHARS).trimEnd()}…` : t);

  const lines = ['⚑ STORY POSITION: This session follows an authored arc. Its beats, in story order ([x] = has happened):'];
  let act = null;
  for (const b of beats) {
    if (b.actNumber !== act) {
      act = b.actNumber;
      lines.push(`ACT ${b.actNumber}${b.actTitle ? ` — ${b.actTitle}` : ''}`);
    }
    lines.push(`  [${reached.has(b.id) ? 'x' : ' '}] ${b.id} — ${clip(b.description)}`);
  }
  lines.push(next
    ? `NEXT BEAT (${next.id}): ${next.description}`
    : 'Every beat of the arc has happened.');
  lines.push(
    '- The story moves through these beats in order. Play toward the next beat; do not narrate a later beat as happening before the earlier ones have.',
    '- When a beat HAPPENS — in the scene, or the player learns that it has happened — you MUST emit stateChanges: { beats_reached: ["<beat_id>"] } in that turn\'s response, using the id exactly as listed. Report each beat once. Never report a beat that has not happened.',
  );
  // The pacing nudge (storyPacingNudge) — only inside the window before a bound fork's
  // fallback, and only while its binding is still unmet. A scene session gets the per-scene
  // nudge instead (never both): beat ids only, no scene id — what the narrator is told about
  // scenes is B2b's to decide.
  const nudge = storyPacingNudge(state, scenario, storyArc);
  if (nudge) lines.push(buildPacingNudgeLine(nudge));
  const scenePace = scenePacingStatus(state, scenario, storyArc);
  if (scenePace?.nudge) lines.push(buildScenePacingLine(scenePace));
  return lines.join('\n');
}

export function composeTurnPrompt(state, playerInput, { scenario, characters, locations, clues, playerRoles = [], storyArc = null, storyClock = null }) {
  const location      = getLocationById(state.location, locations);
  const relevantChars = getRelevantCharacters(state, location, characters, locations);
  const charRoutes    = buildCharacterRoutes(characters, locations, state.playerCharacterId);
  const endingSignals = checkEndingReadiness(state, scenario);

  const refContext    = buildReferenceContext(playerInput, state, locations);
  const resolvedInput = refContext ? `${playerInput}\n${refContext}` : playerInput;

  // Replace raw minute count with period-appropriate time language, and withhold the
  // resolved blocks from the serialized state. effectiveDefiningMoment carries authored
  // prose and the fork's three answers; left in, the model reads them from turn 1 and the
  // player cannot arrive at the moment fresh. It reaches the model ONLY through
  // buildDefiningMomentInstruction, on the turn the fork is due. effectiveClosure goes
  // with it for symmetry — the model is driven by buildClosureFlagDirective, never by
  // this JSON, and every closure evaluation reads the real state object, not the prompt.
  // Both remain on the live state; only the copy handed to the model loses them.
  // effectiveAnchoredLocation and its Source join them for the same reason: the model is
  // driven by buildLocationConstraint's roster and the directive's bullets, never by this
  // JSON, and leaving a raw `{ location_id, reviewed, rationale }` in the state block would
  // put an authoring note (and the word "reviewed") in front of the narrator. Stripping
  // them also keeps the promise this change was built on — a role with no anchor composes a
  // turn byte-identical to the one it composed before.
  // reachedBeats (story-bound forks only) goes too: buildStoryPositionDirective already renders
  // it as the ticked roster, and a session without it has no such key to strip.
  // currentSceneId / sceneAdvances / sceneEnteredAt / sceneEnteredTurn (scene scenarios) are
  // engine bookkeeping: the narrator is told the scene by buildSceneFramingDirective (date,
  // place, bridge) and never sees a raw scene id in the state block.
  // graceActive / graceUsed (SessionTermination.js) are termination bookkeeping: the model paces
  // to the target and is told to close by FINAL TURN, and must never see that a grace turn exists.
  const {
    remainingMinutes, effectiveClosure, effectiveDefiningMoment,
    effectiveAnchoredLocation, effectiveAnchoredLocationSource,
    reachedBeats, currentSceneId, sceneAdvances, sceneEnteredAt, sceneEnteredTurn,
    graceActive, graceUsed,
    // presentNpcs is rendered by name in buildPresenceBlock; raw ids in the state block add nothing.
    presentNpcs,
    // STORY CLOCK bookkeeping (StoryClock.js) — the display label and the last narrated time.
    // The narrator is told the time by the ⚑ STORY CLOCK directive; absent on every other session.
    storyClock: _storyClockLabel, storyClockLast,
    // forkFlags: the branch-flag values frozen when the fork was put — bookkeeping for the
    // debrief; the fork turn is told its branch by buildDefiningMomentInstruction.
    forkFlags: _forkFlags,
    // READING LEVELS (ReadingLevel.js): reaches the model only as the directive appended at the
    // end of the prompt, never as a bare key. Absent on every default session.
    readingLevel: _readingLevel,
    ...stateRest
  } = state;
  // A clock session (gameData.storyClock, built by the router only when STORY_CLOCK_ENABLED and
  // the arc carries story_clock) replaces the 1:1 start+elapsed time with the clock's reading.
  const promptState = {
    ...stateRest,
    timeOfNight: storyClock?.timeLabel ?? timeToPeriodString(remainingMinutes, scenario.sessionTargetMinutes, scenario.sessionStartTime || null),
  };

  const composed = turnTemplate
    .replace('{{PLAYER_ROLE_SECTION}}',   buildPlayerRoleSection(state, characters, playerRoles))
    .replace('{{STATE_JSON}}',             JSON.stringify(promptState))
    .replace('{{LOCATION_JSON}}',          JSON.stringify(slimLocation(location)))
    .replace('{{NPC_JSON}}',               JSON.stringify(relevantChars))
    .replace('{{NPC_ROUTES_JSON}}',        JSON.stringify(charRoutes))
    .replace('{{ENDING_SIGNALS_JSON}}',    JSON.stringify(endingSignals))
    .replace('{{LOCATION_CONSTRAINT}}',    buildLocationConstraint(state, locations, scenario))
    .replace('{{VERIFIED_FACTS}}',          buildVerifiedFactsBlock(state))
    .replace('{{OBJECT_STATE}}',           buildObjectStateBlock(state))
    .replace('{{RESOLVED_THREADS}}',       buildResolvedThreadsBlock(state))
    .replace('{{NPC_INTRO_INSTRUCTION}}',  [
      buildPresenceBlock(state, characters),
      buildNpcIntroInstruction(state, location, characters, playerInput),
      buildPossessionNote(state, characters, playerInput),
    ].filter(Boolean).join('\n\n'))
    .replace('{{NARRATIVE_STYLE}}',        state.narrativeStyle || 'focused')
    .replace('{{SENSORY_OPENING_CHECK}}',  buildSensoryOpeningCheck(scenario.sensory_opening))
    .replace('{{CLOSURE_FLAG_DIRECTIVE}}', [
      storyClock?.directive,
      buildClosureFlagDirective(state, scenario),
      buildForkBranchFlagDirective(state, scenario, storyArc),
      buildStoryPositionDirective(state, scenario, storyArc),
      sceneFramingDirective(state, scenario, storyArc, locations),
    ].filter(Boolean).join('\n\n'))
    .replace('{{ANCHORED_OUTCOME_DIRECTIVE}}', [
      buildAnchoredLocationDirective(state, scenario, locations),
      buildAnchoredOutcomeDirective(state, scenario, characters),
    ].filter(Boolean).join('\n\n'))
    .replace('{{DEFINING_MOMENT_INSTRUCTION}}', [
      buildDefiningMomentInstruction(state, scenario, storyArc),
      buildDecisionHoldDirective(state, scenario),
    ].filter(Boolean).join('\n\n'))
    .replace('{{CLOSING_INSTRUCTION}}',    buildClosingInstruction(state, scenario, storyArc))
    // The reversal guard sits RIGHT AFTER the input it answers ('' on every other turn).
    .replace('{{PLAYER_INPUT}}',           () => [resolvedInput, buildReversalGuardDirective(state, scenario, playerInput)].filter(Boolean).join('\n\n'));

  // READING LEVEL — the last thing in the prompt, and only when READING_LEVELS_ENABLED is on and
  // the session carries a valid level. Default/enthusiast/flag off: '' and the prompt is returned
  // exactly as composed above.
  const levelDirective = readingLevelTurnDirective(state);
  return levelDirective ? `${composed}\n\n${levelDirective}` : composed;
}
