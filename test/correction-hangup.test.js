'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createApp } = require('../server');

async function fixture(t) {
  const sent = [];
  const menuLogs = [];
  const http = { async post(url, body) {
    if (url.includes('openai.com')) return { data: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      city: 'Chorzów', street: 'Kalidego', number: '87', flat: '18', problem: 'Brak ogrzewania.',
    }) } }] } };
    if (url.includes('api.telegram.org')) { sent.push(body); return { data: { ok: true } }; }
    if (url.includes('smsapi.pl')) return { data: { count: 1, list: [{ id: 'fake-id' }] } };
    throw new Error('Unexpected service');
  } };
  const app = createApp({ http, logger: { error() {}, info(line) { menuLogs.push(line); } }, env: {
    BASE_URL: 'https://bot.example.test', TELEGRAM_BOT_TOKEN: 'fake-token', TELEGRAM_CHAT_ID: 'fake-chat',
    TELEGRAM_THREAD_ALL: '10', TELEGRAM_THREAD_WORKERS: '20', SMSAPI_TOKEN: 'fake-token', OPENAI_API_KEY: 'fake-token',
  } });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.locals.waitForIdle(); await new Promise(resolve => server.close(resolve)); });
  async function post(route, fields = {}) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: 'CA-correction', From: '+48000000009', ...fields }),
    });
    assert.ok(response.ok); return response.text();
  }
  for (const [route, fields] of [
    ['/voice/language', { Digits: '1' }], ['/voice/awaria', {}],
    ['/voice/krok2', { SpeechResult: 'Chorzów' }], ['/voice/ulica', { SpeechResult: 'Kalidego' }],
    ['/voice/numer-budynku', { SpeechResult: '87' }], ['/voice/numer-mieszkania', { SpeechResult: '18' }],
    ['/voice/krok4', { SpeechResult: 'Brak ogrzewania.' }], ['/voice/przetworz', {}],
    ['/voice/potwierdz', { Digits: '2' }], ['/voice/awaria', {}],
  ]) await post(route, fields);
  assert.equal(sent.length, 0);
  return { app, sent, post, menuLogs };
}

for (const stage of ['city', 'street', 'number', 'flat']) test(`hangup during address correction preserves the replacement through ${stage}`, async t => {
  const f = await fixture(t);
  const steps = [
    ['city', '/voice/krok2', 'Ruda Śląska.'], ['street', '/voice/ulica', 'Warsztatowa'],
    ['number', '/voice/numer-budynku', '4 b.'], ['flat', '/voice/numer-mieszkania', 'Brak.'],
  ];
  for (const [field, route, value] of steps) {
    await f.post(route, { SpeechResult: value });
    if (field === stage) break;
  }
  await f.post('/voice/status', { CallStatus: 'completed' });
  await f.app.locals.waitForIdle();
  assert.equal(f.sent.length, 1);
  const message = f.sent[0];
  assert.equal(message.message_thread_id, 10);
  assert.match(message.text, /Obsługiwany: NIEUSTALONE(?:\n|$)/);
  assert.match(message.text, /Oryginalne miasto: Ruda Śląska\./);
  assert.doesNotMatch(message.text, /Kalidego|Chorzów|87/);
  assert.match(message.text, /Telefon: \+48000000009/);
  if (stage !== 'city') assert.match(message.text, /Oryginalna ulica: Warsztatowa/);
  if (['number', 'flat'].includes(stage)) assert.match(message.text, /Oryginalny numer budynku: 4 b\./);
  if (stage === 'flat') {
    assert.match(message.text, /Oryginalny numer mieszkania: Brak\./);
    assert.match(message.text, /Adres: Ruda Śląska ul\. Warsztatowa 4b(?:\n|$)/);
  }
  await f.post('/voice/status', { CallStatus: 'completed' }); await f.app.locals.waitForIdle();
  assert.equal(f.sent.length, 1);
});

test('menu diagnostics distinguish report, silence and invalid input without recording private call data', async t => {
  const f = await fixture(t);
  await f.post('/voice');
  await f.post('/voice/menu', { Digits: '1' });
  await f.post('/voice/menu');
  await f.post('/voice/menu', { Digits: '8' });
  const log = f.menuLogs.join('\n');
  assert.match(log, /call_started call=[a-f0-9]{12}/);
  assert.match(log, /service_menu call=[a-f0-9]{12} choice=report/);
  assert.match(log, /service_menu call=[a-f0-9]{12} choice=empty/);
  assert.match(log, /service_menu call=[a-f0-9]{12} choice=invalid/);
  assert.equal(new Set([...log.matchAll(/call=([a-f0-9]{12})/g)].map(match => match[1])).size, 1);
  assert.doesNotMatch(log, /CA-correction|48000000009|Kalidego|Chorzów|Brak ogrzewania/);
  assert.equal(f.sent.length, 0);
});
