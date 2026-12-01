// Offline receipt parser: turns OCR text into the receipt shape with label rules.
// It is the last resort when no AI model answers, so it favours the fields that matter for
// bookkeeping (merchant, date, total, tax) over line items.
import { round2, near } from '../util.js';
import { findAmounts, parseDate, parseTime, detectCurrency, detectDecimal } from './parse.js';

const L = {
  subtotal: /\b(sub\s*-?\s*total|subtotal|net\s*(amount|total)?|total\s*(ht|net|excl\.?(\s*(vat|tax))?)|zwischensumme|netto(betrag)?|imponible|base\s*imponible|montant\s*ht)\b/i,
  total: /\b(grand\s*total|total\s*(due|amount|to\s*pay|ttc|incl\.?(\s*(vat|tax))?|eur|usd|gbp|cad)?|amount\s*(due|paid|payable)|balance\s*due|to\s*pay|summe|gesamt(betrag|summe)?|zu\s*zahlen|endbetrag|montant\s*(ttc|total|à\s*payer)|net\s*à\s*payer|importe(\s*total)?|totale|bedrag)\b/i,
  notTotal: /\b(sub\s*-?\s*total|subtotal|total\s*(tax|vat|savings|discount|items?|qty|quantity|ht|net|excl)|tax\s*total|zwischensumme|netto|cash|tendered|change|rückgeld|wechselgeld|rendu|cambio|points|saved)\b/i,
  tax: /\b(sales\s*tax|tax|vat|gst|hst|pst|qst|tva|mwst|ust|iva|btw|moms|igv|state\s*tax|city\s*tax|occupancy\s*tax|lodging\s*tax)\b/i,
  taxIdLine: /\b(vat|gst|tax|tva|ust|mwst|hst|abn|ein|tin|siret|iva|btw)\s*[-.]?\s*(id|no\.?|nr\.?|number|reg(istration)?\.?|#|ident|registration)/i,
  included: /\b(incl\.?|inkl\.?|included|including|enthalten|ttc|dont|davon)\b/i,
  tip: /\b(tip|tips|gratuity|trinkgeld|pourboire|propina|mancia|service\s*charge)\b/i,
  discount: /\b(discount|coupon|promo|savings|rabatt|remise|descuento|sconto)\b/i,
  receiptNo: /\b(receipt|invoice|bill|check|order|trans(action)?|ticket|beleg|bon|rechnung|facture|ticket)\s*(no\.?|nr\.?|number|#|id)?\s*[:#]?\s*([A-Z0-9][A-Z0-9-/]{2,})/i,
  phone: /(?:tel|phone|ph|fon)\.?\s*[:.]?\s*(\+?[\d ()./-]{7,})/i,
  card: /\b(visa|mastercard|master\s*card|amex|american\s*express|discover|maestro|debit|credit|ec\s*karte|girocard|apple\s*pay|google\s*pay|contactless|cash|bar)\b/i,
  last4: /(?:\*{2,}|x{2,}|#{2,}|ending\s*(?:in)?\s*|xxxx\s*)(\d{4})\b/i,
  rate: /(\d{1,2}(?:[.,]\d{1,3})?)\s?%/,
  junkName: /\b(receipt|welcome|thank|tel|phone|www\.|http|date|time|order|table|server|cashier|invoice|customer|copy|merchant|guest)\b/i,
};

const lastAmount = (line, opts) => {
  const a = findAmounts(line, opts).filter((x) => x.hasDecimals);
  return a.length ? a[a.length - 1].value : null;
};

/** Parse OCR text of one receipt. Returns the raw shape accepted by normalizeReceipt. */
export function parseReceiptText(text, { defaultCurrency = null, dayFirst, today: todayOpt } = {}) {
  const lines = String(text || '').split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const all = lines.join('\n');
  const decimal = detectDecimal(all);
  const opts = { decimal };
  const currency = detectCurrency(all, defaultCurrency);
  const df = dayFirst ?? !(currency === 'USD' || (!currency && /\$/.test(all)));

  // Merchant: first line near the top with enough letters that is not a header word, date or number.
  let merchant = null;
  for (const l of lines.slice(0, 6)) {
    const letters = (l.match(/\p{L}/gu) || []).length;
    if (letters >= 3 && letters / l.length > 0.5 && !L.junkName.test(l) && !parseDate(l)) { merchant = l.replace(/[*_=~]+/g, '').trim(); break; }
  }
  const address = lines.slice(1, 5).find((l) => /\d+\s+\p{L}+/u.test(l) && /\b(st|street|ave|avenue|road|rd|blvd|str\.?|straße|strasse|rue|lane|way|drive|dr|platz|weg|via|calle)\b/i.test(l)) || null;

  let date = null;
  let time = null;
  // Hotel folios / rentals: the expense date is the departure / check-out date.
  const depart = lines.find((l) => /\b(depart(ure)?|check[- ]?out|abreise|départ|salida)\b/i.test(l) && parseDate(l, { dayFirst: df }));
  if (depart) date = parseDate(depart, { dayFirst: df });
  for (const l of lines) {
    if (/\b(arrival|check[- ]?in|anreise|arrivée|llegada)\b/i.test(l)) continue;
    date ||= parseDate(l, { dayFirst: df });
    if (!time && /\b\d{1,2}:\d{2}\b/.test(l)) time = parseTime(l);
    if (date && time) break;
  }

  let subtotal = null;
  const totals = [];
  const taxes = [];
  let tip = null;
  let discount = null;
  let taxIncluded = false;
  let taxId = null;

  const unlabelled = []; // amount lines with no known label (OCR may have garbled "Tip")
  lines.forEach((l, idx) => {
    // VAT table row ("A 19% 60,05 11,41 71,46"): net + tax = gross.
    const rateM = L.rate.exec(l);
    const nums = findAmounts(l, opts).filter((a) => a.hasDecimals).map((a) => a.value);
    if (rateM && nums.length >= 3 && !L.total.test(l)) {
      const [net, tx, gross] = nums.slice(-3);
      if (near(net + tx, gross)) {
        taxes.push({ label: /mwst|ust/i.test(all) ? 'MwSt' : /tva/i.test(all) ? 'TVA' : /iva/i.test(all) ? 'IVA' : 'VAT', rate: Number(rateM[1].replace(',', '.')), amount: tx, line: idx });
        taxIncluded = true;
        return;
      }
    }
    if (L.taxIdLine.test(l)) {
      taxId ||= /([A-Z]{2}\s?[0-9A-Z]{6,14}|\d{2,3}[- ]?\d{3,}[- ]?\d{2,})/.exec(l.replace(L.taxIdLine, ''))?.[1]?.trim() || null;
      return;
    }
    const amt = lastAmount(l, opts);
    if (amt == null) return;
    if (L.tip.test(l) && !L.total.test(l)) { tip = round2((tip || 0) + Math.abs(amt)); return; }
    if (L.discount.test(l) && !L.total.test(l)) { discount = round2((discount || 0) + Math.abs(amt)); return; }
    if (L.subtotal.test(l) && !L.tax.test(l.replace(/excl\.?\s*(vat|tax)/i, ''))) { subtotal = amt; return; }
    if (L.tax.test(l) && !/\btotal\b(?!\s*(tax|vat))/i.test(l.replace(L.tax, ''))) {
      const rate = L.rate.exec(l)?.[1];
      const label = L.tax.exec(l)[0];
      if (L.included.test(l)) taxIncluded = true;
      taxes.push({ label: label.toUpperCase() === label ? label : label[0].toUpperCase() + label.slice(1), rate: rate ? Number(rate.replace(',', '.')) : null, amount: Math.abs(amt), line: idx });
      return;
    }
    if (L.total.test(l) && !L.notTotal.test(l)) { totals.push({ value: amt, idx }); return; }
    if (!L.card.test(l) && !L.last4.test(l)) unlabelled.push({ value: amt, idx });
  });

  // Prefer the last "total" line (receipts print running totals first); ignore tiny values.
  let total = null;
  if (totals.length) {
    const max = Math.max(...totals.map((t) => t.value));
    total = totals.filter((t) => t.value >= max * 0.5).at(-1).value;
    // "Total" followed by tip and a final total: take the largest when a tip exists.
    if (tip) total = max;
  }

  // ---- repairs: use the printed math to fix single OCR misreads (each one is reported for review) ----
  const repairs = [];
  let taxSum = round2(taxes.reduce((s, t) => s + t.amount, 0));
  const subIdx = lines.findIndex((l) => L.subtotal.test(l));
  const totIdx = totals.length ? totals.at(-1).idx : -1;
  // Unlabelled amount between subtotal/tax and total that closes the gap = tip / service charge.
  if (tip == null && total != null && subtotal != null && !taxIncluded) {
    const gap = round2(total - subtotal + (discount || 0) - taxSum);
    const hit = unlabelled.find((u) => u.idx > subIdx && u.idx < totIdx && near(u.value, gap));
    if (gap > 0 && hit) { tip = hit.value; repairs.push(`Unlabelled line ${hit.value} read as tip (it closes the total)`); }
  }
  // One tax rate printed but the tax amount does not fit: derive it from the total.
  if (taxes.length === 1 && taxes[0].rate && total != null && !taxIncluded) {
    const t = taxes[0];
    const net = round2((total - (tip || 0)) / (1 + t.rate / 100));
    const derived = round2((net * t.rate) / 100);
    const fits = subtotal != null ? near(subtotal + taxSum + (tip || 0) - (discount || 0), total) : false;
    if (!fits && !near(derived, t.amount, 0.03) && (subtotal == null || near(subtotal, net, 0.03))) {
      repairs.push(`${t.label} amount read as ${t.amount}, ${t.rate}% of ${net} is ${derived}: using ${derived}`);
      t.amount = derived;
      subtotal ??= net;
      taxSum = derived;
    }
  }
  // Rate printed but the tax amounts are unreadable: derive the tax from the rate and the total.
  if (!taxes.length && total != null) {
    const idx = lines.findIndex((l, i) => L.rate.test(l) && (L.tax.test(l) || L.tax.test(lines[i - 1] || '')));
    if (idx >= 0) {
      const rate = Number(L.rate.exec(lines[idx])[1].replace(',', '.'));
      if (rate > 0 && rate <= 30) {
        const label = (L.tax.exec(lines[idx]) || L.tax.exec(lines[idx - 1]))[0];
        const incl = subtotal == null || near(subtotal, total) || L.included.test(all);
        const base = round2(total - (tip || 0));
        const amount = incl ? round2((base * rate) / (100 + rate)) : round2(base - base / (1 + rate / 100));
        taxes.push({ label, rate, amount, line: idx });
        taxIncluded = incl;
        taxSum = amount;
        repairs.push(`${label} ${rate}% amount unreadable, derived ${amount} from the total`);
      }
    }
  }
  // Year misread (2096 for 2026): keep day and month, use the current year if that is not in the future.
  const today = todayOpt || new Date().toISOString().slice(0, 10);
  if (date && date > today) {
    const fixed = `${today.slice(0, 4)}${date.slice(4)}`;
    if (fixed <= today) { repairs.push(`Date read as ${date}, corrected to ${fixed}`); date = fixed; }
  }

  // Tax inclusive if subtotal + tax does not add up but subtotal == total (or no subtotal and "incl").
  if (!taxIncluded && subtotal != null && total != null && taxSum) {
    const tipD = tip || 0;
    const disc = discount || 0;
    if (!near(subtotal - disc + taxSum + tipD, total) && near(subtotal - disc + tipD, total)) taxIncluded = true;
  }

  // Items: lines between the header and the first subtotal/total/tax line that end with an amount.
  const stop = Math.min(...[...totals.map((t) => t.idx), ...taxes.map((t) => t.line), lines.findIndex((l) => L.subtotal.test(l))].filter((i) => i >= 0), lines.length);
  const items = [];
  for (let i = 0; i < stop; i++) {
    const l = lines[i];
    if (l === merchant || l === address || parseDate(l) || L.phone.test(l) || L.receiptNo.test(l)) continue;
    const amts = findAmounts(l, opts).filter((a) => a.hasDecimals);
    if (!amts.length) continue;
    const desc = l.slice(0, amts[0].index).replace(/^\d+\s*[xX@]?\s+/, '').replace(/[.:\s]+$/, '').trim();
    if ((desc.match(/\p{L}/gu) || []).length < 2) continue;
    const qty = /^(\d+)\s*[xX@]?\s+/.exec(l)?.[1];
    items.push({ description: desc, quantity: qty ? Number(qty) : null, unitPrice: amts.length > 1 ? amts[0].value : null, amount: amts.at(-1).value });
  }

  const card = L.card.exec(all)?.[1] || null;
  const method = !card ? null : /cash|bar\b/i.test(card) ? 'cash' : /apple|google|contactless/i.test(card) ? 'mobile' : 'card';

  return {
    isReceipt: Boolean(total != null || items.length),
    merchant: { name: merchant, address, taxId, phone: L.phone.exec(all)?.[1]?.trim() || null },
    date,
    time,
    currency,
    receiptNumber: L.receiptNo.exec(all)?.[4] || null,
    items,
    subtotal,
    discount,
    taxes: taxes.map(({ line, ...t }) => t),
    taxIncluded,
    tip,
    total,
    payment: { method, cardBrand: method === 'card' && !/debit|credit/i.test(card) ? card : null, cardLast4: L.last4.exec(all)?.[1] || null },
    category: null,
    confidence: null,
    repairs,
  };
}
