'use strict';

/**
 * Kairos worker — the incremental orchestrator (Layer 2 → 3 boundary).
 *
 * Each run: read the watermark, fetch raw observations since it, group them
 * with the deterministic clusterer, synthesize the CLOSED clusters, persist
 * them (idempotent upsert) and emit each one. Then advance the watermark.
 *
 * THE WATERMARK AXIS (fixed 2026-10-12). Foundation's read seam FILTERS on
 * `captured_at` (system ingest time: `GET /api/memory/episodes?since=`), but the
 * clusterer GROUPS on `observed_at` (event time). For live capture the two are
 * close, but for a BACKFILL they are not (capture-rs can ingest a year of
 * events over a few days), so a cluster's `captured_at` can be anywhere. The old
 * rule advanced the watermark to the last processed cluster's `captured_at`,
 * which could jump past observations that had not been processed yet — a silent
 * skip on a mid-run failure — and could go backwards (re-fetching everything).
 *
 * The fixed rule, `computeSafeWatermark(batch, finalized, current)`:
 *   - the watermark may only name a `captured_at` value below which EVERY
 *     observation is already finalized (in a closed cluster we processed or
 *     skipped). That is `max(captured_at)` among observations strictly below the
 *     earliest still-unfinalized observation's `captured_at`;
 *   - when everything is finalized it is simply `max(captured_at)` of the batch;
 *   - it never moves backwards (monotonic).
 * Because Foundation's `since` is exclusive, that guarantee means the next fetch
 * re-returns exactly the unfinalized observations — never fewer.
 *
 * SUB-MILLISECOND CAPTURED_AT (2026-12-01): the guarantee has one edge. Postgres
 * stores `captured_at` to the microsecond and `Date` truncates to milliseconds, so
 * the batch max can *equal* the stored watermark (`…:35.406794` -> `…:35.406`).
 * The monotonic rule then returned the unchanged watermark, and the exclusive
 * `since` served the same row every 30 s indefinitely — a single non-clusterable
 * chat-import row froze the whole pipeline until a later observation arrived.
 * When the whole batch is finalized and nothing would advance, the cursor now
 * moves one millisecond past the watermark (see `computeSafeWatermark`).
 *
 * Failure-safety, both mirroring Foundation's own reflection job
 * (server/hypothesisReflectionSync.js):
 *   1. Only CLOSED clusters are finalized (the clusterer's trailing open run is
 *      left for the next poll so it grows into one episode, not many fragments).
 *   2. A failing cluster STOPS the batch (its observations are re-fetched), and
 *      the watermark is advanced only over the safely-finalized prefix.
 *
 * EXCEPTION (2026-11-19): an error flagged `clusterSpecific` (the provider refused
 * this cluster's body with a 400, or its answer was not usable JSON) does not
 * stop the batch. The cluster is retried on later runs and parked after
 * MAX_CLUSTER_ATTEMPTS, so one poison cluster cannot freeze the watermark.
 * Provider-wide errors (unreachable, 5xx, 401, 429) still stop the run.
 *
 * REFUSALS (2026-11-22): a 403 (`error.refusal`) is ambiguous, so it is judged by
 * what happens next. It is provisional: the window is left unfinalized and the
 * run goes on. Only when a LATER window is synthesized (the provider and its key
 * demonstrably work) does the refusal count as that window's failed attempt,
 * with the same retry-then-park rule as above. MAX_CONSECUTIVE_REFUSALS in a
 * row with no success between them are the provider's problem: the run stops
 * and nothing is counted, so a revoked key can never park good clusters.
 *
 * CHECKPOINTS (2026-11-19): the watermark is saved after every cluster that cost a
 * model call (when the safe value moved), not only at the end of the run, so
 * progress is visible and a restart re-checks far less. A held-back cluster still
 * pins it; checkpointing changes WHEN it is written, never what it may be.
 *
 * ONE CLUSTER, SEVERAL EPISODES (2026-11-19). A cluster is bounded by time, not
 * by content, so the observation block of one 30-minute browsing cluster could
 * be 161 472 characters (measured on the live store; see partition.js). Every
 * cluster is therefore partitioned into WINDOWS whose rendered prompt fits
 * `maxClusterChars` (default MAX_CLUSTER_PROMPT_CHARS), and each window is its
 * own episode — in order, with nothing dropped. The unit of work in this file is
 * consequently a WINDOW, not a time cluster: one window is one model call,
 * `maxClustersPerRun` bounds windows, and `processed`/`remaining` count
 * episodes. A window never overlaps another, because the walk is greedy from the
 * front and a closed cluster's observation list is stable.
 *
 * Re-fetch is cheap: a cluster whose episode already exists (`readEpisode`) is
 * SKIPPED — no second model call — and counts as finalized, so a conservative
 * watermark never re-spends tokens.
 *
 * THE BATCH BUDGET (fixed 2026-11-05). A run used to process EVERY cluster in
 * the batch before writing the watermark, so a backlog of tens of thousands of
 * observations became one multi-hour run: no progress was visible anywhere,
 * the watermark could not move until the very end, and every run re-fetched the
 * whole backlog. `maxClustersPerRun` bounds one run to a slice of the batch; the
 * watermark then advances over that slice and the next run picks up further.
 * Because the cursor only moves forward on finalized observations, a bounded
 * run loses nothing — it just reports where it stopped.
 */

