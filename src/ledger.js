// Local ledger: append-only JSONL (latest line per id wins) + a CSV export for Excel / accountants.
// It is the source of truth for duplicates and reports even when Google Sheets is down.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint } from './pipeline.js';

export const CSV_COLUMNS = [
  ['Receipt ID', (r) => r.id],
  ['Date', (r) => r.receipt?.date],
  ['Merchant', (r) => r.receipt?.merchant?.name],
  ['Category', (r) => r.category],
  ['GL Code', (r) => r.glCode],
  ['Description', (r) => describe(r)],
  ['Currency', (r) => r.receipt?.currency],
  ['Subtotal', (r) => r.receipt?.subtotal],
  ['Tax', (r) => r.receipt?.taxTotal],
  ['Tax Rate %', (r) => taxRates(r)],
  ['Tip', (r) => r.receipt?.tip],
  ['Total', (r) => r.receipt?.total],
  ['Tax Included', (r) => (r.receipt ? (r.receipt.taxIncluded ? 'Yes' : 'No') : '')],
  ['Payment', (r) => paymentText(r)],
  ['Merchant Tax ID', (r) => r.receipt?.merchant?.taxId],
  ['Receipt No', (r) => r.receipt?.receiptNumber],
  ['Status', (r) => r.status],
  ['Confidence', (r) => r.confidence],
  ['Issues', (r) => issuesText(r)],
  ['Read By', (r) => r.model || r.source],
  ['Submitted By', (r) => r.submittedBy],
  ['File', (r) => r.file],
  ['Logged At', (r) => r.processedAt],
];

export function describe(r) {
  if (r.receipt?.description) return r.receipt.description;
  const items = (r.receipt?.items || []).map((i) => i.description).filter(Boolean);
  if (!items.length) return '';
  return items.slice(0, 3).join(', ') + (items.length > 3 ? ` +${items.length - 3} more` : '');
}
export const taxRates = (r) => [...new Set((r.receipt?.taxes || []).map((t) => t.rate).filter((x) => x != null))].join(' / ');
export function paymentText(r) {
  const p = r.receipt?.payment;
  if (!p) return '';
  return [p.cardBrand || p.method, p.cardLast4 ? `****${p.cardLast4}` : ''].filter(Boolean).join(' ');
}
export const issuesText = (r) => (r.checks || []).filter((c) => c.level !== 'info').map((c) => c.message).join('; ');

const csvCell = (v) => {
  if (v == null) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`; // CSV formula injection guard
  return /[",\n\r;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export class Ledger {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, 'ledger.jsonl');
    this.records = new Map();
    this.byPrint = new Map();
    this.#load();
  }

  #load() {
    if (!existsSync(this.file)) return;
    for (const line of readFileSync(this.file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { this.#index(JSON.parse(line)); } catch { /* skip a torn line */ }
    }
  }

  #index(rec) {
    this.records.set(rec.id, rec);
    const fp = rec.receipt && fingerprint(rec.receipt);
    if (fp && !this.byPrint.has(fp)) this.byPrint.set(fp, rec.id);
  }

  get(id) { return this.records.get(id); }
  all() { return [...this.records.values()]; }

  /**
   * Messages for validate(): another receipt with the same merchant + date + total (a second photo of
   * the same slip). The exact same file is caught earlier by id, before any AI call.
   */
  findDuplicates(record) {
    const out = [];
    const fp = record.receipt && fingerprint(record.receipt);
    const other = fp && this.byPrint.get(fp);
    if (other && other !== record.id) out.push(`Looks like a duplicate of ${other} (same merchant, date and total)`);
    return out;
  }

  save(record) {
    mkdirSync(this.dir, { recursive: true });
    const { ocrText, ...slim } = record; // OCR text can be long; keep it out of the ledger
    appendFileSync(this.file, `${JSON.stringify(slim)}\n`);
    this.#index(slim);
    return slim;
  }

  /** Change fields (e.g. category) and append the new version. */
  update(id, patch) {
    const rec = this.records.get(id);
    if (!rec) return null;
    const next = { ...rec, ...patch, updatedAt: new Date().toISOString() };
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(next)}\n`);
    this.records.set(id, next);
    return next;
  }

  writeCsv(file = join(this.dir, 'expenses.csv')) {
    mkdirSync(this.dir, { recursive: true });
    const rows = this.all().sort((a, b) => String(a.receipt?.date || '').localeCompare(String(b.receipt?.date || '')));
    const lines = [CSV_COLUMNS.map(([h]) => h).join(','), ...rows.map((r) => CSV_COLUMNS.map(([, f]) => csvCell(f(r))).join(','))];
    writeFileSync(file, `﻿${lines.join('\r\n')}\r\n`);
    return file;
  }
}
