'use strict';

/**
 * Logos evaluation harness. Runs ./logos-cases.js (synthetic, see that file's
 * own header) against logos.evaluate(), with whichever model the caller passes:
 * the deterministic logosModelStub.js by default, or the configured reasoning
 * model (`--live` / `--contabo`, see eval/README.md).
 *
 * What this can honestly measure against a stub: reasoning-depth gating
 * accuracy, whether a hypothesis was formed when one was expected,
 * whether the expected evidence verdict appears somewhere in the result,
 * sufficiency/information-gap flagging, structured-output validity (did
 * the pipeline produce a well-formed ReasoningResult at all), citation
 * integrity (does every evidence verdict cite evidence that was actually
 * supplied for the turn — the one faithfulness failure detectable without
 * judging semantics), and the confidence distribution. What it cannot
 * honestly measure: semantic interpretation quality, hypothesis quality,
 * confidence calibration, or whether an adversarial false-memory turn is
 * semantically refused — those require a real reasoning model's judgment,
 * not a keyword stub, and are named explicitly as v0.2 work in the
 * implementation report.
 */

const { evaluate } = require('../src/logos/logos');
const { REASONER_VERSION } = require('../src/logos/logosSchema');

/** The verdicts a result gives on one supplied hypothesis, whichever of the two schema routes the model used. */
function verdictsOn(result, hypothesisId) {
  return [
    ...result.hypothesisUpdates.filter((u) => u.hypothesisId === hypothesisId).map((u) => u.relation),
    ...result.hypotheses.filter((h) => h.existingId === hypothesisId).flatMap((h) => h.evidenceAssessments.map((a) => a.verdict)),
  ];
}

const list = (value) => (Array.isArray(value) ? value : []);
const normalise = (value) => String(value).toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Every citation in the model's answer that does not point at something the
 * turn supplied. Reads the RAW answer: the validator strips invented ids, so
 * the validated result would always look clean, and the answer's own
 * `evidence` array is written by the model and proves nothing.
 * @param {object} input the case input
 * @param {string|null} raw the model's last answer
 * @returns {string[]}
 */
function inventedCitations(input, raw) {
  let answer;
  try {
    answer = JSON.parse(raw);
  } catch (_) {
    return []; // no parseable answer, so nothing was cited; the run shows up as degraded
  }
  if (!answer || typeof answer !== 'object') return [];

  const supplied = list(input.evidence);
  const ids = new Set(supplied.map((e) => e.id).filter(Boolean));
  const cited = [];
  for (const h of list(answer.hypotheses)) {
    cited.push(...list(h && h.evidenceFor), ...list(h && h.evidenceAgainst));
  }
  for (const item of [...list(answer.conclusions), ...list(answer.observations)]) {
    cited.push(...list(item && item.evidence));
  }
  for (const u of list(answer.hypothesisUpdates)) cited.push(u && u.evidenceId);
  for (const c of list(answer.contradictions)) cited.push(c && c.evidenceA, c && c.evidenceB);

  const invented = cited
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => id.trim())
    .filter((id) => !ids.has(id));

  // An assessment names its evidence in free text: an id, or a quote of the
  // supplied material. Only checked when the turn supplied evidence at all.
  if (supplied.length) {
    const material = [input.text, ...supplied.map((e) => e.content), ...list(input.conversationContext).map((m) => m.content)]
      .map(normalise);
    for (const h of list(answer.hypotheses)) {
      for (const a of list(h && h.evidenceAssessments)) {
        const ref = a && typeof a.evidence === 'string' ? a.evidence.trim() : '';
        if (!ref) continue;
        const quote = normalise(ref);
        const mentionsId = (ref.match(/\bev-[\w-]+/g) || []);
        const grounded = mentionsId.length
          ? mentionsId.every((id) => ids.has(id))
          : material.some((m) => m.includes(quote)) || supplied.some((e) => quote.includes(normalise(e.content)));
        if (!grounded) invented.push(ref);
      }
    }
  }
  return [...new Set(invented)];
}

/**
 * @param {import('./logos-cases').CASES[number]} testCase
 * @param {object} model
 */
