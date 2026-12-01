# Expense & Receipt OCR Categorizer

Snap a photo of a paper receipt and it shows up as a categorized, tax-split row in Google Sheets a few seconds later.

`receipts` reads receipt photos and PDFs with Gemini vision. If every AI model is down, it falls back to local OCR. It then extracts the merchant, date, currency, subtotal, **each tax line (rate + amount)**, tip and total, checks the arithmetic, picks an expense category (with your GL code), catches duplicates and logs the receipt to Google Sheets and a local ledger.

Staff can send receipts in four ways: a **Telegram bot** (send a photo, get a reply, tap to change the category), a **hot folder**, an **HTTP API** (for n8n / Make / Zapier / email parsers) or the **CLI**.

**Stack:** JavaScript (Node.js ESM). It is a CLI plus a small HTTP and bot layer, and the OCR is Gemini vision over HTTP, so no Python OCR libraries are needed. Local fallback OCR is tesseract.js (WASM, nothing to install).

```
photo / PDF ─► Gemini vision (multi-model chain: 5 Gemini versions → Groq Llama-4 vision → OpenRouter → Ollama)
                 │ every vision model down or out of quota?
                 ▼
               local OCR (tesseract.js) ─► text LLM chain (Gemini / Groq / NVIDIA / OpenRouter)
                 │ still nothing?
                 ▼
               offline rules parser (+ math-based repair of OCR misreads, flagged for review)
                 ▼
normalize ─► categorize (your merchant rules → AI → keywords) ─► validate (subtotal+tax+tip=total, tax rate, dates, duplicates, approval limit)
                 ▼
Google Sheet "Expenses" (+ live "Summary" tab)  +  receipts-out/ledger.jsonl + expenses.csv  +  optional webhook
```

## Quick start

```bash
npm install
node bin/receipts.js demo --no-ai      # 6 sample receipts -> local OCR -> fake Google Sheet; prints accuracy
cp .env.example .env                    # add GEMINI_API_KEY (and the Google settings below)
node bin/receipts.js demo               # same, with AI vision
node bin/receipts.js scan ./photos      # real run
```

The demo runs fully offline with no keys. It starts an in-memory fake of the Google Sheets API, processes the six photos in `examples/receipts/` (a US restaurant with a tip, a German fuel slip with VAT included, a UK office-supply receipt, a Canadian taxi with HST, a US hotel folio and a US coffee shop, some photographed at an angle) and scores every field against `expected.json`. With local OCR + rules only, it gets **42/42 fields right**.

## Commands

| Command | What it does |
|---|---|
| `scan <files/dirs...>` | Process receipts. Options: `--by "Ana"`, `-r`, `-c 3`, `--no-ai`, `--no-sheets`, `--dry-run`, `--force` (re-read and update the row), `--json`, `--fail-on-review`, `--simulate-outage gemini`, `-v` |
| `telegram` | Run the Telegram bot (long polling, no public URL needed) |
| `serve` | HTTP API (see below) |
| `watch <dir>` | Hot folder: files are processed when their size stops changing, then moved to `processed/<ok\|review\|failed\|duplicate>/` |
| `report [-m 2026-11] [--from --to] [--json]` | Spend per currency and category, tax, reclaimable tax, top merchants, receipts to review |
| `set-category <id> <category>` | Fix a category (ledger + sheet row) |
| `sync [--all]` | Push ledger receipts that never reached the sheet (after an outage, or when the sheet is connected later) |
| `categories` | Categories, GL codes, merchant rules |
| `doctor [--ping]` | Checks every AI model, OCR, Sheets access (prints the service-account email to share with), Telegram, API key |
| `init` | Creates `.env` and `receipts.config.json` (never overwrites) |
| `dev-sheets` | Local fake Google Sheets API with a browser view, to try everything without a Google account |

## Google Sheets setup (5 minutes)

1. In Google Cloud, enable the **Google Sheets API**, create a **service account** and download its JSON key as `service-account.json`.
2. Create a spreadsheet and **share it with the service account's `client_email` as Editor**.
3. In `.env`, set `SPREADSHEET_ID` (the id or the full URL) and `GOOGLE_SERVICE_ACCOUNT_FILE=./service-account.json`. In Docker or on a PaaS, use `GOOGLE_SERVICE_ACCOUNT_JSON` (raw or base64).
4. Run `node bin/receipts.js doctor`.

On first use the tool creates:

- an **Expenses** tab with 23 columns: Receipt ID, Date (a real date cell), Merchant, Category, GL Code, Description, Currency, Subtotal, Tax, Tax Rate %, Tip, Total, Tax Included, Payment, Merchant Tax ID, Receipt No, Status, Confidence, Issues, Read By, Submitted By, File, Logged At;
- a **Summary** tab with live `QUERY` formulas: spend by category, spend by month, and the number of receipts to review.