const { groupObservations } = require('./clusterer');
const { partitionCluster, MAX_CLUSTER_PROMPT_CHARS } = require('./partition');

// Kairos synthesizes NARRATIVE activity episodes. Only screen/activity
// observations belong in that: `source_type === 'system-observation'` (what
// capture-rs feeds). Chats (`chat-import`) are already summarized by
// Chronicle-Gaia; documents are not activity either. Everything else is
// deliberately left out — one owner per job.
const CLUSTERABLE_SOURCE_TYPE = 'system-observation';

// How often a cluster whose own content fails may be retried before it is parked.
const MAX_CLUSTER_ATTEMPTS = 3;

// A 403 is either this cluster's content (a filter) or the provider's key
// (revoked). This many refusals in a row, with no success in between, mean the
// latter: stop the run and park nothing.
const MAX_CONSECUTIVE_REFUSALS = 3;

/**
 * Split a fetched batch into the observations Kairos may cluster and the ones
 * it must leave alone. Pure, no I/O, and never silently keeps an unknown source:
 * a missing or unrecognised `source_type` goes to `skipped` too.
 *
 * @param {Array<{source_type?: string}>} observations
 * @returns {{ clusterable: Array, skipped: Array, skippedByType: Record<string, number> }}
 */
function selectClusterable(observations) {
  const clusterable = [];
  const skipped = [];
  const skippedByType = {};
  for (const o of Array.isArray(observations) ? observations : []) {
    const type = o && typeof o.source_type === 'string' ? o.source_type : null;
    if (type === CLUSTERABLE_SOURCE_TYPE) {
      clusterable.push(o);
    } else {
      skipped.push(o);
      const key = type || '(missing)';
      skippedByType[key] = (skippedByType[key] || 0) + 1;
    }
  }
  return { clusterable, skipped, skippedByType };
}

/**
 * The largest `captured_at` below which every observation is finalized, without
 * ever moving backwards. Pure. See the module header for the reasoning.
 *
 * @param {import('./types').KairosObservation[]} batch
 * @param {Array<{observations?: Array}>} finalizedClusters
 * @param {string|null} currentWatermark
 * @returns {string|null}
 */
