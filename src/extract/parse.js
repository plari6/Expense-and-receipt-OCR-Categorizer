// Parsing of amounts, dates and currencies as they appear on receipts worldwide.

/**
 * "1,234.56" | "1.234,56" | "12,50" | "1 234,56" | "(4.00)" | "4.00-" | "$12" -> number.
 * A lone separator followed by exactly 3 digits ("1,234" / "1.234") is read as thousands
 * unless `decimal` says otherwise.
 */
export function parseAmount(raw, { decimal } = {}) {
  if (raw == null) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  let s = String(raw).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/-\s*$/.test(s) || /^\s*[-−–]/.test(s)) neg = true;
  s = s.replace(/[^\d.,'  ]/g, '').replace(/['  ]/g, '');
  if (!/\d/.test(s)) return null;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  let dec = null;
  if (lastDot >= 0 && lastComma >= 0) dec = lastDot > lastComma ? '.' : ',';
  else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ',';
    const after = s.length - s.lastIndexOf(sep) - 1;
    const count = s.split(sep).length - 1;
    if (decimal) dec = decimal === sep ? sep : null;
    else if (count > 1) dec = null; // 1.234.567
    else dec = after === 3 ? null : sep; // 1,234 -> thousands; 12,50 -> decimal
    if (decimal && decimal === sep && count > 1) dec = null;
  }
  let norm = s;
  if (dec) {
    const other = dec === '.' ? ',' : '.';
    norm = s.split(other).join('');
    const i = norm.lastIndexOf(dec);
    norm = norm.slice(0, i).split(dec).join('') + '.' + norm.slice(i + 1);
  } else {
    norm = s.replace(/[.,]/g, '');
  }
  const n = Number(norm);
  if (!Number.isFinite(n)) return null;
  return neg ? -n : n;
}

