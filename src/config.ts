import 'dotenv/config';
import { z } from 'zod';

const ids = z.string().default('').transform((s) => s.split(',').map((x) => Number(x.trim())).filter(Boolean));

export const env = z.object({
  TELEGRAM_BOT_TOKEN: z.string().min(10),
  // The Anthropic SDK reads ANTHROPIC_API_KEY (or an `ant auth login` profile) by itself.
  MODEL: z.string().default('claude-opus-5-5'),
  EFFORT: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  MAX_TOKENS: z.coerce.number().int().positive().default(16000),
  WEB_SEARCH: z.string().default('1').transform((v) => v === '1' || v === 'true'),
  ALLOWED_USER_IDS: ids, // empty = anyone
  ADMIN_IDS: ids,
  DAILY_LIMIT: z.coerce.number().int().nonnegative().default(50), // messages per user per day, 0 = unlimited
  BOT_NAME: z.string().default('Lumen'),
  DB_PATH: z.string().default('data/lumen.db'),
});
export type Env = z.infer<typeof env>;
export const loadEnv = () => env.parse(process.env);
