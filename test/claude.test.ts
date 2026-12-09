import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { Claude, textOf } from '../src/claude.js';
import { Store } from '../src/store.js';
import { env } from '../src/config.js';

const cfg = env.parse({ TELEGRAM_BOT_TOKEN: 'x'.repeat(20) });
type Msg = Anthropic.Beta.BetaMessage;

/** A stand-in for client.beta.messages.stream that replays canned responses. */
function fakeClient(responses: Array<Partial<Msg>>) {
  const calls: unknown[] = [];
  const client = {
    beta: { messages: { stream: (params: unknown) => {
      calls.push(structuredClone(params));
      const msg = { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 }, stop_reason: 'end_turn', ...responses.shift()! } as Msg;
      const events = msg.content.flatMap((b, index) => [
        { type: 'content_block_start', index, content_block: b },
        ...(b.type === 'text' ? [{ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } }] : []),
      ]);
      return { async *[Symbol.asyncIterator]() { yield* events; }, finalMessage: async () => msg };
    } } },
  };
  return { client: client as unknown as Anthropic, calls };
}

describe('Claude.reply', () => {
  it('sends the right request and streams text', async () => {
    const { client, calls } = fakeClient([{ content: [{ type: 'text', text: 'Hello!', citations: null }] as Msg['content'] }]);
    const seen: string[] = [];
    const r = await new Claude(cfg, client).reply('sys', [{ role: 'user', content: 'hi' }], { onText: (t) => seen.push(t) });
    expect(r.text).toBe('Hello!');
    expect(seen).toEqual(['Hello!']);
    expect(r.usage).toEqual({ input: 10, cacheRead: 2, output: 5 });
    expect(calls[0]).toMatchObject({
      model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'medium' }, fallbacks: 'default',
      betas: ['compact-2026-01-12', 'server-side-fallback-2026-07-01'], tools: [{ type: 'web_search_20260318' }],
    });
  });

  it('continues after pause_turn and keeps every assistant message', async () => {
    const { client, calls } = fakeClient([
      { stop_reason: 'pause_turn', content: [{ type: 'server_tool_use', id: 's1', name: 'web_search', input: {} }] as unknown as Msg['content'] },
      { content: [{ type: 'text', text: 'Found it.', citations: [{ type: 'web_search_result_location', url: 'https://a.com/x', title: 'A', cited_text: '', encrypted_index: '' }] }] as unknown as Msg['content'] },
    ]);
    let searched = false;
    const r = await new Claude(cfg, client).reply('sys', [{ role: 'user', content: 'news?' }], { onSearch: () => { searched = true; } });
    expect(searched).toBe(true);
    expect(r.assistant).toHaveLength(2);
    expect((calls[1] as { messages: unknown[] }).messages).toHaveLength(2);
    expect(r.text).toBe('Found it.');
    expect(r.sources).toEqual([{ url: 'https://a.com/x', title: 'A' }]);
  });
});

describe('textOf', () => {
  it('joins citation-split blocks directly but separates text across a search', () => {
    const s = new Map<string, string>();
    const content = [
      { type: 'text', text: 'Let me check.' },
      { type: 'server_tool_use' },
      { type: 'text', text: 'Paris is ' },
      { type: 'text', text: 'the capital.' },
    ] as unknown as Msg['content'];
    expect(textOf(content, s, false)).toBe('Let me check.\n\nParis is the capital.');
  });
});

describe('Store', () => {
  it('keeps chats, personas and usage', () => {
    const st = new Store(':memory:');
    st.save(1, { messages: [{ role: 'user', content: 'hi' }], persona: 'pirate', lastDate: '2026-12-09' });
    expect(st.chat(1).messages).toHaveLength(1);
    st.reset(1);
    expect(st.chat(1)).toEqual({ messages: [], persona: 'pirate', lastDate: '' });
    st.addUsage(7, '2026-12-09', { input: 100, cacheRead: 50, output: 20 });
    st.addUsage(7, '2026-12-09', { input: 1, cacheRead: 0, output: 1 });
    expect(st.countToday(7, '2026-12-09')).toBe(2);
    expect(st.usage(7)).toMatchObject({ messages: 2, input: 101, output: 21 });
  });
});
