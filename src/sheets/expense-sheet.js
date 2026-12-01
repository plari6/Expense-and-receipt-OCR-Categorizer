// Writes receipts to the "Expenses" tab of a Google Sheet.
// - Columns are found by HEADER NAME every time, so the owner can reorder columns, sort rows and add
//   their own columns (e.g. "Approved", "Notes") which are never overwritten.
// - Rows are found by Receipt ID: the same receipt is never logged twice; --force updates it in place.
// - Values are written RAW (a merchant called "=HYPERLINK(...)" stays text), dates as real date cells.
import { colLetter, quoteTab, isoDateToSerial, dateTimeToSerial } from '../util.js';
import { describe, taxRates, paymentText, issuesText } from '../ledger.js';

export const SHEET_COLUMNS = [
  { header: 'Receipt ID', value: (r) => r.id, width: 120 },
  { header: 'Date', value: (r) => isoDateToSerial(r.receipt?.date) ?? '', format: { type: 'DATE', pattern: 'yyyy-mm-dd' }, width: 95 },
  { header: 'Merchant', value: (r) => r.receipt?.merchant?.name || '', width: 180 },
  { header: 'Category', value: (r) => r.category || '', width: 170 },
  { header: 'GL Code', value: (r) => r.glCode || '', width: 70 },
  { header: 'Description', value: (r) => describe(r), width: 240 },
  { header: 'Currency', value: (r) => r.receipt?.currency || '', width: 70 },
  { header: 'Subtotal', value: (r) => r.receipt?.subtotal ?? '', format: { type: 'NUMBER', pattern: '#,##0.00' } },
  { header: 'Tax', value: (r) => r.receipt?.taxTotal ?? '', format: { type: 'NUMBER', pattern: '#,##0.00' } },
  { header: 'Tax Rate %', value: (r) => { const t = taxRates(r); return t !== '' && !t.includes('/') ? Number(t) : t; } },
  { header: 'Tip', value: (r) => r.receipt?.tip ?? '', format: { type: 'NUMBER', pattern: '#,##0.00' } },
  { header: 'Total', value: (r) => r.receipt?.total ?? '', format: { type: 'NUMBER', pattern: '#,##0.00' } },
  { header: 'Tax Included', value: (r) => (r.receipt ? (r.receipt.taxIncluded ? 'Yes' : 'No') : '') },
  { header: 'Payment', value: (r) => paymentText(r) },
  { header: 'Merchant Tax ID', value: (r) => r.receipt?.merchant?.taxId || '' },
  { header: 'Receipt No', value: (r) => r.receipt?.receiptNumber || '' },
  { header: 'Status', value: (r) => r.status, width: 70 },
  { header: 'Confidence', value: (r) => r.confidence ?? '' },
  { header: 'Issues', value: (r) => issuesText(r), width: 280 },
  { header: 'Read By', value: (r) => r.model || r.source || '' },
  { header: 'Submitted By', value: (r) => r.submittedBy || '' },
  { header: 'File', value: (r) => r.file || '' },
  { header: 'Logged At', value: (r, ctx) => dateTimeToSerial(new Date(r.updatedAt || r.processedAt), ctx.timeZone), format: { type: 'DATE_TIME', pattern: 'yyyy-mm-dd hh:mm' }, width: 130 },
];

const KEY = 'Receipt ID';

export class ExpenseSheet {
  constructor(client, { tab = 'Expenses', summaryTab = 'Summary', timeZone = 'UTC' } = {}) {
    this.client = client;
    this.tab = tab;
    this.summaryTab = summaryTab;
    this.timeZone = timeZone;
    this.layout = null;
  }

