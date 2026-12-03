// TypeSafe Jev as the mail second look: request shape, answer parsing,
// Jev-only routing, the hold-and-retry helpers, and pricing. fetch is stubbed; nothing is sent.

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { jevTriage, jevConfig, confidenceBand, JEV_CRITERIA, JEV_URL, JEV_RETRY_HOURS, withinJevRetryWindow, nextCursor, isTransientStatus } from '../../src/services/mailJevTriage.js';
import { triageMail } from '../../src/services/mailAiTriage.js';
import { normaliseUsage } from '../aiUsage.js';
import { rateFor, isUnpricedModel, priceTokens } from '../aiRateCard.js';

const ENV = { TYPESAFE_API_KEY: 'apikey_test' };
const mail = { from: 'Talent <no-reply@us.greenhouse-mail.io>', subject: 'Interview invitation - Data Analyst', bodyText: 'We would like to invite you to a video interview.' };

const jevReply = (choice, confidence, status = 200) => async (url, init) => {
  jevReply.calls.push({ url, init: { ...init, body: JSON.parse(init.body) } });
  if (status !== 200) return new Response('{"detail":"nope"}', { status });
  return new Response(JSON.stringify({ model: 'jev-1.14.0', answers: { category: { type: 'choice', choice, confidence, probabilities: {} } }, usage: { input_tokens: 524, output_tokens: 56 } }), { status: 200 });
};
jevReply.calls = [];

test('sends one choice question to /v1/systemone with a Bearer key', async () => {
  jevReply.calls = [];
  const r = await jevTriage(mail, { fetchImpl: jevReply('interview', 0.99), env: ENV });
  const { url, init } = jevReply.calls[0];
  assert.equal(url, JEV_URL);
  assert.equal(init.headers.Authorization, 'Bearer apikey_test');
  assert.equal(init.body.model, 'jev-latest');
  assert.match(init.body.state, /^From: Talent .*\nSubject: Interview invitation/);
  assert.equal(init.body.questions.category.type, 'choice');
  assert.deepEqual(Object.keys(init.body.questions.category.criteria).sort(), ['assessment', 'interview', 'none', 'offer', 'rejection']);
  assert.deepEqual(r, { ok: true, transient: false, category: 'interview', confidence: 'high', reason: 'jev: interview (0.99)', model: 'jev-1.14.0', error: '' });
});

test('confidence bands and unknown answers', async () => {
  assert.equal(confidenceBand(0.95), 'high');
  assert.equal(confidenceBand(0.7), 'medium');
  assert.equal(confidenceBand(0.4), 'low');
  assert.equal(confidenceBand(undefined), 'low');
  const r = await jevTriage(mail, { fetchImpl: jevReply('something-else', 0.9), env: ENV });
  assert.equal(r.category, 'none');
  assert.equal(Object.keys(JEV_CRITERIA).length, 5);
});

test('engine, URL and model are fixed in code; only the key comes from the environment', async () => {
  assert.equal((await jevTriage(mail, { env: {} })).ok, false);
  // The old TYPESAFE_API_URL / TYPESAFE_MODEL switches are ignored.
  assert.deepEqual(
    jevConfig({ TYPESAFE_API_KEY: 'k', TYPESAFE_MODEL: 'jev-1.13.0', TYPESAFE_API_URL: 'https://x/v1/systemone' }),
    { apiKey: 'k', url: 'https://api.typesafe.ai/v1/systemone', model: 'jev-latest' }
  );
});

test('triageMail routes to Jev only: a Jev outage makes no OpenAI call', async () => {
  const seen = [];
  const fetchImpl = async (url) => { seen.push(url); return new Response('down', { status: 503 }); };
  const r = await triageMail(mail, { fetchImpl, env: { ...ENV, OPENAI_API_KEY: 'sk-x' } });
  assert.deepEqual(seen, [JEV_URL]);
  assert.equal(r.ok, false);
  assert.equal(r.transient, true);

  const viaJev = await triageMail(mail, { fetchImpl: jevReply('rejection', 1), env: { ...ENV, OPENAI_API_KEY: 'sk-x' } });
  assert.equal(viaJev.model, 'jev-1.14.0');
  assert.equal(viaJev.category, 'rejection');
});

test('retryable statuses: key, rate limit and server errors; not malformed requests', () => {
  for (const s of [401, 408, 429, 500, 502, 503, 529]) assert.equal(isTransientStatus(s), true, String(s));
  for (const s of [400, 403, 404, 413, 415, 422]) assert.equal(isTransientStatus(s), false, String(s));
});

