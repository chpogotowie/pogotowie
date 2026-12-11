'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createApp } = require('../server');

const env = { BASE_URL: 'https://notification.test', TELEGRAM_CHAT_ID: 'test-chat', TELEGRAM_BOT_TOKEN: 'test-token',
  TELEGRAM_THREAD_ALL: '10', TELEGRAM_THREAD_WORKERS: '20', SMSAPI_TOKEN: 'test-token' };
const httpFailure = (status, data = {}, headers = {}) => Object.assign(new Error('provider response'), {
  code: 'ERR_BAD_RESPONSE', response: { status, data, headers },
});

async function fixture(t, respond = () => undefined, options = {}) {
  const calls = [], errors = [], sleeps = [], attempts = new Map();
  const http = { async post(url, body, config) {
    const kind = url === 'https://api.smsapi.pl/sms.do' ? 'sms'
      : url === 'https://api.telegram.org/bottest-token/sendMessage' ? body.message_thread_id === 20 ? 'workers' : 'log' : null;
    assert.ok(kind, `Unexpected external service: ${url}`);
    const key = `${kind}:${kind === 'sms' ? body.get('message') : body.text}`;
    const attempt = (attempts.get(key) || 0) + 1; attempts.set(key, attempt);
    const call = { kind, body, config, attempt }; calls.push(call);
    return await respond(call, calls) || (kind === 'sms'
      ? { data: { count: 1, list: [{ id: 'test-message', number: '48000000000', error: null, status: 'QUEUE' }] } }
      : { data: { ok: true } });
  } };
  const app = createApp({ env, http, logger: { error: message => errors.push(message) }, retryDelay: 0,
    sleep: options.sleep || (async ms => { sleeps.push(ms); }) });
  const candidate = { city: 'Chorzów', street: 'Teodora Kalidego', number: '87', company: 'SM BARBARA' };
  const original = { source: 'phone', language: 'pl', addressFormat: 'separate', city: 'Chorzów', street: 'Kalidego',
    number: '87', flat: '18', problem: options.originalProblem || 'Brak prądu.' };
  const session = { callerPhone: '+48000000000', language: 'pl', updatedAt: Date.now(), parsed: {
    data: { city: 'Chorzów', street: 'Kalidego', number: '87', flat: '18', problem: 'Brak prądu.' },
    candidates: [candidate], candidate, candidateIndex: 0, confirmed: false, issues: [], original,
  } };
  app.locals.sessions.set('CA-notifications', session);
  const server = createServer(app); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.locals.waitForIdle(); await new Promise(resolve => server.close(resolve)); });
  async function post(route, fields) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA-notifications', From: '+48000000000', ...fields }),
    });
    assert.equal(response.status, route === '/voice/status' ? 204 : 200);
    return response.text();
  }
  return { app, calls, errors, sleeps, session, post,
    count: kind => calls.filter(call => call.kind === kind).length,
    submit: async () => { await post('/voice/potwierdz', { Digits: '1' }); await app.locals.waitForIdle(); } };
}

test('real SMSAPI count/list success confirms an accepted message ID', async t => {
  for (const data of [{ count: 1, list: [{ id: 'test', error: null }] }, { count: '1', list: [{ id: 'test', error: null, status: 'QUEUE' }] }]) {
    const f = await fixture(t, call => call.kind === 'sms' ? { data } : undefined);
    await f.submit(); assert.equal(f.session.notificationFailed, false); assert.deepEqual(f.errors, []);
    assert.equal(f.count('sms'), 1); assert.equal(f.count('workers'), 1); assert.equal(f.count('log'), 1);
  }
});

test('empty or unsupported SMSAPI success bodies are uncertain and are not resubmitted', async t => {
  for (const data of [{}, { count: 0, list: [] }, { ok: true }, { count: 1, list: [{ error: null }] }]) {
    const f = await fixture(t, call => call.kind === 'sms' ? { data } : undefined);
    await f.submit(); assert.equal(f.session.notificationFailed, true); assert.equal(f.session.notificationUncertain, true);
    assert.equal(f.count('sms'), 1); assert.ok(f.errors.some(message => message.includes('SMSAPI_INVALID_RESPONSE')));
    assert.equal(f.count('workers'), 1); assert.equal(f.count('log'), 1);
  }
});

for (const [label, data, code] of [
  ['HTTP 200 JSON error', { error: 13, message: 'private phone/token must not be logged' }, '13'],
  ['nested recipient error', { count: 0, list: [{ error: 101 }] }, '101'],
  ['text ERROR response', 'ERROR:102', '102'],
  ['JSON returned as text', '{"error":13,"message":"No correct phone numbers"}', '13'],
]) test(`SMSAPI ${label} fails without blocking Telegram or retrying permanent errors`, async t => {
  const f = await fixture(t, call => call.kind === 'sms' ? { data } : undefined);
  await f.submit(); assert.equal(f.session.notificationFailed, true);
  assert.equal(f.count('sms'), 1); assert.equal(f.count('workers'), 1); assert.equal(f.count('log'), 1);
  assert.ok(f.errors.some(message => message.includes(`SMSAPI_${code}`)));
  assert.ok(f.errors.every(message => !message.includes('private phone/token')));
});

