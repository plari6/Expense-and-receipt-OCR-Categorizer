// HTTP API for n8n / Make / Zapier / mobile shortcuts / email-to-webhook services.
//   POST  /api/receipts            raw image/PDF body (Content-Type image/* or application/pdf)
//                                  or JSON { filename, base64, submittedBy }
//                                  query: ?submittedBy=&force=1&dryRun=1&noAi=1
//   PATCH /api/receipts/:id        JSON { category }
//   GET   /api/receipts/:id
//   GET   /api/report?month=YYYY-MM
//   GET   /health
// Auth: API_KEY via "Authorization: Bearer <key>" or "x-api-key".
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { summarize } from './report.js';

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export function publicRecord(r) {
  const { ocrText, ...rest } = r;
  return rest;
}

export function createApiServer(app, { apiKey = '', maxBytes = 20 * 1024 * 1024, concurrency = 3 } = {}) {
  let active = 0;
  const waiting = [];
  const acquire = () => (active < concurrency ? (active++, Promise.resolve()) : new Promise((r) => waiting.push(r)).then(() => { active++; }));
  const release = () => { active--; waiting.shift()?.(); };

  async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > maxBytes) {
        const err = new Error(`Body larger than ${Math.round(maxBytes / 1048576)} MB`);
        err.status = 413;
        throw err;
      }
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/health') {
        const st = app.visionAI?.status?.() || [];
        return send(200, {
          ok: true,
          visionModels: st.filter((t) => t.enabled).map((t) => ({ id: t.id, state: t.state })),
          sheets: Boolean(app.sheet),
          receipts: app.ledger.records.size,
        });
      }
      if (apiKey) {
        const given = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1] || req.headers['x-api-key'] || '';
        if (!safeEqual(given, apiKey)) return send(401, { error: 'unauthorized' });
      }
      if (req.method === 'POST' && url.pathname === '/api/receipts') {
        const body = await readBody(req);
        const type = String(req.headers['content-type'] || '').split(';')[0].trim();
        let buffer = body;
        let filename = url.searchParams.get('filename') || `upload-${Date.now()}`;
        let submittedBy = url.searchParams.get('submittedBy') || '';
        if (type === 'application/json') {
          let j;
          try { j = JSON.parse(body.toString('utf8')); } catch { return send(400, { error: 'invalid JSON' }); }
          if (!j.base64) return send(400, { error: 'JSON body needs "base64" (the image or PDF, base64-encoded)' });
          buffer = Buffer.from(String(j.base64).replace(/^data:[^,]+,/, ''), 'base64');
          filename = j.filename || filename;
          submittedBy = j.submittedBy || submittedBy;
        }
        if (!buffer.length) return send(400, { error: 'empty body' });
        await acquire();
        try {
          const flag = (k) => ['1', 'true', 'yes'].includes(String(url.searchParams.get(k)).toLowerCase());
          const rec = await app.handle({ buffer, filename, submittedBy, channel: 'api' }, { force: flag('force'), dryRun: flag('dryRun'), noAi: flag('noAi') });
          const status = rec.alreadyLogged ? 200 : rec.status === 'failed' && !rec.receipt ? 422 : 201;
          return send(status, publicRecord(rec));
        } finally {
          release();
        }
      }
      const m = /^\/api\/receipts\/(R-[A-F0-9]+)$/.exec(url.pathname);
      if (m && req.method === 'GET') {
        const rec = app.ledger.get(m[1]);
        return rec ? send(200, rec) : send(404, { error: 'not found' });
      }
      if (m && req.method === 'PATCH') {
        let j;
        try { j = JSON.parse((await readBody(req)).toString('utf8')); } catch { return send(400, { error: 'invalid JSON' }); }
        if (!j.category) return send(400, { error: 'body needs "category"' });
        try { return send(200, await app.setCategory(m[1], j.category)); } catch (err) { return send(/not found/.test(err.message) ? 404 : 400, { error: err.message }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/report') {
        const q = Object.fromEntries(['month', 'from', 'to'].map((k) => [k, url.searchParams.get(k) || undefined]));
        return send(200, summarize(app.ledger.all(), q));
      }
      return send(404, { error: 'not found' });
    } catch (err) {
      return send(err.status || 500, { error: err.message });
    }
  });
  return server;
}
