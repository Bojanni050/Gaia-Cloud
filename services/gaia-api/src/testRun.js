'use strict';

/**
 * Is this process a test run?
 *
 * `node --test` sets NODE_TEST_CONTEXT in every test process, so this holds for
 * `npm test` on any OS without a per-shell `NODE_ENV=test` prefix (which does
 * not work in cmd or PowerShell). `NODE_ENV=test` covers other runners.
 *
 * Used by the clients that have a hard-coded default address for a real
 * service, so a test run cannot reach it by forgetting to name its own.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function isTestRun(env = process.env) {
  return env.NODE_ENV === 'test' || Boolean(env.NODE_TEST_CONTEXT);
}

module.exports = { isTestRun };
