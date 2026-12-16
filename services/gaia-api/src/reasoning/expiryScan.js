'use strict';

/**
 * Hypothesis expiry pass — the periodic decision that a statement has lapsed.
 *
 * A hypothesis is often formed before there is any proof: it is a possible
 * explanation, and the ordinary cycle is that evidence arrives and moves it
 * from `proposed` to `testing`. But when nothing ever arrives and nothing
 * touches it again, it is not knowledge and it is not a judgement either — it
 * is residue. Left alone it piles up: the review round only surfaces a handful
 * that carry weight, so an evidence-less statement sits in `proposed` forever,
 * neither judged nor let go, only counted in the sidebar's "waiting" figure.
 *
 * So it lapses. This pass is the decision half (Logos's side); Cognition only
 * persists the step it is given — the same split as the soft-promotion pass
 * next door, and it reuses that module's row mapper because both read the same
 * store shape.
 *
 * Deliberately NOT a rejection: `rejected` means there was a substantive
 * reason to dismiss a statement, `expired` means nothing happened at all. It
 * is therefore not a quarantine — evidence that arrives later revives it (see
 * the first-evidence step in hypothesisManager), because a lapsed hypothesis is
 * not a false one. Nothing is deleted: the record keeps its `expired_at` so
 * the lapse stays checkable.
 *
 * The same residue collects in open questions: a question nobody answered
 * and nothing touched sits in `proposed` forever, counted in the sidebar's
 * "waiting" figure and never asked (the reach picker only ever sees questions
 * carrying the conversation they came from). So an unanswered question lapses
 * on its own term too — GAIA_OPEN_QUESTION_EXPIRY_DAYS (default 30) — unless
 * Gaia raised it in the last week, which is still fresh, not residue. Lapsing
 * a question is still a lapse, not a judgement: nothing is deleted, and a
 * person can still answer it afterwards (Cognition's `answer` accepts any
 * status but rejected/confirmed).
 *
 * The gate itself lives in ONE place, `isExpirable()` in hypothesisManager —
 * this pass only asks it. It runs every GAIA_HYPOTHESIS_EXPIRY_INTERVAL_MS
 * (default 15 minutes) over hypotheses and open questions sitting in
 * `proposed`, lapses the ones past their term (hypotheses: no supporting
 * evidence, GAIA_HYPOTHESIS_EXPIRY_DAYS default 14; questions: unanswered,
 * GAIA_OPEN_QUESTION_EXPIRY_DAYS default 30), logs one line per pass, and
 * never throws. Off with GAIA_HYPOTHESIS_EXPIRY=false.
 */

const {
  isExpirable,
  DEFAULT_EXPIRY_DAYS,
  DEFAULT_OPEN_QUESTION_EXPIRY_DAYS,
} = require('./hypothesisManager');
const { fromStoreRecord } = require('./softPromotionScan');
const { flag } = require('../flags');

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000;

/**
 * @param {{
 *   cognition?: object,
 *   sink?: object,
 *   env?: NodeJS.ProcessEnv,
 *   intervalMs?: number,
 *   days?: number,
 *   openQuestionDays?: number,
 *   now?: () => number,
 *   logger?: object,
 * }} deps
 * @returns {{ start: () => void, stop: () => void, runOnce: () => Promise<object>, enabled: boolean }|null}
 */
const PASS = 'expiry'; // the name it answers to in GET /admin/api/scans

