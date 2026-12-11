'use strict';
const fs = require('node:fs');
const path = require('node:path');
const COMPANY_FILES = [
  ['ADM 1 WSPOLNOTY', 'adm-1-wspolnoty.txt'], ['SDSM', 'sdsm.txt'],
  ['SM BARBARA', 'sm-barbara.txt'], ['PRYWATNY BUDENEK', 'prywatny-budenek.txt'],
];
const normalize = value => String(value || '').toLowerCase().replace(/ł/g, 'l')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.,]/g, ' ').replace(/\s+/g, ' ').trim();
const cleanCity = value => String(value || '').trim().replace(/[\s.,]+$/u, '');
const cleanStreet = value => cleanCity(value)
  .replace(/^(?:ul\.?|ulica|al\.?|aleja|aleje|pl\.?|plac|os\.?|osiedle|street)\s+/i, '').trim();
const number = value => cleanCity(value).toLowerCase().replace(/\s+/g, '');
const titles = new Set('dr doktora doktor ks ksiedza ksiadz sw swietego swietej gen generala general prof profesora profesor im imienia kard kardynala bp biskupa pralata mjr majora plk pulkownika kpt kapitana por porucznika inz inzyniera'.split(' '));
const tokens = value => normalize(cleanStreet(value)).split(' ').filter(t => t && !titles.has(t));

