'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { createApp } = require('../server');
const { loadAddresses, findCandidates, splitStreet, parseLine } = require('../address');
const { extractData } = require('../ai');

const addresses = loadAddresses();
const env = {
  BASE_URL: 'https://bot.example.test', TELEGRAM_BOT_TOKEN: 'fake-test-token', TELEGRAM_CHAT_ID: 'fake-chat',
  TELEGRAM_THREAD_ALL: '10', TELEGRAM_THREAD_WORKERS: '20', OPENAI_API_KEY: 'fake-key', SMSAPI_TOKEN: 'fake-key',
  FORWARD_TO: '+48000000001', CONSULTANT_PHONE: '+48000000002', EXCLUDED_NUMBERS: '+48000000003',
};
function fakeHttp(options = {}) {
  const calls = [];
  return { calls, async post(url, body, config) {
    calls.push({ url, body, config });
    if (url === 'https://api.openai.com/v1/chat/completions') {
      if (options.aiError) throw Object.assign(new Error('not exposed'), { code: 'TEST_AI_ERROR' });
      if (options.aiGate) await options.aiGate;
      const input = JSON.parse(body.messages[1].content);
      const literal = splitStreet(input.street || '');
      const proposed = typeof options.data === 'function' ? options.data(input) : options.data;
      const data = proposed || { city: input.city || '', street: literal?.street || '', number: literal?.number || '',
        flat: literal?.flat || '', problem: input.language === 'en' ? 'Woda cieknie z rury.' : input.problem || '' };
      return { data: { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }] } };
    }
    if (url === 'https://api.smsapi.pl/sms.do') {
      if (options.smsError) throw new Error('fake sms unavailable');
      return { data: { count: 1, list: [{ id: 'fake-sms-id', error: null }] } };
    }
    if (url === 'https://api.telegram.org/botfake-test-token/sendMessage') return { data: { ok: true } };
    throw new Error(`UNEXPECTED SERVICE: ${url}`);
  } };
}
async function fixture(t, options = {}) {
  const http = fakeHttp(options);
  const app = createApp({ env, http, addresses: options.addresses || addresses, logger: { error() {} } });
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.locals.waitForIdle(); await new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function post(route, fields = {}, sid = 'CA-test') {
    const r = await fetch(origin + route, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ CallSid: sid, From: '+48000000009', ...fields }) });
    assert.ok(r.ok, `${route}: ${r.status}`);
    return r.text();
  }
  return { app, http, post, origin, telegram: () => http.calls.filter(c => c.url.includes('api.telegram.org')) };
}
async function collect(f, { sid = 'CA-test', language = '2', city = 'Chorzów', street = 'Stabika 9/13', problem = 'Water is leaking from a pipe.', phone = '+48000000009' } = {}) {
  await f.post('/voice', { From: phone }, sid);
  await f.post('/voice/language', { Digits: language }, sid);
  await f.post('/voice/menu', { Digits: '1' }, sid);
  await f.post('/voice/awaria', {}, sid);
  await f.post('/voice/krok2', { SpeechResult: city }, sid);
  await f.post('/voice/krok3', { SpeechResult: street }, sid);
  await f.post('/voice/krok4', { SpeechResult: problem }, sid);
  return f.post('/voice/przetworz', {}, sid);
}
async function collectSeparate(f, { sid = 'CA-separate', language = '1', city = 'Chorzów', street = 'Kalidego',
  number = '87', flat = '18', problem = 'Zapowietrzony grzejnik.', phone = '+48000000009', stopAfter } = {}) {
  const steps = [];
  for (const [route, fields] of [
    ['/voice', { From: phone }], ['/voice/language', { Digits: language }], ['/voice/menu', { Digits: '1' }],
    ['/voice/awaria', {}], ['/voice/krok2', { SpeechResult: city }], ['/voice/ulica', { SpeechResult: street }],
    ['/voice/numer-budynku', { SpeechResult: number }], ['/voice/numer-mieszkania', { SpeechResult: flat }],
    ['/voice/krok4', { SpeechResult: problem }], ['/voice/przetworz', {}],
  ]) {
    const xml = await f.post(route, fields, sid);
    steps.push({ route, xml });
    if (route === stopAfter) break;
  }
  return { xml: steps.at(-1).xml, steps };
}
function assertLanguage(xml, language) {
  const tags = [...xml.matchAll(/<(Say|Gather)\b[^>]*>/g)].map(m => m[0]);
  assert.ok(tags.length);
  for (const tag of tags) if (tag.startsWith('<Say') || tag.includes('input="speech"')) assert.ok(tag.includes(`language="${language}"`), tag);
}
function assertRouting(f, served, workerCount, companies = []) {
  const logs = f.telegram().filter(call => call.body.message_thread_id === 10);
  const workers = f.telegram().filter(call => call.body.message_thread_id === 20);
  assert.equal(logs.length, 1, 'each finalized report must reach the logs topic');
  assert.equal(workers.length, workerCount, 'workers are selected by service coverage, not company row count');
  for (const call of [...logs, ...workers]) {
    assert.match(call.body.text, new RegExp(`Obsługiwany: ${served}(?:\\n|$)`));
    for (const company of companies) assert.ok(call.body.text.includes(company), `missing company information: ${company}`);
  }
  return logs[0].body.text;
}