test('documented failed-submission codes 200/202 retry the SMS at most three times', async t => {
  const f = await fixture(t, call => call.kind === 'sms' && call.attempt < 3
    ? { data: { error: call.attempt === 1 ? 200 : 202, message: 'not submitted' } } : undefined);
  await f.submit(); assert.equal(f.count('sms'), 3); assert.equal(f.session.notificationFailed, false);
  assert.equal(f.count('log'), 1); assert.equal(f.count('workers'), 1); assert.equal(f.sleeps.length, 2);
});

test('SMS explicit rate-limit/service failures retry independently from both Telegram topics', async t => {
  const f = await fixture(t, call => { if (call.kind === 'sms' && call.attempt < 3) throw httpFailure(call.attempt === 1 ? 429 : 503); });
  await f.submit(); assert.equal(f.count('sms'), 3); assert.equal(f.session.notificationFailed, false);
  assert.equal(f.count('log'), 1); assert.equal(f.count('workers'), 1);
});

for (const [label, failure] of [
  ['network timeout', () => Object.assign(new Error('POST response lost'), { code: 'ECONNABORTED' })],
  ['proxy timeout', () => httpFailure(504)],
]) test(`SMS ${label} is uncertain and is never blindly resubmitted`, async t => {
  const f = await fixture(t, call => { if (call.kind === 'sms') throw failure(); });
  await f.submit(); assert.equal(f.count('sms'), 1);
  assert.equal(f.session.notificationFailed, true); assert.equal(f.session.notificationUncertain, true);
  assert.equal(f.count('workers'), 1); assert.equal(f.count('log'), 1);
});

test('a partially accepted SMS response is not retried even when another result has code 202', async t => {
  const f = await fixture(t, call => call.kind === 'sms'
    ? { data: { count: 1, error: 202, list: [{ id: 'already-accepted', error: null }, { error: 202 }] } } : undefined);
  await f.submit(); assert.equal(f.count('sms'), 1); assert.equal(f.session.notificationFailed, true);
  assert.equal(f.session.notificationUncertain, true);
});

test('workers recover from transient 503 without resending the successful log or SMS', async t => {
  const f = await fixture(t, call => { if (call.kind === 'workers' && call.attempt < 3) throw httpFailure(503); });
  await f.submit(); assert.equal(f.count('workers'), 3); assert.equal(f.count('log'), 1); assert.equal(f.count('sms'), 1);
  assert.equal(f.session.notificationFailed, false);
});

test('Telegram JSON rate limit honors retry_after using the injected wait', async t => {
  const f = await fixture(t, call => call.kind === 'workers' && call.attempt === 1
    ? { data: { ok: false, error_code: 429, parameters: { retry_after: 2 } } } : undefined);
  await f.submit(); assert.equal(f.count('workers'), 2); assert.deepEqual(f.sleeps, [2000]);
  assert.equal(f.session.notificationFailed, false);
});

test('Telegram network timeout retries but permanent 400 rejection does not', async t => {
  for (const transient of [true, false]) {
    const f = await fixture(t, call => {
      if (call.kind === 'workers' && call.attempt === 1) throw transient
        ? Object.assign(new Error('connection lost'), { code: 'ETIMEDOUT' }) : httpFailure(400);
    });
    await f.submit(); assert.equal(f.count('workers'), transient ? 2 : 1);
    assert.equal(f.session.notificationFailed, !transient);
  }
});

test('three exhausted worker attempts cannot start another retry budget on status/confirmation callbacks', async t => {
  const f = await fixture(t, call => { if (call.kind === 'workers') throw httpFailure(503); });
  await f.submit(); assert.equal(f.count('workers'), 3); assert.equal(f.session.notificationFailed, true);
  await f.post('/voice/status', { CallStatus: 'completed' }); await f.post('/voice/potwierdz', { Digits: '1' });
  await f.app.locals.waitForIdle(); assert.equal(f.count('workers'), 3);
  assert.equal(f.count('log'), 1); assert.equal(f.count('sms'), 1);
});

test('long Telegram report retries only its failed part, retaining every original character', async t => {
  const original = 'A'.repeat(3600) + 'B'.repeat(3600) + 'C'.repeat(1800);
  let failedPart; const distinctWorkerParts = new Set();
  const f = await fixture(t, call => {
    if (call.kind === 'workers') distinctWorkerParts.add(call.body.text);
    if (call.kind === 'workers' && distinctWorkerParts.size === 2 && !failedPart) {
      failedPart = call.body.text; throw httpFailure(503);
    }
  }, { originalProblem: original });
  await f.submit();
  const workerParts = f.calls.filter(call => call.kind === 'workers');
  const logParts = f.calls.filter(call => call.kind === 'log');
  assert.equal(logParts.length, 3); assert.equal(workerParts.length, 4);
  assert.equal(workerParts.filter(call => call.body.text === failedPart).length, 2);
  assert.equal(workerParts.filter(call => call.body.text === logParts[0].body.text).length, 1);
  assert.ok(logParts.map(call => call.body.text).join('').includes(original));
  assert.equal(f.count('sms'), 1); assert.equal(f.session.notificationFailed, false);
});

test('a rate limit beyond the bounded retry window is recorded without an unbounded wait', async t => {
  const f = await fixture(t, call => call.kind === 'workers'
    ? { data: { ok: false, error_code: 429, parameters: { retry_after: 60 } } } : undefined);
  await f.submit(); assert.equal(f.count('workers'), 1); assert.deepEqual(f.sleeps, []);
  assert.equal(f.session.notificationFailed, true);
});
