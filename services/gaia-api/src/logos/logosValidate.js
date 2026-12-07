'use strict';

/**
 * Validates and coerces a reasoning model's raw text output into a
 * well-formed ReasoningResult body (everything except schemaVersion/
 * reasoningDepth/meta, which logos.js attaches itself). Deliberately
 * strict about shape, lenient about a model's minor field omissions —
 * a missing optional array becomes [], a missing optional string becomes
 * null — but a genuinely malformed or non-JSON response throws
 * MalformedReasoningOutputError, which logos.js catches and turns into
 * an honest fallback result rather than ever passing bad data upstream.
 */

const { isValidEpistemicStatus, isValidVerdict, isValidHypothesisStatus, isValidHypothesisScope, CONTRADICTION_SIGNIFICANCE, RELATIONSHIP_NODE_KINDS, RELATIONSHIP_TYPES } = require('./logosSchema');
const { SHAPES: QUESTION_SHAPES, recognizeQuestionShape, cleanOptions } = require('./questionShape');
const { questionVerdict, MAX_OPEN_QUESTIONS_PER_TURN } = require('./answerable');

class MalformedLogosOutputError extends Error {
  constructor(reason) {
    super(`malformed logos model output: ${reason}`);
    this.name = 'MalformedLogosOutputError';
  }
}
// Backward-compat alias for callers mid-migration.
const MalformedReasoningOutputError = MalformedLogosOutputError;

function clampConfidence(value, fallback = 0.5) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(0.95, Math.max(0, n)); // soul.md: never claim certainty
}

// A derived statement (hypothesis / open question) is only kept when it reads
// as ONE proposition a human could actually judge. This is a defensive guard,
// not a quality oracle: it drops the clearly-unusable model glitches that
// otherwise reach the desktop review card as an unanswerable "Klopt dit?"
// prompt — most visibly an absurdly long run-on, or repeated "??"/"!!"
// punctuation, neither of which occurs in a single readable proposition. It is
// deliberately conservative so it never drops readable prose (short statements
// like "A causes B" stay).
const MAX_STATEMENT_CHARS = 500;

function isReadableStatement(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > MAX_STATEMENT_CHARS) return false;
  if (!/[a-zA-Z]/.test(s)) return false;
  // "??", "???" or "!!" are strong signals of a model glitch, not prose.
  if (/[?!]{2,}/.test(s)) return false;
  return true;
}

// An open question is normalised to { question, shape, options } so the desktop
// review card can offer the control the question actually needs instead of
// always Ja/Nee: a yes/no question is answered with the Ja/Nee pair, an open one
// with free text, a choice one with a button per option. Accepts the v1.0 bare
// string (records and callers written before the shape existed) as well as the
// v1.2 object, and returns null for an unreadable question — the same guard that
// keeps any other model glitch off the card.
//
// Whether a question may be KEPT at all is a separate decision, and it lives in
// selectOpenQuestions below: shape is a property of the sentence, keeping is a
// policy of the turn.
function inspectOpenQuestion(item) {
  const raw = item && typeof item === 'object' && !Array.isArray(item) ? item : { question: item };
  const question = asString(raw.question).trim();
  if (!question) return { value: null, reason: 'empty question' };
  if (!isReadableStatement(question)) return { value: null, reason: 'unreadable statement' };
  const suggested = recognizeQuestionShape(question);
  let shape = QUESTION_SHAPES.includes(raw.shape) ? raw.shape : null;
  let options = [];
  if (shape === 'choice') {
    // The model's own options win; the text is only consulted when it named
    // fewer than two usable ones. A "choice" without alternatives is not a
    // choice, so it falls back to the free-text control.
    options = cleanOptions(raw.options);
    if (options.length < 2) options = suggested.options;
    if (options.length < 2) shape = 'open';
  } else if (!shape) {
    // No shape from the model: read it off the question itself.
    shape = suggested.shape;
    options = suggested.options;
  }
  if (shape !== 'choice') options = [];
  return { value: { question, shape, options }, reason: null };
}

