'use strict';
require('dotenv').config();
const express = require('express');
const { VoiceResponse } = require('twilio').twiml;
const axios = require('axios');
const { createHash } = require('node:crypto');
const { loadAddresses, findCandidates, formatAddress, normalize, sameAddress, splitStreet } = require('./address');
const { extractData, fallbackData } = require('./ai');
const { parseSpokenNumber } = require('./spoken-number');

const LANG = { pl: { language: 'pl-PL', voice: 'Polly.Ewa' }, en: { language: 'en-US', voice: 'Polly.Joanna' } };
const TEXT = {
  menu: ['Pogotowie awaryjne. Aby zgłosić awarię, naciśnij 1. Jeżeli jesteś ze służb bezpieczeństwa publicznego, naciśnij 2.', 'Emergency maintenance. To report a fault, press 1. If you are calling from public safety services, press 2.'],
  invalid: ['Nieprawidłowy wybór lub brak odpowiedzi. Spróbuj ponownie.', 'Invalid selection or no response. Please try again.'],
  city: ['Proszę podać miasto.', 'Please say the city.'],
  street: ['Proszę podać samą nazwę ulicy, bez numeru budynku.', 'Please say only the street name, without the building number.'],
  legacyStreet: ['Proszę podać ulicę wraz z numerem budynku i mieszkania.', 'Please say the street, building number and apartment number.'],
  number: ['Proszę podać numer budynku.', 'Please say the building number.'],
  flat: ['Proszę podać numer mieszkania. Jeśli nie ma numeru mieszkania, proszę powiedzieć „Brak”.', 'Please say the apartment number. If there is no apartment number, please say "none".'],
  invalidNumber: ['Nie rozpoznałam numeru. Proszę podać sam numer, z literą, jeśli występuje.', 'I could not recognize the number. Please say only the number, including its letter if present.'],
  problem: ['Proszę opisać awarię.', 'Please describe the fault.'],
  unheard: ['Nie usłyszałem odpowiedzi. Spróbuj ponownie.', 'I did not hear an answer. Please try again.'],
  wait: ['Dziękujemy. Chwilę proszę, sprawdzam zgłoszenie.', 'Thank you. Please wait while I check your report.'],
  consultant: ['Łączę z konsultantem.', 'Connecting you to a consultant.'],
  unavailable: ['Konsultant jest niedostępny. Możesz zgłosić awarię automatycznie.', 'The consultant is unavailable. You can report the fault automatically.'],
  retry: ['Dobrze, podajmy adres jeszcze raz.', 'Let us enter the address again.'],
  uncertain: ['Zapisaliśmy zgłoszenie z informacją, że adres wymaga weryfikacji.', 'Your report has been recorded. The address needs verification.'],
  outside: ['Niestety, podany adres nie znajduje się w obszarze naszej obsługi.', 'Unfortunately, the address is outside our service area.'],
};

const IDENTITY_TITLES = new Set('dr doktora doktor ks ksiedza ksiadz sw swietego swietej gen generala general prof profesora profesor im imienia kard kardynala bp biskupa pralata mjr majora plk pulkownika kpt kapitana por porucznika inz inzyniera'.split(' '));
const IDENTITY_GIVEN_NAMES = new Set('adam adama antoni antoniego jan jana jozef jozefa juliusz juliusza jurij jurija maria marii piotr piotra roman romana stanislaw stanislawa teodor teodora walerian waleriana wiktor wiktora wincenty wincentego witold witolda wojciech wojciecha'.split(' '));
const identityStreetTokens = street => normalize(street)
  .replace(/^(?:ul|ulica|al|aleja|aleje|pl|plac|os|osiedle|street)\s+/, '')
  .split(' ').filter(token => token && !IDENTITY_TITLES.has(token));

