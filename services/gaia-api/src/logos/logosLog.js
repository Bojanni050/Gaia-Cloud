'use strict';

/**
 * Structured, server-side-only logging for Logos decisions. Same
 * discipline as llmCallLog.js: a dev/eval observability surface, never
 * returned to a client. Deliberately does not log hidden chain-of-thought
 * — only the structured result itself, which already carries
 * rationale in `reasoning`/`explanation` fields where relevant.
 */

const MAX_TEXT_CHARS = 300;

const MAX_ANALYSIS_ITEMS = 20;

/**
 * v1.0 analysis fields for the decision log: the FULL analysis products
 * (observations, open questions, reflection), so the admin decision log can
 * show what ReasonIQ actually derived — counts alone (the pre-v1.1 shape)
 * made the admin's ReasonIQ filter a dead end for anyone trying to read
 * the analysis. Bounded like every other field here: at most
 * MAX_ANALYSIS_ITEMS entries, each statement truncated to
 * MAX_TEXT_CHARS, never chain-of-thought (§13) — only the structured
 * result itself.
 */
function analysisFields(result) {
  const observations = (Array.isArray(result.observations) ? result.observations : [])
    .filter((o) => o && o.statement)
    .slice(0, MAX_ANALYSIS_ITEMS)
    .map((o) => truncate(o.statement));
  const openQuestions = (Array.isArray(result.openQuestions) ? result.openQuestions : [])
    .map((q) => (q && typeof q === 'object' ? q : { question: q }))
    .filter((q) => typeof q.question === 'string' && q.question)
    .slice(0, MAX_ANALYSIS_ITEMS)
    // The shape rides along in brackets: the admin log shows WHICH control the
    // question will get on the review card, which is the only way to see the
    // recognizer's verdict without opening the desktop.
    .map((q) => truncate(q.shape ? `${q.question} [${q.shape}]` : q.question));
  const droppedOpenQuestions = (Array.isArray(result.droppedOpenQuestions) ? result.droppedOpenQuestions : [])
    .filter((q) => q && typeof q.question === 'string' && q.question)
    .slice(0, MAX_ANALYSIS_ITEMS)
    // The reason is the point: the admin log should show WHY a question that
    // Logos did produce never became a card.
    .map((q) => truncate(`${q.question} — ${q.reason || 'refused'}`));
  const reflection = result.reflection && typeof result.reflection === 'object'
    ? {
        goalAchieved: typeof result.reflection.goalAchieved === 'boolean' ? result.reflection.goalAchieved : null,
        learned: result.reflection.learned ? truncate(result.reflection.learned) : null,
        unresolved: result.reflection.unresolved ? truncate(result.reflection.unresolved) : null,
        hypothesisImpact: result.reflection.hypothesisImpact ? truncate(result.reflection.hypothesisImpact) : null,
        // v1.1 (Part 4 §Reflection): the two new reflection axes.
        directionChange: result.reflection.directionChange ? truncate(result.reflection.directionChange) : null,
        patternImpact: result.reflection.patternImpact ? truncate(result.reflection.patternImpact) : null,
      }
    : null;
  // v1.1 (Part 4 §Relationships): bounded renderings of the identified
  // relationships — kind:id/kind:id plus the type, so the admin log shows
  // WHICH knowledge was connected, not just a count.
  const relationships = (Array.isArray(result.relationships) ? result.relationships : [])
    .filter((r) => r && r.fromKind && r.toKind && r.type)
    .slice(0, MAX_ANALYSIS_ITEMS)
    .map((r) => truncate(`${r.fromKind}:${r.fromId || r.fromStatement} ${r.type} ${r.toKind}:${r.toId || r.toStatement}`));
  return { observations, openQuestions, droppedOpenQuestions, relationships, reflection };
}

function truncate(text) {
  const str = String(text || '');
  return str.length > MAX_TEXT_CHARS ? `${str.slice(0, MAX_TEXT_CHARS)}…` : str;
}

/**
 * @param {{ result: object, input: string, contextId: string|undefined, correlationId: string }} entry
 * @param {(line: string) => void} [sink]
 */
