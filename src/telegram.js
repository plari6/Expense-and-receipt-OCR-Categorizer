// Telegram bot: staff send a photo of a receipt, the bot logs it and replies with what it read.
// Plain fetch long polling (no library, no public URL needed). Inline buttons change the category.
import { fmtMoney } from './util.js';
import { summarize, formatReport } from './report.js';
import { issuesText } from './ledger.js';

const MAX_DOWNLOAD = 20 * 1024 * 1024; // Telegram bots can download files up to 20 MB

export class TelegramBot {
  constructor({ token, app, allowed = [], apiBase = 'https://api.telegram.org', fetchImpl = fetch, log = console.log }) {
    if (!token) throw new Error('TELEGRAM_BOT_TOKEN is not set (create a bot with @BotFather)');
    this.token = token;
    this.app = app;
    this.allowed = allowed.map((a) => a.replace(/^@/, '').toLowerCase());
    this.api = `${apiBase.replace(/\/$/, '')}/bot${token}`;
    this.fileBase = `${apiBase.replace(/\/$/, '')}/file/bot${token}`;
    this.fetch = fetchImpl;
    this.log = log;
    this.offset = 0;
    this.running = false;
  }

  async call(method, body = {}, timeoutMs = 15_000) {
    const res = await this.fetch(`${this.api}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) {
      const err = new Error(`Telegram ${method}: ${json.description || res.status}`);
      err.status = json.error_code || res.status;
      err.retryAfter = json.parameters?.retry_after;
      throw err;
    }
    return json.result;
  }

  isAllowed(user) {
    if (this.allowed.includes('*')) return true;
    return Boolean(user) && (this.allowed.includes(String(user.id)) || (user.username && this.allowed.includes(user.username.toLowerCase())));
  }

  reply(chatId, text, extra = {}) {
    return this.call('sendMessage', { chat_id: chatId, text: text.slice(0, 4000), ...extra });
  }

  categoryKeyboard(id) {
    const names = this.app.categorizer.names;
    const rows = [];
    for (let i = 0; i < names.length; i += 2) rows.push(names.slice(i, i + 2).map((n, k) => ({ text: n, callback_data: `set:${id}:${i + k}` })));
    return { inline_keyboard: rows };
  }

  summaryText(rec) {
    if (rec.alreadyLogged) return `This receipt was already logged (${rec.id}, ${rec.receipt?.merchant?.name || '?'} ${fmtMoney(rec.receipt?.total, rec.receipt?.currency)}).`;
    const r = rec.receipt;
    if (!r) return `Sorry, I could not read that: ${rec.checks?.[0]?.message || 'unknown error'}. Please send a sharper photo of the whole receipt.`;
    const icon = { ok: '✅', review: '⚠️', failed: '❌' }[rec.status];
    const lines = [
      `${icon} ${r.merchant?.name || 'Unknown merchant'} - ${fmtMoney(r.total, r.currency)}`,
      `Date: ${r.date || '?'}   Category: ${rec.category}`,
      `Tax: ${fmtMoney(r.taxTotal || 0, r.currency)}${r.taxes.length ? ` (${r.taxes.map((t) => `${t.label}${t.rate != null ? ` ${t.rate}%` : ''}`).join(', ')}${r.taxIncluded ? ', included' : ''})` : ''}${r.tip ? `   Tip: ${fmtMoney(r.tip, r.currency)}` : ''}`,
    ];
    const issues = issuesText(rec);
    if (issues) lines.push(`Check: ${issues}`);
    lines.push(rec.sheetRow ? `Logged in Google Sheets (row ${rec.sheetRow}) as ${rec.id}.` : `Saved as ${rec.id}.`);
    return lines.join('\n');
  }

  async download(fileId) {
    const f = await this.call('getFile', { file_id: fileId });
    if (f.file_size && f.file_size > MAX_DOWNLOAD) throw new Error('file is larger than 20 MB');
    const res = await this.fetch(`${this.fileBase}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`download failed (${res.status})`);
    return { buffer: Buffer.from(await res.arrayBuffer()), name: f.file_path.split('/').pop() };
  }

