'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { splitContent } = require('../src/contentBlocks');
const { parseSseFrame } = require('../src/generation/gaiaGenerator');

const thinking = (text) => ({ type: 'thinking', thinking: [{ type: 'text', text }] });
const frame = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}`;

test('a plain string is the answer', () => {
  assert.deepEqual(splitContent('Hoi'), { content: 'Hoi', reasoning: '' });
  assert.deepEqual(splitContent(null), { content: '', reasoning: '' });
});

test('thinking blocks never reach the answer', () => {
  const thought = parseSseFrame(frame({ content: [thinking('hmm')] }));
  assert.equal(thought.content, '');
  assert.equal(thought.reasoning, 'hmm');

  const change = parseSseFrame(frame({ content: [thinking(' dus'), { type: 'text', text: 'Ik' }] }));
  assert.equal(change.content, 'Ik');
  assert.equal(change.reasoning, ' dus');
});

test('an unknown block adds nothing', () => {
  assert.deepEqual(splitContent([{ type: 'reference', reference_ids: [1] }, {}]), { content: '', reasoning: '' });
});
