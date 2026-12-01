// Wires config -> AI routers, OCR, categorizer, ledger, Google Sheet, webhook. Used by every entry point
// (CLI scan, hot folder, HTTP API, Telegram bot, demo).
import { createHmac } from 'node:crypto';
import { createRouterFromEnv, DEFAULT_CHAIN, DEFAULT_VISION_CHAIN } from './ai/index.js';
import { createCategorizer } from './categories.js';
import { createProcessor, receiptId } from './pipeline.js';
import { ocrImage, closeOcr } from './extract/ocr.js';
import { Ledger } from './ledger.js';
import { ExpenseSheet } from './sheets/expense-sheet.js';
import { SheetsClient } from './sheets/client.js';
import { GoogleAuth, loadServiceAccount } from './sheets/auth.js';
import { sha256 } from './util.js';

export function createSheetsClient(config, env = process.env, { fetchImpl = fetch } = {}) {
  if (!config.sheets.spreadsheetId) return null;
  const serviceAccount = loadServiceAccount(env);
  const auth = new GoogleAuth({ serviceAccount, fetchImpl });
  return new SheetsClient({ auth, spreadsheetId: config.sheets.spreadsheetId, apiBase: config.sheets.apiBase, fetchImpl, retries: 4 });
}

/**
 * @param opts {
 *   config, env,
 *   visionAI?, textAI?          inject routers (tests); default = from env
 *   ocr?                        (buffer, mime) => {text}; default tesseract.js
 *   sheetsClient?               default from env (null when SPREADSHEET_ID is not set)
 *   noSheets?, simulate?: string[], log?, fetchImpl?
 * }
 */
export function createApp(opts) {
  const { config, env = process.env, log = () => {}, fetchImpl = fetch } = opts;
  const onEvent = (e) => {
    if (e.type === 'failure') log(`[ai] ${e.target} ${e.kind}${e.status ? ` ${e.status}` : ''} -> next model`);
  };
  const visionAI = opts.visionAI !== undefined ? opts.visionAI
    : createRouterFromEnv(env, { onEvent, simulate: opts.simulate, chain: env.AI_VISION_CHAIN || DEFAULT_VISION_CHAIN, fetchImpl });
  const textAI = opts.textAI !== undefined ? opts.textAI
    : createRouterFromEnv(env, { onEvent, simulate: opts.simulate, chain: env.AI_CHAIN || DEFAULT_CHAIN, fetchImpl });
  const ocr = opts.ocr !== undefined ? opts.ocr : (buf, mime) => ocrImage(buf, mime, { langs: config.ocrLangs, cacheDir: config.cacheDir });
  const categorizer = createCategorizer({ categories: config.categories, merchantRules: config.merchantRules });
  const ledger = new Ledger(config.outDir);
  const processor = createProcessor({ config, categorizer, visionAI, textAI, ocr, ledger, log });

  let sheet = null;
  let sheetError = null;
  if (!opts.noSheets) {
    try {
      const client = opts.sheetsClient !== undefined ? opts.sheetsClient : createSheetsClient(config, env, { fetchImpl });
      if (client) sheet = new ExpenseSheet(client, { tab: config.sheets.tab, summaryTab: config.sheets.summaryTab, timeZone: config.timeZone });
    } catch (err) {
      sheetError = err.message;
    }
  }

  async function notify(record) {
    if (!config.webhookUrl) return;
    const body = JSON.stringify({ event: 'receipt.logged', record });
    const headers = { 'content-type': 'application/json' };
    if (env.WEBHOOK_SECRET) headers['x-signature'] = `sha256=${createHmac('sha256', env.WEBHOOK_SECRET).update(body).digest('hex')}`;
    try {
      await fetchImpl(config.webhookUrl, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) });
    } catch (err) {
      log(`[webhook] ${err.message}`);
    }
  }

  async function writeSheet(records, { update = false } = {}) {
    if (!sheet || !records.length) return null;
    const res = await sheet.upsert(records, { update });
    for (const r of records) {
      const row = res.rows[r.id];
      if (row) ledger.update(r.id, { sheetRow: row, sheetError: null });
    }
    return res;
  }

  /**
   * Process one receipt end to end.
   * @param input { buffer, filename, submittedBy?, channel? }
   * @param o { noAi?, force?, dryRun?, useCache? }
   */
  async function handle(input, o = {}) {
    const id = receiptId(sha256(input.buffer));
    const prev = ledger.get(id);
    if (prev && !o.force) return { ...prev, alreadyLogged: true };

    const record = await processor.process(input, { noAi: o.noAi, useCache: o.useCache });
    if (o.dryRun) return record;
    ledger.save(record);
    let out = ledger.get(record.id);
    try {
      const res = await writeSheet([record], { update: Boolean(prev) });
      if (res) out = { ...ledger.get(record.id), sheetRow: res.rows[record.id] };
    } catch (err) {
      ledger.update(record.id, { sheetError: err.message });
      out = { ...ledger.get(record.id) };
      log(`[sheets] ${record.id}: ${err.message} (kept in the local ledger; run "receipts sync" later)`);
    }
    await notify(out);
    return { ...out, ...(record.ocrText ? { ocrText: record.ocrText } : {}) };
  }

  /** Push ledger records that never reached the sheet (or all with `all`). */
  async function syncSheet({ all = false } = {}) {
    if (!sheet) throw new Error(sheetError || 'Google Sheets is not configured (SPREADSHEET_ID + service account)');
    const pending = ledger.all().filter((r) => all || !r.sheetRow);
    if (!pending.length) return { appended: [], updated: [], skipped: [] };
    return writeSheet(pending, { update: all });
  }

  /** Change the category of a logged receipt (ledger + sheet). */
  async function setCategory(id, name) {
    const cat = categorizer.resolve(name);
    if (!cat) throw new Error(`Unknown category "${name}". Known: ${categorizer.names.join(', ')}`);
    const rec = ledger.get(id);
    if (!rec) throw new Error(`Receipt ${id} not found`);
    const checks = (rec.checks || []).filter((c) => c.id !== 'category.unknown');
    const next = ledger.update(id, { category: cat.name, glCode: cat.glCode || '', categorySource: 'manual', checks });
    try { await writeSheet([next], { update: true }); } catch (err) { log(`[sheets] ${err.message}`); }
    return ledger.get(id);
  }

  return {
    config, categorizer, ledger, sheet, sheetError, visionAI, textAI, processor,
    handle, syncSheet, setCategory,
    close: () => closeOcr(),
  };
}
