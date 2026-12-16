#!/usr/bin/env node
'use strict';

/**
 * Survey the pile of unanswered open questions — read-only, never writes.
 *
 * Context: open questions used to be formed every turn and never asked (the
 * formation gate now requires a question the person can still answer, at most
 * two per turn). The residue sits in `proposed` forever: 671 unanswered on
 * 2026-12-07, none with the conversation provenance the reach picker needs,
 * none ever raised. The expiry pass now lapses an unanswered question after
 * GAIA_OPEN_QUESTION_EXPIRY_DAYS (default 30, see isExpirable in
 * reasoning/hypothesisManager.js); this survey shows, before that rule does
 * its work, how many questions stand per age threshold, how many carry
 * provenance, and how many were ever raised — so the size of the lapse is a
 * number a person saw, not a surprise after the fact.
 *
 *   node scripts/survey-open-questions.js      # or: npm run survey:open-questions
 *
 * Reads Cognition over HTTP (COGNITION_URL, COGNITION_BANK_ID — same env as
 * scripts/survey-legacy-hypotheses.js). Survey only: no --apply, no writes,
 * no lapse calls. The expiry pass is the only thing that lapses a question.
 */

const { createCognitionClient } = require('../src/cognitionClient');

/** Age thresholds (days) the lapse is reported against, beside the live term. */
const THRESHOLDS = [14, 30, 45, 60];

/**
 * @param {object} row a Cognition hypotheses row (snake_case)
 * @param {number} now ms since epoch
 * @returns row → the survey's view of it
 */
function classify(row, now = Date.now()) {
  const touched = Date.parse(row && (row.updated_at || row.updatedAt) || '');
  const ageDays = Number.isFinite(touched) ? Math.floor((now - touched) / 86400000) : null;
  const sources = Array.isArray(row && row.sources) ? row.sources : [];
  return {
    id: String(row && row.id),
    statement: String((row && row.statement) || ''),
    status: (row && row.status) || null,
    ageDays,
    answered: Boolean(row && (row.answer || row.answered_at || row.answeredAt)),
    withProvenance: sources.some((s) => String(s).startsWith('conversation:')),
    raisedCount: row && row.raised_count != null ? Number(row.raised_count) : 0,
    raisedAt: (row && (row.raised_at || row.raisedAt)) || null,
  };
}

/**
 * @param {Array<object>} rows Cognition open-question rows
 * @param {{ now?: number, days?: number }} [options] `days` is the live question term
 */
function summarize(rows, { now = Date.now(), days = 30 } = {}) {
  const records = (Array.isArray(rows) ? rows : []).map((row) => classify(row, now));
  const unanswered = records.filter((r) => !r.answered && r.status === 'proposed');
  const olderThan = {};
  for (const threshold of THRESHOLDS) {
    olderThan[threshold] = unanswered.filter((r) => r.ageDays != null && r.ageDays >= threshold).length;
  }
  return {
    examined: records.length,
    unansweredProposed: unanswered.length,
    answered: records.filter((r) => r.answered).length,
    olderThan,
    lapsedAtTerm: unanswered.filter((r) => r.ageDays != null && r.ageDays >= days).length,
    withProvenance: records.filter((r) => r.withProvenance).length,
    everRaised: records.filter((r) => r.raisedCount > 0).length,
    raisedRecently: records.filter((r) => r.raisedAt
      && Number.isFinite(Date.parse(r.raisedAt))
      && now - Date.parse(r.raisedAt) < 7 * 86400000).length,
  };
}

function render(summary, { days = 30 } = {}) {
  const lines = [
    `Open questions examined: ${summary.examined} — unanswered proposed: ${summary.unansweredProposed}, answered: ${summary.answered}`,
    `With conversation provenance (raisable by the reach picker): ${summary.withProvenance}`,
    `Ever raised: ${summary.everRaised} (raised within the last 7 days: ${summary.raisedRecently})`,
    '',
    ...THRESHOLDS.map((t) => `Unanswered and older than ${t} days: ${summary.olderThan[t]}`),
    `At the live term of ${days} days (GAIA_OPEN_QUESTION_EXPIRY_DAYS), the expiry pass would lapse: ${summary.lapsedAtTerm}`,
  ];
  return lines.join('\n');
}

/**
 * @param {{ cognition: object, log?: Function, now?: number, days?: number }} deps
 */
async function survey({ cognition, log = () => {}, now = Date.now(), days = 30 }) {
  const rows = await cognition.listHypotheses({ kind: 'open_question' });
  const summary = summarize(rows, { now, days });
  log(render(summary, { days }));
  return summary;
}

/**
 * @param {{ argv?: string[], env?: NodeJS.ProcessEnv, deps?: object, log?: Function }} [options]
 */
async function runSurvey({ env = process.env, deps = {}, log = console.log } = {}) {
  const cognition = deps.cognition || createCognitionClient({
    baseUrl: env.COGNITION_URL || 'http://100.65.0.15:8890',
    bankId: env.COGNITION_BANK_ID || 'gaia',
  });
  const days = Number(env.GAIA_OPEN_QUESTION_EXPIRY_DAYS) || 30;
  log('[survey] open questions — read-only, nothing is written; the expiry pass is what lapses them');
  const summary = await survey({ cognition, log, days });
  log('[survey] done — survey only. The expiry pass lapses unanswered questions past the term; answering one in the review list keeps it.');
  return summary;
}

if (require.main === module) {
  runSurvey()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(`[survey] failed: ${err.message}`);
      process.exit(1);
    });
}

module.exports = { THRESHOLDS, classify, summarize, render, survey, runSurvey };
