'use strict';

/**
 * Study-site bridge.
 *
 * Answers WhatsApp questions about the user's study website (timetable,
 * sessions, subjects, quiz of the day) by calling its JSON API. Set
 * STUDY_ENABLED=true and STUDY_API_URL=http://your-site/api/study in .env.
 *
 * The expected contract is documented in STUDY-INTEGRATION.md. Any of these
 * shapes is accepted for a reply:
 *   "text"                       -> used verbatim
 *   { text } / { reply } / { message } -> used verbatim
 *   { items: [...] } / [...]     -> rendered as a bullet list
 *   { days: { monday: [...] } }  -> rendered per day
 */

const axios = require('axios');

const CACHE = new Map();

function cfg() {
  return {
    enabled: String(process.env.STUDY_ENABLED || 'false') === 'true',
    base: String(process.env.STUDY_API_URL || '').replace(/\/+$/, ''),
    key: process.env.STUDY_API_KEY || '',
    timeout: Number(process.env.STUDY_TIMEOUT_MS || 8000),
    cacheMs: Number(process.env.STUDY_CACHE_MS || 60000)
  };
}

function normalise(text) {
  return String(text || '')
    .trim()
    .replace(/^[.!/]/, '')
    .trim()
    .toLowerCase();
}

function headers() {
  const { key } = cfg();
  return key ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {};
}

async function call(method, path, params = null, body = null) {
  const { base, timeout, cacheMs } = cfg();
  const cacheKey = `${method} ${path} ${JSON.stringify(params || {})}`;
  const hit = CACHE.get(cacheKey);
  if (hit && Date.now() - hit.at < cacheMs) return hit.value;

  const response = await axios({
    method,
    url: `${base}${path}`,
    params: params || undefined,
    data: body || undefined,
    headers: { 'Content-Type': 'application/json', ...headers() },
    timeout
  });

  CACHE.set(cacheKey, { at: Date.now(), value: response.data });
  return response.data;
}

function renderValue(value, depth = 0) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => `• ${renderValue(item, depth + 1)}`).join('\n');
  }
  if (typeof value === 'object') {
    return Object.entries(value)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k, v]) => `${k}: ${renderValue(v, depth + 1)}`)
      .join('\n');
  }
  return '';
}

/** Turns whatever the site returned into a short WhatsApp-friendly text. */
function render(data) {
  if (data === null || data === undefined) return null;
  if (typeof data === 'string') return data.trim() || null;
  if (Array.isArray(data)) return data.length ? renderValue(data) : null;

  for (const key of ['text', 'reply', 'message', 'answer']) {
    if (typeof data[key] === 'string' && data[key].trim()) return data[key].trim();
  }
  if (Array.isArray(data.items)) return renderValue(data.items);
  if (data.days && typeof data.days === 'object') {
    return Object.entries(data.days)
      .filter(([, v]) => (Array.isArray(v) ? v.length : v))
      .map(([day, items]) => `*${day}*\n${Array.isArray(items) ? renderValue(items) : renderValue(items)}`)
      .join('\n\n');
  }
  if (data.data !== undefined) return render(data.data);

  const rendered = renderValue(data);
  return rendered.trim() || null;
}

const HELP = [
  '*Msix Study*',
  '',
  '• *.timetable* — today, or *.timetable mon* / *.timetable 2026-12-05*',
  '• *.sessions* — your study sessions; *.sessions maths* to filter',
  '• *.subjects* — the subjects you are taking',
  '• *.quiz* — quiz of the day',
  '• *.quiz answer 2* — answer the current quiz',
  '• *.study <question>* — ask your study site anything',
  '',
  'Powered by your study website. Change STUDY_API_URL to point at it.'
].join('\n');

function matchCommand(text) {
  const t = normalise(text);
  if (!t) return null;

  let m = t.match(/^timetable(?:\s+(.+))?$/);
  if (m) return { kind: 'timetable', arg: m[1] || 'today' };

  m = t.match(/^(?:time\s*table|schedule|classes)(?:\s+(.+))?$/);
  if (m) return { kind: 'timetable', arg: m[1] || 'today' };

  m = t.match(/^(?:my\s+)?(?:sessions?|study\s*sessions?)(?:\s+(.+))?$/);
  if (m) return { kind: 'sessions', arg: m[1] || '' };

  m = t.match(/^(?:my\s+)?(?:subjects?|courses?)$/);
  if (m) return { kind: 'subjects' };

  m = t.match(/^quiz(?:\s+(?:of\s+the\s+day))?$/);
  if (m) return { kind: 'quiz' };

  m = t.match(/^quiz\s+answer\s+(.+)$/);
  if (m) return { kind: 'quizAnswer', arg: m[1].trim() };

  m = t.match(/^(?:study|ask\s+study)\s+(.+)$/);
  if (m) return { kind: 'ask', arg: m[1].trim() };

  return null;
}

async function reply(sock, message, text) {
  await sock.sendMessage(message.from, { text }, { quoted: message });
}

/**
 * Handles one incoming message.
 * @returns {Promise<boolean>} true when the bridge answered it.
 */
async function handle(sock, message) {
  const { enabled, base } = cfg();
  if (!enabled || !base) return false;

  const body = message.body || message.text || '';
  const command = matchCommand(body);
  if (!command) return false;

  try {
    if (command.kind === 'timetable') {
      const data = await call('get', '/timetable', { day: command.arg });
      const out = render(data);
      await reply(sock, message, out ? `🗓️ *Timetable — ${command.arg}*\n\n${out}` : 'Nothing on the timetable.');
      return true;
    }

    if (command.kind === 'sessions') {
      const data = await call('get', '/sessions', command.arg ? { subject: command.arg } : null);
      const out = render(data);
      await reply(sock, message, out ? `📚 *Study sessions*\n\n${out}` : 'No sessions found.');
      return true;
    }

    if (command.kind === 'subjects') {
      const data = await call('get', '/subjects');
      const out = render(data);
      await reply(sock, message, out ? `📖 *Subjects*\n\n${out}` : 'No subjects found.');
      return true;
    }

    if (command.kind === 'quiz') {
      const data = await call('get', '/quiz/today');
      const out = render(data);
      await reply(sock, message, out ? `🧠 *Quiz of the day*\n\n${out}` : 'No quiz today.');
      return true;
    }

    if (command.kind === 'quizAnswer') {
      const data = await call('post', '/quiz/answer', null, { choice: command.arg });
      const out = render(data);
      await reply(sock, message, out || 'Answer submitted.');
      return true;
    }

    if (command.kind === 'ask') {
      const data = await call('get', '/ask', { q: command.arg });
      const out = render(data);
      await reply(sock, message, out || 'Your study site did not return an answer.');
      return true;
    }
  } catch (error) {
    const reason = error.response ? `HTTP ${error.response.status}` : error.message;
    await reply(sock, message, `⚠️ Study site error: ${reason}\nCheck STUDY_API_URL in .env.`).catch(() => {});
    return true;
  }

  return false;
}

module.exports = { handle, matchCommand, help: HELP };
