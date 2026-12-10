'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseSpokenNumber } = require('../spoken-number');

test('separate number answers preserve digits, suffixes and explicit question labels', () => {
  for (const [answer, expected] of [
    ['4 b.', '4b'], ['4 b,', '4b'], ['4B', '4b'], ['Numer budynku 4 B.', '4b'], ['Mieszkanie numer 10.', '10'],
    ['numer mieszkania to 63', '63'], ['nr. 18', '18'], ['building number 139 C', '139c'],
    ['apartment number is 10', '10'], ['4 litera b', '4b'], ['4 letter b', '4b'], ['0', '0'],
  ]) assert.deepEqual(parseSpokenNumber(answer), { value: expected, empty: false }, answer);
});

test('explicit no-apartment answers are distinct from silence', () => {
  for (const answer of ['Brak', 'BRAK.', 'Brak,', 'nie ma', 'bez numeru mieszkania', 'Brak numeru mieszkania',
    'Nie mam mieszkania', 'Numer mieszkania brak.', 'none', 'no apartment', 'no flat number', 'not applicable'])
    assert.deepEqual(parseSpokenNumber(answer), { value: '', empty: true }, answer);
  for (const answer of ['', ' ', null, undefined]) assert.equal(parseSpokenNumber(answer), null);
});

test('Polish cardinal numbers are fully parsed without depending on an AI response', () => {
  for (const [answer, expected] of [
    ['dziewięć', '9'], ['osiemnaście', '18'], ['sześćdziesiąt trzy', '63'], ['sto trzydzieści dziewięć', '139'],
    ['dwiescie dwadziescia dwa', '222'], ['cztery b', '4b'], ['dwadzieścia jeden litera a', '21a'],
    ['tysiąc', '1000'], ['dwa tysiące trzynaście', '2013'], ['pięć tysięcy sześćset osiemdziesiąt siedem', '5687'],
    ['dziewięćset dziewięćdziesiąt dziewięć tysięcy dziewięćset dziewięćdziesiąt dziewięć', '999999'],
  ]) assert.deepEqual(parseSpokenNumber(answer), { value: expected, empty: false }, answer);
});

test('English cardinal numbers accept conventional hundred/thousand grammar and tens compounds', () => {
  for (const [answer, expected] of [
    ['nine', '9'], ['eighteen', '18'], ['sixty three', '63'], ['forty-seven', '47'], ['fortyseven', '47'],
    ['one hundred thirty nine', '139'], ['one hundred and thirty nine', '139'], ['hundred', '100'],
    ['four b', '4b'], ['one thousand and thirteen', '1013'], ['two thousand five hundred and ten', '2510'],
  ]) assert.deepEqual(parseSpokenNumber(answer), { value: expected, empty: false }, answer);
});

test('ambiguous answers, decimal values, ranges and street names do not become building numbers', () => {
  for (const answer of [
    '11 Listopada', '3 Maja', '1.2', '1,2', '4/10', '4 przez 10', '4 b przez 10', '-4', '4-7',
    'dwa albo trzy', 'cztery pięć', 'dwadzieścia zero', 'sto zero', 'one two', 'twenty zero',
    'one hundred hundred', 'one hundred and', 'one thousand and', 'zero thousand', 'two hundred zero',
    'na czwartym piętrze', 'mieszkanie obok numeru 10', 'brak prądu', 'pięć brak', '4 litera',
  ]) assert.equal(parseSpokenNumber(answer), null, answer);
});