function computeSafeWatermark(batch, finalizedClusters, currentWatermark) {
  const ms = (o) => {
    const v = o && o.captured_at != null ? o.captured_at : null;
    if (v == null) return NaN;
    return new Date(v).getTime();
  };

  // `Date` drops everything below a millisecond; Postgres does not. `…:35.406794`
  // and `…:35.406` both read as 406 ms, yet Foundation's exclusive `since` can
  // tell them apart — the row above the cursor is served again. This keeps the
  // sub-millisecond remainder so the caller can see the difference.
  const instant = (o) => {
    const v = o && o.captured_at != null ? o.captured_at : null;
    if (v == null) return NaN;
    const text = String(v);
    const base = new Date(text).getTime();
    if (!Number.isFinite(base)) return NaN;
    const dot = text.indexOf('.');
    if (dot === -1) return base;
    const digits = /^(\d+)/.exec(text.slice(dot + 1));
    if (!digits || digits[1].length <= 3) return base;
    return base + Number(`0.${digits[1].slice(3)}`);
  };

  const finalizedIds = new Set();
  for (const cluster of finalizedClusters || []) {
    for (const o of (cluster && cluster.observations) || []) {
      if (o && o.id != null) finalizedIds.add(String(o.id));
    }
  }

  const unfinalized = (batch || []).filter((o) => !finalizedIds.has(String(o && o.id)));

  let next = null;
  if (unfinalized.length === 0) {
    const all = batch.map(ms).filter(Number.isFinite);
    next = all.length ? Math.max(...all) : null;
  } else {
    const cut = Math.min(...unfinalized.map(ms).filter(Number.isFinite));
    if (Number.isFinite(cut)) {
      const below = batch.map(ms).filter((v) => Number.isFinite(v) && v < cut);
      next = below.length ? Math.max(...below) : null;
    }
  }

  const currentMs = currentWatermark ? new Date(currentWatermark).getTime() : null;
  if (next == null) return currentWatermark || null;
  if (currentMs != null && next <= currentMs) {
    // Everything in the batch is finalized, yet the batch max truncates onto the
    // cursor while still being strictly above it (a sub-millisecond captured_at).
    // Nothing below is left to protect, so step one millisecond past the cursor:
    // enough to exclude the row, small enough to skip nothing.
    const maxInstant = Math.max(...batch.map(instant).filter(Number.isFinite));
    if (unfinalized.length === 0 && Number.isFinite(maxInstant) && maxInstant > currentMs) {
      return new Date(currentMs + 1).toISOString();
    }
    return currentWatermark;
  }
  return new Date(next).toISOString();
}

/**
 * @param {{
 *   bankId: string,
 *   now?: () => Date,
 *   readWatermark: () => Promise<string|null>,
 *   writeWatermark: (iso: string) => Promise<void>,
 *   fetchObservations: (sinceIso: string|null) => Promise<import('./types').KairosObservation[]>,
 *   synthesize: (cluster: import('./types').ObservationCluster, bankId: string) => Promise<object>,
 *   saveEpisode: (episode: object) => Promise<void>,
 *   readEpisode?: (episodeId: string) => Promise<object|null>,
 *   episodeIdFor?: (clusterId: string) => string,
 *   emit?: (episode: object) => void,
 *   maxClustersPerRun?: number,
 *   maxClusterChars?: number,
 *   logger?: { info: Function, warn: Function, error: Function },
 * }} deps
 */
