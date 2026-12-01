// Receipt shape, AI prompt and normalisation of whatever a model (or the rules parser) returns.
import { round2 } from '../util.js';
import { parseAmount, parseDate, parseTime, normalizeCurrency } from './parse.js';

/** Bump when the prompt or the shape changes: it is part of the AI cache key. */
export const SCHEMA_VERSION = 3;

export const AI_SHAPE = `{
  "isReceipt": true,                       // false if the image is not a receipt/invoice/bill
  "merchant": { "name": "", "address": "", "taxId": "", "phone": "" },
  "date": "YYYY-MM-DD", "time": "HH:MM",
  "currency": "ISO 4217 code, e.g. USD",
  "receiptNumber": "",
  "items": [ { "description": "", "quantity": 1, "unitPrice": 0.00, "amount": 0.00 } ],
  "subtotal": 0.00,                        // as printed (net if tax is added on top, gross if tax is included)
  "discount": 0.00,                        // positive number, total of discounts/coupons
  "taxes": [ { "label": "Sales tax | VAT | GST | HST | MwSt | TVA ...", "rate": 8.875, "amount": 0.00 } ],
  "taxIncluded": false,                    // true when prices already include the tax (VAT "incl." / TTC / inkl. MwSt)
  "tip": 0.00,                             // tip / gratuity / service charge
  "total": 0.00,                           // the amount actually paid
  "payment": { "method": "card | cash | mobile | other", "cardBrand": "", "cardLast4": "" },
  "category": "one of the allowed categories",
  "description": "short purpose, e.g. 'Client dinner (3 people)' or 'Diesel 42 L'",
  "language": "en",
  "confidence": 0.0                        // 0-1, how sure you are that the totals are read correctly
}`;

export function buildSystemPrompt(categoryNames) {
  return `You read photos and scans of paper receipts, till slips, hotel folios, taxi receipts and small invoices, and return the data as JSON.

Return ONLY one JSON object with exactly this shape (null for anything not printed):
${AI_SHAPE}

Rules:
- Numbers are plain JSON numbers with a dot as decimal separator (12.5, not "12,50" or "$12.50"). Convert "1.234,56" to 1234.56.
- "total" is the final amount paid (Total / Grand total / Amount due / Summe / Total TTC / Importe). Never the cash tendered or the change.
- Tax: list every tax line with its rate in percent (19 not 0.19). If only "incl. VAT" is printed, still return it with taxIncluded true.
- Do not invent numbers. If a value is unreadable, use null and lower "confidence".
- Date: ISO format. Decide day/month order from the country, currency and language of the receipt.
- currency: from the symbol, code or country (a "$" receipt with HST/GST is CAD; with a US state sales tax it is USD).
- merchant.name is the business that issued the receipt (the shop), not the card network or the customer.
- category: choose exactly one of: ${categoryNames.map((c) => `"${c}"`).join(', ')}.
- items: at most 40 lines, skip lines that are only tax/total/payment lines.
- If the image is not a receipt at all, return {"isReceipt": false} with everything else null.`;
}

const str = (v) => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s && !/^(null|n\/a|none|unknown|-)$/i.test(s) ? s : null;
};
const num = (v) => {
  const n = typeof v === 'number' ? v : parseAmount(v);
  return n == null || !Number.isFinite(n) ? null : round2(n);
};
const pct = (v) => {
  if (v == null || v === '') return null;
  let n = typeof v === 'number' ? v : parseAmount(String(v).replace('%', ''));
  if (n == null) return null;
  if (n > 0 && n < 1) n *= 100; // 0.19 -> 19
  return Math.round(n * 1000) / 1000;
};

/** Coerce any model/rules output into the canonical receipt shape. */
export function normalizeReceipt(raw = {}, { defaultCurrency = null, dayFirst } = {}) {
  const r = raw || {};
  const m = r.merchant && typeof r.merchant === 'object' ? r.merchant : { name: r.merchant ?? r.merchantName ?? r.vendor ?? r.store };
  const pay = r.payment && typeof r.payment === 'object' ? r.payment : { method: r.paymentMethod ?? r.payment };

  let taxes = Array.isArray(r.taxes) ? r.taxes : r.tax != null ? [{ label: 'Tax', amount: r.tax, rate: r.taxRate }] : [];
  taxes = taxes
    .map((t) => (typeof t === 'object' && t ? { label: str(t.label ?? t.name) || 'Tax', rate: pct(t.rate ?? t.percent), amount: num(t.amount ?? t.value) } : { label: 'Tax', rate: null, amount: num(t) }))
    .filter((t) => t.amount != null || t.rate != null);

  const items = (Array.isArray(r.items) ? r.items : Array.isArray(r.lineItems) ? r.lineItems : [])
    .map((i) => ({
      description: str(i.description ?? i.name ?? i.item) || '',
      quantity: i.quantity == null || i.quantity === '' ? null : num(i.quantity),
      unitPrice: num(i.unitPrice ?? i.unit_price ?? i.price),
      amount: num(i.amount ?? i.total ?? i.lineTotal),
    }))
    .filter((i) => i.description || i.amount != null)
    .slice(0, 60);

  const currency = normalizeCurrency(r.currency) || defaultCurrency || null;
  let date = str(r.date);
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) date = parseDate(date, { dayFirst: dayFirst ?? currency !== 'USD' });
  let time = str(r.time);
  if (time && !/^\d{2}:\d{2}$/.test(time)) time = parseTime(time);

  const last4 = str(pay.cardLast4 ?? pay.last4 ?? r.cardLast4);
  const discount = num(r.discount);
  const taxTotal = taxes.length ? round2(taxes.reduce((s, t) => s + (t.amount || 0), 0)) : num(r.taxTotal);

  return {
    isReceipt: r.isReceipt !== false,
    merchant: {
      name: str(m?.name),
      address: str(m?.address),
      taxId: str(m?.taxId ?? m?.vatNumber ?? r.taxId),
      phone: str(m?.phone),
    },
    date,
    time,
    currency,
    receiptNumber: str(r.receiptNumber ?? r.invoiceNumber ?? r.receiptNo),
    items,
    subtotal: num(r.subtotal),
    discount: discount == null ? null : Math.abs(discount),
    taxes,
    taxTotal,
    taxIncluded: r.taxIncluded === true || r.taxIncluded === 'true',
    tip: num(r.tip ?? r.gratuity),
    total: num(r.total ?? r.totalAmount ?? r.amountPaid),
    payment: {
      method: str(pay.method)?.toLowerCase() || null,
      cardBrand: str(pay.cardBrand ?? pay.brand),
      cardLast4: last4 ? (last4.match(/\d{4}$/)?.[0] ?? null) : null,
    },
    aiCategory: str(r.category),
    description: str(r.description ?? r.purpose),
    language: str(r.language),
    aiConfidence: typeof r.confidence === 'number' ? Math.max(0, Math.min(1, r.confidence)) : null,
  };
}

/** The AI answer must at least contain a total or items, or say it is not a receipt. */
export function parseAiReceipt(text, parseJson) {
  const j = parseJson(text);
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('answer is not a JSON object');
  if (j.isReceipt === false) return j;
  const hasTotal = j.total != null && j.total !== '';
  const hasItems = Array.isArray(j.items) && j.items.length > 0;
  if (!hasTotal && !hasItems) throw new Error('answer has neither total nor items');
  return j;
}
