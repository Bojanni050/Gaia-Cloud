'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { classify, summarize, render, survey } = require('../scripts/survey-open-questions');

const NOW = Date.parse('2026-12-16T00:00:00Z');
const daysAgo = (days) => new Date(NOW - days * 86400000).toISOString();

const row = (overrides = {}) => ({
  id: 'q1',
  statement: 'Wil je dat de leeslaag alleen-lezen blijft?',
  kind: 'open_question',
  status: 'proposed',
  updated_at: daysAgo(40),
  sources: [],
  raised_count: 0,
  raised_at: null,
  answer: null,
  answered_at: null,
  ...overrides,
});

test('classify: age, answered, provenance and raised are read off a store row', () => {
  const fresh = classify(row({ updated_at: daysAgo(2), sources: ['conversation:c1'], raised_count: 1, raised_at: daysAgo(1) }), NOW);
  assert.equal(fresh.ageDays, 2);
  assert.equal(fresh.withProvenance, true);
  assert.equal(fresh.raisedCount, 1);
  assert.equal(fresh.answered, false);
  assert.equal(classify(row({ answer: 'ja', answered_at: daysAgo(1) }), NOW).answered, true);
  assert.equal(classify(row({ sources: ['hindsight-1'] }), NOW).withProvenance, false);
});

test('summarize: counts per threshold exclude answered questions, and provenance/raised are totals', () => {
  const summary = summarize([
    row({ id: 'q-old', updated_at: daysAgo(70) }),
    row({ id: 'q-mid', updated_at: daysAgo(35), sources: ['conversation:c9'] }),
    row({ id: 'q-fresh', updated_at: daysAgo(5) }),
    row({ id: 'q-answered', updated_at: daysAgo(90), answer: 'later', answered_at: daysAgo(80) }),
    row({ id: 'q-raised', updated_at: daysAgo(50), raised_count: 2, raised_at: daysAgo(1) }),
  ], { now: NOW });

  assert.equal(summary.examined, 5);
  assert.equal(summary.unansweredProposed, 4);
  assert.equal(summary.answered, 1);
  assert.deepEqual(summary.olderThan, { 14: 3, 30: 3, 45: 2, 60: 1 });
  assert.equal(summary.lapsedAtTerm, 3);
  assert.equal(summary.withProvenance, 1);
  assert.equal(summary.everRaised, 1);
  assert.equal(summary.raisedRecently, 1);
  assert.match(render(summary), /would lapse: 3/);
});

test('survey: it lists open questions only and writes nothing', async () => {
  const queries = [];
  const cognition = {
    listHypotheses: async (query) => { queries.push(query); return [row()]; },
    expireHypothesis: async () => { throw new Error('a survey must never lapse'); },
  };
  const summary = await survey({ cognition, now: NOW });
  assert.deepEqual(queries, [{ kind: 'open_question' }]);
  assert.equal(summary.unansweredProposed, 1);
});
