import Anthropic from '@anthropic-ai/sdk';
import type { Env } from './config.js';
import type { Msg } from './store.js';

type Block = Anthropic.Beta.BetaContentBlock;

export interface Reply {
  /** Every assistant message produced this turn (more than one if the server paused mid-turn). Store them all. */
  assistant: Msg[];
  text: string;
  sources: Array<{ title: string; url: string }>;
  stop: Anthropic.Beta.BetaStopReason | null;
  usage: { input: number; cacheRead: number; output: number };
}

export interface Hooks {
  onText?: (textSoFar: string) => void;
  onSearch?: () => void;
  signal?: AbortSignal;
}

export function systemPrompt(botName: string, persona: string) {
  return `You are ${botName}, a helpful assistant people talk to inside Telegram.

Write for a phone screen: lead with the answer, keep paragraphs short, and match the length to the question. A greeting gets a sentence; a hard technical question gets a full answer.
Formatting: Telegram shows **bold**, *italic*, \`inline code\`, fenced code blocks, [links](https://example.com), > quotes and bullet lists. It cannot show tables or nested lists, so use plain bullets or a code block instead.
People may send photos, PDFs or text files; look at them carefully before answering.
When a question depends on recent events, prices, releases or anything that may have changed, search the web and say where the facts came from.
A system message in the conversation may tell you today's date; trust it over your own sense of time.${persona ? `\n\nThe person running this chat set these instructions for you:\n${persona}` : ''}`;
}

export class Claude {
  constructor(private readonly env: Env, private readonly client = new Anthropic()) {}

  async reply(system: string, history: Msg[], hooks: Hooks = {}): Promise<Reply> {
    const assistant: Msg[] = [];
    const usage = { input: 0, cacheRead: 0, output: 0 };
    const sources = new Map<string, string>();
    let text = '';
    let stop: Reply['stop'] = null;

    // A server tool (web search) can pause a long turn; we send it back to continue, a few times at most.
    for (let round = 0; round < 4; round++) {
      const stream = this.client.beta.messages.stream({
        model: this.env.MODEL,
        max_tokens: this.env.MAX_TOKENS,
        betas: ['compact-2026-01-12', 'server-side-fallback-2026-07-01'],
        // Long chats are summarized server-side instead of being cut, so nothing earlier is ever edited.
        context_management: { edits: [{ type: 'compact_20260112' }] },
        // If a safety classifier declines, the API retries on the recommended fallback model.
        fallbacks: 'default',
        thinking: { type: 'adaptive' },
        output_config: { effort: this.env.EFFORT },
        cache_control: { type: 'ephemeral' },
        system,
        tools: this.env.WEB_SEARCH ? [{ type: 'web_search_20260318', name: 'web_search', max_uses: 5 }] : undefined,
        messages: [...history, ...assistant],
      }, { signal: hooks.signal });

      const before = text;
      let blockText = '';
      let gap = Boolean(before); // a tool call or a new round sits between this text and the last
      for await (const ev of stream) {
        if (ev.type === 'content_block_start') {
          if (ev.content_block.type === 'server_tool_use') { gap = true; hooks.onSearch?.(); }
          if (ev.content_block.type === 'text') {
            if (gap && (before || blockText) && !/\s$/.test(before + blockText)) blockText += '\n\n';
            gap = false;
          }
        } else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') {
          blockText += ev.delta.text;
          hooks.onText?.(before + blockText);
        }
      }
      const msg = await stream.finalMessage();
      usage.input += msg.usage.input_tokens + (msg.usage.cache_creation_input_tokens ?? 0);
      usage.cacheRead += msg.usage.cache_read_input_tokens ?? 0;
      usage.output += msg.usage.output_tokens;
      stop = msg.stop_reason;
      assistant.push({ role: 'assistant', content: msg.content });
      text = before + textOf(msg.content, sources, Boolean(before));
      if (stop !== 'pause_turn' && stop !== 'compaction') break;
    }

    return { assistant, text: text.trim(), sources: [...sources].map(([url, title]) => ({ url, title })), stop, usage };
  }
}

export function textOf(content: Block[], sources: Map<string, string>, continuing: boolean): string {
  let out = '';
  let gap = continuing;
  for (const b of content) {
    if (b.type === 'server_tool_use') gap = true;
    if (b.type !== 'text') continue;
    // Citations split one paragraph into several text blocks: join those directly, but separate text from before a search.
    if (gap && (out || continuing) && !/\s$/.test(out) && !/^\s/.test(b.text)) out += '\n\n';
    gap = false;
    out += b.text;
    for (const c of b.citations ?? []) {
      if (c.type === 'web_search_result_location' && !sources.has(c.url)) sources.set(c.url, c.title ?? new URL(c.url).hostname);
    }
  }
  return out;
}
