'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const logosSchema = require('../src/logos/logosSchema');
const { parseAndValidateReasoningOutput, normalizeOpenQuestion, MalformedReasoningOutputError } = require('../src/logos/logosValidate');
const { buildLogosPrompt } = require('../src/logos/logosPrompt');
const { createLogosModelClient, EmptyModelContentError } = require('../src/logos/logosModelClient');
const reasonIQ = require('../src/logos/logos');
const { evaluate, explainReasoningDepth, decideReasoningDepth, decideLogosDepth } = reasonIQ;
const { logLogosGate } = require('../src/logos/logosLog');
const { runLogos } = require('../src/logos/index');

const silent = { silent: true };

// --- logosSchema -----------------------------------------------------

test('logosSchema: vocabularies are the exact fixed sets', () => {
  assert.deepEqual(logosSchema.EPISTEMIC_STATUS, ['fact', 'inference', 'hypothesis', 'unknown']);
  assert.deepEqual(logosSchema.EVIDENCE_VERDICTS, ['supports', 'weakens', 'contradicts', 'irrelevant']);
  assert.deepEqual(logosSchema.HYPOTHESIS_STATUSES, ['proposed', 'testing', 'confirmed', 'rejected']);
  assert.deepEqual(logosSchema.HYPOTHESIS_SCOPES, ['micro', 'macro']);
});

test('logosSchema: makeHypothesis defaults to proposed and gets a local id', () => {
  const h = logosSchema.makeHypothesis({ statement: 'x' });
  assert.equal(h.status, 'proposed');
  assert.ok(h.id);
  assert.equal(h.confidence, 0.5);
});

// --- reasonValidate -----------------------------------------------------

const VALID_OUTPUT = JSON.stringify({
  interpretation: 'The user is asking why their website crashed.',
  evidence: [{ content: 'server logs show OOM errors', type: 'fact', origin: 'supplied' }],
  hypotheses: [{
    statement: 'The website crashes due to a memory leak.',
    confidence: 0.6,
    status: 'proposed',
    counterHypothesis: 'the crashes are actually caused by upstream timeouts',
    scope: 'micro',
    verificationPlan: 'Check memory usage over time.',
    evidenceAssessments: [{
      evidence: 'server logs show OOM errors',
      verdict: 'supports',
      confidence: 0.8,
      reasoning: 'OOM errors directly indicate a memory problem.',
      newConfidence: 0.75,
    }],
  }],
  contradictions: [],
  uncertainties: ['exact leak source unknown'],
  informationGaps: [],
  conclusions: [{ statement: 'Investigate memory usage.', basis: 'inference', confidence: 0.7 }],
  sufficientForConclusion: true,
  confidence: 0.7,
});

test('parseAndValidateReasoningOutput: happy path parses fully', () => {
  const result = parseAndValidateReasoningOutput(VALID_OUTPUT);
  assert.equal(result.interpretation, 'The user is asking why their website crashed.');
  assert.equal(result.hypotheses.length, 1);
  assert.equal(result.hypotheses[0].evidenceAssessments[0].verdict, 'supports');
});

test('parseAndValidateReasoningOutput: counter-hypothesis and scope survive validation', () => {
  const result = parseAndValidateReasoningOutput(VALID_OUTPUT);
  assert.equal(result.hypotheses[0].counterHypothesis, 'the crashes are actually caused by upstream timeouts');
  assert.equal(result.hypotheses[0].scope, 'micro');
});

test('parseAndValidateReasoningOutput: a missing counter-hypothesis stays honest (null), and an unknown scope falls back to macro', () => {
  const output = JSON.parse(VALID_OUTPUT);
  delete output.hypotheses[0].counterHypothesis;
  output.hypotheses[0].scope = 'enormous';
  const result = parseAndValidateReasoningOutput(JSON.stringify(output));
  assert.equal(result.hypotheses[0].counterHypothesis, null);
  assert.equal(result.hypotheses[0].scope, 'macro');
});

test('parseAndValidateReasoningOutput: confidence and newConfidence stay distinct', () => {
  const result = parseAndValidateReasoningOutput(VALID_OUTPUT);
  const assessment = result.hypotheses[0].evidenceAssessments[0];
  assert.equal(assessment.confidence, 0.8);
  assert.equal(assessment.newConfidence, 0.75);
  assert.notEqual(assessment.confidence, assessment.newConfidence);
});

test('parseAndValidateReasoningOutput: confidence is capped below 1.0', () => {
  const output = JSON.parse(VALID_OUTPUT);
  output.confidence = 1.0;
  output.hypotheses[0].confidence = 1.0;
  const result = parseAndValidateReasoningOutput(JSON.stringify(output));
  assert.ok(result.confidence <= 0.95);
  assert.ok(result.hypotheses[0].confidence <= 0.95);
});

test('parseAndValidateReasoningOutput: throws on non-JSON', () => {
  assert.throws(() => parseAndValidateReasoningOutput('not json at all'), MalformedReasoningOutputError);
});

test('parseAndValidateReasoningOutput: throws on missing interpretation', () => {
  assert.throws(() => parseAndValidateReasoningOutput(JSON.stringify({})), MalformedReasoningOutputError);
});

test('parseAndValidateReasoningOutput: throws on an invalid evidence verdict', () => {
  const output = JSON.parse(VALID_OUTPUT);
  output.hypotheses[0].evidenceAssessments[0].verdict = 'definitely-true';
  assert.throws(() => parseAndValidateReasoningOutput(JSON.stringify(output)), MalformedReasoningOutputError);
});

test('parseAndValidateReasoningOutput: missing optional arrays default to empty, not a throw', () => {
  const result = parseAndValidateReasoningOutput(JSON.stringify({ interpretation: 'ok' }));
  assert.deepEqual(result.evidence, []);
  assert.deepEqual(result.hypotheses, []);
  assert.deepEqual(result.contradictions, []);
  assert.equal(result.sufficientForConclusion, false);
});

test('parseAndValidateReasoningOutput: an unreadable hypothesis statement is dropped, not surfaced for review', () => {
  const output = JSON.parse(VALID_OUTPUT);
  output.hypotheses = [
    { statement: 'Does use extend isolated companionship mode where raw throughput priorities flare?? involve alternating safer interpretative arcs unfold story????', confidence: 0.5 },
    { statement: 'The website crashes due to a memory leak.', confidence: 0.6 },
  ];
  const result = parseAndValidateReasoningOutput(JSON.stringify(output));
  assert.equal(result.hypotheses.length, 1);
  assert.equal(result.hypotheses[0].statement, 'The website crashes due to a memory leak.');
});

test('parseAndValidateReasoningOutput: unreadable open questions are dropped, readable ones survive', () => {
  const output = JSON.parse(VALID_OUTPUT);
  output.openQuestions = [
    'story???? topology?? unfold',
    'What is causing the intermittent timeouts?',
  ];
  const result = parseAndValidateReasoningOutput(JSON.stringify(output));
  assert.deepEqual(result.openQuestions.map((q) => q.question), ['What is causing the intermittent timeouts?']);
  // v1.2: every surviving question carries the shape it is answered with.
  assert.equal(result.openQuestions[0].shape, 'open');
  assert.deepEqual(result.openQuestions[0].options, []);
});

// === v1.2 — the shape of an open question ==================================
// The shape is a property of the sentence, so these go through
// normalizeOpenQuestion. Whether a question may be KEPT at all (it has to
// outlive the conversation, and a turn may add at most two) is
// selectOpenQuestions, covered in answerable.test.js.

test('v1.2 shape: an "or"-question written as a slash group becomes a choice with its options', () => {
  const first = normalizeOpenQuestion('Zal Bo het gevonden bestand verder gebruiken (openen/inhouden)?');
  const second = normalizeOpenQuestion('Wil Bo met de testomgeving doorwerken (eenmalig/deze sessie/altijd)?');
  assert.deepEqual(first, {
    question: 'Zal Bo het gevonden bestand verder gebruiken (openen/inhouden)?',
    shape: 'choice',
    options: ['openen', 'inhouden'],
  });
  assert.deepEqual(second.options, ['eenmalig', 'deze sessie', 'altijd']);
});

test('v1.2 shape: yes/no questions are recognised, a bare "A of B?" is not claimed', () => {
  const shapes = [
    'Is dit nog open?',
    'Klopt dit verband?',
    'Heeft Bo het bestand al gebruikt?',
    'Does the separation extend to synchronous reasoning?',
    // The alternatives cannot be read off the text (the first one swallows
    // the subject and the verb), so this stays a free-text answer instead of
    // a wrong pair of buttons.
    'Wil Bo het bestand openen of inhouden?',
    'Welke vervolgstap weegt het zwaarst?',
  ].map((question) => normalizeOpenQuestion(question));
  assert.deepEqual(shapes.map((q) => q.shape), [
    'yes_no', 'yes_no', 'yes_no', 'yes_no', 'open', 'open',
  ]);
  assert.deepEqual(shapes.map((q) => q.options), [[], [], [], [], [], []]);
});

test('v1.2 shape: a shape the model states itself wins over the text', () => {
  // The text looks like a slash group, but the model says free text.
  const freeText = normalizeOpenQuestion({ question: 'Wat weegt het zwaarst (snelheid/rust)?', shape: 'open' });
  // The text says nothing, but the model names the alternatives.
  const choice = normalizeOpenQuestion({ question: 'Welke vervolgstap weegt het zwaarst?', shape: 'choice', options: ['snelheid', 'rust'] });
  assert.deepEqual(freeText, {
    question: 'Wat weegt het zwaarst (snelheid/rust)?', shape: 'open', options: [],
  });
  assert.deepEqual(choice, {
    question: 'Welke vervolgstap weegt het zwaarst?', shape: 'choice', options: ['snelheid', 'rust'],
  });
});

