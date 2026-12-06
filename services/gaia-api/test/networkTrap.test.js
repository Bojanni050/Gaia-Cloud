const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TRAP = path.join(__dirname, 'helpers', 'networkTrap.js');

/** Run `code` in a fresh node process with the trap preloaded. */
function run(code, env = {}) {
  return spawnSync(process.execPath, ['--require', TRAP, '-e', code], {
    encoding: 'utf8',
    timeout: 15000,
    // No test-runner variables: this child is not itself a test run.
    env: { PATH: process.env.PATH, ...env },
  });
}

test('a fetch to a host outside loopback is refused, and the process exits non-zero even if the caller swallows it', () => {
  const r = run("fetch('http://192.0.2.1:8888/v1/x').catch(() => {});");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /network trap/);
  assert.match(r.stderr, /fetch 192\.0\.2\.1/);
});

test('a raw socket outside loopback is refused too (http, not just fetch)', () => {
  const r = run("require('http').get('http://192.0.2.1:8888/y').on('error', () => {});");
  assert.equal(r.status, 1);
  assert.match(r.stderr, /socket 192\.0\.2\.1/);
});

test('loopback passes: tests start their own servers there', () => {
  const r = run(`
    const http = require('http');
    const server = http.createServer((req, res) => res.end('ok')).listen(0, '127.0.0.1', async () => {
      const res = await fetch('http://127.0.0.1:' + server.address().port + '/');
      if (await res.text() !== 'ok') process.exitCode = 3;
      server.close();
    });
  `);
  assert.equal(r.status, 0, r.stderr);
});

test('GAIA_TEST_ALLOW_HOSTS lets a deliberate integration run through', () => {
  const r = run(
    "fetch('http://192.0.2.1:8888/', { signal: AbortSignal.timeout(300) }).catch(() => {});",
    { GAIA_TEST_ALLOW_HOSTS: '192.0.2.1' },
  );
  assert.equal(r.status, 0, r.stderr);
});
