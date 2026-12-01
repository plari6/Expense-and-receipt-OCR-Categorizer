// In-process fake of the Google Sheets v4 API + OAuth token endpoint, for tests and the offline demo.
// It reproduces the behaviour the sync depends on: A1 ranges, UNFORMATTED_VALUE reads with trailing
// blanks trimmed, RAW writes with null = skip, grid limits (400 "exceeds grid limits"), addSheet,
// append/insert/deleteDimension, auth, and injectable outages (503/429).
// GET / shows the spreadsheet as HTML (auto-refresh) so a demo can be watched live in a browser.
import { createServer } from 'node:http';
import { createVerify, randomBytes } from 'node:crypto';
import { colIndex, colLetter } from '../util.js';
import { serialToIso } from '../util.js';

class ApiError extends Error {
  constructor(status, message, statusText = 'INVALID_ARGUMENT') { super(message); this.status = status; this.statusText = statusText; }
}

export function parseA1(range) {
  const m = /^(?:'((?:[^']|'')+)'|([^!]+))!(.+)$/.exec(range) || /^(?:'((?:[^']|'')+)'|([^!:]+))$/.exec(range);
  if (!m) throw new ApiError(400, `Unable to parse range: ${range}`);
  const title = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
  const ref = m[3];
  if (!ref) return { title, all: true };
  const [a, b] = ref.split(':');
  const cell = (s) => {
    const mm = /^([A-Za-z]*)(\d*)$/.exec(s || '');
    if (!mm) throw new ApiError(400, `Unable to parse range: ${range}`);
    return { col: mm[1] ? colIndex(mm[1]) : null, row: mm[2] ? Number(mm[2]) : null };
  };
  const s = cell(a);
  const e = b === undefined ? { ...s } : cell(b);
  return { title, startCol: s.col, startRow: s.row, endCol: e.col, endRow: e.row };
}

export class FakeSheets {
  constructor({ spreadsheetId = 'fake-spreadsheet', publicKey = null, title = 'Fake Spreadsheet' } = {}) {
    this.spreadsheetId = spreadsheetId;
    this.title = title;
    this.publicKey = publicKey;
    this.sheets = [];
    this.nextSheetId = 1000;
    this.tokens = new Set();
    this.failures = [];
    this.log = [];
    this.formats = [];
    this.addSheet('Sheet1');
  }

  // ---------- state helpers (used by tests and the demo to play "the founder") ----------
  addSheet(title, rowCount = 1000, columnCount = 26) {
    if (this.sheet(title, false)) throw new ApiError(400, `Invalid requests[0].addSheet: A sheet with the name "${title}" already exists. Please enter another name.`);
    const s = { properties: { sheetId: this.nextSheetId++, title, index: this.sheets.length, sheetType: 'GRID', gridProperties: { rowCount, columnCount } }, rows: [] };
    this.sheets.push(s);
    return s;
  }

  sheet(title, required = true) {
    const s = this.sheets.find((x) => x.properties.title === title);
    if (!s && required) throw new ApiError(400, `Unable to parse range: ${title}`);
    return s;
  }

  byId(sheetId) {
    const s = this.sheets.find((x) => x.properties.sheetId === sheetId);
    if (!s) throw new ApiError(400, `No grid with id: ${sheetId}`);
    return s;
  }

  /** Values as a trimmed 2D array (what a human sees). */
  values(title) {
    const s = this.sheet(title);
    return trimRows(s.rows.map((r) => (r || []).slice()));
  }

  /** Rows as objects keyed by header. */
  records(title) {
    const [header = [], ...rows] = this.values(title);
    return rows.filter((r) => r.some((v) => v !== '' && v != null)).map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
  }

  setCell(title, a1, value) {
    const r = parseA1(`'${title.replace(/'/g, "''")}'!${a1}`);
    const s = this.sheet(title);
    (s.rows[r.startRow - 1] ||= [])[r.startCol] = value;
  }

  /** Founder inserts a blank column at index (shifts everything right). */
  insertColumn(title, index, header = '') {
    const s = this.sheet(title);
    s.properties.gridProperties.columnCount++;
    s.rows.forEach((r, i) => { if (r) r.splice(index, 0, i === 0 ? header : ''); });
    if (!s.rows[0]) s.rows[0] = [];
    s.rows[0][index] = header;
    // Like real Sheets, formats move with their columns.
    for (const f of this.formats) {
      if (f.range.sheetId !== s.properties.sheetId) continue;
      if ((f.range.startColumnIndex ?? 0) >= index) {
        f.range.startColumnIndex = (f.range.startColumnIndex ?? 0) + 1;
        if (f.range.endColumnIndex != null) f.range.endColumnIndex++;
      }
    }
  }

  /** Founder sorts data rows (keeps header) by a column. */
  sortRows(title, index, desc = false) {
    const s = this.sheet(title);
    const [header, ...rows] = s.rows;
    rows.sort((a, b) => {
      const x = a?.[index] ?? '';
      const y = b?.[index] ?? '';
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
      return desc ? -c : c;
    });
    s.rows = [header, ...rows];
  }

  /** Make the next n API calls fail (outage simulation). */
  failNext(n = 1, status = 503, { retryAfter } = {}) {
    for (let i = 0; i < n; i++) this.failures.push({ status, retryAfter });
  }

  // ---------- HTTP ----------
  async listen(port = 0, host = '127.0.0.1') {
    this.server = createServer((req, res) => this.#handle(req, res));
    await new Promise((r) => this.server.listen(port, host, r));
    const { port: p } = this.server.address();
    this.url = `http://${host}:${p}`;
    return this.url;
  }

  async close() {
    if (!this.server) return;
    this.server.closeAllConnections?.();
    await new Promise((r) => this.server.close(r));
  }

  async #handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const send = (status, body, headers = {}) => {
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');

      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/view')) return send(200, this.html());
      if (req.method === 'POST' && url.pathname === '/token') return send(200, this.#token(raw));

      if (!url.pathname.startsWith('/v4/spreadsheets/')) throw new ApiError(404, 'Not found', 'NOT_FOUND');
      const tok = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      if (!tok || !this.tokens.has(tok)) throw new ApiError(401, 'Request had invalid authentication credentials.', 'UNAUTHENTICATED');
      this.log.push(`${req.method} ${decodeURIComponent(url.pathname + url.search)}`);
      if (this.failures.length) {
        const f = this.failures.shift();
        return send(f.status, { error: { code: f.status, message: f.status === 429 ? 'Quota exceeded for quota metric \'Write requests\'' : 'The service is currently unavailable.', status: f.status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE' } },
          f.retryAfter ? { 'retry-after': String(f.retryAfter) } : {});
      }

      const rest = url.pathname.slice('/v4/spreadsheets/'.length);
      const m = /^([^/:]+)(.*)$/.exec(rest);
      const id = decodeURIComponent(m[1]);
      if (id !== this.spreadsheetId) throw new ApiError(404, 'Requested entity was not found.', 'NOT_FOUND');
      const tail = m[2];
      const body = raw ? JSON.parse(raw) : {};

      if (req.method === 'GET' && tail === '') return send(200, { spreadsheetId: id, properties: { title: this.title }, sheets: this.sheets.map((s) => ({ properties: structuredClone(s.properties) })) });
      if (req.method === 'GET' && tail === '/values:batchGet') {
        const ranges = url.searchParams.getAll('ranges');
        return send(200, { spreadsheetId: id, valueRanges: ranges.map((r) => ({ range: r, majorDimension: 'ROWS', ...this.#read(r) })) });
      }
      if (req.method === 'POST' && tail === '/values:batchUpdate') {
        if (!['RAW', 'USER_ENTERED'].includes(body.valueInputOption)) throw new ApiError(400, 'Invalid valueInputOption');
        let cells = 0;
        for (const d of body.data || []) cells += this.#write(d.range, d.values, body.valueInputOption);
        return send(200, { spreadsheetId: id, totalUpdatedCells: cells });
      }
      if (req.method === 'POST' && tail === ':batchUpdate') {
        const replies = (body.requests || []).map((r, i) => this.#request(r, i));
        return send(200, { spreadsheetId: id, replies });
      }
      throw new ApiError(404, `Unknown endpoint ${req.method} ${tail}`, 'NOT_FOUND');
    } catch (err) {
      const status = err.status || 500;
      send(status, { error: { code: status, message: err.message, status: err.statusText || 'INTERNAL' } });
    }
  }

  #token(raw) {
    const form = new URLSearchParams(raw);
    const jwt = form.get('assertion') || '';
    const [h, c, sig] = jwt.split('.');
    if (!h || !c || !sig) throw new ApiError(400, 'invalid_grant');
    if (this.publicKey) {
      const v = createVerify('RSA-SHA256');
      v.update(`${h}.${c}`);
      if (!v.verify(this.publicKey, Buffer.from(sig, 'base64url'))) throw new ApiError(400, 'invalid_grant: Invalid JWT Signature.');
    }
    const claims = JSON.parse(Buffer.from(c, 'base64url').toString('utf8'));
    if (!claims.scope?.includes('spreadsheets')) throw new ApiError(400, 'invalid_scope');
    if (claims.exp * 1000 < Date.now()) throw new ApiError(400, 'invalid_grant: expired');
    const token = `ya29.fake-${randomBytes(8).toString('hex')}`;
    this.tokens.add(token);
    return { access_token: token, expires_in: 3599, token_type: 'Bearer' };
  }

  #bounds(r, s, forWrite, values) {
    const g = s.properties.gridProperties;
    const startRow = r.startRow ?? 1;
    const startCol = r.startCol ?? 0;
    let endRow = r.endRow ?? (forWrite && values ? startRow + values.length - 1 : g.rowCount);
    let endCol = r.endCol ?? (forWrite && values ? startCol + Math.max(0, ...values.map((v) => v.length)) - 1 : g.columnCount - 1);
    if (r.all) { endRow = forWrite && values ? values.length : g.rowCount; endCol = g.columnCount - 1; }
    if (forWrite) {
      if (endRow > g.rowCount || endCol >= g.columnCount) {
        throw new ApiError(400, `Range ('${s.properties.title}'!${colLetter(Math.max(endCol, 0))}${endRow}) exceeds grid limits. Max rows: ${g.rowCount}, max columns: ${g.columnCount}`);
      }
    } else {
      endRow = Math.min(endRow, g.rowCount);
      endCol = Math.min(endCol, g.columnCount - 1);
    }
    return { startRow, startCol, endRow, endCol };
  }

  #read(range) {
    const r = parseA1(range);
    const s = this.sheet(r.title);
    const b = this.#bounds(r, s, false);
    const out = [];
    for (let row = b.startRow; row <= b.endRow; row++) {
      const src = s.rows[row - 1] || [];
      const vals = [];
      for (let c = b.startCol; c <= b.endCol; c++) vals.push(src[c] ?? '');
      out.push(vals);
    }
    const values = trimRows(out);
    return values.length ? { values } : {};
  }

  #write(range, values, input) {
    const r = parseA1(range);
    const s = this.sheet(r.title);
    const b = this.#bounds(r, s, true, values);
    if (values.length > b.endRow - b.startRow + 1) throw new ApiError(400, `Requested writing within range [${range}], but tried writing to row [${b.startRow + values.length - 1}]`);
    let n = 0;
    values.forEach((rowVals, i) => {
      if (rowVals.length > b.endCol - b.startCol + 1) throw new ApiError(400, `Requested writing within range [${range}], but tried writing to column [${colLetter(b.startCol + rowVals.length - 1)}]`);
      const row = (s.rows[b.startRow - 1 + i] ||= []);
      rowVals.forEach((v, j) => {
        if (v === null || v === undefined) return; // null = leave cell alone
        let val = v;
        if (input === 'USER_ENTERED' && typeof v === 'string') {
          if (v.startsWith("'")) val = v.slice(1);
          else if (v !== '' && !Number.isNaN(Number(v))) val = Number(v);
        }
        row[b.startCol + j] = val;
        n++;
      });
    });
    return n;
  }

  #request(req, i) {
    if (req.addSheet) {
      const p = req.addSheet.properties || {};
      const s = this.addSheet(p.title || `Sheet${this.sheets.length + 1}`, p.gridProperties?.rowCount ?? 1000, p.gridProperties?.columnCount ?? 26);
      if (p.gridProperties?.frozenRowCount) s.properties.gridProperties.frozenRowCount = p.gridProperties.frozenRowCount;
      return { addSheet: { properties: structuredClone(s.properties) } };
    }
    if (req.appendDimension) {
      const { sheetId, dimension, length } = req.appendDimension;
      const g = this.byId(sheetId).properties.gridProperties;
      if (dimension === 'ROWS') g.rowCount += length; else g.columnCount += length;
      return {};
    }
    if (req.deleteDimension || req.insertDimension) {
      const del = Boolean(req.deleteDimension);
      const { sheetId, dimension, startIndex, endIndex } = (req.deleteDimension || req.insertDimension).range;
      const s = this.byId(sheetId);
      const g = s.properties.gridProperties;
      const n = endIndex - startIndex;
      if (dimension === 'ROWS') {
        if (del) {
          if (endIndex > g.rowCount) throw new ApiError(400, `Invalid requests[${i}].deleteDimension: range out of grid`);
          s.rows.splice(startIndex, n);
          g.rowCount -= n;
        } else {
          while (s.rows.length < startIndex) s.rows.push([]);
          s.rows.splice(startIndex, 0, ...Array.from({ length: n }, () => []));
          g.rowCount += n;
        }
      } else {
        for (const r of s.rows) if (r) { if (del) r.splice(startIndex, n); else r.splice(startIndex, 0, ...Array(n).fill('')); }
        g.columnCount += del ? -n : n;
      }
      return {};
    }
    if (req.repeatCell) { this.formats.push(req.repeatCell); return {}; }
    if (req.updateSheetProperties || req.updateDimensionProperties || req.autoResizeDimensions) return {};
    throw new ApiError(400, `Invalid requests[${i}]: unsupported request ${Object.keys(req)[0]}`);
  }

  /** Column format type (from repeatCell numberFormat) for display. */
  #fmt(sheetId, col) {
    for (let i = this.formats.length - 1; i >= 0; i--) {
      const f = this.formats[i];
      const nf = f.cell?.userEnteredFormat?.numberFormat;
      if (nf && f.range.sheetId === sheetId && col >= (f.range.startColumnIndex ?? 0) && col < (f.range.endColumnIndex ?? Infinity)) return nf;
    }
    return null;
  }

  display(title, row, col, v) {
    const s = this.sheet(title);
    if (row === 0 || typeof v !== 'number') return v === true ? 'TRUE' : v === false ? 'FALSE' : String(v ?? '');
    const nf = this.#fmt(s.properties.sheetId, col);
    if (nf?.type === 'DATE') return serialToIso(v).slice(0, 10);
    if (nf?.type === 'DATE_TIME') return serialToIso(v);
    if (nf?.type === 'CURRENCY') return `${(/"(.*?)"/.exec(nf.pattern)?.[1]) ?? '$'}${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    if (nf?.type === 'NUMBER' && /0\.00/.test(nf.pattern || '')) return v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (nf?.type === 'PERCENT') return `${(v * 100).toFixed(1)}%`;
    return String(v);
  }

  /** Text table for terminals. */
  table(title, { maxRows = 20 } = {}) {
    const vals = this.values(title).slice(0, maxRows + 1).map((r, ri) => r.map((v, ci) => this.display(title, ri, ci, v)));
    if (!vals.length) return '(empty)';
    const width = Math.max(...vals.map((r) => r.length));
    const w = Array.from({ length: width }, (_, c) => Math.min(28, Math.max(...vals.map((r) => String(r[c] ?? '').length))));
    const line = (r) => '| ' + w.map((n, c) => String(r[c] ?? '').slice(0, n).padEnd(n)).join(' | ') + ' |';
    const sep = '|' + w.map((n) => '-'.repeat(n + 2)).join('|') + '|';
    return [line(vals[0]), sep, ...vals.slice(1).map(line)].join('\n');
  }

  html() {
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const tabs = this.sheets.map((s) => {
      const vals = this.values(s.properties.title);
      const rows = vals.map((r, ri) => `<tr>${r.map((v, ci) => (ri === 0 ? `<th>${esc(v)}</th>` : `<td>${esc(this.display(s.properties.title, ri, ci, v))}</td>`)).join('')}</tr>`).join('');
      return `<h2>${esc(s.properties.title)} <small>${Math.max(0, vals.length - 1)} rows</small></h2><table>${rows || '<tr><td>(empty)</td></tr>'}</table>`;
    }).join('');
    return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>${esc(this.title)}</title>
<style>body{font:14px system-ui;margin:24px;color:#1f2937}table{border-collapse:collapse;margin-bottom:24px}td,th{border:1px solid #d1d5db;padding:4px 8px;text-align:left}th{background:#eef2fa}small{color:#6b7280;font-weight:normal}</style>
<h1>${esc(this.title)} <small>(local fake Google Sheet - refreshes every 2 s)</small></h1>${tabs}`;
  }
}

function trimRows(rows) {
  const out = rows.map((r) => {
    let end = r.length;
    while (end > 0 && (r[end - 1] === '' || r[end - 1] == null)) end--;
    return r.slice(0, end).map((v) => (v == null ? '' : v));
  });
  let end = out.length;
  while (end > 0 && out[end - 1].length === 0) end--;
  return out.slice(0, end);
}
