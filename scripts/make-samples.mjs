// Renders the demo receipt photos in examples/receipts (fictional merchants) + expected.json.
// Needs puppeteer, which is NOT a dependency of this project:
//   PUPPETEER_FROM=/path/to/a/project/with/puppeteer node scripts/make-samples.mjs
import { createRequire } from 'node:module';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';

const OUT = resolve('examples/receipts');
const from = process.env.PUPPETEER_FROM || process.cwd();
const puppeteer = createRequire(join(resolve(from), 'package.json'))('puppeteer');

const row = (l, r = '', cls = '') => `<div class="row ${cls}"><span>${l}</span><span>${r}</span></div>`;
const hr = '<div class="hr"></div>';

const SAMPLES = [
  {
    file: 'us-restaurant-copper-kettle.jpg',
    photo: { rotate: -1.2, bg: '#6b4f3a' },
    html: `<div class="c b big">THE COPPER KETTLE BISTRO</div><div class="c">412 Elm Street, Austin TX 78701</div><div class="c">Tel (512) 555-0143</div>${hr}
      ${row('Check #20431', 'Table 12')}${row('Server: Maria', '')}${row('11/14/2026', '7:42 PM')}${hr}
      ${row('1 Grilled Salmon', '24.00')}${row('1 Mushroom Risotto', '18.50')}${row('2 Iced Tea @ 3.00', '6.00')}${row('1 Tiramisu', '6.00')}${hr}
      ${row('Subtotal', '54.50')}${row('Sales Tax 8.25%', '4.50')}${row('Tip', '10.00')}${row('TOTAL', '$69.00', 'b big')}${hr}
      ${row('VISA ************4421', '$69.00')}${row('Auth 08812C', '')}<div class="c">Thank you! Come again</div>`,
    expected: { merchant: 'The Copper Kettle Bistro', date: '2026-11-14', currency: 'USD', total: 69.0, tax: 4.5, tip: 10.0, category: 'Meals & Entertainment' },
  },
  {
    file: 'de-fuel-nordtank.jpg',
    photo: { rotate: 2.0, bg: '#3d4a57' },
    html: `<div class="c b big">Nordtank Station GmbH</div><div class="c">Hauptstraße 12, 10115 Berlin</div><div class="c">USt-IdNr. DE 287 641 559</div>${hr}
      ${row('Beleg-Nr. 4471', 'Kasse 2')}${row('03.11.2026', '08:17')}${hr}
      ${row('Säule 4 Diesel', '')}${row('42,31 l x 1,689 EUR/l', '71,46 A')}${hr}
      ${row('SUMME EUR', '71,46', 'b big')}${hr}
      ${row('MwSt-Satz', 'Netto   MwSt   Brutto')}${row('A 19%', '60,05  11,41  71,46')}${hr}
      ${row('girocard ****8812', '71,46')}<div class="c">Vielen Dank und gute Fahrt!</div>`,
    expected: { merchant: 'Nordtank Station GmbH', date: '2026-11-03', currency: 'EUR', total: 71.46, tax: 11.41, tip: null, category: 'Fuel & Vehicle' },
  },
  {
    file: 'uk-office-paper-pixel.jpg',
    photo: null,
    html: `<div class="c b big">PAPER &amp; PIXEL LTD</div><div class="c">18 Market Lane, Leeds LS1 6DT</div><div class="c">VAT Reg No: GB 302 4719 58</div>${hr}
      ${row('Receipt No: PP-55182', '')}${row('21/11/2026', '13:05')}${hr}
      ${row('5 x A4 Copy Paper @ 4.80', '24.00')}${row('1 x Printer Ink Black XL', '10.40')}${row('2 x Sticky Notes @ 2.00', '4.00')}${hr}
      ${row('TOTAL', '£38.40', 'b big')}${row('VAT 20% included', '£6.40')}${row('Net', '£32.00')}${hr}
      ${row('Mastercard ****7710', '£38.40')}<div class="c">Keep this receipt for returns</div>`,
    expected: { merchant: 'Paper & Pixel Ltd', date: '2026-11-21', currency: 'GBP', total: 38.4, tax: 6.4, tip: null, category: 'Office Supplies' },
  },
  {
    file: 'ca-taxi-maple-cab.jpg',
    photo: { rotate: -2.5, bg: '#2b2b2b' },
    html: `<div class="c b big">MAPLE CAB CO.</div><div class="c">Toronto, ON</div><div class="c">HST # 81234 5678 RT0001</div>${hr}
      ${row('Trip 77812', 'Cab 214')}${row('2026-11-20', '23:10')}${row('From: Union Station', '')}${row('To: 55 Bloor St W', '')}${hr}
      ${row('Fare', '23.00')}${row('HST 13%', '2.99')}${row('Tip', '4.00')}${hr}
      ${row('TOTAL CAD', '29.99', 'b big')}${row('Debit ****3302', 'APPROVED')}<div class="c">Thank you for riding Maple Cab</div>`,
    expected: { merchant: 'Maple Cab Co.', date: '2026-11-20', currency: 'CAD', total: 29.99, tax: 2.99, tip: 4.0, category: 'Ground Transport' },
  },
  {
    file: 'us-hotel-harborview.png',
    photo: null,
    html: `<div class="c b big">HARBORVIEW INN</div><div class="c">77 Harbor Blvd, Portland ME 04101</div>${hr}
      <div class="c b">GUEST FOLIO</div>${row('Folio 3390-17', 'Room 214')}${row('Arrival: Nov 16, 2026', '')}${row('Departure: Nov 18, 2026', '')}${hr}
      ${row('11/16 Room charge', '149.00')}${row('11/17 Room charge', '149.00')}${hr}
      ${row('Subtotal', '298.00')}${row('Lodging Tax 9%', '26.82')}${row('TOTAL', '$324.82', 'b big')}${hr}
      ${row('AMEX ending 1005', '$324.82')}${row('Balance', '$0.00')}<div class="c">We hope to see you again</div>`,
    expected: { merchant: 'Harborview Inn', date: '2026-11-18', currency: 'USD', total: 324.82, tax: 26.82, tip: null, category: 'Travel - Lodging' },
  },
  {
    file: 'us-coffee-bean-there.jpg',
    photo: { rotate: 3.5, bg: '#8a6d4b' },
    html: `<div class="c b big">BEAN THERE COFFEE</div><div class="c">9 Pearl St, Boulder CO</div>${hr}
      ${row('Order 1187', '')}${row('11/25/2026', '08:03 AM')}${hr}
      ${row('Oat Latte 16oz', '5.25')}${row('Blueberry Muffin', '3.75')}${hr}
      ${row('Subtotal', '9.00')}${row('Tax 7%', '0.63')}${row('Total', '$9.63', 'b big')}${row('Apple Pay', '$9.63')}<div class="c">Have a great day!</div>`,
    expected: { merchant: 'Bean There Coffee', date: '2026-11-25', currency: 'USD', total: 9.63, tax: 0.63, tip: null, category: 'Meals & Entertainment' },
  },
];

