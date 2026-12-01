// Hot folder: drop photos (or let a phone/scanner/email rule save them) into a folder; each file is
// processed once its size stops changing, then moved to processed/<ok|review|failed>/.
import { readdirSync, statSync, readFileSync, mkdirSync, renameSync, existsSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import { SUPPORTED_EXT } from './util.js';

export function startWatcher(app, dir, { intervalMs = 2000, move = true, noAi = false, log = console.log } = {}) {
  mkdirSync(dir, { recursive: true });
  const seen = new Map(); // file -> last size
  const done = new Set();
  let busy = false;

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      for (const name of readdirSync(dir)) {
        const file = join(dir, name);
        if (done.has(file) || !SUPPORTED_EXT.test(name)) continue;
        let st;
        try { st = statSync(file); } catch { continue; }
        if (!st.isFile()) continue;
        if (seen.get(file) !== st.size) { seen.set(file, st.size); continue; } // still being written
        seen.delete(file);
        const rec = await app.handle({ buffer: readFileSync(file), filename: name, channel: 'folder' }, { noAi });
        log(line(rec));
        if (move) {
          const dest = join(dir, 'processed', rec.alreadyLogged ? 'duplicate' : rec.status);
          mkdirSync(dest, { recursive: true });
          let target = join(dest, name);
          if (existsSync(target)) target = join(dest, `${basename(name, extname(name))}-${Date.now()}${extname(name)}`);
          try { renameSync(file, target); } catch { done.add(file); }
        } else {
          done.add(file);
        }
      }
    } catch (err) {
      log(`[watch] ${err.message}`);
    } finally {
      busy = false;
    }
  }

  const timer = setInterval(tick, intervalMs);
  tick();
  return { stop: () => clearInterval(timer), tick };
}

export function line(rec) {
  if (rec.alreadyLogged) return `= ${rec.file}: already logged as ${rec.id}`;
  const r = rec.receipt;
  const icon = { ok: '✓', review: '!', failed: '✗' }[rec.status] || '?';
  if (!r) return `${icon} ${rec.file}: ${rec.checks?.[0]?.message}`;
  return `${icon} ${rec.file}: ${r.merchant?.name || '?'} | ${r.date || '?'} | ${r.total ?? '?'} ${r.currency || ''} (tax ${r.taxTotal ?? 0}) | ${rec.category} | ${rec.status} ${rec.confidence}% via ${rec.model || rec.source}${rec.sheetRow ? ` | sheet row ${rec.sheetRow}` : ''}`;
}
