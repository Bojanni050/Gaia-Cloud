'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { questionVerdict, MAX_OPEN_QUESTIONS_PER_TURN } = require('../src/logos/answerable');
const { parseAndValidateLogosOutput, selectOpenQuestions } = require('../src/logos/logosValidate');

/**
 * The keep-test for open questions. Every statement below is a real one from
 * the live store on 2026-12-06 — the store held 686 open questions and only 13
 * had ever been answered, because nothing asked whether a question could be
 * answered or would outlive the turn it came from.
 */

const refused = (question, rule) => {
  const verdict = questionVerdict(question);
  assert.equal(verdict.keep, false, `expected a refusal: ${question}`);
  assert.equal(verdict.rule, rule, question);
  assert.ok(verdict.why);
};

const kept = (question) => {
  const verdict = questionVerdict(question);
  assert.equal(verdict.keep, true, `expected a keep: ${question} (${verdict.rule})`);
};

test('exchange-bound: a question about this reply or sentence is refused', () => {
  refused('Did Bo actually start building darkmode after this reply?', 'exchange-bound');
  refused('Does Bo want line-level language corrections in this block, as in the previous one?', 'exchange-bound');
  refused('What did the user originally intend to type before truncation occurred?', 'exchange-bound');
  refused('Does the request for short answers apply only to this answer or should all answers from now on be short?', 'exchange-bound');
  refused("Waar verwees Bo's eerdere 'Here's the second one' precies naar?", 'exchange-bound');
});

test('record-recall: a question about what was already said or expected is refused', () => {
  refused('What inventory did Gaia expect Bo to report on?', 'record-recall');
  refused('Did Bo previously agree that theme changes should go through a branch rather than directly on main?', 'record-recall');
  refused('Is Bo asking because he disagrees with the branch recommendation or because he wants clarification?', 'record-recall');
});

test('exchange-verdict: a verdict on what just happened is refused', () => {
  refused("Was 'yes, madame' genuine agreement or playful/mock obedience?", 'exchange-verdict');
  refused('Was the Spanish sentence about de la Rúa a deliberate test of whether Gaia corrects false factual claims?', 'exchange-verdict');
  refused("Is the user deliberately testing Gaia's memory and consistency by quoting a statement Gaia denies making?", 'exchange-verdict');
});

test('not-durable: a question with nothing outliving the conversation is refused', () => {
  refused('Are the fragmentary lines Bo speaks aloud his own creative material?', 'not-durable');
  refused('Does the user consider the English response acceptable in tone and plainness?', 'not-durable');
  refused('What prompted Bo to ask about Peter at this moment?', 'not-durable');
});

test('kept: a choice, preference, plan or "what is X" survives', () => {
  kept('Should the native capture switch default to off, default to on, or be asked per session?');
  kept('Is Bo bereid de onderhoudslast van een niet-API-import van Claude Desktop-gesprekken te dragen?');
  kept('Wat bedoelt Bo precies met \'24/7 draaien\'?');
  kept('Zijn Peter en Pieter dezelfde persoon?');
  kept('Who is Yassine in relation to Bo?');
  kept('What latency threshold would make the voice-synthesis test a pass for Bo?');
});

test('an empty question has no verdict but a reason', () => {
  const verdict = questionVerdict('');
  assert.equal(verdict.keep, false);
  assert.equal(verdict.rule, 'empty');
  assert.ok(verdict.why);
});

test('selectOpenQuestions names the refusal reason for the caller', () => {
  const { kept, dropped } = selectOpenQuestions([
    { question: 'Did Bo actually start building darkmode after this reply?' },
  ]);
  assert.equal(kept.length, 0);
  assert.match(dropped[0].reason, /^exchange-bound: /);
});

test('the per-turn cap keeps the first questions and names the rest as over the cap', () => {
  const output = {
    interpretation: 'x',
    openQuestions: [
      { question: 'Should the capture layer stay local or sync to Hindsight?' },
      { question: 'Moet de capture-laag lokaal blijven of naar Chronicle synchroniseren?' },
      { question: 'Which sources should Gaia be allowed to read?' },
      { question: 'Wil je dat de leeslaag alleen-lezen blijft?' },
    ],
  };
  const result = parseAndValidateLogosOutput(JSON.stringify(output));
  assert.equal(result.openQuestions.length, MAX_OPEN_QUESTIONS_PER_TURN);
  assert.equal(result.droppedOpenQuestions.length, 2);
  for (const drop of result.droppedOpenQuestions) {
    assert.match(drop.reason, /^over the per-turn cap of 2$/);
    assert.ok(drop.question);
  }
});

test('the cap is configurable and never negative', () => {
  const output = {
    interpretation: 'x',
    openQuestions: [
      { question: 'Should the capture layer stay local or sync to Hindsight?' },
      { question: 'Wil je dat de leeslaag alleen-lezen blijft?' },
    ],
  };
  const one = parseAndValidateLogosOutput(JSON.stringify(output), undefined, undefined, undefined, { maxOpenQuestions: 1 });
  assert.equal(one.openQuestions.length, 1);
  assert.equal(one.droppedOpenQuestions.length, 1);

  const none = parseAndValidateLogosOutput(JSON.stringify(output), undefined, undefined, undefined, { maxOpenQuestions: -3 });
  assert.equal(none.openQuestions.length, 0);
  assert.equal(none.droppedOpenQuestions.length, 2);
});

test('a refused question never reaches openQuestions and never disappears without a reason', () => {
  const output = {
    interpretation: 'x',
    openQuestions: [
      { question: 'Did Bo actually start building darkmode after this reply?' },
      { question: 'Wil je dat de capture-laag lokaal blijft?' },
    ],
  };
  const result = parseAndValidateLogosOutput(JSON.stringify(output));
  assert.deepEqual(result.openQuestions.map((q) => q.question), ['Wil je dat de capture-laag lokaal blijft?']);
  assert.equal(result.droppedOpenQuestions.length, 1);
  assert.match(result.droppedOpenQuestions[0].reason, /^exchange-bound: /);
});
