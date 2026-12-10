'use strict';

const normalize = value => String(value ?? '').toLowerCase().replace(/ł/g, 'l')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim()
  .replace(/[.,!?]+$/, '').trim().replace(/\s+/g, ' ');
const PL_SMALL = new Map([
  ['zero', 0], ['jeden', 1], ['jedna', 1], ['jedno', 1], ['dwa', 2], ['dwie', 2],
  ['trzy', 3], ['cztery', 4], ['piec', 5], ['szesc', 6], ['siedem', 7], ['osiem', 8], ['dziewiec', 9],
  ['dziesiec', 10], ['jedenascie', 11], ['dwanascie', 12], ['trzynascie', 13], ['czternascie', 14],
  ['pietnascie', 15], ['szesnascie', 16], ['siedemnascie', 17], ['osiemnascie', 18], ['dziewietnascie', 19],
]);
const PL_TENS = new Map([
  ['dwadziescia', 20], ['trzydziesci', 30], ['czterdziesci', 40], ['piecdziesiat', 50],
  ['szescdziesiat', 60], ['siedemdziesiat', 70], ['osiemdziesiat', 80], ['dziewiecdziesiat', 90],
]);
const PL_HUNDREDS = new Map([
  ['sto', 100], ['dwiescie', 200], ['trzysta', 300], ['czterysta', 400], ['piecset', 500],
  ['szescset', 600], ['siedemset', 700], ['osiemset', 800], ['dziewiecset', 900],
]);
const EN_SMALL = new Map('zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'
  .split(' ').map((word, value) => [word, value]));
const EN_TENS = new Map('twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((word, index) => [word, 20 + index * 10]));

function belowHundred(words, small, tens) {
  if (words.length === 1 && small.has(words[0])) return small.get(words[0]);
  if (words.length === 1 && tens.has(words[0])) return tens.get(words[0]);
  if (words.length === 2 && tens.has(words[0]) && small.get(words[1]) >= 1 && small.get(words[1]) <= 9)
    return tens.get(words[0]) + small.get(words[1]);
  return null;
}
function polishGroup(words) {
  if (!words.length) return null;
  if (!PL_HUNDREDS.has(words[0])) return belowHundred(words, PL_SMALL, PL_TENS);
  const hundred = PL_HUNDREDS.get(words[0]);
  if (words.length === 1) return hundred;
  const rest = belowHundred(words.slice(1), PL_SMALL, PL_TENS);
  return rest > 0 ? hundred + rest : null;
}
function englishGroup(words) {
  if (!words.length) return null;
  const hundredIndex = words.indexOf('hundred');
  if (hundredIndex < 0) return belowHundred(words, EN_SMALL, EN_TENS);
  if (hundredIndex > 1 || words.lastIndexOf('hundred') !== hundredIndex) return null;
  const count = hundredIndex === 0 ? 1 : EN_SMALL.get(words[0]);
  if (!(count >= 1 && count <= 9)) return null;
  let rest = words.slice(hundredIndex + 1);
  if (!rest.length) return count * 100;
  if (rest[0] === 'and') rest = rest.slice(1);
  const remainder = belowHundred(rest, EN_SMALL, EN_TENS);
  return remainder > 0 ? count * 100 + remainder : null;
}
function withThousands(words, thousandWords, group, english = false) {
  const positions = words.map((word, index) => thousandWords.has(word) ? index : -1).filter(index => index >= 0);
  if (!positions.length) return group(words);
  if (positions.length !== 1) return null;
  const index = positions[0], count = index ? group(words.slice(0, index)) : 1;
  if (!(count >= 1 && count <= 999)) return null;
  let rest = words.slice(index + 1);
  if (!rest.length) return count * 1000;
  if (english && rest[0] === 'and') rest = rest.slice(1);
  const remainder = group(rest);
  return remainder > 0 ? count * 1000 + remainder : null;
}

// Returns null instead of extracting a plausible number from an ambiguous answer.
// Silence is not an explicit "no apartment" answer; callers should repeat the question.
function parseSpokenNumber(value) {
  let text = normalize(value);
  if (!text) return null;
  text = text.replace(/^(?:(?:numer|nr\.?)\s+(?:budynku|domu|mieszkania|lokalu)|(?:budynek|dom|mieszkanie|mieszkania|lokal)\s+(?:numer|nr\.?)|(?:building|house|apartment|flat|unit)\s+number|numer|nr\.?|budynek|mieszkanie|mieszkania|lokal|building|house|apartment|flat|unit|number)\s+(?:(?:to|jest|is)\s+)?/, '');
  if (/^(?:brak|nie ma|nie mam|brak (?:numeru )?mieszkania|bez (?:numeru )?mieszkania|nie ma (?:numeru )?mieszkania|nie mam (?:numeru )?mieszkania|none|no apartment|no flat|no apartment number|no flat number|not applicable)$/.test(text))
    return { value: '', empty: true };
  const digits = text.match(/^(\d+)\s*(?:litera\s+|letter\s+)?([a-z])?$/);
  if (digits) return { value: digits[1] + (digits[2] || ''), empty: false };
  let suffix = '';
  const letter = text.match(/^(.*?)\s+(?:(?:litera|letter)\s+)?([a-z])$/);
  if (letter) { text = letter[1]; suffix = letter[2]; }
  // Hyphenated English cardinal words are valid; number ranges remain invalid.
  text = text.replace(/([a-z])-([a-z])/g, '$1 $2');
  if (!/^[a-z ]+$/.test(text)) return null;
  let words = text.split(' ');
  // Speech recognition occasionally joins an English tens/unit pair.
  if (words.length === 1) {
    for (const [tens] of EN_TENS) for (const [unit, amount] of EN_SMALL)
      if (amount >= 1 && amount <= 9 && text === tens + unit) words = [tens, unit];
  }
  const parsed = withThousands(words, new Set(['tysiac', 'tysiace', 'tysiecy']), polishGroup)
    ?? withThousands(words, new Set(['thousand']), englishGroup, true);
  return parsed === null ? null : { value: String(parsed) + suffix, empty: false };
}

module.exports = { parseSpokenNumber };
