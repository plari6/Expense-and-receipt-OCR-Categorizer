import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateReceipt } from '../src/validate.js';
import { normalizeReceipt } from '../src/extract/schema.js';
import { createCategorizer, DEFAULT_CATEGORIES } from '../src/categories.js';

const base = (o = {}) => normalizeReceipt({
  merchant: { name: 'The Copper Kettle Bistro' }, date: '2026-11-14', currency: 'USD',
  items: [{ description: 'Salmon', amount: 24 }, { description: 'Risotto', amount: 18.5 }, { description: 'Tea', amount: 6 }, { description: 'Tiramisu', amount: 6 }],
  subtotal: 54.5, taxes: [{ label: 'Sales tax', rate: 8.25, amount: 4.5 }], tip: 10, total: 69, ...o,
});
const ctx = { today: '2026-12-01', source: 'ai' };

test('a correct receipt is ok with full confidence', () => {
  const v = validateReceipt(base(), ctx);
  assert.equal(v.status, 'ok');
  assert.equal(v.confidence, 100);
  assert.deepEqual(v.checks, []);
});

test('total that does not add up goes to review', () => {
  const v = validateReceipt(base({ total: 79 }), ctx);
  assert.equal(v.status, 'review');
  assert.ok(v.checks.find((c) => c.id === 'math.total' && /difference 10/.test(c.message)));
});

test('tax-included receipts are recognised by the math', () => {
  const r = normalizeReceipt({ merchant: 'Paper & Pixel Ltd', date: '2026-11-21', currency: 'GBP', subtotal: 38.4, taxes: [{ label: 'VAT', rate: 20, amount: 6.4 }], total: 38.4 });
  const v = validateReceipt(r, ctx);
  assert.equal(r.taxIncluded, true);
  assert.equal(v.status, 'ok');
  assert.ok(v.checks.find((c) => c.id === 'math.taxIncluded'));
});

test('wrong tax rate amount is a warning', () => {
  const v = validateReceipt(base({ taxes: [{ label: 'Sales tax', rate: 8.25, amount: 9.5 }], total: 74 }), ctx);
  assert.ok(v.checks.find((c) => c.id === 'math.taxRate'));
});

test('future date, missing total, not a receipt, duplicates, policy limits', () => {
  assert.ok(validateReceipt(base({ date: '2027-01-02' }), ctx).checks.find((c) => c.id === 'date.future'));
  assert.equal(validateReceipt(base({ total: null, subtotal: null, items: [] }), ctx).status, 'failed');
  assert.equal(validateReceipt(normalizeReceipt({ isReceipt: false }), ctx).status, 'failed');
  const dup = validateReceipt(base(), { ...ctx, duplicates: ['Looks like a duplicate of R-1'] });
  assert.equal(dup.status, 'review');
  const big = validateReceipt(base(), { ...ctx, approvalLimit: 50 });
  assert.ok(big.checks.find((c) => c.id === 'policy.approval'));
  const old = validateReceipt(base({ date: '2025-01-02' }), ctx);
  assert.ok(old.checks.find((c) => c.id === 'date.old'));
});

test('rules-only source lowers confidence', () => {
  assert.equal(validateReceipt(base(), { ...ctx, source: 'rules' }).confidence, 85);
});

test('categorizer: merchant rule > AI > keywords > fallback', () => {
  const cat = createCategorizer({ categories: DEFAULT_CATEGORIES, merchantRules: [{ match: 'Copper Kettle', category: 'Travel - Lodging' }, { match: '/^aws\\b/', category: 'Software & Subscriptions' }] });
  const r = base();
  assert.equal(cat.categorize(r, { aiCategory: 'Meals & Entertainment' }).source, 'rule');
  assert.equal(cat.categorize(normalizeReceipt({ merchant: 'AWS EMEA', total: 3 })).category, 'Software & Subscriptions');
  const other = normalizeReceipt({ merchant: 'Acme 123', total: 3 });
  assert.deepEqual([cat.categorize(other, { aiCategory: 'meals and entertainment' }).category, cat.categorize(other, { aiCategory: 'meals and entertainment' }).source], ['Meals & Entertainment', 'ai']);
  assert.equal(cat.categorize(normalizeReceipt({ merchant: 'Shell', items: [{ description: 'Diesel 40 L', amount: 70 }], total: 70 })).category, 'Fuel & Vehicle');
  assert.equal(cat.categorize(other, { aiCategory: 'Not a category' }).source, 'fallback');
  assert.equal(cat.categorize(other, { extraText: 'trip fare union station' }).category, 'Ground Transport');
  assert.throws(() => createCategorizer({ merchantRules: [{ match: 'x', category: 'Nope' }] }), /unknown category/);
});