test('language menu uses DTMF, exactly the requested two languages and empty-result callback', async t => {
  const f = await fixture(t), xml = await f.post('/voice');
  assert.match(xml, /input="dtmf"/); assert.match(xml, /numDigits="1"/);
  assert.match(xml, /actionOnEmptyResult="true"/); assert.match(xml, /finishOnKey=""/);
  assert.match(xml, /Aby rozmawiać po polsku, naciśnij 1\./); assert.match(xml, /For English, press 2\./);
  assert.doesNotMatch(xml, /uk-UA|ukrai/);
});
for (const [digit, language] of [['1', 'pl-PL'], ['2', 'en-US']]) test(`selection ${digit} sets ${language}`, async t => {
  const f = await fixture(t); await f.post('/voice');
  assertLanguage(await f.post('/voice/language', { Digits: digit }), language);
  assertLanguage(await f.post('/voice/awaria'), language);
});
for (const digits of [['9', '8'], ['', ''], ['*', '#'], ['9', ''], ['', '9']]) test(`invalid/empty choices ${JSON.stringify(digits)} repeat once then Polish`, async t => {
  const f = await fixture(t); await f.post('/voice');
  assert.match(await f.post('/voice/language', { Digits: digits[0] }), /For English, press 2/);
  const xml = await f.post('/voice/language', { Digits: digits[1] });
  assertLanguage(xml, 'pl-PL'); assert.doesNotMatch(xml, /For English/);
});
test('valid English choice on second attempt and later menus retain language', async t => {
  const f = await fixture(t); await f.post('/voice'); await f.post('/voice/language', { Digits: '7' });
  assertLanguage(await f.post('/voice/language', { Digits: '2' }), 'en-US');
  assertLanguage(await f.post('/voice'), 'en-US');
  assertLanguage(await f.post('/voice/menu', { Digits: '' }), 'en-US');
  assertLanguage(await f.post('/voice/language', { Digits: '1' }), 'en-US');
});
for (const digit of ['1', '2']) test(`entire call speaks/recognizes chosen language ${digit}, preserving caller and apartment`, async t => {
  const f = await fixture(t), lang = digit === '1' ? 'pl-PL' : 'en-US';
  await f.post('/voice'); assertLanguage(await f.post('/voice/language', { Digits: digit }), lang);
  assertLanguage(await f.post('/voice/awaria'), lang);
  assertLanguage(await f.post('/voice/krok2', { SpeechResult: 'Chorzów' }), lang);
  assertLanguage(await f.post('/voice/krok3', { SpeechResult: 'Stabika 9/13' }), lang);
  assertLanguage(await f.post('/voice/krok4', { SpeechResult: digit === '1' ? 'Woda cieknie z rury.' : 'Water is leaking from a pipe.' }), lang);
  const confirm = await f.post('/voice/przetworz'); assertLanguage(confirm, lang);
  assert.match(confirm, /Stabika/); assert.match(confirm, digit === '1' ? /mieszkanie 13/ : /apartment 13/);
  assert.equal(f.telegram().length, 0);
  assertLanguage(await f.post('/voice/potwierdz', { Digits: '1' }), lang);
  await f.app.locals.waitForIdle();
  const all = f.telegram().find(c => c.body.message_thread_id === 10).body.text;
  assert.match(all, /Nowe zgłoszenie \(tel\):/); assert.match(all, /Firma: SM BARBARA/);
  assert.match(all, /Telefon: \+48000000009/); assert.match(all, /Adres: Chorzów ul\. Księdza Antoniego Stabika 9 \/ 13/);
  assert.match(all, /Awaria: Woda cieknie z rury\./); assert.match(all, /Obsługiwany: TAK/);
  assert.equal(f.telegram().length, 2);
});
test('parallel Polish and English calls do not share language, address or phone', async t => {
  const f = await fixture(t);
  await Promise.all([collect(f, { sid: 'CA-pl', language: '1', phone: '+48000000004', street: 'Stabika 9', problem: 'Brak prądu.' }), collect(f, { sid: 'CA-en', language: '2', street: 'Stabika 9/13' })]);
  assertLanguage(await f.post('/voice/krok3', {}, 'CA-pl'), 'pl-PL');
  assertLanguage(await f.post('/voice/krok3', {}, 'CA-en'), 'en-US');
  assert.equal(f.app.locals.sessions.get('CA-pl').parsed.data.flat, '');
  assert.equal(f.app.locals.sessions.get('CA-en').parsed.data.flat, '13');
  assert.equal(f.app.locals.sessions.get('CA-pl').callerPhone, '+48000000004');
  assert.equal(f.app.locals.sessions.get('CA-en').callerPhone, '+48000000009');
  await Promise.all([f.post('/voice/potwierdz', { Digits: '1', From: '+48000000004' }, 'CA-pl'), f.post('/voice/potwierdz', { Digits: '1' }, 'CA-en')]);
  await f.app.locals.waitForIdle();
  assert.equal(f.telegram().filter(c => c.body.message_thread_id === 10).length, 2);
});
test('address parser separates building/flat and preserves numbered street names', () => {
  for (const [input, street, building, flat] of [
    ['Stabika 9/13', 'Stabika', '9', '13'], ['Stabika 9', 'Stabika', '9', ''],
    ['ul. 11 Listopada 64/5', '11 Listopada', '64', '5'], ['Testowa 4a/19', 'Testowa', '4a', '19'],
    ['Testowa 139a przez 13', 'Testowa', '139a', '13'], ['Testowa 139a 13', 'Testowa', '139a', '13'],
    ['Stabika 9 flat 13', 'Stabika', '9', '13'],
  ]) assert.deepEqual(splitStreet(input), { street, number: building, flat });
  assert.equal(splitStreet('Stabika 139a13'), null);
  assert.equal(parseLine('Ruda Śląska ul. Testowa 9', 'TEST').city, 'Ruda Śląska');
});
test('real address lists support full/short names, Polish letters, inflection and typo Sabika', () => {
  for (const [city, street] of [['Chorzów', 'Stabika'], ['Chorzow', 'Księdza Antoniego Stabika'], ['Chorzowie', 'Stabika'], ['Chorzów', 'Sabika']]) {
    const hits = findCandidates({ city, street, number: '9' }, addresses);
    assert.equal(hits.length, 1, JSON.stringify(hits)); assert.equal(hits[0].company, 'SM BARBARA');
  }
  assert.equal(findCandidates({ city: 'Chorzów', street: 'Stabika', number: '9999' }, addresses).length, 0);
});
test('typo is offered for explicit English confirmation, never assigned beforehand', async t => {
  const f = await fixture(t), xml = await collect(f, { street: 'Sabika 9/13' });
  assert.match(xml, /similar address/); assert.match(xml, /Stabika/); assertLanguage(xml, 'en-US');
  assert.equal(f.telegram().length, 0); assert.equal(f.app.locals.sessions.get('CA-test').parsed.confirmed, false);
  await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  assert.match(f.telegram()[0].body.text, /Firma: SM BARBARA/);
});
test('multiple candidates are queried one at a time, and only the selected company is assigned', async t => {
  const f = await fixture(t, { addresses: [
    { city: 'Chorzów', street: 'Stabika', number: '9', company: 'A' },
    { city: 'Chorzów', street: 'Slabika', number: '9', company: 'B' },
  ] });
  assert.match(await collect(f, { street: 'Sabika 9/13' }), /Several addresses/);
  assert.match(await f.post('/voice/potwierdz', { Digits: '2' }), /Slabika/);
  assert.equal(f.telegram().length, 0);
  await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  assert.match(f.telegram()[0].body.text, /Firma: B/);
});
for (const end of ['3', 'empty', 'hangup']) test(`unconfirmed address retained without company (${end})`, async t => {
  const f = await fixture(t); await collect(f, { street: 'Sabika 9/13' });
  if (end === 'empty') { await f.post('/voice/potwierdz'); await f.post('/voice/potwierdz'); }
  else if (end === 'hangup') await f.post('/voice/status', { CallStatus: 'completed' });
  else await f.post('/voice/potwierdz', { Digits: end });
  await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); const text = f.telegram()[0].body.text;
  assert.match(text, /Firma: NIEZNANA/); assert.match(text, /Obsługiwany: NIEUSTALONE/);
  assert.match(text, /Sabika 9\/13/); assert.match(text, /Niepewność:/);
});
test('correction retains English and caller phone; second failure saves uncertain report', async t => {
  const f = await fixture(t); await collect(f);
  assertLanguage(await f.post('/voice/potwierdz', { Digits: '2' }), 'en-US');
  assertLanguage(await f.post('/voice/awaria'), 'en-US');
  assert.equal(f.app.locals.sessions.get('CA-test').callerPhone, '+48000000009');
  await f.post('/voice/krok2', { SpeechResult: 'Chorzów' });
  await f.post('/voice/krok3', { SpeechResult: 'Stabika 9/13' });
  await f.post('/voice/krok4', { SpeechResult: 'Water is leaking from a pipe.' });
  await f.post('/voice/przetworz'); await f.post('/voice/potwierdz', { Digits: '2' });
  await f.app.locals.waitForIdle(); assert.match(f.telegram()[0].body.text, /Obsługiwany: NIEUSTALONE/);
});
test('speech silence repeats the same question without erasing city or changing language', async t => {
  const f = await fixture(t); await f.post('/voice/language', { Digits: '2' });
  await f.post('/voice/krok2', { SpeechResult: 'Chorzów' });
  const xml = await f.post('/voice/krok3'); assert.match(xml, /street, building number/); assertLanguage(xml, 'en-US');
  assert.equal(f.app.locals.sessions.get('CA-test').city, 'Chorzów');
});
test('confirmed known phone address is served even when two companies list it', async t => {
  const companies = ['ADM 1 WSPOLNOTY', 'PRYWATNY BUDENEK'];
  const f = await fixture(t, { addresses: companies.map(company => ({ city: 'Chorzów', street: 'Stabika', number: '9', company })) });
  await collect(f); await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'TAK', 1, companies);
});
test('unknown address remains unserved and notifications preserve the provided description', async t => {
  const f = await fixture(t); await collect(f, { language: '1', street: 'Nieznana 9999', problem: 'Brak prądu.' });
  assert.match(await f.post('/voice/potwierdz', { Digits: '1' }), /nie znajduje się w obszarze/);
  await f.app.locals.waitForIdle(); assert.equal(f.telegram().length, 1);
  assert.match(f.telegram()[0].body.text, /Obsługiwany: NIE\n/); assert.match(f.telegram()[0].body.text, /Awaria: Brak prądu\./);
});
test('duplicate confirmations and status callbacks do not send duplicate reports', async t => {
  const f = await fixture(t); await collect(f);
  await Promise.all([f.post('/voice/potwierdz', { Digits: '1' }), f.post('/voice/potwierdz', { Digits: '1' })]);
  await f.post('/voice/status', { CallStatus: 'completed' }); await f.app.locals.waitForIdle(); assert.equal(f.telegram().length, 2);
});
test('AI failure retains raw report with uncertainty, English prompts and no guessed company', async t => {
  const f = await fixture(t, { aiError: true }); assertLanguage(await collect(f), 'en-US');
  await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); assert.match(f.telegram()[0].body.text, /błąd odczytu lub tłumaczenia AI/);
  assert.match(f.telegram()[0].body.text, /Water is leaking from a pipe/); assert.match(f.telegram()[0].body.text, /Firma: NIEZNANA/);
});
test('AI request uses existing model/API with strict schema, validates refusal and preserves literal address', async () => {
  const http = fakeHttp({ data: { city: 'Made up', street: 'Translated street', number: '913', flat: '99', problem: 'Woda cieknie.' } });
  const data = await extractData(http, env, { source: 'phone', city: 'Chorzów', street: 'Sabika 9/13', problem: 'Water is leaking.', language: 'en' });
  assert.deepEqual(data, { city: 'Chorzów', street: 'Sabika', number: '9', flat: '13', problem: 'Woda cieknie.' });
  assert.equal(http.calls[0].body.model, 'gpt-4o-mini');
  assert.equal(http.calls[0].body.response_format.json_schema.strict, true);
  const noFlat = await extractData(http, env, { source: 'phone', city: 'Chorzów', street: 'Stabika 9', problem: '', language: 'en' });
  assert.equal(noFlat.flat, ''); assert.equal(noFlat.problem, '');
  for (const response of [
    { finish_reason: 'stop', message: { refusal: 'refused' } },
    { finish_reason: 'length', message: { content: '{}' } },
    { finish_reason: 'stop', message: { content: '{"city": 42}' } },
  ]) await assert.rejects(extractData({ post: async () => ({ data: { choices: [response] } }) }, env, {}));
});
test('excluded callers still forward and consultant busy callback works in English', async t => {
  const f = await fixture(t), xml = await f.post('/voice', { From: '+48000000003' });
  assert.match(xml, /<Dial>\+48000000001<\/Dial>/); assert.doesNotMatch(xml, /Gather/);
  await f.post('/voice/language', { Digits: '2' }, 'CA-consultant');
  assertLanguage(await f.post('/voice/menu', { Digits: '2' }, 'CA-consultant'), 'en-US');
  const busy = await f.post('/voice/po_polaczeniu', { DialCallStatus: 'busy' }, 'CA-consultant');
  assertLanguage(busy, 'en-US'); assert.match(busy, /voice\/awaria/);
  assert.match(await f.post('/voice/po_polaczeniu', { DialCallStatus: 'completed' }, 'CA-consultant'), /Hangup/);
  assert.equal(f.http.calls.length, 0);
});
test('SMS regression: Telegram topics, Polish fields, caller phone and SMSAPI acknowledgement', async t => {
  const f = await fixture(t, { data: { city: 'Chorzów', street: 'Stabika', number: '9', flat: '13', problem: 'Brak prądu.' } });
  assert.equal(await f.post('/sms', { Body: 'Chorzów Stabika 9/13, brak prądu.' }), '<Response></Response>');
  await f.app.locals.waitForIdle(); assert.equal(f.telegram().length, 2);
  assert.match(f.telegram()[0].body.text, /Nowe zgłoszenie \(SMS\)/); assert.match(f.telegram()[0].body.text, /Obsługiwany: TAK/);
  assert.equal(f.http.calls.find(c => c.url.includes('smsapi')).body.get('to'), '48000000009');
});
test('fuzzy SMS is retained for manual verification without assigning a company', async t => {
  const f = await fixture(t, { data: { city: 'Chorzów', street: 'Sabika', number: '9', flat: '13', problem: 'Brak prądu.' } });
  await f.post('/sms', { Body: 'Chorzów Sabika 9/13, brak prądu.' }); await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); assert.match(f.telegram()[0].body.text, /Obsługiwany: NIEUSTALONE/);
});
test('SMSAPI failure does not stop Telegram delivery', async t => {
  const f = await fixture(t, { smsError: true }); await collect(f);
  await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle(); assert.equal(f.telegram().length, 2);
});
test('health endpoint returns success without contacting external services', async t => {
  const f = await fixture(t), r = await fetch(f.origin + '/health'); assert.deepEqual(await r.json(), { ok: true }); assert.equal(f.http.calls.length, 0);
});

