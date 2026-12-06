const { Pool } = require('pg');

/**
 * Is this process a test run?
 *
 * `NODE_TEST_CONTEXT` is set by `node --test` in every test process, so this
 * holds for `npm test` on any OS without a per-shell `NODE_ENV=test` prefix.
 * `NODE_ENV=test` covers other runners.
 */
function isTestRun(env = process.env) {
  return env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT);
}

/**
 * Build the pool.
 *
 * In a test run the pool NEVER reads `DATABASE_URL`: that is the real store,
 * and the tests used to depend on every test remembering to replace
 * `pool.query` with a fake before the first query. Forgetting once would have
 * run test SQL against whatever `DATABASE_URL` pointed at. Now a test run gets
 * a pool that refuses to query, so the same mistake fails loudly instead.
 *
 * A test that really needs a database sets `COGNITION_TEST_DATABASE_URL` to a
 * separate one; that is the only connection a test run may make.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {import('pg').Pool}
 */
function createPool(env = process.env) {
  if (!isTestRun(env)) return new Pool({ connectionString: env.DATABASE_URL });
  if (env.COGNITION_TEST_DATABASE_URL) {
    return new Pool({ connectionString: env.COGNITION_TEST_DATABASE_URL });
  }
  // Pool connects lazily, so building it without a connection string opens
  // nothing; its entry points are replaced so no query can leave the process.
  const guarded = new Pool({ connectionString: 'postgres://blocked-in-tests.invalid/none' });
  const refuse = async () => {
    throw new Error(
      'Database access blocked in a test run: replace pool.query with a fake '
      + '(see test/helpers/fakePool.js) or set COGNITION_TEST_DATABASE_URL to a separate test database. '
      + 'DATABASE_URL is deliberately ignored here.',
    );
  };
  guarded.query = refuse;
  guarded.connect = refuse;
  return guarded;
}

const pool = createPool();

module.exports = { pool, createPool, isTestRun };
