#!/usr/bin/env node
// receipts - Expense & Receipt OCR Categorizer CLI
import { Command } from 'commander';
import { existsSync, readFileSync, readdirSync, statSync, copyFileSync, writeFileSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import { loadDotenv, loadConfig, PROJECT_DIR } from '../src/config.js';
import { createApp } from '../src/app.js';
import { SUPPORTED_EXT, mapLimit } from '../src/util.js';
import { line, startWatcher } from '../src/watch.js';
import { summarize, formatReport } from '../src/report.js';
import { createApiServer, publicRecord } from '../src/server.js';
import { TelegramBot } from '../src/telegram.js';
import { runDemo } from '../src/demo.js';
import { FakeSheets } from '../src/dev/fake-sheets.js';
import { fakeServiceAccount } from '../src/dev/keys.js';

loadDotenv();
const pkg = JSON.parse(readFileSync(join(PROJECT_DIR, 'package.json'), 'utf8'));
const program = new Command();
program.name('receipts').description(pkg.description).version(pkg.version).option('--config <file>', 'config JSON (default receipts.config.json)');

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const cfg = () => loadConfig(process.env, { configPath: program.opts().config });
const verboseLog = (on) => (on ? (m) => console.error(m) : () => {});

function collectFiles(paths, recursive) {
  const out = [];
  const walk = (p, depth) => {
    const st = statSync(p);
    if (st.isDirectory()) {
      for (const n of readdirSync(p)) {
        if (n === 'processed' || n.startsWith('.')) continue;
        const full = join(p, n);
        if (statSync(full).isDirectory()) { if (recursive) walk(full, depth + 1); } else if (SUPPORTED_EXT.test(n)) out.push(full);
      }
    } else out.push(p);
  };
  for (const p of paths) {
    if (!existsSync(p)) throw new Error(`Not found: ${p}`);
    walk(resolve(p), 0);
  }
  return out;
}

program.command('scan')
  .description('read receipt photos/PDFs, categorize them and log them to Google Sheets + the local ledger')
  .argument('<paths...>', 'files or folders')
  .option('-o, --out <dir>', 'ledger/CSV folder (default OUT_DIR or ./receipts-out)')
  .option('-r, --recursive', 'include sub-folders')
  .option('-c, --concurrency <n>', 'receipts in parallel', (v) => Number(v))
  .option('--by <name>', 'value for the "Submitted By" column', '')
  .option('--no-ai', 'local OCR + rules only (no AI calls)')
  .option('--no-sheets', 'do not write to Google Sheets')
  .option('--no-cache', 'ignore cached AI answers')
  .option('--dry-run', 'show what would be logged, write nothing')
  .option('--force', 're-read receipts that are already logged and update their rows')
  .option('--simulate-outage <providers>', 'make providers fail (e.g. gemini) to demo the fallback')
  .option('--json', 'print records as JSON')
  .option('--fail-on-review', 'exit code 2 when any receipt needs review (CI / scripts)')
  .option('-v, --verbose', 'show model fallbacks')
  .action(async (paths, o) => {
    const config = cfg();
    if (o.out) config.outDir = resolve(o.out);
    const files = collectFiles(paths, o.recursive);
    if (!files.length) throw new Error('No receipt files found (jpg, png, webp, heic, gif, pdf)');
    const app = createApp({ config, noSheets: !o.sheets || o.dryRun, simulate: list(o.simulateOutage), log: verboseLog(o.verbose) });
    if (o.sheets && !o.dryRun && !app.sheet) console.error(`Google Sheets: ${app.sheetError || 'not configured (set SPREADSHEET_ID and a service account) - logging to the local ledger only'}`);
    const recs = await mapLimit(files, o.concurrency || config.concurrency, async (f) => {
      const rec = await app.handle({ buffer: readFileSync(f), filename: basename(f), submittedBy: o.by, channel: 'cli' }, { noAi: !o.ai, force: o.force, dryRun: o.dryRun, useCache: o.cache });
      if (!o.json) console.log(line(rec));
      return rec;
    });
    if (!o.dryRun) app.ledger.writeCsv();
    await app.close();
    if (o.json) console.log(JSON.stringify(recs.map(publicRecord), null, 2));
    else {
      const n = (s) => recs.filter((r) => !r.alreadyLogged && r.status === s).length;
      console.log(`\n${recs.length} files: ${n('ok')} ok, ${n('review')} review, ${n('failed')} failed, ${recs.filter((r) => r.alreadyLogged).length} already logged.${o.dryRun ? ' (dry run)' : ` Ledger: ${config.outDir}`}`);
    }
    if (recs.some((r) => r.status === 'failed' && !r.alreadyLogged)) process.exitCode = 1;
    else if (o.failOnReview && recs.some((r) => r.status === 'review')) process.exitCode = 2;
  });

program.command('watch')
  .description('hot folder: process every photo dropped into <dir>, move it to processed/<status>/')
  .argument('<dir>')
  .option('--no-move', 'leave files in place')
  .option('--no-ai', 'local OCR + rules only')
  .option('-v, --verbose')
  .action(async (dir, o) => {
    const config = cfg();
    const app = createApp({ config, log: verboseLog(o.verbose) });
    if (!app.sheet) console.error(`Google Sheets: ${app.sheetError || 'not configured'} - local ledger only`);
    console.log(`Watching ${resolve(dir)} (Ctrl+C to stop)`);
    startWatcher(app, resolve(dir), { move: o.move, noAi: !o.ai });
  });

program.command('serve')
  .description('HTTP API: POST /api/receipts (raw image or {base64}), PATCH /api/receipts/:id, GET /api/report, /health')
  .option('-p, --port <n>', 'port', (v) => Number(v))
  .option('--host <host>', 'bind address (0.0.0.0 in Docker)')
  .option('-v, --verbose')
  .action(async (o) => {
    const config = cfg();
    const app = createApp({ config, log: verboseLog(o.verbose) });
    const server = createApiServer(app, { apiKey: config.server.apiKey, maxBytes: (config.maxFileMb + 2) * 1024 * 1024, concurrency: config.concurrency });
    const port = o.port || config.server.port;
    const host = o.host || config.server.host;
    server.listen(port, host, () => console.log(`receipts API on http://${host}:${port}  (auth: ${config.server.apiKey ? 'API_KEY' : 'NONE - set API_KEY before exposing it'}, sheets: ${app.sheet ? 'on' : 'off'})`));
  });

program.command('telegram')
  .description('Telegram bot: staff send receipt photos, the bot logs them and replies')
  .option('-v, --verbose')
  .action(async (o) => {
    const config = cfg();
    const app = createApp({ config, log: verboseLog(o.verbose) });
    if (!app.sheet) console.error(`Google Sheets: ${app.sheetError || 'not configured'} - local ledger only`);
    const bot = new TelegramBot({ token: config.telegram.token, app, allowed: config.telegram.allowed, apiBase: process.env.TELEGRAM_API_BASE || undefined });
    process.on('SIGINT', () => { bot.stop(); process.exit(0); });
    await bot.run();
  });

program.command('report')
  .description('spend by currency and category, tax totals, receipts to review (from the local ledger)')
  .option('-m, --month <YYYY-MM>')
  .option('--from <YYYY-MM-DD>')
  .option('--to <YYYY-MM-DD>')
  .option('-o, --out <dir>', 'ledger folder')
  .option('--json')
  .action((o) => {
    const config = cfg();
    if (o.out) config.outDir = resolve(o.out);
    const app = createApp({ config, noSheets: true, visionAI: null, textAI: null, ocr: null });
    const s = summarize(app.ledger.all(), { month: o.month, from: o.from, to: o.to });
    console.log(o.json ? JSON.stringify(s, null, 2) : formatReport(s));
  });

program.command('sync')
  .description('push ledger receipts that are not in the Google Sheet yet (after an outage or when connecting a sheet later)')
  .option('--all', 'rewrite every logged receipt')
  .action(async (o) => {
    const app = createApp({ config: cfg(), visionAI: null, textAI: null, ocr: null });
    const res = await app.syncSheet({ all: o.all });
    console.log(`Sheet: ${res.appended.length} appended, ${res.updated.length} updated, ${res.skipped.length} already there.`);
  });

program.command('set-category')
  .description('change the category of a logged receipt (ledger + sheet)')
  .argument('<id>', 'Receipt ID, e.g. R-1A2B3C4D5E')
  .argument('<category...>')
  .action(async (id, category) => {
    const app = createApp({ config: cfg(), visionAI: null, textAI: null, ocr: null });
    const rec = await app.setCategory(id, category.join(' '));
    console.log(`${rec.id}: ${rec.category} (${rec.glCode})`);
  });

program.command('categories')
  .description('list categories, GL codes and merchant rules')
  .action(() => {
    const config = cfg();
    for (const c of config.categories) console.log(`${(c.glCode || '').padEnd(6)} ${c.name}${c.keywords?.length ? `  [${c.keywords.slice(0, 6).join(', ')}${c.keywords.length > 6 ? ', ...' : ''}]` : ''}`);
    if (config.merchantRules.length) {
      console.log('\nMerchant rules:');
      for (const r of config.merchantRules) console.log(`  ${r.match} -> ${r.category}`);
    }
  });

program.command('doctor')
  .description('check AI keys, models, OCR, Google Sheets access and Telegram')
  .option('--ping', 'send a tiny request to every configured AI model')
  .action(async (o) => {
    const config = cfg();
    const app = createApp({ config });
    console.log(`Config file: ${config.configFile || '(none, defaults)'} | currency ${config.defaultCurrency} | timezone ${config.timeZone} | ledger ${config.outDir}`);
    for (const [label, router] of [['Vision chain', app.visionAI], ['Text chain (after OCR)', app.textAI]]) {
      console.log(`\n${label}:`);
      for (const t of router.status()) {
        let extra = t.enabled ? '' : `  (${t.disabledReason})`;
        if (o.ping && t.enabled) {
          const t0 = Date.now();
          try {
            await router.generate({ only: t.id, messages: [{ role: 'user', content: 'Reply with the word OK.' }], maxTokens: 1024, timeoutMs: 20_000, totalBudgetMs: 20_000 });
            extra = `  OK ${Date.now() - t0} ms`;
          } catch (err) {
            extra = `  FAIL ${err.attempts?.[0]?.kind || ''} ${(err.attempts?.[0]?.error || err.message).slice(0, 90)}`;
          }
        }
        console.log(`  ${t.enabled ? '●' : '○'} ${t.id}${extra}`);
      }
    }
    console.log(`\nLocal OCR fallback: ${config.ocr ? `on (tesseract.js, languages ${config.ocrLangs})` : 'off'}`);
    if (!app.sheet) console.log(`\nGoogle Sheets: ${app.sheetError || 'not configured (SPREADSHEET_ID + GOOGLE_SERVICE_ACCOUNT_FILE)'}`);
    else {
      try {
        const layout = await app.sheet.ensure();
        console.log(`\nGoogle Sheets: OK - tab "${config.sheets.tab}" has ${layout.header.length} columns (service account ${app.sheet.client.auth.email})`);
      } catch (err) {
        console.log(`\nGoogle Sheets: FAIL - ${err.message}`);
        process.exitCode = 1;
      }
    }
    console.log(`Telegram bot: ${config.telegram.token ? `token set, allowed users: ${config.telegram.allowed.join(', ') || 'none yet'}` : 'not configured'}`);
    console.log(`HTTP API key: ${config.server.apiKey ? 'set' : 'not set'}`);
    await app.close();
  });

program.command('init')
  .description('create .env and receipts.config.json in the current folder (never overwrites)')
  .action(() => {
    for (const [src, dest] of [['.env.example', '.env'], ['receipts.config.example.json', 'receipts.config.json']]) {
      if (existsSync(dest)) console.log(`${dest} exists, kept`);
      else { copyFileSync(join(PROJECT_DIR, src), dest); console.log(`created ${dest}`); }
    }
  });

program.command('demo')
  .description('run the 6 sample receipts end to end into a local fake Google Sheet and score accuracy')
  .option('--no-ai', 'local OCR + rules only')
  .option('--serve', 'keep the fake sheet open in the browser')
  .option('-p, --port <n>', 'port for --serve', (v) => Number(v), 8790)
  .option('--simulate-outage <providers>', 'e.g. gemini')
  .option('-v, --verbose')
  .action(async (o) => {
    const config = cfg();
    await runDemo({ config, noAi: !o.ai, serve: o.serve, port: o.port, simulate: list(o.simulateOutage), log: console.log });
    if (!o.serve) process.exit(0);
  });

program.command('dev-sheets')
  .description('run a local fake Google Sheets API (try serve/telegram/scan without a Google account)')
  .option('-p, --port <n>', 'port', (v) => Number(v), 8790)
  .action(async (o) => {
    const { serviceAccount, publicKey } = fakeServiceAccount('');
    const fake = new FakeSheets({ spreadsheetId: 'dev-expenses', publicKey, title: 'Dev Expenses' });
    const url = await fake.listen(o.port);
    serviceAccount.token_uri = `${url}/token`;
    writeFileSync('.receipts-dev-key.json', JSON.stringify(serviceAccount, null, 2));
    console.log(`Fake Google Sheets at ${url} (open it in a browser). Put these in .env:\n\nSPREADSHEET_ID=dev-expenses\nSHEETS_API_BASE=${url}\nGOOGLE_SERVICE_ACCOUNT_FILE=.receipts-dev-key.json\n\nData lives in memory until you stop this (Ctrl+C).`);
  });

program.parseAsync().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
