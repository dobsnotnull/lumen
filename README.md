# Lumen

A Telegram AI assistant built on [Claude](https://www.anthropic.com/claude). It streams answers as they're written, remembers each conversation, reads photos, PDFs and code files, and searches the web when a question needs fresh facts.

## Features

- **Live streaming:** the reply grows in place while Claude writes it, then is reformatted for Telegram (bold, code blocks, links, quotes). Long answers split cleanly, and code blocks are never cut open.
- **Memory per chat:** conversations are kept in SQLite. When one gets very long, Claude's server-side **compaction** summarizes the older part instead of the bot cutting history.
- **Vision and documents:** send a photo, a PDF (up to 20 MB) or a text/code file and ask about it.
- **Web search** with a numbered **Sources** list under the answer.
- **Personas:** `/persona You are a patient maths tutor…` sets the behaviour per chat.
- **Groups:** answers when mentioned or replied to, and knows who said what.
- `/stop` cancels an answer mid-stream. `/new` starts fresh. `/usage` shows token use.
- **Guard rails:** optional allow-list, daily message limit per user, one answer at a time per chat.

## How it uses the Claude API

| | |
|---|---|
| Model | `claude-opus-5-5` with adaptive thinking; `EFFORT` sets how hard it thinks |
| Streaming | `client.beta.messages.stream`, Telegram message edited at most every 1.5 s |
| Prompt caching | automatic `cache_control` on a system prompt that never changes mid-chat. Today's date goes in as a mid-conversation `system` message, so the cached prefix stays valid |
| Long chats | compaction (`compact-2026-01-12`), and full assistant content, including thinking and compaction blocks, is stored and sent back unchanged |
| Web search | server tool `web_search_20260318`, `pause_turn` handled by continuing the turn |
| Safety | `fallbacks: "default"` retries a declined request on the recommended fallback model; a refusal is never saved into history |
| Errors | typed SDK errors (`RateLimitError`, `AuthenticationError`, …) mapped to friendly messages |

## Run it

```bash
git clone https://github.com/dobsnotnull/lumen && cd lumen
npm install
cp .env.example .env    # TELEGRAM_BOT_TOKEN from @BotFather, ANTHROPIC_API_KEY
npm run build && npm start
```

On your own machine you can skip the key: run `ant auth login` (Anthropic's CLI) and the SDK picks the sign-in up.

All settings are in [`.env.example`](.env.example): model, effort, web search on/off, allow-list, daily limit.

## Project layout

```
src/
  index.ts    wiring and startup
  bot.ts      Telegram handlers, the live-updating draft, attachments
  claude.ts   the Claude request: streaming, compaction, web search, fallbacks
  render.ts   Markdown → Telegram HTML, safe message splitting
  store.ts    SQLite (node:sqlite): chats, personas, usage
test/         vitest: rendering, splitting, request shape, pause_turn, storage
```

```bash
npm test
npm run dev   # watch mode
```

Requires Node 22.13+ (for the built-in `node:sqlite`).

## License

MIT
