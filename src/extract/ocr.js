// Local OCR fallback with tesseract.js (WASM, no system install). Used when every vision model is
// down or out of quota, and for --no-ai runs. Language data (~2-10 MB per language) is downloaded
// once on first use and cached in CACHE_DIR/tessdata.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const OCR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/bmp', 'image/tiff']);

let shared = null; // { langs, promise } - one worker per process (slow to start); the PROMISE is shared so
                   // parallel receipts never start a second worker that nobody terminates

async function startWorker(langs, cacheDir) {
  let createWorker;
  try {
    ({ createWorker } = await import('tesseract.js'));
  } catch {
    throw new Error('tesseract.js is not installed (npm install tesseract.js) - local OCR fallback unavailable');
  }
  const cachePath = join(cacheDir, 'tessdata');
  mkdirSync(cachePath, { recursive: true });
  return createWorker(langs.split('+'), 1, { cachePath });
}

function getWorker({ langs = 'eng', cacheDir }) {
  if (shared && shared.langs === langs) return shared.promise;
  if (shared) shared.promise.then((w) => w.terminate()).catch(() => {});
  const promise = startWorker(langs, cacheDir);
  shared = { langs, promise };
  promise.catch(() => { if (shared?.promise === promise) shared = null; });
  return promise;
}

/** OCR an image buffer -> { text, confidence (0-100) }. */
export async function ocrImage(buffer, mimeType, { langs = 'eng', cacheDir = '.receipt-cache', timeoutMs = 90_000 } = {}) {
  if (!OCR_TYPES.has(mimeType)) throw new Error(`local OCR cannot read ${mimeType} (needs JPEG/PNG/WEBP); convert the file or enable a vision model`);
  const worker = await getWorker({ langs, cacheDir });
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`OCR timed out after ${timeoutMs} ms`)), timeoutMs); });
  try {
    const { data } = await Promise.race([worker.recognize(buffer), timeout]);
    return { text: data.text || '', confidence: data.confidence ?? null };
  } finally {
    clearTimeout(timer);
  }
}

export async function closeOcr() {
  if (!shared) return;
  const { promise } = shared;
  shared = null;
  await promise.then((w) => w.terminate()).catch(() => {});
}
