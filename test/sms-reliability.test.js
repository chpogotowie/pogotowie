'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createApp } = require('../server');

const DEFAULT_DATA = { city: 'Chorzów', street: 'Kalidego', number: '87', flat: '18', problem: 'Zapowietrzony grzejnik.' };
const DEFAULT_BODY = 'Chorzów Kalidego 87/18, zapowietrzony grzejnik.';

async function fixture(t, options = {}) {
  const calls = [];
  const http = { async post(url, payload) {
    const channel = url.includes('api.openai.com') ? 'AI' : url.includes('api.telegram.org') ? 'Telegram'
      : url.includes('api.smsapi.pl') ? 'SMS' : null;
    assert.ok(channel, `Unexpected outbound service: ${url}`);
    calls.push({ channel, payload });
    if (channel === 'AI') {
      if (options.aiGate) await options.aiGate;
      return { data: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ ...DEFAULT_DATA, ...options.data }) } }] } };
    }
    if (channel === 'Telegram') return { data: { ok: true, result: { message_id: calls.length } } };
    return { data: { count: 1, list: [{ id: 'fake-sms-id', error: null }] } };
  } };
  const env = { BASE_URL: 'https://bot.example.test', OPENAI_API_KEY: 'mock', TELEGRAM_BOT_TOKEN: 'mock',
    TELEGRAM_CHAT_ID: 'mock-chat', TELEGRAM_THREAD_ALL: '10', TELEGRAM_THREAD_WORKERS: '20', SMSAPI_TOKEN: 'mock' };
  const app = createApp({ env, http, logger: { error() {} } });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await app.locals.waitForIdle(); server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
  });
  async function post(fields = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/sms`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ From: '+48000000009', Body: DEFAULT_BODY, ...fields }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '<Response></Response>');
  }
  const count = channel => calls.filter(call => call.channel === channel).length;
  const topic = id => calls.filter(call => call.channel === 'Telegram' && call.payload.message_thread_id === id);
  return { app, calls, post, count, topic };
}

function assertDelivered(f, expected = 1) {
  assert.equal(f.count('AI'), expected);
  assert.equal(f.count('SMS'), expected);
  assert.equal(f.topic(10).length, expected);
  assert.equal(f.topic(20).length, expected);
  assert.ok(f.topic(10).every(call => /Obsługiwany: TAK(?:\n|$)/.test(call.payload.text)));
}

test('concurrent retries of the same MessageSid share one AI extraction and one notification set', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { aiGate: gate });
  try {
    await Promise.all([f.post({ MessageSid: 'SM-concurrent' }), f.post({ MessageSid: 'SM-concurrent' })]);
    assert.equal(f.count('AI'), 1);
  } finally { release(); }
  await f.app.locals.waitForIdle();
  assertDelivered(f);
  await f.post({ MessageSid: 'SM-concurrent' }); await f.app.locals.waitForIdle();
  assertDelivered(f);
});

test('distinct MessageSids with identical sender and text remain separate legitimate reports', async t => {
  const f = await fixture(t);
  await Promise.all([f.post({ MessageSid: 'SM-first' }), f.post({ MessageSid: 'SM-second' })]);
  await f.app.locals.waitForIdle(); assertDelivered(f, 2);
});

test('legacy SMS requests without a SID are not deduplicated by their text', async t => {
  const f = await fixture(t);
  await Promise.all([f.post(), f.post()]);
  await f.app.locals.waitForIdle(); assertDelivered(f, 2);
});

test('SmsSid compatibility shares the same deduplication claim as MessageSid', async t => {
  const f = await fixture(t);
  await f.post({ MessageSid: 'SM-alias' }); await f.app.locals.waitForIdle();
  await f.post({ SmsSid: 'SM-alias' }); await f.app.locals.waitForIdle();
  assertDelivered(f);
});

test('SID claims last 24 hours and are pruned with old sessions', async t => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const f = await fixture(t);
  await f.post({ MessageSid: 'SM-expiration' }); await f.app.locals.waitForIdle();
  clock += 24 * 3600000 - 1;
  f.app.locals.pruneSessions();
  await f.post({ MessageSid: 'SM-expiration' }); await f.app.locals.waitForIdle(); assertDelivered(f);
  clock += 2;
  f.app.locals.pruneSessions();
  await f.post({ MessageSid: 'SM-expiration' }); await f.app.locals.waitForIdle(); assertDelivered(f, 2);
});

test('pruning never removes an in-flight SMS claim even when its retention time elapses', async t => {
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { aiGate: gate });
  try {
    await f.post({ MessageSid: 'SM-inflight' });
    clock += 24 * 3600000 + 1; f.app.locals.pruneSessions();
    await f.post({ MessageSid: 'SM-inflight' }); assert.equal(f.count('AI'), 1);
  } finally { release(); }
  await f.app.locals.waitForIdle(); assertDelivered(f);
});

const UNCERTAIN_APARTMENTS = [
  ['different slash apartment', DEFAULT_BODY, { flat: '99' }],
  ['omitted slash apartment', DEFAULT_BODY, { flat: '' }],
  ['invented apartment matching an unrelated fault number', 'Chorzów Kalidego 87, temperatura grzejnika 99 stopni.', { flat: '99' }],
  ['different m. apartment', 'Chorzów Kalidego 87 m. 18, zapowietrzony grzejnik.', { flat: '99' }],
  ['different flat apartment', 'Chorzów Kalidego 87 flat 18, radiator fault.', { flat: '99' }],
  ['different apartment label', 'Chorzów Kalidego 87 apartment 18, radiator fault.', { flat: '99' }],
  ['building confused with the apartment', DEFAULT_BODY, { number: '18' }],
  ['invented apartment despite explicit absence', 'Chorzów Kalidego 87, bez mieszkania, zapowietrzony grzejnik.', { flat: '18' }],
  ['lost apartment letter', 'Chorzów Kalidego 87/4a, zapowietrzony grzejnik.', { flat: '4' }],
  ['description preposition is not an apartment suffix', 'Chorzów Kalidego 87/18 z klatki schodowej leci woda.', { flat: '18z' }],
];

for (const [name, body, data] of UNCERTAIN_APARTMENTS) test(`SMS apartment validation logs for review without dispatch: ${name}`, async t => {
  const f = await fixture(t, { data });
  await f.post({ MessageSid: `SM-uncertain-${name}`, Body: body }); await f.app.locals.waitForIdle();
  assert.equal(f.topic(20).length, 0);
  assert.equal(f.topic(10).length, 1);
  const text = f.topic(10)[0].payload.text;
  assert.match(text, /Obsługiwany: NIEUSTALONE(?:\n|$)/);
  assert.match(text, /Niepewność:/);
  assert.ok(text.includes(`Oryginalny SMS: ${body}`));
});

const CONFIRMED_APARTMENTS = [
  ['slash apartment', DEFAULT_BODY, {}],
  ['m. apartment', 'Chorzów Kalidego 87 m. 18, zapowietrzony grzejnik.', {}],
  ['grammatical apartment label', 'Chorzów Kalidego 87, mieszkania numer 18, zapowietrzony grzejnik.', {}],
  ['flat label', 'Chorzów Kalidego 87 flat 18, radiator fault.', {}],
  ['lettered slash apartment', 'Chorzów Kalidego 87/4a, zapowietrzony grzejnik.', { flat: '4a' }],
  ['lettered m. apartment', 'Chorzów Kalidego 87 m. 4a, zapowietrzony grzejnik.', { flat: '4a' }],
  ['lettered building and apartment', 'Chorzów Główna 5a/4a, zapowietrzony grzejnik.', { street: 'Główna', number: '5a', flat: '4a' }],
  ['no apartment with unrelated slash in fault text', 'Chorzów Kalidego 87, ogrzewanie nie działa 24/7.', { flat: '' }],
  ['explicitly absent apartment', 'Chorzów Kalidego 87, bez mieszkania, zapowietrzony grzejnik.', { flat: '' }],
  ['spoken explicit separator przez', 'Chorzów Kalidego 87 przez 18, zapowietrzony grzejnik.', {}],
  ['spaced apartment suffix', 'Chorzów Kalidego 87/4 a, zapowietrzony grzejnik.', { flat: '4a' }],
  ['area unit in the fault text without an apartment', 'Chorzów Kalidego 87, zalanie na 2 m2.', { flat: '' }],
  ['description beginning with z after the apartment', 'Chorzów Kalidego 87/18 z klatki schodowej leci woda.', {}],
  ['description beginning with i after the apartment', 'Chorzów Kalidego 87/18 i grzejnik nie działa.', {}],
  ['description beginning with w after the apartment', 'Chorzów Kalidego 87/18 w łazience leci woda.', {}],
];

for (const [name, body, data] of CONFIRMED_APARTMENTS) test(`SMS apartment validation preserves a valid report: ${name}`, async t => {
  const f = await fixture(t, { data });
  await f.post({ MessageSid: `SM-confirmed-${name}`, Body: body }); await f.app.locals.waitForIdle();
  assertDelivered(f);
});
