// Small shared helpers: hashing, file-type sniffing, money math, dates, a concurrency pool.
import { createHash } from 'node:crypto';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Round to cents (avoids 0.1 + 0.2 drift). */
export const round2 = (n) => (n == null || Number.isNaN(n) ? n : Math.round((Number(n) + Number.EPSILON) * 100) / 100);

/** True when two amounts match within `tol` (default: 2 cents, receipts round each line). */
export const near = (a, b, tol = 0.02) => a != null && b != null && Math.abs(a - b) <= tol + 1e-9;

export const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic', 'image/heif', 'image/bmp', 'image/tiff'];
export const SUPPORTED_EXT = /\.(jpe?g|png|webp|gif|heic|heif|bmp|tiff?|pdf)$/i;

/** Detect the real file type from magic bytes (file extensions on phones and email are unreliable). */
export function sniffMime(buf) {
  if (!buf || buf.length < 12) return null;
  const ascii = (s, e) => buf.subarray(s, e).toString('latin1');
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && ascii(1, 4) === 'PNG') return 'image/png';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (ascii(0, 3) === 'GIF') return 'image/gif';
  if (ascii(0, 5) === '%PDF-') return 'application/pdf';
  if (ascii(0, 2) === 'BM') return 'image/bmp';
  if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') return 'image/tiff';
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12);
    if (/^(heic|heix|hevc|hevx|heim|heis)$/.test(brand)) return 'image/heic';
    if (/^(mif1|msf1|avif)$/.test(brand)) return brand === 'avif' ? null : 'image/heif';
  }
  return null;
}

export function colLetter(index) {
  let n = index + 1;
  let s = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function colIndex(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Quote a tab title for A1 notation: My Tab -> 'My Tab'. */
export const quoteTab = (title) => `'${String(title).replace(/'/g, "''")}'`;

// Google Sheets stores dates as days since 1899-12-30.
const SHEETS_EPOCH_OFFSET = 25569;
const MS_PER_DAY = 86_400_000;

/** "2026-11-14" -> 46340 (date-only, no timezone shift). */
export function isoDateToSerial(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || '');
  if (!m) return null;
  return Date.UTC(+m[1], +m[2] - 1, +m[3]) / MS_PER_DAY + SHEETS_EPOCH_OFFSET;
}

/** Date -> serial in local wall-clock time of `timeZone`. */
export function dateTimeToSerial(date = new Date(), timeZone = 'UTC') {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  const ms = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return ms / MS_PER_DAY + SHEETS_EPOCH_OFFSET;
}

export function serialToIso(serial) {
  return new Date(Math.round((serial - SHEETS_EPOCH_OFFSET) * MS_PER_DAY)).toISOString().replace('T', ' ').slice(0, 16);
}

/** Today's date (YYYY-MM-DD) in a timezone. */
export function todayIn(timeZone = 'UTC', now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Run `fn` over `items` with at most `limit` in flight; keeps input order. */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

export function fmtMoney(n, currency) {
  if (n == null) return '-';
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: currency || 'USD' }).format(n);
  } catch {
    return `${Number(n).toFixed(2)} ${currency || ''}`.trim();
  }
}

/** Strip ``` fences and grab the outermost JSON object of an LLM answer. */
export function parseJsonLoose(text) {
  const t = String(text || '').replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/i, '').trim();
  try {
    return JSON.parse(t);
  } catch {
    const s = t.indexOf('{');
    const e = t.lastIndexOf('}');
    if (s >= 0 && e > s) return JSON.parse(t.slice(s, e + 1));
    throw new Error('answer is not JSON');
  }
}