test('hangup during AI processing still saves report exactly once without guessing company', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, { aiGate: gate });
  await f.post('/voice/language', { Digits: '2' });
  await f.post('/voice/krok2', { SpeechResult: 'Chorzów' });
  await f.post('/voice/krok3', { SpeechResult: 'Sabika 9/13' });
  await f.post('/voice/krok4', { SpeechResult: 'Water is leaking.' });
  const response = f.post('/voice/przetworz');
  while (!f.http.calls.some(c => c.url.includes('openai.com'))) await new Promise(resolve => setImmediate(resolve));
  await f.post('/voice/status', { CallStatus: 'completed' }); release();
  assert.match(await response, /Hangup/); await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); assert.match(f.telegram()[0].body.text, /adres niepotwierdzony/);
});
test('hangup during address correction retains the original unconfirmed report', async t => {
  const f = await fixture(t); await collect(f); await f.post('/voice/potwierdz', { Digits: '2' });
  await f.post('/voice/status', { CallStatus: 'completed' }); await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); assert.match(f.telegram()[0].body.text, /Telefon: \+48000000009/);
  assert.match(f.telegram()[0].body.text, /Obsługiwany: NIEUSTALONE/);
});
test('partial report is retained when caller hangs up during collection', async t => {
  const f = await fixture(t); await f.post('/voice/language', { Digits: '2' });
  await f.post('/voice/krok2', { SpeechResult: 'Chorzów' });
  await f.post('/voice/status', { CallStatus: 'completed' }); await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); assert.match(f.telegram()[0].body.text, /niepełny adres/);
});
test('confirmed short/full street aliases in different companies are served', async t => {
  const f = await fixture(t, { addresses: [
    { city: 'Chorzów', street: 'Stabika', number: '9', company: 'ADM 1 WSPOLNOTY' },
    { city: 'Chorzów', street: 'Księdza Antoniego Stabika', number: '9', company: 'PRYWATNY BUDENEK' },
  ] });
  await collect(f); await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'TAK', 1, ['ADM 1 WSPOLNOTY', 'PRYWATNY BUDENEK']);
});

