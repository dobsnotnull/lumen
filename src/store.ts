import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';

export type Msg = Anthropic.Beta.BetaMessageParam;

export interface Chat { messages: Msg[]; persona: string; lastDate: string }

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS chats (id INTEGER PRIMARY KEY, messages TEXT NOT NULL DEFAULT '[]', persona TEXT NOT NULL DEFAULT '', last_date TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS usage (user_id INTEGER NOT NULL, day TEXT NOT NULL, messages INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, day));`);
  }

  chat(id: number): Chat {
    const r = this.db.prepare('SELECT messages, persona, last_date FROM chats WHERE id = ?').get(id) as { messages: string; persona: string; last_date: string } | undefined;
    return r ? { messages: JSON.parse(r.messages) as Msg[], persona: r.persona, lastDate: r.last_date } : { messages: [], persona: '', lastDate: '' };
  }

  save(id: number, c: Chat) {
    this.db.prepare(`INSERT INTO chats (id, messages, persona, last_date, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET messages = excluded.messages, persona = excluded.persona, last_date = excluded.last_date, updated_at = excluded.updated_at`)
      .run(id, JSON.stringify(c.messages), c.persona, c.lastDate, Date.now());
  }

  reset(id: number, persona?: string) {
    const c = this.chat(id);
    this.save(id, { messages: [], persona: persona ?? c.persona, lastDate: '' });
  }

  countToday(userId: number, day: string) {
    return (this.db.prepare('SELECT messages FROM usage WHERE user_id = ? AND day = ?').get(userId, day) as { messages: number } | undefined)?.messages ?? 0;
  }

  addUsage(userId: number, day: string, u: { input: number; cacheRead: number; output: number }) {
    this.db.prepare(`INSERT INTO usage (user_id, day, messages, input_tokens, cache_read_tokens, output_tokens) VALUES (?, ?, 1, ?, ?, ?)
      ON CONFLICT(user_id, day) DO UPDATE SET messages = messages + 1, input_tokens = input_tokens + excluded.input_tokens,
      cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, output_tokens = output_tokens + excluded.output_tokens`)
      .run(userId, day, u.input, u.cacheRead, u.output);
  }

  usage(userId?: number) {
    const where = userId === undefined ? '' : 'WHERE user_id = ?';
    const args = userId === undefined ? [] : [userId];
    return this.db.prepare(`SELECT COUNT(DISTINCT user_id) users, COALESCE(SUM(messages),0) messages, COALESCE(SUM(input_tokens),0) input,
      COALESCE(SUM(cache_read_tokens),0) cacheRead, COALESCE(SUM(output_tokens),0) output FROM usage ${where}`).get(...args) as
      { users: number; messages: number; input: number; cacheRead: number; output: number };
  }
}
