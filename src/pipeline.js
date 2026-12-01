// One receipt in, one validated + categorized record out. Never throws: problems become status "failed".
//
// Extraction ladder (first that works wins):
//   1. vision AI over the multi-model chain (Gemini reads the photo/PDF directly)
//   2. local OCR (tesseract.js) -> text AI over the text chain (Groq / NVIDIA / OpenRouter / Gemini text)
//   3. local OCR -> offline rules parser (no AI at all)
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256, sniffMime, parseJsonLoose, IMAGE_TYPES } from './util.js';
import { SCHEMA_VERSION, buildSystemPrompt, normalizeReceipt, parseAiReceipt } from './extract/schema.js';
import { parseReceiptText } from './extract/rules.js';
import { OCR_TYPES } from './extract/ocr.js';
import { validateReceipt } from './validate.js';

export const receiptId = (hash) => `R-${hash.slice(0, 10).toUpperCase()}`;

/** merchant|date|total, used to spot the same receipt photographed twice. */
export function fingerprint(receipt) {
  const m = (receipt.merchant?.name || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '').slice(0, 20);
  if (!m || !receipt.date || receipt.total == null) return null;
  return `${m}|${receipt.date}|${receipt.total.toFixed(2)}`;
}

/**
 * @param deps {
 *   config, categorizer,
 *   visionAI, textAI       routers from the multi-model-fallback layer (may be null)
 *   ocr(buffer, mime)      -> { text, confidence }   (injectable for tests)
 *   ledger                 { findDuplicates(record) } optional
 *   log                    (msg) => void
 * }
 */