test('literal SMS for one known address in multiple company lists reaches workers', async t => {
  const companies = ['ADM 1 WSPOLNOTY', 'PRYWATNY BUDENEK'];
  const f = await fixture(t, {
    addresses: companies.map(company => ({ city: 'Chorzów', street: 'Stabika', number: '9', company })),
    data: { city: 'Chorzów', street: 'Stabika', number: '9', flat: '13', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Stabika 9/13, brak prądu.' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'TAK', 1, companies);
});

test('literal SMS with short/full aliases across company lists is one served address', async t => {
  const f = await fixture(t, {
    addresses: [
      { city: 'Chorzów', street: 'Stabika', number: '9', company: 'ADM 1 WSPOLNOTY' },
      { city: 'Chorzów', street: 'Księdza Antoniego Stabika', number: '9', company: 'PRYWATNY BUDENEK' },
    ],
    data: { city: 'Chorzów', street: 'Stabika', number: '9', flat: '', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Stabika 9, brak prądu.' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'TAK', 1, ['ADM 1 WSPOLNOTY', 'PRYWATNY BUDENEK']);
});

test('a complete literal SMS outside every address list remains NIE and is only logged', async t => {
  const f = await fixture(t, { data: { city: 'Chorzów', street: 'Nieznana', number: '9999', flat: '', problem: 'Brak prądu.' } });
  await f.post('/sms', { Body: 'Chorzów Nieznana 9999, brak prądu.' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'NIE', 0);
});

test('SMS with two physically different street candidates remains NIEUSTALONE', async t => {
  const f = await fixture(t, {
    addresses: [
      { city: 'Chorzów', street: 'Stabika', number: '9', company: 'ADM' },
      { city: 'Chorzów', street: 'Slabika', number: '9', company: 'PRYWATNY' },
    ],
    data: { city: 'Chorzów', street: 'Sabika', number: '9', flat: '', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Sabika 9, brak prądu.' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'NIEUSTALONE', 0);
});

for (const streets of [['1 Maja'], ['1 Maja', '3 Maja']]) test(`numeric street-name ambiguity is not hidden by company grouping: ${streets.join(' / ')}`, async t => {
  const f = await fixture(t, {
    addresses: streets.map((street, index) => ({ city: 'Chorzów', street, number: '5', company: `FIRMA-${index}` })),
    data: { city: 'Chorzów', street: 'Maja', number: '5', flat: '', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Maja 5, brak prądu.' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'NIEUSTALONE', 0);
});

test('an exact literal SMS address wins over an unrelated fuzzy street neighbor', async t => {
  const f = await fixture(t, {
    addresses: [
      { city: 'Chorzów', street: 'Polna', number: '1', company: 'FIRMA-POLNA' },
      { city: 'Chorzów', street: 'Wolna', number: '1', company: 'FIRMA-WOLNA' },
    ],
    data: { city: 'Chorzów', street: 'Polna', number: '1', flat: '', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Polna 1, brak prądu.' }); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['FIRMA-POLNA']);
  assert.doesNotMatch(text, /FIRMA-WOLNA/);
});

test('an exact stored SMS street wins over a different numbered street', async t => {
  const f = await fixture(t, {
    addresses: [
      { city: 'Chorzów', street: 'Maja', number: '5', company: 'FIRMA-MAJA' },
      { city: 'Chorzów', street: '1 Maja', number: '5', company: 'FIRMA-1-MAJA' },
    ],
    data: { city: 'Chorzów', street: 'Maja', number: '5', flat: '', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Maja 5, brak prądu.' }); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['FIRMA-MAJA']);
  assert.doesNotMatch(text, /FIRMA-1-MAJA/);
});

test('a short surname cannot merge two different full names into one served SMS address', async t => {
  const f = await fixture(t, {
    addresses: ['Mickiewicza', 'Adama Mickiewicza', 'Józefa Mickiewicza'].map((street, index) => ({ city: 'Chorzów', street, number: '9', company: `FIRMA-${index}` })),
    data: { city: 'Chorzów', street: 'Mickiewicza', number: '9', flat: '', problem: 'Brak prądu.' },
  });
  await f.post('/sms', { Body: 'Chorzów Mickiewicza 9, brak prądu.' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'NIEUSTALONE', 0);
});

test('hangup before confirming a multiply listed known address still stays NIEUSTALONE', async t => {
  const f = await fixture(t, { addresses: ['ADM', 'PRYWATNY'].map(company => ({ city: 'Chorzów', street: 'Stabika', number: '9', company })) });
  await collect(f); await f.post('/voice/status', { CallStatus: 'completed' }); await f.app.locals.waitForIdle();
  assertRouting(f, 'NIEUSTALONE', 0);
});
test('AI-corrected SMS street cannot assign company without confirmation', async t => {
  const f = await fixture(t, { data: { city: 'Chorzów', street: 'Stabika', number: '9', flat: '13', problem: 'Brak prądu.' } });
  await f.post('/sms', { Body: 'Chorzów Sabika 9/13, brak prądu.' }); await f.app.locals.waitForIdle();
  assert.equal(f.telegram().length, 1); assert.match(f.telegram()[0].body.text, /Firma: NIEZNANA/);
});
test('long reports are split into valid Telegram messages without truncating the original', async t => {
  const f = await fixture(t); const problem = 'Bardzo długi opis. '.repeat(400);
  await collect(f, { language: '1', problem });
  await f.post('/voice/potwierdz', { Digits: '3' }); await f.app.locals.waitForIdle();
  const parts = f.telegram().map(c => c.body.text);
  assert.ok(parts.length > 1); assert.ok(parts.every(text => Array.from(text).length <= 4000));
  assert.ok(parts.join('').includes(problem.trim()));
});
test('inflected Polish streets and city prepositions remain matchable and require confirmation', () => {
  const hits = findCandidates({ city: 'w Chorzowie', street: 'przy ulicy Gołębiej', number: '9' }, [
    { city: 'Chorzów', street: 'Gołębia', number: '9', company: 'TEST' },
  ]);
  assert.equal(hits.length, 1); assert.equal(hits[0].approximate, true);
});

const BARBARA_PHONE_CASES = [
  { name: 'inflected city and feminine street', city: 'w Chorzowie', spoken: 'przy ulicy Katowickiej 130', street: 'Katowicka', number: '130', flat: '' },
  { name: 'short inflected adjective', city: 'Chorzowie', spoken: 'Nowej 2', street: 'Nowa', number: '2', flat: '' },
  { name: 'numbered street and comma apartment', city: 'Chorzów.', spoken: '11 Listopada 47, mieszkanie 5.', street: '11 Listopada', number: '47', flat: '5' },
  { name: 'patron name and comma apartment', city: 'Chorzów', spoken: 'Stabika 9, mieszkanie 13.', street: 'Stabika', number: '9', flat: '13' },
  { name: 'lettered building and comma apartment', city: 'w Chorzowie', spoken: 'Głównej 5A, mieszkanie 13.', street: 'Główna', number: '5a', flat: '13' },
  { name: 'plain numbered street', city: 'Chorzów', spoken: '11 Listopada 64/5', street: '11 Listopada', number: '64', flat: '5' },
  { name: 'spoken building with digit apartment', city: 'Chorzów', spoken: 'Stabika dziewięć mieszkanie 13.', street: 'Stabika', number: '9', flat: '13' },
  { name: 'spoken building with short apartment label', city: 'Chorzów', spoken: 'Stabika dziewięć m. 13.', street: 'Stabika', number: '9', flat: '13' },
  { name: 'an existing feminine ia inflection remains supported', city: 'w Chorzowie', spoken: 'przy ulicy Gołębiej 3', street: 'Gołębia', number: '3', flat: '' },
];

for (const item of BARBARA_PHONE_CASES) test(`Barbara phone regression: ${item.name}`, async t => {
  const f = await fixture(t, { data: { city: 'Chorzów', street: item.street, number: item.number, flat: item.flat, problem: 'Brak prądu.' } });
  const xml = await collect(f, { language: '1', city: item.city, street: item.spoken, problem: 'Brak prądu.' });
  const parsed = f.app.locals.sessions.get('CA-test').parsed;
  assert.equal(parsed.data.number, item.number);
  assert.equal(parsed.data.flat, item.flat);
  assert.ok(parsed.candidates.some(candidate => candidate.company === 'SM BARBARA'));
  assert.match(xml, /Potwierdzić|potwierdzić/);
  await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['SM BARBARA']);
  assert.ok(text.includes(`${item.street} ${item.number}${item.flat ? ` / ${item.flat}` : ''}`)
    || item.street === 'Stabika' && text.includes(`Stabika ${item.number} / ${item.flat}`));
});

test('comma apartment parsing preserves numbered streets, building letters and explicit separators', () => {
  for (const [spoken, street, building, flat] of [
    ['Stabika 9, mieszkanie 13.', 'Stabika', '9', '13'],
    ['Stabika 9, 13', 'Stabika', '9', '13'],
    ['11 Listopada 47, mieszkanie 5.', '11 Listopada', '47', '5'],
    ['Testowa 4A, mieszkanie 19', 'Testowa', '4a', '19'],
    ['Testowa 4a/19', 'Testowa', '4a', '19'],
    ['Testowa 139a przez 13', 'Testowa', '139a', '13'],
  ]) assert.deepEqual(splitStreet(spoken), { street, number: building, flat });
  assert.equal(splitStreet('Testowa 139a13'), null);
  assert.equal(splitStreet('Stabika dziewięć mieszkanie 13.'), null);
  assert.equal(splitStreet('Stabika dziewięć m. 13.'), null);
});

test('a correct AI extraction is not overwritten with a comma apartment as the building number', async () => {
  const http = fakeHttp({ data: { city: 'Chorzów', street: '11 Listopada', number: '47', flat: '5', problem: 'Wyciek wody.' } });
  const parsed = await extractData(http, env, { source: 'phone', language: 'pl', city: 'Chorzów',
    street: '11 Listopada 47, mieszkanie 5.', problem: 'Wyciek wody.' });
  assert.deepEqual(parsed, { city: 'Chorzów', street: '11 Listopada', number: '47', flat: '5', problem: 'Wyciek wody.' });
});

test('all 155 stored Barbara rows remain serviceable through complete phone confirmation', async t => {
  const barbara = addresses.filter(address => address.company === 'SM BARBARA');
  assert.equal(barbara.length, 155);
  const expectedBySpeech = new Map(barbara.map(address => [`${address.street} ${address.number}`, address]));
  const f = await fixture(t, { data: input => {
    const expected = expectedBySpeech.get(input.street);
    assert.ok(expected, `unexpected test input: ${input.street}`);
    return { city: expected.city, street: expected.street, number: expected.number, flat: '', problem: 'Brak prądu.' };
  } });
  for (let index = 0; index < barbara.length; index++) {
    const address = barbara[index], before = f.telegram().length, sid = `CA-barbara-literal-${index}`;
    await collect(f, { sid, language: '1', city: address.city, street: `${address.street} ${address.number}`, problem: 'Brak prądu.' });
    await f.post('/voice/potwierdz', { Digits: '1' }, sid); await f.app.locals.waitForIdle();
    const sent = f.telegram().slice(before);
    assert.equal(sent.filter(call => call.body.message_thread_id === 20).length, 1, address.raw);
    assert.equal(sent.filter(call => call.body.message_thread_id === 10).length, 1, address.raw);
    assert.ok(sent.every(call => /Obsługiwany: TAK(?:\n|$)/.test(call.body.text) && /Firma: SM BARBARA(?:\n|$)/.test(call.body.text)), address.raw);
  }
});

test('47 Barbara addresses from 13 streets accept their verified Polish inflections after phone confirmation', async t => {
  const inflections = new Map([
    ['Antoniowska', 'Antoniowskiej'], ['Beskidzka', 'Beskidzkiej'], ['Cieszyńska', 'Cieszyńskiej'],
    ['Floriańska', 'Floriańskiej'], ['Katowicka', 'Katowickiej'], ['Krótka', 'Krótkiej'],
    ['Lipińska', 'Lipińskiej'], ['Nowa', 'Nowej'], ['Poleska', 'Poleskiej'],
    ['Pudlerska', 'Pudlerskiej'], ['Rozbarska', 'Rozbarskiej'], ['Sztygarska', 'Sztygarskiej'], ['Wiejska', 'Wiejskiej'],
  ]);
  const affected = addresses.filter(address => address.company === 'SM BARBARA' && inflections.has(address.street));
  assert.equal(affected.length, 47);
  const expectedBySpeech = new Map(affected.map(address => [`przy ulicy ${inflections.get(address.street)} ${address.number}`, address]));
  const f = await fixture(t, { data: input => {
    const expected = expectedBySpeech.get(input.street);
    assert.ok(expected, `unexpected test input: ${input.street}`);
    return { city: expected.city, street: expected.street, number: expected.number, flat: '', problem: 'Brak prądu.' };
  } });
  for (let index = 0; index < affected.length; index++) {
    const address = affected[index], before = f.telegram().length, sid = `CA-barbara-inflected-${index}`;
    await collect(f, { sid, language: '1', city: 'w Chorzowie', street: `przy ulicy ${inflections.get(address.street)} ${address.number}`, problem: 'Brak prądu.' });
    await f.post('/voice/potwierdz', { Digits: '1' }, sid); await f.app.locals.waitForIdle();
    const sent = f.telegram().slice(before);
    assert.equal(sent.filter(call => call.body.message_thread_id === 20).length, 1, address.raw);
    assert.ok(sent.every(call => /Obsługiwany: TAK(?:\n|$)/.test(call.body.text) && /Firma: SM BARBARA(?:\n|$)/.test(call.body.text)), address.raw);
  }
});

test('real Kalidego 87 mieszkania 18 phone report reaches Barbara workers despite malformed AI address fields', async t => {
  const f = await fixture(t, { data: {
    city: 'Chorzów', street: 'Kalidego 87, mieszkania', number: '18', flat: '', problem: 'Zapowietrzony grzejnik.',
  } });
  const confirmation = await collect(f, { language: '1', city: 'Chorzów.',
    street: 'Kalidego 87, mieszkania 18.', problem: 'Zapowietrzony grzejnik.' });
  const parsed = f.app.locals.sessions.get('CA-test').parsed;
  assert.deepEqual(parsed.data, {
    city: 'Chorzów.', street: 'Kalidego', number: '87', flat: '18', problem: 'Zapowietrzony grzejnik.',
  });
  assert.match(confirmation, /Teodora Kalidego/);
  assert.match(confirmation, /numer 87, mieszkanie 18/);
  await f.post('/voice/potwierdz', { Digits: '1' }); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['SM BARBARA']);
  assert.match(text, /Adres: Chorzów ul\. Teodora Kalidego 87 \/ 18(?:\n|$)/);
  assert.match(text, /Awaria: Zapowietrzony grzejnik\.(?:\n|$)/);
  assert.match(text, /Oryginalne miasto: Chorzów\./);
  assert.match(text, /Oryginalna ulica i numery: Kalidego 87, mieszkania 18\./);
  assert.match(text, /Telefon: \+48000000009(?:\n|$)/);
});

test('correct Kalidego AI extraction remains intact for the exact plural-apartment transcript', async () => {
  const http = fakeHttp({ data: { city: 'Chorzów', street: 'Kalidego', number: '87', flat: '18', problem: 'Zapowietrzony grzejnik.' } });
  const parsed = await extractData(http, env, { source: 'phone', language: 'pl', city: 'Chorzów.',
    street: 'Kalidego 87, mieszkania 18.', problem: 'Zapowietrzony grzejnik.' });
  assert.deepEqual(parsed, { city: 'Chorzów.', street: 'Kalidego', number: '87', flat: '18', problem: 'Zapowietrzony grzejnik.' });
});

test('apartment grammatical forms keep Kalidego building 87 separate from apartment 18', () => {
  for (const transcript of [
    'Kalidego 87, mieszkania 18.',
    'Kalidego 87, mieszkaniu 18.',
    'Kalidego 87, mieszkaniem 18.',
    'Kalidego 87, mieszkania numer 18.',
    'Kalidego 87, mieszkanie numer 18.',
    'Kalidego 87, lokalu 18.',
    'Kalidego 87, m. 18.',
  ]) assert.deepEqual(splitStreet(transcript), { street: 'Kalidego', number: '87', flat: '18' }, transcript);
  assert.deepEqual(splitStreet('11 Listopada 47, mieszkania 5.'), { street: '11 Listopada', number: '47', flat: '5' });
  assert.deepEqual(splitStreet('Główna 5A, lokalu 18.'), { street: 'Główna', number: '5a', flat: '18' });
  assert.deepEqual(splitStreet('Kalidego 87.'), { street: 'Kalidego', number: '87', flat: '' });
});

const WRONG_SEPARATE_DATA = { city: 'Katowice', street: 'Nieprawidłowa', number: '999', flat: '99', problem: 'Zapowietrzony grzejnik.' };

for (const language of ['1', '2']) test(`separate address questions follow city, street, building, apartment, problem in language ${language}`, async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  const result = await collectSeparate(f, { language });
  const expectations = [
    ['/voice/awaria', '/voice/krok2', /miasto|city/i],
    ['/voice/krok2', '/voice/ulica', /ulic|street/i],
    ['/voice/ulica', '/voice/numer-budynku', /budyn|dom|building/i],
    ['/voice/numer-budynku', '/voice/numer-mieszkania', /mieszkan|apartment/i],
    ['/voice/numer-mieszkania', '/voice/krok4', /awari|fault|problem/i],
  ];
  for (const [route, action, prompt] of expectations) {
    const xml = result.steps.find(step => step.route === route).xml;
    assert.ok(xml.includes(`action="${env.BASE_URL}${action}"`), route);
    assert.match(xml, prompt);
    assert.match(xml, /input="speech"/);
    assertLanguage(xml, language === '1' ? 'pl-PL' : 'en-US');
  }
  const apartmentQuestion = result.steps.find(step => step.route === '/voice/numer-budynku').xml;
  assert.match(apartmentQuestion, language === '1' ? /brak/i : /none/i);
  const aiInput = JSON.parse(f.http.calls.find(call => call.url.includes('openai.com')).body.messages[1].content);
  assert.equal(aiInput.addressFormat, 'separate');
  assert.equal(aiInput.street, 'Kalidego'); assert.equal(aiInput.number, '87'); assert.equal(aiInput.flat, '18');
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.data.street, 'Kalidego'); assert.equal(parsed.data.number, '87'); assert.equal(parsed.data.flat, '18');
});

for (const [language, flat] of [['1', 'Brak.'], ['1', ' BRAK , '], ['2', 'none.']]) test(`explicit absent apartment ${JSON.stringify(flat)} overrides an invented model apartment`, async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, { language, flat });
  assert.equal(f.app.locals.sessions.get('CA-separate').parsed.data.flat, '');
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['SM BARBARA']);
  const address = text.match(/^Adres: (.*)$/m)[1];
  assert.equal(address, 'Chorzów ul. Teodora Kalidego 87');
  assert.doesNotMatch(address, /\/|brak|none|null|undefined/i);
});

const SEPARATE_REAL_REPORTS = [
  { city: 'Ruda Śląska', street: 'Warsztatowa', number: '4 b.', flat: '10', expectedNumber: '4b', company: 'SDSM' },
  { city: 'Świętochłowice', street: 'Hajduki', number: '12', flat: 'Brak', expectedNumber: '12', company: 'ADM 1 WSPOLNOTY' },
  { city: 'Chorzów', street: 'Nowa', number: '2', flat: '63', expectedNumber: '2', company: 'SM BARBARA' },
  { city: 'Chorzów', street: 'Wiejska', number: '2 a', flat: '2', expectedNumber: '2a', company: 'SM BARBARA' },
  { city: 'Ruda Śląska', street: 'Radoszowska', number: '139 c', flat: '2', expectedNumber: '139c', company: 'SDSM' },
];

for (const item of SEPARATE_REAL_REPORTS) test(`separate real report: ${item.city} ${item.street} ${item.number} apartment ${item.flat}`, async t => {
  assert.ok(findCandidates({ city: item.city, street: item.street, number: item.expectedNumber }, addresses)
    .some(candidate => candidate.company === item.company), 'the expected serviced address must actually exist');
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, item);
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.data.street, item.street);
  assert.equal(parsed.data.number, item.expectedNumber);
  assert.equal(parsed.data.flat, item.flat === 'Brak' ? '' : item.flat);
  const original = JSON.parse(f.http.calls.find(call => call.url.includes('openai.com')).body.messages[1].content);
  assert.equal(original.number, item.number); assert.equal(original.flat, item.flat);
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, [item.company]);
  const address = text.match(/^Adres: (.*)$/m)[1];
  assert.ok(address.endsWith(`${item.street} ${item.expectedNumber}${item.flat === 'Brak' ? '' : ` / ${item.flat}`}`));
  assert.doesNotMatch(address, /,/);
});

test('a numeric street name remains wholly in the separate street field', async t => {
  const f = await fixture(t, { data: { ...WRONG_SEPARATE_DATA, number: '11', flat: '64' } });
  await collectSeparate(f, { street: '11 Listopada', number: '64', flat: '5' });
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.data.street, '11 Listopada'); assert.equal(parsed.data.number, '64'); assert.equal(parsed.data.flat, '5');
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  assert.match(assertRouting(f, 'TAK', 1, ['SM BARBARA']), /Adres: Chorzów ul\. 11 Listopada 64 \/ 5(?:\n|$)/);
});

for (const [language, number, flat] of [
  ['1', 'osiemdziesiąt siedem', 'osiemnaście'], ['2', 'eighty seven', 'eighteen'],
]) test(`spoken separate building and apartment override wrong AI numbers in language ${language}`, async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, { language, number, flat });
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.data.number, '87'); assert.equal(parsed.data.flat, '18');
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  assert.match(assertRouting(f, 'TAK', 1, ['SM BARBARA']), /Kalidego 87 \/ 18/);
});

for (const [route, field, action] of [
  ['/voice/krok2', 'city', '/voice/krok2'], ['/voice/ulica', 'street', '/voice/ulica'],
  ['/voice/numer-budynku', 'number', '/voice/numer-budynku'], ['/voice/numer-mieszkania', 'flat', '/voice/numer-mieszkania'],
  ['/voice/krok4', 'problem', '/voice/krok4'],
]) test(`separate silence at ${route} repeats the question and preserves saved ${field}`, async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f);
  const before = f.app.locals.sessions.get('CA-separate')[field];
  assert.ok(before);
  const aiBefore = f.http.calls.filter(call => call.url.includes('openai.com')).length;
  const xml = await f.post(route, { SpeechResult: '   ' }, 'CA-separate');
  assert.equal(f.app.locals.sessions.get('CA-separate')[field], before);
  assert.ok(xml.includes(`action="${env.BASE_URL}${action}"`));
  assert.equal(f.http.calls.filter(call => call.url.includes('openai.com')).length, aiBefore);
  assert.equal(f.telegram().length, 0);
});

test('invalid or absent building answers re-prompt before any AI call', async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, { stopAfter: '/voice/ulica' });
  for (const answer of ['Brak', 'nie wiem', '4/10']) {
    const xml = await f.post('/voice/numer-budynku', { SpeechResult: answer }, 'CA-separate');
    assert.ok(xml.includes(`action="${env.BASE_URL}/voice/numer-budynku"`), answer);
    assert.ok(!f.app.locals.sessions.get('CA-separate').number);
  }
  assert.equal(f.http.calls.length, 0);
});

test('an unrecognized apartment answer is re-asked rather than interpreted as no apartment', async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, { stopAfter: '/voice/numer-budynku' });
  const xml = await f.post('/voice/numer-mieszkania', { SpeechResult: 'nie wiem' }, 'CA-separate');
  assert.ok(xml.includes(`action="${env.BASE_URL}/voice/numer-mieszkania"`));
  assert.equal(f.app.locals.sessions.get('CA-separate').number, '87');
  assert.equal(f.http.calls.length, 0);
});

