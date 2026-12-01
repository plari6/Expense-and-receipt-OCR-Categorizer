import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseAmount, parseDate, parseTime, detectCurrency, normalizeCurrency } from '../src/extract/parse.js';
import { parseReceiptText } from '../src/extract/rules.js';
import { normalizeReceipt, parseAiReceipt } from '../src/extract/schema.js';
import { sniffMime, parseJsonLoose, isoDateToSerial } from '../src/util.js';

test('parseAmount handles US, EU, Swiss and accounting formats', () => {
  assert.equal(parseAmount('1,234.56'), 1234.56);
  assert.equal(parseAmount('1.234,56'), 1234.56);
  assert.equal(parseAmount('12,50'), 12.5);
  assert.equal(parseAmount("1'234.50"), 1234.5);
  assert.equal(parseAmount('1 234,56'), 1234.56);
  assert.equal(parseAmount('$69.00'), 69);
  assert.equal(parseAmount('(4.00)'), -4);
  assert.equal(parseAmount('4.00-'), -4);
  assert.equal(parseAmount('1,234'), 1234);
  assert.equal(parseAmount('abc'), null);
});

test('parseDate reads ISO, dotted, slashed and month-name dates', () => {
  assert.equal(parseDate('2026-11-20 23:10'), '2026-11-20');
  assert.equal(parseDate('03.11.2026 08:17'), '2026-11-03');
  assert.equal(parseDate('11/14/2026', { dayFirst: false }), '2026-11-14');
  assert.equal(parseDate('03/11/2026', { dayFirst: true }), '2026-11-03');
  assert.equal(parseDate('03/11/2026', { dayFirst: false }), '2026-03-11');
  assert.equal(parseDate('25/11/2026', { dayFirst: false }), '2026-11-25', 'impossible month flips');
  assert.equal(parseDate('Departure: Nov 18, 2026'), '2026-11-18');
  assert.equal(parseDate('18 novembre 2026'), '2026-11-18');
  assert.equal(parseDate('31.02.2026'), null);
});

test('parseTime and currencies', () => {
  assert.equal(parseTime('7:42 PM'), '19:42');
  assert.equal(parseTime('08:03 AM'), '08:03');
  assert.equal(detectCurrency('TOTAL CAD 29.99'), 'CAD');
  assert.equal(detectCurrency('Total £38.40'), 'GBP');
  assert.equal(detectCurrency('HST 13% 2.99 Total $29.99'), 'CAD');
  assert.equal(detectCurrency('SUMME 71,46 MwSt'), 'EUR');
  assert.equal(detectCurrency('Total $9.63', 'USD'), 'USD');
  assert.equal(normalizeCurrency('€'), 'EUR');
  assert.equal(normalizeCurrency('$'), null);
});

test('sniffMime trusts bytes, not extensions', () => {
  assert.equal(sniffMime(readFileSync('examples/receipts/de-fuel-nordtank.jpg')), 'image/jpeg');
  assert.equal(sniffMime(readFileSync('examples/receipts/us-hotel-harborview.png')), 'image/png');
  assert.equal(sniffMime(Buffer.from('%PDF-1.7\n.........')), 'application/pdf');
  const heic = Buffer.alloc(16); heic.write('ftypheic', 4, 'latin1');
  assert.equal(sniffMime(heic), 'image/heic');
  assert.equal(sniffMime(Buffer.from('hello world, not an image')), null);
});

test('parseJsonLoose strips fences and prose', () => {
  assert.deepEqual(parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonLoose('Here you go: {"a":2} hope it helps'), { a: 2 });
  assert.throws(() => parseJsonLoose('no json'));
  assert.equal(isoDateToSerial('2026-11-14'), 46340);
});

test('normalizeReceipt coerces messy model output', () => {
  const r = normalizeReceipt({
    merchant: 'Café Lumière', date: '14/11/2026', currency: '€', total: '1.234,50', subtotal: '1037,39',
    taxes: [{ label: 'TVA', rate: 0.19, amount: '197,11' }], taxIncluded: 'true',
    payment: { method: 'Card', cardLast4: '**** 4421' }, items: [{ name: 'Menu', price: '12,50' }], confidence: 0.9,
  });
  assert.equal(r.merchant.name, 'Café Lumière');
  assert.equal(r.date, '2026-11-14');
  assert.equal(r.currency, 'EUR');
  assert.equal(r.total, 1234.5);
  assert.equal(r.taxes[0].rate, 19);
  assert.equal(r.taxTotal, 197.11);
  assert.equal(r.taxIncluded, true);
  assert.equal(r.payment.cardLast4, '4421');
  assert.equal(r.items[0].unitPrice, 12.5);
  // US receipt with a slashed date: month first
  assert.equal(normalizeReceipt({ date: '03/11/2026', currency: 'USD', total: 1 }).date, '2026-03-11');
});

test('parseAiReceipt rejects empty answers so the router tries the next model', () => {
  assert.throws(() => parseAiReceipt('{"merchant":{"name":"x"}}', parseJsonLoose), /neither total nor items/);
  assert.equal(parseAiReceipt('{"isReceipt": false}', parseJsonLoose).isReceipt, false);
  assert.equal(parseAiReceipt('{"total": 5}', parseJsonLoose).total, 5);
});

// Real tesseract output of the sample photos (with its OCR mistakes) -> the rules parser + repairs.
const EXPECT = {
  'ca-taxi-maple-cab': { total: 29.99, tax: 2.99, tip: 4, date: '2026-11-20', currency: 'CAD', repaired: true },
  'de-fuel-nordtank': { total: 71.46, tax: 11.41, tip: null, date: '2026-11-03', currency: 'EUR', taxIncluded: true },
  'uk-office-paper-pixel': { total: 38.4, tax: 6.4, tip: null, date: '2026-11-21', currency: 'GBP', taxIncluded: true },
  'us-coffee-bean-there': { total: 9.63, tax: 0.63, tip: null, date: '2026-11-25', currency: 'USD', repaired: true },
  'us-hotel-harborview': { total: 324.82, tax: 26.82, tip: null, date: '2026-11-18', currency: 'USD' },
  'us-restaurant-copper-kettle': { total: 69, tax: 4.5, tip: 10, date: '2026-11-14', currency: 'USD', repaired: true },
};
for (const [name, e] of Object.entries(EXPECT)) {
  test(`rules parser on real OCR text: ${name}`, () => {
    const text = readFileSync(`test/fixtures/ocr/${name}.txt`, 'utf8');
    const raw = parseReceiptText(text, { defaultCurrency: 'USD', today: '2026-12-01' });
    const r = normalizeReceipt(raw, { defaultCurrency: 'USD' });
    assert.equal(r.total, e.total, 'total');
    assert.equal(r.taxTotal, e.tax, 'tax');
    assert.equal(r.tip, e.tip, 'tip');
    assert.equal(r.date, e.date, 'date');
    assert.equal(r.currency, e.currency, 'currency');
    assert.ok(r.merchant.name, 'merchant');
    if (e.taxIncluded) assert.equal(r.taxIncluded, true);
    if (e.repaired) assert.ok(raw.repairs.length > 0, 'repair is reported for review');
  });
}
