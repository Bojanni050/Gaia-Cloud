'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { activityFor, withToolActivity, duringToolCall } = require('../src/generation/toolActivity');
const { createGaiaGenerator } = require('../src/generation/gaiaGenerator');

test('a tool call maps to a kind of activity, never to its own name', () => {
  assert.equal(activityFor('web_search', {}), 'web');
  assert.equal(activityFor('search_memory', {}), 'recall');
  assert.equal(activityFor('remember', {}), 'remember');
  assert.equal(activityFor('desktop', { skill: 'open-url' }), 'page');
  assert.equal(activityFor('desktop', { skill: 'file-read' }), 'computer');
  assert.equal(activityFor('mcp_home_assistant_lights', {}), 'tool');
  assert.equal(activityFor('toString', {}), 'tool');
});

test('a call is announced before it runs and closed after, also when it throws', async () => {
  const seen = [];
  await withToolActivity((p) => seen.push(p), async () => {
    await assert.rejects(duringToolCall('web_search', {}, async () => {
      assert.deepEqual(seen, [{ type: 'activity', activity: 'web', status: 'start' }]);
      throw new Error('boom');
    }), /boom/);
  });
  assert.deepEqual(seen.map((p) => p.status), ['start', 'done']);
});

test('outside a streamed turn nothing is announced and the call still runs', async () => {
  assert.equal(await duringToolCall('web_search', {}, async () => 'ok'), 'ok');
});

test('the generator announces the tool round of a streamed turn, without its arguments', async () => {
  let round = 0;
  const sse = (delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`;
  const generator = createGaiaGenerator({
    baseUrl: 'http://model.test',
    model: 'm',
    tools: [{ type: 'function', function: { name: 'web_search', parameters: {} } }],
    onToolCall: async () => 'found',
    fetchImpl: async () => {
      round += 1;
      return new Response(round === 1
        ? sse({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'web_search', arguments: '{"query":"secret"}' } }] })
        : sse({ content: 'klaar' }));
    },
  });
  const seen = [];
  const out = await withToolActivity((p) => seen.push(p), () => generator.stream([{ role: 'user', content: 'x' }], {}));
  assert.equal(out, 'klaar');
  assert.deepEqual(seen, [
    { type: 'activity', activity: 'web', status: 'start' },
    { type: 'activity', activity: 'web', status: 'done' },
  ]);
});
