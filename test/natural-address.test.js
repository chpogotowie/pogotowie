'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createApp } = require('../server');
const { loadAddresses, findCandidates, splitStreet } = require('../address');

const addresses = loadAddresses();
const CASES = [
  { city: 'w Rudzie Śląskiej', street: 'Warsztatowa', number: '4b', flat: '10', expectedCity: 'Ruda Śląska', expectedStreet: 'Warsztatowa', company: 'SDSM' },
  { city: 'Chorzów', street: 'jedenastego Listopada', number: '64', flat: '5', expectedCity: 'Chorzów', expectedStreet: '11 Listopada', company: 'SM BARBARA' },
  { city: 'Chorzów', street: 'trzeciego Maja', number: '154', flat: '5', expectedCity: 'Chorzów', expectedStreet: '3 Maja', company: 'SDSM' },
  { city: 'Świętochłowice', street: 'pierwszego Maja', number: '5', flat: '5', expectedCity: 'Świętochłowice', expectedStreet: '1 Maja', company: 'ADM 1 WSPOLNOTY' },
];

test('natural Polish city and spoken dates propose real stored addresses for confirmation', () => {
  for (const data of CASES) {
    const hits = findCandidates(data, addresses);
    assert.ok(hits.length, JSON.stringify(data));
    assert.ok(hits.every(hit => hit.approximate), 'spoken aliases must not become literal SMS matches');
    assert.ok(hits.every(hit => hit.city === data.expectedCity && hit.street === data.expectedStreet && hit.number === data.number));
    assert.ok(hits.some(hit => hit.company === data.company));
  }
  for (const city of ['Rudzie Śląskiej', 'w Rudzie Slaskiej.', 'we Rudzie Śląskiej,'])
    assert.ok(findCandidates({ city, street: 'Radoszowska', number: '139c' }, addresses).some(hit => hit.company === 'SDSM'), city);
});

test('spoken-date matching never removes or changes the numeric part of a street', () => {
  const listed = ['1 Maja', '3 Maja', '11 Listopada'].map(street => ({ city: 'Chorzów', street, number: '5', company: street }));
  for (const [spoken, expected] of [['pierwszego Maja', '1 Maja'], ['trzeciego Maja', '3 Maja'], ['jedenastego Listopada', '11 Listopada']]) {
    assert.deepEqual(findCandidates({ city: 'Chorzów', street: spoken, number: '5' }, listed).map(hit => hit.street), [expected]);
    assert.equal(findCandidates({ city: 'Chorzów', street: spoken, number: '11' }, listed).length, 0, 'street date cannot become the building');
    assert.equal(findCandidates({ city: 'Chorzów', street: spoken, number: '5' }, listed.filter(hit => hit.street !== expected)).length, 0, 'an absent date is not a neighboring date');
  }
  assert.equal(findCandidates({ city: 'Chorzów', street: 'drugiego Maja', number: '5' }, listed).length, 0);
});

test('an existing word street name wins before any spoken-date fallback', () => {
  const listed = ['Pierwszego Maja', '1 Maja'].map(street => ({ city: 'Chorzów', street, number: '5', company: street }));
  assert.deepEqual(findCandidates({ city: 'Chorzów', street: 'Pierwszego Maja', number: '5' }, listed).map(hit => hit.street), ['Pierwszego Maja']);
});

test('Ruda locative alias does not identify a different or incomplete city', () => {
  const listed = [{ city: 'Ruda Śląska', street: 'Warsztatowa', number: '4b', company: 'TEST' }];
  for (const city of ['Nowa Ruda', 'w Nowej Rudzie', 'Rudzie', 'Śląskiej', 'Rudzie Raciborskiej'])
    assert.equal(findCandidates({ city, street: 'Warsztatowa', number: '4b' }, listed).length, 0, city);
});

test('combined legacy transcripts retain building/apartment while offering a spoken date street', () => {
  const split = splitStreet('jedenastego Listopada 64, mieszkanie 5.');
  assert.deepEqual(split, { street: 'jedenastego Listopada', number: '64', flat: '5' });
  const hits = findCandidates({ city: 'Chorzów', ...split }, addresses);
  assert.ok(hits.some(hit => hit.street === '11 Listopada' && hit.company === 'SM BARBARA'));
});