function samePhysicalAddress(a, b) {
  if (!a || !b || !sameAddress(a, b)) return false;
  const left = identityStreetTokens(a.street), right = identityStreetTokens(b.street);
  // Suffix aliases must never erase the number in "1 Maja" or "3 Maja".
  if (left.filter(token => /\d/.test(token)).join(' ') !== right.filter(token => /\d/.test(token)).join(' ')) return false;
  if (left.length === right.length) return left.every((token, index) => token === right[index]);
  const [shorter, longer] = left.length < right.length ? [left, right] : [right, left];
  if (!shorter.length || !shorter.every((token, index) => token === longer[longer.length - shorter.length + index])) return false;
  // Only a known given name can expand a surname alias. Distinct full names
  // remain distinct addresses even if both share a shorter surname alias.
  return longer.slice(0, longer.length - shorter.length).every(token => IDENTITY_GIVEN_NAMES.has(token))
    && shorter.some(token => /[a-z]/.test(token) && !/^(?:i|ii|iii|iv|v|vi|vii|viii|ix|x)$/.test(token));
}

function uniqueLiteralCandidate(parsed) {
  const candidates = parsed.candidates.filter(candidate => !candidate.approximate && samePhysicalAddress(candidate, parsed.data));
  if (!candidates.length) return null;
  // Pairwise comparison prevents a short alias from bridging two different
  // streets named after people who share a surname. Unrelated fuzzy suggestions
  // do not make an explicitly provided, known address uncertain.
  if (!candidates.every((candidate, index) => candidates.slice(index + 1).every(other => samePhysicalAddress(candidate, other)))) return null;
  return candidates[0];
}

function phoneInput(s) {
  return { source: 'phone', language: s.language || 'pl', city: s.city || '', street: s.street || '',
    ...(s.addressFormat === 'separate' ? { addressFormat: 'separate', number: s.number || '', flat: s.flat || '' } : {}),
    problem: s.problem || '' };
}

