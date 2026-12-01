// Settings from .env + optional receipts.config.json (categories, merchant rules, sheet columns).
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CATEGORIES } from './categories.js';

export const PROJECT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Load .env from the current folder, then the project folder (first value wins). */
export function loadDotenv() {
  if (process.env.RECEIPTS_SKIP_DOTENV === '1') return;
  for (const p of [resolve(process.cwd(), '.env'), resolve(PROJECT_DIR, '.env')]) {
    if (existsSync(p)) {
      try { process.loadEnvFile(p); } catch { /* malformed .env: ignore, doctor will show missing keys */ }
    }
  }
}

const numOr = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** Extract the id from a full Google Sheets URL or return the id as is. */
export function spreadsheetIdFrom(v) {
  if (!v) return null;
  const m = /\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/.exec(v);
  return m ? m[1] : String(v).trim();
}

export function loadConfig(env = process.env, { configPath } = {}) {
  const file = resolve(configPath || env.RECEIPTS_CONFIG || 'receipts.config.json');
  let json = {};
  if (existsSync(file)) {
    try { json = JSON.parse(readFileSync(file, 'utf8')); } catch (err) { throw new Error(`${file} is not valid JSON: ${err.message}`); }
  }
  return {
    configFile: existsSync(file) ? file : null,
    defaultCurrency: (env.DEFAULT_CURRENCY || json.defaultCurrency || 'USD').toUpperCase(),
    timeZone: env.TIMEZONE || json.timeZone || 'UTC',
    // How to read 03/11/2026 when the receipt does not make it clear: "auto" = by currency (USD month-first).
    dateOrder: env.DATE_ORDER || json.dateOrder || 'auto',
    approvalLimit: numOr(env.APPROVAL_LIMIT ?? json.approvalLimit, 0),
    maxAgeDays: numOr(env.MAX_RECEIPT_AGE_DAYS ?? json.maxAgeDays, 365),
    categories: json.categories || DEFAULT_CATEGORIES,
    merchantRules: json.merchantRules || [],
    outDir: resolve(env.OUT_DIR || json.outDir || 'receipts-out'),
    cacheDir: resolve(env.CACHE_DIR || '.receipt-cache'),
    ocrLangs: env.OCR_LANGS || json.ocrLangs || 'eng',
    ocr: env.OCR_FALLBACK !== '0',
    maxFileMb: numOr(env.MAX_FILE_MB, 18),
    concurrency: numOr(env.CONCURRENCY, 3),
    sheets: {
      spreadsheetId: spreadsheetIdFrom(env.SPREADSHEET_ID || json.spreadsheetId),
      tab: env.SHEET_TAB || json.sheetTab || 'Expenses',
      summaryTab: env.SUMMARY_TAB ?? json.summaryTab ?? 'Summary',
      apiBase: env.SHEETS_API_BASE || 'https://sheets.googleapis.com',
      hasCredentials: Boolean(env.GOOGLE_SERVICE_ACCOUNT_FILE || env.GOOGLE_SERVICE_ACCOUNT_JSON),
    },
    telegram: {
      token: env.TELEGRAM_BOT_TOKEN || '',
      allowed: list(env.TELEGRAM_ALLOWED_USERS),
    },
    server: {
      port: numOr(env.PORT, 3000),
      host: env.HOST || '127.0.0.1',
      apiKey: env.API_KEY || '',
    },
    webhookUrl: env.WEBHOOK_URL || '',
  };
}