test('v1.2 shape: a choice without two usable options degrades to a free-text answer', () => {
  const shapes = [
    { question: 'Welke richting kiezen we?', shape: 'choice' },
    { question: 'Welke richting kiezen we?', shape: 'choice', options: ['die ene optie'] },
    { question: 'Welke richting kiezen we?', shape: 'choice', options: ['a', 'b', ''] },
    { question: 'Klopt dit?', shape: 'onzin' },
  ].map((item) => normalizeOpenQuestion(item));
  assert.deepEqual(shapes.map((q) => q.shape), ['open', 'open', 'choice', 'yes_no']);
  assert.deepEqual(shapes[2].options, ['a', 'b']);
});

test('v1.2 shape: options stay short and few; a long paragraph is not a button', () => {
  const longOption = 'een alternatief dat veel te lang is om ooit op een knop te passen';
  const question = normalizeOpenQuestion({
    question: 'Welke stap is het beste?', shape: 'choice', options: [longOption, 'kort', 'kort', 'a', 'b', 'c', 'd', 'e'],
  });
  assert.deepEqual(question.options, ['kort', 'a', 'b', 'c', 'd']);
});

// --- reasonPrompt -----------------------------------------------------

test('buildLogosPrompt: embeds text, intent, and evidence in the user message', () => {
  const messages = buildLogosPrompt({
    text: 'Why is my website crashing?',
    intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
    conversationContext: [],
    evidence: [{ content: 'server logs show OOM errors' }],
  });
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /Why is my website crashing\?/);
  assert.match(messages[1].content, /inform\.explain/);
  assert.match(messages[1].content, /OOM errors/);
});

test('buildLogosPrompt: hands Logos the real moment and each item\'s last-touched time', () => {
  const now = Date.parse('2026-10-17T18:42:00Z');
  const messages = buildLogosPrompt({
    text: 'Is that hypothesis still alive?',
    now,
    intentDecision: null,
    evidence: [],
    existingHypotheses: [{ id: 'hyp-1', statement: 'X', updatedAt: '2026-10-03T09:00:00Z' }],
    existingPatterns: [{ id: 'ptn-1', statement: 'Y', updatedAt: '2026-10-16T09:00:00Z' }],
  });
  // The rule that makes the field meaningful, not just present.
  assert.match(messages[0].content, /The input carries `now`/);
  const payload = JSON.parse(messages[1].content.split('```json\n')[1].split('\n```')[0]);
  assert.deepEqual(payload.now, {
    iso: '2026-10-17T18:42:00.000Z',
    local: 'Saturday, 17 October 2026, 20:42 (Europe/Amsterdam)',
  });
  assert.equal(payload.existingHypotheses[0].updatedAt, '2026-10-03T09:00:00Z');
  assert.equal(payload.existingPatterns[0].updatedAt, '2026-10-16T09:00:00Z');
});

test('buildLogosPrompt: now is absent, never wrong, when the clock is unusable', () => {
  const messages = buildLogosPrompt({ text: 'x', now: 'not a date', intentDecision: null, evidence: [] });
  const payload = JSON.parse(messages[1].content.split('```json\n')[1].split('\n```')[0]);
  assert.equal('now' in payload, false);
  assert.equal(payload.existingHypotheses[0], undefined);
});

// --- reasoningModelClient -----------------------------------------------

test('reasoningModelClient: reports unconfigured with no baseUrl/model', () => {
  const client = createLogosModelClient({});
  assert.equal(client.isConfigured(), false);
});

test('reasoningModelClient: chat() rejects when unconfigured, without a network call', async () => {
  const client = createLogosModelClient({});
  await assert.rejects(() => client.chat([]), /not configured/);
});

test('reasoningModelClient: chat() parses a happy-path OpenAI-compatible response', async () => {
  const fakeFetch = async (url) => {
    assert.match(url, /\/chat\/completions$/);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"interpretation":"ok"}' } }] }),
    };
  };
  const client = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'test-model', fetchImpl: fakeFetch });
  const content = await client.chat([{ role: 'user', content: 'hi' }]);
  assert.equal(content, '{"interpretation":"ok"}');
});

test('reasoningModelClient: chat() maps a failing fetch to a generic error, no URL leaked', async () => {
  const fakeFetch = async () => { throw new Error('connect ECONNREFUSED 10.0.0.1:1234'); };
  const client = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'test-model', fetchImpl: fakeFetch });
  await assert.rejects(() => client.chat([]), (err) => {
    assert.ok(!err.message.includes('10.0.0.1'));
    assert.match(err.message, /unreachable/);
    return true;
  });
});

test('reasoningModelClient: chat() does NOT force json_object by default (DeepInfra returns `{}` when it is set)', async () => {
  let capturedBody;
  const fakeFetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"a":1}' } }] }) };
  };
  const client = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: fakeFetch, env: {} });
  await client.chat([{ role: 'user', content: 'hi' }]);
  assert.ok(!('response_format' in capturedBody));
});

test('reasoningModelClient: LOGOS_RESPONSE_FORMAT=json asks for json_object again', async () => {
  let capturedBody;
  const fakeFetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{}' } }] }) };
  };
  const client = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: fakeFetch, env: { LOGOS_RESPONSE_FORMAT: 'json' } });
  await client.chat([{ role: 'user', content: 'hi' }]);
  assert.deepEqual(capturedBody.response_format, { type: 'json_object' });
});

test('reasoningModelClient: a ```json fence is stripped, and bare JSON is left alone', async () => {
  const reply = (content) => async () => ({ ok: true, json: async () => ({ choices: [{ message: { content } }] }) });
  const fenced = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: reply('```json\n{"a": 1}\n```') });
  assert.equal(await fenced.chat([{ role: 'user', content: 'hi' }]), '{"a": 1}');
  const bare = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: reply('{"a": 1}') });
  assert.equal(await bare.chat([{ role: 'user', content: 'hi' }]), '{"a": 1}');
  const prose = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: reply('no json here') });
  assert.equal(await prose.chat([{ role: 'user', content: 'hi' }]), 'no json here');
});

test('reasoningModelClient: chat() omits response_format entirely when explicitly passed null (e.g. OCR)', async () => {
  let capturedBody;
  const fakeFetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'a plain description' } }] }) };
  };
  const client = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: fakeFetch });
  await client.chat([{ role: 'user', content: 'describe this' }], { responseFormat: null });
  assert.ok(!('response_format' in capturedBody));
});

test('reasoningModelClient: chat() carries multimodal content-block arrays through untouched', async () => {
  let capturedBody;
  const fakeFetch = async (url, init) => {
    capturedBody = JSON.parse(init.body);
    return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
  };
  const client = createLogosModelClient({ baseUrl: 'http://fake:1234', model: 'm', fetchImpl: fakeFetch });
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }];
  await client.chat(messages, { responseFormat: null });
  assert.deepEqual(capturedBody.messages, messages);
});

// --- reasonIQ.evaluate — reasoning depth ----------------------------------

function stubModelReturning(jsonBody) {
  return { chat: async () => JSON.stringify(jsonBody), isConfigured: () => true };
}

function throwingModel(message) {
  return { chat: async () => { throw new Error(message); }, isConfigured: () => true };
}

test('reasonIQ: a pure social turn never calls the reasoning model (shallow)', async () => {
  let called = false;
  const model = { chat: async () => { called = true; return '{}'; }, isConfigured: () => true };
  const result = await reasonIQ.evaluate({ text: 'ok' }, { reasoningModel: model, ...silent });
  assert.equal(called, false);
  assert.equal(result.reasoningDepth, 'shallow');
});

test('reasonIQ: an accepted converse intent with no evidence is still looked at (deep) — the social gate skips only pure social exchange', async () => {
  let called = false;
  const model = stubModelReturning({ interpretation: 'ok' });
  model.chat = async () => { called = true; return JSON.stringify({ interpretation: 'ok' }); };
  const result = await reasonIQ.evaluate(
    { text: 'I just need to vent for a second, it has been a long week honestly', intentDecision: { intent: 'converse', status: 'accepted' } },
    { reasoningModel: model, ...silent }
  );
  assert.equal(called, true);
  assert.equal(result.reasoningDepth, 'deep');
});