// Only the final number is the building: 11 in "11 Listopada 64/5" is street text.
function splitStreet(value) {
  // Speech recognition may separate a building's suffix ("4 b") and hear
  // "przed" instead of "przez". Both remain subject to address confirmation.
  // A standalone "m" between numbers labels the apartment, rather than a
  // building suffix followed by an unlabelled apartment ("30 m 3").
  const text = cleanCity(value).replace(/(\d+[a-z]?)\s+m\s+(?=\d)/giu, '$1 m. ');
  const match = text.match(/^(.*?)\s+(\d+(?:\s*[a-z])?)(?:\s*,?\s*(?:\/|prze[zd]|over|slash|m\.?|(?:(?:numer|nr\.?)\s+)?mieszkani(?:e|a|u|em)|lokal(?:u)?|apartment|apt\.?|flat|unit)\s*(?:(?:numer|nr\.?)\s*)?(\d+(?:\s*[a-z])?)|(?:\s+|\s*,\s*)(\d+(?:\s*[a-z])?))?\s*[.!]?$/iu);
  if (!match) return null;
  const street = cleanStreet(match[1]);
  // A spoken building number may need AI conversion. Do not mistake the last
  // apartment number for the building by swallowing its marker into the street.
  if (/(?:^|\s)(?:prze[zd]|over|slash|m\.?|mieszkani(?:e|a|u|em)|lokal(?:u)?|apartment|apt\.?|flat|unit)(?:\s+(?:numer|nr\.?))?\s*$/iu.test(street)) return null;
  return { street, number: number(match[2]), flat: number(match[3] || match[4]) };
}
function parseLine(line, company) {
  const raw = line.trim();
  const parts = raw.match(/^(.+?)\s+(?:ul\.?|al\.?|pl\.?|os\.?)\s+(.+)$/iu)
    || raw.match(/^(Ruda Śląska|\S+)\s+(.+)$/iu);
  if (!parts) return null;
  const street = splitStreet(parts[2]);
  if (!street || !street.street || street.flat) return null;
  return { city: cleanCity(parts[1]), street: street.street, number: street.number, company, raw };
}
function loadAddresses(directory = path.join(__dirname, 'adresy')) {
  // Missing lists are a startup failure, not an empty service area.
  return COMPANY_FILES.flatMap(([company, file]) => fs.readFileSync(path.join(directory, file), 'utf8')
    .split(/\r?\n/).map(line => parseLine(line, company)).filter(Boolean));
}
function distance(a, b) {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] !== b[j - 1]));
    row = next;
  }
  return row[b.length];
}
function tokenMatches(a, b, fuzzy) {
  if (a === b) return true;
  if (!fuzzy || /\d/.test(a + b) || Math.min(a.length, b.length) < 4) return false;
  const stem = word => {
    // Longest endings first: Katowickiej/Katowicka share "katowick";
    // short Polish adjectives such as Nowej/Nowa need a three-letter root.
    const ending = ['iego', 'iemu', 'iej', 'ymi', 'imi', 'ego', 'emu', 'ach', 'ami', 'om', 'ym', 'im', 'ej', 'ie', 'ia', 'a', 'e', 'i', 'y', 'u', 'o']
      .find(suffix => word.endsWith(suffix) && word.length - suffix.length >= 3);
    return ending ? word.slice(0, -ending.length) : word;
  };
  if (stem(a) === stem(b)) return true;
  return distance(a, b) <= (Math.min(a.length, b.length) >= 8 ? 2 : 1);
}
function suffixMatch(a, b, fuzzy) {
  if (!a.length || a.length > b.length) return false;
  return a.every((t, i) => tokenMatches(t, b[b.length - a.length + i], fuzzy));
}
function cityMatches(spoken, stored) {
  // The multi-word locative cannot be handled by stripping one word ending.
  // Keep the alias specific to Ruda Śląska instead of broadening city fuzziness.
  return tokenMatches(spoken, stored, true)
    || spoken === stored.replace(/ow$/, 'owie').replace(/ice$/, 'icach')
    || spoken === 'rudzie slaskiej' && stored === 'ruda slaska';
}
const SPOKEN_DATE_STREETS = new Map([
  ['pierwszego maja', '1 maja'], ['pierwszy maja', '1 maja'],
  ['trzeciego maja', '3 maja'], ['trzeci maja', '3 maja'],
  ['jedenastego listopada', '11 listopada'], ['jedenasty listopada', '11 listopada'],
]);
function findCandidates(data, addresses) {
  if (!data.city || !data.street || !data.number) return [];
  const city = normalize(data.city).replace(/^(?:w|we|in)\s+/, '');
  const street = tokens(data.street.replace(/^(?:na|przy|on)\s+(?:ulicy\s+)?/i, ''));
  const area = addresses.filter(a => number(a.number) === number(data.number) && cityMatches(city, normalize(a.city)));
  let hits = area.filter(a => suffixMatch(street, tokens(a.street), true) || suffixMatch(tokens(a.street), street, true));
  if (!hits.length) {
    // Recognition may spell out a date in an otherwise correct street name.
    // Only offer the corresponding stored date street after ordinary matching
    // failed. Existing word street names and different dates stay distinct.
    const dateStreet = SPOKEN_DATE_STREETS.get(street.join(' '));
    if (dateStreet) hits = area.filter(a => tokens(a.street).join(' ') === dateStreet);
  }
  const unique = [...new Map(hits.map(a => [`${normalize(a.city)}|${normalize(a.street)}|${a.number}|${a.company}`, a])).values()];
  // Fold a short/full alias only if its expansion is unique, within one company.
  return unique.filter(a => {
    const expansions = unique.filter(b => a !== b && a.company === b.company && normalize(a.city) === normalize(b.city)
      && tokens(a.street).length < tokens(b.street).length && suffixMatch(tokens(a.street), tokens(b.street), false));
    return expansions.length !== 1;
  }).map(a => ({ ...a, approximate: city !== normalize(a.city) || !suffixMatch(street, tokens(a.street), false) }));
}
function formatAddress(data) {
  const flat = number(data.flat);
  const missingFlat = !flat || /^(?:brak(?:mieszkania|lokalu)?|bez(?:mieszkania|numeru)|niepodano|null|undefined)$/i.test(flat);
  return `${cleanCity(data.city) || 'BRAK'} ul. ${cleanStreet(data.street) || 'BRAK'} ${number(data.number) || 'BRAK'}${missingFlat ? '' : ` / ${flat}`}`;
}
function sameAddress(a, b) {
  return normalize(a.city) === normalize(b.city) && number(a.number) === number(b.number)
    && (suffixMatch(tokens(a.street), tokens(b.street), false) || suffixMatch(tokens(b.street), tokens(a.street), false));
}
module.exports = { loadAddresses, findCandidates, formatAddress, splitStreet, normalize, cleanCity, cleanStreet, number, parseLine, sameAddress };