function normalizeOpenQuestion(item) {
  return inspectOpenQuestion(item).value;
}

/**
 * The turn's open questions — the one place the keep-policy is applied: the
 * question must survive the keep-test in answerable.js (it has to outlive the
 * conversation and the person must be able to answer it) and the per-turn cap.
 * Both refusals are returned, not dropped in silence: logosLog writes them, so
 * a flow that is quietly shrinking stays visible.
 */
function selectOpenQuestions(items, { maxOpenQuestions = MAX_OPEN_QUESTIONS_PER_TURN } = {}) {
  const kept = [];
  const dropped = [];
  const limit = Number.isFinite(maxOpenQuestions) ? Math.max(0, maxOpenQuestions) : MAX_OPEN_QUESTIONS_PER_TURN;
  for (const item of items) {
    const { value, reason } = inspectOpenQuestion(item);
    if (value) {
      const verdict = questionVerdict(value.question);
      if (!verdict.keep) {
        dropped.push({ question: value.question, reason: `${verdict.rule}: ${verdict.why}` });
        continue;
      }
    }
    if (!value) {
      dropped.push({ question: asString(item && item.question, asString(item)), reason });
      continue;
    }
    if (kept.length >= limit) {
      dropped.push({
        question: value.question,
        reason: `over the per-turn cap of ${limit}`,
      });
      continue;
    }
    kept.push(value);
  }
  return { kept, dropped };
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

function coerceEvidenceItem(item) {
  if (!item || typeof item !== 'object') throw new MalformedReasoningOutputError('evidence item is not an object');
  const type = isValidEpistemicStatus(item.type) ? item.type : 'unknown';
  return {
    content: asString(item.content),
    type,
    origin: ['conversation', 'supplied', 'unknown'].includes(item.origin) ? item.origin : 'unknown',
  };
}

function coerceEvidenceAssessment(item) {
  if (!item || typeof item !== 'object') throw new MalformedReasoningOutputError('evidence assessment is not an object');
  if (!isValidVerdict(item.verdict)) {
    throw new MalformedReasoningOutputError(`invalid evidence verdict: ${JSON.stringify(item.verdict)}`);
  }
  return {
    evidence: asString(item.evidence),
    verdict: item.verdict,
    confidence: clampConfidence(item.confidence),
    reasoning: asString(item.reasoning),
    newConfidence: clampConfidence(item.newConfidence, clampConfidence(item.confidence)),
  };
}

function coerceHypothesis(item) {
  if (!item || typeof item !== 'object' || !item.statement) {
    throw new MalformedReasoningOutputError('hypothesis missing a statement');
  }
  // A statement that is present but unreadable is dropped (see
  // isReadableStatement), not coerced into a reviewable hypothesis.
  if (!isReadableStatement(item.statement)) return null;
  const status = isValidHypothesisStatus(item.status) ? item.status : 'proposed';
  return {
    id: require('crypto').randomUUID(),
    statement: asString(item.statement),
    confidence: clampConfidence(item.confidence),
    status,
    // V3 anti-lexicographic counter-hypothesis. Soft enforcement: absence is
    // honest (null) and is surfaced instead of fabricated; the lifecycle
    // (manager/cognition) blocks confirmation until one exists. The
    // counter-hypothesis is quarantined — point 12 of the prompt rule — and
    // is never re-used as a fact.
    counterHypothesis: typeof item.counterHypothesis === 'string' && item.counterHypothesis.trim()
      ? item.counterHypothesis.trim()
      : null,
    // V3 epistemic entrenchment. Unclassified → 'macro' (safe default: the
    // human looks at it rather than a machine soft-promoting it).
    scope: isValidHypothesisScope(item.scope) ? item.scope : 'macro',
    verificationPlan: typeof item.verificationPlan === 'string' ? item.verificationPlan : null,
    // Logos 0.2 provenance: ids into the assembled evidence list. Only
    // ever kept when they survive the known-evidence filter in
    // parseAndValidateReasoningOutput — a model may never invent a source.
    evidenceFor: dedupeIds(asArray(item.evidenceFor)),
    evidenceAgainst: dedupeIds(asArray(item.evidenceAgainst)),
    // 0.3: recognized EXISTING hypothesis (validated against the supplied
    // list in resolveProvenance — invented ids become null here).
    existingId: typeof item.existingId === 'string' && item.existingId.trim() ? item.existingId.trim() : null,
    // Persistence 0.1 — explicit-only passthrough: the model MAY classify a
    // hypothesis's expected lifetime, but nothing in the prompt asks it to;
    // anything invalid/absent falls through to the manager's ephemeral default.
    persistence: ['ephemeral', 'durable'].includes(item.persistence) ? item.persistence : undefined,
    evidenceAssessments: asArray(item.evidenceAssessments).map(coerceEvidenceAssessment),
  };
}

/**
 * 0.3 (brief §6): one explicit evidence update for an existing hypothesis.
 * The relation must be one of the four verdicts — anything else is a
 * malformed output, not silently coerced, because these drive real state
 * transitions downstream (hypothesisManager.js).
 */
function coerceHypothesisUpdate(item) {
  if (!item || typeof item !== 'object') throw new MalformedReasoningOutputError('hypothesisUpdate is not an object');
  if (!isValidVerdict(item.relation)) {
    throw new MalformedReasoningOutputError(`invalid hypothesisUpdate relation: ${JSON.stringify(item.relation)}`);
  }
  const deltaRaw = Number(item.confidenceDelta);
  let delta = 0;
  if (Number.isFinite(deltaRaw)) delta = Math.min(0.5, Math.max(-0.5, deltaRaw)); // bounded: no arbitrary jumps
  return {
    hypothesisId: typeof item.hypothesisId === 'string' && item.hypothesisId.trim() ? item.hypothesisId.trim() : null,
    statement: asString(item.statement, null),
    evidenceId: typeof item.evidenceId === 'string' && item.evidenceId.trim() ? item.evidenceId.trim() : null,
    relation: item.relation,
    confidenceDelta: delta,
    rationale: asString(item.rationale, null),
  };
}

function coerceSignificance(value) {
  return CONTRADICTION_SIGNIFICANCE.includes(value) ? value : 'medium';
}

function coerceContradiction(item) {
  if (!item || typeof item !== 'object') throw new MalformedReasoningOutputError('contradiction is not an object');
  const description = asString(item.description, null);
  const explanation = asString(item.explanation, null);
  const a = asString(item.a);
  const b = asString(item.b);
  // v0.1 carried only the content sides; 0.2 adds id links + an explicit
  // significance. A contradiction without either content side or an
  // explanation says nothing and is rejected rather than passed upstream.
  if (!a && !b && !description && !explanation) {
    throw new MalformedReasoningOutputError('contradiction has no content on either side');
  }
  return {
    a,
    b,
    explanation,
    evidenceA: typeof item.evidenceA === 'string' && item.evidenceA.trim() ? item.evidenceA.trim() : null,
    evidenceB: typeof item.evidenceB === 'string' && item.evidenceB.trim() ? item.evidenceB.trim() : null,
    description: description || explanation || null,
    significance: coerceSignificance(item.significance),
  };
}

/**
 * v1.0 (Cognitive Analysis Model §2): a concrete derived observation.
 * Provenance-checked like conclusions — an observation stands on ids that
 * were actually supplied; invented ones are stripped, never guessed.
 */
function coerceObservation(item) {
  if (!item || typeof item !== 'object' || !item.statement) {
    throw new MalformedReasoningOutputError('observation missing a statement');
  }
  return {
    statement: asString(item.statement),
    evidenceIds: dedupeIds(asArray(item.evidence)),
    relatedHypothesisId: typeof item.relatedHypothesisId === 'string' && item.relatedHypothesisId.trim() ? item.relatedHypothesisId.trim() : null,
  };
}

/** v1.0 (§7): the reflection block — internal background self-assessment. */
function coerceReflection(item) {
  if (!item || typeof item !== 'object') return null;
  const asNullableString = (v) => (typeof v === 'string' && v.trim() ? v : null);
  const learned = asNullableString(item.learned);
  const unresolved = asNullableString(item.unresolved);
  const hypothesisImpact = asNullableString(item.hypothesisImpact);
  // v1.1 (Part 4 §Reflection): the two remaining reflection axes — where
  // the conversation changed direction and which patterns emerged/changed.
  const directionChange = asNullableString(item.directionChange);
  const patternImpact = asNullableString(item.patternImpact);
  if (
    learned == null && unresolved == null && hypothesisImpact == null
    && directionChange == null && patternImpact == null
  ) return null;
  return {
    goalAchieved: typeof item.goalAchieved === 'boolean' ? item.goalAchieved : null,
    learned,
    unresolved,
    hypothesisImpact,
    directionChange,
    patternImpact,
  };
}

/**
 * v1.1 (Part 4 §Relationships): one explicit relationship between two nodes
 * of existing knowledge. Shape-strict here — both endpoints must name a
 * known node kind and a non-empty content statement — while every id/
 * statement reference is validated against what was actually supplied in
 * resolveProvenance below: an invented reference drops the whole
 * relationship (an endpoint that cannot be located says nothing), never
 * passes it upstream.
 */
function coerceRelationship(item) {
  if (!item || typeof item !== 'object') throw new MalformedReasoningOutputError('relationship is not an object');
  if (!RELATIONSHIP_TYPES.includes(item.type)) {
    throw new MalformedReasoningOutputError(`invalid relationship type: ${JSON.stringify(item.type)}`);
  }
  const coerceEndpoint = (prefix) => {
       const kind = item[`${prefix}Kind`];
    if (!RELATIONSHIP_NODE_KINDS.includes(kind)) {
      throw new MalformedReasoningOutputError(`invalid ${prefix}Kind: ${JSON.stringify(kind)}`);
    }
    const id = typeof item[`${prefix}Id`] === 'string' && item[`${prefix}Id`].trim() ? item[`${prefix}Id`].trim() : null;
    const statement = asString(item[`${prefix}Statement`]);
    if (!id && !statement) {
      throw new MalformedReasoningOutputError(`relationship ${prefix} endpoint has neither id nor statement`);
    }
    return { kind, id, statement };
  };
  const from = coerceEndpoint('from');
  const to = coerceEndpoint('to');
  if (from.kind === to.kind && from.id && to.id && from.id === to.id) {
    throw new MalformedReasoningOutputError('relationship endpoints are identical');
  }
  return {
    fromKind: from.kind,
    fromId: from.id,
    fromStatement: from.statement,
    toKind: to.kind,
    toId: to.id,
    toStatement: to.statement,
    type: item.type,
    confidence: clampConfidence(item.confidence),
    rationale: asString(item.rationale, null),
  };
}

function coerceConclusion(item) {
  if (!item || typeof item !== 'object' || !item.statement) {
    throw new MalformedReasoningOutputError('conclusion missing a statement');
  }
  const basis = ['fact', 'inference', 'hypothesis'].includes(item.basis) ? item.basis : 'inference';
  return {
    statement: asString(item.statement),
    basis,
    confidence: clampConfidence(item.confidence),
    // Provenance ids; resolved to {id, source} against the supplied
    // evidence list by parseAndValidateReasoningOutput below.
    evidenceIds: dedupeIds(asArray(item.evidence)),
  };
}

function dedupeIds(value) {
  const out = [];
  for (const v of value) {
    if (typeof v !== 'string') continue;
    const id = v.trim();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Resolves every provenance link against the evidence that was ACTUALLY
 * supplied to Logos this turn. An id the model invented is dropped —
 * never silently accepted (brief §16: no fabricated sources). When no
 * known-evidence list is supplied (legacy callers), links pass through
 * unresolved with `source: null` rather than being guessed. The same
 * discipline applies to 0.3's hypothesis links: existingId and
 * hypothesisUpdates' hypothesisId must reference hypotheses that were in
 * the input list, or they are nulled/dropped — a model can never conjure a
 * hypothesis into being updated.
 * v1.1 (Part 4 §Relationships): relationship endpoints are validated the
 * same way — an endpoint must be locatable in what was actually supplied
 * this turn (evidence id, this turn's observation statements, existing
 * hypothesis id, existing pattern id) or the whole relationship is
 * dropped. A model can never conjure a relationship to knowledge that
 * was not given to it.
 * @param {object} body a parsed-and-coerced result body
 * @param {Array<{id?: string, source?: string}>|undefined} knownEvidence
 * @param {Array<{id: string}>|undefined} knownExisting
 * @param {Array<{id: string}>|undefined} knownPatterns - v1.1: existing patterns supplied as context, for pattern endpoints
 */
function resolveProvenance(body, knownEvidence, knownExisting, knownPatterns) {
  const known = new Map();
  for (const e of Array.isArray(knownEvidence) ? knownEvidence : []) {
    if (e && typeof e.id === 'string' && e.id) known.set(e.id, typeof e.source === 'string' ? e.source : null);
  }

  const knownHypIds = new Set((Array.isArray(knownExisting) ? knownExisting : [])
    .map((h) => (h && typeof h.id === 'string' ? h.id : null))
    .filter(Boolean));
  const knownPatternIds = new Set((Array.isArray(knownPatterns) ? knownPatterns : [])
    .map((p) => (p && typeof p.id === 'string' ? p.id : null))
    .filter(Boolean));

  for (const h of body.hypotheses) {
    h.evidenceFor = known.size ? h.evidenceFor.filter((id) => known.has(id)) : h.evidenceFor;
    h.evidenceAgainst = known.size ? h.evidenceAgainst.filter((id) => known.has(id)) : h.evidenceAgainst;
    if (h.existingId != null && knownHypIds.size > 0 && !knownHypIds.has(h.existingId)) {
      h.existingId = null; // invented hypothesis reference — never pass it upstream
    }
  }

  // Updates must route to a hypothesis that actually exists this turn.
  if (knownHypIds.size > 0) {
    body.hypothesisUpdates = body.hypothesisUpdates.filter((u) => u.hypothesisId && knownHypIds.has(u.hypothesisId));
  }
  for (const u of body.hypothesisUpdates) {
    if (u.evidenceId != null && known.size > 0 && !known.has(u.evidenceId)) u.evidenceId = null;
  }

  // v1.0: an observation's hypothesis relationship must point at a
  // hypothesis that actually exists this turn — same discipline as 0.3's
  // existingId: an invented reference is nulled, never passed upstream.
  for (const o of body.observations) {
    if (o.relatedHypothesisId != null && knownHypIds.size > 0 && !knownHypIds.has(o.relatedHypothesisId)) {
      o.relatedHypothesisId = null;
    }
  }

  for (const c of body.contradictions) {
    if (known.size) {
      if (c.evidenceA != null && !known.has(c.evidenceA)) c.evidenceA = null;
      if (c.evidenceB != null && !known.has(c.evidenceB)) c.evidenceB = null;
    }
  }
  // v1.1: relationship endpoints must be locatable in what was supplied —
  // evidence ids, this turn's observation statements, existing hypothesis
  // ids, existing pattern ids. An endpoint that cannot be located drops
  // the whole relationship; matching by trimmed statement is the fallback
  // for observation endpoints, which are content-addressed, not id'd.
  const observationStatements = new Set(body.observations.map((o) => o.statement.trim()).filter(Boolean));
  const endpointLocatable = (endpoint) => {
    if (endpoint.kind === 'evidence') return endpoint.id != null && known.has(endpoint.id);
    if (endpoint.kind === 'hypothesis') return endpoint.id != null && knownHypIds.has(endpoint.id);
    if (endpoint.kind === 'pattern') return endpoint.id != null && knownPatternIds.has(endpoint.id);
    if (endpoint.kind === 'observation') {
      if (observationStatements.size === 0) return false;
      return observationStatements.has(String(endpoint.statement || '').trim());
    }
    return false;
  };
  body.relationships = body.relationships.filter(
    (r) => endpointLocatable({ kind: r.fromKind, id: r.fromId, statement: r.fromStatement })
      && endpointLocatable({ kind: r.toKind, id: r.toKind === 'observation' ? r.toStatement : r.toId, statement: r.toStatement })
  );

  body.observations = body.observations.map((o) => {
    const resolved = {
      statement: o.statement,
      evidence: o.evidenceIds
        .filter((id) => (known.size ? known.has(id) : true))
        .map((id) => ({ id, source: known.get(id) != null ? known.get(id) : null })),
      relatedHypothesisId: o.relatedHypothesisId,
    };
    delete resolved.evidenceIds;
    return resolved;
  });
  body.conclusions = body.conclusions.map((c) => {
    const resolved = {
      statement: c.statement,
      basis: c.basis,
      confidence: c.confidence,
      evidence: c.evidenceIds
        .filter((id) => (known.size ? known.has(id) : true))
        .map((id) => ({ id, source: known.get(id) != null ? known.get(id) : null })),
    };
    delete resolved.evidenceIds;
    return resolved;
  });
  return body;
}

/**
 * @param {string} rawText raw text content from the reasoning model
 * @param {Array<{id?: string, source?: string}>} [knownEvidence] the evidence
 *   actually supplied to Logos this turn — provenance ids are validated
 *   against it; invented ids are dropped, never passed upstream
 * @param {Array<{id: string}>} [knownExisting] the existing hypotheses
 *   supplied as context (0.3) — existingId/hypothesisUpdates references are
 *   validated against them; invented ones are dropped/nulled
 * @param {Array<{id: string}>} [knownPatterns] the existing patterns
 *   supplied as context (v1.1) — pattern relationship endpoints are
 *   validated against them; invented ones drop the relationship
 * @returns {object} a validated ReasoningResult body (no schemaVersion/reasoningDepth/meta)
 * @throws {MalformedReasoningOutputError}
 */
function parseAndValidateReasoningOutput(rawText, knownEvidence, knownExisting, knownPatterns, options = {}) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new MalformedReasoningOutputError(`not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MalformedReasoningOutputError('top-level output is not a JSON object');
  }
  if (typeof parsed.interpretation !== 'string' || parsed.interpretation.trim() === '') {
    throw new MalformedReasoningOutputError('missing or empty interpretation');
  }

  const openQuestions = selectOpenQuestions(asArray(parsed.openQuestions), options);

  const body = {
    interpretation: parsed.interpretation,
    evidence: asArray(parsed.evidence).map(coerceEvidenceItem),
    hypotheses: asArray(parsed.hypotheses).map(coerceHypothesis).filter(Boolean),
    hypothesisUpdates: asArray(parsed.hypothesisUpdates).map(coerceHypothesisUpdate),
    contradictions: asArray(parsed.contradictions).map(coerceContradiction),
    uncertainties: asArray(parsed.uncertainties).map((u) => asString(u)).filter(Boolean),
    informationGaps: asArray(parsed.informationGaps).map((g) => asString(g)).filter(Boolean),
    observations: asArray(parsed.observations).map(coerceObservation),
    openQuestions: openQuestions.kept,
    // Never silent: what the keep-test and the cap refused, with the reason, so
    // logosLog can show a flow that is shrinking as well as one that is not.
    droppedOpenQuestions: openQuestions.dropped,
    relationships: asArray(parsed.relationships).map(coerceRelationship),
    reflection: coerceReflection(parsed.reflection),
    conclusions: asArray(parsed.conclusions).map(coerceConclusion),
    sufficientForConclusion: Boolean(parsed.sufficientForConclusion),
    confidence: clampConfidence(parsed.confidence),
  };
  return resolveProvenance(body, knownEvidence, knownExisting, knownPatterns);
}

module.exports = {
  parseAndValidateReasoningOutput,
  parseAndValidateLogosOutput: parseAndValidateReasoningOutput,
  MalformedReasoningOutputError,
  MalformedLogosOutputError,
  clampConfidence,
  normalizeOpenQuestion,
  inspectOpenQuestion,
  selectOpenQuestions,
};
