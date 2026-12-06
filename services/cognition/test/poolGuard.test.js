const test = require('node:test');
const assert = require('node:assert/strict');

const { pool, createPool, isTestRun } = require('../src/db/pool');

test('a test run is detected, by the node test runner and by NODE_ENV', () => {
  assert.equal(isTestRun({ NODE_TEST_CONTEXT: 'child-v8' }), true);
  assert.equal(isTestRun({ NODE_ENV: 'test' }), true);
  assert.equal(isTestRun({ NODE_ENV: 'production' }), false);
  assert.equal(isTestRun({}), false);
});

test('the shared pool refuses to query while tests run, even with DATABASE_URL set', async () => {
  // This process IS a test run (node --test), so the pool required above is the guarded one.
  await assert.rejects(() => pool.query('SELECT 1'), /blocked in a test run/);
  await assert.rejects(() => pool.connect(), /blocked in a test run/);
});

test('DATABASE_URL is ignored in a test run', async () => {
  const guarded = createPool({ NODE_ENV: 'test', DATABASE_URL: 'postgres://real.example/prod' });
  await assert.rejects(() => guarded.query('SELECT 1'), /DATABASE_URL is deliberately ignored/);
  await guarded.end();
});

test('COGNITION_TEST_DATABASE_URL is the only connection a test run may configure', async () => {
  const separate = createPool({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgres://real.example/prod',
    COGNITION_TEST_DATABASE_URL: 'postgres://localhost/cognition_test',
  });
  assert.match(separate.options.connectionString, /cognition_test$/);
  await separate.end();
});

test('outside a test run the pool uses DATABASE_URL as before', async () => {
  const live = createPool({ DATABASE_URL: 'postgres://localhost/cognition' });
  assert.match(live.options.connectionString, /\/cognition$/);
  await live.end();
});