export function createProcessor({ config, categorizer, visionAI = null, textAI = null, ocr = null, ledger = null, log = () => {} }) {
  const system = buildSystemPrompt(categorizer.names);
  const cacheDir = config.cacheDir;

  const cacheFile = (hash, mode) => join(cacheDir, `${hash}-v${SCHEMA_VERSION}-${mode}.json`);
  const readCache = (hash, mode) => {
    const f = cacheFile(hash, mode);
    if (!existsSync(f)) return null;
    try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; }
  };
  const writeCache = (hash, mode, value) => {
    try {
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(cacheFile(hash, mode), JSON.stringify(value));
    } catch { /* cache is best effort */ }
  };
  const parse = (text) => parseAiReceipt(text, parseJsonLoose);

  async function viaVision(buffer, mimeType, hash, { useCache }) {
    const cached = useCache && readCache(hash, 'vision');
    if (cached) return { ...cached, cached: true };
    const res = await visionAI.generate({
      system,
      messages: [{ role: 'user', content: 'Extract this receipt as JSON.', files: [{ mimeType, data: buffer.toString('base64') }] }],
      json: true,
      temperature: 0,
      maxTokens: 4096,
      parse,
      timeoutMs: 45_000,
      totalBudgetMs: 120_000,
      hedgeAfterMs: 25_000,
    });
    const out = { raw: res.data, model: res.target, failed: res.attempts.filter((a) => !a.ok).map((a) => `${a.target} (${a.kind})`) };
    writeCache(hash, 'vision', { raw: out.raw, model: out.model, failed: [] });
    return out;
  }

  async function viaText(text, hash, { useCache }) {
    const cached = useCache && readCache(hash, 'text');
    if (cached) return { ...cached, cached: true };
    const res = await textAI.generate({
      system,
      messages: [{ role: 'user', content: `OCR text of a receipt (may contain OCR mistakes; fix obvious ones, never guess amounts):\n\n${text.slice(0, 12_000)}` }],
      json: true,
      temperature: 0,
      maxTokens: 3072,
      parse,
    });
    const out = { raw: res.data, model: res.target, failed: res.attempts.filter((a) => !a.ok).map((a) => `${a.target} (${a.kind})`) };
    writeCache(hash, 'text', { raw: out.raw, model: out.model, failed: [] });
    return out;
  }

  /**
   * @param input { buffer, filename, submittedBy?, channel? }
   * @param opts  { noAi?, useCache? (default true), today? }
   */
  async function process(input, opts = {}) {
    const started = Date.now();
    const { buffer, filename = 'receipt', submittedBy = '', channel = 'cli' } = input;
    const useCache = opts.useCache !== false;
    const hash = sha256(buffer);
    const base = {
      id: receiptId(hash),
      sha256: hash,
      file: filename,
      submittedBy,
      channel,
      processedAt: new Date().toISOString(),
    };
    const fail = (message, extra = {}) => ({
      ...base, status: 'failed', confidence: 0, source: 'none', model: null, failedModels: [], receipt: null,
      category: null, glCode: null, categorySource: null, checks: [{ id: 'extract', level: 'error', message }], ms: Date.now() - started, ...extra,
    });

    const mimeType = sniffMime(buffer);
    if (!mimeType || !(IMAGE_TYPES.includes(mimeType) || mimeType === 'application/pdf')) return fail('Not a supported image or PDF (JPEG, PNG, WEBP, HEIC, GIF, PDF)');
    base.mimeType = mimeType;
    if (buffer.length > config.maxFileMb * 1024 * 1024) return fail(`File is larger than ${config.maxFileMb} MB; resize the photo`);

    let raw = null;
    let source = null;
    let model = null;
    let ocrText = null;
    const failedModels = [];
    const notes = [];

    // 1. Vision AI
    if (!opts.noAi && visionAI?.enabledCount) {
      try {
        const v = await viaVision(buffer, mimeType, hash, { useCache });
        raw = v.raw; model = v.model; source = 'ai';
        failedModels.push(...v.failed);
      } catch (err) {
        failedModels.push(...(err.attempts || []).filter((a) => !a.ok).map((a) => `${a.target} (${a.kind})`));
        notes.push(`vision AI unavailable: ${err.message}`);
        log(`[receipts] ${filename}: vision models failed, falling back to local OCR`);
      }
    }

    // 2./3. Local OCR -> text AI -> rules
    if (!raw) {
      if (!config.ocr || !ocr) return fail(`No vision model answered and local OCR is off. ${notes.join('; ')}`, { failedModels });
      if (!OCR_TYPES.has(mimeType)) return fail(`No vision model answered and local OCR cannot read ${mimeType}. ${notes.join('; ')}`, { failedModels });
      try {
        ocrText = (await ocr(buffer, mimeType)).text;
      } catch (err) {
        return fail(`Local OCR failed: ${err.message}`, { failedModels });
      }
      if (!opts.noAi && textAI?.enabledCount && ocrText.trim().length > 20) {
        try {
          const t = await viaText(ocrText, hash, { useCache });
          raw = t.raw; model = t.model; source = 'ocr+ai';
          failedModels.push(...t.failed);
        } catch (err) {
          failedModels.push(...(err.attempts || []).filter((a) => !a.ok).map((a) => `${a.target} (${a.kind})`));
        }
      }
      if (!raw) {
        raw = parseReceiptText(ocrText, { defaultCurrency: config.defaultCurrency, dayFirst: dayFirstFor(config) });
        source = 'rules';
        model = 'local OCR + rules';
      }
    }

    const receipt = normalizeReceipt(raw, { defaultCurrency: config.defaultCurrency, dayFirst: dayFirstFor(config) });
    const cat = categorizer.categorize(receipt, { aiCategory: receipt.aiCategory, extraText: source === 'rules' ? ocrText : '' });
    const record = {
      ...base,
      source,
      model,
      failedModels,
      receipt,
      category: cat.category,
      glCode: cat.glCode,
      categorySource: cat.source,
      ...(ocrText != null ? { ocrText } : {}),
    };
    const duplicates = ledger?.findDuplicates ? ledger.findDuplicates(record) : [];
    const v = validateReceipt(receipt, {
      source, categorySource: cat.source, timeZone: config.timeZone, approvalLimit: config.approvalLimit,
      maxAgeDays: config.maxAgeDays, today: opts.today, duplicates, repairs: raw.repairs,
    });
    return { ...record, status: v.status, confidence: v.confidence, checks: v.checks, ms: Date.now() - started };
  }

  return { process, system };
}

/** null = auto (rules parser decides by currency). */
function dayFirstFor(config) {
  if (config.dateOrder === 'dmy') return true;
  if (config.dateOrder === 'mdy') return false;
  return undefined;
}
