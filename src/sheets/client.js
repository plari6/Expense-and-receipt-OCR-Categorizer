// Minimal Google Sheets v4 REST client: plain fetch, token-bucket rate limit, retries with backoff.
import { sleep } from '../util.js';

export class SheetsError extends Error {
  constructor(message, { status, retryable = false, reason } = {}) {
    super(message);
    this.name = 'SheetsError';
    this.status = status;
    this.retryable = retryable;
    this.reason = reason;
  }
}

/** Token bucket: `perMinute` requests per minute with small bursts. */
export class RateLimiter {
  constructor(perMinute = 55, burst = 10, now = () => Date.now()) {
    this.rate = perMinute / 60_000; // tokens per ms
    this.capacity = Math.max(1, Math.min(burst, perMinute));
    this.tokens = this.capacity;
    this.last = now();
    this.now = now;
    this.queue = Promise.resolve();
  }
  take() {
    const run = async () => {
      for (;;) {
        const t = this.now();
        this.tokens = Math.min(this.capacity, this.tokens + (t - this.last) * this.rate);
        this.last = t;
        if (this.tokens >= 1) { this.tokens -= 1; return; }
        await sleep(Math.ceil((1 - this.tokens) / this.rate));
      }
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }
}

function hintFor(status, message, email) {
  if (status === 403 && /permission/i.test(message)) return ` -> share the spreadsheet with ${email || 'the service account email'} as Editor`;
  if (status === 403 && /has not been used|disabled/i.test(message)) return ' -> enable "Google Sheets API" in the Google Cloud project of this service account';
  if (status === 404) return ' -> check SPREADSHEET_ID (the long id between /d/ and /edit in the sheet URL)';
  if (status === 400 && /exceeds grid limits/i.test(message)) return ' -> the tab is smaller than expected (rows/columns deleted by hand?)';
  return '';
}

export class SheetsClient {
  constructor({
    auth, spreadsheetId, apiBase = 'https://sheets.googleapis.com', fetchImpl = fetch,
    writesPerMinute = 55, readsPerMinute = 55, timeoutMs = 30_000, retries = 5, backoffBaseMs = 1000, onEvent = () => {},
  }) {
    if (!spreadsheetId) throw new Error('spreadsheetId is required');
    this.auth = auth;
    this.id = spreadsheetId;
    this.base = apiBase.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.backoffBaseMs = backoffBaseMs;
    this.onEvent = onEvent;
    this.limit = { read: new RateLimiter(readsPerMinute), write: new RateLimiter(writesPerMinute) };
    this.stats = { requests: 0, retries: 0, errors: 0 };
  }

  async request(method, path, { query, body, kind = 'read' } = {}) {
    const url = new URL(`${this.base}/v4/spreadsheets/${encodeURIComponent(this.id)}${path}`);
    for (const [k, v] of Object.entries(query || {})) {
      for (const item of [].concat(v)) url.searchParams.append(k, item);
    }
    let attempt = 0;
    for (;;) {
      await this.limit[kind].take();
      this.stats.requests++;
      let res, json, netErr;
      try {
        const token = await this.auth.token();
        res = await this.fetch(url, {
          method,
          headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        json = await res.json().catch(() => ({}));
      } catch (err) {
        netErr = err;
      }

      if (res?.ok) return json;

      const status = res?.status;
      const message = netErr ? `network error: ${netErr.message}` : json?.error?.message || `HTTP ${status}`;
      if (status === 401) this.auth.invalidate?.();
      const retryable = netErr ? netErr.retryable !== false : status === 401 || status === 408 || status === 429 || status >= 500;
      if (retryable && attempt < this.retries) {
        const retryAfter = Number(res?.headers?.get?.('retry-after'));
        const wait = retryAfter > 0
          ? retryAfter * 1000
          : Math.min(this.backoffBaseMs * 2 ** attempt, 32_000) + Math.floor(Math.random() * this.backoffBaseMs / 2);
        this.stats.retries++;
        this.onEvent({ type: 'retry', status: status || 'network', attempt: attempt + 1, waitMs: wait, message });
        attempt++;
        await sleep(wait);
        continue;
      }
      this.stats.errors++;
      throw new SheetsError(`Google Sheets ${method} failed (${status || 'network'}): ${message}${hintFor(status, message, this.auth.email)}`, {
        status, retryable, reason: json?.error?.status,
      });
    }
  }

  getMeta() {
    return this.request('GET', '', { query: { fields: 'spreadsheetId,properties.title,sheets.properties' } });
  }

  async batchGet(ranges, { render = 'UNFORMATTED_VALUE' } = {}) {
    const json = await this.request('GET', '/values:batchGet', {
      query: { ranges, valueRenderOption: render, dateTimeRenderOption: 'SERIAL_NUMBER', majorDimension: 'ROWS' },
    });
    return (json.valueRanges || []).map((vr) => vr.values || []);
  }

  /** data: [{ range, values: [[...]] }] */
  batchUpdateValues(data, { input = 'RAW' } = {}) {
    return this.request('POST', '/values:batchUpdate', { kind: 'write', body: { valueInputOption: input, data } });
  }

  batchUpdate(requests) {
    return this.request('POST', ':batchUpdate', { kind: 'write', body: { requests } });
  }
}
