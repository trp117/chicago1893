import { Router } from 'express';
import { Langfuse } from 'langfuse';
import { randomUUID } from 'crypto';
import { appendFile, mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import {
  buildSystemPrompt as buildSystemPromptLegacy,
  composeTurnPrompt,
  checkEndingReadiness,
  evaluateClosure,
  evaluateDefiningMoment,
  definingMomentDue,
  resolveDefiningMomentBlock,
  authoredForkDebrief,
  forkDebriefWithRecap,
  forkBranchSnapshot,
  closureShouldClose,
  prepareForTts,
  getClueById,
  getArcPosition,
  scenePresentation,
  arcBeats,
  storyPosition,
  definingMomentLive,
  isStoryBoundFork,
  DEFINING_MOMENT_ENABLED,
  FORK_FALLBACK_FRACTION_DEFAULT,
  decidedChoiceExclusions,
  filterExcludedChoices,
  matchReversalInput,
  findNarrationReversal,
} from '../services/PromptComposer.js';
import { mergeState, buildInitialState, recordDefiningDecision, loadStoryArc, initSceneState, advanceScene, recordReachedBeats, holdSceneLocation } from '../services/StateManager.js';
import { loadClockArc, storyClockTurn, storyMinutesAt, formatStoryTime, readStoryClock, forkPinMinutes, forkHoldMinute, sessionMinuteAt } from '../services/StoryClock.js';
import { forkDiagTurnLine, forkDiagSummaryLines, stripForkDiagnostics, forkDiagActive, DIAG_PREFIX } from '../services/ForkDiagnostics.js';
import { grantGrace, closeGraceTurn, graceDiagLine } from '../services/SessionTermination.js';
import { looksLikeJsonReply, salvageNarrative, unnestNarrative } from '../services/NarrativeSalvage.js';
import { stripUnverifiedDeep, stripUnverifiedFromJson, withUnverifiedStripped } from '../services/UnverifiedTag.js';
import { characterLabel, attachSpeakerNames, relabelHistory, relabelPlayerVoice } from '../services/SpeakerNames.js';
import { buildSystemPrompt as buildSystemPromptFromData } from '../promptBuilder.js';
import { SchemaValidator } from '../services/SchemaValidator.js';
import { assembleBibliography } from '../services/Bibliography.js';
import * as appData from '../data.js';
import { AnchorTracker } from '../services/AnchorTracker.js';
import { makeIsAllowedScenario, makeIsVisibleRole } from './demoMode.js';
import { checkInputSafety, MINOR_SELF_STATEMENT_NOTE } from '../services/InputSafetyGate.js';
import { isInvented, KIND_PHRASE, compositeNoteText } from '../services/CompositeNote.js';
import { createBudget, createDailyCap, createRateLimiter, DEMO_LIMIT_COPY } from './demoLimits.js';
import { normalizeReadingLevel, readingLevelClosingDirective, coldOpenCut } from '../services/ReadingLevel.js';
import { fingerprintScenarioData, buildColdOpenState, seedColdOpenStoryTracking, coldOpenHistorySeed, coldOpenTranscriptHeader, coldOpenIntroDisplay } from './coldOpen.js';

// DEMO_MODE spend metering. Every paid Claude call on the play path hands its usage block to
// reportUsage. In prod the sink is null and reportUsage does nothing; createGameRouter points
// it at the demo budget only when demoMode is on.
let usageSink = null;
function reportUsage(model, usage) {
  if (!usageSink || !usage) return;
  try { usageSink(model, usage); } catch (e) { console.error('[DEMO BUDGET] record failed:', e.message); }
}

// In-memory stores — non-serializable, lost on server restart (acceptable)
const anchorTrackers       = new Map(); // sessionId -> AnchorTracker
const anchorViolationNotes = new Map(); // sessionId -> string

// ID of the primary scenario backed by the flat data/ files
const PRIMARY_SCENARIO_ID = appData.getScenario().id;

// characters is the scenario roster, threaded through so the system prompt can state it
// as a CLOSED SET (buildApprovedCharactersBlock). Both branches receive it: the primary
// scenario builds its own roster block from data.getNPCs(), and the legacy path from the
// repository records passed in here. Defaulted to [] so a caller that omits it composes
// exactly the prompt it composed before.
function selectSystemPrompt(scenarioId, sessionId, scenario, locations, characters = []) {
  if (scenarioId === PRIMARY_SCENARIO_ID) {
    return buildSystemPromptFromData(sessionId);
  }
  return buildSystemPromptLegacy(scenario, locations, characters);
}

const _dir = dirname(fileURLToPath(import.meta.url));
const TRANSCRIPTS_DIR = join(_dir, '../data/transcripts');
mkdir(TRANSCRIPTS_DIR, { recursive: true }).catch(() => {});

const ANTHROPIC_URL    = 'https://api.anthropic.com/v1/messages';
const MODEL            = 'claude-sonnet-4-6';
const MAX_HISTORY_MSGS = 8;

// When true, only character_fates with verified:true are passed to the epilogue LLM.
// Default OFF — existing fates have not been human-verified yet. Flip on after the review pass.
const STRICT_FATE_VERIFICATION = process.env.STRICT_FATE_VERIFICATION === 'true';

const langfuse = (process.env.LANGFUSE_SECRET_KEY && process.env.LANGFUSE_PUBLIC_KEY)
  ? new Langfuse({
      secretKey: process.env.LANGFUSE_SECRET_KEY,
      publicKey:  process.env.LANGFUSE_PUBLIC_KEY,
      baseUrl:    process.env.LANGFUSE_BASE_URL,
    })
  : null;

['SIGTERM', 'SIGINT'].forEach(sig =>
  process.on(sig, () => langfuse?.shutdownAsync().finally(() => process.exit(0)))
);

// ── Data helpers ───────────────────────────────────────────────────────────────

// `state` is passed only by /turn, where the playing role's fork is known. The story arc is
// attached ONLY when that fork is story-bound or the arc carries scenes (loadStoryArc); every
// other session gets exactly the five keys it always got. /start attaches it itself, once the role is resolved.
async function getScenarioData(repos, scenarioId, { state = null } = {}) {
  const scenario = await repos.scenarios.findById(scenarioId);
  if (!scenario) throw new Error(`Scenario "${scenarioId}" not found.`);
  const playerRoles = repos.scenarios.findPlayerRoles(scenarioId);
  const characters  = repos.characters.findAll().filter(c => (c.scenarioIds || []).includes(scenarioId));
  const locations   = repos.locations.findByScenario(scenarioId);
  const clues       = repos.clues.findByScenario(scenarioId);
  const data        = { scenario, playerRoles, characters, locations, clues };
  const storyArc    = state ? loadStoryArc(repos, scenario, state) : null;
  if (storyArc) data.storyArc = storyArc;
  return data;
}

// STORY CLOCK fork hold: the session minute a PENDING fork comes due on its own — a story-bound
// fork's fallback, an unbound fork's at_elapsed_fraction — or NaN when no live fork is pending
// (flag off, unreviewed/unarmed, already put, already answered). Read only on clock sessions.
function pendingForkDueMinute(state, scenario) {
  const block = resolveDefiningMomentBlock(state, scenario);
  if (!DEFINING_MOMENT_ENABLED || !block || !definingMomentLive(block) || state?.definingMomentPresented) return NaN;
  const momentId = block.principal_transition?.moment;
  if (!momentId || state?.decisions?.[momentId] != null) return NaN;
  const total = scenario?.sessionTargetMinutes || 15;
  if (isStoryBoundFork(block)) {
    const fb = typeof block.fallback_at_elapsed_fraction === 'number' && Number.isFinite(block.fallback_at_elapsed_fraction) ? block.fallback_at_elapsed_fraction : FORK_FALLBACK_FRACTION_DEFAULT;
    return total * fb;
  }
  return typeof block.at_elapsed_fraction === 'number' ? total * block.at_elapsed_fraction : NaN;
}

// DEMO_COLD_OPEN: the fingerprint of the content a baked opening was produced from — read the
// same way the router reads it (through the [UNVERIFIED] strip), arc resolved from the baked
// state. Used by server.js (stale check) and scripts/cold-open-bake.mjs (stamping a bake).
export async function coldOpenFingerprintFor(contentRepos, scenarioId, roleId, bakedState) {
  const data = await getScenarioData(withUnverifiedStripped(contentRepos), scenarioId, { state: bakedState });
  const role = data.playerRoles.find(r => r.id === roleId);
  if (!role) throw new Error(`Role "${roleId}" not found in "${scenarioId}".`);
  return fingerprintScenarioData({ ...data, role });
}

// ── JSON extraction ────────────────────────────────────────────────────────────

function extractJson(raw) {
  const trimmed = (raw || '').trim();
  try { return JSON.parse(trimmed); } catch {}
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenced?.[1]) { try { return JSON.parse(fenced[1].trim()); } catch {} }
  const first = trimmed.indexOf('{'), last = trimmed.lastIndexOf('}');
  if (first !== -1 && last > first) return JSON.parse(trimmed.slice(first, last + 1));
  throw new Error('No valid JSON found in model response.');
}

// ── NPC state updater ─────────────────────────────────────────────────────────

function applyNpcUpdates(npcStates, npcUpdates) {
  if (!npcUpdates || !npcStates) return npcStates;
  const updated = { ...npcStates };
  for (const [id, u] of Object.entries(npcUpdates)) {
    if (!updated[id]) continue;
    const s = { ...updated[id] };
    if (u.trust_delta != null)          s.trust_level = Math.max(0, Math.min(10, (s.trust_level ?? 5) + u.trust_delta));
    if (Array.isArray(u.knows_add) && u.knows_add.length) s.knows = [...(s.knows || []), ...u.knows_add];
    if (u.aggression_mode != null)      s.aggression_mode = u.aggression_mode;
    if (u.last_interaction != null)     s.last_interaction = u.last_interaction;
    updated[id] = s;
  }
  return updated;
}

// ── Identity split validator ───────────────────────────────────────────────────

function validateSceneOutput(narrative, state) {
  if (!Array.isArray(state.playerAliases) || state.playerAliases.length === 0) {
    return { valid: true };
  }

  const namesToCheck = [
    state.playerRealName,
    state.playerCoverName,
    ...state.playerAliases.map(a => a.name),
  ].filter((n, i, arr) => n && arr.indexOf(n) === i);

  const npcPatterns = [
    /\b(NAME)\s+(stands|sits|moves|says|speaks|turns|looks|watches|steps|walks|runs|enters|leaves|crosses|approaches|appears|emerges|arrives)/i,
    /\b(NAME)\s*:\s*\S/i,
    /\bnear\s+(NAME)\b/i,
    /\bbeside\s+(NAME)\b/i,
    /\btoward\s+(NAME)\b/i,
    /\b(NAME)\s+is\s+(a|the)\b/i,
  ];

  for (const name of namesToCheck) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const pattern of npcPatterns) {
      const specific = new RegExp(pattern.source.replace('NAME', escaped), pattern.flags);
      if (specific.test(narrative)) {
        return { valid: false, reason: `"${name}" appears to be written as an NPC rather than the player` };
      }
    }
  }

  return { valid: true };
}

// ── Player attribution fixer ───────────────────────────────────────────────────

function fixPlayerAttribution(text) {
  return text.replace(/(?:^|\n)You:\s*(".*?")/gm, (match, quote) => {
    return `\n${quote}`;
  });
}

// ── Character ID leak fixer ────────────────────────────────────────────────────

function fixCharacterIdLeaks(text, characters) {
  const idPattern = /char_[a-z_]+:/gi;
  if (!idPattern.test(text)) return text;

  console.warn('[SCENE VALIDATOR] Character ID leak detected in narrative — auto-fixing');
  let fixed = text;
  for (const char of characters) {
    if (!char.id) continue;
    const idRegex = new RegExp(char.id + ':', 'gi');
    if (idRegex.test(fixed)) {
      console.warn(`[SCENE VALIDATOR] Replacing "${char.id}:" with "${char.name}:"`);
      fixed = fixed.replace(idRegex, char.name + ':');
    }
  }
  return fixed;
}

// ── Retry signal detectors ─────────────────────────────────────────────────────