function createKairosWorker({
  bankId,
  now = () => new Date(),
  readWatermark,
  writeWatermark,
  fetchObservations,
  synthesize,
  saveEpisode,
  readEpisode,
  episodeIdFor,
  emit,
  maxClustersPerRun = Number.POSITIVE_INFINITY,
  maxClusterChars = MAX_CLUSTER_PROMPT_CHARS,
  logger = console,
} = {}) {
  if (!bankId) throw new Error('kairos worker requires a bankId');
  const required = { readWatermark, writeWatermark, fetchObservations, synthesize, saveEpisode };
  for (const [name, fn] of Object.entries(required)) {
    if (typeof fn !== 'function') throw new Error(`kairos worker requires ${name}`);
  }
  // A non-positive or non-finite budget means "no cap" (the old behaviour).
  const clusterBudget =
    Number.isFinite(maxClustersPerRun) && maxClustersPerRun > 0
      ? Math.floor(maxClustersPerRun)
      : Number.POSITIVE_INFINITY;

  // Same idiom for the prompt budget: a non-positive or non-finite value means
  // one episode per cluster, however big the cluster is (partition.js).
  const promptBudget =
    Number.isFinite(maxClusterChars) && maxClusterChars > 0
      ? Math.floor(maxClusterChars)
      : Number.POSITIVE_INFINITY;

  // In-memory on purpose: a restart simply gives a cluster three fresh attempts.
  const clusterFailures = new Map();

  /** The episode already stored for a cluster, or null (skip = no model call). */
  async function existingEpisode(cluster) {
    if (typeof readEpisode !== 'function' || typeof episodeIdFor !== 'function') return null;
    try {
      return await readEpisode(episodeIdFor(cluster.id));
    } catch (_) {
      return null; // 404 or an unreachable store: treat as "not done", re-synthesize.
    }
  }

  /**
   * One batch: fetch, cluster, finalize closed clusters (synthesize or skip),
   * advance the watermark safely. @returns {Promise<object>}
   */
  async function runOnce() {
    const since = await readWatermark();
    const observations = await fetchObservations(since);
    if (!Array.isArray(observations) || observations.length === 0) {
      return { processed: 0, emitted: 0, skipped: 0, failed: 0, remaining: 0 };
    }

    // Source selection is the boundary: only activity observations are clustered.
    // The skipped ones count as finalized for THIS batch's watermark (so a
    // chat-only batch still advances), but are never clustered, never
    // synthesized and never persisted.
    const { clusterable, skipped, skippedByType } = selectClusterable(observations);
    if (skipped.length > 0) {
      logger.info?.(`[kairos] skipped ${skipped.length} non-clusterable observations by source_type: ${JSON.stringify(skippedByType)}`);
    }

    // One closed cluster is one episode — unless its observation block is too
    // big to send, in which case partition.js cuts it into consecutive windows
    // and each window becomes its own episode. The unit of work below (and of
    // the run budget) is therefore a window: exactly one model call.
    const episodeWindows = [];
    for (const cluster of groupObservations(clusterable, { now: now().toISOString() })) {
      const windows = partitionCluster(cluster, { maxChars: promptBudget });
      // Say it once per split cluster. Without this line a split is visible only
      // as a count, and "did the budget do anything in production?" would have no
      // answer in the log. It repeats on a re-fetch, which is honest: the same
      // cluster is partitioned again on every run that sees it.
      if (windows.length > 1) {
        logger.info?.(`[kairos] ${cluster.id} is ${windows.length} episodes (observation block over ${promptBudget} chars)`);
      }
      episodeWindows.push(...windows);
    }

    const finalized = [];
    if (skipped.length > 0) finalized.push({ observations: skipped });
    let finalizedClusters = 0;
    let processed = 0;
    let emitted = 0;
    let skippedEpisodes = 0;

    // `written` is what the store holds right now; a checkpoint only writes when
    // the safe watermark is genuinely further, so the cursor is saved as the work
    // happens instead of once at the end of a (possibly hours-long) run.
    let written = since;
    const advance = async () => {
      const next = computeSafeWatermark(observations, finalized, written);
      const progress = `${finalizedClusters}/${episodeWindows.length} episodes finalized, ${observations.length} observations fetched`;
      if (!next || next === written) {
        logger.info?.(`[kairos] watermark unchanged at ${written || '(none)'} (${progress})`);
        return;
      }
      try {
        await writeWatermark(next);
        logger.info?.(`[kairos] watermark ${written || '(none)'} -> ${next} (${progress})`);
        written = next;
      } catch (error) {
        // a failed watermark write just means a re-fetch next run
        logger.warn?.(`[kairos] watermark write failed for ${next}, will re-fetch: ${error.message}`);
      }
    };
    // After each cluster that cost a model call: save the cursor if it moved.
    // Silent when it did not (a held-back cluster keeps it in place).
    const checkpoint = async () => {
      const next = computeSafeWatermark(observations, finalized, written);
      if (!next || next === written) return;
      try {
        await writeWatermark(next);
        logger.info?.(`[kairos] watermark ${written || '(none)'} -> ${next} (checkpoint)`);
        written = next;
      } catch (error) {
        logger.warn?.(`[kairos] watermark checkpoint failed for ${next}, will retry: ${error.message}`);
      }
    };

    // One failed attempt for a window whose own content the provider refused:
    // retried on later runs, parked (finalized without an episode) at the limit.
    const recordClusterFailure = async (episodeWindow, error) => {
      const attempts = (clusterFailures.get(episodeWindow.id) || 0) + 1;
      if (attempts >= MAX_CLUSTER_ATTEMPTS) {
        clusterFailures.delete(episodeWindow.id);
        logger.warn?.(`[kairos] parked ${episodeWindow.id} after ${attempts} failed attempts (no episode): ${error.message}`);
        finalizedClusters += 1;
        finalized.push(episodeWindow);
        await checkpoint();
      } else {
        clusterFailures.set(episodeWindow.id, attempts);
        logger.error?.(`[kairos] synthesis failed for ${episodeWindow.id} (attempt ${attempts}/${MAX_CLUSTER_ATTEMPTS}), moving on: ${error.message}`);
      }
    };
    // 403 refusals waiting for proof that the provider works (see REFUSALS above).
    let pendingRefusals = [];

    for (const episodeWindow of episodeWindows) {
      // A bounded run stops here and lets the watermark advance over the slice
      // it finished; the rest is picked up by the next run. See the header.
      if (finalizedClusters >= clusterBudget) break;
      try {
        const existing = await existingEpisode(episodeWindow);
        if (existing) {
          // Already synthesized in an earlier run (re-fetched on a conservative
          // watermark): finalize it WITHOUT a second model call.
          skippedEpisodes += 1;
          finalizedClusters += 1;
          finalized.push(episodeWindow);
          continue;
        }
        const episode = await synthesize(episodeWindow, bankId);
        // The provider took this window, so the earlier 403s were about THEIR
        // content. Count them now, each as one failed attempt.
        if (pendingRefusals.length > 0) {
          const settled = pendingRefusals;
          pendingRefusals = [];
          for (const refused of settled) await recordClusterFailure(refused.window, refused.error);
        }
        await saveEpisode(episode);
        processed += 1;
        finalizedClusters += 1;
        finalized.push(episodeWindow);
        await checkpoint();
        if (emit) {
          emitted += 1;
          try {
            emit(episode);
          } catch (emitError) {
            logger.warn?.(`[kairos] emit failed for ${episode.id}: ${emitError.message}`);
          }
        }
      } catch (error) {
        if (error && error.clusterSpecific) {
          // The provider refused THIS episode window's content (or answered
          // garbage for it). One such window used to stop every run for good
          // (2026-11-19). Leave it unfinalized and go on; after
          // MAX_CLUSTER_ATTEMPTS it is parked (finalized without an episode) so
          // the watermark can pass it.
          await recordClusterFailure(episodeWindow, error);
          continue;
        }
        if (error && error.refusal) {
          pendingRefusals.push({ window: episodeWindow, error });
          if (pendingRefusals.length < MAX_CONSECUTIVE_REFUSALS) {
            logger.warn?.(`[kairos] ${episodeWindow.id} refused with 403, moving on to see whether the provider takes the next window`);
            continue;
          }
          // Several refusals in a row: not this content, the provider. Fall
          // through to the stop below and count none of them.
          logger.error?.(`[kairos] ${pendingRefusals.length} windows in a row refused with 403, treating it as the provider's problem`);
        }
        // Stop the run here: do NOT finalize this window, so its observations
        // are re-fetched. The watermark still advances over the safe prefix.
        logger.error?.(`[kairos] synthesis failed for ${episodeWindow.id}, stopping batch: ${error.message}`);
        await advance();
        return {
          processed,
          emitted,
          skipped: skippedEpisodes,
          failed: episodeWindows.length - finalizedClusters,
          remaining: Math.max(0, episodeWindows.length - finalizedClusters),
        };
      }
    }

    await advance();
    // `remaining` is what this run's budget left for the next one (0 = caught up).
    return { processed, emitted, skipped: skippedEpisodes, failed: 0, remaining: Math.max(0, episodeWindows.length - finalizedClusters) };
  }

  return { runOnce };
}

module.exports = { createKairosWorker, computeSafeWatermark, selectClusterable, CLUSTERABLE_SOURCE_TYPE };