  /** Make sure the tab exists with all managed headers; returns { sheetId, header, rowCount, colCount }. */
  async ensure() {
    const meta = await this.client.getMeta();
    let props = meta.sheets?.find((s) => s.properties.title === this.tab)?.properties;
    if (!props) {
      const res = await this.client.batchUpdate([{ addSheet: { properties: { title: this.tab, gridProperties: { rowCount: 1000, columnCount: SHEET_COLUMNS.length, frozenRowCount: 1 } } } }]);
      props = res.replies[0].addSheet.properties;
      await this.client.batchUpdateValues([{ range: `${quoteTab(this.tab)}!A1:${colLetter(SHEET_COLUMNS.length - 1)}1`, values: [SHEET_COLUMNS.map((c) => c.header)] }]);
      await this.#formatColumns(props.sheetId, SHEET_COLUMNS.map((c, i) => ({ c, i })), true);
      if (this.summaryTab && !meta.sheets?.some((s) => s.properties.title === this.summaryTab)) {
        // A nice-to-have: never let it block logging receipts.
        await this.#createSummary().catch((err) => { this.summaryError = err.message; });
      }
    }
    const [[headerRow = []] = []] = await this.client.batchGet([`${quoteTab(this.tab)}!1:1`]);
    const header = headerRow.map((h) => String(h).trim());
    const missing = SHEET_COLUMNS.filter((c) => !header.includes(c.header));
    if (missing.length) {
      const needed = header.length + missing.length - props.gridProperties.columnCount;
      if (needed > 0) {
        await this.client.batchUpdate([{ appendDimension: { sheetId: props.sheetId, dimension: 'COLUMNS', length: needed } }]);
        props.gridProperties.columnCount += needed;
      }
      const start = header.length;
      await this.client.batchUpdateValues([{ range: `${quoteTab(this.tab)}!${colLetter(start)}1:${colLetter(start + missing.length - 1)}1`, values: [missing.map((c) => c.header)] }]);
      await this.#formatColumns(props.sheetId, missing.map((c, k) => ({ c, i: start + k })), false);
      header.push(...missing.map((c) => c.header));
    }
    if (!header.includes(KEY)) throw new Error(`Tab "${this.tab}" has no "${KEY}" column`);
    this.layout = { sheetId: props.sheetId, header, rowCount: props.gridProperties.rowCount, colCount: props.gridProperties.columnCount };
    return this.layout;
  }

