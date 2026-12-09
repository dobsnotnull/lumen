import Anthropic from '@anthropic-ai/sdk';
import { Bot, GrammyError, type Context } from 'grammy';
import type { Env } from './config.js';
import type { Store, Msg } from './store.js';
import { Claude, systemPrompt } from './claude.js';
import { escapeHtml, splitMarkdown, toTelegramHtml } from './render.js';

type UserBlock = Anthropic.Beta.BetaContentBlockParam;

const TEXT_EXT = /\.(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|css|js|mjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|sql|toml|ini|log|env\.example)$/i;
const IMAGE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const today = () => new Date().toISOString().slice(0, 10);

/** Shows the answer while it streams: one Telegram message, edited at most every 1.5 s. */
class Draft {
  private msgId?: number;
  private last = 0;
  private shown = '';
  private timer?: NodeJS.Timeout;
  private pending = '';
  private typing: NodeJS.Timeout;

  constructor(private readonly ctx: Context, private readonly replyTo?: number) {
    const ping = () => void ctx.replyWithChatAction('typing').catch(() => {});
    ping();
    this.typing = setInterval(ping, 4500);
  }

  update(text: string) {
    this.pending = text.length > 3900 ? `${text.slice(0, 3900)}…` : text;
    if (this.timer) return;
    const wait = Math.max(0, 1500 - (Date.now() - this.last));
    this.timer = setTimeout(() => { this.timer = undefined; void this.flush(); }, wait);
  }

  status(text: string) { if (!this.shown) this.update(text); }

  private async flush() {
    const text = `${this.pending} ▍`;
    if (!this.pending.trim() || text === this.shown) return;
    this.last = Date.now();
    this.shown = text;
    try {
      if (this.msgId === undefined) {
        const m = await this.ctx.reply(text, { reply_parameters: this.replyTo ? { message_id: this.replyTo, allow_sending_without_reply: true } : undefined });
        this.msgId = m.message_id;
      } else {
        await this.ctx.api.editMessageText(this.ctx.chat!.id, this.msgId, text);
      }
    } catch { /* rate limited or unchanged: the next update or finish() catches up */ }
  }

  /** Replace the draft with the final, formatted answer. */
  async finish(markdown: string, footerHtml = '') {
    clearInterval(this.typing);
    if (this.timer) clearTimeout(this.timer);
    const parts = splitMarkdown(markdown || '…');
    for (let i = 0; i < parts.length; i++) {
      const html = toTelegramHtml(parts[i]!) + (i === parts.length - 1 ? footerHtml : '');
      const plain = parts[i]!;
      const opts = { parse_mode: 'HTML' as const, link_preview_options: { is_disabled: true } };
      if (i === 0 && this.msgId !== undefined) {
        await this.ctx.api.editMessageText(this.ctx.chat!.id, this.msgId, html, opts)
          .catch(() => this.ctx.api.editMessageText(this.ctx.chat!.id, this.msgId!, plain).catch(() => {}));
      } else {
        const reply = i === 0 && this.replyTo ? { reply_parameters: { message_id: this.replyTo, allow_sending_without_reply: true } } : {};
        await this.ctx.reply(html, { ...opts, ...reply }).catch(() => this.ctx.reply(plain, reply));
      }
    }
  }

  async fail(text: string) {
    clearInterval(this.typing);
    if (this.timer) clearTimeout(this.timer);
    if (this.msgId !== undefined) await this.ctx.api.editMessageText(this.ctx.chat!.id, this.msgId, text).catch(() => {});
    else await this.ctx.reply(text).catch(() => {});
  }
}

