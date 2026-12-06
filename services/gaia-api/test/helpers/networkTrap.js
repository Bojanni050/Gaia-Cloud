'use strict';

/**
 * Network trap for the test suite. Loaded with `node --require` by `npm test`,
 * so it is in place in every test process before any test code runs.
 *
 * Why: services here have hard-coded default addresses for REAL stores
 * (Cognition, Hindsight) and a test that forgets to name its own, or to stub
 * `fetch`, would otherwise read from or write to them on a machine that can
 * reach them. The per-client guards catch the known addresses; this catches
 * everything else, including the next one.
 *
 * What it does:
 *   - `fetch` and any TCP/TLS connection to a host that is not loopback is
 *     refused with a clear error, and recorded;
 *   - when the process ends with anything recorded, it exits non-zero and says
 *     what was reached and from where, so a best-effort `catch` in the code
 *     under test cannot hide it;
 *   - loopback (127.x, localhost, ::1) and unix sockets pass: tests start their
 *     own servers there.
 *
 * A test that stubs `globalThis.fetch` replaces the trap's wrapper and never
 * touches the network, which is fine. Raw sockets are still caught underneath.
 *
 * Escape hatch, for a deliberate integration run: GAIA_TEST_ALLOW_HOSTS=host1,host2
 */

const net = require('net');

const allowed = new Set(
  String(process.env.GAIA_TEST_ALLOW_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean),
);
const attempts = new Map(); // "kind host" -> where from

function isLoopback(host) {
  return /^(127\.|localhost$|\[?::1\]?$|0\.0\.0\.0$|::ffff:127\.)/i.test(String(host || ''));
}

function permitted(host) {
  const h = String(host || '').toLowerCase();
  return isLoopback(h) || allowed.has(h);
}

function origin() {
  return new Error().stack
    .split('\n')
    .filter((line) => /[\\/]gaia-api[\\/](src|test)[\\/]/.test(line) && !/networkTrap\.js/.test(line))
    .slice(0, 3)
    .map((line) => line.trim().replace(/^at /, '').replace(/^.*[\\/]gaia-api[\\/]/, ''))
    .join(' < ');
}

function record(kind, host) {
  const key = `${kind} ${host}`;
  if (!attempts.has(key)) attempts.set(key, origin() || '(no gaia-api frame)');
}

const realFetch = globalThis.fetch;
if (typeof realFetch === 'function') {
  globalThis.fetch = function trappedFetch(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || String(input);
    let host = '';
    try { host = new URL(url).hostname; } catch (_) { /* relative or malformed: leave to fetch */ }
    if (!host || permitted(host)) return realFetch.call(this, input, init);
    record('fetch', host);
    return Promise.reject(new Error(`network blocked in a test run: fetch ${host} (set GAIA_TEST_ALLOW_HOSTS to allow)`));
  };
}

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function trappedConnect(...args) {
  let first = args[0];
  if (Array.isArray(first)) first = first[0]; // net normalises its arguments into an array
  let host;
  if (first && typeof first === 'object') {
    host = first.path ? 'unix' : (first.host || 'localhost');
  } else {
    host = typeof args[1] === 'string' ? args[1] : 'localhost';
  }
  if (host === 'unix' || permitted(host)) return realConnect.apply(this, args);
  record('socket', host);
  process.nextTick(() => this.destroy(new Error(`network blocked in a test run: connect ${host}`)));
  return this;
};

process.on('exit', () => {
  if (attempts.size === 0) return;
  const lines = [...attempts].map(([what, from]) => `  ${what}  <  ${from}`);
  process.stderr.write(
    `\nnetwork trap: this test process tried to reach outside loopback:\n${lines.join('\n')}\n`
    + 'Name a test address, stub the client, or set GAIA_TEST_ALLOW_HOSTS for a deliberate integration run.\n',
  );
  process.exitCode = 1;
});