  async #formatColumns(sheetId, cols, headerStyle) {
    const requests = [];
    for (const { c, i } of cols) {
      if (c.format) requests.push({ repeatCell: { range: { sheetId, startRowIndex: 1, startColumnIndex: i, endColumnIndex: i + 1 }, cell: { userEnteredFormat: { numberFormat: c.format } }, fields: 'userEnteredFormat.numberFormat' } });
      if (c.width) requests.push({ updateDimensionProperties: { range: { sheetId, dimension: 'COLUMNS', startIndex: i, endIndex: i + 1 }, properties: { pixelSize: c.width }, fields: 'pixelSize' } });
    }
    if (headerStyle) {
      requests.push({ repeatCell: { range: { sheetId, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.95, blue: 0.98 } } }, fields: 'userEnteredFormat(textFormat,backgroundColor)' } });
    }
    if (requests.length) await this.client.batchUpdate(requests);
  }

  /** A Summary tab with live QUERY formulas (by category and by month), written once. */
  async #createSummary() {
    await this.client.batchUpdate([{ addSheet: { properties: { title: this.summaryTab, gridProperties: { rowCount: 200, columnCount: 20 } } } }]);
    const L = (h) => colLetter(SHEET_COLUMNS.findIndex((c) => c.header === h));
    const src = `${quoteTab(this.tab)}!A:${colLetter(SHEET_COLUMNS.length - 1)}`;
    const [id, date, cat, cur, tax, total, status] = ['Receipt ID', 'Date', 'Category', 'Currency', 'Tax', 'Total', 'Status'].map(L);
    const byCategory = `=QUERY(${src}, "select ${cat}, ${cur}, sum(${total}), sum(${tax}), count(${id}) where ${id} is not null and ${status} <> 'failed' group by ${cat}, ${cur} order by sum(${total}) desc label sum(${total}) 'Total', sum(${tax}) 'Tax', count(${id}) 'Receipts'", 1)`;
    const byMonth = `=QUERY(${src}, "select year(${date}), month(${date})+1, ${cur}, sum(${total}), sum(${tax}), count(${id}) where ${id} is not null and ${date} is not null and ${status} <> 'failed' group by year(${date}), month(${date})+1, ${cur} order by year(${date}) desc, month(${date})+1 desc label year(${date}) 'Year', month(${date})+1 'Month', sum(${total}) 'Total', sum(${tax}) 'Tax', count(${id}) 'Receipts'", 1)`;
    const toReview = `=COUNTIF(${quoteTab(this.tab)}!${status}:${status}, "review")`;
    await this.client.batchUpdateValues([
      { range: `${quoteTab(this.summaryTab)}!A1:A2`, values: [['Spend by category'], [byCategory]] },
      { range: `${quoteTab(this.summaryTab)}!H1:H2`, values: [['Spend by month'], [byMonth]] },
      { range: `${quoteTab(this.summaryTab)}!O1:O2`, values: [['Receipts to review'], [toReview]] },
    ], { input: 'USER_ENTERED' });
  }

  /** Row number (1-based) of every Receipt ID in the tab. */
  async #index() {
    const keyCol = colLetter(this.layout.header.indexOf(KEY));
    const [rows = []] = await this.client.batchGet([`${quoteTab(this.tab)}!${keyCol}:${keyCol}`]);
    const map = new Map();
    rows.forEach((r, i) => { if (i > 0 && r[0]) map.set(String(r[0]), i + 1); });
    return { map, lastRow: rows.length };
  }

  #rowValues(record) {
    const ctx = { timeZone: this.timeZone };
    // null = leave the cell alone (owner's own columns)
    return this.layout.header.map((h) => {
      const c = SHEET_COLUMNS.find((x) => x.header === h);
      return c ? c.value(record, ctx) : null;
    });
  }

  /**
   * Log records. Existing Receipt IDs are skipped unless `update` is true (then the managed cells are rewritten).
   * @returns {{ appended: string[], updated: string[], skipped: string[], rows: Record<string, number> }}
   */
  upsert(records, opts = {}) {
    // One write at a time: two receipts arriving together must not claim the same empty row.
    const run = () => this.#upsert(records, opts);
    this.queue = (this.queue || Promise.resolve()).then(run, run);
    return this.queue;
  }

  async #upsert(records, { update = false } = {}) {
    // Re-read the header every time: the owner may have inserted, moved or renamed columns since.
    await this.ensure();
    const { map, lastRow } = await this.#index();
    const out = { appended: [], updated: [], skipped: [], rows: {} };
    const data = [];
    let next = Math.max(lastRow, 1) + 1;
    const width = colLetter(this.layout.header.length - 1);
    for (const r of records) {
      const existing = map.get(r.id);
      if (existing && !update) { out.skipped.push(r.id); out.rows[r.id] = existing; continue; }
      const row = existing || next++;
      data.push({ range: `${quoteTab(this.tab)}!A${row}:${width}${row}`, values: [this.#rowValues(r)] });
      map.set(r.id, row);
      out.rows[r.id] = row;
      (existing ? out.updated : out.appended).push(r.id);
    }
    if (!data.length) return out;
    const needRows = next - 1 - this.layout.rowCount;
    if (needRows > 0) {
      const add = Math.max(needRows, 500);
      await this.client.batchUpdate([{ appendDimension: { sheetId: this.layout.sheetId, dimension: 'ROWS', length: add } }]);
      this.layout.rowCount += add;
    }
    await this.client.batchUpdateValues(data);
    return out;
  }

  /** Rewrite one logged record (e.g. after a category change from Telegram). */
  update(record) {
    return this.upsert([record], { update: true });
  }
}