async function fixture(t) {
  const calls = [];
  const http = { async post(url, body) {
    calls.push({ url, body });
    if (url === 'https://api.openai.com/v1/chat/completions') {
      const input = JSON.parse(body.messages[1].content);
      // The model's guessed address must not replace any caller-provided field.
      const data = input.source === 'sms'
        ? { city: 'Chorzów', street: 'jedenastego Listopada', number: '64', flat: '5', problem: 'Brak prądu.' }
        : { city: 'Zmyślone miasto', street: 'Zmyślona ulica', number: '9999', flat: '9999', problem: input.problem };
      return { data: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }] } };
    }
    if (url === 'https://api.telegram.org/botfake-natural-token/sendMessage') return { data: { ok: true } };
    if (url === 'https://api.smsapi.pl/sms.do') return { data: { count: 1, list: [{ id: 'fake-sms-id', error: null }] } };
    throw new Error('Unexpected external request in isolated test');
  } };
  const app = createApp({ http, addresses, logger: { error() {} }, env: {
    BASE_URL: 'https://natural-address.example.test', OPENAI_API_KEY: 'fake-key', SMSAPI_TOKEN: 'fake-key',
    TELEGRAM_BOT_TOKEN: 'fake-natural-token', TELEGRAM_CHAT_ID: 'fake-chat', TELEGRAM_THREAD_ALL: '10', TELEGRAM_THREAD_WORKERS: '20',
  } });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.locals.waitForIdle(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function post(route, fields, sid) {
    const response = await fetch(origin + route, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: sid, From: '+48000000009', ...fields }) });
    assert.equal(response.status, 200, route);
    return response.text();
  }
  return { app, post, telegram: () => calls.filter(call => call.url.includes('api.telegram.org')) };
}

test('complete separate phone flow requires explicit confirmation before naturally spoken addresses reach workers', async t => {
  const f = await fixture(t);
  for (const [index, data] of CASES.entries()) {
    const sid = `CA-natural-${index}`, before = f.telegram().length;
    await f.post('/voice/language', { Digits: '1' }, sid);
    await f.post('/voice/awaria', {}, sid);
    await f.post('/voice/krok2', { SpeechResult: data.city }, sid);
    await f.post('/voice/ulica', { SpeechResult: data.street }, sid);
    await f.post('/voice/numer-budynku', { SpeechResult: data.number }, sid);
    await f.post('/voice/numer-mieszkania', { SpeechResult: data.flat }, sid);
    await f.post('/voice/krok4', { SpeechResult: 'Brak prądu.' }, sid);
    const confirmation = await f.post('/voice/przetworz', {}, sid);
    assert.match(confirmation, /podobny adres|Pasuje kilka adresów/);
    assert.ok(confirmation.includes(data.expectedStreet));
    assert.equal(f.telegram().length, before);
    await f.post('/voice/potwierdz', { Digits: '1' }, sid);
    await f.app.locals.waitForIdle();
    const sent = f.telegram().slice(before);
    assert.equal(sent.filter(call => call.body.message_thread_id === 20).length, 1);
    assert.equal(sent.filter(call => call.body.message_thread_id === 10).length, 1);
    assert.ok(sent.every(call => call.body.text.includes(`Adres: ${data.expectedCity} ul. ${data.expectedStreet} ${data.number} / ${data.flat}`)));
    assert.ok(sent.every(call => /Obsługiwany: TAK(?:\n|$)/.test(call.body.text)));
  }
});

test('spoken date in an SMS remains unconfirmed and is not silently assigned to workers', async t => {
  const f = await fixture(t);
  await f.post('/sms', { Body: 'Chorzów, jedenastego Listopada 64/5. Brak prądu.' }, 'SM-natural');
  await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1);
  assert.equal(f.telegram()[0].body.message_thread_id, 10);
  assert.match(f.telegram()[0].body.text, /Obsługiwany: NIEUSTALONE(?:\n|$)/);
});