function logLogosResult(entry, sink = (line) => console.log(line)) {
  const meta = entry.result.meta || {};
  const record = {
    kind: 'logos.result',
    timestamp: new Date().toISOString(),
    correlationId: entry.correlationId,
    contextId: entry.contextId || null,
    input: truncate(entry.input),
    reasoningDepth: entry.result.reasoningDepth,
    hypothesisCount: entry.result.hypotheses.length,
    contradictionCount: entry.result.contradictions.length,
    hypothesisUpdateCount: Array.isArray(entry.result.hypothesisUpdates) ? entry.result.hypothesisUpdates.length : 0,
    sufficientForConclusion: entry.result.sufficientForConclusion,
    // Cognitive Analysis Model v1.0 — additive background-cognition
    // observability: what the analysis derived, and its self-assessment.
    // Counts only, never content — same posture as the fields above.
    observationCount: Array.isArray(entry.result.observations) ? entry.result.observations.length : 0,
    openQuestionCount: Array.isArray(entry.result.openQuestions) ? entry.result.openQuestions.length : 0,
    droppedOpenQuestionCount: Array.isArray(entry.result.droppedOpenQuestions) ? entry.result.droppedOpenQuestions.length : 0,
    relationshipCount: Array.isArray(entry.result.relationships) ? entry.result.relationships.length : 0,
    reflectionPresent: Boolean(entry.result.reflection),
    // v1.1: the analysis products themselves — counts stayed for the
    // summary line; content lets the admin decision log actually SHOW
    // what ReasonIQ concluded, instead of "3 observations" with no way to
    // read any of them.
    ...analysisFields(entry.result),
    // ReasonIQ 0.2 — additive evidence observability (brief §18): how much
    // evidence this turn reasoned over and from where. Counts/sources come
    // from the assembled INPUT; no user content is logged here.
    evidenceSufficient: entry.result.evidenceSufficient != null
      ? entry.result.evidenceSufficient
      : entry.result.sufficientForConclusion,
    evidenceCount: typeof meta.evidenceCount === 'number' ? meta.evidenceCount : null,
    evidenceSources: Array.isArray(meta.evidenceSources) ? meta.evidenceSources : [],
    informationGapCount: Array.isArray(entry.result.informationGaps) ? entry.result.informationGaps.length : 0,
    confidence: entry.result.confidence,
    fallbackReason: meta.fallbackReason || null,
    // Why it degraded, in the validator's own words — the label alone left 30
    // live malformed results indistinguishable from each other. Bounded, and
    // never the model's own text.
    fallbackDetail: meta.fallbackDetail || null,
    // How many model calls this deep turn took (1 normally, 2 when the first
    // answer was unusable and the retry helped). Makes a retry that rescued a
    // turn visible instead of silent.
    attempts: typeof meta.attempts === 'number' ? meta.attempts : null,
  };
  sink(JSON.stringify(record));
  return record;
}

/**
 * One cheap, local gate record per turn (kind 'logos.gate') — written
 * BEFORE the depth decision is acted on, so every turn leaves a trace of
 * whether Logos engaged and why not. Without it, shallow turns (the
 * majority) are invisible in the decision log and "ReasonIQ never does
 * anything" is indistinguishable from "the gate is too strict". Never
 * includes user text — intent and counts only, same observability posture
 * as the result record.
 *
 * @param {{ depth: 'shallow'|'deep', reason: 'social_turn'|'no_evidence'|'context_only_intent'|'ambiguous_intent'|'unknown_intent'|'deep', intent: string|null, evidenceCount: number, existingHypothesisCount: number, contextId: string|undefined, correlationId: string }} entry
 * @param {(line: string) => void} [sink]
 */
function logLogosGate(entry, sink = (line) => console.log(line)) {
  const record = {
    kind: 'logos.gate',
    timestamp: new Date().toISOString(),
    correlationId: entry.correlationId,
    contextId: entry.contextId || null,
    depth: entry.depth,
    reason: entry.reason,
    intent: entry.intent || null,
    evidenceCount: typeof entry.evidenceCount === 'number' ? entry.evidenceCount : 0,
    existingHypothesisCount: typeof entry.existingHypothesisCount === 'number' ? entry.existingHypothesisCount : 0,
  };
  sink(JSON.stringify(record));
  return record;
}

module.exports = { logLogosResult, logLogosGate, logReasoningResult: logLogosResult, logReasoningGate: logLogosGate, truncate };
