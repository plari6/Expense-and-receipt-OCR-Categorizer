// End-to-end demo: the 6 sample receipt photos -> extraction -> categories -> a local fake Google Sheet.
// Scores the result against examples/receipts/expected.json so you can show accuracy to a client.
import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FakeSheets } from './dev/fake-sheets.js';
import { fakeServiceAccount } from './dev/keys.js';
import { createApp, createSheetsClient } from './app.js';
import { PROJECT_DIR } from './config.js';
import { mapLimit, near } from './util.js';
import { line } from './watch.js';
import { summarize, formatReport } from './report.js';

export const SAMPLES_DIR = join(PROJECT_DIR, 'examples', 'receipts');

const simple = (s) => String(s || '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');

export function score(rec, exp) {
  const r = rec.receipt || {};
  const fields = {
    merchant: simple(r.merchant?.name).includes(simple(exp.merchant).slice(0, 10)),
    date: r.date === exp.date,
    currency: r.currency === exp.currency,
    total: near(r.total, exp.total),
    tax: near(r.taxTotal ?? 0, exp.tax ?? 0),
    tip: exp.tip == null ? !r.tip : near(r.tip, exp.tip),
    category: rec.category === exp.category,
  };
  return { fields, correct: Object.values(fields).filter(Boolean).length, of: Object.keys(fields).length };
}

export async function runDemo({ config, env = process.env, noAi = false, serve = false, simulate = [], port = 8790, log = console.log }) {
  const { serviceAccount, publicKey } = fakeServiceAccount('');
  const fake = new FakeSheets({ spreadsheetId: 'demo-expenses', publicKey, title: 'Expenses 2026 (demo)' });
  const url = await fake.listen(serve ? port : 0);
  serviceAccount.token_uri = `${url}/token`;

  const demoConfig = {
    ...config,
    outDir: resolve(config.outDir, 'demo'),
    sheets: { ...config.sheets, spreadsheetId: 'demo-expenses', apiBase: url },
  };
  rmSync(demoConfig.outDir, { recursive: true, force: true }); // fresh ledger each run (AI cache is kept)
  const sheetsClient = createSheetsClient(demoConfig, { ...env, GOOGLE_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount), GOOGLE_SERVICE_ACCOUNT_FILE: '' });
  const app = createApp({ config: demoConfig, env, sheetsClient, simulate, log: (m) => log(`  ${m}`) });

  const expected = JSON.parse(readFileSync(join(SAMPLES_DIR, 'expected.json'), 'utf8'));
  const files = readdirSync(SAMPLES_DIR).filter((f) => expected[f]);
  const aiReady = !noAi && app.visionAI.enabledCount > 0;
  log(`Demo: ${files.length} receipt photos -> ${aiReady ? 'vision AI (multi-model fallback)' : 'local OCR + rules (no AI)'} -> fake Google Sheet at ${url}`);
  if (!noAi && !aiReady) log('  (no AI key set: using local OCR + rules. Add GEMINI_API_KEY to .env for AI vision.)');
  if (simulate.length) log(`  simulating an outage of: ${simulate.join(', ')}`);
  log('');

  const t0 = Date.now();
  const results = await mapLimit(files, config.concurrency, async (f) => {
    const rec = await app.handle({ buffer: readFileSync(join(SAMPLES_DIR, f)), filename: f, submittedBy: 'Demo User', channel: 'demo' }, { noAi });
    log(line(rec));
    return rec;
  });

  log('\nAccuracy against the printed values:');
  let correct = 0;
  let of = 0;
  for (const rec of results) {
    const s = score(rec, expected[rec.file]);
    correct += s.correct;
    of += s.of;
    const misses = Object.entries(s.fields).filter(([, ok]) => !ok).map(([k]) => k);
    log(`  ${rec.file.padEnd(34)} ${s.correct}/${s.of}${misses.length ? `  missed: ${misses.join(', ')}` : ''}`);
  }
  log(`  Overall: ${correct}/${of} fields (${Math.round((correct / of) * 100)}%) in ${((Date.now() - t0) / 1000).toFixed(1)} s\n`);

  log(`Google Sheet tab "${demoConfig.sheets.tab}" (first columns):`);
  const cols = ['Receipt ID', 'Date', 'Merchant', 'Category', 'Currency', 'Tax', 'Total', 'Status'];
  const vals = fake.values(demoConfig.sheets.tab);
  const idx = cols.map((c) => vals[0].indexOf(c));
  const view = vals.map((r, ri) => idx.map((i) => fake.display(demoConfig.sheets.tab, ri, i, r[i])));
  const w = cols.map((_, c) => Math.min(26, Math.max(...view.map((r) => String(r[c] ?? '').length))));
  for (const r of view) log(`  | ${r.map((v, c) => String(v ?? '').slice(0, w[c]).padEnd(w[c])).join(' | ')} |`);
  log(`\nTabs created: ${fake.sheets.map((s) => s.properties.title).join(', ')}`);
  log(`\n${formatReport(summarize(app.ledger.all()))}`);
  log(`\nLocal ledger: ${app.ledger.writeCsv()}`);

  await app.close();
  if (serve) {
    log(`\nOpen ${url} to see the sheet (Ctrl+C to stop).`);
    return { app, fake, results, correct, of };
  }
  await fake.close();
  return { app, fake, results, correct, of };
}