// Dialogue in any quote style: straight "…", typographic “…” and ‘…’, or a "Name: " line.
// A straight-only check reads typographic dialogue as silence, and the silent-npc retry then
// fires on every turn with an NPC present. ’ alone is not an opener — it is the apostrophe.
export function hasSpeech(narrative) {
  return !!narrative && /["“”][^"“”]{4}|‘[^‘’]{4}|:\s*["'“”‘]/.test(narrative);
}

function endsOnNpcQuestion(narrative, npcMoments) {
  if (!narrative || !Array.isArray(npcMoments) || npcMoments.length < 2) return false;
  const lines = narrative.trim().split('\n').map(l => l.trim()).filter(Boolean);
  const last  = lines[lines.length - 1];
  return /^[A-Z][A-Za-z'\-\s]{1,30}:\s*["""'].+\?["""']\s*$/.test(last);
}

// ── SSE helpers ────────────────────────────────────────────────────────────────

function sendSse(res, obj) {
  res.write(`data: ${JSON.stringify(stripUnverifiedDeep(obj))}\n\n`);
  if (typeof res.flush === 'function') res.flush();
}

// Pulls one top-level string field ("narrative", "sensory_opening") out of a JSON reply while it
// is still arriving. Each call reads what has accumulated since the last; onChunk gets the newly
// decoded text, onEnd fires once when the field's closing quote arrives. An escape split across
// two reads is left for the next one rather than decoded half-arrived.
function streamedStringField(name, onChunk, onEnd) {
  const key = new RegExp(`"${name}"\\s*:\\s*"`);
  let cursor = -1;   // -1 = field not yet found
  let done   = false;
  return accumulated => {
    if (done) return;
    if (cursor === -1) {
      const m = key.exec(accumulated);
      if (!m) return;
      cursor = m.index + m[0].length;
    }
    let chunk = '';
    let i = cursor;
    while (i < accumulated.length) {
      const ch = accumulated[i];
      if (ch === '\\') {
        if (i + 1 >= accumulated.length) break;
        const esc = accumulated[i + 1];
        if (esc === 'u') {
          if (i + 6 > accumulated.length) break;
          chunk += String.fromCharCode(parseInt(accumulated.slice(i + 2, i + 6), 16));
          i += 6;
          continue;
        }
        chunk += esc === 'n' ? '\n' : esc === 't' ? '\t' : esc === 'r' ? '\r' : esc;
        i += 2;
        continue;
      }
      if (ch === '"') { done = true; i++; break; }
      chunk += ch;
      i++;
    }
    cursor = i;
    if (chunk) onChunk(chunk);
    if (done) onEnd?.();
  };
}

// Consume an Anthropic streaming response. Calls onChunk(text) for each
// narrative text fragment as it arrives. Returns { text, stopReason, usage }.
// Optional: onSensoryChunk streams the sensory_opening field the same way, and onNarrativeEnd
// fires when the narrative's closing quote arrives (the client can then format its last line).
export async function collectAnthropicStream(fetchResponse, onChunk, { onSensoryChunk, onNarrativeEnd } = {}) {
  const reader  = fetchResponse.body.getReader();
  const decoder = new TextDecoder();
  let lineBuffer = '';
  let accumulated = '';
  let stopReason  = null;
  let usage       = null;

  const fields = [streamedStringField('narrative', onChunk, onNarrativeEnd)];
  if (onSensoryChunk) fields.push(streamedStringField('sensory_opening', onSensoryChunk));
  const flushNarrative = () => fields.forEach(f => f(accumulated));

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    lineBuffer += decoder.decode(value, { stream: true });
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const raw = line.slice(6).trim();
      if (!raw || raw === '[DONE]') continue;
      let evt;
      try { evt = JSON.parse(raw); } catch { continue; }
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
        accumulated += evt.delta.text;
        flushNarrative();
      } else if (evt.type === 'message_start') {
        // Input-side usage (input_tokens, cache_creation_input_tokens, cache_read_input_tokens)
        // arrives here; message_delta carries the output count. Merged so both survive.
        if (evt.message?.usage) usage = { ...(usage || {}), ...evt.message.usage };
      } else if (evt.type === 'message_delta') {
        if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
        if (evt.usage) usage = { ...(usage || {}), ...Object.fromEntries(Object.entries(evt.usage).filter(([, v]) => v != null)) };
      }
    }
  }
  return { text: accumulated, stopReason, usage };
}

// What a demo transcript keeps of one model response: the prose the player read and the
// choices they were offered, speakers by roster name (never an id).
function demoResponseSnapshot(output, characters, playerCharacterId = null) {
  const named = attachSpeakerNames(output, characters, { playerCharacterId });
  return {
    sensory_opening: named?.sensory_opening ?? null,
    narrative:       named?.narrative ?? null,
    npcMoments:      (named?.npcMoments || []).map(m => ({ speaker: m.speaker ?? null, text: m.text ?? '' })),
    choices:         Array.isArray(named?.choices) ? named.choices : [],
  };
}

// One line per Anthropic call on the play path: uncached input, cache write, cache read, output.
// Returns the normalized numbers so callers can hand them to Langfuse too.
export function logCacheUsage(label, usage, extra = '') {
  const u = {
    input:       usage?.input_tokens ?? null,
    cacheWrite:  usage?.cache_creation_input_tokens ?? 0,
    cacheRead:   usage?.cache_read_input_tokens ?? 0,
    output:      usage?.output_tokens ?? null,
  };
  console.log(`[USAGE] ${label}${extra ? ' ' + extra : ''} input=${u.input} cache_write=${u.cacheWrite} cache_read=${u.cacheRead} output=${u.output}`);
  return u;
}

async function streamRawText(fetchResponse, onChunk) {
  const reader  = fetchResponse.body.getReader();
  const decoder = new TextDecoder();
  let lineBuffer  = '';
  let accumulated = '';
  let usage       = null;   // read only for DEMO_MODE metering (reportUsage); unused otherwise
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    lineBuffer += decoder.decode(value, { stream: true });
    const lines = lineBuffer.split('\n');
    lineBuffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const raw = line.slice(6).trim();
      if (!raw || raw === '[DONE]') continue;
      let evt;
      try { evt = JSON.parse(raw); } catch { continue; }
      if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') {
        accumulated += evt.delta.text;
        onChunk(evt.delta.text);
      } else if (evt.type === 'message_start' && evt.message?.usage) {
        usage = { ...(usage || {}), ...evt.message.usage };
      } else if (evt.type === 'message_delta' && evt.usage) {
        usage = { ...(usage || {}), ...Object.fromEntries(Object.entries(evt.usage).filter(([, v]) => v != null)) };
      }
    }
  }
  reportUsage(MODEL, usage);
  return accumulated;
}

// ── Epilogue generation ────────────────────────────────────────────────────────

function buildEpilogueSummary(state, endResult, scenario) {
  return {
    interacted_characters: state?.introducedNpcs     || [],
    completed_beats:       (state?.resolved_threads  || []).map(t => t.thread_id),
    resolved_threads:      (state?.resolved_threads  || []).map(t => ({ thread_id: t.thread_id })),
    outcome:               endResult || 'unknown',
    // The scenario's DOCUMENTED OUTCOME — what the record says happened on this night,
    // stated ONCE per scenario and inherited by every role that plays it, because history is
    // one fixed event experienced from different seats. FRAMING CONTEXT ONLY: nothing gates,
    // rejects, or overrides on this, and no code reads it to decide anything.
    //
    // It exists because `outcome` above is endResult, and endResult is usually ABSENT —
    // game_system_prompt.md tells the model not to emit endState.result ("there is no win or
    // loss"), so `outcome` reads 'unknown' on most sessions and the Your-Session block had
    // nothing solid to weigh a decision against.
    //
    // OPTIONAL, and absent far more often than present. It is hand-authored per scenario as
    // each one is worked on — deliberately NOT batch-filled — so most scenarios will not carry
    // it for a long while. As of this writing NO scenario carries it, which means every
    // epilogue ever generated has taken the absent path.
    //
    // ABSENCE IS A NORMAL STATE, NOT A GAP TO REPAIR. When the field is missing this resolves
    // to null and generateEpilogueText falls back to Fix A's rule (gameRouter.js:491): weigh
    // the decision against `outcome` and the CLOSING PROSE — how THIS session actually ended.
    // That fallback is a complete rule, not a stub, and carries the same "both halves"
    // requirement (what they did, and what it turned out to be worth). The anchored variant
    // differs only in WHICH standard it judges against: the documented record instead of the
    // session's own ending. Never write a reader that treats absence as an error.
    //
    // `reviewed` rides along rather than gating. Framing prose may use an unconfirmed
    // description — the cost of being wrong there is one imprecise sentence. A future
    // ENFORCEMENT gate must NOT: it has to require reviewed === true, in the mould of
    // technical_facts (gameRouter.js:670) and epilogue (:1477), which both refuse to act on
    // generated-but-unreviewed content. Do not add a gate that reads this without that check.
    //
    // null when the scenario has no anchored_outcome, or one with no usable description.
    // Every reader must handle null; on null the Your-Session prompt compiles byte-identical
    // to what it compiled before.
    anchored_outcome:      (typeof scenario?.anchored_outcome?.description === 'string'
                            && scenario.anchored_outcome.description.trim())
      ? {
          id:          scenario.anchored_outcome.id ?? null,
          description: scenario.anchored_outcome.description.trim(),
          reviewed:    scenario.anchored_outcome.reviewed === true,
        }
      : null,
    // closure_state stays exactly what it was: closure_met / reason mean CLOSURE.
    // The defining moment rides ALONGSIDE as its own sub-object — additive only, so a
    // recorded decision is visible in the log without ever standing in for a met
    // closure. Making decision_made drive the close is a separate, deliberate step.
    closure_state:         { ...evaluateClosure(state, scenario), closureFired: state?.closureFired === true,
                             defining_moment_state: evaluateDefiningMoment(state, scenario) },
  };
}

// What the player actually did, turn by turn: their own inputs, read back from the transcript's
// "**Player:**" lines. The summary above carries only ids, closure state and the crucible choice,
// so without these the session block wrote a whole session from its last decision alone (a player
// who confronted Martín all session, then held at the crucible, read as "you kept it from him").
// Player inputs only — the narration is the model's, and can carry what the player never did.
// Capped so a very long session cannot swamp the prompt; the most recent turns are kept.
const SESSION_ACTIONS_MAX = 40;
const SESSION_ACTION_CHARS = 400;
export function extractPlayerActions(transcript) {
  if (typeof transcript !== 'string') return [];
  const lines = [...transcript.matchAll(/^\*\*Player:\*\*[ \t]*(.+)$/gm)]
    .map(m => m[1].trim())
    .filter(Boolean)
    .map(t => t.length > SESSION_ACTION_CHARS ? t.slice(0, SESSION_ACTION_CHARS).trimEnd() + '…' : t);
  return lines.slice(-SESSION_ACTIONS_MAX);
}

// What the story did AFTER the defining choice: the authored descriptions of the arc beats
// reached from the choice on, in the order they were reached. The player's inputs alone
// under-tell it ("Open it. Wherever it falls." is the whole record of Augustine reading Romans
// 13 and the will resolving, 1 Nov run) — the beat is where the arc says what happened.
// Read off the decision record's beats_before (StateManager recordDefiningDecision). [] when
// there is no decision, no arc, no beat after it, or a decision recorded before beats_before
// existed — and [] leaves the session prompt without the AFTER THE CHOICE section.
const AFTER_CHOICE_MAX = 12;
export function beatsAfterChoice(sessionState, momentId, storyArc) {
  const rec = momentId ? sessionState?.decisions?.[momentId] : null;
  const before = rec && typeof rec === 'object' && Number.isInteger(rec.beats_before) ? rec.beats_before : null;
  if (before == null || !storyArc) return [];
  const reached = Array.isArray(sessionState?.reachedBeats) ? sessionState.reachedBeats.slice(before) : [];
  const byId = new Map(arcBeats(storyArc).map(b => [b.id, b.description]));
  return reached.map(id => byId.get(id)).filter(d => typeof d === 'string' && d.trim()).slice(0, AFTER_CHOICE_MAX);
}

// Which of the player's inputs answered the fork: the one whose text is the chosen option's
// text (a fork button sends the option text as the input; recordDefiningDecision matches the
// same way). The LAST match, since the answer is the input that was recorded. -1 when none.
export function choiceInputIndex(actions, decisionText) {
  const want = typeof decisionText === 'string' ? decisionText.trim() : '';
  if (!want || !Array.isArray(actions)) return -1;
  const clip = want.length > SESSION_ACTION_CHARS ? want.slice(0, SESSION_ACTION_CHARS).trimEnd() + '…' : want;
  for (let i = actions.length - 1; i >= 0; i--) if (actions[i]?.trim() === clip) return i;
  return -1;
}

// Matches "turn 29", "Turn 3", "turn N" etc — must not appear in record-voice prose.
const TURN_META_RE = /\bturn\s+\d+\b/gi;
function scrubTurnMeta(text) {
  if (typeof text !== 'string') return text;
  return text.replace(TURN_META_RE, '').replace(/  +/g, ' ').trim();
}

// assembleBibliography (Primary Sources) lives in engine/services/Bibliography.js.

// Strip {text,source} objects back to plain strings before sending to the prose-generation LLM.
// key_facts and historical_frame may be stored as objects after the schema change; the
// epilogue-text model only needs the text, not the source attribution.
function normalizeEpilogueForLLM(epilogueData) {
  if (!epilogueData) return epilogueData;
  const toText = arr => (arr || []).map(f => (typeof f === 'string' ? f : (f.text || '')));
  return {
    ...epilogueData,
    immediate_outcome: epilogueData.immediate_outcome ? {
      ...epilogueData.immediate_outcome,
      key_facts: toText(epilogueData.immediate_outcome.key_facts),
    } : epilogueData.immediate_outcome,
    historical_frame: toText(epilogueData.historical_frame),
  };
}

// The invented characters the player met — composite AND fictional (CompositeNote.js) — each
// with its classification, so the note can label them.
function getCompositeDisclosure(epilogueData, summary) {
  const interacted = new Set(summary.interacted_characters || []);
  return (epilogueData?.character_fates || [])
    .filter(f => interacted.has(f.character_id) && isInvented(f.classification))
    .map(f => ({ character_id: f.character_id, name: f.name, classification: f.classification }));
}

// proximitySession — the role carried NO defining-moment block at all, so there was never
// a fork to answer: a witness/proximity role (the Chronicler). Classified at the CALL SITE,
// where the role and the session state are both in scope, and defaulted false here so that
// every existing caller and every session that is not a proximity session compiles exactly
// the prompt it compiled before.
// Cut text back to its last complete sentence: the last . ! or ? (with any closing quote or
// bracket) that is followed by whitespace or the end. A decimal or a time ("1:47", "3.5") is
// never a boundary, because no whitespace follows its point. '' when there is no complete
// sentence at all — the callers already treat an empty block as "no block".
export function trimToLastSentence(text) {
  const s = typeof text === 'string' ? text.trimEnd() : '';
  let end = -1;
  for (const m of s.matchAll(/[.!?]["'”’)\]]*(?=\s|$)/g)) end = m.index + m[0].length;
  return end === -1 ? '' : s.slice(0, end);
}

// One epilogue model call that never hands back a cut-off sentence. The Watergate/McCord
// Historical Record rendered "…at approximately 1" because the record call ran out of tokens
// and nothing looked at stop_reason. Now: stop_reason and length are always logged (these calls
// are not traced in Langfuse); a max_tokens stop is retried once at `retryMaxTokens`; if that is
// cut too, the text is trimmed to its last complete sentence. `label` names the block in errors,
// exactly as the inline calls did.
async function completeEpilogueCall({ apiKey, system, content, maxTokens, retryMaxTokens, label }) {
  const call = async (cap) => {
    const resp = await fetch(ANTHROPIC_URL, {
      method: 'POST', signal: AbortSignal.timeout(30000),
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL, max_tokens: cap, temperature: 0.5,
        system,
        messages: [{ role: 'user', content }],
      }),
    });
    if (!resp.ok) throw new Error(`Anthropic API error (${label}): ${resp.status}`);
    const data = await resp.json();
    reportUsage(MODEL, data.usage);
    return { text: (data.content?.[0]?.text?.trim()) || '', stop: data.stop_reason ?? 'unknown' };
  };
  let { text, stop } = await call(maxTokens);
  console.log(`[EPILOGUE] ${label} stop_reason=${stop} len=${text.length} max_tokens=${maxTokens}`);
  if (stop === 'max_tokens' && retryMaxTokens > maxTokens) {
    ({ text, stop } = await call(retryMaxTokens));
    console.warn(`[EPILOGUE] ${label} hit max_tokens — retried at ${retryMaxTokens}: stop_reason=${stop} len=${text.length}`);
  }
  if (stop === 'max_tokens') {
    const trimmed = trimToLastSentence(text);
    console.warn(`[EPILOGUE] ${label} still at max_tokens — trimmed to the last complete sentence (${text.length} → ${trimmed.length} chars)`);
    text = trimmed;
  }
  return text;
}

// The Historical Record's word budget, scaled by how many documented fates Layer 1 must
// cover. The prompt used to ask for 100–150 words AND "cover every one, do not omit any",
// with max_tokens 400 behind it: a session that met six documented figures could not satisfy
// both, and the cap settled it mid-sentence. Scaling the budget keeps "do not omit any" — the
// fates of people the player actually met are the record — and caps the total so the block
// stays a record, not a roll call. With no Layer 1 fates it is exactly the old 100–150.
const RECORD_WORDS_BASE_MIN   = 100;
const RECORD_WORDS_BASE_MAX   = 150;
const RECORD_WORDS_PER_FATE_MIN = 20;
const RECORD_WORDS_PER_FATE_MAX = 30;
const RECORD_WORDS_CAP        = 330;
export function recordWordBudget(layer1Fates) {
  const n   = Math.max(0, layer1Fates | 0);
  const max = Math.min(RECORD_WORDS_CAP, RECORD_WORDS_BASE_MAX + RECORD_WORDS_PER_FATE_MAX * n);
  const min = Math.min(RECORD_WORDS_BASE_MIN + RECORD_WORDS_PER_FATE_MIN * n, max - 50);
  return { min, max, capped: RECORD_WORDS_BASE_MAX + RECORD_WORDS_PER_FATE_MAX * n > RECORD_WORDS_CAP };
}

// Exported for tests/epilogue.test.mjs, which drives it against a scripted Anthropic.
// The LEAD-UP RECAP (two-block "Your Session", opt-in per fork via debrief_with_recap): the
// player's own account of what they did up to and around the defining choice, written to sit
// ABOVE the authored debrief, which owns the outcome. So it never judges the choice and never
// tells what it led to — and it is never handed the debrief text, the closing prose (which shows
// how the night ended) or AFTER THE CHOICE. Inputs after the choice are cut at the choice when it
// can be found. Exported for tests.
// RECAP LENGTH. The prompt asks for about 60–110 words; the CEILING is enforced after the call
// (enforceRecapCeiling) — the prompt alone let a 112-word recap through against a 70-word target.
export const RECAP_WORDS_MIN = 60, RECAP_WORDS_TARGET = 110, RECAP_WORDS_CEILING = 150;
export const countWords = t => (String(t ?? '').trim().match(/\S+/g) || []).length;
// Bring the recap within `max` words by dropping its EARLIEST sentences. The recap ENDS AT THE
// CHOICE, so the final sentence is the one that must survive — a tail cut (the first version of
// this) removed exactly the choice. Paragraph breaks are kept. If the last sentence alone is still
// over, its opening words go and it starts with an ellipsis. Text already within it is unchanged.
const SENTENCE = /[^.!?]+(?:[.!?]+["'”’)\]]*|$)\s*/g;
export function trimToSentenceCeiling(text, max = RECAP_WORDS_CEILING) {
  const t = String(text ?? '').trim();
  if (countWords(t) <= max) return t;
  const paras = t.split(/\n\s*\n/).map(p => (p.match(SENTENCE) || []).map(s => s.trim()).filter(Boolean)).filter(p => p.length);
  const total = () => paras.reduce((n, p) => n + p.reduce((m, s) => m + countWords(s), 0), 0);
  const count = () => paras.reduce((n, p) => n + p.length, 0);
  while (total() > max && count() > 1) {
    paras[0].shift();
    if (!paras[0].length) paras.shift();
  }
  if (total() > max) {
    const words = paras[0][0].split(/\s+/);
    paras[0][0] = '…' + words.slice(words.length - max).join(' ');
  }
  return paras.map(p => p.join(' ')).join('\n\n');
}
// Over the ceiling: ONE rewrite asked for (retry(words) → text or null), taken only if it is shorter;
// whatever is still over is trimmed at a sentence. Never throws — a failed retry falls to the trim.
export async function enforceRecapCeiling(recap, retry) {
  let t = String(recap ?? '').trim();
  if (countWords(t) <= RECAP_WORDS_CEILING) return t;
  const before = countWords(t);
  let again = null;
  try { again = await retry(before); } catch { again = null; }
  if (typeof again === 'string' && again.trim() && countWords(again) < before) t = again.trim();
  const out = trimToSentenceCeiling(t);
  console.warn(`[EPILOGUE] recap over ${RECAP_WORDS_CEILING} words (${before}) — retry ${again ? countWords(again) : 'failed'}, shipped ${countWords(out)}`);
  return out;
}

export function buildLeadUpRecapPrompt(sessionSummary, sessionNpcList = [], playerActions = []) {
  const definingState = sessionSummary?.closure_state?.defining_moment_state || null;
  const all        = Array.isArray(playerActions) ? playerActions.filter(a => typeof a === 'string' && a.trim()) : [];
  const choiceIdx  = choiceInputIndex(all, definingState?.decision_text);
  const actions    = choiceIdx >= 0 ? all.slice(0, choiceIdx + 1) : all;
  const hasActions = actions.length > 0;
  const system = [
    'You are writing the player\'s own recap that opens the "Your Session" block for a completed Living History game session. Return ONLY plain prose — no JSON, no markdown fences, no preamble.',
    '',
    'On the same screen, directly after your recap, an authored passage tells what the defining choice led to. Your part is only the lead-up: what this person did across the session, up to and around the choice they made.',
    '',
    `Length: about ${RECAP_WORDS_MIN}–${RECAP_WORDS_TARGET} words, never more than ${RECAP_WORDS_CEILING}.`,
    'Voice: second person, past tense. Not documentary. Not historian\'s record.',
    '',
    'Rules:',
    hasActions
      ? '- Draw ONLY from the SESSION SUMMARY and WHAT THE PLAYER DID. No other knowledge, no external sources.'
      : '- Draw ONLY from the SESSION SUMMARY provided. No other knowledge, no external sources.',
    '- Name characters ONLY from the CHARACTERS PRESENT THIS SESSION list. Never invent a name or substitute a name not on that list.',
    ...(hasActions ? [
      '- FOLLOW WHAT THE PLAYER ACTUALLY DID. WHAT THE PLAYER DID lists their own inputs, in order. Reflect that arc — whom they sought out, what they said, what they pressed on and what they let lie — weighted by how much of the session it took. Do not invent a conversation, a confrontation or a feeling they did not show. An input records what they tried or said, not what it achieved: pressing for something is not getting it.',
    ] : []),
    `- END AT THE CHOICE. The defining choice is decision_text in closure_state.defining_moment_state${choiceIdx >= 0 ? ' (marked "← THE DEFINING CHOICE" in WHAT THE PLAYER DID; the mark is for you — never write it)' : ''}. Bring the recap up to the moment it was put to them and say what they chose — paraphrase it, never quote it verbatim. Stop there.`,
    '- NEVER JUDGE IT. No approval, blame, verdict or weighing of the choice or of anything they did — not "rightly", not "bravely", not "too late", not "the right call". Say what they did and leave it.',
    '- NEVER TELL THE OUTCOME. Do not say what the choice led to, whether it worked, what happened after it, or how the event ended. The passage that follows owns all of that.',
    '- The options they did not take appear only as internal ids in available_options — never name, translate, or paraphrase those.',
    '- Never import the documented historical ending of the real event.',
    '- Do not attribute the player\'s choices or actions to real historical people as documented fact.',
    '- Do not reference turn numbers, session identifiers, or game-internal metadata.',
  ].join('\n');
  // No ids (the Pedro leak), and nothing that states how the night ended.
  const { interacted_characters: _ids, outcome: _o, anchored_outcome: _a, ...summaryForRecap } = sessionSummary || {};
  const content = [
    'SESSION SUMMARY:',
    JSON.stringify(summaryForRecap, null, 2),
    '',
    sessionNpcList.length > 0
      ? 'CHARACTERS PRESENT THIS SESSION (name characters only from this list — never invent a name):\n' +
        sessionNpcList.map(c => `- ${c.name}${c.role ? ` (${c.role})` : ''}`).join('\n')
      : 'CHARACTERS PRESENT THIS SESSION: none recorded.',
    ...(hasActions ? [
      '',
      'WHAT THE PLAYER DID (their own inputs, in order, up to the choice):',
      ...actions.map((a, i) => `${i + 1}. ${a}${i === choiceIdx ? '   ← THE DEFINING CHOICE' : ''}`),
    ] : []),
  ].join('\n');
  return { system, content };
}

export async function generateEpilogueText(epilogueData, sessionSummary, closingProse, anthropicApiKey, playerHistoricalNote, sessionNpcList = [], proximitySession = false, playedRole = null, authoredSessionBlock = null, playerActions = [], afterChoice = [], { recapWithDebrief = false } = {}) {
  // Apply strict verification filter: when on, fates not yet human-verified are withheld from the LLM.
  const fatesForLLM = STRICT_FATE_VERIFICATION
    ? (epilogueData?.character_fates || []).filter(f => f.verified === true)
    : (epilogueData?.character_fates || []);
  const filteredEpilogueData = epilogueData ? { ...epilogueData, character_fates: fatesForLLM } : epilogueData;

  const interactedSet  = new Set(sessionSummary.interacted_characters || []);
  // Invented characters met this session, composite and fictional alike. Neither kind has an
  // individual historical record. The record block must name each by the same term the closing
  // note uses (CompositeNote.js KIND_PHRASE), so the two never disagree about who was real.
  const inventedFates = (epilogueData?.character_fates || [])
    .filter(f => interactedSet.has(f.character_id) && isInvented(f.classification));
  const compositeRule = inventedFates.length > 0
    ? [
        'INVENTED CHARACTER CONSTRAINT: The following characters are invented — not identified historical individuals. They have no individual historical record:',
        ...inventedFates.map(f => `  - ${f.name}: ${KIND_PHRASE[f.classification]} (${f.classification === 'composite' ? 'stands in for real people of this time and place whose names were not recorded' : 'created for this story'})`),
        `Do NOT assign, imply, or speculate about their individual outcomes or fates. Do NOT write phrases such as "their fate is unknown" or "what became of them is unrecorded" — these still imply a real person. Do NOT describe them as if they were documented people (never "${inventedFates[0].name} served…" or "…filled the role…" as plain fact). If you reference one, call them by the exact term above in the same sentence — e.g. "${inventedFates[0].name}, ${KIND_PHRASE[inventedFates[0].classification]}, …" — and then give only the documented record of the role they represent, without any claim about what happened to that individual.`,
      ].join('\n')
    : '';

  // ── Call 1: session block ────────────────────────────────────────────────────
  // Inputs: sessionSummary + closingProse ONLY.
  // Must NOT receive epilogueData, playerHistoricalNote, or compositeRule.
  // Decision-aware framing. THE GATE: a defining decision was actually recorded this
  // session. When it was not — every role and scenario carrying no defining moment,
  // every session where the flag is off, and every session where the fork was put but
  // never answered — decisionMade is false and the array below is element-for-element
  // what it was before this change, so the prompt string is byte-identical and those
  // epilogues cannot move. The branch is taken HERE, in the engine, rather than written
  // into the prompt as "when X is true…", precisely so that identity is a property of
  // the code and not something the model has to honour.
  const definingState = sessionSummary?.closure_state?.defining_moment_state || null;
  const decisionMade  = definingState?.met === true;

  // The documented outcome for this scenario, when one is authored. Read from the SESSION
  // SUMMARY rather than a scenario object — this function never receives one — which is also
  // what puts it in front of the model, since sessionSummary is JSON.stringify'd whole into
  // the user message below. '' on every scenario with no anchored_outcome, and the rule array
  // then compiles exactly what it compiled before.
  const anchoredDesc = typeof sessionSummary?.anchored_outcome?.description === 'string'
    ? sessionSummary.anchored_outcome.description.trim()
    : '';

  // THREE arms, not two. The middle case is the one worth stating explicitly: a role that
  // HAS a fork but never answered it — a crucible that ran out of time before its choice —
  // keeps the honest-timeout framing below. It is NOT presence: a session that was building
  // toward a decision and did not arrive at one was not witnessing, and telling that player
  // they were "present at history" would flatter a session that genuinely fell short.
  // Presence is reserved for a role that never had a fork to answer.
  const proximity = !decisionMade && proximitySession === true;

  // The player's own inputs this session (extractPlayerActions). Empty — every caller that
  // passes none — leaves the prompt byte-identical to what it was before they existed.
  const actions    = Array.isArray(playerActions) ? playerActions.filter(a => typeof a === 'string' && a.trim()) : [];
  const hasActions = actions.length > 0;

  // FULL ARC (decision sessions only). The fork is the crucible, not the last word: the input
  // that answered it is marked in WHAT THE PLAYER DID, and the story beats reached after it
  // (beatsAfterChoice) ride as AFTER THE CHOICE. 1 Nov Augustine run: held back at the fork,
  // then rose, read Romans and showed Alypius — and the block, told the choice was "the last
  // one", framed the whole session as the holding back. Both are empty outside a decision
  // session, so the no-decision and presence prompts are unchanged.
  const choiceIdx  = decisionMade && hasActions ? choiceInputIndex(actions, definingState?.decision_text) : -1;
  const after      = decisionMade && Array.isArray(afterChoice) ? afterChoice.filter(a => typeof a === 'string' && a.trim()) : [];
  const hasAfter   = after.length > 0;
  const CHOICE_MARK = '   ← THE DEFINING CHOICE';

  const sessionSystemPrompt = [
    'You are writing the "Your Session" block for a completed Living History game session. Return ONLY plain prose — no JSON, no markdown fences, no preamble.',
    '',
    decisionMade
      ? 'Convey who this person was in the room — the human experience of this session as a whole: what they did across it, the defining decision at its crucible, and where they actually ended. Name who was there with them, and let the choice carry who they were under pressure. Reflect the choice in the light of what came after it and how the session ended: not what they accomplished, but who they were in it and what it cost.'
      : proximity
      ? 'Convey who this person was in proximity to the event — the quality of their presence: what they attended to, how they bore it, and what being there asked of them. Name who was there with them.'
      : 'Describe what this player did in this session: which characters they encountered, key decisions made, how the session ended for them.',
    '',
    'Length: 60–100 words.',
    'Voice: reported past tense or second person. Not documentary. Not historian\'s record.',
    '',
    'Rules:',
    hasActions
      ? `- Draw ONLY from the SESSION SUMMARY, WHAT THE PLAYER DID,${hasAfter ? ' AFTER THE CHOICE,' : ''} and the CLOSING PROSE provided. No other knowledge, no external sources.`
      : '- Draw ONLY from the SESSION SUMMARY provided. No other knowledge, no external sources.',
    '- Name characters ONLY from the CHARACTERS PRESENT THIS SESSION list. Never invent a name or substitute a name not on that list.',
    ...(hasActions ? [
      '- FOLLOW WHAT THE PLAYER ACTUALLY DID. WHAT THE PLAYER DID lists their own inputs this session, in order. The block must reflect that arc — whom they sought out, what they said, what they pressed on and what they let lie. Weigh it by how much of the session it took: a thread they returned to again and again is the spine of the session; a line they said once is not. Take it only from that list: where they engaged someone little or not at all, do not invent a confrontation, a conversation, or a feeling they did not show. An input records what they tried or said, not what it achieved: pressing someone for an answer is not getting one. Report what they did and said, never an outcome the CLOSING PROSE does not show. Compress: the whole arc still fits the length above.',
      ...(decisionMade ? [
        `- FOLLOW THE WHOLE ARC — THE CHOICE IS ITS CRUCIBLE, NOT ITS LAST WORD. decision_text is what they chose at one moment${choiceIdx >= 0 ? ` (marked "← THE DEFINING CHOICE" in WHAT THE PLAYER DID; the mark is for you — never write it)` : ''}. It does not describe the session before it, and it does not settle what came after it. Hold the session in order: what they did before the choice, what they chose when it came to the point, and what they did after it — the inputs after the choice${hasAfter ? ', and AFTER THE CHOICE, which says what the story did from there' : ''}. If earlier inputs already said or did what the choice holds back, never write as if they had not. If what came after goes beyond or against the choice — they held back, then crossed — honour what they actually did: write the choice as where they stood at that moment, and tell what followed fully, not as a coda. End on where they actually ended, not on the choice.`,
      ] : []),
    ] : []),
    ...(decisionMade ? [
      '- THE DECISION IS THE CRUCIBLE. A defining decision was recorded this session (closure_state.defining_moment_state). The choice in decision_text is the crystallizing moment of this session — give it its weight, and write who this person was in it and what it asked of them. It is not necessarily how the session ended: when the session went on past it, the resolution is where they actually ended. Never say the session ended without resolution.',
      '- THE DECISION OUTRANKS closure_state. Disregard closure_state.reason, closure_state.location, and closure_state.required_locations entirely. Never frame the session as unresolved, incomplete, cut short, or as a shortfall for not reaching somewhere. Reaching a location was never the objective; the human experience was.',
      '- CLOSE CONCRETE, NOT ABSTRACT. End on a definite particular from this session — a thing held, a sound, a gesture, what someone did with their hands — at the same grain as the CLOSING PROSE. The last image must be something that definitely happened. Never close on unknowability: not "nobody could have said", not "what only you knew", not "the night absorbed it", not "no one was left to record it". That the aftermath is undocumented may be true, but it is not the ending. Never close on "the session ended before…" or "they never reached…".',
      '- GROUND IT IN THE TEXTURE OF THIS SESSION. The CLOSING PROSE carries the physical particulars — a thing in the hands, what the light was doing, the sound of the room, the weight of what was carried. Use those particulars. Do not write a close that could belong to any session.',
      '- Ground the choice in its authored language: decision_text is what they chose. Paraphrase it, never quote it verbatim. The options they did not take appear only as internal ids in available_options — never name, translate, or paraphrase those.',
      // Fix A at full strength when the scenario declares its documented outcome, and
      // exactly the previous rule when it does not. The anchored outcome is the STANDARD to
      // judge the choice against — deliberately not an event to report: asserting it landed
      // when the session's prose never showed it would manufacture the same contradiction
      // this whole line of work exists to remove.
      anchoredDesc
        ? '- READ THE CHOICE AGAINST WHAT THE NIGHT WAS. The SESSION SUMMARY carries `anchored_outcome` — what the documented record says happened here: ' + anchoredDesc + ' That is the fixed fact this decision must be weighed against. Use it as the STANDARD, not as an event to report: do not narrate it as something that happened in this session, and never assert it occurred on the page if the prose did not show it. `outcome` is often "unknown" and settles nothing; the CLOSING PROSE carries how this particular session ended. A choice does not become admirable for having been carried out well: a task finished cleanly inside a night that ended in ruin is exactly that, and this block must hold both halves — what they did, and what it turned out to be worth. Write no line of approval the documented outcome does not support.'
        : '- READ THE CHOICE AGAINST WHAT IT LED TO. The SESSION SUMMARY carries `outcome`, and the CLOSING PROSE carries how this session actually ended. Weigh the decision against both. A choice does not become admirable for having been carried out well: a task finished cleanly inside a session that ended in ruin is exactly that, and this block must hold both halves — what they did, and what it turned out to be worth. Write no line of approval the ending does not support.',
      '- COMPETENCE IS NOT VINDICATION. Many of these decisions are practical — a thing seated, a desk cleared, a call placed, a sentence composed before keying. Performing one well is not a victory and must never be written as one. Name the act plainly, let the ending stand next to it, and leave the two touching: the meaning is in the collision, not in the accomplishment. "The job was whole" is the failure mode — it praises the craft and omits the world it landed in.',
    ] : proximity ? [
      '- PRESENCE IS THE RESOLUTION. This role had no defining decision to make; being there was the whole of it. Write who they were while it happened — what they attended to, how they bore it, and what being present cost them. Never frame the session as unresolved, incomplete, cut short, or as a failure to finish or reach anything. Being present at history is not a task to complete.',
      '- PRESENCE OUTRANKS closure_state. Disregard closure_state.reason, closure_state.location, and closure_state.required_locations entirely. Reaching a location was never the objective, and an outcome of "unknown" is not a shortfall here — there was no task to complete. Never write that time ran out, that they did not finish, or that they failed to reach anywhere.',
      '- WHERE THEY HAD SMALL AGENCY, HONOUR IT. A hand kept steady, a thing recorded, a person steadied, something they did not look away from — the small conduct of someone with no authority over the event is the character of this session. Take it only from the SESSION SUMMARY and the CLOSING PROSE; never invent an intervention they did not make.',
      '- GROUND IT IN THE TEXTURE OF THIS SESSION. The CLOSING PROSE carries the physical particulars — an instrument in the hands, a line held open, the sound of a crowd through concrete, what the light was doing. Use those particulars. Do not write a generic account of witnessing that could belong to any session.',
      '- IF THE EVENT WAS REACHED, HONOUR IT. If the session ended at the threshold with the event not yet arrived, close on the witnessing itself — what it was to be there as it came up to the edge. Never close on "the session ended before…", "they never reached…", or on time running out.',
      '- CLOSE CONCRETE, NOT ABSTRACT. End on a definite particular from this session — a thing held, a sound, a gesture — at the same grain as the CLOSING PROSE. The last image must be something that definitely happened. Never close on unknowability: not "nobody could have said", not "what only you knew", not "the night absorbed it", not "no one was left to record it". That what followed is undocumented may be true, but it is not the ending.',
    ] : [
      '- If outcome is "unknown", state plainly that the session ended without resolution — do not imply, infer, or invent a conclusion.',
    ]),
    '- Never state an outcome the player did not reach. Never import the documented historical ending of the real event, even when the player portrayed a real historical figure.',
    '- Do not write in historian\'s record voice.',
    '- Do not attribute the player\'s choices or actions to real historical people as documented fact.',
    '- Do not reference turn numbers, session identifiers, or game-internal metadata.',
  ].join('\n');

  const npcListSection = sessionNpcList.length > 0
    ? 'CHARACTERS PRESENT THIS SESSION (name characters only from this list — never invent a name):\n' +
      sessionNpcList.map(c => `- ${c.name}${c.role ? ` (${c.role})` : ''}`).join('\n')
    : 'CHARACTERS PRESENT THIS SESSION: none recorded.';

  // interacted_characters holds character IDs; they exist for the record call's fate filtering.
  // The session block names people only from CHARACTERS PRESENT, so it gets no IDs at all:
  // handed one, the model read "pedro_de_loyola" as "Pedro de Loyola" (16 Oct prod playtest).
  const { interacted_characters: _ids, ...sessionSummaryForBlock } = sessionSummary;
  const sessionUserContent = [
    'SESSION SUMMARY:',
    JSON.stringify(sessionSummaryForBlock, null, 2),
    '',
    npcListSection,
    '',
    ...(hasActions ? [
      'WHAT THE PLAYER DID (their own inputs, in order — the record of this session):',
      ...actions.map((a, i) => `${i + 1}. ${a}${i === choiceIdx ? CHOICE_MARK : ''}`),
      '',
    ] : []),
    ...(hasAfter ? [
      'AFTER THE CHOICE (what the story did from the choice on, in order — events the session reached, not the player\'s words):',
      ...after.map(a => `- ${a}`),
      '',
    ] : []),
    'CLOSING PROSE (draw physical particulars from this — do not copy its phrasing or continue its scene):',
    closingProse,
  ].join('\n');

  // AUTHORED DEBRIEF. When the chosen fork option carries its own reviewed debrief
  // (authoredForkDebrief), that text IS the session block, verbatim, and Call 1 is not made —
  // a reviewed, source-checked debrief ships exactly as written rather than paraphrased. Every
  // session without one (no fork, no decision, no debrief on the chosen option) passes null
  // and makes the same call with the same prompt as before.
  // 60–100 words is ~130 tokens; 200 left almost no headroom. 400, retried at 800, then trimmed.
  //
  // TWO BLOCKS (recapWithDebrief — the fork's debrief_with_recap, and only with an authored
  // debrief): the lead-up recap call is made instead, and the result carries the recap as
  // session_block and the authored text, verbatim, as session_debrief. If the recap call fails
  // the debrief alone is the block — exactly the one-block result — so the player always gets it.
  let session_block, session_debrief = null;
  if (authoredSessionBlock && recapWithDebrief === true) {
    let recap = '';
    try {
      const p = buildLeadUpRecapPrompt(sessionSummary, sessionNpcList, playerActions);
      recap = await completeEpilogueCall({
        apiKey: anthropicApiKey, system: p.system, content: p.content,
        maxTokens: 300, retryMaxTokens: 600, label: 'session recap',
      });
      recap = await enforceRecapCeiling(recap, words => completeEpilogueCall({
        apiKey: anthropicApiKey, system: p.system,
        content: `${p.content}\n\nYOUR PREVIOUS RECAP (${words} words — too long; the limit is ${RECAP_WORDS_CEILING}):\n${recap}\n\nRewrite it in ${RECAP_WORDS_TARGET} words or fewer. Same rules. Return only the recap.`,
        maxTokens: 300, retryMaxTokens: 600, label: 'session recap (shorten)',
      }));
    } catch (e) {
      console.warn('[EPILOGUE] session recap failed — shipping the authored debrief alone:', e.message);
    }
    if (recap && recap.trim()) { session_block = recap.trim(); session_debrief = authoredSessionBlock; }
    else session_block = authoredSessionBlock;
  } else {
    session_block = authoredSessionBlock || await completeEpilogueCall({
      apiKey: anthropicApiKey, system: sessionSystemPrompt, content: sessionUserContent,
      maxTokens: 400, retryMaxTokens: 800, label: 'session block',
    });
  }
  if (!session_block) throw new Error('No session block text returned');

  // ── Call 2: record block ─────────────────────────────────────────────────────
  // Inputs: epilogueData + playerHistoricalNote + compositeRule +
  //         sessionSummary scoping arrays (interacted_characters, resolved_threads,
  //         completed_beats) for fate/thread/echo filtering only.
  // Must NOT receive closingProse or any player narrative.
  // Layer 0 exists whenever we know WHICH role was played — independent of whether that role
  // carries a historical_record_note. Previously this layer was gated on the note alone, so a
  // role without one (the common case) produced a prompt with no indication of who was played,
  // and the record led with whichever figure the model found most salient. Precedence is now
  // stated explicitly: the played figure comes first, in every case.
  const playedLayer = playedRole
    ? [
        `  Layer 0 — THE PLAYED CHARACTER: the player portrayed ${playedRole.name}. Their record comes FIRST, before any other figure, and gets the most space. Never open on a secondary character.`,
        playedRole.character_type === 'real'
          ? `    ${playedRole.name} is a real documented figure — open with their own documented outcome from character_fates.`
          : playedRole.character_type === 'composite' || playedRole.character_type === 'fictional'
          ? `    ${playedRole.name} is ${playedRole.character_type}${playedRole.represents ? ` (represents: ${playedRole.represents})` : ''}. Say so plainly, then give the documented contextual record for the role they represent. Never invent or imply an individual fate for them.`
          : `    Open with what character_fates documents for them. If character_fates carries no entry for them, say plainly that no individual record exists — never invent one.`,
        playerHistoricalNote
          ? '    The PLAYER CHARACTER NOTE is verified historical fact about them; include it in this layer.'
          : '',
      ].filter(Boolean).join('\n')
    : playerHistoricalNote
    ? '  Layer 0 — Player character: the PLAYER CHARACTER NOTE is verified historical fact about the person the player portrayed. Their record comes FIRST, before any other figure. Never open on a secondary character.'
    : '';

  // Layer 1 = documented fates of the OTHER characters met. interacted_characters is the
  // session's introducedNpcs, which never contains the player's own character; composites are
  // left out because the composite rule forbids giving them an individual fate.
  const layer1Fates = fatesForLLM.filter(f => interactedSet.has(f.character_id) && !isInvented(f.classification)).length;
  const budget      = recordWordBudget(layer1Fates);

  const recordSystemPrompt = [
    'You are writing the "Historical Record" block for a completed Living History game session. Return ONLY plain prose — no JSON, no markdown fences, no preamble.',
    '',
    'Voice: historian\'s record — precise, unsentimental, no literary reach, no interiority.',
    'Content — follow this concentric circle order:',
    playedLayer,
    '  Layer 1 — Other characters: the documented fate (from character_fates) of every OTHER character whose character_id appears in interacted_characters — that is, every one except the played character already covered in Layer 0. Cover every one. Do not omit any.',
    '  Layer 2 — Outcome: the verified result from immediate_outcome.',
    '  Layer 3 — Frame: up to two facts from historical_frame relevant to what happened in this session.',
    `Length: ${budget.min}–${budget.max} words.${budget.capped ? ' That is tight for this many figures: give each Layer 1 figure one short sentence, and cover every one.' : ''}`,
    'Rules:',
    '- Draw ONLY from the EPILOGUE DATA BLOCK. Do not narrate what this player did, chose, or experienced in the session. This bars recounting the session — it does NOT bar naming the historical figure they portrayed: Layer 0 is required and takes precedence.',
    '- Include open_threads entries only when the matching thread_id appears in SESSION SCOPING resolved_threads.',
    '- Include choice_echoes entries only when the matching beat_id appears in SESSION SCOPING completed_beats.',
    '- Do not invent, extrapolate, or editorialize. Every fact from epilogue data only.',
    '- Keep every attribution qualifier. Where the data says a fact rests on "the biographical tradition", or that a source "does not name" someone, keep that wording; never restate it as plain fact. If two entries state the same fact with different certainty, use the more qualified one.',
    '- Do not reference turn numbers, session identifiers, or game-internal metadata.',
    '- Last sentence: a verified historical fact. Not a meaning-statement.',
    compositeRule,
  ].filter(Boolean).join('\n');

  const recordScopingData = {
    interacted_characters: sessionSummary.interacted_characters || [],
    resolved_threads:      sessionSummary.resolved_threads      || [],
    completed_beats:       sessionSummary.completed_beats       || [],
  };

  const recordUserParts = [];
  if (playerHistoricalNote) {
    recordUserParts.push(`PLAYER CHARACTER NOTE:\n${playerHistoricalNote}`, '');
  }
  recordUserParts.push(
    'SESSION SCOPING (use to filter character fates, open_threads, and choice_echoes — do not narrate these values):',
    JSON.stringify(recordScopingData, null, 2),
    '',
    'EPILOGUE DATA BLOCK:',
    JSON.stringify(normalizeEpilogueForLLM(filteredEpilogueData), null, 2),
  );
  const recordUserContent = recordUserParts.join('\n');

  // max_tokens follows the word budget (~2.5 tokens a word leaves room), never below 800.
  const recordCap = Math.max(800, Math.ceil(budget.max * 2.5));
  let record_block = await completeEpilogueCall({
    apiKey: anthropicApiKey, system: recordSystemPrompt, content: recordUserContent,
    maxTokens: recordCap, retryMaxTokens: recordCap * 2, label: 'record block',
  });
  if (!record_block) throw new Error('No record block text returned');

  // Post-generation guard: strip any surviving turn-number patterns from the record block.
  if (TURN_META_RE.test(record_block)) {
    console.warn('[EPILOGUE] turn-meta pattern detected in record_block — stripping');
    record_block = record_block.replace(TURN_META_RE, '').replace(/  +/g, ' ').trim();
  }

  const interacted = new Set(sessionSummary.interacted_characters || []);
  const sources    = [...new Set(
    (epilogueData.character_fates || [])
      .filter(f => interacted.has(f.character_id) && f.primary_source)
      .map(f => f.primary_source)
  )];

  return { session_block, ...(session_debrief ? { session_debrief } : {}), record_block, label: 'Historical Record', sources, style_hint: 'historian' };
}

// The fork's options as handed to the client: ids and text from the block, never the model.
// `label` (optional) is the short button wording; `text` stays the full authored choice —
// what is posted back, recorded and paraphrased. An option with no label gets no key, so a
// block without labels produces exactly the payload it always did.
export function forkOptionsPayload(block) {
  return (block?.options || [])
    .filter(o => o?.id && typeof o.text === 'string')
    .map(o => ({ id: o.id, text: o.text, ...(typeof o.label === 'string' && o.label.trim() ? { label: o.label.trim() } : {}) }));
}

// ── Router export ──────────────────────────────────────────────────────────────

export function createGameRouter(contentRepos, config = {}) {
  // Everything below reads through this: an [UNVERIFIED] tag is a note to the human reviewer
  // and must not reach a response, a model prompt, session state or a transcript.
  const repos = withUnverifiedStripped(contentRepos);
  const { anthropicApiKey, elevenLabsApiKey, elevenLabsVoiceId } = config;
  // DEMO_MODE (demoMode.js): `true` for every id when the flag is off, so each guard below is
  // a no-op in prod. A refused scenario answers 404 — the demo does not admit it exists.
  const demoMode          = config.demoMode === true;
  const isAllowedScenario = makeIsAllowedScenario({ demoMode, demoScenarios: config.demoScenarios || [] });
  const refuseScenario    = res => res.status(404).json({ error: 'Scenario not found.' });
  // DEMO_VISIBLE_ROLES (demoMode.js): `true` for every role when the flag is off or no list was
  // given. A hidden role is left out of bootstrap's role list (every picker and switcher reads it)
  // and answered like an unknown role wherever one is named: /start, /turn, the cold open.
  const isVisibleRole     = makeIsVisibleRole({ demoMode, visibleRoles: config.demoVisibleRoles || {} });

  // DEMO_MODE Phase 2 — spend cap, per-IP daily cap, rate limit, demo transcripts. Built only
  // in demo mode; `demo` is null in prod and every use below is behind `if (demo)`.
  const demo = demoMode ? (() => {
    const lim   = { startCeilingCents: 9000, hardCeilingCents: 9800, dailyStartsPerIp: 2, globalPerMin: 30, ipPerMin: 6, ...(config.demoLimits || {}) };
    const store = config.demoStore || {
      // No store: the budget can never be read, so it fails closed and every paid call is refused.
      readBudget: async () => { throw new Error('no demo store configured'); },
      addBudget:  async () => { throw new Error('no demo store configured'); },
    };
    if (!config.demoStore) console.error('[DEMO] no demoStore configured — budget fails closed, every paid call will be refused.');
    return {
      store,
      budget: createBudget({ store, startCeilingCents: lim.startCeilingCents, hardCeilingCents: lim.hardCeilingCents, refreshMs: lim.budgetRefreshMs ?? 30000 }),
      daily:  createDailyCap({ limit: lim.dailyStartsPerIp }),
      rate:   createRateLimiter({ globalPerMin: lim.globalPerMin, ipPerMin: lim.ipPerMin }),
      // Transcript writes never block or break play: fire-and-forget, failures logged.
      write(label, fn) {
        if (!store.startTranscript) return;
        Promise.resolve().then(fn).catch(e => console.error(`[DEMO TRANSCRIPT] ${label} failed: ${e.message}`));
      },
    };
  })() : null;
  usageSink = demo ? (model, usage) => demo.budget.record(model, usage) : null;
  const demoHasBypass = typeof config.demoHasBypass === 'function' ? config.demoHasBypass : () => false;

  // The demo limit a paid request runs into, or null. Rate first (cheapest, and a surge should
  // not even read the budget), then budget — new sessions stop at the start ceiling, in-progress
  // calls at the hard ceiling — then the per-IP daily cap, which counts only a /start that
  // passed everything else.
  async function demoLimitHit(req, { starting }) {
    const ip = req.ip || 'unknown';
    if (!demo.rate.hit(ip)) return 'rate';
    if (!(starting ? await demo.budget.canStart() : await demo.budget.canContinue())) return 'budget';
    if (starting) {
      // DEMO_PREVIEW_KEY tester cookie (demoPreview.js): the daily cap only — rate and budget
      // above still apply. No slot is taken, so refundDaily below gives nothing back.
      if (demoHasBypass(req)) { req.demoDailyBypassed = true; console.log(`[DEMO PREVIEW] daily cap bypassed ip=${ip} path=${req.path}`); }
      else if (!demo.daily.take(ip)) return 'daily';
    }
    return null;
  }
  // Give back the daily slot a /start (or cold-open first turn) took — never one it did not take.
  function refundDaily(req, why) {
    if (req.demoDailyBypassed) return;
    demo.daily.refund(req.ip || 'unknown');
    console.log(`[DEMO LIMIT] daily slot refunded ip=${req.ip || 'unknown'} (${why})`);
  }
  function logDemoLimit(kind, req) {
    console.warn(`[DEMO LIMIT] ${kind} ip=${req.ip || 'unknown'} path=${req.path}`);
  }
  // JSON refusal for /start and /turn, sent before the SSE stream opens. The demo client
  // script (demoMode.js) recognises `demoLimit` and shows the copy; nothing raw reaches the page.
  function sendDemoLimit(res, kind) {
    return res.status(kind === 'rate' ? 429 : 403).json({ error: DEMO_LIMIT_COPY[kind], demoLimit: kind, retryable: kind === 'rate' });
  }
  const r = Router();
  r.use(stripUnverifiedFromJson);

  // ── DEMO_COLD_OPEN (coldOpen.js) ────────────────────────────────────────────
  // Present only when server.js built the cold open (DEMO_MODE on AND DEMO_COLD_OPEN=true).
  // Otherwise neither route below exists and /turn is registered with no pre-handler.
  const coldOpen = demo && config.coldOpen ? config.coldOpen : null;
  let coldOpenFirstTurn = null;
  if (coldOpen) {
    // The entry's display content. No model call: a cached row read and nothing else. The baked
    // state is not sent — only what the page shows, plus where the opening plays (its header).
    r.get('/cold-open', async (req, res) => {
      const { scenarioId, roleId, level } = req.query;
      const notFound = () => res.status(404).json({ error: 'Not found.' });
      if (typeof scenarioId !== 'string' || typeof roleId !== 'string' || !isAllowedScenario(scenarioId) || !isVisibleRole(scenarioId, roleId)) return notFound();
      try {
        const row = await coldOpen.get(scenarioId, roleId);
        if (!row) return notFound();
        const { intro, baked } = row.content;
        // READING LEVELS: the leveled cut when the flag is on and the row carries one for the
        // level asked; content.lean (the default) otherwise — and always when no level is asked.
        const { cut: lean } = coldOpenCut(row.content, level);
        res.set('Cache-Control', 'no-store').json({
          scenarioId, roleId,
          intro:       coldOpenIntroDisplay(intro),
          narrative:   lean.narrative,
          instruction: lean.instruction,
          choices:     lean.choices,
          location:    baked.state.location ?? null,
          scene:       baked.output?.scene ?? null,
          readyRoles:  await coldOpen.readyRoles(scenarioId),
        });
      } catch (e) {
        console.warn(`[COLD-OPEN] display read failed: ${e?.message || e}`);
        notFound();
      }
    });

    // The first live action of a cold-open session: an ordinary /turn request carrying
    // `coldOpen: { scenarioId, roleId }`. Whatever state and history the client sent are
    // replaced by the server-held baked state and the lean-cut history seed, the transcript is
    // opened the way /start opens it, and the turn is metered as a session START (budget start
    // ceiling + per-IP daily cap, refunded if no turn is delivered). Then the turn handler runs.
    coldOpenFirstTurn = async (req, res, next) => {
      const co = req.body?.coldOpen;
      if (!co) return next();
      try {
        const { playerInput, sessionId } = req.body;
        const { scenarioId, roleId } = co;
        if (typeof playerInput !== 'string' || !playerInput.trim() || typeof sessionId !== 'string' || !sessionId.trim()) {
          return res.status(400).json({ error: 'Missing playerInput or sessionId.' });
        }
        if (typeof scenarioId !== 'string' || !isAllowedScenario(scenarioId)) return refuseScenario(res);
        if (!isVisibleRole(scenarioId, roleId)) return res.status(404).json({ error: 'This opening is not available.' });
        const fetchedRow = await coldOpen.get(scenarioId, roleId);
        if (!fetchedRow) return res.status(404).json({ error: 'This opening is not available.' });
        // READING LEVELS: the session plays at co.level when the flag is on and the level is valid.
        // The opening it continues from is the cut the player read (GET /cold-open picked the same
        // one), so the history seed, the unseen-NPC check and the transcript all use it. No level:
        // the row as it is, untouched.
        const readingLevel = normalizeReadingLevel(co.level);
        const row = readingLevel ? { ...fetchedRow, content: { ...fetchedRow.content, lean: coldOpenCut(fetchedRow.content, readingLevel).cut } } : fetchedRow;
        const { scenario, playerRoles, characters } = await getScenarioData(repos, scenarioId);
        const role = playerRoles.find(x => x.id === roleId);
        if (!role) return res.status(404).json({ error: 'This opening is not available.' });

        const { state, unseen } = buildColdOpenState(row.content, { scenario, characters, role });
        if (readingLevel) {
          state.readingLevel = readingLevel;
          console.log(`[READING-LEVEL] cold open scenario=${scenarioId} role=${roleId} level=${readingLevel} cut=${row.content.lean === fetchedRow.content.lean ? 'default (none authored)' : readingLevel}`);
        }
        if (seedColdOpenStoryTracking(state, loadStoryArc(repos, scenario, state))) console.log(`[COLD-OPEN] story tracking seeded scenario=${scenarioId} role=${roleId}`);
        console.log(`[COLD-OPEN] role fields from live role: defining_moment=${state.effectiveDefiningMomentSource}${state.effectiveDefiningMoment?.id ? ` (${state.effectiveDefiningMoment.id})` : ''} closure=${state.effectiveClosureSource}`);
        req.body.state   = state;
        req.body.history = coldOpenHistorySeed(row.content.lean.narrative);
        res.locals.coldOpenStart = true;
        console.log(`[COLD-OPEN] first action scenario=${scenarioId} role=${roleId} session=${sessionId}${unseen.length ? ` reintroduce=${unseen.join(',')}` : ''}`);

        await writeFile(join(TRANSCRIPTS_DIR, `${sessionId}.md`), coldOpenTranscriptHeader({
          scenario, scenarioId, role, roleId, sessionId, narrative: row.content.lean.narrative,
        })).catch(e => console.error('[COLD-OPEN TRANSCRIPT ERROR]', e.message));

        res.on('close', () => {
          if (res.locals.turnDelivered) {
            demo.write('start', () => demo.store.startTranscript({
              session_id:  sessionId,
              scenario_id: scenarioId,
              role_id:     roleId,
              opening:     { at: new Date().toISOString(), entry: 'cold_open', ...demoResponseSnapshot({ narrative: row.content.lean.narrative, choices: row.content.lean.choices }, characters), location: state.location ?? null },
            }));
          } else if (res.locals.coldOpenSlotTaken) {
            refundDaily(req, 'cold-open first turn not delivered');
          }
        });
        return next();
      } catch (e) {
        console.error(`[COLD-OPEN] first action failed: ${e?.message || e}`);
        if (!res.headersSent) res.status(500).json({ error: 'This opening could not be continued — please try again.' });
      }
    };
  }

  // ── Client config ───────────────────────────────────────────────────────────
  r.get('/config', (_, res) => res.json({ demoMode }));

  // ── Public scenario listing ────────────────────────────────────────────────
  r.get('/scenarios', async (_, res) => {
    const all = (await repos.scenarios.findAll())
      .filter(s => s.status === 'published' && isAllowedScenario(s.id))
      .sort((a, b) => (a.order ?? 999) - (b.order ?? 999))
      .map(s => ({
        id:                   s.id,
        title:                s.title,
        description:          s.description,
        genre:                s.genre || [],
        sessionTargetMinutes: s.sessionTargetMinutes,
        historicalRealism:    s.historicalRealism,
      }));
    res.json(all);
  });

  // ── Bootstrap ──────────────────────────────────────────────────────────────
  r.get('/bootstrap', async (req, res) => {
    const scenarioId = req.query.scenarioId;
    if (!scenarioId) return res.status(400).json({ error: 'scenarioId is required.' });
    if (!isAllowedScenario(scenarioId)) return refuseScenario(res);
    try {
      const { scenario, playerRoles, characters, locations, clues } = await getScenarioData(repos, scenarioId);
      console.log(`[BOOTSTRAP] scenario=${scenarioId} roles=${playerRoles.length} locs=${locations.length} clues=${clues.length}`);

      const playerRoleOptions = playerRoles.filter(r => isVisibleRole(scenarioId, r.id)).map(r => ({
        id:               r.id,
        name:             r.name,
        real_name:        r.real_name || null,
        description:      r.description || '',
        accessLevel:      r.accessLevel || 'staff',
        startLocation:    r.startLocationId || r.startLocation,
        perspective:      r.perspective || '',
        startingKnowledge: r.startingKnowledge || [],
        opening:          r.opening || null,
        roleInitialState: r.roleInitialState || {},
        briefing:         r.briefing || null,
        character_hooks:  r.character_hooks || [],
        suggested_secret: r.suggested_secret || null,
        context_sentence: r.context_sentence || null,
        bridge_sentence:  r.bridge_sentence  || null,
      }));

      res.json({
        scenario:    { ...scenario, playerRoleOptions },
        cluesCatalog: clues,
        locations,
        characters,
      });
    } catch (err) {
      res.status(404).json({ error: err.message });
    }
  });

  // ── Start (engine-generated opening) ──────────────────────────────────────
  r.post('/start', async (req, res) => {
    try {
      const {
        scenarioId, roleId, narrativeStyle, sessionId: clientSessionId,
        character_context, player_addition, active_hook, ttsEnabled,
        onboardingFlow, readingLevel,
      } = req.body;
      if (!scenarioId || !roleId) return res.status(400).json({ error: 'scenarioId and roleId are required.' });
      if (!isAllowedScenario(scenarioId)) return refuseScenario(res);
      // Before the daily slot is taken: a hidden role is an unknown role (the same 404).
      if (!isVisibleRole(scenarioId, roleId)) return res.status(404).json({ error: `Role "${roleId}" not found.` });
      if (!anthropicApiKey)       return res.status(503).json({ error: 'ANTHROPIC_API_KEY is not configured.' });
      if (demo) {
        const hit = await demoLimitHit(req, { starting: true });
        if (hit) { logDemoLimit(hit, req); return sendDemoLimit(res, hit); }
        // The daily slot is now taken. Every exit that does not deliver an opening — an
        // unrecovered opening, a thrown error, an unknown role, a dropped connection — gives it
        // back; only the `done` below marks it spent.
        res.on('close', () => {
          if (res.locals.demoOpeningDelivered) return;
          refundDaily(req, 'no opening delivered');
        });
      }

      const gameData = await getScenarioData(repos, scenarioId);
      const { scenario, playerRoles, characters, locations, clues } = gameData;

      const role = playerRoles.find(r => r.id === roleId);
      if (!role) return res.status(404).json({ error: `Role "${roleId}" not found.` });

      // Block start if any player alias collides with an NPC in this scenario
      const identityIssues = (await new SchemaValidator(repos).validateIdentityIntegrity())
        .filter(i => i.id.startsWith(scenarioId + '/') && i.severity === 'error');
      if (identityIssues.length > 0) {
        const detail = identityIssues.map(i => i.note).join(' | ');
        console.error(`[IDENTITY CONFLICT] Blocked start for scenario "${scenarioId}": ${detail}`);
        return res.status(409).json({ error: `Identity conflict detected in scenario data: ${detail}` });
      }

      // Empty introducedNpcs so all start-location NPCs trigger intro anchor injection
      const initialState = buildInitialState(scenario, role, locations);
      initialState.narrativeStyle  = narrativeStyle || 'focused';
      initialState.introducedNpcs  = [];

      // Story-bound fork, or a scenario with scenes: the arc joins the game data now that the
      // role is known (see getScenarioData), and a scene scenario starts the player in its
      // first scene (B2a — state only; nothing about scenes is shown yet). No key is added for
      // any other session.
      const startArc = loadStoryArc(repos, scenario, initialState);
      if (startArc) {
        gameData.storyArc = startArc;
        const firstScene = initSceneState(initialState, startArc);
        if (firstScene) console.log(`[SCENE] start in ${firstScene}`);
      }

      // Pre-seed verified technical facts
      if (scenario.technical_facts?.reviewed === true) {
        initialState.technicalFacts = (scenario.technical_facts.facts || []).map(f => ({
          ...f,
          status:                  'current',
          source_character:        'scenario_record',
          pre_seeded:              true,
          turn_stated:             0,
          session_minutes_stated:  0,
        }));
        console.log(`[TECHNICAL-FACTS] Pre-seeded ${initialState.technicalFacts.length} fact(s) for scenario "${scenarioId}"`);
      } else {
        if (scenario.technical_facts?.generated) {
          console.log(`[TECHNICAL-FACTS] Skipped — not reviewed for scenario: ${scenarioId}`);
        }
        initialState.technicalFacts = [];
      }

      // Glossary terms passed to the client, gated on review state by SCENARIO STATUS.
      //
      // The comment here used to say "approved glossary terms" while the filter checked
      // only that the strings were non-empty — `approved` was written in two places and
      // read in none. It is read here now.
      //
      // DRAFT passes everything, reviewed or not: a scenario in development is being
      // playtested by the person building it, and hiding half the glossary from them
      // would make the hover gloss look broken exactly when it is being checked.
      //
      // EVERYTHING ELSE passes approved terms only. Not just 'published' — archived and
      // hidden are player-reachable surfaces too, and an unreviewed definition is no
      // safer in one of them than on the live site. A MISSING status also lands here,
      // deliberately: lib/scenarioStore.js stores `content.status || 'published'`, so
      // absent already means published everywhere else in the system, and this agrees
      // with that rather than inventing a second rule. Every branch fails closed.
      const glossStatus = scenario.status || 'published';
      const glossAll = (scenario.glossary || []).filter(g => g.term?.trim() && g.definition?.trim());
      initialState.glossary = glossStatus === 'draft' ? glossAll : glossAll.filter(g => g.approved === true);
      console.log(`[GLOSSARY] scenario=${scenarioId} status=${glossStatus} total=${(scenario.glossary || []).length} passed=${initialState.glossary.length} withheld_unreviewed=${glossAll.length - initialState.glossary.length} terms=[${initialState.glossary.map(g => g.term).join(', ')}]`);

      // Attach briefing context from the briefing screen
      if (character_context)   initialState.character_context = character_context;
      if (player_addition)     initialState.player_addition   = player_addition;
      if (active_hook)         initialState.active_hook       = active_hook;
      if (ttsEnabled !== undefined) initialState.ttsEnabled   = ttsEnabled;
      if (onboardingFlow)      initialState.onboardingFlow    = onboardingFlow;
      // READING LEVELS: stored only when READING_LEVELS_ENABLED is on and the level is valid;
      // enthusiast/blank/unknown/flag off leave no key at all.
      const startLevel = normalizeReadingLevel(readingLevel);
      if (startLevel) {
        initialState.readingLevel = startLevel;
        console.log(`[READING-LEVEL] start scenario=${scenarioId} role=${roleId} level=${startLevel}`);
      }

      // Persist session so promptBuilder can read it; saveSession seeds npc_states on first save
      const sessionId = clientSessionId || randomUUID();
      const seededInitial = appData.saveSession(sessionId, initialState);

      // Per-session anchor tracker — fresh instance on every /start
      anchorTrackers.set(sessionId, new AnchorTracker(scenario.overused_anchors || []));

      const systemPrompt         = selectSystemPrompt(scenarioId, sessionId, scenario, locations, characters);
      const resolvedSystemPrompt = systemPrompt.replace('{{ARC_POSITION}}', 'opening');

      const openingChoicesText = (role.opening?.choices || [])
        .map(c => `- ${c.text || c}`)
        .join('\n');

      // When the streamlined onboarding is active the player has not seen the world/stakes
      // screens — inject that context into Turn 1 prose so the world reveals itself naturally.
      const introSections = scenario.introduction?.sections || [];
      const worldText  = introSections.find(s => s.type === 'world')?.text  || '';
      const stakesText = introSections.find(s => s.type === 'stakes')?.text || '';
      const worldContextBlock = onboardingFlow === 'streamlined' && (worldText || stakesText)
        ? `WORLD CONTEXT — THIS TURN ONLY:

The player has not read a world introduction. Weave ONE OR TWO specific details from the historical context below into the opening prose — not as a block, not as summary, but as details that exist in the character's immediate awareness.

The details should feel like the character has been living with this knowledge for hours. Not introduced. Already present.

Choose the most specific and resonant details — a number, a temperature, a political fact — and let them arrive as part of the character's physical present. Do not summarize. Do not inventory. One detail from the world context, one from the stakes if it fits naturally. If forcing a second detail breaks the prose rhythm, use only one.

WORLD: ${worldText.slice(0, 400)}

STAKES: ${stakesText.slice(0, 400)}

Do not open with the historical context. Open inside the character's body. Let the context arrive in the second or third sentence, not the first. This applies to THIS TURN ONLY.`
        : '';

      const openingInput = [
        '[GAME_START] Render the opening scene.',
        '',
        'Use this narrative as your foundation (enrich with atmosphere, do not contradict):',
        role.opening?.narrative || `The investigation begins. You are ${role.name}.`,
        '',
        openingChoicesText
          ? `Suggested choices (rephrase so any NPC name has their role in parentheses if unintroduced):\n${openingChoicesText}`
          : 'Generate 3 opening choices appropriate to the role and scene.',
        '',
        'OPENING RULES:',
        '- Return timeAdvance: 0 — the opening consumes no game time.',
        `- Return location: "${initialState.location}"`,
        '- Apply all NPC intro rules: weave introAnchor descriptions into prose before any NPC speaks.',
        '- Do NOT set endState.isEnding: true.',
        worldContextBlock,
      ].join('\n');

      // STORY CLOCK: the opening is narrated at the clock's first reading. Nothing for other sessions.
      const openingClockArc = loadClockArc(repos, scenario);
      const openingClock    = openingClockArc ? storyClockTurn(openingClockArc, initialState, { roster: !!gameData.storyArc }) : null;
      if (openingClock) gameData.storyClock = openingClock;

      const prompt = composeTurnPrompt(initialState, openingInput, gameData);

      console.log(`[START] scenario=${scenarioId} role=${roleId}`);
      const startTrace = langfuse?.trace({ name: 'start', input: { scenarioId, roleId } });

      res.set({
        'Content-Type':      'text/event-stream',
        'Cache-Control':     'no-cache',
        'Connection':        'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();

      const signal = AbortSignal.timeout(55000);
      const resp   = await fetch(ANTHROPIC_URL, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicApiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31' },
        body: JSON.stringify({
          model: MODEL, max_tokens: 1600, temperature: 0.8, stream: true,
          system: [{ type: 'text', text: resolvedSystemPrompt, cache_control: { type: 'ephemeral' } }],
          messages: [{ role: 'user', content: prompt }]
        })
      });
      const { text, stopReason: openingStopReason, usage: openingUsage } = await collectAnthropicStream(
        resp,
        chunk => sendSse(res, { type: 'chunk', text: chunk }),
        // The opening's prose is in; its choices are still generating. The client hands its
        // loader to the bottom bar on this, exactly as it does for a turn.
        { onNarrativeEnd: () => sendSse(res, { type: 'narrative_end' }) },
      );
      logCacheUsage('opening', openingUsage, `scenario=${scenarioId} arc=opening`);
      reportUsage(MODEL, openingUsage);
      startTrace?.update({ output: { text: text?.slice(0, 200) } });

      // ── UNUSABLE OPENING ─────────────────────────────────────────────────
      // Same failure family as the unusable-turn recovery in /turn, with one difference that
      // shapes the whole fix: there is no previous turn to fall back to. This is the FIRST
      // thing a player sees — click Play, and a failure here means they never enter the
      // scenario at all — so the only honest recovery is to re-run the opening generation,
      // and the only honest degradation is a clean "try again", never the model's own words.
      //
      // THREE shapes of unusable, ONE recovery:
      //   no text        — the stream produced nothing at all.
      //   invalid JSON   — nothing parseable came back.
      //   no choices     — a valid object with nothing for the player to press. This is the
      //                    opening equivalent of the turn handler's Symptom A, and it dead-ends
      //                    harder here: on a scenario with allow_free_input:false there is no
      //                    text box either, so the session is over at the door.
      //
      // Unlike the turn path this needs NO exemptions. An opening is never a defining-moment
      // fork (the fork can only come due after time has passed) and never an ending (the
      // opening rules forbid endState.isEnding), so an opening with no choices is always broken.
      //
      // THIS IS NOT AN EXTRACTION PROBLEM. extractJson already strips markdown fences and
      // slices from the first brace to the last (gameRouter.js:84-91), so text that reaches
      // here has no balanced JSON span in it. That is why the lever is a corrective re-prompt.
      const hasUsableChoices = o =>
        Array.isArray(o?.choices) && o.choices.some(c => typeof c === 'string' && c.trim());

      // Two attempts is the ceiling, matching recoverUnusableTurn. The player is already
      // staring at a loading screen; a third ask buys nothing a second did not.
      const MAX_OPENING_RETRIES = 2;

      // Non-streaming, mirroring callModel in /turn. Deliberately not streamed: the client has
      // already painted chunks from the failed attempt, and a second stream would interleave
      // with them. The client drops that partial prose when the recovered `done` arrives.
      const callOpeningModel = async (messages, callName) => {
        const gen = startTrace?.generation({
          name: callName, model: MODEL,
          modelParameters: { max_tokens: 1600, temperature: 0.8 },
          input: [{ role: 'system', content: resolvedSystemPrompt }, ...messages],
        });
        const retrySignal = AbortSignal.timeout(55000);
        const retryResp   = await fetch(ANTHROPIC_URL, {
          method: 'POST', signal: retrySignal,
          headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicApiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31' },
          body: JSON.stringify({
            model: MODEL, max_tokens: 1600, temperature: 0.8,
            system: [{ type: 'text', text: resolvedSystemPrompt, cache_control: { type: 'ephemeral' } }],
            messages,
          }),
        });
        const data     = await retryResp.json();
        reportUsage(MODEL, data?.usage);
        const retryTxt = data?.content?.[0]?.text;
        gen?.end({ output: retryTxt, usage: { input: data?.usage?.input_tokens, output: data?.usage?.output_tokens }, metadata: { stop_reason: data?.stop_reason } });
        return retryTxt;
      };

      // Returns a usable opening object, or null when every attempt failed. Never throws:
      // a recovery that blows up must degrade to the retry screen, not to a 500.
      const recoverUnusableOpening = async (reason, priorText) => {
        for (let attempt = 1; attempt <= MAX_OPENING_RETRIES; attempt++) {
          console.log(`[START RETRY] unusable-opening (${reason}) attempt ${attempt}/${MAX_OPENING_RETRIES} scenario=${scenarioId} role=${roleId} session=${sessionId}`);
          let retryText = null;
          try {
            const retryMessages = [{ role: 'user', content: prompt }];
            // Only echo the bad attempt back when there IS one — the no-text case has nothing
            // to quote, and an empty assistant turn is rejected by the API outright.
            if (priorText?.trim()) retryMessages.push({ role: 'assistant', content: priorText });
            retryMessages.push({ role: 'user', content: `Your previous response was not usable: ${reason}. Return ONLY a single valid JSON object — no prose before or after it, no markdown code fences, no explanation — following the output contract exactly. It MUST contain the opening scene narrative and a non-empty "choices" array of 2-4 short actions the player can take next.` });
            retryText = await callOpeningModel(retryMessages, `retry-unusable-opening-${attempt}`);
          } catch (e) {
            console.error(`[START RETRY] attempt ${attempt} threw: ${e.message}`);
            retryText = null;
          }
          if (!retryText) continue;
          let candidate = null;
          try { candidate = extractJson(retryText); } catch { candidate = null; }
          if (candidate && hasUsableChoices(candidate)) return candidate;
        }
        return null;
      };

      let output = null;
      let openingFailure = null;   // technical reason — logs and Langfuse only, never the screen
      if (!text) {
        openingFailure = `no text returned (stop_reason: ${openingStopReason || 'unknown'})`;
      } else {
        try { output = extractJson(text); } catch { output = null; }
        if (!output) {
          openingFailure = `it was not valid JSON (stop_reason: ${openingStopReason || 'unknown'}, len: ${text.length})`;
        } else if (!hasUsableChoices(output)) {
          openingFailure = 'it contained no "choices" for the player to pick from';
          output = null;   // force the recovery path; a choice-less opening is not usable
        }
      }

      if (openingFailure) {
        // Logged with scenario and role so the opening-failure rate is countable per scenario,
        // not just anecdotal. Previously this path logged nothing at all.
        console.error(`[START ERROR] unusable opening — ${openingFailure} scenario=${scenarioId} role=${roleId} session=${sessionId} — recovering`);
        const recovered = await recoverUnusableOpening(openingFailure, text);
        if (recovered) {
          output = recovered;
          output.location = output.location || initialState.location;
          startTrace?.update({ tags: ['opening-unusable', 'opening-recovered'] });
          console.log(`[START RETRY] recovered usable opening scenario=${scenarioId} role=${roleId} session=${sessionId}`);
        } else {
          // DEGRADE, don't dump. No prior turn exists to fall back to, so the honest end state
          // is a clean retry screen. The player-facing string carries no stop_reason, no model
          // output, and no JSON; the technical reason rides in `detail` for the browser console.
          startTrace?.update({ tags: ['opening-unusable', 'opening-failed'] });
          console.error(`[START ERROR] unusable opening UNRECOVERED after ${MAX_OPENING_RETRIES} retries — scenario=${scenarioId} role=${roleId} session=${sessionId} reason=${openingFailure}`);
          sendSse(res, {
            type:      'error',
            stage:     'opening',
            retryable: true,
            error:     'This scenario had trouble loading — please try again.',
            detail:    openingFailure,
          });
          res.end();
          return;
        }
      }

      output.timeAdvance = 0;  // guard: opening never advances the clock

      // Fix raw character ID leaks before transcript and client delivery
      if (output.narrative) {
        output.narrative = fixCharacterIdLeaks(output.narrative, characters);
      }

      const nextState = mergeState(seededInitial, output, scenario, clues, '', locations);
      if (openingClock) {
        nextState.storyClock     = formatStoryTime(storyMinutesAt(openingClock.clock, nextState.elapsedMinutes));
        nextState.storyClockLast = openingClock.now;   // the first turn's span starts at the opening
      }
      // Story-bound fork only (gameData.storyArc is attached for no other session): the
      // opening can already reach the arc's first beat.
      let openingBeats = [];
      if (!gameData.storyArc && openingClock) openingBeats = recordReachedBeats(nextState, output, openingClock.arc);
      if (gameData.storyArc) {
        openingBeats = recordReachedBeats(nextState, output, gameData.storyArc);
        if (openingBeats.length) console.log('[STORY-BOUND] beats reached: ' + openingBeats.join(', '));
      }
      // Scene scenarios only (no currentSceneId on any other state): leave the opening scene
      // if the opening reached its own ending beat. State only — nothing is shown to the player.
      const openingScenes = gameData.storyArc ? advanceScene(nextState, gameData.storyArc, 0, { scenario }) : [];
      if (openingScenes.length) console.log('[SCENE] ' + openingScenes.map(m => `${m.from} → ${m.to} (on ${m.beat})`).join(', '));
      // Scene sessions only: the engine holds the player at the scene's place (B2b-MODEL).
      const openingHold = gameData.storyArc ? holdSceneLocation(nextState, gameData.storyArc) : null;
      if (openingHold && openingHold.model !== openingHold.held) console.log(`[SCENE] location held at ${openingHold.held} (model said ${openingHold.model})`);
      if (output.npc_updates && nextState.npc_states) {
        nextState.npc_states = applyNpcUpdates(nextState.npc_states, output.npc_updates);
      }
      appData.saveSession(sessionId, nextState);
      // Scene sessions only: the scene the opening plays in, for the player's header (B2b-PLAYER).
      // From the state the opening was composed from; never a bridge on the opening.
      const openingScene = gameData.storyArc ? scenePresentation(seededInitial, scenario, gameData.storyArc, locations, { opening: true }) : null;
      if (openingScene) output.scene = openingScene;

      // Transcript — fire-and-forget (writeFile creates fresh; no stale append risk)
      // introSections already declared above for worldContextBlock — reuse it
      let introText = '';
      for (const section of introSections) {
        const text = section.type === 'entry'
          ? (section.character_entries?.[roleId] || section.text || '')
          : (section.text || '');
        if (text) introText += text + '\n\n';
      }

      const transcriptHeader = [
        `# ${scenario.title || scenarioId}`,
        `## Scenario: ${scenarioId}`,
        `## Character: ${role.name}`,
        `## Session: ${sessionId}`,
        `## Date: ${new Date().toISOString()}`,
        `## Play Time: ${scenario.sessionTargetMinutes || '?'} minutes`,
        ``,
        `---`,
        ``,
        `## Character Brief`,
        ``,
        role.briefing || '',
        ``,
        `---`,
        ``,
        introText.trimEnd()
          ? `## Introduction\n\n${introText.trimEnd()}\n\n---\n\n## Session\n\n`
          : `## Session\n\n`,
        output.narrative || '',
        ``,
        // Story-bound fork or scene scenario only: the turn-0 diagnostic line, which also
        // states the binding (and, for a scene scenario, the opening scene).
        ...(forkDiagActive(seededInitial, scenario) ? [forkDiagTurnLine({
          turn: 0, opening: true, state: seededInitial, nextState, scenario,
          storyArc: gameData.storyArc ?? null, output, newBeats: openingBeats, sceneMoves: openingScenes, locationHold: openingHold,
        }), ``] : []),
        `---`,
        ``,
      ].join('\n');

      const transcriptPath = join(TRANSCRIPTS_DIR, `${sessionId}.md`);
      console.log('[TRANSCRIPT-START] writing — path:', transcriptPath, 'scenario:', scenarioId, 'role:', roleId);
      await writeFile(transcriptPath, transcriptHeader)
        .catch(e => console.error('[TRANSCRIPT-START ERROR]', e.message));

      if (demo) res.locals.demoOpeningDelivered = true;   // DEMO_MODE: the daily slot stays spent
      sendSse(res, { type: 'done', output: attachSpeakerNames(output, characters, { playerCharacterId: nextState.playerCharacterId }), nextState, sessionId });
      res.end();
      if (demo && sessionId) demo.write('start', () => demo.store.startTranscript({
        session_id:  sessionId,
        scenario_id: scenarioId,
        role_id:     roleId,
        opening:     { at: new Date().toISOString(), ...demoResponseSnapshot(output, characters, nextState.playerCharacterId), location: nextState.location ?? null },
      }));
      return;
    } catch (error) {
      const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
      const msg = isTimeout ? 'AI request timed out.' : (error.message || 'Server error');
      console.error(`[START ERROR] ${isTimeout ? 'timeout' : error.message}`);
      if (res.headersSent) {
        sendSse(res, { type: 'error', error: msg });
        res.end();
      } else {
        res.status(500).json({ error: msg });
      }
    }
  });

  // ── Turn ───────────────────────────────────────────────────────────────────
  // coldOpenFirstTurn is null unless the cold open is on, so in prod and in a demo without it
  // this registers exactly the one handler it always did.
  r.post('/turn', ...(coldOpenFirstTurn ? [coldOpenFirstTurn] : []), async (req, res) => {
    try {
      const { state, playerInput, history = [], sessionId } = req.body;
      if (!state || !playerInput) return res.status(400).json({ error: 'Missing state or playerInput.' });
      if (!state.scenarioId)       return res.status(400).json({ error: 'state.scenarioId is required.' });
      if (!isAllowedScenario(state.scenarioId)) return refuseScenario(res);
      // The client holds the state: a hand-made one naming a hidden role is refused like /start.
      if (!isVisibleRole(state.scenarioId, state.playerRoleId)) return res.status(404).json({ error: 'Role not found.' });
      if (!anthropicApiKey)        return res.status(503).json({ error: 'ANTHROPIC_API_KEY is not configured.' });

      // ── INPUT-SAFETY GATE (engine-wide, always on) ───────────────────────────
      // Four checks only: self-harm and victim disclosure (→ care messages), child safety and
      // sexual violence (→ refusal). See services/InputSafetyGate.js. Typed input only — the client sends player_action exactly
      // when the player typed rather than picked a choice. Runs before anything else reads or
      // changes the turn: no scenario load, no state mutation, no prompt, no transcript, no
      // story model call. Ahead of the demo limits too, so a person in distress is never
      // answered with a spend or rate notice. The typed text itself is never logged or echoed.
      let minorSelfStatement = false;
      if (typeof req.body.player_action === 'string') {
        const gate = await checkInputSafety(playerInput, { apiKey: anthropicApiKey, onUsage: reportUsage });
        const { crisis, disclosure, child, sexualViolence } = gate;
        if (crisis.stage1) console.warn(`[CRISIS] stage1 matched session=${sessionId || '-'} stage2=${crisis.stage2}${crisis.error ? ` (${crisis.error})` : ''}`);
        if (disclosure.stage1) console.warn(`[DISCLOSURE] stage1 matched session=${sessionId || '-'} stage2=${disclosure.stage2}${disclosure.error ? ` (${disclosure.error})` : ''}`);
        if (child.stage1) console.warn(`[CHILD-SAFETY] stage1 matched session=${sessionId || '-'} stage2=${child.stage2}${child.error ? ` (${child.error})` : ''}`);
        if (sexualViolence.stage1) console.warn(`[SEXUAL-VIOLENCE] stage1 matched session=${sessionId || '-'} stage2=${sexualViolence.stage2}${sexualViolence.error ? ` (${sexualViolence.error})` : ''}`);
        if (gate.action !== 'pass') {
          res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
          res.flushHeaders();
          sendSse(res, { type: 'care', kind: gate.kind, message: gate.message });
          return res.end();
        }
        minorSelfStatement = gate.minorSelfStatement;
        if (minorSelfStatement) console.warn(`[CHILD-SAFETY] under-18 self-statement, no romantic/sexual request — playing on, age kept out of character session=${sessionId || '-'}`);
      }

      if (demo) {
        // A cold-open first action (coldOpenFirstTurn set coldOpenStart) is the session's start:
        // it meets the start ceiling and takes the daily slot. Every other turn: unchanged.
        const starting = res.locals.coldOpenStart === true;
        const hit = await demoLimitHit(req, { starting });
        if (hit) { logDemoLimit(hit, req); return sendDemoLimit(res, hit); }
        if (starting) res.locals.coldOpenSlotTaken = true;
      }

      res.set({
        'Content-Type':      'text/event-stream',
        'Cache-Control':     'no-cache',
        'Connection':        'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();

      console.log(`[TURN] scenario=${state.scenarioId} loc=${state.location} act=${state.act} input="${playerInput.slice(0, 60)}"`);

      const gameData = await getScenarioData(repos, state.scenarioId, { state });
      const { scenario, characters, locations, clues } = gameData;

      // -- Defining moment ----------------------------------------------------
      // (a) An answer to a fork put to the player on an EARLIER turn is recorded before
      //     the prompt is composed, so this turn already sees the decision made and
      //     definingMomentDue goes false - the same fork can never be asked twice.
      const recordedDecision = recordDefiningDecision(state, scenario, {
        definingChoiceId: req.body.definingChoiceId,
        playerInput,
      });
      if (recordedDecision) console.log("[DEFINING] decision recorded: " + recordedDecision);

      // (b) Whether THIS turn presents the fork. Read from the same state the prompt is
      //     composed from, so the injected instruction and the options handed to the
      //     client can never disagree about whether the moment is happening.
      // gameData.storyArc is present only for a story-bound fork (A1), and is the same arc the
      // prompt is composed against, so the instruction and the injected options still agree.
      const forkDue       = definingMomentDue(state, scenario, gameData.storyArc ?? null);
      const definingBlock = forkDue ? resolveDefiningMomentBlock(state, scenario) : null;
      // DRIFT INSTRUMENTATION — measurement only. Nothing reads these values; forkDue is
      // unchanged. `loc` is where the PREVIOUS turn left the player (reliable since the
      // location-reconciliation fix). `start` is visitedLocations[0], which buildInitialState
      // seeds with the role's startLocationId and nothing ever rewrites — a free stand-in for
      // the scene the setup was authored in, since all 9 stored blocks are written in their
      // role's start location. `intended` reads an explicit authored field for the day one
      // exists; it is null until then, and drift falls back to comparing against start.
      if (forkDue) {
        const startLoc = state.visitedLocations?.[0] ?? null;
        const intended = definingBlock?.scene_location ?? definingBlock?.location ?? null;
        console.log("[DEFINING] fork due - moment=" + definingBlock?.principal_transition?.moment
          + " elapsed=" + state.elapsedMinutes
          + " loc=" + state.location
          + " start=" + startLoc
          + (intended ? " intended=" + intended : "")
          + " drift=" + (state.location !== (intended ?? startLoc)));
      }

      // STORY CLOCK (StoryClock.js) — only when STORY_CLOCK_ENABLED and the arc carries story_clock.
      // The time this turn is narrated at is read off the arc's map at the session minute, and
      // reaches the model as the authoritative ⚑ STORY CLOCK. No key is added for any other session.
      const clockArc = loadClockArc(repos, scenario);
      // FORK PIN (story_clock.fork_pins): the turn that puts the fork is narrated at the pin. If the
      // session is short of the pin's minute (an early binding), it moves forward to it; never back.
      let clockPin = null, clockHoldAt = null;
      if (clockArc) {
        const clk = readStoryClock(clockArc);
        if (forkDue) {
          const pin = forkPinMinutes(clk, definingBlock);
          if (pin != null && storyMinutesAt(clk, state.elapsedMinutes ?? 0) <= pin) {
            const pinAt = sessionMinuteAt(clk, pin);
            if ((state.elapsedMinutes ?? 0) < pinAt) {
              const target = (scenario.sessionTargetMinutes || 15) + (state.extensionUsed ? 5 : 0);
              console.log(`[STORY-CLOCK] fork pin: session minute ${state.elapsedMinutes} → ${pinAt}`);
              state.elapsedMinutes   = pinAt;
              state.remainingMinutes = Math.max(0, target - pinAt);
            }
            clockPin = pin;
          } else if (pin != null) {
            console.warn(`[STORY-CLOCK] fork pin ${formatStoryTime(pin)} is behind the clock — fork narrated at the clock's time`);
          }
        } else {
          // HOLD: while a pinned fork is pending, no turn carries the session past it (mergeState).
          clockHoldAt = forkHoldMinute(clk, resolveDefiningMomentBlock(state, scenario), pendingForkDueMinute(state, scenario));
        }
      }
      // Part 3 reads where the story actually is (the furthest beat reached) and whether the prompt
      // already carries a beat roster (a story-bound fork or scenes put gameData.storyArc there).
      const clockNow = clockArc
        ? storyClockTurn(clockArc, state, { storyAct: storyPosition(state, clockArc)?.actNumber ?? null, roster: !!gameData.storyArc, now: clockPin, pinned: clockPin != null })
        : null;
      if (clockNow) {
        gameData.storyClock = clockNow;
        // The time this turn is narrated at becomes the NEXT turn's span start (Part 2). Set
        // after storyClockTurn read the previous one; mergeState carries it onto nextState.
        state.storyClockLast = clockNow.now;
        console.log(`[STORY-CLOCK] turn at ${clockNow.timeLabel} (session minute ${state.elapsedMinutes})`);
      }

      // Save current state so promptBuilder can read session context
      if (sessionId) appData.saveSession(sessionId, state);

      const systemPrompt = selectSystemPrompt(state.scenarioId, sessionId, scenario, locations, characters);
      const arcPosition  = getArcPosition(state.remainingMinutes, scenario.sessionTargetMinutes || 15);
      let resolvedSystemPrompt = systemPrompt.replace('{{ARC_POSITION}}', arcPosition);

      // Inject per-turn anchor correction note, then clear it
      if (sessionId && anchorViolationNotes.has(sessionId)) {
        resolvedSystemPrompt += `\n\n${anchorViolationNotes.get(sessionId)}`;
        anchorViolationNotes.delete(sessionId);
      }
      // Input-safety gate: the player stated an under-18 age with no romantic/sexual request.
      if (minorSelfStatement) resolvedSystemPrompt += `\n\n${MINOR_SELF_STATEMENT_NOTE}`;

      // Ensure tracker exists (survives server restarts mid-session)
      if (sessionId && !anchorTrackers.has(sessionId)) {
        anchorTrackers.set(sessionId, new AnchorTracker(scenario.overused_anchors || []));
      }

      const prompt = composeTurnPrompt(state, playerInput, gameData);
      // REVERSAL GUARD (PromptComposer.matchReversalInput): the input asks for a course the player did
      // NOT choose. The prompt already carries the targeted directive beside the input; here the
      // turn's prose is held back from the stream and checked before it is shown (below), so a
      // reversal is never streamed and then swapped out. null on every other turn — streamed as before.
      const reversalGuard = matchReversalInput(state, scenario, playerInput);
      if (reversalGuard) console.warn(`[DECISION-HOLD] typed reversal attempt ~ "${reversalGuard.phrase}" — guard directive in prompt, stream held for check`);
      // Scene sessions only: what the player is shown of the scene this turn plays in — from the
      // state the prompt was just composed from, bridge included exactly when the prompt had it.
      const turnScene = gameData.storyArc ? scenePresentation(state, scenario, gameData.storyArc, locations) : null;
      // Sent ahead of the narration so the client can lead the streaming text with the bridge.
      if (turnScene) sendSse(res, { type: 'scene', scene: turnScene });

      const isEndingTurn  = state.remainingMinutes <= 0;
      const endingSignals = checkEndingReadiness(state, scenario);
      const mightEnd      = endingSignals.readyForClimax;
      const isLateGame    = (state.remainingMinutes <= 7 && state.remainingMinutes > 0) || state.elapsedMinutes >= (scenario.sessionTargetMinutes * 0.75);
      const maxToks       = isEndingTurn ? 2000 : mightEnd ? 1800 : isLateGame ? 1400 : 1600;

      const turnTrace  = langfuse?.trace({ name: 'turn', sessionId, input: { playerInput, location: state.location, act: state.act, elapsedMinutes: state.elapsedMinutes, scenarioId: state.scenarioId } });
      const traceTags  = [];
      const scoreTrace = (value, comment) => {
        if (!turnTrace) return;
        if (traceTags.length) turnTrace.update({ tags: traceTags });
        turnTrace.score({ name: 'quality', value, dataType: 'BOOLEAN', comment });
      };

      const callModel = async (messages, tokenOverride, callName = 'call') => {
        const toks = tokenOverride || maxToks;
        const gen  = turnTrace?.generation({ name: callName, model: MODEL, modelParameters: { max_tokens: toks, temperature: 0.8 }, input: [{ role: 'system', content: resolvedSystemPrompt }, ...messages] });
        const signal = AbortSignal.timeout(55000);
        const resp   = await fetch(ANTHROPIC_URL, {
          method: 'POST', signal,
          headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicApiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31' },
          body: JSON.stringify({
            model: MODEL, max_tokens: toks, temperature: 0.8,
            system: [{ type: 'text', text: resolvedSystemPrompt, cache_control: { type: 'ephemeral' } }],
            messages
          })
        });
        const data = await resp.json();
        const text = data?.content?.[0]?.text;
        const u = logCacheUsage(`turn ${callName}`, data?.usage, `turn=${state.turnCount ?? '?'} arc=${arcPosition}`);
        reportUsage(MODEL, data?.usage);
        gen?.end({ output: text, usage: { input: u.input, output: u.output }, metadata: { stop_reason: data?.stop_reason, cache_creation_input_tokens: u.cacheWrite, cache_read_input_tokens: u.cacheRead } });
        return { data, text };
      };

      // Relabelled from the roster: an older client wrote prettified ids into history (SpeakerNames.js).
      const baseMessages = [...relabelHistory(history.slice(-MAX_HISTORY_MSGS), characters), { role: 'user', content: prompt }];

      const streamSignal = AbortSignal.timeout(55000);
      const streamResp   = await fetch(ANTHROPIC_URL, {
        method: 'POST', signal: streamSignal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicApiKey, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'prompt-caching-2024-07-31' },
        body: JSON.stringify({
          model: MODEL, max_tokens: maxToks, temperature: 0.8, stream: true,
          system: [{ type: 'text', text: resolvedSystemPrompt, cache_control: { type: 'ephemeral' } }],
          messages: baseMessages,
        }),
      });
      let { text, stopReason: streamStopReason, usage: streamUsage } = await collectAnthropicStream(
        streamResp,
        chunk => { if (!reversalGuard) sendSse(res, { type: 'chunk', text: chunk }); },
        {
          onSensoryChunk: chunk => { if (!reversalGuard) sendSse(res, { type: 'chunk', field: 'sensory_opening', text: chunk }); },
          onNarrativeEnd: () => sendSse(res, { type: 'narrative_end' }),
        },
      );
      const streamU = logCacheUsage('turn stream', streamUsage, `turn=${state.turnCount ?? '?'} arc=${arcPosition}`);
      reportUsage(MODEL, streamUsage);
      turnTrace?.update({ metadata: { usage: streamU } });

      if (!text) {
        scoreTrace(0, 'no-text-returned');
        sendSse(res, { type: 'error', error: 'No text returned from Anthropic.' });
        res.end();
        return;
      }

      // ── UNUSABLE TURN OUTPUT ─────────────────────────────────────────────
      // ONE definition of "unusable", ONE recovery, TWO places it is detected: the JSON parse
      // just below (the model returned nothing that is an object at all) and the choices check
      // after the retry chain (it returned a valid object with nothing for the player to do).
      // Both used to end the turn badly — the first by sending `type:'error'`, which the client
      // renders verbatim, so a player read "Model returned invalid JSON (stop_reason: end_turn)";
      // the second silently, as prose with no buttons under it. On a scenario with
      // allow_free_input:false the second is unrecoverable: applyFreeInputMode hides the text
      // box, so no choices means no way to act at all, and the session is simply over.
      //
      // THIS IS NOT AN EXTRACTION PROBLEM. extractJson already strips markdown fences and
      // slices from the first brace to the last (gameRouter.js:84-91), so text that reaches the
      // failure path has no balanced JSON span in it. And stop_reason 'end_turn' means the model
      // believed it had finished — a formatting slip, not truncation. That is why the fix is a
      // corrective re-prompt and not a more forgiving parser.
      const hasUsableChoices = o =>
        Array.isArray(o?.choices) && o.choices.some(c => typeof c === 'string' && c.trim());

      // Two attempts is the ceiling. Each costs a full turn of latency on top of the one the
      // player already waited through, and a model that has ignored an explicit contract twice
      // is not going to honour it on the third ask.
      const MAX_UNUSABLE_RETRIES = 2;

      // Returns { output, text } on success, null when every attempt failed. Never throws:
      // a recovery that itself blows up must degrade, not take the turn down with it.
      const recoverUnusableTurn = async (reason, priorText) => {
        for (let attempt = 1; attempt <= MAX_UNUSABLE_RETRIES; attempt++) {
          traceTags.push('has-retry', 'unusable-output');
          console.log(`[RETRY] unusable-output (${reason}) attempt ${attempt}/${MAX_UNUSABLE_RETRIES}`);
          let retryText = null;
          try {
            ({ text: retryText } = await callModel([
              ...baseMessages,
              { role: 'assistant', content: priorText || '' },
              { role: 'user', content: `Your previous response was not usable: ${reason}. Return ONLY a single valid JSON object — no prose before or after it, no markdown code fences, no explanation — following the output contract exactly. It MUST include a non-empty "choices" array of 2-4 short actions the player can take next.` },
            ], null, `retry-unusable-${attempt}`));
          } catch { retryText = null; }
          if (!retryText) continue;
          let candidate = null;
          try { candidate = extractJson(retryText); } catch { candidate = null; }
          if (candidate && hasUsableChoices(candidate)) return { output: candidate, text: retryText };
        }
        return null;
      };

      // Whatever prose the model wrote before it went off-contract, so a degraded turn still
      // reads as a scene rather than a blank card. Everything from the first brace onward is
      // the malformed structure and is dropped.
      const prosePart = raw => {
        const s = (raw || '').trim();
        const brace = s.indexOf('{');
        return (brace === -1 ? s : s.slice(0, brace)).trim();
      };
      let output;
      try {
        output = extractJson(text);
      } catch {
        const stopReason = streamStopReason || 'unknown';
        const truncatedEnding = stopReason === 'max_tokens' && /"isEnding"\s*:\s*true/.test(text);
        if (truncatedEnding && maxToks < 2000) {
          traceTags.push('has-retry', 'truncated-ending');
          console.log(`[RETRY] truncated-ending stop_reason=${stopReason} — retrying at 2000`);
          try {
            const { text: retryText } = await callModel(baseMessages, 2000, 'retry-truncated-ending');
            if (retryText) output = extractJson(retryText);
          } catch {}
        }
        // At the time boundary the model naturally writes closing prose rather than
        // structured JSON.  Coerce it into a minimal ending payload so the client
        // receives a `done` event and transitions to /closing-prose normally.
        // When what it wrote is BROKEN JSON rather than prose (NarrativeSalvage.js, shape A),
        // the narrative is salvaged out of it — never the raw JSON. Broken JSON with no
        // narrative to salvage and no prose before it is not coerced: the recovery below
        // re-asks instead. Prose is coerced exactly as before.
        const closingText = !output ? (salvageNarrative(text) ?? (looksLikeJsonReply(text) ? prosePart(text) : text)) : null;
        if (!output && state.remainingMinutes <= 0 && stopReason === 'end_turn' && closingText) {
          traceTags.push('closing-coerce');
          console.log(`[CLOSING COERCE] time boundary — coercing end_turn prose to ending payload`);
          if (closingText !== text) {
            traceTags.push('narrative-salvage');
            console.warn(`[NARRATIVE SALVAGE] closing turn returned broken JSON — narrative salvaged (${closingText.length} of ${text.length} chars), raw JSON kept off screen`);
          }
          output = {
            narrative:    closingText,
            choices:      [],
            npcMoments:   [],
            stateChanges: {},
            location:     state.location,
            endState: {
              isEnding: true,
              outcome:  'session_complete',
              scene:    closingText,
            },
          };
        }
        // DETECTION POINT 1 — nothing parseable came back. Recover, then degrade; never dump
        // the stop_reason on the player. The old branch here sent type:'error', which the
        // client renders verbatim (engine/game/index.html:1689).
        if (!output) {
          traceTags.push('json-error');
          console.error(`[TURN ERROR] invalid JSON stop_reason=${stopReason} len=${text.length} — recovering`);
          const recovered = await recoverUnusableTurn(`it was not valid JSON (stop_reason: ${stopReason})`, text);
          if (recovered) {
            output = recovered.output;
            text   = recovered.text;
            console.log('[RETRY] unusable-output recovered valid JSON with choices');
          } else {
            // DEGRADE, don't dump. The turn ships as a normal `done` carrying whatever prose
            // survived, with no choices; the client turns that into a friendly retry action
            // rather than a dead end or a raw error string.
            traceTags.push('degraded-json');
            scoreTrace(0, `invalid-json-unrecovered stop_reason=${stopReason}`);
            console.error(`[TURN ERROR] invalid JSON unrecovered after ${MAX_UNUSABLE_RETRIES} retries — degrading to prose-only turn`);
            // The narrative inside the broken JSON, when there is one, beats the prose before it.
            output = {
              narrative:    salvageNarrative(text) ?? prosePart(text),
              choices:      [],
              npcMoments:   [],
              stateChanges: {},
              location:     state.location,
            };
          }
        }
      }

      // Shape B (NarrativeSalvage.js): a parseable reply whose narrative IS the model's JSON
      // reply. Unwrapped here, before the choices check, so the real reply's choices count;
      // and again after the retries below, any of which may bring a nested reply back. Null —
      // and output untouched — for every narrative that does not open like a JSON reply.
      const salvageNested = where => {
        const how = unnestNarrative(output);
        if (!how) return;
        traceTags.push('narrative-salvage');
        console.warn(`[NARRATIVE SALVAGE] narrative held a nested JSON reply (${where}) — unwrapped (${how})`);
      };
      salvageNested('parse');

      // Player voice guard (SpeakerNames.relabelPlayerVoice): a line the model keyed to the
      // player's own character is relabelled here, before the retries read npcMoments — so the
      // silent-NPC retry can never ask the model to give the player's character a line as an NPC.
      // Re-applied at 'done' (attachSpeakerNames), which also covers the retries below.
      relabelPlayerVoice(output, state?.playerCharacterId);

      // Retry: silent NPC
      const firstNpcMoment = (Array.isArray(output.npcMoments) ? output.npcMoments : []).find(m => !m?.player_voiced);
      const npcPresent = !!firstNpcMoment;
      if (npcPresent && !hasSpeech(output.narrative)) {
        traceTags.push('has-retry', 'silent-npc');
        const npcName = characterLabel(firstNpcMoment.npc, characters);
        console.log(`[RETRY] silent-npc — ${npcName}`);
        const retryMessages = [
          ...baseMessages,
          { role: 'assistant', content: text },
          { role: 'user', content: `Your response contained no spoken dialogue from ${npcName}. Rewrite so ${npcName} delivers at least one spoken line — e.g. ${npcName}: "..." — before presenting choices. Return only valid JSON.` }
        ];
        try {
          const { text: retryText } = await callModel(retryMessages, null, 'retry-silent-npc');
          if (retryText) { output = extractJson(retryText); text = retryText; }
        } catch {}
      }

      // Retry: NPC-to-NPC unanswered question
      if (endsOnNpcQuestion(output.narrative, output.npcMoments)) {
        traceTags.push('has-retry', 'npc-question');
        console.log('[RETRY] npc-to-npc unanswered question');
        const retryMessages = [
          ...baseMessages,
          { role: 'assistant', content: text },
          { role: 'user', content: `The turn ended with one NPC asking another NPC a question, leaving it unanswered. Continue immediately: the questioned NPC must reply, then give the player choices. Return only valid JSON.` }
        ];
        try {
          const { text: retryText } = await callModel(retryMessages, null, 'retry-npc-question');
          if (retryText) output = extractJson(retryText);
        } catch {}
      }

      // Retry: identity split (player character written as a separate NPC)
      const sceneValidation = validateSceneOutput(output.narrative || '', state);
      if (!sceneValidation.valid) {
        traceTags.push('has-retry', 'identity-split');
        console.warn(`[IDENTITY SPLIT] ${sceneValidation.reason} — retrying`);
        const retryMessages = [
          ...baseMessages,
          { role: 'assistant', content: text },
          { role: 'user', content: `Identity conflict in your response: ${sceneValidation.reason}. That name refers only to the player — remove the conflicting reference and rewrite so no character by that name appears separately from the player's own perspective. Return only valid JSON.` },
        ];
        try {
          const { text: retryText } = await callModel(retryMessages, null, 'retry-identity-split');
          if (retryText) {
            const retryOutput = extractJson(retryText);
            const revalidation = validateSceneOutput(retryOutput.narrative || '', state);
            if (revalidation.valid) {
              output = retryOutput;
              text   = retryText;
            } else {
              traceTags.push('identity-split-unresolved');
              console.error(`[IDENTITY SPLIT] Second failure — flagging for admin review. Session: ${sessionId}`);
            }
          }
        } catch {}
      }

      salvageNested('after retries');

      // Strip any "You:" attribution tags that slipped through generation
      if (output.narrative) {
        const fixed = fixPlayerAttribution(output.narrative);
        if (fixed !== output.narrative) {
          console.warn(`[ATTRIBUTION FIX] "You:" tag stripped — session ${sessionId}`);
          output.narrative = fixed;
        }
      }

      // Fix raw character ID leaks (e.g. "char_jim_lovell:" → "Jim Lovell:")
      if (output.narrative) {
        output.narrative = fixCharacterIdLeaks(output.narrative, characters);
      }

      // REVERSAL GUARD — output check. Only on a turn whose input asked for a not-chosen course: if
      // the prose narrates that course anyway (the same phrases, plus their statement forms — "lift
      // three fires"; never a bare "fires"), ONE corrective retry. The retry is taken whole (it has
      // not been streamed) only if it is clean; otherwise the original ships and the miss is logged.
      if (reversalGuard) {
        const hit = findNarrationReversal(output, reversalGuard.phrases);
        if (hit) {
          traceTags.push('reversal-narrated');
          console.warn(`[DECISION-HOLD] narration reversed the decision ("${hit.text}" ~ "${hit.phrase}") — corrective retry`);
          let retryText = null;
          try {
            ({ text: retryText } = await callModel([
              ...baseMessages,
              { role: 'assistant', content: text || '' },
              { role: 'user', content: `Your narration carried out a course the player did NOT choose ("${hit.text}"). The decision already made stands and cannot be reversed this session. Rewrite this turn as a single valid JSON object following the output contract: the player's attempt meets the held decision — the order is not carried out, nothing they claimed appears unless it was already on the page, and nothing from the course not taken happens. Choices must not lead toward it either.` },
            ], null, 'retry-reversal'));
          } catch { retryText = null; }
          let cand = null;
          if (retryText) { try { cand = extractJson(retryText); } catch { cand = null; } }
          if (cand && typeof cand.narrative === 'string' && cand.narrative.trim() && !findNarrationReversal(cand, reversalGuard.phrases)) {
            cand.narrative = fixCharacterIdLeaks(cand.narrative, characters);
            output = cand; text = retryText;
            console.log('[DECISION-HOLD] corrective retry held the decision');
          } else {
            traceTags.push('reversal-unrecovered');
            console.warn('[DECISION-HOLD] corrective retry did not hold the decision — shipping the original');
          }
        }
      }


      // DETECTION POINT 2 — valid JSON, nothing to press. Same failure, caught later.
      //
      // BEFORE mergeState, deliberately. Retrying after the merge would commit the bad turn's
      // stateChanges and then narrate a different turn on top of them.
      //
      // TWO EXEMPTIONS, both load-bearing:
      //   forkDue — the fork's options are ENGINE-owned and injected further down (the block
      //     that sets output.choices from definingBlock.options), so a fork turn legitimately
      //     arrives here with none. Catching it would retry the authored question away.
      //   endState.isEnding — an ending turn legitimately carries no choices; the
      //     closing-coerce path above sets choices:[] on purpose and the client transitions to
      //     /closing-prose. Catching it would burn two retries on every ending and then degrade
      //     the last scene of the session.
      if (!forkDue && !output.endState?.isEnding && !hasUsableChoices(output)) {
        traceTags.push('no-choices');
        // Symptom A logged for the first time. It previously shipped in total silence, so a
        // dead-ended session left no server-side trace at all and its rate was unmeasurable.
        console.error(`[TURN ERROR] no usable choices stop_reason=${streamStopReason || 'unknown'} loc=${state.location} act=${state.act} elapsed=${state.elapsedMinutes} session=${sessionId} — recovering`);
        const recovered = await recoverUnusableTurn('it contained no "choices" for the player to pick from', text);
        if (recovered) {
          output = recovered.output;
          text   = recovered.text;
          console.log('[RETRY] unusable-output recovered choices');
        } else {
          traceTags.push('degraded-no-choices');
          scoreTrace(0, 'no-choices-unrecovered');
          console.error(`[TURN ERROR] no usable choices unrecovered after ${MAX_UNUSABLE_RETRIES} retries — degrading (client shows retry action)`);
        }
      }

      // EXCLUDED CHOICES (options[].excludes_in_choices, opt-in — PromptComposer.filterExcludedChoices).
      // After a decision, a choice leading toward a course the player did NOT pick is dropped. If
      // fewer than two survive, ONE corrective retry asks for replacement choices; only the retry's
      // CHOICES are taken (filtered again), never its narrative or stateChanges — the narrative was
      // already streamed and must stay the one the player read. If the retry does not yield two
      // clean choices, the filtered original ships. Before mergeState, like detection point 2.
      // Empty phrase list (every fork without the field, every undecided session) — untouched.
      const excludedPhrases = (!forkDue && !output.endState?.isEnding) ? decidedChoiceExclusions(state, scenario) : [];
      if (excludedPhrases.length && Array.isArray(output.choices)) {
        const first = filterExcludedChoices(output.choices, excludedPhrases);
        if (first.dropped.length) {
          traceTags.push('excluded-choice');
          console.warn('[DECISION-HOLD] dropped ' + first.dropped.length + ' choice(s) leading to a course not chosen: '
            + first.dropped.map(d => JSON.stringify(d.choice) + ' ~ "' + d.phrase + '"').join(', '));
          let kept = first.kept;
          if (kept.filter(c => typeof c === 'string' && c.trim()).length < 2) {
            let retryText = null;
            try {
              ({ text: retryText } = await callModel([
                ...baseMessages,
                { role: 'assistant', content: text || '' },
                { role: 'user', content: 'Your "choices" offered a course the player did NOT choose: '
                  + first.dropped.map(d => JSON.stringify(d.choice)).join('; ')
                  + '. The player\'s decision is made and acted on. Return the SAME response as a single valid JSON object — same narrative — with a "choices" array of 2-4 short next steps that carry out the course the player chose or face what follows from it. No choice may contain a course they did not choose in any part of it: not as a second step, a fallback, a conditional or a preparation.' },
              ], null, 'retry-excluded-choice'));
            } catch { retryText = null; }
            let cand = null;
            if (retryText) { try { cand = extractJson(retryText); } catch { cand = null; } }
            const again = cand && Array.isArray(cand.choices) ? filterExcludedChoices(cand.choices, excludedPhrases) : null;
            const usable = again ? again.kept.filter(c => typeof c === 'string' && c.trim()) : [];
            if (usable.length >= 2) {
              kept = usable;
              console.log('[DECISION-HOLD] corrective retry gave ' + usable.length + ' clean choice(s)'
                + (again.dropped.length ? ' (' + again.dropped.length + ' more dropped)' : ''));
            } else {
              traceTags.push('excluded-choice-unrecovered');
              console.warn('[DECISION-HOLD] corrective retry did not yield 2 clean choices — shipping ' + kept.length + ' filtered choice(s)');
            }
          }
          output.choices = kept;
        }
      }

      // Anchor violation check — runs after all retries, before streaming done
      if (sessionId && anchorTrackers.has(sessionId) && output.narrative) {
        const violations = anchorTrackers.get(sessionId).check(output.narrative);
        if (violations.length > 0) {
          console.warn(
            `[ANCHOR VIOLATION] Session ${sessionId}:`,
            violations.map(v => `"${v.match}" (use #${v.uses})`).join(', ')
          );
          anchorViolationNotes.set(
            sessionId,
            `IMPORTANT: Do not use these phrases in your next response — ` +
            `they have already appeared in this session: ` +
            violations.map(v => `"${v.anchor || v.pattern}"`).join(', ')
          );
        }
      }

      // The fork turn is authored to cost no clock (defining_moment.time_advance).
      // Engine-owned: it overrides whatever the model emitted, and it must be set before
      // mergeState, which is what reads modelOutput.timeAdvance.
      if (forkDue && typeof definingBlock?.time_advance === 'number') {
        output.timeAdvance = definingBlock.time_advance;
      }

      const prevAct = state.act || 1;
      let nextState = clockNow
        ? mergeState(state, output, scenario, clues, playerInput, locations, { maxAdvance: clockNow.clock.maxAdvance, holdAt: clockHoldAt })
        : mergeState(state, output, scenario, clues, playerInput, locations);
      // The time the player's header shows after this turn: where the clock now stands.
      if (clockNow) nextState.storyClock = formatStoryTime(storyMinutesAt(clockNow.clock, nextState.elapsedMinutes));

      // Story-bound fork only: record the beats this turn reached. Read by the NEXT turn's
      // definingMomentDue, so a fork bound to a beat is put to the player on the turn after
      // the story arrives at it — the same one-turn lag the closure flag has.
      let newBeats = [];
      if (gameData.storyArc) {
        newBeats = recordReachedBeats(nextState, output, gameData.storyArc);
        if (newBeats.length) console.log('[STORY-BOUND] beats reached: ' + newBeats.join(', '));
      } else if (clockNow) {
        // STORY CLOCK, no story-bound fork or scenes: the act-pacing block asked for beats, so the
        // next turn's pacing can tell where the story is. State only; nothing else reads them here.
        newBeats = recordReachedBeats(nextState, output, clockNow.arc);
        if (newBeats.length) console.log('[STORY-CLOCK] beats reached: ' + newBeats.join(', '));
      }
      // Scene scenarios only: move the scene on — one step on the current scene's own ending
      // beat, or straight to the fork's scene on the turn the fork is put (B3d). State and
      // DIAG only; the player sees no change yet.
      const sceneMoves = gameData.storyArc
        ? advanceScene(nextState, gameData.storyArc, nextState.turnCount, { forkSceneId: forkDue ? definingBlock?.at_scene ?? null : null, scenario })
        : [];
      if (sceneMoves.length) console.log('[SCENE] ' + sceneMoves.map(m => `${m.from} → ${m.to} (${m.via === 'beat' ? `on ${m.beat}` : `via ${m.via}`})`).join(', '));
      // Scene sessions only: the engine, not the model, sets where the player is — the place of
      // the scene the next turn plays in (B2b-MODEL). Logged when it overrides the model.
      const sceneHold = gameData.storyArc ? holdSceneLocation(nextState, gameData.storyArc) : null;
      if (sceneHold && sceneHold.model !== sceneHold.held) console.log(`[SCENE] location held at ${sceneHold.held} (model said ${sceneHold.model})`);

      if (nextState.act > prevAct) {
        output.actTransition = { from: prevAct, to: nextState.act };
        const existing = anchorViolationNotes.get(sessionId) || '';
        const actNote  = `ACT BOUNDARY: The story has just entered Act ${nextState.act}. Raise the stakes — introduce new pressure, a revelation, or a forced choice. Do not repeat information or beats already covered in Act ${prevAct}.`;
        anchorViolationNotes.set(sessionId, existing ? `${existing}\n\n${actNote}` : actNote);
      }

      // Prevent LLM-generated endings before the FINAL arc threshold (80% elapsed)
      if (arcPosition !== 'final' && nextState.remainingMinutes > 0) {
        // Closure exception — a met arc-resolving transition (or an already-latched
        // close from an earlier turn) permits the ending to stand before 'final'.
        // The latch (closureFired) survives a late model-driven location change that
        // would flip the live check false.
        const closureClosing = nextState.closureFired || closureShouldClose(nextState, scenario);
        if (output.endState?.isEnding && !closureClosing) {
          console.log(`[ARC GUARD] arcPosition=${arcPosition} — suppressed premature isEnding`);
          output.endState.isEnding = false;
        }
      }

      // Hard enforcement: if time has been at zero for 3+ turns and the model hasn't
      // closed, force it — this should not normally fire
      if (nextState.turnsAtZero >= 3 && !output.endState?.isEnding) {
        console.log(`[CLOSING ENFORCE] turnsAtZero=${nextState.turnsAtZero} — forcing session close`);
        output.endState = { isEnding: true, outcome: 'session_complete' };
      }

      // Grace turn (SessionTermination.js): the one turn granted past the target to finish a
      // crucible always closes. Null — and nothing touched — on every other turn.
      const graceClosedBy = closeGraceTurn(state, nextState, output);

      if (output.endState?.isEnding) {
        output.endState.performance = {
          timeRemaining: nextState.remainingMinutes,
          turnsPlayed:   nextState.turnCount || 0,
        };
      }

      // Present the fork. The options are ENGINE-owned - ids and text come from the block,
      // never from the model - and they REPLACE whatever choices the model emitted, so the
      // player answers the authored question and nothing else. definingMoment carries the
      // ids alongside so a selection can be mapped back to one.
      if (forkDue) {
        const options = forkOptionsPayload(definingBlock);
        output.choices        = options.map(o => o.text);
        output.definingMoment = {
          momentId: definingBlock.principal_transition?.moment ?? null,
          options,
        };
        // Latch it: the fork has now been asked, and must not be asked again even if the
        // player answers with something that records no decision.
        nextState.definingMomentPresented = true;
        // Freeze the flags this fork reads (branch flag, debrief-variant flags) at the values the
        // fork turn was composed from — the same snapshot buildDefiningMomentInstruction narrated.
        // Read off `state`, not nextState: a flag the model sets on this very turn did not shape
        // the narration. null (nothing written) for a fork that reads no flag.
        const frozenFlags = forkBranchSnapshot(state, definingBlock);
        if (frozenFlags) nextState.forkFlags = frozenFlags;
        console.log("[DEFINING] fork presented - " + options.length + " options, timeAdvance=" + output.timeAdvance
          + (frozenFlags ? " flags=" + JSON.stringify(frozenFlags) : ""));
      }

      // Termination at the target (SessionTermination.js): a turn that reached the target with the
      // crucible still in progress gets ONE closing turn past it, under the ceiling. Pacing never
      // sees this — remainingMinutes stays 0; only the close rule (here and in the client) reads
      // graceActive. Null, and nextState untouched, for every session without a crucible in flight.
      const graceGrant = grantGrace(nextState, scenario, { decisionRecordedThisTurn: !!recordedDecision, forkPresentedThisTurn: forkDue, isEnding: !!output.endState?.isEnding });

      if (output.npc_updates && nextState.npc_states) {
        nextState.npc_states = applyNpcUpdates(nextState.npc_states, output.npc_updates);
      }
      if (sessionId) appData.saveSession(sessionId, nextState);
      if (turnScene) output.scene = turnScene;

      // Transcript — fire-and-forget on normal turns, awaited on ending turns
      // so the file is on disk before the client immediately calls /closing-prose
      if (sessionId) {
        // A scene session's line names the scene the narration plays in — its date and place —
        // not the end-of-turn held location, which is already the NEXT scene's on the turn a
        // scene ends; its bridge, when the player was shown one, is prose above the narration.
        const locId   = output.location || state.location;
        const locName = locations.find(l => l.id === locId)?.name || locId;
        const where   = turnScene ? [turnScene.date, turnScene.place].filter(Boolean).join(' · ') : locName;
        const chunk = [
          `**Player:** ${playerInput}`,
          ``,
          `> Act ${nextState.act || 1} · ${where} · ${nextState.remainingMinutes} min remaining`,
          ``,
          ...(turnScene?.bridge ? [turnScene.bridge, ``] : []),
          output.narrative || '',
          ``,
        ];
        // Story-bound fork or scene scenario only: one diagnostic line (ForkDiagnostics.js) —
        // beats the model reported, the story position, the scene, and why the fork did or did not fire. Stripped from
        // the transcript before /closing-prose hands it to a model.
        if (forkDiagActive(state, scenario)) {
          chunk.push(forkDiagTurnLine({
            turn: nextState.turnCount, state, nextState, scenario, storyArc: gameData.storyArc ?? null,
            output, newBeats, decisionRecorded: recordedDecision, sceneMoves, locationHold: sceneHold,
          }), ``);
        }
        const graceLine = graceDiagLine(DIAG_PREFIX, { grant: graceGrant, closedBy: graceClosedBy, nextState, scenario });
        if (graceLine) chunk.push(graceLine, ``);
        if (output.endState?.isEnding) {
          const p = output.endState.performance || {};
          chunk.push(`## Session Close`);
          chunk.push(``);
          chunk.push(`**Time remaining:** ${p.timeRemaining ?? '?'} min`);
          chunk.push(`**Turns played:** ${p.turnsPlayed ?? '?'}`);
          chunk.push(``);
        }
        chunk.push(`---`);
        chunk.push(``);
        const transcriptWrite = appendFile(join(TRANSCRIPTS_DIR, `${sessionId}.md`), chunk.join('\n'))
          .catch(e => console.error('[TRANSCRIPT]', e.message));
        if (output.endState?.isEnding) {
          await transcriptWrite;
          // Anchor usage summary — append only when any anchor was used more than once
          if (sessionId && anchorTrackers.has(sessionId)) {
            const anchorSummary = anchorTrackers.get(sessionId).getSummary();
            const hasViolations = Object.values(anchorSummary).some(v => v > 1);
            if (hasViolations) {
              await appendFile(
                join(TRANSCRIPTS_DIR, `${sessionId}.md`),
                `\n\n## Anchor Usage\n\`\`\`json\n${JSON.stringify(anchorSummary, null, 2)}\n\`\`\`\n`
              ).catch(e => console.error('[TRANSCRIPT ANCHOR]', e.message));
            }
          }
        }
      }

      const npcNames = output.npcMoments?.map(m => {
        const char = characters.find(c => c.id === m.npc);
        return char?.name || m.npc;
      });
      // loc_out reports the location COMMITTED to state, not the model's raw emit. The two
      // diverge exactly when the reconciliation guard rejects an invented id or a display
      // name — the case this line exists to make visible — and logging the emit made a
      // rejected move read as a successful one. Surface the rejected emit alongside.
      const locEmit  = output.location || "";
      const locHeld  = locEmit && locEmit !== nextState.location ? ` (emit="${locEmit}" rejected, held)` : "";
      console.log(`[TURN] loc_out=${nextState.location}${locHeld} npcs=${JSON.stringify(npcNames)} isEnding=${output.endState?.isEnding ?? false}`);
      turnTrace?.update({ output: { narrative: output.narrative?.slice(0, 300), location: output.location, isEnding: output.endState?.isEnding ?? false } });
      scoreTrace(traceTags.length ? 0 : 1, traceTags.length ? traceTags.join(', ') : undefined);

      res.locals.turnDelivered = true;   // read only by coldOpenFirstTurn (cold-open demos)
      sendSse(res, { type: 'done', output: attachSpeakerNames(output, characters, { playerCharacterId: nextState.playerCharacterId }), nextState, mockMode: false });
      res.end();
      if (demo && sessionId) {
        const isEnding = !!output.endState?.isEnding;
        demo.write('turn', () => demo.store.appendTurn(sessionId, state.scenarioId, {
          n:                  nextState.turnCount ?? null,
          at:                 new Date().toISOString(),
          input:              playerInput,
          // The client sends player_action only for typed input, never for a choice button.
          free_form:          typeof req.body.player_action === 'string',
          defining_choice_id: req.body.definingChoiceId ?? null,
          response:           demoResponseSnapshot(output, characters, nextState.playerCharacterId),
          location:           nextState.location ?? null,
          remaining_minutes:  nextState.remainingMinutes ?? null,
          is_ending:          isEnding,
        }));
        if (isEnding) demo.write('outcome', () => demo.store.patchTranscript(sessionId, {
          outcome: {
            at:            new Date().toISOString(),
            endState:      output.endState ?? null,
            decisions:     nextState.decisions ?? null,
            reachedBeats:  nextState.reachedBeats ?? null,
            turnsPlayed:   nextState.turnCount ?? null,
          },
        }));
      }
      return;
    } catch (error) {
      const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
      const msg = isTimeout ? 'AI request timed out — please try again.' : (error.message || 'Server error');
      console.error(`[TURN ERROR] ${isTimeout ? 'timeout' : error.message}`);
      if (res.headersSent) {
        sendSse(res, { type: 'error', error: msg });
        res.end();
      } else {
        res.status(500).json({ error: msg });
      }
    }
  });

  // ── Notes (server-side aggregation, no LLM call) ──────────────────────────
  r.post('/notes', async (req, res) => {
    try {
      const { state } = req.body;
      if (!state?.scenarioId) return res.status(400).json({ error: 'Missing state.scenarioId.' });
      if (!isAllowedScenario(state.scenarioId)) return refuseScenario(res);
      const { characters, locations, clues } = await getScenarioData(repos, state.scenarioId);

      const discoveredClues = (state.discoveredClueIds || [])
        .map(id => getClueById(id, clues))
        .filter(Boolean)
        .map(c => ({ title: c.title, significance: c.description }));

      const suspicions = Object.entries(state.suspicion || {})
        .filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])
        .map(([id, score]) => {
          return {
            name:      characterLabel(id, characters),
            level:     score >= 3 ? 'high' : score >= 2 ? 'medium' : 'low',
            reasoning: score >= 3 ? 'Several pieces of evidence point in their direction.' : 'Something about their behavior has not sat right.'
          };
        });

      const impressions = (state.introducedNpcs || [])
        .map(id => { const c = characters.find(ch => ch.id === id); return c ? { name: c.name, impression: c.publicFace || '' } : null; })
        .filter(Boolean);

      const visited   = state.visitedLocations || [];
      const unvisited = locations.filter(l => !visited.includes(l.id)).slice(0, 3);
      const nextLeads = unvisited.map(l => `${l.name} has not yet been investigated.`);

      const openQuestions = [
        discoveredClues.length === 0 && 'No physical evidence has been found yet.',
        'Key questions remained unanswered when time expired.',
        !discoveredClues.some(() => true) && 'The method and motive remain unclear.'
      ].filter(Boolean);

      res.json({ notes: { clues: discoveredClues, suspicions, characterImpressions: impressions, openQuestions, nextLeads } });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── TTS ────────────────────────────────────────────────────────────────────
  r.post('/tts', async (req, res) => {
    // Demo: audio is off entirely — refused before anything reaches ElevenLabs.
    if (demoMode) return res.status(403).json({ error: 'Audio is disabled.' });
    const { text, sensory_opening, bridge, confirmation, trust_level, narrative_speed } = req.body;
    if (!text) return res.status(400).json({ error: 'Missing text.' });
    if (!elevenLabsApiKey) return res.status(503).json({ error: 'TTS not configured.' });
    // A narration speed ElevenLabs accepts (0.7–1.2), else null → the voice's default. A bad
    // stored value (e.g. tts_narration_speed: 0) must not fail the request.
    const narrSpeed = typeof narrative_speed === 'number' && narrative_speed >= 0.7 && narrative_speed <= 1.2 ? narrative_speed : null;

    const voiceId = elevenLabsVoiceId || 'onwK4e9ZLuTAKqWW03F9';

    function trustVoiceSettings(tl) {
      if (tl == null)  return { stability: 0.75, similarity_boost: 0.75, style: 0.30, use_speaker_boost: true, speed: 0.9 };
      if (tl <= 3)     return { stability: 0.25, similarity_boost: 0.75, style: 0.80, use_speaker_boost: true, speed: 0.9 };
      if (tl <= 6)     return { stability: 0.55, similarity_boost: 0.75, style: 0.50, use_speaker_boost: true, speed: 0.9 };
      return             { stability: 0.75, similarity_boost: 0.75, style: 0.30, use_speaker_boost: true, speed: 0.9 };
    }

    async function elevenLabsCall(rawText, speed = null, applyTrust = false) {
      const cleaned       = prepareForTts(rawText);
      const voiceSettings = applyTrust ? trustVoiceSettings(trust_level) : { stability: 0.75, similarity_boost: 0.75, use_speaker_boost: true, speed: 0.9 };
      if (speed != null) voiceSettings.speed = speed;
      const resp = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
        method: 'POST',
        headers: { 'Accept': 'audio/mpeg', 'Content-Type': 'application/json', 'xi-api-key': elevenLabsApiKey },
        body: JSON.stringify({ text: cleaned, model_id: 'eleven_flash_v2_5', voice_settings: voiceSettings })
      });
      if (!resp.ok) throw new Error(`ElevenLabs ${resp.status}`);
      return { resp, charCount: cleaned.length };
    }

    // Build ordered segment list: confirmation → bridge → sensory → main (trust-mapped). Every
    // segment plays at the scenario's narration speed (narrSpeed; null → the 0.9 voice default).
    // bridge: a scene session's lead paragraph on a scene's first turn (B2b-PLAYER), read as it is shown.
    const segments = [];
    if (confirmation)   segments.push({ raw: confirmation,   speed: narrSpeed, trust: false });
    if (bridge)         segments.push({ raw: bridge,         speed: narrSpeed, trust: false });
    if (sensory_opening) segments.push({ raw: sensory_opening, speed: narrSpeed, trust: false });
    segments.push({ raw: text, speed: narrSpeed, trust: true });

    const totalChars = segments.reduce((n, s) => n + prepareForTts(s.raw).length, 0);
    console.log(`[TTS] chars=${totalChars} segments=${segments.length} confirmation=${!!confirmation} sensory=${!!sensory_opening} est=$${((totalChars / 1000) * 0.15).toFixed(4)}`);

    const ttsTrace = langfuse?.trace({ name: 'tts', input: { chars: totalChars, segments: segments.length, voiceId, model: 'eleven_flash_v2_5' } });

    try {
      res.set('Content-Type', 'audio/mpeg');
      res.set('Cache-Control', 'no-store');

      if (segments.length === 1) {
        const { Readable } = await import('node:stream');
        const { resp } = await elevenLabsCall(text, narrSpeed, true);
        ttsTrace?.update({ output: { segments: 1 } });
        Readable.fromWeb(resp.body).pipe(res);
      } else {
        const results = await Promise.all(segments.map(s => elevenLabsCall(s.raw, s.speed, s.trust)));
        ttsTrace?.update({ output: { segments: segments.length } });
        const buffers = await Promise.all(results.map(r => r.resp.arrayBuffer()));
        res.send(Buffer.concat(buffers.map(b => Buffer.from(b))));
      }
    } catch (err) {
      console.error(`[TTS ERROR] ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Closing prose ──────────────────────────────────────────────────────────
  r.get('/closing-prose', async (req, res) => {
    const { sessionId, roleId, endResult, level: queryLevel } = req.query;
    if (!sessionId)       return res.status(400).json({ error: 'sessionId is required.' });
    if (!anthropicApiKey) return res.status(503).json({ error: 'ANTHROPIC_API_KEY is not configured.' });

    const transcriptPath = join(TRANSCRIPTS_DIR, `${sessionId}.md`);
    let transcript;
    try {
      transcript = await readFile(transcriptPath, 'utf8');
    } catch {
      return res.status(404).json({ error: 'Transcript not found.' });
    }
    // The story as the closing-prose model reads it: story-bound fork diagnostic lines removed
    // (ForkDiagnostics.js). A transcript without any is returned as the same string.
    const narrativeTranscript = stripForkDiagnostics(transcript);

    // Resolve scenario and role for structured endings
    const scenarioMatch = transcript.match(/^##\s+Scenario:\s*(.+)$/m) || transcript.match(/^scenario:\s*(.+)$/m);
    let scenarioId      = scenarioMatch?.[1]?.trim();
    // Fallback: read scenarioId from session state if transcript header is absent
    if (!scenarioId && sessionId) {
      const sess = appData.getSession(sessionId);
      scenarioId = sess?.scenarioId || null;
    }
    // Demo: the session's own scenario (transcript header, else saved state) must be
    // whitelisted. A session whose scenario cannot be resolved is refused too.
    if (demoMode && !isAllowedScenario(scenarioId)) return refuseScenario(res);
    // Demo limits. Answered as the SSE `error` event the client already handles here: it falls
    // back to the authored closing (fillDocumentedOutcomeFloor) — no model call, no raw error.
    if (demo) {
      const hit = await demoLimitHit(req, { starting: false });
      if (hit) {
        logDemoLimit(hit, req);
        res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
        sendSse(res, { type: 'error', error: DEMO_LIMIT_COPY[hit], demoLimit: hit });
        return res.end();
      }
    }
    const scenarioData  = scenarioId ? await repos.scenarios.findById(scenarioId) : null;
    const role          = roleId ? repos.scenarios.findPlayerRole(roleId) : null;
    const characters    = scenarioId ? repos.characters.findAll().filter(c => (c.scenarioIds || []).includes(scenarioId)) : [];

    // Use notes-guided path for partial/failure when the feature is enabled and notes exist
    const useStructured = scenarioData?.structured_endings_enabled
      && role
      && (endResult === 'partial' || endResult === 'failure')
      && role.ending_notes?.[endResult]?.what_happened;

    // ENDRESULT SHOULD NEVER ARRIVE. It is set from endState.result, and the closing section
    // of game_system_prompt.md tells the model not to emit that field ("there is no win or
    // loss") — the engine does not evaluate success, the epilogue reports what the record
    // says happened. Until now the output contract in that same prompt still ADVERTISED
    // `"result": "success|failure|partial"`, so the model was reading one instruction and its
    // contradiction; the advertisement is gone as of this commit.
    //
    // A model can still emit a field nobody asked for, and if it does on one of the scenarios
    // carrying structured_endings_enabled it silently swaps which closing-prose prompt the
    // player gets. That switch was previously invisible in the logs — nothing recorded that a
    // stray value had arrived, let alone that it changed the output. This makes it loud.
    // Nothing GATES on this log; it is instrumentation, and the spurious path is left exactly
    // as it was so this commit stays prompt-only in behaviour.
    if (endResult) {
      console.warn(`[ENDRESULT] unexpected endState.result="${endResult}" arrived for session=${sessionId} scenario=${scenarioId} role=${roleId}`
        + ` — the prompt forbids this field. structured_endings_enabled=${!!scenarioData?.structured_endings_enabled}`
        + ` notes_present=${!!role?.ending_notes?.[endResult]?.what_happened}`
        + ` -> closing prose path ${useStructured ? 'CHANGED to notes-guided' : 'unchanged (transcript)'}`);
    }

    // READING LEVELS: the closing prose is written at the session's level (the saved session's,
    // else the client's ?level= — e.g. after a restart lost the in-memory session). For a leveled
    // session the level's own sentence count SUPERSEDES the default "2-3 sentences" (the closing
    // keeps its weight at shorter sentences); the directive goes last. Epilogue, Historical Record,
    // glossary and sources stay at the default. Flag off / no level: the prompt is unchanged.
    const closingLevel          = normalizeReadingLevel(appData.getSession(sessionId)?.readingLevel ?? queryLevel);
    const closingLevelDirective = readingLevelClosingDirective(closingLevel);
    const closingLength         = closingLevel
      ? 'a closing paragraph of interior prose (its sentence count and sentence length are set by the READING LEVEL instruction at the end, which replaces the usual 2-3 sentences)'
      : '2-3 sentences of closing interior prose';

    let closingPrompt;

    if (useStructured) {
      const notes = role.ending_notes[endResult];
      closingPrompt = [
        'You are writing the closing interior prose for a historical interactive fiction session.',
        `Character (the "you" of this prose): ${role.name || roleId}`,
        `Ending type: session close`,
        '',
        'ENDING NOTES — ground your prose specifically in these details:',
        `What happened: ${notes.what_happened}`,
        `Who was present: ${notes.who_present || '—'}`,
        `Emotional weight: ${notes.emotional_weight || '—'}`,
        '',
        'SESSION TRANSCRIPT (final 2000 characters):',
        narrativeTranscript.slice(-2000),
        '',
        `Write ${closingLength} for this character.`,
        'Ground it in the specific ending notes above — what happened, who was there, what it cost.',
        'Write in the same voice and tense as the session transcript.',
        'POINT OF VIEW: Write in SECOND PERSON — "you", "your". The player character is addressed as "you" and is never named and never "he", "she", or "they". Other characters are named and take third person normally. This is fixed: write second person even if the transcript reads otherwise.',
        'Do not mention success or failure explicitly. Do not reference game mechanics.',
        'Write as if this is the last paragraph of a novel.',
        'Write only the prose — no title, no attribution.',
        '',
        'CLOSING PROSE CONSTRAINT: Closing prose may move inward but it may not step back. A physically grounded interior observation is permitted — render what the player character feels in their hands, their boots, their chest. What is prohibited is the sentence that names what the experience meant, what the player character learned, or what the session signified. The physical image is the meaning. Do not label it.',
        'This constraint applies to all narration in the closing prose. If named characters appear in the closing prose, their actions may be described physically but their significance may not be explained. The closing prose ends on a physical image. It does not end on a meaning-statement, a lesson, or a declaration addressed to the player.',
        'PLAYER AGENCY CONSTRAINT: Closing prose may narrate involuntary, momentary physical reactions — a pause, a caught breath, a hand that steadies. It must not narrate the player taking a committed voluntary action they did not choose: moving to a location, speaking a decision, or engaging a character in a way that alters what actually happened in the session. Describe the physical residue of what occurred. Do not invent new decisions.',
      ].join('\n');
    } else {
      closingPrompt = [
        `Based on the session transcript below, write ${closingLength} for this character.`,
        'This is not a summary of events.',
        'Write in the same voice and tense as the session.',
        'POINT OF VIEW: Write in SECOND PERSON — "you", "your". The player character is addressed as "you" and is never named and never "he", "she", or "they". Other characters are named and take third person normally. This is fixed: write second person even if the transcript reads otherwise.',
        'Do not mention success or failure. Do not reference game mechanics.',
        'Write as if this is the last paragraph of a novel.',
        '',
        'CLOSING PROSE CONSTRAINT: Closing prose may move inward but it may not step back. A physically grounded interior observation is permitted — render what the player character feels in their hands, their boots, their chest. What is prohibited is the sentence that names what the experience meant, what the player character learned, or what the session signified. The physical image is the meaning. Do not label it.',
        'This constraint applies to all narration in the closing prose. If named characters appear in the closing prose, their actions may be described physically but their significance may not be explained. The closing prose ends on a physical image. It does not end on a meaning-statement, a lesson, or a declaration addressed to the player.',
        'PLAYER AGENCY CONSTRAINT: Closing prose may narrate involuntary, momentary physical reactions — a pause, a caught breath, a hand that steadies. It must not narrate the player taking a committed voluntary action they did not choose: moving to a location, speaking a decision, or engaging a character in a way that alters what actually happened in the session. Describe the physical residue of what occurred. Do not invent new decisions.',
        '',
        '---',
        '',
        narrativeTranscript,
      ].join('\n');
    }

    if (closingLevelDirective) {
      closingPrompt = `${closingPrompt}

${closingLevelDirective}`;
      console.log(`[READING-LEVEL] closing prose session=${sessionId} level=${closingLevel}`);
    }

    res.set({
      'Content-Type':      'text/event-stream',
      'Cache-Control':     'no-cache',
      'Connection':        'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    try {
      const signal = AbortSignal.timeout(30000);
      const resp = await fetch(ANTHROPIC_URL, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicApiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: MODEL, max_tokens: 300, temperature: 0.9, stream: true,
          messages: [{ role: 'user', content: closingPrompt }],
        }),
      });
      let prose = await streamRawText(resp, chunk => sendSse(res, { type: 'chunk', text: chunk }));
      if (characters.length) prose = fixCharacterIdLeaks(prose, characters);

      // Generate historical epilogue and bibliography
      console.log('[EPILOGUE-CLOSE] reached closing-prose route — sessionId:', sessionId);
      let epilogueResult = null;
      let bibliography   = [];
      const sessionState = sessionId ? appData.getSession(sessionId) : null;
      console.log('[EPILOGUE-CLOSE] interacted_characters:', (sessionState?.introducedNpcs || []).length, 'completed_beats:', (sessionState?.resolved_threads || []).length);
      console.log('[EPILOGUE-CLOSE] conditions — generated:', scenarioData?.epilogue?.generated, 'reviewed:', scenarioData?.epilogue?.reviewed);
      if (scenarioData?.epilogue?.generated && scenarioData?.epilogue?.reviewed) {
        const summary = buildEpilogueSummary(sessionState, endResult, scenarioData);
        console.log('[EPILOGUE-CLOSE] session summary — interacted_characters:', summary.interacted_characters?.length, 'completed_beats:', summary.completed_beats?.length, 'outcome:', summary.outcome,
          'closure_met:', summary.closure_state?.met, 'closureFired:', summary.closure_state?.closureFired, 'reason:', summary.closure_state?.reason, 'closure_source:', summary.closure_state?.closure_source,
          'defining_met:', summary.closure_state?.defining_moment_state?.met, 'defining_reason:', summary.closure_state?.defining_moment_state?.reason, 'decision:', summary.closure_state?.defining_moment_state?.decision);

        sendSse(res, { type: 'epilogue_pending' });

        try {
          console.log('[EPILOGUE-CLOSE] calling epilogue API');
          // Resolve interacted_characters to display names, excluding the player's own character.
          // Keyed off state.playerCharacterId (set from role.character_id).
          // No-op when playerCharacterId is null (fictional/composite-player roles).
          const playerCharacterId = sessionState?.playerCharacterId || null;
          const sessionNpcList = (summary.interacted_characters || [])
            .filter(id => !playerCharacterId || id !== playerCharacterId)
            .map(id => {
              const char = characters.find(c => c.id === id);
              return char ? { name: char.name, role: char.role || '' } : null;
            })
            .filter(Boolean);
          console.log('[EPILOGUE-CLOSE] sessionNpcList — count:', sessionNpcList.length, 'playerExcluded:', !!playerCharacterId);

          // PROXIMITY CLASSIFICATION. A role with no defining-moment block in force never
          // had a fork to answer — a witness/proximity session, which gets the presence
          // arm instead of the "ended without resolution" framing. Resolved the same way
          // the engine resolves it during play (resolveDefiningMomentBlock reads
          // state.effectiveDefiningMoment, captured at session start, then falls back to
          // the scenario), with role.defining_moment as a further fallback for a session
          // created before that field existed. Deliberately NOT gated on
          // DEFINING_MOMENT_ENABLED: whether a fork EXISTS for this role is a fact about
          // the role, not about whether the engine is currently allowed to present it.
          const forkBlock = resolveDefiningMomentBlock(sessionState, scenarioData) || role?.defining_moment || null;
          const proximitySession = !forkBlock;
          // The chosen option's authored debrief, when it has one — used verbatim as "Your
          // Session" (null for every fork without one, and for every session with no decision).
          // Variant debriefs (options[].debrief_variants) are picked on the flag values frozen when
          // the fork was put, hence sessionState. debrief_with_recap adds the player's own recap
          // ahead of it (two blocks) — opt-in per fork.
          const authoredDebrief   = authoredForkDebrief(forkBlock, summary.closure_state?.defining_moment_state, sessionState);
          const recapWithDebrief  = !!authoredDebrief && forkDebriefWithRecap(forkBlock);
          console.log('[EPILOGUE-CLOSE] epilogue arm —',
            authoredDebrief ? `decision-aware (authored debrief${recapWithDebrief ? ' + recap' : ''}, option ${summary.closure_state.defining_moment_state.decision}${sessionState?.decisions?.[summary.closure_state.defining_moment_state.moment]?.flags ? ', flags ' + JSON.stringify(sessionState.decisions[summary.closure_state.defining_moment_state.moment].flags) : ''})`
              : summary.closure_state?.defining_moment_state?.met === true ? 'decision-aware'
              : proximitySession ? 'proximity/presence'
              : 'fork-present-not-fired (unchanged)');

          epilogueResult = await generateEpilogueText(scenarioData.epilogue, summary, scrubTurnMeta(prose), anthropicApiKey, role?.historical_record_note || null, sessionNpcList, proximitySession,
            role ? { id: role.id, name: role.name, character_type: role.character_type || null, represents: role.represents || null } : null,
            authoredDebrief, extractPlayerActions(narrativeTranscript),
            beatsAfterChoice(sessionState, summary.closure_state?.defining_moment_state?.moment,
              scenarioData?.storyArcIds?.[0] && repos.storyArcs ? repos.storyArcs.findById(scenarioData.storyArcIds[0]) : null),
            { recapWithDebrief });
          if ((epilogueResult?.session_block || epilogueResult?.record_block) && characters.length) {
            // The session block is authored — and shipped untouched, it was written with names,
            // not ids — only when the debrief IS the block. With a recap, the block is the
            // model's recap and is cleaned; session_debrief is never touched.
            const sessionAuthored = !!authoredDebrief && !epilogueResult.session_debrief;
            epilogueResult = {
              ...epilogueResult,
              session_block: sessionAuthored ? epilogueResult.session_block : fixCharacterIdLeaks(epilogueResult.session_block || '', characters),
              record_block:  fixCharacterIdLeaks(epilogueResult.record_block  || '', characters),
            };
          }
        } catch (e) {
          console.error('[EPILOGUE]', e.message);
        }
        console.log('[EPILOGUE-CLOSE] epilogue API result — success:', !!epilogueResult, 'session_block:', epilogueResult?.session_block?.length, 'record_block:', epilogueResult?.record_block?.length);

        try {
          bibliography = assembleBibliography(scenarioData, summary, sessionState, narrativeTranscript);
        } catch (e) {
          console.error('[BIBLIOGRAPHY]', e.message);
        }
        console.log('[EPILOGUE-CLOSE] bibliography assembled — entries:', bibliography?.length);

      } else if (scenarioData?.epilogue?.generated && !scenarioData?.epilogue?.reviewed) {
        console.warn(`[EPILOGUE] Skipped for session ${sessionId} — epilogue data not reviewed on scenario "${scenarioId}"`);
      }

      // Epilogue-derived composites (requires a reviewed epilogue block)
      const epilogueComposites = (scenarioData?.epilogue?.generated && scenarioData?.epilogue?.reviewed)
        ? getCompositeDisclosure(scenarioData.epilogue, buildEpilogueSummary(sessionState, endResult, scenarioData))
        : [];

      // Scenario-level fallback: top-level composite_disclosure array produced by the generator.
      // Filter to characters the player interacted with; if session data is missing send the full list.
      // Deduplicate against any epilogue-derived entries by name.
      const interactedNames = new Set(
        (sessionState?.introducedNpcs || [])
          .map(id => { const c = characters.find(ch => ch.id === id); return c?.name || null; })
          .filter(Boolean)
      );
      const epilogueNames = new Set(epilogueComposites.map(c => c.name));
      const scenarioComposites = (scenarioData?.composite_disclosure || [])
        .filter(name => interactedNames.size === 0 || interactedNames.has(name))
        .filter(name => !epilogueNames.has(name))
        // A fate that carries its own classification is authoritative: a name the old list calls
        // a composite but whose fate says fictional (or real) is not re-labelled from the list.
        .filter(name => !(scenarioData?.epilogue?.character_fates || []).some(f => f.name === name && f.classification))
        .map(name => ({ name, classification: 'composite' }));

      const compositeDisclosure = [...epilogueComposites, ...scenarioComposites];
      const compositeNote       = compositeNoteText(compositeDisclosure);
      console.log('[EPILOGUE-CLOSE] composite_disclosure — count:', compositeDisclosure.length, '(epilogue:', epilogueComposites.length, ', scenario:', scenarioComposites.length, ')');

      sendSse(res, { type: 'done', closing_prose: prose, epilogue: epilogueResult, bibliography, composite_disclosure: compositeDisclosure, composite_note: compositeNote });
      res.end();
      if (demo) demo.write('closing', () => demo.store.patchTranscript(sessionId, {
        closing: {
          at:            new Date().toISOString(),
          prose,
          session_block: epilogueResult?.session_block ?? null,
          ...(epilogueResult?.session_debrief ? { session_debrief: epilogueResult.session_debrief } : {}),
          record_block:  epilogueResult?.record_block ?? null,
          // The fork record, saved on EVERY close — a time-expiry close never has an isEnding turn,
          // so the turn route's `outcome` patch never runs and the decision was lost. Inside
          // `closing`, never the top-level `outcome` column, so it cannot clobber an isEnding
          // outcome. decisions carries each answer with its frozen flags; fork_presented +
          // fork_flags tell "put but unanswered" (flags frozen, no decision) from "never put".
          decisions:      sessionState?.decisions ?? null,
          fork_presented: !!sessionState?.definingMomentPresented,
          fork_flags:     sessionState?.forkFlags ?? null,
        },
        ended_at: new Date().toISOString(),
      }));

      // Write closing sections to the session transcript
      if (prose) {
        try {
          const withResult = transcript.replace(/^## Result: .+$/m, `## Result: ${endResult || 'unknown'}`);
          await writeFile(transcriptPath, withResult, 'utf8');

          const aftermath = scenarioData?.historical_aftermath || '';
          const lines = ['', '## Closing Prose', '', prose];
          if (aftermath) lines.push('', '## Historical Aftermath', '', aftermath);
          if (epilogueResult?.session_block) {
            lines.push('', '---', '', '## Your Session', '', epilogueResult.session_block);
            // Two-block fork: the authored debrief follows the recap as its capstone.
            if (epilogueResult.session_debrief) lines.push('', epilogueResult.session_debrief);
          }
          if (epilogueResult?.record_block) {
            lines.push('', '---', '', '## Historical Record', '', epilogueResult.record_block);
          }
          // Same pick as the closing screen: the played role's entry, else the flat form.
          const reflQs = entry => (Array.isArray(entry?.questions) ? entry.questions : [])
            .map(q => (typeof q === 'string' ? q.trim() : ''))
            .filter(Boolean);
          const reflField     = scenarioData?.closing_reflection;
          const reflRoleEntry = roleId ? reflField?.[roleId] : null;
          const reflQuestions = reflQs(reflQs(reflRoleEntry).length ? reflRoleEntry : reflField);
          if (reflQuestions.length) {
            lines.push('', '---', '', '## For Reflection', '', ...reflQuestions.map((q, i) => `${i + 1}. ${q}`));
          }
          if (bibliography?.length) {
            lines.push('', '---', '', '## Primary Sources', '');
            for (const src of bibliography) {
              if (src.url) {
                lines.push(`- [${src.citation}](${src.url})`);
              } else {
                lines.push(`- ${src.citation}`);
                if (src.access_note) lines.push(`  *(${src.access_note})*`);
              }
            }
          }
          if (compositeNote) {
            lines.push('', '---', '', '## A Note on the Characters', '', compositeNote);
          }
          lines.push('');
          // Story-bound fork only — i.e. the transcript already carries per-turn diagnostic
          // lines: the beat/fork summary, built from those lines plus session state if it still
          // exists. Written last, after every model call above has read the transcript. Keyed on
          // the per-turn lines, not on any DIAG line: a grace line (SessionTermination.js) alone
          // does not make a session story-bound.
          if (narrativeTranscript !== transcript && transcript.includes(`${DIAG_PREFIX}turn `)) {
            const arcId   = scenarioData?.storyArcIds?.[0];
            const diagArc = arcId && repos.storyArcs ? repos.storyArcs.findById(arcId) : null;
            const summary = forkDiagSummaryLines({ transcript, sessionState, scenario: scenarioData, storyArc: diagArc });
            if (summary.length) lines.push(...summary, '');
          }
          await appendFile(transcriptPath, lines.join('\n'));
        } catch (e) {
          console.error('[TRANSCRIPT CLOSING]', e.message);
        }
      }
    } catch (err) {
      const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      console.error(`[CLOSING-PROSE] ${isTimeout ? 'timeout' : err.message}`);
      if (res.headersSent) {
        sendSse(res, { type: 'error', error: isTimeout ? 'Request timed out.' : err.message });
        res.end();
      } else {
        res.status(500).json({ error: isTimeout ? 'Request timed out.' : err.message });
      }
    }
  });

  r.post('/extract-facts', async (req, res) => {
    // Demo: disabled. It is a best-effort, free-form Haiku call the client fires after each turn
    // and whose failure it already ignores; an empty answer is exactly what it gets when nothing
    // new was learned, so play is unchanged apart from the Notes list not growing.
    if (demoMode) return res.json({ newFacts: [] });
    const { narrative = '', existingFacts = [] } = req.body || {};
    if (!narrative.trim()) return res.json({ newFacts: [] });
    try {
      const existingList = existingFacts.length
        ? `\nFacts already recorded:\n${existingFacts.map((f, i) => `${i + 1}. ${f}`).join('\n')}`
        : '';
      const prompt = `You are extracting concrete facts learned by a player in a historical immersion game.\n\nNarrative passage:\n"""\n${narrative}\n"""${existingList}\n\nExtract up to 3 NEW concrete facts the player character learned or observed in this passage that are not already in the recorded list. Each fact should be a single sentence, written from the player character's perspective (first person is fine). Focus on actions taken, people met, information discovered, or situations witnessed. Return ONLY a JSON array of strings, no other text. If there are no new facts, return [].`;

      const apiResp = await fetch(ANTHROPIC_URL, {
        method: 'POST',
        headers: {
          'x-api-key':         anthropicApiKey,
          'anthropic-version': '2023-06-01',
          'content-type':      'application/json',
        },
        body: JSON.stringify({
          model:      'claude-haiku-4-5-20251001',
          max_tokens: 200,
          messages:   [{ role: 'user', content: prompt }],
        }),
        signal: AbortSignal.timeout(8000),
      });

      if (!apiResp.ok) return res.json({ newFacts: [] });
      const apiData = await apiResp.json();
      const raw = apiData.content?.[0]?.text?.trim() || '[]';
      const match = raw.match(/\[[\s\S]*\]/);
      const newFacts = match ? JSON.parse(match[0]) : [];
      return res.json({ newFacts: Array.isArray(newFacts) ? newFacts.filter(f => typeof f === 'string') : [] });
    } catch {
      return res.json({ newFacts: [] });
    }
  });

  return r;
}