function createExpiryScan({
  cognition,
  sink,
  env = process.env,
  intervalMs = Number(env.GAIA_HYPOTHESIS_EXPIRY_INTERVAL_MS) || DEFAULT_INTERVAL_MS,
  days = Number(env.GAIA_HYPOTHESIS_EXPIRY_DAYS) || DEFAULT_EXPIRY_DAYS,
  openQuestionDays = Number(env.GAIA_OPEN_QUESTION_EXPIRY_DAYS) || DEFAULT_OPEN_QUESTION_EXPIRY_DAYS,
  now = Date.now,
  logger = console,
  registry = null,
} = {}) {
  if (!flag(env, 'GAIA_HYPOTHESIS_EXPIRY', { default: true })) {
    registry?.declare(PASS, { enabled: false, reason: 'GAIA_HYPOTHESIS_EXPIRY is off' });
    return null;
  }
  if (!cognition || typeof cognition.listHypotheses !== 'function') {
    logger.warn?.('[hypotheses] expiry pass not started: Cognition client unavailable');
    registry?.declare(PASS, { enabled: false, reason: 'Cognition client unavailable' });
    return null;
  }
  if (!sink || typeof sink.update !== 'function') {
    logger.warn?.('[hypotheses] expiry pass not started: hypothesis sink unavailable');
    registry?.declare(PASS, { enabled: false, reason: 'hypothesis sink unavailable' });
    return null;
  }
  registry?.declare(PASS, { enabled: true, intervalMs });

  let running = false;
  let timer = null;

  /** One pass. Never throws; the caller logs an `{ error }` result like the other workers. */
  async function runOnce() {
    if (running) return { skipped: true };
    running = true;
    try {
      // Two kinds, two queries: an unfiltered `proposed` read would also haul
      // in every relationship, which the gate would only refuse row by row.
      const result = { examined: 0, expired: 0, skipped: 0, failed: 0, ids: [], byKind: {} };
      const at = now();
      for (const kind of ['hypothesis', 'open_question']) {
        const rows = await cognition.listHypotheses({ status: 'proposed', kind });
        const perKind = { examined: 0, expired: 0, skipped: 0, failed: 0 };
        result.byKind[kind] = perKind;
        for (const row of Array.isArray(rows) ? rows : []) {
          const h = fromStoreRecord(row);
          result.examined += 1;
          perKind.examined += 1;
          if (!isExpirable(h, { days, openQuestionDays, now: at })) {
            result.skipped += 1;
            perKind.skipped += 1;
            continue;
          }
          try {
            // Both sides are identical apart from the status, so the sink sends
            // only the lifecycle verb (`POST /hypotheses/:id/expire`) and mirrors
            // the record — no patch, no evidence calls.
            await sink.update(h.id, { ...h, status: 'expired' }, h);
            result.expired += 1;
            perKind.expired += 1;
            result.ids.push(h.id);
          } catch (error) {
            result.failed += 1;
            perKind.failed += 1;
            logger.warn?.(`[hypotheses] expiry failed for ${h.id}: ${error.message}`);
          }
        }
      }
      if (result.expired > 0) {
        const parts = [];
        if (result.byKind.hypothesis.expired > 0) {
          parts.push(`${result.byKind.hypothesis.expired} statement(s) that never gained evidence`);
        }
        if (result.byKind.open_question.expired > 0) {
          parts.push(`${result.byKind.open_question.expired} unanswered question(s) nobody came back to`);
        }
        logger.info?.(`[hypotheses] lapsed ${parts.join(' and ') || `${result.expired} record(s)`}`);
      }
      return result;
    } catch (error) {
      logger.error?.(`[hypotheses] expiry pass failed: ${error.message}`);
      return { error: error.message };
    } finally {
      running = false;
    }
  }

  /**
   * One run, recorded. The timer and a hand-asked run both go through here, so
   * `GET /admin/api/scans` can show what this pass last did. The re-entrancy
   * answer (`{ skipped: true }`) is not a run and is not recorded: it would
   * overwrite the counts of the run that is still going.
   */
  async function pass() {
    const at = now();
    const result = await runOnce();
    if (!(result && result.skipped === true)) registry?.record(PASS, { at, durationMs: now() - at, result });
    return result;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { void pass(); }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    void pass();
    logger.info?.(`[hypotheses] expiry pass started (every ${intervalMs}ms, terms ${days} days for hypotheses, ${openQuestionDays} days for open questions)`);
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, runOnce: pass, enabled: true };
}

module.exports = { createExpiryScan, DEFAULT_INTERVAL_MS };