function createApp({ env = process.env, http = axios, addresses = loadAddresses(), logger = console,
  retryDelay = 250, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const app = express();
  app.use(express.urlencoded({ extended: false })); app.use(express.json());
  const base = (env.BASE_URL || 'https://pogotowie-production.up.railway.app').replace(/\/$/, '');
  const sessions = new Map(), pending = new Set();
  const smsClaims = new Map();
  const smsRetentionMs = 24 * 3600000;
  const pruneSmsClaims = () => {
    const cutoff = Date.now() - smsRetentionMs;
    for (const [id, claim] of smsClaims) if (!claim.inFlight && claim.createdAt <= cutoff) smsClaims.delete(id);
  };
  const excluded = (env.EXCLUDED_NUMBERS || '').split(',').map(s => s.trim()).filter(Boolean);
  const consultant = env.CONSULTANT_PHONE || env.FORWARD_TO;
  const say = (xml, s, text) => xml.say(LANG[s.language || 'pl'], text);
  const tr = (s, key) => TEXT[key][s.language === 'en' ? 1 : 0];
  const redirect = (xml, route) => xml.redirect({ method: 'POST' }, `${base}${route}`);
  const reply = (res, xml) => res.type('text/xml').send(xml.toString());
  const gather = (xml, route, options = {}) => xml.gather({
    input: 'dtmf', numDigits: 1, finishOnKey: '', timeout: 8, actionOnEmptyResult: true,
    action: `${base}${route}`, method: 'POST', ...options,
  });
  const session = req => {
    const sid = req.body.CallSid;
    if (!sessions.has(sid)) sessions.set(sid, { callerPhone: req.body.From || '', language: null, languageAttempts: 0 });
    const s = sessions.get(sid); s.updatedAt = Date.now(); return s;
  };
  const track = promise => {
    pending.add(promise); promise.finally(() => pending.delete(promise)).catch(() => {}); return promise;
  };
  const safeLog = (service, err) => logger.error(`${service}: ${err.code || err.response?.status || 'FAILED'}`);
  const logMenu = (req, event, choice = '') => {
    const call = createHash('sha256').update(String(req.body.CallSid || '')).digest('hex').slice(0, 12);
    // Track menu progress without phone numbers, addresses or speech contents.
    logger.info?.(`${event} call=${call}${choice ? ` choice=${choice}` : ''}`);
  };
  const arrival = () => new Date(Date.now() + (Number(env.DOJAZD_MINUT) || 60) * 60000)
    .toLocaleTimeString('pl-PL', { timeZone: 'Europe/Warsaw', hour: '2-digit', minute: '2-digit', hour12: false });

  const transientNetworkErrors = new Set(['ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ERR_NETWORK']);
  const responseStatus = err => Number(err.response?.status || 0);
  async function retryNotification(send, retryable) {
    for (let attempt = 0; ; attempt++) {
      try { return await send(); }
      catch (err) {
        const retryAfter = Number(err.response?.data?.parameters?.retry_after ?? err.response?.headers?.['retry-after'] ?? 0) * 1000;
        const wait = Math.max(Math.max(0, Number(retryDelay) || 0) * 2 ** attempt, Number.isFinite(retryAfter) ? retryAfter : 0);
        // Never start a new budget on a webhook retry or wait indefinitely for rate limits.
        if (attempt >= 2 || !retryable(err) || wait > 30000) throw err;
        await sleep(wait);
      }
    }
  }
  async function telegram(text, thread) {
    const payload = { chat_id: env.TELEGRAM_CHAT_ID, text };
    if (thread) payload.message_thread_id = Number(thread);
    // Telegram accepts up to 4096 characters; retain long original reports in parts.
    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i += 4000) {
      // Retry the current part only: previous successful parts are not resent.
      await retryNotification(async () => {
        const result = await http.post(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`,
          { ...payload, text: chars.slice(i, i + 4000).join('') }, { timeout: 10000 });
        if (!result.data?.ok) throw Object.assign(new Error('TELEGRAM_REJECTED'), {
          code: 'TELEGRAM_REJECTED', response: { status: result.data?.error_code || result.status, data: result.data },
        });
      }, err => responseStatus(err) === 429 || responseStatus(err) >= 500 && responseStatus(err) <= 599
        || !err.response && transientNetworkErrors.has(err.code));
    }
  }
  async function sms(phone, text) {
    if (!phone) return;
    await retryNotification(async () => {
      try {
        const result = await http.post('https://api.smsapi.pl/sms.do', new URLSearchParams({
          to: phone.replace(/^\+/, ''), message: text, format: 'json', encoding: 'utf-8',
        }), { headers: { Authorization: `Bearer ${env.SMSAPI_TOKEN}`, 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 10000 });
        let data = result.data;
        if (typeof data === 'string') {
          const failure = data.trim().match(/^ERROR\s*:\s*(\d+)\b/i);
          if (failure) data = { error: Number(failure[1]) };
          else if (/^\s*OK:/i.test(data)) return;
          else { try { data = JSON.parse(data); } catch { data = null; } }
        }
        const list = Array.isArray(data?.list) ? data.list : [];
        const apiError = [data?.error, ...list.map(item => item?.error)]
          .find(value => value != null && value !== '' && Number(value) !== 0);
        if (apiError != null) {
          // SMSAPI documents 200/202 as failed submissions that may be retried.
          // Auth/number errors are terminal; any partially accepted batch is never repeated.
          const partial = Number(data?.count) > 0 || list.some(item => item?.id && (item.error == null || Number(item.error) === 0));
          throw Object.assign(new Error('SMSAPI_REJECTED'), {
            code: /^\d+$/.test(String(apiError)) ? `SMSAPI_${apiError}` : 'SMSAPI_REJECTED',
            smsApiFailure: true, retryableSms: !partial && [200, 202].includes(Number(apiError)), deliveryUncertain: partial,
          });
        }
        const accepted = Number(data?.count) > 0 && list.some(item => String(item?.id ?? '').trim()
          && (item.error == null || Number(item.error) === 0));
        if (!accepted)
          throw Object.assign(new Error('SMSAPI_INVALID_RESPONSE'), { code: 'SMSAPI_INVALID_RESPONSE', smsApiFailure: true, deliveryUncertain: true });
      } catch (err) {
        // A timeout may happen after the provider accepted the POST. Do not send it twice.
        if (!err.smsApiFailure && (!err.response || [408, 504].includes(responseStatus(err)))) err.deliveryUncertain = true;
        throw err;
      }
    }, err => !err.deliveryUncertain && (err.retryableSms || responseStatus(err) === 429
      || responseStatus(err) >= 500 && responseStatus(err) <= 599 && responseStatus(err) !== 504));
  }
  function report(s, source) {
    const p = s.parsed;
    const uncertain = !p.confirmed || p.issues.length > 0;
    const firma = p.confirmed && !uncertain ? p.candidate?.company : null;
    const served = uncertain ? 'NIEUSTALONE' : firma ? 'TAK' : 'NIE';
    const companies = p.candidate ? [...new Set(p.candidates.filter(a => samePhysicalAddress(a, p.candidate)).map(a => a.company))] : [];
    const data = p.confirmed && p.candidate ? { ...p.data, ...p.candidate } : p.data;
    const adres = formatAddress(data);
    const text = `Nowe zgłoszenie (${source}):\nFirma: ${firma || 'NIEZNANA'}\nTelefon: ${s.callerPhone}\nAdres: ${adres}\nAwaria: ${p.data.problem || 'BRAK'}\nObsługiwany: ${served}`
      + (companies.length > 1 ? `\nInformacja: ten sam adres występuje w kilku listach firm: ${companies.join(', ')}` : '')
      + (uncertain ? `\nNiepewność: ${[...p.issues, ...(!p.confirmed ? ['adres niepotwierdzony'] : [])].join('; ')}` : '')
      + (source === 'SMS' ? `\nOryginalny SMS: ${p.original.text}`
        : p.original.addressFormat === 'separate'
          ? `\nOryginalne miasto: ${p.original.city}\nOryginalna ulica: ${p.original.street}\nOryginalny numer budynku: ${p.original.number}\nOryginalny numer mieszkania: ${p.original.flat}\nOryginalny opis awarii: ${p.original.problem}`
          : `\nOryginalne miasto: ${p.original.city}\nOryginalna ulica i numery: ${p.original.street}\nOryginalny opis awarii: ${p.original.problem}`);
    return { text, firma, served, adres };
  }
  async function notify(s, source = 'tel') {
    // Set synchronously: webhook retries and hang-up callbacks must not duplicate reports.
    if (s.notified || !s.parsed) return;
    s.notified = true;
    const r = report(s, source);
    const jobs = [telegram(r.text, env.TELEGRAM_THREAD_ALL)];
    if (r.served === 'TAK' && env.TELEGRAM_THREAD_WORKERS !== env.TELEGRAM_THREAD_ALL)
      jobs.push(telegram(r.text, env.TELEGRAM_THREAD_WORKERS));
    const english = s.language === 'en';
    const message = r.served === 'TAK'
      ? (english ? `Thank you for your report.\nAddress: ${r.adres}\nCompany: ${r.firma}\nEstimated arrival by ${arrival()}.` : `Dziękujemy za zgłoszenie.\nAdres: ${r.adres}\nFirma: ${r.firma}\nPrzewidywany dojazd do godziny ${arrival()}.`)
      : r.served === 'NIE'
        ? (english ? `Unfortunately, we do not service this address:\n${r.adres}\nPlease contact us again if the address is incorrect.` : `Przepraszamy, nie obsługujemy tego adresu:\n${r.adres}\nJeżeli adres jest nieprawidłowy, prosimy o ponowny kontakt.`)
        : (english ? `Your report has been recorded. The address needs verification:\n${r.adres}` : `Zgłoszenie zapisano. Adres wymaga weryfikacji:\n${r.adres}`);
    jobs.push(sms(s.callerPhone, message));
    const results = await Promise.allSettled(jobs);
    results.forEach((r, i) => { if (r.status === 'rejected') safeLog(i === jobs.length - 1 ? 'SMS' : 'Telegram', r.reason); });
    s.notificationFailed = results.some(r => r.status === 'rejected');
    s.notificationUncertain = results.some(r => r.status === 'rejected' && r.reason.deliveryUncertain);
  }
  function languageMenu(xml) {
    const g = gather(xml, '/voice/language');
    g.say(LANG.pl, 'Aby rozmawiać po polsku, naciśnij 1.'); g.say(LANG.en, 'For English, press 2.');
  }
  function serviceMenu(xml, s) { say(gather(xml, '/voice/menu'), s, tr(s, 'menu')); }
  function question(xml, s, key, action) {
    const hints = key === 'city' ? [...new Set(addresses.map(a => a.city))]
      : ['street', 'legacyStreet'].includes(key) ? [...new Set(addresses.filter(a => normalize(a.city) === normalize(s.city)).map(a => a.street))]
        : key === 'flat' ? ['Brak', 'none'] : [];
    say(gather(xml, action, { input: 'speech', language: LANG[s.language || 'pl'].language, speechTimeout: 2, timeout: 10,
      ...(hints.length ? { hints: hints.filter(h => h.length <= 100).slice(0, 500).join(',') } : {}) }), s, tr(s, key));
  }
  function confirmation(xml, s) {
    const p = s.parsed, candidate = p.candidates[p.candidateIndex || 0]; p.candidate = candidate;
    const data = candidate ? { ...p.data, ...candidate } : p.data;
    const address = s.language === 'en'
      ? `${data.city || 'unknown city'}, ${data.street || 'unknown street'}, building ${data.number || 'unknown'}${data.flat ? `, apartment ${data.flat}` : ''}`
      : `${data.city || 'brak miasta'}, ulica ${data.street || 'brak ulicy'}, numer ${data.number || 'brak'}${data.flat ? `, mieszkanie ${data.flat}` : ''}`;
    const multiple = p.candidates.length > 1;
    const prompt = s.language === 'en'
      ? `${multiple ? 'Several addresses match. ' : candidate?.approximate ? 'I found a similar address. ' : ''}Is the address ${address}? Press 1 to confirm, 2 for ${multiple ? 'the next address or to enter it again' : 'correction'}, or 3 to save the report with an uncertain address.`
      : `${multiple ? 'Pasuje kilka adresów. ' : candidate?.approximate ? 'Znalazłem podobny adres. ' : ''}Czy adres to ${address}? Naciśnij 1, aby potwierdzić, 2, aby ${multiple ? 'sprawdzić kolejny adres lub podać go ponownie' : 'poprawić adres'}, lub 3, aby zapisać zgłoszenie z niepewnym adresem.`;
    say(gather(xml, '/voice/potwierdz'), s, prompt);
  }
  function prepare(data, original, issues = []) {
    let candidates = findCandidates(data, addresses);
    if (!candidates.length && original.addressFormat === 'separate') {
      // Some callers repeat the building while answering the street question.
      // Offer a known address only when the independently supplied numbers agree.
      // Exact full street names (including streets ending in digits) win above.
      const combined = splitStreet(original.street);
      if (combined && combined.number === data.number && (!combined.flat || combined.flat === data.flat)) {
        candidates = findCandidates({ ...data, street: combined.street }, addresses)
          .map(candidate => ({ ...candidate, approximate: true }));
      }
    }
    return { data, original, issues: [...issues, ...(['city', 'street', 'number'].some(k => !data[k]) ? ['niepełny adres'] : []), ...(!data.problem ? ['brak opisu awarii'] : [])],
      candidates, candidateIndex: 0, confirmed: false };
  }
  function finish(xml, s) {
    const r = report(s, 'tel');
    if (r.served === 'TAK') say(xml, s, s.language === 'en' ? `Thank you for your report. Estimated arrival by ${arrival()}.` : `Dziękujemy za zgłoszenie. Przewidywany dojazd do godziny ${arrival()}.`);
    else say(xml, s, tr(s, r.served === 'NIE' ? 'outside' : 'uncertain'));
    xml.hangup(); track(notify(s));
  }
  app.get('/health', (req, res) => res.json({ ok: true }));
  app.use('/voice', (req, res, next) => { if (!req.body.CallSid) return res.status(400).send('CallSid required'); next(); });
  app.post('/voice', (req, res) => {
    const xml = new VoiceResponse();
    logMenu(req, 'call_started');
    if (excluded.includes(req.body.From || '')) { if (env.FORWARD_TO) xml.dial(env.FORWARD_TO); else xml.hangup(); }
    else { const s = session(req); if (s.language) serviceMenu(xml, s); else languageMenu(xml); }
    reply(res, xml);
  });
  app.post('/voice/language', (req, res) => {
    const s = session(req), xml = new VoiceResponse();
    if (!s.language) {
      if (req.body.Digits === '1') s.language = 'pl';
      else if (req.body.Digits === '2') s.language = 'en';
      else if (++s.languageAttempts >= 2) s.language = 'pl';
    }
    if (s.language) serviceMenu(xml, s); else languageMenu(xml);
    logMenu(req, 'language_menu', s.language || 'retry');
    reply(res, xml);
  });
  app.post('/voice/menu', (req, res) => {
    const s = session(req), xml = new VoiceResponse();
    logMenu(req, 'service_menu', req.body.Digits === '1' ? 'report'
      : req.body.Digits === '2' && consultant ? 'consultant' : req.body.Digits ? 'invalid' : 'empty');
    if (req.body.Digits === '1') redirect(xml, '/voice/awaria');
    else if (req.body.Digits === '2' && consultant) {
      say(xml, s, tr(s, 'consultant'));
      xml.dial({ action: `${base}/voice/po_polaczeniu`, method: 'POST', timeout: 30 }).number(consultant);
    } else { say(xml, s, tr(s, 'invalid')); serviceMenu(xml, s); }
    reply(res, xml);
  });
  app.post('/voice/po_polaczeniu', (req, res) => {
    const s = session(req), xml = new VoiceResponse();
    if (req.body.DialCallStatus === 'completed') xml.hangup();
    else { say(xml, s, tr(s, 'unavailable')); redirect(xml, '/voice/awaria'); }
    reply(res, xml);
  });
  app.post('/voice/awaria', (req, res) => {
    const s = session(req), xml = new VoiceResponse();
    s.addressFormat = 'separate';
    question(xml, s, 'city', '/voice/krok2'); reply(res, xml);
  });
  // Empty speech repeats the same question without overwriting previous fields.
  for (const [route, field, current, next, action] of [
    ['/voice/krok2', 'city', 'city', 'street', '/voice/ulica'],
    ['/voice/ulica', 'street', 'street', 'number', '/voice/numer-budynku'],
    ['/voice/numer-budynku', 'number', 'number', 'flat', '/voice/numer-mieszkania'],
    ['/voice/numer-mieszkania', 'flat', 'flat', 'problem', '/voice/krok4'],
    // Keep callbacks already issued to calls before deployment functional.
    ['/voice/krok3', 'street', 'legacyStreet', 'problem', '/voice/krok4'],
    ['/voice/krok4', 'problem', 'problem', null, null],
  ]) app.post(route, (req, res) => {
    const s = session(req), xml = new VoiceResponse(), value = (req.body.SpeechResult || '').trim();
    if (!value) { say(xml, s, tr(s, 'unheard')); question(xml, s, current, route); }
    else {
      if (field === 'number' || field === 'flat') {
        const parsedNumber = parseSpokenNumber(value);
        if (!parsedNumber || field === 'number' && parsedNumber.empty) {
          say(xml, s, tr(s, 'invalidNumber')); question(xml, s, current, route);
          return reply(res, xml);
        }
      }
      if (route === '/voice/krok3') { delete s.addressFormat; delete s.number; delete s.flat; }
      if (route === '/voice/ulica') s.addressFormat = 'separate';
      s[field] = value;
      if (next) question(xml, s, next, action);
      else { say(xml, s, tr(s, 'wait')); redirect(xml, '/voice/przetworz'); }
    }
    reply(res, xml);
  });
  app.post('/voice/przetworz', async (req, res) => {
    const s = session(req), xml = new VoiceResponse();
    if (s.notified) { xml.hangup(); return reply(res, xml); }
    if (!s.parsed) {
      const original = phoneInput(s);
      // Share the in-flight request if Twilio retries while AI is processing.
      s.processing ||= (async () => {
        try { s.parsed = prepare(await extractData(http, env, original), original); }
        catch (err) { safeLog('AI', err); s.parsed = prepare(fallbackData(original), original, ['błąd odczytu lub tłumaczenia AI']); }
      })();
      await s.processing;
    }
    if (s.ended) { track(notify(s)); xml.hangup(); } else confirmation(xml, s);
    reply(res, xml);
  });
  app.post('/voice/potwierdz', (req, res) => {
    const s = session(req), xml = new VoiceResponse(), p = s.parsed;
    if (s.notified) xml.hangup();
    else if (!p) redirect(xml, '/voice/awaria');
    else if (req.body.Digits === '1') {
      p.confirmed = true;
      // Multiple company rows are informational: the physical address is served.
      if (p.candidate) p.companyConflict = p.candidates.some(a => a.company !== p.candidate.company
        && samePhysicalAddress(a, p.candidate));
      finish(xml, s);
    } else if (req.body.Digits === '2') {
      p.confirmationAttempts = 0;
      if (p.candidateIndex + 1 < p.candidates.length) { p.candidateIndex++; confirmation(xml, s); }
      else if ((s.addressRetries || 0) < 1) {
        s.addressRetries = (s.addressRetries || 0) + 1;
        // Retain rejected data until replacement input has been processed.
        s.previousParsed = p; delete s.parsed; delete s.processing;
        for (const field of ['city', 'street', 'number', 'flat', 'problem']) delete s[field];
        say(xml, s, tr(s, 'retry')); redirect(xml, '/voice/awaria');
      } else { p.issues.push('nie udało się potwierdzić adresu po ponownym podaniu'); finish(xml, s); }
    } else if (req.body.Digits === '3' || (p.confirmationAttempts = (p.confirmationAttempts || 0) + 1) >= 2) finish(xml, s);
    else { say(xml, s, tr(s, 'invalid')); confirmation(xml, s); }
    reply(res, xml);
  });
  app.post('/voice/status', (req, res) => {
    const s = sessions.get(req.body.CallSid);
    if (s && ['completed', 'canceled', 'failed', 'busy', 'no-answer'].includes(req.body.CallStatus)) {
      s.ended = true;
      if (!s.parsed && !s.processing) {
        // A correction may already contain new answers. Keep those answers;
        // restore the rejected address only if no replacement was supplied.
        if (s.city || s.street || s.number || s.flat || s.problem) {
          const original = phoneInput(s);
          s.parsed = prepare(fallbackData(original), original, ['rozmowa przerwana przed odczytem i potwierdzeniem danych']);
        } else if (s.previousParsed) s.parsed = s.previousParsed;
      }
      if (s.parsed && !s.notified) track(notify(s));
    }
    res.sendStatus(204);
  });
  function smsApartmentIssues(text, data) {
    const literal = normalize(text);
    const compactNumber = value => String(value || '').toLowerCase().replace(/\s+/g, '');
    const marker = '(?:(?:numer|nr)\\s+)?(?:mieszkani(?:e|a|u|em)|lokal(?:u)?|apartment|apt|flat|unit)';
    const adjacentMarker = `(?:${marker}|m)`;
    // A separated suffix is allowed, but common Polish prepositions following
    // an apartment ("18 z klatki", "18 i ...", "18 w ...") are not letters.
    const flatToken = '\\d+(?:[a-z]|\\s+(?![iwz](?=\\s|$))[a-z])?';
    const flats = new Set();
    const issues = [];
    const street = normalize(data.street);
    if (street) {
      const escapedStreet = street.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      // Only address-adjacent pairs are interpreted here; a fault description
      // containing e.g. "24/7" is not an apartment specification.
      const pairs = new RegExp(`(?:^|[^a-z0-9])${escapedStreet}\\s+(\\d+(?:\\s*[a-z])?)\\s*(?:/|przez|${adjacentMarker})\\s*(?:(?:numer|nr)\\s*)?(${flatToken})(?=$|[^a-z0-9])`, 'gi');
      for (const match of literal.matchAll(pairs)) {
        if (compactNumber(match[1]) !== compactNumber(data.number)) issues.push('numer budynku przy numerze mieszkania z SMS wymaga weryfikacji');
        flats.add(compactNumber(match[2]));
      }
    }
    // Short "m" is meaningful only next to the address; elsewhere "m2" can
    // describe the area of a leak rather than an apartment number.
    const labelled = new RegExp(`(?:^|[^a-z0-9])${marker}\\s*(?:(?:numer|nr)\\s*)?(${flatToken})(?=$|[^a-z0-9])`, 'gi');
    for (const match of literal.matchAll(labelled)) flats.add(compactNumber(match[1]));
    const flat = compactNumber(data.flat);
    if (flats.size > 1 || flats.size === 1 && !flats.has(flat)) issues.push('numer mieszkania z SMS jest inny lub został pominięty przez AI');
    else if (!flats.size && flat) issues.push('numer mieszkania odczytany przez AI nie ma jednoznacznego potwierdzenia w SMS');
    return [...new Set(issues)];
  }

  app.post('/sms', (req, res) => {
    const receivedId = [req.body.MessageSid, req.body.SmsSid].find(value => typeof value === 'string' && value.trim());
    const id = receivedId?.trim();
    pruneSmsClaims();
    res.type('text/xml').send('<Response></Response>');
    if (id && smsClaims.has(id)) return;
    // Claim synchronously before any AI/network await. Missing IDs deliberately
    // retain compatibility and are never deduplicated by phone or message text.
    const claim = id ? { createdAt: Date.now(), inFlight: true } : null;
    if (claim) smsClaims.set(id, claim);
    const processing = (async () => {
      const original = { source: 'sms', text: req.body.Body || '' };
      const s = { callerPhone: req.body.From || '', language: 'pl' };
      try {
        s.parsed = prepare(await extractData(http, env, original), original);
        // SMS has no confirmation step. Only a unique literal match is trusted.
        const p = s.parsed;
        const literal = normalize(original.text);
        if (!literal.includes(normalize(p.data.city)) || !literal.includes(normalize(p.data.street)))
          p.issues.push('nazwy adresu odczytane przez AI nie występują dosłownie w SMS');
        if (p.data.number && !new RegExp(`(^|[^0-9a-z])${p.data.number}($|[^0-9a-z])`, 'i').test(literal))
          p.issues.push('numer budynku z SMS wymaga weryfikacji');
        p.issues.push(...smsApartmentIssues(original.text, p.data));
        const candidate = uniqueLiteralCandidate(p);
        if (candidate && p.issues.length === 0) {
          p.candidate = candidate; p.confirmed = true;
          p.companyConflict = p.candidates.some(a => a.company !== candidate.company && samePhysicalAddress(a, candidate));
        }
        else if (!p.candidates.length && p.issues.length === 0) p.confirmed = true;
      } catch (err) {
        safeLog('AI SMS', err);
        s.parsed = prepare({ city: '', street: '', number: '', flat: '', problem: 'Nie udało się odczytać SMS; patrz oryginał.' }, original, ['błąd odczytu AI']);
      }
      await notify(s, 'SMS');
    })().catch(err => safeLog('SMS handler', err)).finally(() => { if (claim) claim.inFlight = false; });
    track(processing);
  });
  app.locals.sessions = sessions;
  app.locals.pruneSessions = () => {
    for (const [sid, s] of sessions) if (s.updatedAt < Date.now() - 24 * 3600000) sessions.delete(sid);
    pruneSmsClaims();
  };
  app.locals.waitForIdle = async () => { while (pending.size) await Promise.allSettled([...pending]); };
  return app;
}
if (require.main === module) {
  if (process.argv[2] === 'test') console.log(JSON.stringify(findCandidates({ city: process.argv[3], street: process.argv[4], number: process.argv[5] }, loadAddresses()), null, 2));
  else {
    const app = createApp();
    setInterval(app.locals.pruneSessions, 3600000).unref();
    app.listen(process.env.PORT || 3000, () => console.log('Serwer uruchomiony'));
  }
}
module.exports = { createApp, LANG };
