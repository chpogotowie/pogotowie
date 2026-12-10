'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { loadAddresses, findCandidates, formatAddress, splitStreet, cleanCity, cleanStreet, normalize } = require('../address');

const directory = path.resolve(__dirname, '../adresy');
const files = ['adm-1-wspolnoty.txt', 'sdsm.txt', 'sm-barbara.txt', 'prywatny-budenek.txt'];
const fingerprint = () => files.map(file => [file, createHash('sha256').update(fs.readFileSync(path.join(directory, file))).digest('hex')]);

const loggedInputs = [
  ['Warsztatowa 4 b przez 10.', { street: 'Warsztatowa', number: '4b', flat: '10' }],
  ['Warsztatowa 4 b, przez 10.', { street: 'Warsztatowa', number: '4b', flat: '10' }],
  ['Ulica Hajduki 12,', { street: 'Hajduki', number: '12', flat: '' }],
  ['Nowa 2 przed 63.', { street: 'Nowa', number: '2', flat: '63' }],
  ['Ulica Wiejska 2 a przez 2.', { street: 'Wiejska', number: '2a', flat: '2' }],
  ['Radoszowska 139 c przez 2.', { street: 'Radoszowska', number: '139c', flat: '2' }],
  ['Rębaczy 27 m. 46', { street: 'Rębaczy', number: '27', flat: '46' }],
  ['Barlickiego 20m7', { street: 'Barlickiego', number: '20', flat: '7' }],
  ['Granitowa 4m1', { street: 'Granitowa', number: '4', flat: '1' }],
  ['Polaka 30 m 3', { street: 'Polaka', number: '30', flat: '3' }],
];

for (const [input, expected] of loggedInputs) test(`logged transcription keeps building and apartment separate: ${input}`, () => {
  assert.deepEqual(splitStreet(input), expected);
});

test('spaced letter suffixes preserve numbered streets and do not swallow apartment markers', () => {
  assert.deepEqual(splitStreet('ul. 11 Listopada 64 A, mieszkanie 5 B.'), { street: '11 Listopada', number: '64a', flat: '5b' });
  assert.deepEqual(splitStreet('3 Maja 1 / 9,'), { street: '3 Maja', number: '1', flat: '9' });
  assert.deepEqual(splitStreet('1 Maja 3'), { street: '1 Maja', number: '3', flat: '' });
  assert.deepEqual(splitStreet('Warsztatowa 4 b'), { street: 'Warsztatowa', number: '4b', flat: '' });
  assert.deepEqual(splitStreet('M. Kopernika 5'), { street: 'M. Kopernika', number: '5', flat: '' });
  for (const input of ['Testowa 139a13', 'Warsztatowa 4 b c przez 10', 'Nowa dwa przed 63', 'Stabika dziewięć mieszkanie 13.', 'Stabika dziewięć m. 13.']) {
    assert.equal(splitStreet(input), null, input);
  }
});

test('reported addresses are looked up without changing any address list', () => {
  const before = fingerprint();
  const addresses = loadAddresses(directory);
  const known = [
    ['Ruda Śląska.', 'Warsztatowa 4 b przez 10.', 'SDSM'],
    ['Ruda Śląska.', 'Warsztatowa 4 b, przez 10.', 'SDSM'],
    ['Świętochłowice,', 'Ulica Hajduki 12,', 'ADM 1 WSPOLNOTY'],
    ['Chorzów.', 'Nowa 2 przed 63.', 'SM BARBARA'],
    ['Chorzów.', 'Ulica Wiejska 2 a przez 2.', 'SM BARBARA'],
    ['Ruda Śląska.', 'Radoszowska 139 c przez 2.', 'SDSM'],
    ['Chorzów.', 'Rębaczy 27 m. 46', 'SM BARBARA'],
  ];
  for (const [city, text, company] of known) {
    const data = { city: cleanCity(city), ...splitStreet(text) };
    const candidates = findCandidates(data, addresses);
    assert.ok(candidates.some(candidate => candidate.company === company && candidate.number === data.number), text);
  }
  // Do not infer the requested building from other numbers on the same street.
  const listedPolaka = addresses.filter(candidate => normalize(candidate.street) === 'polaka' && ['4', '6', '8'].includes(candidate.number));
  assert.ok(listedPolaka.length > 0);
  assert.deepEqual(findCandidates({ city: 'Świętochłowice', street: 'Polaka', number: '30' }, listedPolaka), []);
  assert.deepEqual(fingerprint(), before);
});

test('display uses a single street prefix, no city comma and spaces around the apartment slash', () => {
  const data = { city: 'Ruda Śląska., ', street: 'Ulica Warsztatowa., ', number: '4 B.', flat: '10,' };
  const original = { ...data };
  assert.equal(formatAddress(data), 'Ruda Śląska ul. Warsztatowa 4b / 10');
  assert.deepEqual(data, original);
  assert.equal(formatAddress({ city: 'Chorzów,', street: 'ul. Wiejska.', number: '2 A', flat: '2' }), 'Chorzów ul. Wiejska 2a / 2');
  assert.equal(cleanCity('Chorzów. , '), 'Chorzów');
  assert.equal(cleanStreet('Ulica Hajduki. , '), 'Hajduki');
});

test('missing apartment markers never produce a slash or literal BRAK', () => {
  for (const flat of ['', null, undefined, 'BRAK', 'brak', 'BRAK.', 'Brak mieszkania', 'bez numeru', 'nie podano']) {
    assert.equal(formatAddress({ city: 'Świętochłowice,', street: 'Hajduki.', number: '12', flat }), 'Świętochłowice ul. Hajduki 12');
  }
});