  async handleUpdate(u) {
    if (u.callback_query) return this.#onCallback(u.callback_query);
    const msg = u.message || u.channel_post;
    if (!msg) return;
    const chatId = msg.chat.id;
    const user = msg.from;
    const text = (msg.text || '').trim();

    if (text.startsWith('/start') || text.startsWith('/help')) {
      return this.reply(chatId, [
        'Send me a photo of a receipt (or a PDF) and I will log it in the expense sheet.',
        'Tips: whole receipt in the frame, flat, good light. One receipt per photo.',
        'Commands: /report [YYYY-MM] spend summary, /categories list categories.',
        this.isAllowed(user) ? '' : `\nYou are not on the list yet. Ask the admin to add your id ${user?.id} to TELEGRAM_ALLOWED_USERS.`,
      ].filter(Boolean).join('\n'));
    }
    if (!this.isAllowed(user)) return this.reply(chatId, `Not authorised. Your Telegram id is ${user?.id}; ask the admin to add it to TELEGRAM_ALLOWED_USERS.`);
    if (text.startsWith('/categories')) return this.reply(chatId, this.app.categorizer.names.join('\n'));
    if (text.startsWith('/report')) {
      const month = /\d{4}-\d{2}/.exec(text)?.[0] || new Date().toISOString().slice(0, 7);
      return this.reply(chatId, formatReport(summarize(this.app.ledger.all(), { month })));
    }

    let fileId = null;
    if (msg.photo?.length) fileId = msg.photo.at(-1).file_id; // largest size
    else if (msg.document && /^(image\/|application\/pdf)/.test(msg.document.mime_type || '')) fileId = msg.document.file_id;
    if (!fileId) {
      if (msg.document) return this.reply(chatId, 'Please send an image (JPG/PNG/HEIC) or a PDF of the receipt.');
      return text ? this.reply(chatId, 'Send me a photo of a receipt, or /help.') : undefined;
    }

    await this.call('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    let rec;
    try {
      const { buffer, name } = await this.download(fileId);
      const who = [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.username || String(user?.id || '');
      rec = await this.app.handle({ buffer, filename: msg.document?.file_name || `telegram-${name}`, submittedBy: who, channel: 'telegram' });
    } catch (err) {
      this.log(`[telegram] ${err.message}`);
      return this.reply(chatId, `Sorry, something went wrong: ${err.message}`);
    }
    const keyboard = rec.receipt && !rec.alreadyLogged ? { reply_markup: { inline_keyboard: [[{ text: '✏️ Change category', callback_data: `cat:${rec.id}` }]] } } : {};
    this.log(`[telegram] ${rec.id} ${rec.status} from ${rec.submittedBy}`);
    return this.reply(chatId, this.summaryText(rec), { reply_to_message_id: msg.message_id, ...keyboard });
  }

  async #onCallback(q) {
    const chatId = q.message?.chat?.id;
    const answer = (text) => this.call('answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text } : {}) }).catch(() => {});
    if (!this.isAllowed(q.from)) return answer('Not authorised');
    const [kind, id, idx] = String(q.data || '').split(':');
    if (kind === 'cat') {
      await answer();
      return this.call('editMessageReplyMarkup', { chat_id: chatId, message_id: q.message.message_id, reply_markup: this.categoryKeyboard(id) });
    }
    if (kind === 'set') {
      const name = this.app.categorizer.names[Number(idx)];
      try {
        const rec = await this.app.setCategory(id, name);
        await answer(`Category: ${name}`);
        return this.call('editMessageText', { chat_id: chatId, message_id: q.message.message_id, text: this.summaryText(rec), reply_markup: { inline_keyboard: [[{ text: '✏️ Change category', callback_data: `cat:${id}` }]] } });
      } catch (err) {
        return answer(err.message.slice(0, 190));
      }
    }
    return answer();
  }

  async run() {
    this.running = true;
    const me = await this.call('getMe');
    this.log(`[telegram] @${me.username} is listening (allowed: ${this.allowed.length ? this.allowed.join(', ') : 'nobody yet - set TELEGRAM_ALLOWED_USERS'})`);
    await this.call('deleteWebhook', {}).catch(() => {});
    while (this.running) {
      let updates = [];
      try {
        updates = await this.call('getUpdates', { offset: this.offset, timeout: 30, allowed_updates: ['message', 'callback_query'] }, 40_000);
      } catch (err) {
        this.log(`[telegram] ${err.message}`);
        await new Promise((r) => setTimeout(r, (err.retryAfter || 5) * 1000));
        continue;
      }
      for (const u of updates) {
        this.offset = u.update_id + 1;
        // One receipt failing must not stop the bot.
        this.handleUpdate(u).catch((err) => this.log(`[telegram] update ${u.update_id}: ${err.message}`));
      }
    }
  }

  stop() { this.running = false; }
}
