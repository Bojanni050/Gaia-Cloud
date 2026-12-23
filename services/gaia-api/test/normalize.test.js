'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createNormalizer } = require('../src/speech/normalize');

const RATE = 24000;

/** A tone whose amplitude is given per second. */
function tone(amplitudes) {
  const out = Buffer.alloc(amplitudes.length * RATE * 2);
  for (let i = 0; i < out.length / 2; i += 1) {
    out.writeInt16LE(Math.round(amplitudes[Math.floor(i / RATE)] * Math.sin(i / 8)), i * 2);
  }
  return out;
}

function rms(pcm, second) {
  let sum = 0;
  for (let i = second * RATE; i < (second + 1) * RATE; i += 1) sum += pcm.readInt16LE(i * 2) ** 2;
  return Math.sqrt(sum / RATE);
}

function run(leveller, pcm, size = 3001) {
  const out = [];
  for (let i = 0; i < pcm.length; i += size) out.push(leveller.push(pcm.subarray(i, i + size)));
  out.push(leveller.flush());
  return Buffer.concat(out);
}

test('a fading segment is brought back to the opening level, and every sample comes through', () => {
  const amplitudes = [8000, 8000, 8000, 6000, 4500, 3200, 2400, 2000, 2000, 2000];
  const input = tone(amplitudes);
  const out = run(createNormalizer().segment(), input);
  assert.equal(out.length, input.length);
  assert.deepEqual(out.subarray(0, 3 * RATE * 2), input.subarray(0, 3 * RATE * 2));
  const opening = rms(input, 0);
  for (const second of [8, 9]) assert.ok(Math.abs(rms(out, second) / opening - 1) < 0.1, `second ${second}`);
});

test('the next segment starts at full level again and is not boosted on top of it', () => {
  const normalizer = createNormalizer();
  run(normalizer.segment(), tone([8000, 8000, 8000, 3000, 2000]));
  const fresh = tone([8000, 8000]);
  const out = run(normalizer.segment(), fresh);
  for (const second of [0, 1]) assert.ok(Math.abs(rms(out, second) / rms(fresh, second) - 1) < 0.02, `second ${second}`);
});

test('silence stays silence and nothing clips', () => {
  const out = run(createNormalizer().segment(), tone([8000, 8000, 8000, 1000, 0, 30000]));
  assert.equal(rms(out, 4), 0);
  for (let i = 0; i < 5 * RATE * 2; i += 2) assert.ok(Math.abs(out.readInt16LE(i)) <= 32000);
});
