'use strict';

/**
 * Env overrides for tests that call createApp().
 *
 * createApp() starts three background scans (hypothesis soft-promotion,
 * expiry, belief formation) that poll Cognition at startup and can expire or
 * promote hypotheses. Without COGNITION_URL they poll the real store's default
 * address. A test that only exercises routes has no use for them, so they are
 * switched off, and the Cognition address points at a name that cannot resolve
 * (RFC 6761 `.invalid`) in case something else still builds a client.
 *
 * Spread it into the env handed to createApp():
 *   createApp({ ...ISOLATED_COGNITION, GAIA_API_TOKEN: ... })
 * A test of the scans themselves builds them directly, with their own stubs.
 */
const ISOLATED_COGNITION = Object.freeze({
  COGNITION_URL: 'http://cognition.invalid:8890',
  GAIA_HYPOTHESIS_SCAN: 'false',
  GAIA_HYPOTHESIS_EXPIRY: 'false',
  GAIA_BELIEF_FORMATION: 'false',
});

module.exports = { ISOLATED_COGNITION };
