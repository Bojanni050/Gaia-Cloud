'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const express = require('express');
const request = require('supertest');

const { createReviewBasis } = require('../src/reviewBasis');
const { createCognitionRouter } = require('../src/cognitionRoutes');

const at = (minute) => new Date(Date.UTC(2026, 10, 17, 12, minute)).toISOString();
const msg = (role, content, minute) => ({ role, content, createdAt: at(minute) });

function fakeStore(conversations) {
  return {
    events: new EventEmitter(),
    listConversations: () => Object.keys(conversations).map((id) => ({ id })),
    getConversation: (id) => ({ messages: conversations[id] }),
  };
}

const question = (over) => ({ id: 'q', kind: 'open_question', created_at: at(12), sources: [], ...over });

test('a record without a source is matched to the last user message before it, as not exact', () => {
  const store = fakeStore({
    a: [msg('user', 'older', 1), msg('assistant', 'a reply', 2), msg('user', 'Turning around', 11), msg('user', 'later', 20)],
  });
  const [out] = createReviewBasis({ store }).annotate([question()]);
  assert.deepEqual(out.basis, {
    exact: false,
    at: at(11),
    messages: [
      { role: 'user', text: 'older' },
      { role: 'assistant', text: 'a reply' },
      { role: 'user', text: 'Turning around' },
    ],
  });
});

test('nothing is claimed when the nearest message is outside the window', () => {
  const store = fakeStore({ a: [msg('user', 'hours before', 1)] });
  const [out] = createReviewBasis({ store }).annotate([question({ created_at: at(45) })]);
  assert.equal(out.basis, undefined);
});

test('a named conversation wins over a closer message elsewhere, however old', () => {
  const store = fakeStore({
    a: [msg('user', 'the real one', 1)],
    b: [msg('user', 'unrelated but closer', 44)],
  });
  const [out] = createReviewBasis({ store }).annotate([question({ created_at: at(45), sources: ['conversation:a'] })]);
  assert.equal(out.basis.exact, true);
  assert.deepEqual(out.basis.messages, [{ role: 'user', text: 'the real one' }]);
});

test('relationships are left alone', () => {
  const store = fakeStore({ a: [msg('user', 'hi', 11)] });
  const [out] = createReviewBasis({ store }).annotate([question({ kind: 'relationship' })]);
  assert.equal(out.basis, undefined);
});

test('a change in the store is picked up', () => {
  const conversations = { a: [] };
  const store = fakeStore(conversations);
  const basis = createReviewBasis({ store });
  assert.equal(basis.annotate([question()])[0].basis, undefined);
  conversations.a = [msg('user', 'new', 11)];
  store.events.emit('changed');
  assert.equal(basis.annotate([question()])[0].basis.messages[0].text, 'new');
});

test('GET /cognition/hypotheses attaches the basis and leaves lapsed questions out', async () => {
  const records = [
    question({ id: 'open', status: 'proposed' }),
    question({ id: 'lapsed', status: 'expired' }),
  ];
  const cognition = { listHypotheses: async () => records };
  const store = fakeStore({ a: [msg('user', 'Turning around', 11)] });
  const app = express();
  app.use('/cognition', createCognitionRouter({ cognition, basis: createReviewBasis({ store }) }));

  const res = await request(app).get('/cognition/hypotheses');
  assert.deepEqual(res.body.hypotheses.map((h) => h.id), ['open']);
  assert.equal(res.body.hypotheses[0].basis.messages[0].text, 'Turning around');

  const filtered = await request(app).get('/cognition/hypotheses?status=expired');
  assert.ok(filtered.body.hypotheses.some((h) => h.id === 'lapsed'));
});
