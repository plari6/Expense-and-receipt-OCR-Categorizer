import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { ExpenseSheet, SHEET_COLUMNS } from '../src/sheets/expense-sheet.js';
import { createApiServer } from '../src/server.js';
import { TelegramBot } from '../src/telegram.js';
import { summarize, formatReport } from '../src/report.js';
import { GOOD_JSON, fakeRouter, tempConfig, fakeSheet } from './helpers.js';

const photo = readFileSync('examples/receipts/us-restaurant-copper-kettle.jpg');
const photo2 = readFileSync('examples/receipts/uk-office-paper-pixel.jpg');
const UK_JSON = { merchant: { name: 'Paper & Pixel Ltd', taxId: 'GB 302 4719 58' }, date: '2026-11-21', currency: 'GBP', subtotal: 38.4, taxes: [{ label: 'VAT', rate: 20, amount: 6.4 }], taxIncluded: true, total: 38.4, category: 'Office Supplies' };
const byFile = (req) => (req.messages[0].files[0].data.length === photo.toString('base64').length ? GOOD_JSON : UK_JSON);
const vision = () => fakeRouter(['v1'], (req) => JSON.stringify(byFile(req)));

test('Google Sheet: creates Expenses + Summary tabs, logs rows, never duplicates, keeps owner columns', async () => {
  const { fake, client } = await fakeSheet();
  try {
    const app = createApp({ config: tempConfig(), visionAI: vision(), textAI: null, ocr: null, sheetsClient: client });
    const r1 = await app.handle({ buffer: photo, filename: 'dinner.jpg', submittedBy: 'Ana' });
    assert.equal(r1.sheetRow, 2);
    assert.deepEqual(fake.sheets.map((s) => s.properties.title), ['Sheet1', 'Expenses', 'Summary']);
    assert.match(fake.values('Summary')[1][0], /^=QUERY\('Expenses'!A:W/);
    const recs = fake.records('Expenses');
    assert.equal(recs.length, 1);
    assert.equal(recs[0]['Receipt ID'], r1.id);
    assert.equal(recs[0].Total, 69);
    assert.equal(recs[0].Date, 46340); // real date cell
    assert.equal(recs[0]['Submitted By'], 'Ana');
    assert.equal(recs[0].Payment, 'Visa ****4421');

    // Owner adds a "Approved" column at the front and sorts: we still find our columns by name.
    fake.insertColumn('Expenses', 0, 'Approved');
    fake.setCell('Expenses', 'A2', 'YES');
    const r2 = await app.handle({ buffer: photo2, filename: 'paper.jpg' });
    assert.equal(r2.sheetRow, 3);
    const rows = fake.records('Expenses');
    assert.equal(rows[0].Approved, 'YES');
    assert.equal(rows[1].Merchant, 'Paper & Pixel Ltd');
    assert.equal(rows[1]['Tax Included'], 'Yes');

    // Category change rewrites the row in place, keeps the owner's cell.
    await app.setCategory(r1.id, 'travel - lodging');
    const after = fake.records('Expenses');
    assert.equal(after.length, 2);
    assert.equal(after[0].Category, 'Travel - Lodging');
    assert.equal(after[0].Approved, 'YES');
    assert.equal(app.ledger.get(r1.id).categorySource, 'manual');
  } finally {
    await fake.close();
  }
});

test('Google Sheet: text that looks like a formula stays text (RAW input)', async () => {
  const { fake, client } = await fakeSheet();
  try {
    const sheet = new ExpenseSheet(client);
    await sheet.upsert([{ id: 'R-EVIL', status: 'ok', processedAt: new Date().toISOString(), receipt: { merchant: { name: '=IMPORTXML("http://x")' }, items: [], taxes: [] } }]);
    assert.equal(fake.records('Expenses')[0].Merchant, '=IMPORTXML("http://x")');
    assert.ok(fake.log.every((l) => !l.includes('USER_ENTERED') || l.includes('Summary')));
  } finally {
    await fake.close();
  }
});

test('Sheets outage: receipt is kept in the ledger, retried 503s succeed, "sync" pushes later', async () => {
  const { fake, client } = await fakeSheet();
  try {
    const config = tempConfig();
    const app = createApp({ config, visionAI: vision(), textAI: null, ocr: null, sheetsClient: client });
    fake.failNext(2, 503); // retried transparently
    const r1 = await app.handle({ buffer: photo, filename: 'a.jpg' });
    assert.equal(r1.sheetRow, 2);
    fake.failNext(50, 503); // longer than the retry budget
    const r2 = await app.handle({ buffer: photo2, filename: 'b.jpg' });
    assert.ok(r2.sheetError);
    assert.equal(r2.status, 'ok');
    fake.failures.length = 0;
    const res = await app.syncSheet();
    assert.deepEqual(res.appended, [r2.id]);
    assert.equal(fake.records('Expenses').length, 2);
    assert.ok(existsSync(join(config.outDir, 'ledger.jsonl')));
    const csv = readFileSync(app.ledger.writeCsv(), 'utf8');
    assert.match(csv, /^﻿Receipt ID,Date,Merchant/);
    assert.match(csv, /Paper & Pixel Ltd/);
  } finally {
    await fake.close();
  }
});

test('report: totals per currency and category, reclaimable tax', async () => {
  const app = createApp({ config: tempConfig(), visionAI: vision(), textAI: null, ocr: null, noSheets: true });
  await app.handle({ buffer: photo, filename: 'a.jpg' });
  await app.handle({ buffer: photo2, filename: 'b.jpg' });
  const s = summarize(app.ledger.all(), { month: '2026-11' });
  assert.equal(s.receipts, 2);
  const gbp = s.currencies.find((c) => c.currency === 'GBP');
  assert.equal(gbp.reclaimableTax, 6.4);
  const usd = s.currencies.find((c) => c.currency === 'USD');
  assert.equal(usd.total, 69);
  assert.equal(usd.tip, 10);
  assert.match(formatReport(s), /Meals & Entertainment/);
  assert.equal(summarize(app.ledger.all(), { month: '2026-10' }).receipts, 0);
});

test('HTTP API: auth, raw upload, base64 JSON, PATCH category, report, health', async () => {
  const app = createApp({ config: tempConfig(), visionAI: vision(), textAI: null, ocr: null, noSheets: true });
  const server = createApiServer(app, { apiKey: 'secret' });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const auth = { authorization: 'Bearer secret' };
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/receipts`, { method: 'POST', body: photo })).status, 401);
    const r1 = await fetch(`${base}/api/receipts?submittedBy=Ana`, { method: 'POST', headers: { ...auth, 'content-type': 'image/jpeg' }, body: photo });
    assert.equal(r1.status, 201);
    const j1 = await r1.json();
    assert.equal(j1.receipt.total, 69);
    assert.equal(j1.submittedBy, 'Ana');
    const r2 = await fetch(`${base}/api/receipts`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ filename: 'p.jpg', base64: `data:image/jpeg;base64,${photo2.toString('base64')}` }) });
    assert.equal(r2.status, 201);
    const again = await fetch(`${base}/api/receipts`, { method: 'POST', headers: { ...auth, 'content-type': 'image/jpeg' }, body: photo });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).alreadyLogged, true);
    const bad = await fetch(`${base}/api/receipts`, { method: 'POST', headers: { ...auth, 'content-type': 'text/plain' }, body: 'hello there not an image' });
    assert.equal(bad.status, 422);
    const p = await fetch(`${base}/api/receipts/${j1.id}`, { method: 'PATCH', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ category: 'Ground Transport' }) });
    assert.equal((await p.json()).category, 'Ground Transport');
    const p404 = await fetch(`${base}/api/receipts/R-0000000000`, { method: 'PATCH', headers: auth, body: '{"category":"Other"}' });
    assert.equal(p404.status, 404);
    const rep = await (await fetch(`${base}/api/report?month=2026-11`, { headers: auth })).json();
    assert.equal(rep.receipts, 2);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

test('Telegram bot: photo -> logged reply with category button; strangers refused; button changes category', async () => {
  const app = createApp({ config: tempConfig(), visionAI: vision(), textAI: null, ocr: null, noSheets: true });
  const sent = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.includes('/file/bot')) return new Response(photo);
    const method = u.split('/').pop();
    const body = init?.body ? JSON.parse(init.body) : {};
    sent.push({ method, body });
    if (method === 'getFile') return Response.json({ ok: true, result: { file_id: body.file_id, file_size: photo.length, file_path: 'photos/file_1.jpg' } });
    return Response.json({ ok: true, result: { message_id: 99 } });
  };
  const bot = new TelegramBot({ token: 'T', app, allowed: ['111', '@boss'], fetchImpl, log: () => {} });

  await bot.handleUpdate({ update_id: 1, message: { message_id: 5, chat: { id: 7 }, from: { id: 222, first_name: 'Eve' }, photo: [{ file_id: 'small' }, { file_id: 'big' }] } });
  assert.match(sent.at(-1).body.text, /Not authorised.*222/);

  await bot.handleUpdate({ update_id: 2, message: { message_id: 6, chat: { id: 7 }, from: { id: 111, first_name: 'Ana', last_name: 'Diaz' }, photo: [{ file_id: 'small' }, { file_id: 'big' }] } });
  assert.equal(sent.find((s) => s.method === 'getFile').body.file_id, 'big', 'largest photo size is used');
  const reply = sent.at(-1);
  assert.equal(reply.method, 'sendMessage');
  assert.match(reply.body.text, /The Copper Kettle Bistro - \$69\.00/);
  assert.match(reply.body.text, /Category: Meals & Entertainment/);
  const id = reply.body.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1];
  assert.equal(app.ledger.get(id).submittedBy, 'Ana Diaz');
  assert.equal(app.ledger.get(id).channel, 'telegram');

  await bot.handleUpdate({ update_id: 3, callback_query: { id: 'q1', from: { id: 1, username: 'Boss' }, data: `cat:${id}`, message: { message_id: 99, chat: { id: 7 } } } });
  const kb = sent.at(-1).body.reply_markup.inline_keyboard.flat();
  const lodging = kb.find((b) => b.text === 'Travel - Lodging');
  await bot.handleUpdate({ update_id: 4, callback_query: { id: 'q2', from: { id: 1, username: 'boss' }, data: lodging.callback_data, message: { message_id: 99, chat: { id: 7 } } } });
  assert.equal(app.ledger.get(id).category, 'Travel - Lodging');
  assert.match(sent.at(-1).body.text, /Category: Travel - Lodging/);

  await bot.handleUpdate({ update_id: 5, message: { message_id: 8, chat: { id: 7 }, from: { id: 111 }, text: '/report 2026-11' } });
  assert.match(sent.at(-1).body.text, /Expense report - 2026-11: 1 receipts/);
});

test('sheet column list is stable (clients build formulas on it)', () => {
  assert.equal(SHEET_COLUMNS[0].header, 'Receipt ID');
  assert.equal(SHEET_COLUMNS.length, 23);
});
