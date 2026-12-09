import { Bot } from 'grammy';
import { autoRetry } from '@grammyjs/auto-retry';
import { loadEnv } from './config.js';
import { Store } from './store.js';
import { Claude } from './claude.js';
import { buildBot } from './bot.js';

const env = loadEnv();
const store = new Store(env.DB_PATH);
const bot = new Bot(env.TELEGRAM_BOT_TOKEN);
bot.api.config.use(autoRetry({ maxRetryAttempts: 2, maxDelaySeconds: 10 }));
await bot.init();
buildBot(bot, env, store, new Claude(env));

await bot.api.setMyCommands([
  { command: 'new', description: 'Start a fresh conversation' },
  { command: 'persona', description: 'Set how I behave in this chat' },
  { command: 'stop', description: 'Stop the current answer' },
  { command: 'usage', description: 'What you have used' },
  { command: 'help', description: 'What I can do' },
]);

bot.start({
  allowed_updates: ['message'],
  onStart: (me) => console.log(`[lumen] @${me.username} running on ${env.MODEL} (effort ${env.EFFORT}, web search ${env.WEB_SEARCH ? 'on' : 'off'})`),
});

const stop = () => { void bot.stop(); setTimeout(() => process.exit(0), 300); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
