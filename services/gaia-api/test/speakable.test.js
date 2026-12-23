'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { speakable } = require('../src/speech/speakable');

test('markdown is not read out', () => {
  assert.equal(speakable('**160 hypotheses overgeslagen — bewust.**'), '160 hypotheses overgeslagen — bewust.');
  assert.equal(speakable('## Kop\n\n- zoals *verlopen* en `code`\n> [de bron](https://x.test)'), 'Kop\n\nzoals verlopen en code.\nde bron');
  assert.equal(speakable('| maand | aantal |\n|---|---|\n| mei | 3 |').replace(/\n+/g, ' '), 'maand, aantal. mei, 3.');
});

test('list items are spoken one by one', () => {
  assert.equal(speakable('1. bla bla\n2. blalala.\n3) **klaar**'), '1, bla bla.\n2, blalala.\n3, klaar.');
  assert.equal(speakable('- een\r\n- twee?'), 'een.\ntwee?');
  assert.equal(speakable('Het was in 2026. Daarna niet.'), 'Het was in 2026. Daarna niet.');
});

test('what only looks like markup stays', () => {
  for (const text of ['2 * 3 * 4 is 24', 'de naam_van_een_veld', 'Ja. Het voelt goed.', '***']) {
    assert.equal(speakable(text), text);
  }
});
