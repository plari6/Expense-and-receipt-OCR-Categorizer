// Offline test helpers: fake AI routers, fake OCR, a fake Google Sheet, a temp config.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLLMRouter, AIError } from '../src/ai/index.js';
import { loadConfig } from '../src/config.js';
import { FakeSheets } from '../src/dev/fake-sheets.js';
import { fakeServiceAccount } from '../src/dev/keys.js';
import { SheetsClient } from '../src/sheets/client.js';
import { GoogleAuth } from '../src/sheets/auth.js';

export const GOOD_JSON = {
  isReceipt: true, merchant: { name: 'The Copper Kettle Bistro', taxId: null }, date: '2026-11-14', time: '19:42', currency: 'USD',
  items: [{ description: 'Grilled Salmon', quantity: 1, amount: 24 }, { description: 'Mushroom Risotto', amount: 18.5 }, { description: 'Iced Tea', quantity: 2, unitPrice: 3, amount: 6 }, { description: 'Tiramisu', amount: 6 }],
  subtotal: 54.5, taxes: [{ label: 'Sales Tax', rate: 8.25, amount: 4.5 }], taxIncluded: false, tip: 10, total: 69,
  payment: { method: 'card', cardBrand: 'Visa', cardLast4: '4421' }, category: 'Meals & Entertainment', description: 'Dinner', confidence: 0.95,
};

/** A router over fake providers. `behaviour(req, model)` returns text or throws. */
export function fakeRouter(models, behaviour) {
  const calls = [];
  const providers = {
    fake: {
      configured: true,
      async complete(req) {
        calls.push(req);
        return { text: await behaviour(req, req.model) };
      },
    },
  };
  const router = createLLMRouter({ chain: models.map((m) => ({ provider: 'fake', model: m })), providers, timeoutMs: 2000, totalBudgetMs: 5000 });
  router.calls = calls;
  return router;
}

export const down = (model) => { throw new AIError('fake 503: overloaded', { kind: 'overloaded', status: 503, provider: 'fake', model }); };

export function tempConfig(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'receipts-test-'));
  const config = loadConfig({ OUT_DIR: join(dir, 'out'), CACHE_DIR: join(dir, 'cache'), TIMEZONE: 'UTC', RECEIPTS_CONFIG: join(dir, 'none.json') });
  return { ...config, ...extra, dir };
}

export async function fakeSheet() {
  const { serviceAccount, publicKey } = fakeServiceAccount('');
  const fake = new FakeSheets({ spreadsheetId: 'test-sheet', publicKey });
  const url = await fake.listen(0);
  serviceAccount.token_uri = `${url}/token`;
  const client = new SheetsClient({ auth: new GoogleAuth({ serviceAccount }), spreadsheetId: 'test-sheet', apiBase: url, backoffBaseMs: 5, retries: 3 });
  return { fake, client, url };
}