test('correcting a separate address re-enters its fields while retaining caller identity', async t => {
  const f = await fixture(t, { data: input => ({ ...WRONG_SEPARATE_DATA, problem: input.problem }) });
  await collectSeparate(f, { phone: '+48000000004' });
  await f.post('/voice/potwierdz', { Digits: '2' }, 'CA-separate');
  await collectSeparate(f, { street: 'Nowa', number: '2', flat: '63', phone: '+48000000004' });
  const session = f.app.locals.sessions.get('CA-separate');
  assert.equal(session.callerPhone, '+48000000004');
  assert.equal(session.parsed.original.addressFormat, 'separate');
  assert.equal(session.parsed.data.number, '2'); assert.equal(session.parsed.data.flat, '63');
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['SM BARBARA']);
  assert.match(text, /Telefon: \+48000000004(?:\n|$)/); assert.match(text, /Nowa 2 \/ 63/);
});

for (const stopAfter of ['/voice/krok2', '/voice/ulica', '/voice/numer-budynku', '/voice/numer-mieszkania']) test(`hangup during separate collection at ${stopAfter} retains a partial report`, async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, { number: '87', flat: 'Brak', stopAfter });
  await f.post('/voice/status', { CallStatus: 'completed' }, 'CA-separate'); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'NIEUSTALONE', 0);
  assert.match(text, /Oryginalne miasto: Chorzów/);
  assert.match(text, /Telefon: \+48000000009(?:\n|$)/);
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.original.addressFormat, 'separate');
  if (['/voice/numer-budynku', '/voice/numer-mieszkania'].includes(stopAfter)) assert.equal(parsed.data.number, '87');
  if (stopAfter === '/voice/numer-mieszkania') assert.equal(parsed.data.flat, '');
});

