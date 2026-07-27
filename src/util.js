import crypto from 'node:crypto';

/* ------------------------------------------------------------------ errors */

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export const badRequest = (msg) => new HttpError(400, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);

/* ------------------------------------------------------------- http bodies */

export function sendJson(res, status, payload) {
  const body = JSON.stringify(payload ?? null);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

export function sendText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

/** Collects a request body, refusing anything over `limit` without buffering it all. */
export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, `Body larger than the ${Math.round(limit / 1024 / 1024)}MB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req, limit = 1024 * 1024) {
  const raw = await readBody(req, limit);
  if (raw.length === 0) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (parsed === null || typeof parsed !== 'object') throw new Error('not an object');
    return parsed;
  } catch {
    throw badRequest('Request body must be valid JSON');
  }
}

/* ------------------------------------------------------------------- dates */

/**
 * Dates are stored as plain `YYYY-MM-DD` strings and all arithmetic happens in
 * UTC. A project's order date is a calendar date, not an instant, so keeping
 * timezones out of it avoids reminders drifting a day either side.
 */
export function today(now = new Date()) {
  return toISODate(now);
}

export function toISODate(date) {
  return date.toISOString().slice(0, 10);
}

export function isISODate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = parseISODate(value);
  return parsed !== null && toISODate(parsed) === value;
}

export function parseISODate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

export function addDays(isoDate, days) {
  const date = parseISODate(isoDate);
  if (!date) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return toISODate(date);
}

/**
 * Adds whole months, keeping the anchor day where the target month allows it.
 * The 31st of January plus one month is the 28th/29th of February, and the run
 * after that returns to the 31st rather than staying stuck on the 28th — which
 * is why callers pass the original anchor day rather than re-deriving it.
 */
export function addMonths(isoDate, months, anchorDay) {
  const date = parseISODate(isoDate);
  if (!date) return null;
  const day = anchorDay || date.getUTCDate();
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + months;
  const lastDayOfTarget = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return toISODate(new Date(Date.UTC(year, month, Math.min(day, lastDayOfTarget))));
}

export function daysBetween(fromISO, toISO) {
  const a = parseISODate(fromISO);
  const b = parseISODate(toISO);
  if (!a || !b) return null;
  return Math.round((b - a) / 86400000);
}

export function nowISO() {
  return new Date().toISOString();
}

/* -------------------------------------------------------------- validation */

export function str(value, { max = 500, trim = true } = {}) {
  if (value === null || value === undefined) return '';
  let out = String(value);
  if (trim) out = out.trim();
  return out.slice(0, max);
}

export function requireStr(value, field, opts) {
  const out = str(value, opts);
  if (!out) throw badRequest(`${field} is required`);
  return out;
}

/** Accepts "125000", "£125,000", "125 000.50" — anything a user might paste in. */
export function parseMoney(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? round2(value) : null;
  const cleaned = String(value).replace(/[^0-9.\-]/g, '');
  if (cleaned === '' || cleaned === '-' || cleaned === '.') return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? round2(num) : null;
}

export function round2(num) {
  return Math.round(num * 100) / 100;
}

export function parseDateInput(value, field) {
  if (value === null || value === undefined || value === '') return null;
  const out = str(value, { max: 10 });
  if (!isISODate(out)) throw badRequest(`${field} must be a date in YYYY-MM-DD format`);
  return out;
}

/**
 * Deliberately permissive: this only guards against obvious typos so a reminder
 * does not silently target a broken address. Real validation is the bounce.
 */
export function parseEmail(value, field = 'Email') {
  const out = str(value, { max: 254 }).toLowerCase();
  if (!out) return '';
  if (!/^[^\s@,;]+@[^\s@,;.]+(\.[^\s@,;.]+)+$/.test(out)) {
    throw badRequest(`${field} does not look like an email address`);
  }
  return out;
}

export function parseId(value, field = 'id') {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) throw badRequest(`Invalid ${field}`);
  return num;
}

export function oneOf(value, allowed, field) {
  const out = str(value);
  if (!allowed.includes(out)) {
    throw badRequest(`${field} must be one of: ${allowed.join(', ')}`);
  }
  return out;
}

export function boolish(value, fallback = false) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

/* ------------------------------------------------------------------- misc */

export function randomId(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Strips anything that could escape the documents directory or upset a filesystem. */
export function safeFilename(name, fallback = 'file') {
  const base = String(name || '')
    .replace(/[\\/]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/^\.+/, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  return base.slice(0, 180) || fallback;
}

/**
 * Header values cannot carry non-ASCII bytes, so the browser percent-encodes
 * filenames and names before sending them. A malformed escape is a bad request,
 * not a server fault, so fall back to the raw value rather than throwing.
 */
export function decodeHeaderValue(value) {
  const raw = str(value, { max: 400 });
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function firstName(fullName, fallback = 'there') {
  const first = str(fullName).split(/\s+/)[0];
  return first || fallback;
}

export function timingSafeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}