test('hold window: a mail Jev missed is retried for 12 hours, then stored as not checked', () => {
  const now = Date.parse('2026-12-03T12:00:00Z');
  assert.equal(JEV_RETRY_HOURS, 12);
  assert.equal(withinJevRetryWindow(now - 60_000, now), true);
  assert.equal(withinJevRetryWindow(now - 11.9 * 3600_000, now), true);
  assert.equal(withinJevRetryWindow(now - 12 * 3600_000, now), false);
  assert.equal(withinJevRetryWindow(0, now), false, 'no receive time: do not hold');
  assert.equal(withinJevRetryWindow(undefined, now), false);
});

test('cursor: stays just below the oldest held mail, never moves backwards', () => {
  assert.equal(nextCursor({ previous: 100, maxInternalDate: 500, heldBefore: 0 }), 500);
  assert.equal(nextCursor({ previous: 100, maxInternalDate: 500, heldBefore: 300 }), 299);
  assert.equal(nextCursor({ previous: 100, maxInternalDate: 200, heldBefore: 300 }), 200);
  assert.equal(nextCursor({ previous: 400, maxInternalDate: 500, heldBefore: 300 }), 400, 'the 120 s overlap re-lists it');
});

test('poll worker: a retryable Jev failure holds the mail (no digest, cursor kept), the rest of the tick waits too', () => {
  const worker = readFileSync(fileURLToPath(new URL('../../src/services/mailPollWorker.js', import.meta.url)), 'utf8');
  assert.match(worker, /if \(!t\.ok && t\.transient\) \{\s*jevDown = jevDown \|\| t\.error/);
  assert.match(worker, /if \(withinJevRetryWindow\(msg\.internalDate\)\) \{[\s\S]{0,200}held\+\+;\s*continue;/);
  assert.match(worker, /lastInternalDate: cursor\(\)/);
  assert.match(worker, /maxInternalDate: cursor\(\)/);
  assert.match(worker, /aiTriageModel: triageModel/);
  assert.doesNotMatch(worker, /chatTriage|mailAiConfig/);
});

test('Jev usage is recorded and priced: $0.042 per 1M input, output free', () => {
  assert.deepEqual(normaliseUsage({ input_tokens: 524, output_tokens: 56 }), { inputTokens: 524, cachedTokens: 0, outputTokens: 56 });
  assert.equal(rateFor('jev-1.14.0').in, 0.042);
  assert.equal(rateFor('jev-1.14.0').out, 0);
  assert.equal(isUnpricedModel('jev-latest'), false);
  const p = priceTokens({ model: 'jev-1.14.0', inputTokens: 1_000_000, outputTokens: 1_000_000 });
  assert.ok(Math.abs(p.usd - 0.042) < 1e-9, String(p.usd));
});

test('a failed Jev call is counted per day (callsFailed) without the key, and zero-call rows stay out of the cost card', async () => {
  const { AiUsageDaily } = await import('../../Schema_Models/AiUsageDaily.js');
  const { getDailyUsage } = await import('../aiUsage.js');
  const saved = { updateOne: AiUsageDaily.updateOne, find: AiUsageDaily.find };
  const writes = [];
  AiUsageDaily.updateOne = async (filter, update, opts) => { writes.push({ filter, update, opts }); return {}; };
  try {
    const r = await jevTriage(mail, { fetchImpl: jevReply('none', 1, 401), env: ENV });
    assert.equal(r.ok, false);
    await new Promise((res) => setTimeout(res, 10));
    const w = writes.find((x) => x.update.$inc?.callsFailed === 1);
    assert.ok(w, 'failure recorded');
    assert.equal(w.filter.source, 'mail-triage');
    assert.equal(w.filter.model, 'jev-latest');
    assert.match(w.update.$set.lastFailure, /^Jev HTTP 401/);
    assert.doesNotMatch(JSON.stringify(w), /apikey_test/, 'the key never lands in the DB');

    AiUsageDaily.find = () => ({ lean: async () => [
      { day: '2026-12-03', source: 'mail-triage', model: 'jev-1.14.0', calls: 10, inputTokens: 1_000_000, outputTokens: 0 },
      { day: '2026-12-03', source: 'mail-triage', model: 'jev-latest', calls: 0, callsFailed: 3 },
    ] });
    const u = await getDailyUsage('2026-12-03');
    assert.deepEqual(u.rows.map((x) => x.model), ['jev-1.14.0']);
  } finally {
    AiUsageDaily.updateOne = saved.updateOne;
    AiUsageDaily.find = saved.find;
  }
});
