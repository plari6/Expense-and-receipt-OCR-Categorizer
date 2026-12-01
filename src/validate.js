// Validation: arithmetic of the receipt, tax-rate sanity, dates, limits -> confidence and status.
import { near, round2, todayIn } from './util.js';

const sum = (xs) => round2(xs.reduce((s, x) => s + (x || 0), 0));

/**
 * @param receipt normalized receipt (may be modified: taxIncluded can be corrected when the math proves it)
 * @param ctx { source: 'ai'|'ocr+ai'|'rules', categorySource, timeZone, approvalLimit, maxAgeDays, today }
 * @returns {{ status: 'ok'|'review'|'failed', confidence: number, checks: {id, level, message}[] }}
 */
export function validateReceipt(receipt, ctx = {}) {
  const checks = [];
  const add = (id, level, message) => checks.push({ id, level, message });
  const r = receipt;

  if (!r.isReceipt) {
    add('notReceipt', 'error', 'The image does not look like a receipt');
    return { status: 'failed', confidence: 0, checks };
  }
  if (r.total == null) add('required.total', 'error', 'Total amount not found');
  if (!r.date) add('required.date', 'warning', 'Date not found');
  if (!r.merchant?.name) add('required.merchant', 'warning', 'Merchant name not found');
  if (!r.currency) add('required.currency', 'warning', 'Currency unknown');

  // ---- arithmetic ----
  const itemsSum = r.items.length && r.items.every((i) => i.amount != null) ? sum(r.items.map((i) => i.amount)) : null;
  const base = r.subtotal ?? itemsSum;
  const tax = r.taxTotal || 0;
  const tip = r.tip || 0;
  const disc = r.discount || 0;
  if (r.total != null && base != null) {
    const exclusive = round2(base - disc + tax + tip);
    const inclusive = round2(base - disc + tip);
    const variants = [
      { ok: !r.taxIncluded && near(exclusive, r.total), fix: null },
      { ok: r.taxIncluded && near(inclusive, r.total), fix: null },
      { ok: !r.taxIncluded && tax > 0 && near(inclusive, r.total), fix: true },
      { ok: r.taxIncluded && near(exclusive, r.total), fix: false },
      // discount already applied in the subtotal
      { ok: disc > 0 && near(base + (r.taxIncluded ? 0 : tax) + tip, r.total), fix: null },
    ];
    const hit = variants.find((v) => v.ok);
    if (!hit) {
      const expected = r.taxIncluded ? inclusive : exclusive;
      add('math.total', 'error', `Subtotal ${base} ${disc ? `- discount ${disc} ` : ''}${r.taxIncluded ? '' : `+ tax ${tax} `}${tip ? `+ tip ${tip} ` : ''}= ${expected}, but total is ${r.total} (difference ${round2(r.total - expected)})`);
    } else if (hit.fix !== null) {
      r.taxIncluded = hit.fix;
      add('math.taxIncluded', 'info', `Tax treated as ${hit.fix ? 'included in' : 'added to'} the prices (that is how the totals add up)`);
    }
  }
  if (itemsSum != null && r.subtotal != null && r.items.length > 1 && !near(itemsSum, r.subtotal, 0.02 * r.items.length)) {
    // Many receipts print a pre-discount item list; only a warning.
    if (!(disc && near(itemsSum - disc, r.subtotal, 0.02 * r.items.length))) add('math.items', 'warning', `Line items add up to ${itemsSum}, subtotal is ${r.subtotal}`);
  }

  // ---- tax rate sanity (single rate only; mixed rates cannot be checked from totals) ----
  if (r.taxes.length === 1 && r.taxes[0].rate && r.taxes[0].amount != null && base != null) {
    const { rate, amount } = r.taxes[0];
    const net = r.taxIncluded ? (r.total ?? base) - tip : base - disc;
    const expected = r.taxIncluded ? round2((net * rate) / (100 + rate)) : round2((net * rate) / 100);
    const expectedNoDisc = r.taxIncluded ? expected : round2((base * rate) / 100);
    if (!near(amount, expected, Math.max(0.03, amount * 0.01)) && !near(amount, expectedNoDisc, Math.max(0.03, amount * 0.01))) {
      add('math.taxRate', 'warning', `${r.taxes[0].label} ${rate}% of ${round2(net)} should be about ${expected}, receipt says ${amount}`);
    }
  }
  if (r.taxes.some((t) => t.rate != null && (t.rate < 0 || t.rate > 30))) add('tax.rateRange', 'warning', 'A tax rate outside 0-30% was read');

  // ---- dates ----
  const today = ctx.today || todayIn(ctx.timeZone || 'UTC');
  if (r.date) {
    if (r.date > today) add('date.future', 'error', `Date ${r.date} is in the future (wrong day/month order?)`);
    const ageDays = (Date.parse(today) - Date.parse(r.date)) / 86_400_000;
    const maxAge = ctx.maxAgeDays ?? 365;
    if (ageDays > maxAge) add('date.old', 'warning', `Receipt is ${Math.round(ageDays)} days old (policy limit ${maxAge})`);
  }

  // ---- amounts and policy ----
  if (r.total != null && r.total < 0) add('amount.refund', 'info', 'Negative total: refund or credit');
  if (r.total === 0) add('amount.zero', 'warning', 'Total is zero');
  if (ctx.approvalLimit && r.total != null && r.total > ctx.approvalLimit) add('policy.approval', 'warning', `Total ${r.total} is above the approval limit ${ctx.approvalLimit}`);
  if (r.tip && r.total && r.tip / r.total > 0.3) add('policy.tip', 'warning', `Tip is ${Math.round((r.tip / r.total) * 100)}% of the total`);
  if (ctx.categorySource === 'fallback') add('category.unknown', 'warning', 'No category matched: please choose one');
  if (r.aiConfidence != null && r.aiConfidence < 0.6) add('ai.lowConfidence', 'warning', `The model was unsure about this receipt (${r.aiConfidence})`);
  for (const d of ctx.duplicates || []) add('duplicate', 'error', d);
  for (const m of ctx.repairs || []) add('ocr.repaired', 'warning', m);

  const errors = checks.filter((c) => c.level === 'error').length;
  const warnings = checks.filter((c) => c.level === 'warning').length;
  const sourcePenalty = ctx.source === 'rules' ? 15 : ctx.source === 'ocr+ai' ? 5 : 0;
  const confidence = Math.max(0, Math.min(100, 100 - errors * 25 - warnings * 8 - sourcePenalty));
  const status = r.total == null ? 'failed' : errors || confidence < 70 ? 'review' : 'ok';
  return { status, confidence, checks };
}
