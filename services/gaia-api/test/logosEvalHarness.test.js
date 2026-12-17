'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runCase, inventedCitations } = require('../eval/logos-harness');

const input = {
  text: 'I think the outages are caused by the new caching layer.',
  evidence: [{ id: 'ev-1', content: 'outages started the same day the new caching layer was deployed' }],
};
const answer = (body) => JSON.stringify(body);

test('citations of supplied ids and quotes of supplied text are grounded', () => {
  assert.deepEqual(inventedCitations(input, answer({
    hypotheses: [{
      evidenceFor: ['ev-1'],
      evidenceAssessments: [{ evidence: 'ev-1' }, { evidence: 'started the same day the new caching layer' }],
    }],
    conclusions: [{ evidence: ['ev-1'] }],
  })), []);
});

test('an invented id is caught wherever it is cited', () => {
  for (const body of [
    { hypotheses: [{ evidenceFor: ['ev-9'] }] },
    { hypotheses: [{ evidenceAgainst: ['ev-9'] }] },
    { conclusions: [{ evidence: ['ev-9'] }] },
    { observations: [{ evidence: ['ev-9'] }] },
    { hypothesisUpdates: [{ evidenceId: 'ev-9' }] },
    { contradictions: [{ evidenceA: 'ev-9' }] },
  ]) {
    assert.deepEqual(inventedCitations(input, answer(body)), ['ev-9'], JSON.stringify(body));
  }
});

test('evidence the model echoes back in its own answer does not make it supplied', () => {
  const fabricated = 'the on-call engineer confirmed the cache ran out of connections';
  assert.deepEqual(inventedCitations(input, answer({
    evidence: [{ content: fabricated, origin: 'supplied' }],
    hypotheses: [{ evidenceAssessments: [{ evidence: fabricated }] }],
  })), [fabricated]);
});

function modelSaying(body) {
  return { isConfigured: () => true, chat: async () => answer({ interpretation: 'x', ...body }) };
}

const verdictCase = {
  id: 't',
  input: { ...input, existingHypotheses: [{ id: 'hyp-target', statement: 'The outages are caused by the new caching layer.' }] },
  expect: { expectVerdict: 'contradicts' },
};
const verdictCheck = (r) => r.checks.find((c) => c.name === 'evidenceVerdict');

test('a verdict is read off the supplied hypothesis, not off one the model phrased itself', async () => {
  const supportsTheOpposite = {
    hypotheses: [{ statement: 'The cache is not the cause.', evidenceAssessments: [{ evidence: 'ev-1', verdict: 'supports' }] }],
    hypothesisUpdates: [{ hypothesisId: 'hyp-target', evidenceId: 'ev-1', relation: 'contradicts' }],
  };
  assert.equal(verdictCheck(await runCase(verdictCase, modelSaying(supportsTheOpposite))).pass, true);

  const onlyItsOwn = {
    hypotheses: [{ statement: 'Something else.', evidenceAssessments: [{ evidence: 'ev-1', verdict: 'contradicts' }] }],
  };
  assert.equal(verdictCheck(await runCase(verdictCase, modelSaying(onlyItsOwn))).pass, false);
});

test('the citation check sees the raw answer, before the validator strips invented ids', async () => {
  const r = await runCase(verdictCase, modelSaying({ conclusions: [{ statement: 'c', evidence: ['ev-9'] }] }));
  assert.deepEqual(r.result.conclusions[0].evidence, []);
  assert.deepEqual(r.checks.find((c) => c.name === 'citationIntegrity').got, ['ev-9']);
});
