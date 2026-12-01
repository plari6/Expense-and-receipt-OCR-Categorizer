import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { createGeminiProvider, createOpenAICompatibleProvider } from '../src/ai/index.js';
import { GOOD_JSON, fakeRouter, down, tempConfig } from './helpers.js';

const photo = readFileSync('examples/receipts/us-restaurant-copper-kettle.jpg');
const ocrText = readFileSync('test/fixtures/ocr/us-restaurant-copper-kettle.txt', 'utf8');
const fakeOcr = () => { let n = 0; const f = async () => { n++; return { text: ocrText }; }; f.count = () => n; return f; };

test('vision AI path: photo goes to the model as a file, record is ok and cached', async () => {
  const visionAI = fakeRouter(['v1'], () => JSON.stringify(GOOD_JSON));
  const config = tempConfig();
  const app = createApp({ config, visionAI, textAI: null, ocr: fakeOcr(), noSheets: true });
  const rec = await app.handle({ buffer: photo, filename: 'a.jpg' });
  assert.equal(rec.status, 'ok');
  assert.equal(rec.source, 'ai');
  assert.equal(rec.model, 'fake:v1');
  assert.equal(rec.category, 'Meals & Entertainment');
  assert.equal(rec.receipt.total, 69);
  const sent = visionAI.calls[0].messages[0].files[0];
  assert.equal(sent.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(sent.data, 'base64').length, photo.length);
  // Same photo again: not processed twice
  const again = await app.handle({ buffer: photo, filename: 'a.jpg' });
  assert.equal(again.alreadyLogged, true);
  assert.equal(visionAI.calls.length, 1);
  // --force re-reads but the AI answer comes from the cache
  const forced = await app.handle({ buffer: photo, filename: 'a.jpg' }, { force: true });
  assert.equal(forced.status, 'ok');
  assert.equal(visionAI.calls.length, 1);
});

test('fallback ladder: bad JSON -> next vision model', async () => {
  const visionAI = fakeRouter(['bad', 'good'], (req, model) => (model === 'bad' ? 'sorry I cannot' : JSON.stringify(GOOD_JSON)));
  const app = createApp({ config: tempConfig(), visionAI, textAI: null, ocr: null, noSheets: true });
  const rec = await app.handle({ buffer: photo, filename: 'a.jpg' });
  assert.equal(rec.model, 'fake:good');
  assert.ok(rec.failedModels[0].startsWith('fake:bad'));
});

test('fallback ladder: all vision models down -> local OCR -> text AI', async () => {
  const visionAI = fakeRouter(['v1', 'v2'], (req, m) => down(m));
  const textAI = fakeRouter(['t1'], (req) => {
    assert.match(req.messages[0].content, /OCR text/);
    return JSON.stringify(GOOD_JSON);
  });
  const ocr = fakeOcr();
  const app = createApp({ config: tempConfig(), visionAI, textAI, ocr, noSheets: true });
  const rec = await app.handle({ buffer: photo, filename: 'a.jpg' });
  assert.equal(rec.source, 'ocr+ai');
  assert.equal(rec.model, 'fake:t1');
  assert.equal(ocr.count(), 1);
  assert.equal(rec.failedModels.length, 2);
  assert.equal(rec.status, 'ok');
});

test('fallback ladder: every AI down -> OCR + rules (service keeps answering)', async () => {
  const visionAI = fakeRouter(['v1'], (req, m) => down(m));
  const textAI = fakeRouter(['t1'], (req, m) => down(m));
  const app = createApp({ config: tempConfig(), visionAI, textAI, ocr: fakeOcr(), noSheets: true });
  const rec = await app.handle({ buffer: photo, filename: 'a.jpg' }, {});
  assert.equal(rec.source, 'rules');
  assert.equal(rec.receipt.total, 69);
  assert.equal(rec.receipt.tip, 10);
  assert.equal(rec.category, 'Meals & Entertainment');
  assert.ok(rec.checks.some((c) => c.id === 'ocr.repaired'));
});

test('--no-ai never calls a model', async () => {
  const visionAI = fakeRouter(['v1'], () => { throw new Error('must not be called'); });
  const app = createApp({ config: tempConfig(), visionAI, textAI: visionAI, ocr: fakeOcr(), noSheets: true });
  const rec = await app.handle({ buffer: photo, filename: 'a.jpg' }, { noAi: true });
  assert.equal(rec.source, 'rules');
  assert.equal(visionAI.calls.length, 0);
});

test('unsupported files and PDFs without a vision model fail cleanly', async () => {
  const app = createApp({ config: tempConfig(), visionAI: null, textAI: null, ocr: fakeOcr(), noSheets: true });
  const txt = await app.handle({ buffer: Buffer.from('just some text, not an image'), filename: 'a.txt' });
  assert.equal(txt.status, 'failed');
  const pdf = await app.handle({ buffer: Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\n'), filename: 'r.pdf' });
  assert.equal(pdf.status, 'failed');
  assert.match(pdf.checks[0].message, /cannot read application\/pdf/);
});

test('a second photo of the same receipt is flagged as duplicate', async () => {
  const visionAI = fakeRouter(['v1'], () => JSON.stringify(GOOD_JSON));
  const app = createApp({ config: tempConfig(), visionAI, textAI: null, ocr: null, noSheets: true });
  await app.handle({ buffer: photo, filename: 'a.jpg' });
  const other = Buffer.concat([photo, Buffer.from('different bytes')]);
  const rec = await app.handle({ buffer: other, filename: 'b.jpg' });
  assert.equal(rec.status, 'review');
  assert.ok(rec.checks.some((c) => c.id === 'duplicate'));
});

test('not-a-receipt answer from the model', async () => {
  const visionAI = fakeRouter(['v1'], () => '{"isReceipt": false}');
  const app = createApp({ config: tempConfig(), visionAI, textAI: null, ocr: null, noSheets: true });
  const rec = await app.handle({ buffer: photo, filename: 'cat.jpg' });
  assert.equal(rec.status, 'failed');
  assert.equal(rec.checks[0].id, 'notReceipt');
});

test('Gemini provider sends the image as inlineData; OpenAI-compatible sends image_url and refuses PDF', async () => {
  let body;
  const fetchImpl = async (url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"total":1}' }] } }], choices: [{ message: { content: '{"total":1}' } }] }), { status: 200 });
  };
  const gem = createGeminiProvider({ apiKey: 'k', fetchImpl });
  await gem.complete({ model: 'gemini-x', system: 's', messages: [{ role: 'user', content: 'read', files: [{ mimeType: 'image/jpeg', data: 'AAA=' }] }] });
  assert.deepEqual(body.contents[0].parts[0], { inlineData: { mimeType: 'image/jpeg', data: 'AAA=' } });
  const oai = createOpenAICompatibleProvider({ name: 'groq', apiKey: 'k', baseURL: 'https://x', fetchImpl });
  await oai.complete({ model: 'm', messages: [{ role: 'user', content: 'read', files: [{ mimeType: 'image/png', data: 'BBB=' }] }] });
  assert.equal(body.messages[0].content[1].image_url.url, 'data:image/png;base64,BBB=');
  await assert.rejects(oai.complete({ model: 'm', messages: [{ role: 'user', content: 'read', files: [{ mimeType: 'application/pdf', data: 'C' }] }] }), /does not accept application\/pdf/);
});