Columns are matched **by header name** on every write. The owner can reorder or sort columns and add their own (e.g. "Approved", "Notes"), and the tool never overwrites them. Values are written RAW, so a merchant name that looks like a formula stays text. Each receipt is logged exactly once (key = the photo's SHA-256).

## Telegram bot

1. Create a bot with [@BotFather](https://t.me/BotFather) and set `TELEGRAM_BOT_TOKEN`.
2. Run `node bin/receipts.js telegram`. Each person sends `/start` and the bot replies with their id. Add those ids (or `@usernames`) to `TELEGRAM_ALLOWED_USERS`. `*` allows anyone.
3. Staff send a photo (or the receipt as a file/PDF for full resolution). The bot replies like this:
   ```
   ✅ The Copper Kettle Bistro - $69.00
   Date: 2026-11-14   Category: Meals & Entertainment
   Tax: $4.50 (Sales Tax 8.25%)   Tip: $10.00
   Logged in Google Sheets (row 12) as R-D7F700D346.
   [✏️ Change category]
   ```
   `/report 2026-11` gives the month's summary, and `/categories` lists the categories.

## HTTP API (`serve`)

All `/api` routes need `Authorization: Bearer $API_KEY` or `x-api-key`.

```bash
# raw image or PDF
curl -H "x-api-key: $API_KEY" -H "content-type: image/jpeg" --data-binary @receipt.jpg "http://localhost:3000/api/receipts?submittedBy=Ana"
# JSON (n8n / Make / Zapier / email-parser attachments)
curl -H "x-api-key: $API_KEY" -H "content-type: application/json" -d '{"filename":"r.jpg","base64":"<...>","submittedBy":"Ana"}' http://localhost:3000/api/receipts
curl -X PATCH -H "x-api-key: $API_KEY" -d '{"category":"Ground Transport"}' http://localhost:3000/api/receipts/R-1A2B3C4D5E
curl -H "x-api-key: $API_KEY" "http://localhost:3000/api/report?month=2026-11"
curl http://localhost:3000/health
```

Responses: `201` with the record when logged, `200` with `alreadyLogged: true` for a duplicate, `422` when the file can't be read. Optional `WEBHOOK_URL` receives every logged receipt; if `WEBHOOK_SECRET` is set, the request carries an HMAC `x-signature: sha256=...` header.

## Customizing for a client (`receipts.config.json`)

- **Categories + GL codes:** match the client's chart of accounts. Keywords drive the offline categorizer.
- **Merchant rules:** these always win, e.g. `{ "match": "Maple Cab", "category": "Ground Transport" }` or a regex `"/\\b(aws|github)\\b/"`.
- **Policy:** `APPROVAL_LIMIT` flags big receipts, `MAX_RECEIPT_AGE_DAYS` flags old ones, and a tip above 30% is flagged.
- **Region:** `DEFAULT_CURRENCY`, `TIMEZONE`, `DATE_ORDER=auto|dmy|mdy`, `OCR_LANGS=eng+deu+fra`.

## How a receipt is checked

- **Status:** `ok` (confidence ≥ 70 and no errors), `review`, or `failed` (no total, or not a receipt).
- **Confidence:** starts at 100. It loses 25 per error and 8 per warning, plus 15 when the receipt was read by OCR + rules only.
- **Math:** subtotal − discount + tax + tip must equal the total. If tax is printed as "included" (VAT/TTC), the math detects that and handles it.
- **Tax rate:** the tax amount must fit the printed rate.
- **Other checks:**
  - future date (wrong day/month order);
  - very old receipt;
  - zero or negative total;
  - approval limit;
  - same merchant + date + total already logged (a second photo of the same slip);
  - low model confidence;
  - unknown category.
- **OCR repair (rules mode):** when one printed number is misread, the other numbers prove the right value. For example, `HST 13% 20.99` on a 29.99 total becomes 2.99, an unlabelled `10.00` that closes the total becomes the tip, and year `2096` becomes `2026`. Every repair is written to *Issues* so a person double-checks it.
- **Reclaimable tax** in reports = tax on receipts that print the merchant's VAT/GST number. Local rules still apply.

## AI layer

The tool uses the `multi-model-fallback` router (`src/ai/`). Each model has its own timeout. Models that fail cool down for a while, a slow model gets a parallel ("hedged") request to the next one, an invalid JSON answer moves on to the next model, and daily quotas are respected.

- **Vision chain:** `AI_VISION_CHAIN`. Gemini reads JPEG/PNG/WEBP/**HEIC**/PDF. OpenAI-compatible vision models read JPEG/PNG/WEBP; other file types skip them instantly.
- **Text chain:** `AI_CHAIN`, used on OCR text.
- **Cache:** AI answers are cached by image hash plus schema version in `.receipt-cache/`, so re-runs and `--force` cost nothing.
- For client data, put a **paid Gemini key** first: on the free tier, Google may use prompts to improve its products. Keep the free providers behind it as redundancy. For strict privacy, use Ollama only (`OLLAMA_BASE_URL`, `llama3.2-vision`).

## Deploy

```bash
docker compose up -d                  # API on :3000, data in the receipts-data volume
docker compose --profile bot up -d    # + Telegram bot
```

Run either the bot or the API per ledger folder. Each process keeps its own duplicate index in memory, so two writers on one folder can miss duplicates between them.

## Development

```bash
npm test     # 65 tests, offline (fake AI providers, fake Sheets API, fake Telegram); real tesseract output of the samples is a regression fixture
PUPPETEER_FROM=/path/with/puppeteer node scripts/make-samples.mjs   # re-render the sample photos
```

Layout: `bin/receipts.js` (CLI) · `src/pipeline.js` (extraction ladder) · `src/extract/` (prompt + schema, OCR, rules parser, amount/date parsing) · `src/validate.js` · `src/categories.js` · `src/ledger.js` · `src/sheets/` (JWT auth, Sheets client, Expenses/Summary writer) · `src/telegram.js` · `src/server.js` · `src/watch.js` · `src/report.js` · `src/dev/` (fake Sheets API).

## License

MIT
