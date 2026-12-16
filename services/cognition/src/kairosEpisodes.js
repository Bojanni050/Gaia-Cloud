/**
 * Kairos episode storage — a DERIVED narrative synthesis over a span of raw
 * observations, always epistemic_status 'interpretation'. This module only
 * persists what the Kairos synthesizer (services/gaia-api) produced; the
 * clustering and the synthesis happen there. Mirrors the storage-only
 * posture of patterns.js / hypotheses.js: no reasoning lives here.
 *
 * `sources` points back to the raw records (['foundation:<uuid>']),
 * exactly like patterns.sources and hypotheses.sources.
 */
const { pool } = require('./db/pool');
const { NotFoundError, ValidationError } = require('./errors');

const COLUMNS = `
  id, bank_id, start_time, end_time, title, summary, primary_app, involved_apps,
  epistemic_status, sources, created_at, updated_at
`;

const MAX_TITLE_CHARS = 200;

const EPISTEMIC_STATUS = 'interpretation';
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function clampLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

/**
 * Upsert one Kairos episode. The writer owns the id (deterministic from the
 * cluster's first/last observation), so re-processing the same cluster is an
 * idempotent update rather than a duplicate.
 */
async function create(bankId, {
  id, startTime, endTime, title = '', summary, primaryApp = '', involvedApps = [], sources = [],
}) {
  if (!id) throw new ValidationError('id is required');
  if (!startTime || !endTime) throw new ValidationError('start_time and end_time are required');
  if (typeof summary !== 'string' || summary.trim() === '') {
    throw new ValidationError('summary is required');
  }
  if (title != null && typeof title !== 'string') {
    throw new ValidationError('title must be a string');
  }
  // Storage-only, like summary: a title may be absent (''), and empty is kept
  // empty rather than guessed — the client decides how to fall back.
  const cleanTitle = (title || '').trim().slice(0, MAX_TITLE_CHARS);
  const { rows } = await pool.query(
    `INSERT INTO kairos_episodes
       (id, bank_id, start_time, end_time, title, summary, primary_app, involved_apps, epistemic_status, sources)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (bank_id, id) DO UPDATE SET
       start_time = EXCLUDED.start_time,
       end_time = EXCLUDED.end_time,
       title = EXCLUDED.title,
       summary = EXCLUDED.summary,
       primary_app = EXCLUDED.primary_app,
       involved_apps = EXCLUDED.involved_apps,
       sources = EXCLUDED.sources,
       updated_at = now()
     RETURNING ${COLUMNS}`,
    [id, bankId, startTime, endTime, cleanTitle, summary.trim(), primaryApp, involvedApps, EPISTEMIC_STATUS, sources],
  );
  return rows[0];
}

/**
 * Paged listing, newest first. `since` filters on start_time >= since,
 * `until` on start_time < until (the digest reads one closed day, and the
 * half-open window is what makes "yesterday" exact).
 * @returns {{ data: object[], pagination: { page, limit, total_records, has_more } }}
 */
async function list(bankId, {
  page = 1, limit = DEFAULT_LIMIT, since, until, q, primaryApp,
} = {}) {
  const pageNum = Math.max(1, Math.floor(Number(page) || 1));
  const limitNum = clampLimit(limit);
  const offset = (pageNum - 1) * limitNum;

  const where = ['bank_id = $1'];
  const values = [bankId];
  if (since) {
    values.push(since);
    where.push(`start_time >= $${values.length}`);
  }
  if (until) {
    values.push(until);
    where.push(`start_time < $${values.length}`);
  }
  if (primaryApp) {
    values.push(String(primaryApp));
    where.push(`primary_app = $${values.length}`);
  }
  // Case-insensitive literal substring: strpos rather than LIKE, so % and _
  // in a search term stay literal.
  if (q) {
    values.push(String(q));
    where.push(`strpos(lower(concat_ws(' ', summary, primary_app,
      array_to_string(involved_apps, ' '), array_to_string(sources, ' '))),
      lower($${values.length})) > 0`);
  }
  const whereSql = where.join(' AND ');

  const { rows: countRows } = await pool.query(
    `SELECT count(*)::int AS total FROM kairos_episodes WHERE ${whereSql}`,
    values,
  );
  const total = countRows[0].total;

  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM kairos_episodes
     WHERE ${whereSql}
     ORDER BY start_time DESC, created_at DESC, id DESC
     LIMIT ${limitNum} OFFSET ${offset}`,
    values,
  );

  return {
    data: rows,
    pagination: {
      page: pageNum,
      limit: limitNum,
      total_records: total,
      has_more: offset + rows.length < total,
    },
  };
}

/** Aggregates over every episode in a bank, computed in the database. */
async function stats(bankId) {
  const { rows } = await pool.query(
    `SELECT coalesce(nullif(primary_app, ''), 'onbekend') AS app,
            count(*)::int AS total,
            count(*) FILTER (WHERE cardinality(sources) > 0)::int AS with_sources,
            min(start_time) AS earliest,
            max(start_time) AS latest
     FROM kairos_episodes
     WHERE bank_id = $1
     GROUP BY 1`,
    [bankId],
  );
  const result = {
    total: 0, by_primary_app: {}, apps: [], with_sources: 0, without_sources: 0,
    earliest: null, latest: null,
  };
  for (const r of rows) {
    result.total += r.total;
    result.with_sources += r.with_sources;
    result.by_primary_app[r.app] = r.total;
    if (result.earliest === null || r.earliest < result.earliest) result.earliest = r.earliest;
    if (result.latest === null || r.latest > result.latest) result.latest = r.latest;
  }
  result.apps = Object.keys(result.by_primary_app).sort();
  result.without_sources = result.total - result.with_sources;
  return result;
}

async function get(bankId, id) {
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM kairos_episodes WHERE bank_id = $1 AND id = $2`,
    [bankId, id],
  );
  if (rows.length === 0) throw new NotFoundError(`kairos episode not found: ${id}`);
  return rows[0];
}

/**
 * Read the worker watermark for a bank. Missing row / never advanced -> null,
 * meaning "start from the beginning" (the caller decides what that means).
 */
async function getState(bankId) {
  const { rows } = await pool.query(
    'SELECT last_captured_at FROM kairos_state WHERE bank_id = $1',
    [bankId],
  );
  return rows.length === 0 ? null : rows[0].last_captured_at;
}

/** Advance the worker watermark. Monotonic: never moves backwards. */
async function setState(bankId, lastCapturedAt) {
  if (!lastCapturedAt) throw new ValidationError('last_captured_at is required');
  const { rows } = await pool.query(
    `INSERT INTO kairos_state (bank_id, last_captured_at, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (bank_id) DO UPDATE SET
       last_captured_at = GREATEST(kairos_state.last_captured_at, EXCLUDED.last_captured_at),
       updated_at = now()
     RETURNING bank_id, last_captured_at`,
    [bankId, lastCapturedAt],
  );
  return rows[0];
}

module.exports = {
  EPISTEMIC_STATUS,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_TITLE_CHARS,
  create,
  list,
  stats,
  get,
  getState,
  setState,
};