/** Amount tokens in a line of text, left to right. */
export function findAmounts(line, opts = {}) {
  const re = /\(?[-−]?\s?(?:[$€£¥₹]|[A-Z]{3}\s)?\s?\d{1,3}(?:[.,' ]\d{3})*(?:[.,]\d{1,2})\)?-?|\(?[-−]?\s?(?:[$€£¥₹])?\s?\d+(?:[.,]\d{1,2})?\)?-?/g;
  const out = [];
  for (const m of line.matchAll(re)) {
    const tok = m[0].trim();
    // Skip percentages and pure integers that look like quantities/codes when decimals are expected.
    const after = line.slice(m.index + m[0].length, m.index + m[0].length + 2);
    if (/^\s?%/.test(after)) continue;
    const v = parseAmount(tok, opts);
    if (v == null) continue;
    out.push({ value: v, text: tok, index: m.index, hasDecimals: /[.,]\d{1,2}\)?-?$/.test(tok) });
  }
  return out;
}

const MONTHS = {
  jan: 1, january: 1, janvier: 1, januar: 1, enero: 1, gennaio: 1, jän: 1,
  feb: 2, february: 2, fevrier: 2, février: 2, februar: 2, febrero: 2, febbraio: 2,
  mar: 3, march: 3, mars: 3, märz: 3, marz: 3, marzo: 3,
  apr: 4, april: 4, avril: 4, abril: 4, aprile: 4,
  may: 5, mai: 5, mayo: 5, maggio: 5,
  jun: 6, june: 6, juin: 6, juni: 6, junio: 6, giugno: 6,
  jul: 7, july: 7, juillet: 7, juli: 7, julio: 7, luglio: 7,
  aug: 8, august: 8, aout: 8, août: 8, agosto: 8,
  sep: 9, sept: 9, september: 9, septembre: 9, septiembre: 9, settembre: 9,
  oct: 10, october: 10, octobre: 10, oktober: 10, octubre: 10, ottobre: 10, okt: 10,
  nov: 11, november: 11, novembre: 11, noviembre: 11,
  dec: 12, december: 12, decembre: 12, décembre: 12, dezember: 12, diciembre: 12, dicembre: 12, dez: 12,
};

const pad = (n) => String(n).padStart(2, '0');
const valid = (y, m, d) => {
  if (y < 100) y += 2000;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

/**
 * First date found in text -> "YYYY-MM-DD".
 * `dayFirst`: how to read 03/11/2026 (true = 3 Nov). Dotted dates (03.11.2026) are always day-first.
 * Impossible readings flip automatically (13/02 is always day-first).
 */
export function parseDate(text, { dayFirst = true } = {}) {
  if (!text) return null;
  const s = String(text);
  let m = /\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(s);
  if (m) return valid(+m[1], +m[2], +m[3]);
  m = /\b(\d{1,2})\.(\d{1,2})\.(\d{2,4})\b/.exec(s);
  if (m) return valid(+m[3], +m[2], +m[1]);
  m = /\b(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})\b/.exec(s);
  if (m) {
    const a = +m[1];
    const b = +m[2];
    const y = +m[3];
    if (a > 12) return valid(y, b, a);
    if (b > 12) return valid(y, a, b);
    return dayFirst ? valid(y, b, a) : valid(y, a, b);
  }
  const monthRe = Object.keys(MONTHS).sort((x, y) => y.length - x.length).join('|');
  m = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th|er)?\\.?\\s+(${monthRe})\\.?,?\\s+(\\d{2,4})\\b`, 'i').exec(s);
  if (m) return valid(+m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  m = new RegExp(`\\b(${monthRe})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{2,4})\\b`, 'i').exec(s);
  if (m) return valid(+m[3], MONTHS[m[1].toLowerCase()], +m[2]);
  return null;
}

export function parseTime(text) {
  const m = /\b([01]?\d|2[0-3])[:h]([0-5]\d)(?::([0-5]\d))?\s*(am|pm|AM|PM)?\b/.exec(String(text || ''));
  if (!m) return null;
  let h = +m[1];
  const ap = m[4]?.toLowerCase();
  if (ap === 'pm' && h < 12) h += 12;
  if (ap === 'am' && h === 12) h = 0;
  return `${pad(h)}:${m[2]}`;
}

const SYMBOLS = { '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR', '₩': 'KRW', '₺': 'TRY', '₽': 'RUB', 'R$': 'BRL', 'C$': 'CAD', 'CA$': 'CAD', 'A$': 'AUD', 'AU$': 'AUD', 'NZ$': 'NZD', 'HK$': 'HKD', 'S$': 'SGD', 'CHF': 'CHF', 'Fr.': 'CHF', 'zł': 'PLN', 'kr': 'SEK', 'AED': 'AED', 'د.إ': 'AED', 'SAR': 'SAR', '﷼': 'SAR' };
export const ISO_CURRENCIES = new Set(['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'CHF', 'JPY', 'CNY', 'INR', 'SGD', 'HKD', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'RON', 'TRY', 'AED', 'SAR', 'QAR', 'KWD', 'BHD', 'OMR', 'EGP', 'MAD', 'ZAR', 'BRL', 'MXN', 'ARS', 'CLP', 'COP', 'KRW', 'THB', 'MYR', 'IDR', 'PHP', 'VND', 'ILS', 'RUB', 'UAH', 'NGN', 'KES']);

/** Currency from a code ("eur", "EUR") or symbol ("€", "C$"). */
export function normalizeCurrency(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const up = s.toUpperCase();
  if (ISO_CURRENCIES.has(up)) return up;
  if (SYMBOLS[s]) return SYMBOLS[s];
  if (s === '$') return null; // ambiguous: caller decides (default currency / country)
  return null;
}

/** Best guess of the currency printed on a receipt text. */
export function detectCurrency(text, fallback = null) {
  const s = String(text || '');
  const code = /\b(USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|INR|SGD|HKD|SEK|NOK|DKK|PLN|AED|SAR|QAR|MXN|BRL|ZAR)\b/.exec(s);
  if (code) return code[1];
  for (const sym of ['C$', 'CA$', 'A$', 'AU$', 'NZ$', 'HK$', 'S$', 'R$', '€', '£', '₹', '¥', '₩', 'zł']) if (s.includes(sym)) return SYMBOLS[sym];
  if (/\b(GST\/HST|HST|PST|QST)\b/.test(s)) return 'CAD';
  if (/\b(MwSt|USt|TVA|IVA|BTW)\b/i.test(s) && /\d,\d{2}\b/.test(s)) return 'EUR';
  return fallback;
}

/** Decimal separator used by most amounts in the text ("." or ","). */
export function detectDecimal(text) {
  const dots = (String(text).match(/\d\.\d{2}\b/g) || []).length;
  const commas = (String(text).match(/\d,\d{2}\b/g) || []).length;
  return commas > dots ? ',' : '.';
}