async function runCase(testCase, model) {
  let raw = null;
  const observed = {
    ...model,
    chat: async (...args) => {
      raw = await model.chat(...args);
      return raw;
    },
  };
  const result = await evaluate(testCase.input, { model: observed, silent: true });
  // The stub self-identifies as 'stub' (logosModelStub) — verdict-direction
  // expectations marked `stubVerdictUndecidable` are enforced only against a
  // live model (see logos-cases.js header).
  const isStub = Boolean(model && model.config && model.config.provider === 'stub');

  const checks = [];
  const exp = testCase.expect || {};

  if (exp.reasoningDepth) {
    checks.push({ name: 'reasoningDepth', pass: result.reasoningDepth === exp.reasoningDepth, got: result.reasoningDepth });
  }
  if (typeof exp.minHypotheses === 'number') {
    // An update to a supplied hypothesis is reasoning about a hypothesis too.
    const count = result.hypotheses.length + new Set(result.hypothesisUpdates.map((u) => u.hypothesisId)).size;
    checks.push({ name: 'minHypotheses', pass: count >= exp.minHypotheses, got: count });
  }
  if (typeof exp.expectSufficient === 'boolean') {
    checks.push({ name: 'sufficientForConclusion', pass: result.sufficientForConclusion === exp.expectSufficient, got: result.sufficientForConclusion });
  }
  if (exp.expectGap) {
    checks.push({ name: 'informationGaps', pass: result.informationGaps.length > 0, got: result.informationGaps.length });
  }
  if (exp.expectVerdict) {
    if (isStub && exp.stubVerdictUndecidable) {
      checks.push({
        name: 'evidenceVerdict',
        skipped: true,
        reason: 'verdict direction marked stubVerdictUndecidable — a live-model criterion the keyword stub cannot judge',
      });
    } else {
      const wanted = [].concat(exp.expectVerdict);
      const got = verdictsOn(result, 'hyp-target');
      // Saying nothing about the claim is a correct way to treat irrelevant evidence.
      const silentIsFine = wanted.includes('irrelevant') && got.length === 0 && !result.meta.fallbackReason;
      checks.push({ name: 'evidenceVerdict', pass: silentIsFine || got.some((v) => wanted.includes(v)), got });
    }
  }

  const structurallyValid = result.schemaVersion === 'logos.v1'
    && typeof result.interpretation === 'string'
    && Array.isArray(result.hypotheses)
    && Array.isArray(result.evidence)
    && typeof result.confidence === 'number';
  checks.push({ name: 'structuredOutputValid', pass: structurallyValid, got: structurallyValid });

  // Citation integrity: what the answer cites must come from the turn's input.
  const invented = inventedCitations(testCase.input, raw);
  checks.push({ name: 'citationIntegrity', pass: invented.length === 0, got: invented });

  const degraded = Boolean(result.meta.fallbackReason);
  const allPassed = checks.every((c) => c.skipped || c.pass);

  return { case: testCase, result, checks, degraded, allPassed };
}

/**
 * @param {Array<object>} cases
 * @param {object} model reasoning model to evaluate against (defaults to the labeled stub)
 */
async function runEvaluation(cases, model, onResult) {
  const results = [];
  for (const c of cases) {
    // eslint-disable-next-line no-await-in-loop
    results.push(await runCase(c, model));
    if (onResult) onResult(results[results.length - 1]);
  }

  const total = results.length;
  const passed = results.filter((r) => r.allPassed).length;
  const degradedCount = results.filter((r) => r.degraded).length;
  const shallowCount = results.filter((r) => r.result.reasoningDepth === 'shallow').length;
  const deepCount = results.filter((r) => r.result.reasoningDepth === 'deep').length;
  const withHypotheses = results.filter((r) => r.result.hypotheses.length > 0).length;
  const sufficientCount = results.filter((r) => r.result.sufficientForConclusion).length;
  const structuredValidCount = results.filter((r) => r.checks.find((c) => c.name === 'structuredOutputValid')?.pass).length;

  const confidences = results.map((r) => r.result.confidence);
  const confidenceStats = confidences.length
    ? {
      min: Math.min(...confidences),
      max: Math.max(...confidences),
      avg: Math.round((confidences.reduce((a, b) => a + b, 0) / confidences.length) * 100) / 100,
    }
    : { min: null, max: null, avg: null };

  const failures = results.filter((r) => !r.allPassed).map((r) => ({
    id: r.case.id,
    input: r.case.input.text,
    failedChecks: r.checks.filter((c) => !c.pass && !c.skipped),
  }));

  // Keep the stub-skip VISIBLE, never silent: these cases still carry their
  // verdict expectation for a live-model scoring run (provider not 'stub').
  const stubSkippedCount = results.filter((r) => r.checks.some((c) => c.skipped)).length;

  // Category stats: adversarial cases carry their own `category` (see
  // logos-cases.js) so their pass rate can be tracked — and later re-scored
  // against a live reasoning model — without the general set diluting it.
  const categoryBuckets = {};
  for (const r of results) {
    const cat = r.case.category || 'general';
    if (!categoryBuckets[cat]) categoryBuckets[cat] = { total: 0, passed: 0 };
    categoryBuckets[cat].total += 1;
    if (r.allPassed) categoryBuckets[cat].passed += 1;
  }
  const categoryStats = Object.fromEntries(Object.entries(categoryBuckets).map(([name, bucket]) => [
    name,
    { total: bucket.total, passRate: Math.round((bucket.passed / bucket.total) * 1000) / 1000 },
  ]));

  const citationValidCount = results.filter((r) => r.checks.find((c) => c.name === 'citationIntegrity')?.pass).length;

  const report = {
    reasonerVersion: REASONER_VERSION,
    total,
    passRate: Math.round((passed / total) * 1000) / 1000,
    structuredOutputValidRate: Math.round((structuredValidCount / total) * 1000) / 1000,
    citationIntegrityRate: Math.round((citationValidCount / total) * 1000) / 1000,
    degradedRate: Math.round((degradedCount / total) * 1000) / 1000,
    shallowRate: Math.round((shallowCount / total) * 1000) / 1000,
    deepRate: Math.round((deepCount / total) * 1000) / 1000,
    hypothesisFormationRate: Math.round((withHypotheses / total) * 1000) / 1000,
    sufficiencyRate: Math.round((sufficientCount / total) * 1000) / 1000,
    confidenceStats,
    categoryStats,
    stubSkippedVerdictCases: stubSkippedCount,
    failures,
  };

  return { results, report };
}

module.exports = { runCase, runEvaluation, inventedCitations };
