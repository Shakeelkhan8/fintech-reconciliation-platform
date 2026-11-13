import { z } from 'zod';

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
    // Lets webhooks reach localhost and private networks. Only for local development and tests.
    WEBHOOK_ALLOW_PRIVATE_URLS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((value) => value === 'true'),
    // Exception desk: the rules by default; openai needs a key. The daily cap (about PKR 3,000
    // a month at the default) applies to model calls; past it the desk falls back to the rules.
    DESK_PROVIDER: z.enum(['rules', 'openai']).default('rules'),
    // Empty means unset, so Compose can pass the variable through when it is not defined.
    OPENAI_API_KEY: z
      .string()
      .optional()
      .transform((v) => v || undefined),
    DESK_MODEL: z.string().min(1).default('gpt-6-luna'),
    DESK_REASONING_EFFORT: z.enum(['none', 'low', 'medium', 'high']).default('low'),
    DESK_DAILY_BUDGET_USD: z.coerce.number().nonnegative().default(0.35),
  })
  .refine((c) => c.DESK_PROVIDER !== 'openai' || c.OPENAI_API_KEY, {
    message: 'DESK_PROVIDER=openai needs OPENAI_API_KEY',
    path: ['OPENAI_API_KEY'],
  });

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
