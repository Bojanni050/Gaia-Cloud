'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { readCognitionConfig, createCognitionClient, createFromEnv } = require('../src/cognitionClient');

function fakeFetch() {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init, body: init.body ? JSON.parse(init.body) : undefined });
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { calls, fetchImpl };
}

test('defaults: bank gaia, Tailscale cognition URL', () => {
  const config = readCognitionConfig({});
  assert.equal(config.bankId, 'gaia');
  assert.match(config.baseUrl, /:8890$/);
});

test('listHypotheses scopes to the bank and forwards status/kind filters', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createCognitionClient({ baseUrl: 'http://c:8890', bankId: 'gaia', fetchImpl });

  await client.listHypotheses({ status: 'testing', kind: 'mental_model' });

  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /\/v1\/banks\/gaia\/hypotheses\?/);
  assert.ok(calls[0].url.includes('status=testing'));
  assert.ok(calls[0].url.includes('kind=mental_model'));
});

test('proposeHypothesis POSTs the record', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createCognitionClient({ baseUrl: 'http://c:8890', fetchImpl });

  await client.proposeHypothesis({ statement: 'x', kind: 'hypothesis', sources: ['foundation:1'] });

  assert.equal(calls[0].init.method, 'POST');
  assert.match(calls[0].url, /\/hypotheses$/);
  assert.deepEqual(calls[0].body.sources, ['foundation:1']);
});

test('lifecycle verbs hit their routes (corroborate, confirm, reject, supersede)', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createCognitionClient({ baseUrl: 'http://c:8890', fetchImpl });

  await client.markCorroborated('h1');
  await client.confirmHypothesis('h1');
  await client.rejectHypothesis('h1', { reason: 'no', verwerpBron: 'mens' });
  await client.supersedeHypothesis('h1', { supersededById: 'h2', reason: 'newer' });

  assert.match(calls[0].url, /\/hypotheses\/h1\/corroborate$/);
  assert.match(calls[1].url, /\/hypotheses\/h1\/confirm$/);
  assert.match(calls[2].url, /\/hypotheses\/h1\/reject$/);
  assert.equal(calls[2].body.verwerp_bron, 'mens');
  assert.match(calls[3].url, /\/hypotheses\/h1\/supersede$/);
  assert.equal(calls[3].body.superseded_by_id, 'h2');
});

test('an unreachable Cognition throws a calm error without host leakage', async () => {
  const client = createCognitionClient({
    baseUrl: 'http://c:8890',
    fetchImpl: async () => { throw new Error('ECONNREFUSED http://c:8890'); },
  });
  await assert.rejects(
    () => client.listHypotheses(),
    (err) => /cognition .* unreachable/.test(err.message) && !/c:8890/.test(err.message),
  );
});

test('createFromEnv always returns a client (Tailscale default)', () => {
  const client = createFromEnv({});
  assert.equal(typeof client.listHypotheses, 'function');
});

test('Kairos episode verbs hit their routes (list, create, state)', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createCognitionClient({ baseUrl: 'http://c:8890', bankId: 'gaia', fetchImpl });

  await client.listKairosEpisodes({ page: 2, limit: 5, since: '2026-10-01T00:00:00Z' });
  assert.equal(calls[0].init.method, 'GET');
  assert.match(calls[0].url, /\/v1\/banks\/gaia\/episodes\?/);
  assert.ok(calls[0].url.includes('page=2'));
  assert.ok(calls[0].url.includes('limit=5'));

  await client.createKairosEpisode({ id: 'kei_1', summary: 's', sources: ['foundation:x'] });
  assert.equal(calls[1].init.method, 'POST');
  assert.match(calls[1].url, /\/episodes$/);
  assert.deepEqual(calls[1].body.sources, ['foundation:x']);

  await client.setKairosState('2026-10-04T10:00:00Z');
  assert.equal(calls[2].init.method, 'PUT');
  assert.match(calls[2].url, /\/episodes\/state$/);
  assert.equal(calls[2].body.last_captured_at, '2026-10-04T10:00:00Z');
});

test('getKairosState reads last_captured_at out of the state response', async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ last_captured_at: '2026-10-04T10:00:00Z' }) };
  };
  const client = createCognitionClient({ baseUrl: 'http://c:8890', bankId: 'gaia', fetchImpl });
  const state = await client.getKairosState();
  assert.equal(state, '2026-10-04T10:00:00Z');
  assert.match(calls[0].url, /\/episodes\/state$/);
});

test('mergeObservationGround PATCHes the recall ground onto one observation', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createCognitionClient({ baseUrl: 'http://c:8890', bankId: 'gaia', fetchImpl });

  await client.mergeObservationGround('o-1', ['unit-1', 'unit-2']);

  assert.equal(calls[0].init.method, 'PATCH');
  assert.match(calls[0].url, /\/v1\/banks\/gaia\/observations\/o-1\/ground$/);
  assert.deepEqual(calls[0].body, { recall_ground: ['unit-1', 'unit-2'] });
});

test('mergeObservationGround coerces a non-array to an empty list', async () => {
  const { calls, fetchImpl } = fakeFetch();
  const client = createCognitionClient({ baseUrl: 'http://c:8890', fetchImpl });

  await client.mergeObservationGround('o-1', null);

  assert.deepEqual(calls[0].body, { recall_ground: [] });
});

// --- the real default address is off limits in a test run -------------------

test('a test run never reaches the default (real) Cognition address, even with a stubbed fetch', async () => {
  let reached = false;
  const fetchImpl = async () => { reached = true; return { ok: true, status: 200, json: async () => [] }; };
  const client = createCognitionClient({ fetchImpl }); // no baseUrl → DEFAULT_BASE_URL
  await assert.rejects(() => client.listHypotheses({ status: 'testing' }), /blocked in a test run/);
  assert.equal(reached, false, 'no request left the client');
});

test('a test that names its own address still works', async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => [] });
  const client = createCognitionClient({ baseUrl: 'http://cognition.test:8890', fetchImpl });
  assert.deepEqual(await client.listHypotheses({}), []);
});

test('isTestRun recognises the node test runner and NODE_ENV', () => {
  const { isTestRun } = require('../src/cognitionClient');
  assert.equal(isTestRun({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(isTestRun({ NODE_ENV: 'test' }), true);
  assert.equal(isTestRun({ NODE_ENV: 'production' }), false);
  assert.equal(isTestRun({}), false);
});
