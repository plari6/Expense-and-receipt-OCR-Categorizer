// Spend report from the local ledger: per currency, per category, tax, review queue, top merchants.
import { round2, fmtMoney } from './util.js';

/**
 * @param records ledger records
 * @param filter { month?: 'YYYY-MM', from?: 'YYYY-MM-DD', to?: 'YYYY-MM-DD', includeFailed? }
 */
export function summarize(records, filter = {}) {
  const inRange = (d) => {
    if (filter.month && !(d || '').startsWith(filter.month)) return false;
    if (filter.from && (!d || d < filter.from)) return false;
    if (filter.to && (!d || d > filter.to)) return false;
    return true;
  };
  const rows = records.filter((r) => r.receipt && (filter.includeFailed || r.status !== 'failed') && inRange(r.receipt.date));
  const byCurrency = {};
  for (const r of rows) {
    const cur = r.receipt.currency || '???';
    const c = (byCurrency[cur] ||= { currency: cur, count: 0, total: 0, tax: 0, tip: 0, reclaimableTax: 0, categories: {}, merchants: {} });
    const total = r.receipt.total || 0;
    const tax = r.receipt.taxTotal || 0;
    c.count++;
    c.total = round2(c.total + total);
    c.tax = round2(c.tax + tax);
    c.tip = round2(c.tip + (r.receipt.tip || 0));
    // Input VAT/GST can usually be reclaimed only with a receipt that shows the supplier's tax number.
    if (r.receipt.merchant?.taxId) c.reclaimableTax = round2(c.reclaimableTax + tax);
    const cat = (c.categories[r.category || 'Other'] ||= { category: r.category || 'Other', count: 0, total: 0, tax: 0 });
    cat.count++;
    cat.total = round2(cat.total + total);
    cat.tax = round2(cat.tax + tax);
    const m = r.receipt.merchant?.name || '(unknown)';
    c.merchants[m] = round2((c.merchants[m] || 0) + total);
  }
  const currencies = Object.values(byCurrency).map((c) => ({
    ...c,
    categories: Object.values(c.categories).sort((a, b) => b.total - a.total),
    topMerchants: Object.entries(c.merchants).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, total]) => ({ name, total })),
    merchants: undefined,
  }));
  const status = { ok: 0, review: 0, failed: 0 };
  for (const r of records.filter((x) => inRange(x.receipt?.date))) status[r.status] = (status[r.status] || 0) + 1;
  const review = records.filter((r) => r.status === 'review' && inRange(r.receipt?.date)).map((r) => ({ id: r.id, merchant: r.receipt?.merchant?.name, total: r.receipt?.total, issues: (r.checks || []).filter((c) => c.level !== 'info').map((c) => c.message) }));
  return { filter, receipts: rows.length, status, currencies, review };
}

export function formatReport(s) {
  const out = [];
  const period = s.filter.month || [s.filter.from, s.filter.to].filter(Boolean).join(' .. ') || 'all time';
  out.push(`Expense report - ${period}: ${s.receipts} receipts (ok ${s.status.ok || 0}, review ${s.status.review || 0}, failed ${s.status.failed || 0})`);
  for (const c of s.currencies) {
    out.push('');
    out.push(`${c.currency}: total ${fmtMoney(c.total, c.currency)} | tax ${fmtMoney(c.tax, c.currency)} (reclaimable* ${fmtMoney(c.reclaimableTax, c.currency)}) | tips ${fmtMoney(c.tip, c.currency)} | ${c.count} receipts`);
    const w = Math.max(...c.categories.map((x) => x.category.length), 8);
    for (const cat of c.categories) {
      const share = c.total ? Math.round((cat.total / c.total) * 100) : 0;
      out.push(`  ${cat.category.padEnd(w)}  ${fmtMoney(cat.total, c.currency).padStart(12)}  tax ${fmtMoney(cat.tax, c.currency).padStart(10)}  ${String(cat.count).padStart(3)} rcpt  ${'#'.repeat(Math.round(share / 4))} ${share}%`);
    }
    out.push(`  Top merchants: ${c.topMerchants.map((m) => `${m.name} ${fmtMoney(m.total, c.currency)}`).join(', ')}`);
  }
  if (s.review.length) {
    out.push('', 'Needs review:');
    for (const r of s.review) out.push(`  ${r.id}  ${r.merchant || '?'}  ${r.total ?? '?'}  - ${r.issues.join('; ')}`);
  }
  if (s.currencies.some((c) => c.tax)) out.push('', '* reclaimable = tax on receipts that show the merchant\'s VAT/GST/tax number (check local rules).');
  return out.join('\n');
}