const css = `body{margin:0;font-family:'Courier New',monospace;font-size:15px;color:#1d1d1d}
.paper{width:360px;padding:22px 20px 28px;background:#fbfaf6;line-height:1.45}
.row{display:flex;justify-content:space-between;gap:10px}.c{text-align:center}.b{font-weight:bold}.big{font-size:17px}
.hr{border-top:2px dashed #555;margin:8px 0}
.stage{padding:50px 70px;display:inline-block}
.photo .paper{box-shadow:0 12px 30px rgba(0,0,0,.45);background:linear-gradient(100deg,#fbfaf6 0%,#f1efe7 45%,#fbfaf6 60%,#ecebe4 100%)}`;

const browser = await puppeteer.launch({ headless: true });
mkdirSync(OUT, { recursive: true });
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 600, height: 900, deviceScaleFactor: 2 });
  for (const s of SAMPLES) {
    const photo = s.photo;
    const html = `<!doctype html><meta charset="utf-8"><style>${css}</style>
      <div class="stage ${photo ? 'photo' : ''}" style="${photo ? `background:${photo.bg}` : 'padding:0'}">
        <div class="paper" style="${photo ? `transform:rotate(${photo.rotate}deg)` : ''}">${s.html}</div></div>`;
    await page.setContent(html);
    const el = await page.$('.stage');
    const type = s.file.endsWith('.png') ? 'png' : 'jpeg';
    await el.screenshot({ path: join(OUT, s.file), type, ...(type === 'jpeg' ? { quality: 82 } : {}) });
    console.log('wrote', s.file);
  }
} finally {
  await browser.close();
}
writeFileSync(join(OUT, 'expected.json'), `${JSON.stringify(Object.fromEntries(SAMPLES.map((s) => [s.file, s.expected])), null, 2)}\n`);
console.log('wrote expected.json');