export function buildBot(bot: Bot, env: Env, store: Store, claude: Claude) {
  const admins = new Set(env.ADMIN_IDS);
  const allowed = new Set(env.ALLOWED_USER_IDS);
  const running = new Map<number, AbortController>();
  const name = env.BOT_NAME;

  const mayUse = (uid: number) => !allowed.size || allowed.has(uid) || admins.has(uid);

  bot.command(['start', 'help'], (ctx) => ctx.reply(
    `👋 I'm <b>${escapeHtml(name)}</b>, an AI assistant powered by Claude.\n\n` +
    `Ask me anything, send a photo, a PDF or a code file, and I'll work with it. I remember our conversation and can search the web for fresh information.\n\n` +
    `/new start a fresh conversation\n/persona set how I should behave in this chat\n/stop stop the current answer\n/usage what you've used today` +
    (ctx.chat.type === 'private' ? '' : `\n\nIn groups, mention me (@${bot.botInfo.username}) or reply to my message.`),
    { parse_mode: 'HTML' }));

  bot.command('new', async (ctx) => {
    running.get(ctx.chat.id)?.abort();
    store.reset(ctx.chat.id);
    await ctx.reply('🆕 Fresh start. What’s on your mind?');
  });

  bot.command('persona', async (ctx) => {
    const text = ctx.match.trim();
    const cur = store.chat(ctx.chat.id).persona;
    if (!text) {
      return ctx.reply(cur ? `Current persona:\n\n${cur}\n\nChange it with /persona <text>, or /persona reset.` : 'No persona set. Example:\n/persona You are a patient math tutor. Explain step by step.');
    }
    if (text.length > 2000) return ctx.reply('Keep the persona under 2000 characters.');
    // A new persona means a new system prompt, so the conversation starts over with it.
    store.reset(ctx.chat.id, text === 'reset' ? '' : text);
    await ctx.reply(text === 'reset' ? 'Persona cleared. Starting a fresh conversation.' : 'Persona saved. Starting a fresh conversation with it.');
  });

  bot.command('stop', async (ctx) => {
    const c = running.get(ctx.chat.id);
    if (c) c.abort();
    else await ctx.reply('Nothing is running.');
  });

  bot.command('usage', async (ctx) => {
    const uid = ctx.from!.id;
    const u = store.usage(uid);
    const left = admins.has(uid) || !env.DAILY_LIMIT ? 'no limit' : `${Math.max(0, env.DAILY_LIMIT - store.countToday(uid, today()))} of ${env.DAILY_LIMIT} left today`;
    await ctx.reply(`Messages: ${u.messages} (${left})\nTokens in: ${u.input.toLocaleString()} + ${u.cacheRead.toLocaleString()} cached\nTokens out: ${u.output.toLocaleString()}`);
  });

  bot.command('stats', async (ctx) => {
    if (!admins.has(ctx.from!.id)) return;
    const u = store.usage();
    await ctx.reply(`Users: ${u.users}\nMessages: ${u.messages}\nTokens in: ${u.input.toLocaleString()} (+${u.cacheRead.toLocaleString()} cache reads)\nTokens out: ${u.output.toLocaleString()}\nModel: ${env.MODEL}, effort ${env.EFFORT}`);
  });

  const download = async (fileId: string, maxBytes: number): Promise<Buffer> => {
    const f = await bot.api.getFile(fileId);
    if (!f.file_path) throw new Error('no file path');
    if ((f.file_size ?? 0) > maxBytes) throw new TooBig();
    const res = await fetch(`https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${f.file_path}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`download ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  };

  /** Turn a Telegram message into Claude content blocks. Returns a string if the attachment can't be used. */
  const toBlocks = async (ctx: Context): Promise<UserBlock[] | string> => {
    const m = ctx.message!;
    const blocks: UserBlock[] = [];
    if (m.photo) {
      const data = await download(m.photo.at(-1)!.file_id, 5 * 1024 * 1024);
      blocks.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: data.toString('base64') } });
    }
    if (m.document) {
      const d = m.document;
      const mime = d.mime_type ?? '';
      const fname = d.file_name ?? 'file';
      if (mime === 'application/pdf') {
        const data = await download(d.file_id, 20 * 1024 * 1024);
        blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: data.toString('base64') }, title: fname });
      } else if (IMAGE_MIME.has(mime)) {
        const data = await download(d.file_id, 5 * 1024 * 1024);
        blocks.push({ type: 'image', source: { type: 'base64', media_type: mime as 'image/png', data: data.toString('base64') } });
      } else if (mime.startsWith('text/') || TEXT_EXT.test(fname) || mime === 'application/json') {
        const data = await download(d.file_id, 300 * 1024);
        blocks.push({ type: 'text', text: `<file name="${fname.replace(/"/g, '')}">\n${data.toString('utf8')}\n</file>` });
      } else {
        return 'I can read photos, PDFs and text or code files. That file type isn’t one of them.';
      }
    }
    let text = (m.text ?? m.caption ?? '').trim();
    if (bot.botInfo.username) text = text.replace(new RegExp(`@${bot.botInfo.username}\\b`, 'gi'), '').trim();
    if (ctx.chat!.type !== 'private' && text) text = `[${ctx.from!.first_name}${ctx.from!.username ? ` (@${ctx.from!.username})` : ''}]: ${text}`;
    if (text) blocks.push({ type: 'text', text });
    else if (blocks.length) blocks.push({ type: 'text', text: m.photo ? 'What do you see in this?' : 'Take a look at this file.' });
    return blocks;
  };

  const addressedToMe = (ctx: Context) => {
    if (ctx.chat!.type === 'private') return true;
    const m = ctx.message!;
    const t = m.text ?? m.caption ?? '';
    return m.reply_to_message?.from?.id === bot.botInfo.id || (bot.botInfo.username && t.toLowerCase().includes(`@${bot.botInfo.username.toLowerCase()}`));
  };

  bot.on(['message:text', 'message:photo', 'message:document'], async (ctx) => {
    if (ctx.message.text?.startsWith('/')) return;
    if (!addressedToMe(ctx)) return;
    const uid = ctx.from.id;
    const chatId = ctx.chat.id;
    if (!mayUse(uid)) return ctx.reply('This bot is private.');
    if (!admins.has(uid) && env.DAILY_LIMIT && store.countToday(uid, today()) >= env.DAILY_LIMIT) {
      return ctx.reply(`You've reached today's limit of ${env.DAILY_LIMIT} messages. It resets at midnight UTC.`);
    }
    if (running.has(chatId)) return ctx.reply('⏳ Still answering your last message. Send /stop to cancel it.');

    const ctrl = new AbortController();
    running.set(chatId, ctrl);
    const draft = new Draft(ctx, ctx.chat.type === 'private' ? undefined : ctx.message.message_id);
    try {
      let blocks: UserBlock[] | string;
      try { blocks = await toBlocks(ctx); } catch (e) {
        blocks = e instanceof TooBig ? 'That file is too big for me. Photos up to 5 MB, PDFs up to 20 MB, text files up to 300 KB.' : 'I couldn’t download that file from Telegram. Try again.';
      }
      if (typeof blocks === 'string') return await draft.fail(blocks);
      if (!blocks.length) return await draft.fail('Send me some text, a photo or a file.');

      const chat = store.chat(chatId);
      const turn: Msg[] = [{ role: 'user', content: blocks }];
      // The date goes in as a mid-conversation system message, so the cached system prompt never changes.
      if (chat.lastDate !== today()) turn.push({ role: 'system', content: `Today is ${today()}.` });

      const r = await claude.reply(systemPrompt(name, chat.persona), [...chat.messages, ...turn], {
        signal: ctrl.signal,
        onText: (t) => draft.update(t),
        onSearch: () => draft.status('🔎 Searching the web…'),
      });
      store.addUsage(uid, today(), r.usage);

      if (r.stop === 'refusal') {
        // Not saved: the next message continues from before this one.
        return await draft.fail('I can’t help with that one. Try asking another way, or /new to start over.');
      }
      store.save(chatId, { ...chat, messages: [...chat.messages, ...turn, ...r.assistant], lastDate: today() });

      let footer = '';
      if (r.sources.length) {
        footer = '\n\n<b>Sources</b>\n' + r.sources.slice(0, 5).map((s, i) => `${i + 1}. <a href="${escapeHtml(s.url)}">${escapeHtml(s.title.slice(0, 80))}</a>`).join('\n');
      }
      if (r.stop === 'max_tokens') footer += '\n\n<i>(The answer hit the length limit. Say “continue” for the rest.)</i>';
      await draft.finish(r.text, footer);
    } catch (e) {
      if (ctrl.signal.aborted) return await draft.fail('⏹ Stopped.');
      console.error('[lumen] error:', e);
      await draft.fail(errorText(e));
    } finally {
      running.delete(chatId);
    }
  });

  bot.catch((err) => {
    if (err.error instanceof GrammyError) console.error('[lumen] telegram:', err.error.description);
    else console.error('[lumen] error:', err.error);
  });
}

class TooBig extends Error {}

function errorText(e: unknown): string {
  if (e instanceof Anthropic.RateLimitError) return '⚠️ Too many requests right now. Try again in a minute.';
  if (e instanceof Anthropic.AuthenticationError) return '⚠️ The bot’s Claude credentials are not working. The owner needs to fix the API key.';
  if (e instanceof Anthropic.BadRequestError) return '⚠️ Claude couldn’t process that. If you sent a file, it may be damaged or too large. /new starts a fresh conversation.';
  if (e instanceof Anthropic.APIError && e.status === 529) return '⚠️ Claude is overloaded right now. Try again shortly.';
  if (e instanceof Anthropic.APIConnectionError) return '⚠️ I couldn’t reach Claude. Try again.';
  return '⚠️ Something went wrong. Try again.';
}