test('reasonIQ: any non-social turn triggers deep reasoning, with or without evidence', async () => {
  let called = false;
  const model = stubModelReturning({ interpretation: 'ok' });
  model.chat = async () => { called = true; return JSON.stringify({ interpretation: 'ok' }); };
  const withEvidence = await reasonIQ.evaluate(
    { text: 'and this?', evidence: [{ content: 'the server restarted at 3am' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(called, true);
  assert.equal(withEvidence.reasoningDepth, 'deep');

  called = false;
  const withoutEvidence = await reasonIQ.evaluate(
    { text: 'and this?', evidence: [] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(called, true, 'no evidence is no longer a reason to skip: a short meaningful remark is still looked at');
  assert.equal(withoutEvidence.reasoningDepth, 'deep');
});

test('reasonIQ: a substantial, non-conversational turn WITHOUT evidence is looked at (deep) — the social gate reads the text, not the evidence', async () => {
  let called = false;
  const model = { chat: async () => { called = true; return JSON.stringify({ interpretation: 'ok' }); }, isConfigured: () => true };
  const result = await reasonIQ.evaluate(
    { text: 'Why does the API return a 500 on the checkout endpoint sometimes?', intentDecision: { intent: 'inform.explain', status: 'accepted' } },
    { reasoningModel: model, ...silent }
  );
  assert.equal(called, true);
  assert.equal(result.reasoningDepth, 'deep');
});

test('reasonIQ: decideReasoningDepth depends only on the text (social or not), not on evidence or intent', () => {
  // A greeting/acknowledgement is shallow regardless of evidence or intent.
  assert.equal(reasonIQ.decideReasoningDepth({ text: 'hoi' }), 'shallow');
  assert.equal(reasonIQ.decideReasoningDepth({ text: 'hoi', evidence: [{ content: 'anything' }] }), 'shallow');
  assert.equal(reasonIQ.decideReasoningDepth({ text: 'dank je wel', intentDecision: { intent: 'inform.explain', status: 'accepted' } }), 'shallow');
  // Anything else is looked at, with or without evidence.
  assert.equal(reasonIQ.decideReasoningDepth({ text: 'a long, substantial, detailed question about something important' }), 'deep');
  assert.equal(reasonIQ.decideReasoningDepth({ text: 'short but meaningful remark' }), 'deep');
  assert.equal(reasonIQ.decideReasoningDepth({ text: 'x', evidence: [{ content: 'anything' }] }), 'deep');
  // No text at all is social (nothing to observe).
  assert.equal(reasonIQ.decideReasoningDepth({ text: '', evidence: [] }), 'shallow');
});

// --- shallow path is a real (cheap) judgment, not a placeholder -----------

test('shallow: an evidence-dependent intent with no evidence reports an honest information gap, not false sufficiency', async () => {
  // A social turn routes shallow under the default gate; shallowResult's own
  // judgment (gap, low confidence) is what this still guards.
  const model = { chat: async () => { throw new Error('must not be called'); }, isConfigured: () => true };
  const result = await reasonIQ.evaluate(
    { text: 'hoi', intentDecision: { intent: 'inform.explain', status: 'accepted' } },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.reasoningDepth, 'shallow');
  assert.equal(result.sufficientForConclusion, false);
  assert.ok(result.informationGaps.length > 0);
  assert.ok(result.confidence <= 0.45);
});

test('shallow: converse and meta.relational intents are not evidence-dependent — no gap, ordinary confidence', async () => {
  const converse = await reasonIQ.evaluate(
    { text: 'hoi', intentDecision: { intent: 'converse', status: 'accepted' } },
    { silent: true }
  );
  assert.equal(converse.informationGaps.length, 0);
  assert.equal(converse.sufficientForConclusion, true);
  assert.equal(converse.confidence, 0.5);

  const relational = await reasonIQ.evaluate(
    { text: 'dank je', intentDecision: { intent: 'meta.relational', status: 'accepted' } },
    { silent: true }
  );
  assert.equal(relational.informationGaps.length, 0);
  assert.equal(relational.sufficientForConclusion, true);
  assert.equal(relational.confidence, 0.5);
});

test('shallow: an unresolved (unknown) intent reports genuine uncertainty and low confidence', async () => {
  const result = await reasonIQ.evaluate(
    { text: 'hoi', intentDecision: { intent: null, status: 'unknown' } },
    { silent: true }
  );
  assert.equal(result.sufficientForConclusion, false);
  assert.ok(result.uncertainties.length > 0);
  assert.equal(result.confidence, 0.25);
});

test('shallow: no intentDecision at all is treated the same as unknown', async () => {
  const result = await reasonIQ.evaluate({ text: 'hoi' }, { silent: true });
  assert.equal(result.sufficientForConclusion, false);
  assert.ok(result.uncertainties.length > 0);
});

test('shallow: an ambiguous intent reports uncertainty distinct from unknown', async () => {
  const result = await reasonIQ.evaluate(
    { text: 'hoi', intentDecision: { intent: null, status: 'ambiguous' } },
    { silent: true }
  );
  assert.equal(result.sufficientForConclusion, false);
  assert.ok(result.uncertainties.length > 0);
  assert.equal(result.confidence, 0.3);
});

test('shallow: an ambiguous, evidence-dependent intent combines both signals into the lower confidence', async () => {
  const result = await reasonIQ.evaluate(
    { text: 'hoi', intentDecision: { intent: 'decide.support', status: 'ambiguous' } },
    { silent: true }
  );
  assert.ok(result.uncertainties.length > 0);
  assert.ok(result.informationGaps.length > 0);
  assert.ok(result.confidence <= 0.3);
});

// --- reasonIQ.evaluate — happy path structure -----------------------------

test('reasonIQ: deep path returns a fully-shaped ReasoningResult', async () => {
  const model = stubModelReturning(JSON.parse(VALID_OUTPUT));
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'server logs show OOM errors' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.schemaVersion, 'logos.v1');
  assert.equal(result.reasoningDepth, 'deep');
  assert.equal(result.hypotheses.length, 1);
  assert.equal(result.meta.reasoningModelConfigured, true);
  assert.equal(result.meta.fallbackReason, null);
});

// --- reasonIQ.evaluate — graceful degradation -----------------------------

test('reasonIQ: malformed model output degrades gracefully, never throws', async () => {
  const model = { chat: async () => 'this is not json', isConfigured: () => true };
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'x' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.meta.fallbackReason, 'malformed_model_output');
  assert.equal(result.sufficientForConclusion, false);
  assert.equal(result.confidence, 0);
  assert.ok(result.informationGaps.length > 0);
});

test('reasonIQ: an unreachable model degrades gracefully, never throws', async () => {
  const model = throwingModel('connect ECONNREFUSED');
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'x' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.meta.fallbackReason, 'reasoning_model_unavailable');
});

test('reasonIQ: with no reasoning model configured at all, a deep-worthy turn still degrades gracefully', async () => {
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'x' }] },
    { reasoningModel: createLogosModelClient({}), ...silent }
  );
  assert.equal(result.meta.reasoningModelConfigured, false);
  assert.equal(result.meta.fallbackReason, 'reasoning_model_unavailable');
});

// --- reasonIQ.evaluate — one retry for an unusable answer ------------------

const RETRY_INPUT = { text: 'Why is my website crashing?', evidence: [{ content: 'server logs show OOM errors' }] };

test('reasonIQ: a `{}` answer is retried once, and the rescue is visible in meta', async () => {
  let calls = 0;
  const model = {
    chat: async () => { calls += 1; return calls === 1 ? '{}' : VALID_OUTPUT; },
    isConfigured: () => true,
  };
  const result = await reasonIQ.evaluate(RETRY_INPUT, { reasoningModel: model, ...silent });
  assert.equal(calls, 2);
  assert.equal(result.meta.fallbackReason, null);
  assert.equal(result.meta.attempts, 2);
  assert.equal(result.hypotheses.length, 1);
});

test('reasonIQ: an empty body is retried too — the model answered, it just said nothing', async () => {
  let calls = 0;
  const model = {
    chat: async () => {
      calls += 1;
      if (calls === 1) throw new EmptyModelContentError();
      return VALID_OUTPUT;
    },
    isConfigured: () => true,
  };
  const result = await reasonIQ.evaluate(RETRY_INPUT, { reasoningModel: model, ...silent });
  assert.equal(calls, 2);
  assert.equal(result.meta.fallbackReason, null);
});

test('reasonIQ: a timeout is not retried — repeating the wait buys the same wait', async () => {
  let calls = 0;
  const model = {
    chat: async () => {
      calls += 1;
      const err = new Error('aborted');
      err.name = 'TimeoutError';
      throw err;
    },
    isConfigured: () => true,
  };
  const result = await reasonIQ.evaluate(RETRY_INPUT, { reasoningModel: model, ...silent });
  assert.equal(calls, 1);
  assert.equal(result.meta.fallbackReason, 'reasoning_model_unavailable');
  assert.equal(result.meta.attempts, 1);
});

test('reasonIQ: two unusable answers degrade with the validator reason on the record', async () => {
  let calls = 0;
  const model = { chat: async () => { calls += 1; return '{}'; }, isConfigured: () => true };
  const result = await reasonIQ.evaluate(RETRY_INPUT, { reasoningModel: model, ...silent });
  assert.equal(calls, 2);
  assert.equal(result.meta.fallbackReason, 'malformed_model_output');
  assert.equal(result.meta.attempts, 2);
  assert.match(result.meta.fallbackDetail, /missing or empty interpretation/);
});

test('reasonIQ: LOGOS_MALFORMED_RETRIES=0 restores the single attempt', async () => {
  let calls = 0;
  const model = { chat: async () => { calls += 1; return '{}'; }, isConfigured: () => true };
  const result = await reasonIQ.evaluate(RETRY_INPUT, {
    reasoningModel: model,
    env: { LOGOS_MALFORMED_RETRIES: '0' },
    ...silent,
  });
  assert.equal(calls, 1);
  assert.equal(result.meta.attempts, 1);
});

test('logosLog: a degraded result says why it fell back and how many calls it took', async () => {
  const lines = [];
  const model = { chat: async () => 'this is not json', isConfigured: () => true };
  await reasonIQ.evaluate(RETRY_INPUT, { reasoningModel: model, logger: (line) => lines.push(line) });
  const record = lines.map((line) => JSON.parse(line)).find((r) => r.kind === 'logos.result');
  assert.equal(record.fallbackReason, 'malformed_model_output');
  assert.match(record.fallbackDetail, /malformed logos model output/);
  assert.equal(record.attempts, 2);
});