test('a building repeated in the street answer is offered for explicit confirmation when separate numbers agree', async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  const { xml } = await collectSeparate(f, { city: 'Świętochłowice', street: 'Hajduki 12', number: '12', flat: 'Brak' });
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.ok(parsed.candidates.some(candidate => candidate.street === 'Hajduki' && candidate.number === '12' && candidate.approximate));
  assert.equal(parsed.confirmed, false); assert.equal(f.telegram().length, 0);
  assert.match(xml, /potwierdzić/);
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  assert.match(assertRouting(f, 'TAK', 1), /Adres: Świętochłowice ul\. Hajduki 12(?:\n|$)/);
});

test('a conflicting building in the street answer is not silently discarded', async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  await collectSeparate(f, { city: 'Świętochłowice', street: 'Hajduki 99', number: '12', flat: 'Brak' });
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.candidates.length, 0);
  assert.equal(parsed.data.street, 'Hajduki 99'); assert.equal(parsed.data.number, '12');
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  assertRouting(f, 'NIE', 0);
});

test('a known street ending in a number wins before any repeated-building fallback', async t => {
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA, addresses: [
    { city: 'Chorzów', street: 'Dywizjonu 303', number: '303', company: 'PEŁNA NAZWA ULICY' },
    { city: 'Chorzów', street: 'Dywizjonu', number: '303', company: 'SKRÓCONA NAZWA ULICY' },
  ] });
  await collectSeparate(f, { street: 'Dywizjonu 303', number: '303', flat: 'Brak' });
  const parsed = f.app.locals.sessions.get('CA-separate').parsed;
  assert.equal(parsed.data.street, 'Dywizjonu 303');
  assert.equal(parsed.candidates.length, 1);
  assert.equal(parsed.candidates[0].street, 'Dywizjonu 303'); assert.equal(parsed.candidates[0].approximate, false);
  await f.post('/voice/potwierdz', { Digits: '1' }, 'CA-separate'); await f.app.locals.waitForIdle();
  const text = assertRouting(f, 'TAK', 1, ['PEŁNA NAZWA ULICY']);
  assert.doesNotMatch(text, /SKRÓCONA NAZWA ULICY/);
});

