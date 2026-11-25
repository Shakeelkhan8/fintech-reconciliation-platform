import { z } from 'zod';
import type { LlmConfig, WireApi } from '../desk/llm.js';
import { parsePrice, PRICES } from '../desk/pricing.js';

/** Empty means unset, so Compose can pass a variable through when it is not defined. */
const optional = z
  .string()
  .optional()
  .transform((v) => v || undefined);

/**
 * Exception desk: the rules by default. Any model works through one of two wire formats; the
 * presets only fill in defaults, and every one can be overridden. The daily cap (about PKR 3,000
 * a month at the default) applies to model calls; past it the desk falls back to the rules.
 */
const deskShape = {
  DESK_PROVIDER: z.enum(['rules', 'openai', 'groq', 'custom']).default('rules'),
  DESK_API_KEY: optional,
  DESK_MODEL: optional,
  DESK_BASE_URL: optional.pipe(z.url({ protocol: /^https?$/ }).optional()),
  DESK_API: optional.pipe(z.enum(['responses', 'chat_completions']).optional()),
  // USD per 1M tokens, "input,cached_input,output". Required for a model without a known price.
  DESK_PRICE_PER_M: optional,
  DESK_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high', 'omit']).default('low'),
  DESK_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(0.35),
};

const PRESETS: Record<
  'openai' | 'groq',
  { baseUrl: string; api: WireApi; model: string; sendStoreFalse: boolean }
> = {
  openai: {
    baseUrl: 'https://api.openai.com/v1',
    api: 'responses',
    model: 'gpt-6-luna',
    sendStoreFalse: true,
  },
  // Responses API in beta at Groq; `store` is unsupported there (console.groq.com/docs/responses-api).
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    api: 'responses',
    model: 'openai/gpt-oss-120b',
    sendStoreFalse: false,
  },
};

type DeskEnv = z.infer<z.ZodObject<typeof deskShape>>;

/** The model the desk calls, or null for the rules. Every problem is reported, none guessed. */
function resolveDesk(env: DeskEnv, ctx: z.RefinementCtx): LlmConfig | null {
  if (env.DESK_PROVIDER === 'rules') return null;
  const preset = env.DESK_PROVIDER === 'custom' ? undefined : PRESETS[env.DESK_PROVIDER];
  const issue = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });

  const baseUrl = env.DESK_BASE_URL ?? preset?.baseUrl;
  const api = env.DESK_API ?? preset?.api;
  const model = env.DESK_MODEL ?? preset?.model;
  if (!baseUrl) issue('DESK_BASE_URL', 'DESK_PROVIDER=custom needs DESK_BASE_URL');
  if (!api) issue('DESK_API', 'DESK_PROVIDER=custom needs DESK_API (responses or chat_completions)');
  if (!model) issue('DESK_MODEL', 'DESK_PROVIDER=custom needs DESK_MODEL');
  // A local server may need no key; a hosted preset always does.
  if (preset && !env.DESK_API_KEY)
    issue('DESK_API_KEY', `DESK_PROVIDER=${env.DESK_PROVIDER} needs DESK_API_KEY`);

  let price = model ? PRICES[model] : undefined;
  if (env.DESK_PRICE_PER_M) {
    price = parsePrice(env.DESK_PRICE_PER_M) ?? undefined;
    if (!price) issue('DESK_PRICE_PER_M', 'expected "input,cached_input,output" in USD per 1M tokens');
  } else if (model && !price) {
    issue('DESK_PRICE_PER_M', `no known price for ${model}; set DESK_PRICE_PER_M (0,0,0 for a free tier)`);
  }

  if (!baseUrl || !api || !model || !price) return null;
  return {
    api,
    baseUrl,
    apiKey: env.DESK_API_KEY,
    model,
    price,
    reasoningEffort: env.DESK_REASONING_EFFORT,
    sendStoreFalse: preset?.sendStoreFalse ?? false,
  };
}

const deskSchema = z.object(deskShape).transform((env, ctx) => ({ ...env, desk: resolveDesk(env, ctx) }));

const schema = z
  .object({
    DATABASE_URL: z.string().min(1),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    UPLOAD_DIR: z.string().min(1),
    PORT: z.coerce.number().int().positive().default(3000),
    MAX_UPLOAD_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(20 * 1024 * 1024),
    // Encrypts webhook signing secrets at rest: 32 random bytes, base64 (openssl rand -base64 32).
    WEBHOOK_SECRET_KEY: z
      .string()
      .refine((v) => /^[A-Za-z0-9+/]+={0,2}$/.test(v) && Buffer.from(v, 'base64').length === 32, {
        message: 'must be 32 bytes, base64 (openssl rand -base64 32)',
      }),
    // Lets webhooks reach localhost and private networks. Only for local development and tests.
    WEBHOOK_ALLOW_PRIVATE_URLS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    ...deskShape,
  })
  .transform((env, ctx) => ({ ...env, desk: resolveDesk(env, ctx) }));

export type AppConfig = z.infer<typeof schema>;

export const APP_CONFIG = Symbol('APP_CONFIG');

/** Fails fast at startup with every invalid variable listed. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

/** Only the desk's settings, for tools that run without the rest of the app (the live eval). */
export function loadDeskConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const parsed = deskSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data.desk;
}

export function redisConnection(url: string) {
  const u = new URL(url);
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    username: u.username || undefined,
    password: u.password ? decodeURIComponent(u.password) : undefined,
    tls: u.protocol === 'rediss:' ? {} : undefined,
  };
}