// --- epistemic honesty -----------------------------------------------------

test('reasonIQ: never reports a hypothesis confidence of 1.0 (no false certainty)', async () => {
  const output = JSON.parse(VALID_OUTPUT);
  output.hypotheses[0].confidence = 1.0;
  const model = stubModelReturning(output);
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'x' }] },
    { reasoningModel: model, ...silent }
  );
  assert.ok(result.hypotheses[0].confidence < 1.0);
});

test('reasonIQ: contradicting evidence can drive a hypothesis toward a low newConfidence', async () => {
  const output = JSON.parse(VALID_OUTPUT);
  output.hypotheses[0].evidenceAssessments[0].verdict = 'contradicts';
  output.hypotheses[0].evidenceAssessments[0].newConfidence = 0.1;
  const model = stubModelReturning(output);
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'x' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.hypotheses[0].evidenceAssessments[0].verdict, 'contradicts');
  assert.equal(result.hypotheses[0].evidenceAssessments[0].newConfidence, 0.1);
});

test('reasonIQ: insufficient information is reported, not papered over', async () => {
  const model = stubModelReturning({
    interpretation: 'The user asked something with almost no context to reason from.',
    informationGaps: ['no prior conversation context was supplied', 'no evidence was supplied'],
    sufficientForConclusion: false,
    confidence: 0.2,
  });
  const result = await reasonIQ.evaluate(
    { text: 'Should I say yes or no?', evidence: [{ content: 'placeholder' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.sufficientForConclusion, false);
  assert.ok(result.informationGaps.length >= 2);
});

test('reasonIQ: competing hypotheses are both preserved with distinct ids', async () => {
  const model = stubModelReturning({
    interpretation: 'Two plausible explanations exist.',
    hypotheses: [
      { statement: 'A', confidence: 0.5, status: 'proposed', evidenceAssessments: [] },
      { statement: 'B', confidence: 0.5, status: 'proposed', evidenceAssessments: [] },
    ],
    sufficientForConclusion: false,
    confidence: 0.3,
  });
  const result = await reasonIQ.evaluate(
    { text: 'Why did the deploy fail?', evidence: [{ content: 'x' }] },
    { reasoningModel: model, ...silent }
  );
  assert.equal(result.hypotheses.length, 2);
  assert.notEqual(result.hypotheses[0].id, result.hypotheses[1].id);
});

// --- logging ---------------------------------------------------------------

test('reasonIQ: logs a result line unless silent', async () => {
  const lines = [];
  const model = { chat: async () => '{}', isConfigured: () => true };
  await reasonIQ.evaluate({ text: 'ok' }, { reasoningModel: model, logger: (l) => lines.push(l) });
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.kind, 'logos.result');
});

// --- Logos facade (logos/index.js) --------------------------------------

test('runLogos: passes an intent hint into the prompt without re-deriving it', async () => {
  let capturedMessages;
  const model = {
    chat: async (messages) => { capturedMessages = messages; return JSON.stringify({ interpretation: 'ok' }); },
    isConfigured: () => true,
  };

  const { intentHint, logosResult } = await runLogos(
    [{ role: 'user', content: 'Why is my website crashing?' }],
    { evidence: [{ content: 'server logs show OOM errors' }], intentHint: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 }, model, silent: true }
  );

  assert.equal(intentHint.intent, 'inform.explain');
  assert.equal(logosResult.reasoningDepth, 'deep');
  const userMessage = capturedMessages.find((m) => m.role === 'user');
  assert.match(userMessage.content, /"intent":\s*"inform\.explain"/);
});

test('runLogos: a social turn never calls the model and needs no hint', async () => {
  let called = false;
  const model = { chat: async () => { called = true; return '{}'; }, isConfigured: () => true };
  const { intentHint, logosResult } = await runLogos([{ role: 'user', content: 'ok' }], { model, silent: true });
  assert.equal(called, false);
  assert.equal(intentHint, null);
  assert.equal(logosResult.reasoningDepth, 'shallow');
});

// --- boundary: ReasonIQ is a cognitive component, never an agent ---------

test('boundary: reasonIQ.js and logos/index.js never import Hermes, Hindsight, or MCP clients', () => {
  for (const file of ['../src/logos/logos.js', '../src/logos/index.js', '../src/logos/logosModelClient.js']) {
    const source = fs.readFileSync(path.join(__dirname, file), 'utf-8');
    assert.ok(!/require\(.*hermesClient/.test(source), `${file} must not import hermesClient`);
    assert.ok(!/require\(.*hindsightClient/.test(source), `${file} must not import hindsightClient`);
    assert.ok(!/require\(.*mcp/i.test(source), `${file} must not import an MCP client`);
  }
});

test('boundary: a ReasoningResult never carries a tool/capability/action/final-response field', async () => {
  const model = stubModelReturning(JSON.parse(VALID_OUTPUT));
  const result = await reasonIQ.evaluate(
    { text: 'Why is my website crashing?', evidence: [{ content: 'x' }] },
    { reasoningModel: model, ...silent }
  );
  const keys = Object.keys(result);
  for (const forbidden of ['tool', 'toolCalls', 'capability', 'provider', 'action', 'response', 'model']) {
    assert.ok(!keys.includes(forbidden), `ReasoningResult leaked a routing/response field: ${forbidden}`);
  }
});

test('boundary: reasonIQ.evaluate is a pure async function of its inputs — no shared mutable state', async () => {
  const model = stubModelReturning(JSON.parse(VALID_OUTPUT));
  const a = await reasonIQ.evaluate({ text: 'Why is my website crashing?', evidence: [{ content: 'x' }] }, { reasoningModel: model, ...silent });
  const b = await reasonIQ.evaluate({ text: 'Why is my website crashing?', evidence: [{ content: 'x' }] }, { reasoningModel: model, ...silent });
  assert.equal(a.interpretation, b.interpretation);
  assert.equal(a.hypotheses.length, b.hypotheses.length);
});

// === ReasonIQ 0.2 — Evidence & Context Reasoning ============================

const { assembleEvidence } = require('../src/reasoning/evidenceAssembler');

const KNOWN_EVIDENCE = [
  { id: 'hindsight-1', source: 'hindsight', type: 'memory', content: 'The team decided streaming in March', relevance: 0.9 },
  { id: 'upload-1', source: 'upload', type: 'document', content: 'Design doc: cancellation races are possible', relevance: 0.95 },
];

const DEEP_OUTPUT = JSON.stringify({
  interpretation: 'The user asks what follows from the design decisions.',
  evidence: [{ content: 'streaming was chosen in March', type: 'fact', origin: 'supplied' }],
  hypotheses: [{
    statement: 'Cancellation may race with the stream teardown.',
    confidence: 0.68,
    status: 'testing',
    verificationPlan: 'Reproduce with an aborted request mid-stream.',
    evidenceFor: ['upload-1', 'invented-id'],
    evidenceAgainst: ['hindsight-1', 'also-invented'],
    evidenceAssessments: [],
  }],
  contradictions: [{
    evidenceA: 'hindsight-1',
    evidenceB: 'made-up',
    description: 'March decision vs doc claim',
    significance: 'high',
    a: 'decided streaming in March',
    b: 'doc doubts streaming safety',
    explanation: 'The decision predates the documented concern.',
  }],
  uncertainties: [],
  informationGaps: ['No evidence about the non-streaming path.'],
  conclusions: [{
    statement: 'Streaming interruption may be caused by concurrent cancellation.',
    basis: 'inference',
    confidence: 0.84,
    evidence: ['upload-1', 'turn-81', 'hindsight-1'],
  }],
  sufficientForConclusion: false,
  confidence: 0.6,
});

test('0.2 gating: conversational/unknown turns are no longer skipped — the social gate reads the text, not the intent', () => {
  // "Hoi Gaia" is pure social (a greeting) and stays shallow even with evidence;
  // every other turn is looked at, whatever the intent decision says.
  const evidence = [{ id: 'hindsight-1', source: 'hindsight', content: 'a recalled memory' }];
  assert.equal(decideReasoningDepth({ text: 'Weet je nog wat we over Luca bespraken?', evidence, intentDecision: { intent: null, status: 'unknown' } }), 'deep');
  assert.equal(decideReasoningDepth({ text: 'Hoi Gaia', evidence, intentDecision: { intent: 'converse', status: 'accepted' } }), 'shallow');
  assert.equal(decideReasoningDepth({ text: 'Wat bedoel je?', evidence, intentDecision: { intent: null, status: 'ambiguous' } }), 'deep');
  assert.equal(decideReasoningDepth({ text: 'Waarom deed je dat?', evidence, intentDecision: { intent: 'meta.question', status: 'accepted' } }), 'deep');
});

test('0.2 gating: analysis-shaped turns go deep with OR without evidence; a greeting stays shallow', () => {
  const evidence = [{ id: 'upload-1', source: 'upload', content: 'design doc' }];
  assert.equal(decideReasoningDepth({ text: 'Analyseer de race conditions.', evidence, intentDecision: { intent: 'inform.explain', status: 'accepted' } }), 'deep');
  assert.equal(decideReasoningDepth({ text: 'What can you derive from these earlier conversations?', evidence, intentDecision: { intent: 'memory.inspect', status: 'accepted' } }), 'deep');
  // No evidence is no longer a reason to skip a non-social turn.
  assert.equal(decideReasoningDepth({ text: 'Analyseer de race conditions.', evidence: [], intentDecision: { intent: 'inform.explain', status: 'accepted' } }), 'deep');
  // Legacy shape (no IntentDecision supplied): a non-social turn is still deep.
  assert.equal(decideReasoningDepth({ text: 'Why did the deploy fail?', evidence }), 'deep');
  assert.equal(decideReasoningDepth({ text: 'Why did the deploy fail?', evidence: [] }), 'deep');
  assert.equal(decideReasoningDepth({ text: 'Hoi Gaia', evidence: [] }), 'shallow');
});

test('0.2 evaluate: a social turn carries evidence metadata without a model call, even with evidence supplied', async () => {
  const result = await evaluate(
    { text: 'Hoi Gaia', intentDecision: { intent: 'converse', status: 'accepted', confidence: 0.9 }, evidence: [{ id: 'hindsight-1', source: 'hindsight', content: 'memory' }] },
    { reasoningModel: { chat: async () => { throw new Error('must not be called'); }, isConfigured: () => true }, silent: true }
  );
  assert.equal(result.reasoningDepth, 'shallow');
  assert.equal(result.meta.evidenceCount, 1);
  assert.deepEqual(result.meta.evidenceSources, ['hindsight']);
});

test('0.2 provenance: invented evidence ids are stripped, known ids resolve to their source', async () => {
  let seenPrompt;
  const model = {
    chat: async (messages) => { seenPrompt = messages[1].content; return DEEP_OUTPUT; },
    isConfigured: () => true,
  };
  const result = await evaluate(
    { text: 'What follows from the design doc and our history?', intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 }, evidence: KNOWN_EVIDENCE },
    { reasoningModel: model, silent: true }
  );

  assert.equal(result.reasoningDepth, 'deep');
  const h = result.hypotheses[0];
  assert.deepEqual(h.evidenceFor, ['upload-1']); // invented-id dropped
  assert.deepEqual(h.evidenceAgainst, ['hindsight-1']); // also-invented dropped
  const c = result.conclusions[0];
  assert.deepEqual(c.evidence, [
    { id: 'upload-1', source: 'upload' },
    { id: 'hindsight-1', source: 'hindsight' }, // turn-81 was never supplied -> gone
  ]);
  const contra = result.contradictions[0];
  assert.equal(contra.evidenceA, 'hindsight-1');
  assert.equal(contra.evidenceB, null); // made-up id nulled, conflict text kept
  assert.equal(contra.significance, 'high');
  assert.ok(contra.a && contra.b); // v0.1 content sides preserved

  assert.equal(result.sufficientForConclusion, false);
  assert.equal(result.evidenceSufficient, false); // named alias mirrors it
  assert.equal(result.informationGaps.length, 1);

  // The model saw the ids and sources it was allowed to cite.
  assert.match(seenPrompt, /upload-1/);
  assert.match(seenPrompt, /hindsight-1/);
});

test('0.2 provenance: sufficient results mirror into evidenceSufficient = true', async () => {
  const output = JSON.parse(DEEP_OUTPUT);
  output.sufficientForConclusion = true;
  const model = { chat: async () => JSON.stringify(output), isConfigured: () => true };
  const result = await evaluate(
    { text: 'Analyseer dit.', intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 }, evidence: KNOWN_EVIDENCE },
    { reasoningModel: model, silent: true }
  );
  assert.equal(result.evidenceSufficient, true);
  assert.equal(result.sufficientForConclusion, true);
});

test("0.2 brief case B/C/D/E/F: one memory+document turn exercises use, reference, conflict, gap, hypothesis", async () => {
  const evidence = assembleEvidence({
    reflections: [{ text: 'Earlier chats concluded the emitter owns the wire format', scores: { final: 0.88 } }],
    attachments: [{ filename: 'design.md', content: 'The design doc claims the orchestrator owns the wire format.' }],
  });
  assert.equal(evidence.length, 2);
  assert.ok(evidence.every((e) => e.id && e.source));

  const output = JSON.stringify({
    interpretation: 'Comparing prior conclusions against the uploaded design.',
    hypotheses: [{
      statement: 'Wire-format ownership moved from emitter to orchestrator.',
      confidence: 0.55,
      status: 'testing',
      verificationPlan: null,
      evidenceFor: [evidence[0].id],
      evidenceAgainst: [evidence[1].id],
      evidenceAssessments: [],
    }],
    contradictions: [{
      evidenceA: evidence[0].id,
      evidenceB: evidence[1].id,
      description: 'Memory says emitter owns it; the upload says orchestrator.',
      significance: 'medium',
      a: 'emitter owns the wire format',
      b: 'orchestrator owns the wire format',
      explanation: 'Two sources disagree on ownership.',
    }],
    uncertainties: ['which source is more current'],
    informationGaps: ['No commit history evidence was supplied.'],
    conclusions: [],
    sufficientForConclusion: false,
    confidence: 0.5,
  });

  const lines = [];
  const result = await evaluate(
    { text: 'Wat kun je uit deze eerdere gesprekken afleiden?', intentDecision: { intent: 'memory.inspect', status: 'accepted', confidence: 0.8 }, evidence },
    { reasoningModel: { chat: async () => output, isConfigured: () => true }, silent: false, logger: (l) => lines.push(l) }
  );

  assert.deepEqual(result.hypotheses[0].evidenceFor, [evidence[0].id]);
  assert.equal(result.contradictions[0].significance, 'medium');
  assert.equal(result.evidenceSufficient, false);
  const logRecord = JSON.parse(lines[0]);
  assert.equal(logRecord.kind, 'logos.result');
  assert.equal(logRecord.reasoningDepth, 'deep');
  assert.equal(logRecord.evidenceCount, 2);
  assert.deepEqual(logRecord.evidenceSources.sort(), ['hindsight', 'upload']);
  assert.equal(logRecord.evidenceSufficient, false);
  assert.equal(logRecord.contradictionCount, 1);
});

// === ReasonIQ 0.3 — Hypothesis Lifecycle & Evidence Updates =================

const EXISTING = [{ id: 'hyp-123', statement: 'Concurrent cancellation causes the streaming race.', status: 'testing', confidence: 0.64 }];

test('0.3 prompt: existing hypotheses ride along as context with their ids and status', () => {
  const messages = buildLogosPrompt({
    text: 'Nog meer bewijs voor de streaming-race?',
    intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
    evidence: [{ id: 'upload-2', source: 'upload', content: 'new log material' }],
    existingHypotheses: EXISTING,
  });
  assert.match(messages[1].content, /hyp-123/);
  assert.match(messages[1].content, /existingHypotheses/);
  assert.match(messages[1].content, /testing/);
});

test('0.3 validation: recognized existingId survives; invented ones are nulled', async () => {
  const output = JSON.stringify({
    interpretation: 'Weighing new log material against the tracked hypothesis.',
    hypotheses: [
      { statement: 'Concurrent cancellation causes the streaming race.', existingId: 'hyp-123', confidence: 0.7 },
      { statement: 'A brand new retry-storm hypothesis.', confidence: 0.4 },
      { statement: 'Claims to continue hyp-invented.', existingId: 'hyp-invented', confidence: 0.5 },
    ],
    hypothesisUpdates: [
      { hypothesisId: 'hyp-123', evidenceId: 'upload-2', relation: 'supports', confidenceDelta: 0.06, rationale: 'log timing matches the abort window' },
      { hypothesisId: 'hyp-fabricated', evidenceId: 'upload-2', relation: 'weakens', confidenceDelta: 0.1, rationale: 'no such hypothesis exists' },
    ],
    contradictions: [],
    uncertainties: [],
    informationGaps: [],
    conclusions: [],
    sufficientForConclusion: false,
    confidence: 0.6,
  });
  const result = parseAndValidateReasoningOutput(output, [{ id: 'upload-2', source: 'upload' }], EXISTING);
  assert.equal(result.hypotheses[0].existingId, 'hyp-123');
  assert.equal(result.hypotheses[1].existingId, null); // fresh proposal
  assert.equal(result.hypotheses[2].existingId, null); // invented reference stripped
  assert.equal(result.hypothesisUpdates.length, 1); // fabricated update dropped entirely
  assert.equal(result.hypothesisUpdates[0].hypothesisId, 'hyp-123');
  assert.equal(result.hypothesisUpdates[0].evidenceId, 'upload-2');
});

test('0.3 evaluate: updates flow through the real pipeline with provenance intact', async () => {
  const model = {
    chat: async () => JSON.stringify({
      interpretation: 'New evidence supports the tracked hypothesis.',
      hypotheses: [{ statement: 'Concurrent cancellation causes the streaming race.', existingId: 'hyp-123', confidence: 0.7 }],
      hypothesisUpdates: [
        { hypothesisId: 'hyp-123', evidenceId: 'upload-2', relation: 'supports', confidenceDelta: 0.05, rationale: 'second independent confirmation' },
        { hypothesisId: 'hyp-123', evidenceId: 'made-up-evidence', relation: 'supports', confidenceDelta: 0.4, rationale: 'fabricated citation attempt' },
      ],
      contradictions: [],
      uncertainties: [],
      informationGaps: [],
      conclusions: [],
      sufficientForConclusion: false,
      confidence: 0.65,
    }),
    isConfigured: () => true,
  };
  const result = await evaluate(
    {
      text: 'Hier is extra logmateriaal.',
      intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.85 },
      evidence: [{ id: 'upload-2', source: 'upload', content: 'logs' }],
      existingHypotheses: EXISTING,
    },
    { reasoningModel: model, silent: true }
  );
  assert.equal(result.reasoningDepth, 'deep');
  // Both updates route to the REAL hypothesis; the fabricated citation lost
  // its evidence id (nulled), exactly like every other invented id.
  assert.equal(result.hypothesisUpdates.length, 2);
  assert.equal(result.hypothesisUpdates[0].evidenceId, 'upload-2');
  assert.equal(result.hypothesisUpdates[1].evidenceId, null);
  for (const u of result.hypothesisUpdates) {
    assert.equal(u.hypothesisId, 'hyp-123');
    assert.notEqual(u.evidenceId, 'made-up-evidence');
  }
});

test('0.3 malformed: an invalid relation in a hypothesisUpdate is rejected, not coerced', () => {
  const bad = JSON.stringify({
    interpretation: 'x',
    hypothesisUpdates: [{ hypothesisId: 'hyp-123', relation: 'probably-true', confidenceDelta: 0.1 }],
  });
  assert.throws(() => parseAndValidateReasoningOutput(bad, [], EXISTING), MalformedReasoningOutputError);
});

test("0.3 shallow path (a social turn) carries an empty hypothesisUpdates list", async () => {
  const result = await evaluate(
    { text: 'Hoi Gaia', intentDecision: { intent: 'converse', status: 'accepted', confidence: 0.9 }, evidence: [] },
    { reasoningModel: { chat: async () => { throw new Error('no calls'); }, isConfigured: () => true }, silent: true }
  );
  assert.deepEqual(result.hypothesisUpdates, []);
});

test('boundary: reasonIQ never requires Hindsight or any capability module', () => {
  const source = fs.readFileSync(path.join(__dirname, '../src/logos/logos.js'), 'utf-8');
  for (const forbidden of ['hindsightClient', 'hermesClient', 'braveSearch']) {
    assert.ok(!new RegExp(`require\\([^)]*${forbidden}`).test(source), `reasonIQ requires ${forbidden}`);
  }
});


// === ReasonIQ v1.0 — Cognitive Analysis Model =============================

const V1_OUTPUT = JSON.stringify({
  interpretation: 'The user decided the reasoning layer must stay out of the conversation loop.',
  evidence: [{ content: 'the user explicitly stated the decision', type: 'fact', origin: 'conversation' }],
  hypotheses: [{ statement: 'The user prefers strict separation between agency and cognition.', confidence: 0.6, status: 'proposed' }],
  hypothesisUpdates: [],
  contradictions: [],
  uncertainties: [],
  informationGaps: [],
  observations: [
    {
      statement: 'The user explicitly decided that ReasonIQ must not participate in the conversation loop.',
      evidence: ['evidence-1'],
      relatedHypothesisId: null,
    },
  ],
  openQuestions: ['Should the separation extend to synchronous reasoning for exceptional cases?'],
  reflection: {
    goalAchieved: true,
    learned: 'The architectural boundary is a deliberate user decision, not a temporary state.',
    unresolved: null,
    hypothesisImpact: 'The agency/cognition separation hypothesis gained support.',
  },
  conclusions: [],
  sufficientForConclusion: false,
  confidence: 0.7,
});

test('v1.0 validation: observations, openQuestions and reflection parse and keep provenance', () => {
  const result = parseAndValidateReasoningOutput(
    V1_OUTPUT,
    [{ id: 'evidence-1', source: 'conversation' }],
    []
  );
  assert.equal(result.observations.length, 1);
  assert.match(result.observations[0].statement, /explicitly decided/);
  assert.deepEqual(result.observations[0].evidence, [{ id: 'evidence-1', source: 'conversation' }]);
  assert.equal(result.observations[0].relatedHypothesisId, null);
  assert.deepEqual(result.openQuestions.map((q) => q.question), ['Should the separation extend to synchronous reasoning for exceptional cases?']);
  assert.equal(result.openQuestions[0].shape, 'yes_no');
  assert.equal(result.reflection.goalAchieved, true);
  assert.match(result.reflection.learned, /deliberate user decision/);
  assert.match(result.reflection.hypothesisImpact, /gained support/);
});

test('v1.0 validation: an observation citing invented evidence is stripped; an invented hypothesis relation is nulled', () => {
  const output = JSON.parse(V1_OUTPUT);
  output.observations = [
    { statement: 'Real observation.', evidence: ['evidence-1'], relatedHypothesisId: 'hyp-123' },
    { statement: 'Fabricated observation.', evidence: ['made-up-id'], relatedHypothesisId: 'hyp-invented' },
  ];
  const result = parseAndValidateReasoningOutput(
    JSON.stringify(output),
    [{ id: 'evidence-1', source: 'upload' }],
    [{ id: 'hyp-123', statement: 'Tracked.' }]
  );
  assert.equal(result.observations[0].evidence.length, 1);
  assert.equal(result.observations[0].relatedHypothesisId, 'hyp-123');
  assert.equal(result.observations[1].evidence.length, 0, 'invented evidence ids are stripped');
  assert.equal(result.observations[1].relatedHypothesisId, null, 'invented hypothesis relations are nulled');
});

test('v1.0 validation: an empty or absent reflection coerces to null; observations require statements', () => {
  const minimal = JSON.stringify({ interpretation: 'x', observations: [{ evidence: [] }] });
  assert.throws(() => parseAndValidateReasoningOutput(minimal), MalformedReasoningOutputError);
  const emptyReflection = JSON.stringify({ interpretation: 'x', reflection: { goalAchieved: 'maybe' } });
  const result = parseAndValidateReasoningOutput(emptyReflection);
  assert.equal(result.reflection, null);
});

test('v1.0 evaluate: deep results carry the new fields; shallow results default them empty', async () => {
  const deep = await evaluate(
    {
      text: 'We decided ReasonIQ stays in the background.',
      evidence: [{ id: 'evidence-1', source: 'conversation', content: 'the decision' }],
      intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
      assistantReply: 'Begrepen — ReasonIQ blijft achtergrondcognitie.',
    },
    { reasoningModel: { chat: async () => V1_OUTPUT, isConfigured: () => true }, silent: true }
  );
  assert.equal(deep.observations.length, 1);
  assert.equal(deep.openQuestions.length, 1);
  assert.equal(deep.reflection.goalAchieved, true);

  const shallow = await evaluate(
    { text: 'Hoi Gaia', intentDecision: { intent: 'converse', status: 'accepted', confidence: 0.9 }, evidence: [] },
    { reasoningModel: { chat: async () => { throw new Error('no calls'); }, isConfigured: () => true }, silent: true }
  );
  assert.deepEqual(shallow.observations, []);
  assert.deepEqual(shallow.openQuestions, []);
  assert.equal(shallow.reflection, null);
});

test('v1.0 prompt: the schema asks for observations/openQuestions/reflection and carries the delivered reply as context', () => {
  const messages = buildLogosPrompt({
    text: 'We decided ReasonIQ stays in the background.',
    intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
    evidence: [],
    assistantReply: 'Begrepen — ReasonIQ blijft achtergrondcognitie.',
  });
  assert.match(messages[0].content, /observations/);
  assert.match(messages[0].content, /openQuestions/);
  assert.match(messages[0].content, /reflection/);
  assert.match(messages[0].content, /NEVER ask the user/);
  assert.match(messages[1].content, /assistantReply/);
  assert.match(messages[1].content, /achtergrondcognitie/);
});

test('v1.0 prompt: observations are asked for as durable claims, never as narration of the turn', () => {
  const messages = buildLogosPrompt({ text: 'We decided ReasonIQ stays in the background.', evidence: [] });
  const system = messages[0].content;
  assert.match(system, /CLAIMS ABOUT THE WORLD/);
  assert.match(system, /will still be true tomorrow/);
  assert.match(system, /ONE\s+claim per entry/);
  // The four things the model actually produced instead (2026-10-23):
  assert.match(system, /what you or the\s+assistant replied/);
  assert.match(system, /which language is being spoken/);
  assert.match(system, /Do not restate the same claim in two entries/);
  assert.match(system, /a durable third-person claim, NOT narration of this turn/);
});

test('v1.0 logging: the result line counts observations/open questions and reports reflection presence', async () => {
  const lines = [];
  await evaluate(
    {
      text: 'We decided ReasonIQ stays in the background.',
      evidence: [{ id: 'evidence-1', source: 'conversation', content: 'the decision' }],
      intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
    },
    { reasoningModel: { chat: async () => V1_OUTPUT, isConfigured: () => true }, silent: false, logger: (l) => lines.push(l) }
  );
  const record = JSON.parse(lines[0]);
  assert.equal(record.observationCount, 1);
  assert.equal(record.openQuestionCount, 1);
  assert.equal(record.reflectionPresent, true);
  // v1.1: the analysis content itself is logged, so the admin decision log
  // can show what ReasonIQ derived instead of bare counts.
  assert.deepEqual(record.observations, ['The user explicitly decided that ReasonIQ must not participate in the conversation loop.']);
  // v1.2: the shape rides along in the log, so the admin can see which control
  // the question will get without opening the desktop.
  assert.deepEqual(record.openQuestions, ['Should the separation extend to synchronous reasoning for exceptional cases? [yes_no]']);
  assert.equal(record.reflection.goalAchieved, true);
  assert.match(record.reflection.learned, /deliberate user decision/);
  assert.equal(record.reflection.unresolved, null);
  assert.match(record.reflection.hypothesisImpact, /gained support/);
});

test('v1.1 logging: shallow results log empty analysis fields, not missing ones', async () => {
  const lines = [];
  await evaluate(
    { text: 'hi there', intentDecision: { intent: 'converse', status: 'accepted', confidence: 0.9 } },
    { reasoningModel: { chat: async () => { throw new Error('must not be called'); }, isConfigured: () => true }, silent: false, logger: (l) => lines.push(l) }
  );
  const record = JSON.parse(lines[0]);
  assert.equal(record.reasoningDepth, 'shallow');
  assert.deepEqual(record.observations, []);
  assert.deepEqual(record.openQuestions, []);
  assert.equal(record.reflection, null);
});

test('v1.1 logging: long analysis content is truncated and lists are bounded', async () => {
  const longStatement = 'x'.repeat(1000);
  // Durable phrasing on purpose: the per-turn cap keeps two, so this test now
  // proves the cap end-to-end at the same time as the log's own bound.
  const manyQuestions = Array.from({ length: 30 }, (_, i) => 'Wil je question ' + i + ' beantwoorden?');
  const output = JSON.stringify({
    interpretation: 'many observations',
    evidence: [{ content: 'c', type: 'fact', origin: 'conversation' }],
    hypotheses: [],
    hypothesisUpdates: [],
    contradictions: [],
    uncertainties: [],
    informationGaps: [],
    observations: Array.from({ length: 30 }, (_, i) => ({ statement: longStatement + ' #' + i, evidence: [], relatedHypothesisId: null })),
    openQuestions: manyQuestions,
    reflection: { goalAchieved: null, learned: longStatement, unresolved: null, hypothesisImpact: null },
    conclusions: [],
    sufficientForConclusion: true,
    confidence: 0.6,
  });
  const lines = [];
  await evaluate(
    {
      text: 'bounded analysis test',
      evidence: [{ id: 'evidence-1', source: 'conversation', content: 'c' }],
      intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
    },
    { reasoningModel: { chat: async () => output, isConfigured: () => true }, silent: false, logger: (l) => lines.push(l) }
  );
  const record = JSON.parse(lines[0]);
  assert.equal(record.observations.length, 20);
  assert.ok(record.observations[0].length <= 301);
  assert.ok(record.observations[0].endsWith('…'));
  // Two, not twenty: the turn's own cap is enforced before the log ever sees
  // them. The log's 20-item bound still applies to the observations above.
  assert.equal(record.openQuestions.length, 2);
  assert.ok(record.openQuestions[0].includes('question 0'));
  assert.ok(record.openQuestions[0].endsWith('[yes_no]'));
  assert.equal(record.droppedOpenQuestionCount, 28);
  assert.equal(record.reflection.learned.length, 301);
  assert.ok(record.reflection.goalAchieved === null);
});

// === ReasonIQ v1.1 — Cognitive Analysis Model, Part 4 ======================

const V11_OUTPUT = JSON.stringify({
  interpretation: 'The user connected the background-cognition decision to the pattern work.',
  evidence: [{ content: 'the user referenced the pattern milestone', type: 'fact', origin: 'conversation' }],
  hypotheses: [],
  hypothesisUpdates: [],
  contradictions: [],
  uncertainties: [],
  informationGaps: [],
  observations: [
    { statement: 'The user explicitly linked hypothesis tracking to pattern formation.', evidence: ['evidence-1'], relatedHypothesisId: 'hyp-1' },
  ],
  openQuestions: ['Will the relationship mechanism feed pattern formation directly?'],
  relationships: [
    {
      fromKind: 'evidence', fromId: 'evidence-1', fromStatement: 'the user referenced the pattern milestone',
      toKind: 'hypothesis', toId: 'hyp-1', toStatement: 'Concurrent cancellation causes the streaming race.',
      type: 'supports', confidence: 0.7, rationale: 'the reference directly strengthens the hypothesis',
    },
    {
      fromKind: 'observation', fromId: null, fromStatement: 'The user explicitly linked hypothesis tracking to pattern formation.',
      toKind: 'pattern', toId: 'ptn-1', toStatement: 'Recurring relationship around: streaming races.',
      type: 'relates_to', confidence: 0.6, rationale: 'the observation is thematic kin to the pattern',
    },
    {
      fromKind: 'pattern', fromId: 'ptn-1', fromStatement: 'Recurring relationship around: streaming races.',
      toKind: 'pattern', toId: 'ptn-2', toStatement: 'Recurring relationship around: late-night productivity.',
      type: 'relates_to', confidence: 0.55, rationale: 'both patterns recur around deep-work sessions',
    },
    {
      fromKind: 'hypothesis', fromId: 'hyp-invented', fromStatement: 'An invented hypothesis.',
      toKind: 'pattern', toId: 'ptn-1', toStatement: 'Recurring relationship around: streaming races.',
      type: 'weakens', confidence: 0.4, rationale: 'invented endpoint',
    },
  ],
  reflection: {
    goalAchieved: true,
    learned: 'The relationship layer is wanted as part of background cognition.',
    unresolved: 'Whether relationships should feed pattern formation directly.',
    hypothesisImpact: 'hyp-1 was strengthened by the explicit reference.',
    directionChange: 'The conversation moved from architecture boundaries to knowledge linking.',
    patternImpact: 'The streaming-race pattern gained a new related observation.',
  },
  conclusions: [],
  sufficientForConclusion: true,
  confidence: 0.7,
});

test('v1.1 validation: relationships parse with locatable endpoints and keep their type/confidence', () => {
  const result = parseAndValidateReasoningOutput(
    V11_OUTPUT,
    [{ id: 'evidence-1', source: 'conversation' }],
    [{ id: 'hyp-1', statement: 'Concurrent cancellation causes the streaming race.' }],
    [{ id: 'ptn-1', statement: 'Recurring relationship around: streaming races.' }, { id: 'ptn-2', statement: 'Recurring relationship around: late-night productivity.' }]
  );
  assert.equal(result.relationships.length, 3);
  const [evToHyp, obsToPtn, ptnToPtn] = result.relationships;
  assert.equal(evToHyp.fromKind, 'evidence');
  assert.equal(evToHyp.fromId, 'evidence-1');
  assert.equal(evToHyp.toKind, 'hypothesis');
  assert.equal(evToHyp.toId, 'hyp-1');
  assert.equal(evToHyp.type, 'supports');
  assert.equal(evToHyp.confidence, 0.7);
  assert.equal(obsToPtn.fromKind, 'observation');
  assert.equal(obsToPtn.fromId, null);
  assert.equal(obsToPtn.toKind, 'pattern');
  assert.equal(obsToPtn.toId, 'ptn-1');
  assert.equal(ptnToPtn.type, 'relates_to');
  // The invented hypothesis endpoint dropped that whole relationship.
  assert.ok(!result.relationships.some((r) => r.fromId === 'hyp-invented'));
});

test('v1.1 validation: reflection keeps the new directionChange and patternImpact axes', () => {
  const result = parseAndValidateReasoningOutput(V11_OUTPUT, [{ id: 'evidence-1', source: 'conversation' }], [], []);
  assert.match(result.reflection.directionChange, /architecture boundaries to knowledge linking/);
  assert.match(result.reflection.patternImpact, /streaming-race pattern/);
});

test('v1.1 validation: an invalid relationship type or unknown node kind is malformed, not coerced', () => {
  const bad = (output) => parseAndValidateReasoningOutput(JSON.stringify(output), [{ id: 'evidence-1', source: 'conversation' }], [], []);
  assert.throws(() => bad({ interpretation: 'x', relationships: [{ fromKind: 'evidence', fromId: 'evidence-1', toKind: 'hypothesis', toId: 'hyp-1', type: 'causes' }] }), MalformedReasoningOutputError);
  assert.throws(() => bad({ interpretation: 'x', relationships: [{ fromKind: 'alien', fromId: 'a', toKind: 'evidence', toId: 'evidence-1', type: 'supports' }] }), MalformedReasoningOutputError);
  assert.throws(() => bad({ interpretation: 'x', relationships: [{ fromKind: 'evidence', toKind: 'evidence', toId: 'evidence-1', type: 'relates_to' }] }), MalformedReasoningOutputError);
});

test('v1.1 validation: relationships with no locatable endpoint at all are dropped entirely', () => {
  const output = {
    interpretation: 'x',
    observations: [],
    relationships: [
      { fromKind: 'evidence', fromId: 'made-up', fromStatement: 'never supplied', toKind: 'hypothesis', toId: 'hyp-9', toStatement: 'also invented', type: 'supports' },
    ],
  };
  const result = parseAndValidateReasoningOutput(JSON.stringify(output), [{ id: 'evidence-1', source: 'conversation' }], [], []);
  assert.deepEqual(result.relationships, []);
});

test('v1.1 evaluate: deep results carry relationships and the extended reflection; shallow results default them', async () => {
  const model = { chat: async () => V11_OUTPUT, isConfigured: () => true };
  const deep = await evaluate(
    {
      text: 'Link the hypothesis work to the pattern milestone.',
      intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
      evidence: [{ id: 'evidence-1', source: 'conversation', content: 'the user referenced the pattern milestone' }],
      existingHypotheses: [{ id: 'hyp-1', statement: 'Concurrent cancellation causes the streaming race.' }],
      existingPatterns: [{ id: 'ptn-1', statement: 'Recurring relationship around: streaming races.' }, { id: 'ptn-2', statement: 'Recurring relationship around: late-night productivity.' }],
    },
    { reasoningModel: model, silent: true }
  );
  assert.equal(deep.reasoningDepth, 'deep');
  assert.equal(deep.relationships.length, 3);
  assert.equal(deep.reflection.directionChange != null, true);
  const shallow = await evaluate(
    { text: 'hi there', intentDecision: { intent: 'converse', status: 'accepted', confidence: 0.9 } },
    { reasoningModel: { chat: async () => { throw new Error('must not be called'); }, isConfigured: () => true }, silent: true }
  );
  assert.deepEqual(shallow.relationships, []);
  assert.equal(shallow.reflection, null);
});

test('v1.1 prompt: the schema asks for relationships and carries existing patterns as context', () => {
  const messages = buildLogosPrompt({
    text: 'Link the knowledge.',
    intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
    evidence: [],
    existingPatterns: [{ id: 'ptn-1', statement: 'Recurring relationship around: streaming races.', status: 'supported', confidence: 0.7 }],
  });
  assert.match(messages[0].content, /relationships/);
  assert.match(messages[0].content, /existingPatterns/);
  assert.match(messages[0].content, /relates_to/);
  assert.match(messages[0].content, /directionChange/);
  assert.match(messages[0].content, /patternImpact/);
  const payload = JSON.parse(messages[1].content.split('```json\n')[1].split('\n```')[0]);
  assert.equal(payload.existingPatterns[0].id, 'ptn-1');
  // No patterns supplied → an empty list rides along, never a fabricated one.
  const bare = buildLogosPrompt({ text: 'x', intentDecision: null, evidence: [] });
  const barePayload = JSON.parse(bare[1].content.split('```json\n')[1].split('\n```')[0]);
  assert.deepEqual(barePayload.existingPatterns, []);
});

test('v1.1 logging: the result line counts and renders relationships and the extended reflection', async () => {
  const lines = [];
  await evaluate(
    {
      text: 'Link the hypothesis work to the pattern milestone.',
      intentDecision: { intent: 'inform.explain', status: 'accepted', confidence: 0.8 },
      evidence: [{ id: 'evidence-1', source: 'conversation', content: 'the user referenced the pattern milestone' }],
      existingHypotheses: [{ id: 'hyp-1', statement: 'Concurrent cancellation causes the streaming race.' }],
      existingPatterns: [{ id: 'ptn-1', statement: 'Recurring relationship around: streaming races.' }, { id: 'ptn-2', statement: 'Recurring relationship around: late-night productivity.' }],
    },
    { reasoningModel: { chat: async () => V11_OUTPUT, isConfigured: () => true }, silent: false, logger: (l) => lines.push(l) }
  );
  const record = JSON.parse(lines[0]);
  assert.equal(record.relationshipCount, 3);
  assert.equal(record.relationships.length, 3);
  assert.match(record.relationships[0], /evidence:evidence-1 supports hypothesis:hyp-1/);
  assert.match(record.relationships[1], /observation:/);
  assert.match(record.relationships[2], /pattern:ptn-1 relates_to pattern:ptn-2/);
  assert.match(record.reflection.directionChange, /architecture boundaries/);
  assert.match(record.reflection.patternImpact, /streaming-race pattern/);
});

test('v1.1 logging: shallow results log empty relationship fields', async () => {
  const lines = [];
  await evaluate(
    { text: 'hi there', intentDecision: { intent: 'converse', status: 'accepted', confidence: 0.9 } },
    { reasoningModel: { chat: async () => { throw new Error('must not be called'); }, isConfigured: () => true }, silent: false, logger: (l) => lines.push(l) }
  );
  const record = JSON.parse(lines[0]);
  assert.equal(record.relationshipCount, 0);
  assert.deepEqual(record.relationships, []);
});

// === ReasonIQ gate log ====================================================

test('explainReasoningDepth mirrors decideReasoningDepth with an explicit reason (default: the social gate)', () => {
  // Default gate: only a social turn is skipped, reason 'social_turn'.
  assert.equal(explainReasoningDepth({ text: 'hoi', evidence: [] }), 'social_turn');
  assert.equal(explainReasoningDepth({ text: 'hi', evidence: [], intentDecision: { intent: 'converse', status: 'accepted' } }), 'social_turn');
  assert.equal(explainReasoningDepth({ text: 'de planning loopt vast', evidence: [], intentDecision: { intent: 'converse', status: 'accepted' } }), 'deep');
  assert.equal(explainReasoningDepth({ text: 'de planning loopt vast', evidence: [{ id: 'e1', source: 'conversation', content: 'c' }], intentDecision: { intent: null, status: 'unknown' } }), 'deep');
  // reason and depth agree on the same input, always
  for (const input of [
    { text: 'hoi', evidence: [] },
    { text: 'x', evidence: [{ id: 'e1', source: 'conversation', content: 'c' }], intentDecision: { intent: 'meta.question', status: 'accepted' } },
    { text: 'x', evidence: [{ id: 'e1', source: 'conversation', content: 'c' }], intentDecision: { intent: 'inform.explain', status: 'accepted' } },
  ]) {
    assert.equal(
      decideReasoningDepth(input) === 'deep',
      explainReasoningDepth(input) === 'deep'
    );
  }
});

test('legacy gate (opt-out, socialGate: false): the old reasons still apply for comparison', () => {
  const legacy = { socialGate: false };
  assert.equal(explainReasoningDepth({ text: 'short', evidence: [] }, legacy), 'no_evidence');
  assert.equal(explainReasoningDepth({ text: 'hi', evidence: [], intentDecision: { intent: 'converse', status: 'accepted' } }, legacy), 'no_evidence');
  assert.equal(explainReasoningDepth({ text: 'hi', evidence: [{ id: 'e1', source: 'conversation', content: 'c' }], intentDecision: { intent: 'converse', status: 'accepted' } }, legacy), 'context_only_intent');
  assert.equal(explainReasoningDepth({ text: 'hi', evidence: [{ id: 'e1', source: 'conversation', content: 'c' }], intentDecision: { intent: null, status: 'unknown' } }, legacy), 'unknown_intent');
  assert.equal(explainReasoningDepth({ text: 'hi', evidence: [{ id: 'e1', source: 'conversation', content: 'c' }], intentDecision: { intent: 'inform.explain', status: 'accepted' } }, legacy), 'deep');
  // The env opt-out selects the legacy gate for callers that read process.env
  // (the default parameter in logos.js, read at call time — hence set/unset
  // around the call). Both spellings of "off" work: `false` used to be ignored.
  const before = process.env.GAIA_LOGOS_SOCIAL_GATE;
  try {
    delete process.env.GAIA_LOGOS_SOCIAL_GATE;
    assert.equal(decideLogosDepth({ text: 'de planning loopt vast', evidence: [] }), 'deep'); // the social gate
    for (const token of ['off', 'false', '0', 'no']) {
      process.env.GAIA_LOGOS_SOCIAL_GATE = token;
      assert.equal(decideLogosDepth({ text: 'de planning loopt vast', evidence: [] }), 'shallow', token);
    }
  } finally {
    if (before === undefined) delete process.env.GAIA_LOGOS_SOCIAL_GATE;
    else process.env.GAIA_LOGOS_SOCIAL_GATE = before;
  }
});

test('social gate (the default): only a greeting is skipped, everything else is looked at', () => {
  const gate = { socialGate: true };
  // The default IS the social gate: no option, same verdict.
  assert.equal(decideReasoningDepth({ text: 'hoi' }), 'shallow');
  assert.equal(decideReasoningDepth({ text: 'de planning loopt vast' }), 'deep');
  // Social exchange: nothing to observe.
  for (const text of ['hoi', 'dank je wel', 'oké', 'ja precies', 'hoi, alles goed?', '']) {
    assert.equal(decideReasoningDepth({ text, evidence: [] }, gate), 'shallow', text);
    assert.equal(explainReasoningDepth({ text, evidence: [] }, gate), 'social_turn', text);
  }
  // A short meaningful remark, no evidence, conversational intent — all deep.
  for (const text of ['de planning loopt vast', 'nee, dat klopt niet', 'hoi, kun je naar de planning kijken?']) {
    assert.equal(decideReasoningDepth({ text, evidence: [] }, gate), 'deep', text);
  }
  assert.equal(
    explainReasoningDepth({ text: 'hoe werkt dat?', evidence: [], intentDecision: { intent: 'converse', status: 'accepted' } }, gate),
    'deep'
  );
  // reason and depth still agree
  for (const input of [{ text: 'hoi' }, { text: 'de planning loopt vast' }]) {
    assert.equal(
      decideReasoningDepth(input, gate) === 'deep',
      explainReasoningDepth(input, gate) === 'deep'
    );
  }
});

test('logLogosGate writes a cheap per-turn trace without user text', () => {
  const lines = [];
  const record = logLogosGate(
    {
      depth: 'shallow',
      reason: 'no_evidence',
      intent: 'converse',
      evidenceCount: 0,
      existingHypothesisCount: 2,
      contextId: 'ctx-1',
      correlationId: 'corr-1',
    },
    (l) => lines.push(l)
  );
  assert.equal(lines.length, 1);
  assert.equal(record.kind, 'logos.gate');
  assert.equal(record.depth, 'shallow');
  assert.equal(record.reason, 'no_evidence');
  assert.equal(record.intent, 'converse');
  assert.equal(record.evidenceCount, 0);
  assert.equal(record.existingHypothesisCount, 2);
  assert.equal(record.contextId, 'ctx-1');
  assert.equal(record.correlationId, 'corr-1');
  assert.ok(!JSON.stringify(record).includes('user text'), 'gate record carries no user text');
});