test('all 952 stored rows remain served through the separate phone questions despite wrong AI address fields', async t => {
  assert.equal(addresses.length, 952);
  const knownCompanies = new Set(addresses.map(address => address.company));
  const f = await fixture(t, { data: WRONG_SEPARATE_DATA });
  for (let index = 0; index < addresses.length; index++) {
    const address = addresses[index], sid = `CA-separate-all-${index}`, before = f.telegram().length;
    await collectSeparate(f, { sid, city: address.city, street: address.street, number: address.number,
      flat: 'Brak', problem: WRONG_SEPARATE_DATA.problem });
    const parsed = f.app.locals.sessions.get(sid).parsed;
    assert.equal(parsed.data.number, address.number, address.raw);
    assert.equal(parsed.data.flat, '', address.raw);
    assert.ok(parsed.candidate && knownCompanies.has(parsed.candidate.company), address.raw);
    await f.post('/voice/potwierdz', { Digits: '1' }, sid); await f.app.locals.waitForIdle();
    const sent = f.telegram().slice(before);
    assert.equal(sent.filter(call => call.body.message_thread_id === 20).length, 1, address.raw);
    assert.equal(sent.filter(call => call.body.message_thread_id === 10).length, 1, address.raw);
    for (const call of sent) {
      assert.match(call.body.text, /Obsługiwany: TAK(?:\n|$)/, address.raw);
      assert.ok(call.body.text.includes(`Firma: ${parsed.candidate.company}\n`), address.raw);
      const rendered = call.body.text.match(/^Adres: (.*)$/m)[1];
      assert.ok(rendered.endsWith(` ${address.number}`), address.raw);
      assert.doesNotMatch(rendered, /\/|\bbrak\b|\bnone\b/i, address.raw);
    }
  }
});
