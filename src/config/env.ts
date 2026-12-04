import { z } from 'zod';

const booleanFromEnv = z.stringbool({
  truthy: ['true', '1'],
  falsy: ['false', '0'],
  case: 'sensitive',
});

export const providerNames = [
  'mock',
  'webhook',
  'aliyun',
  'tencent',
  'huawei',
  'yunpian',
  'chuanglan',
  'twilio',
  'aws-sns',
  'vonage',
] as const;

const positiveInteger = z.coerce.number().int().positive();
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: positiveInteger.max(65535).default(3000),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY: booleanFromEnv.default(false),
  STORAGE_DRIVER: z.enum(['memory', 'sqlite', 'postgres']).default('sqlite'),
  SQLITE_PATH: z.string().min(1).default('./data/sms-gateway.db'),
  DATABASE_URL: z.string().optional(),
  SEED_DEMO_DATA: booleanFromEnv.optional(),
  ADMIN_USERNAME: z.string().default('admin'),
  ADMIN_PASSWORD: z.string().default(''),
  ADMIN_SESSION_SECRET: z.string().default(''),
  ADMIN_SESSION_TTL_HOURS: z.coerce.number().positive().default(12),
  SMS_PROVIDER: z.enum(providerNames).default('mock'),
  SMS_DEFAULT_SIGN_NAME: z.string().default('YourApp'),
  SIGNATURE_WINDOW_SECONDS: positiveInteger.default(300),
  IP_RATE_LIMIT_MAX: positiveInteger.default(120),
  IP_RATE_LIMIT_WINDOW_MS: positiveInteger.default(60000),
  PARTNER_RATE_LIMIT_MAX: positiveInteger.default(60),
  PARTNER_RATE_LIMIT_WINDOW_MS: positiveInteger.default(60000),
  PROVIDER_MAX_CONCURRENCY: positiveInteger.default(20),
  CIRCUIT_BREAKER_FAILURE_THRESHOLD: positiveInteger.default(5),
  CIRCUIT_BREAKER_OPEN_MS: positiveInteger.default(30000),
}).transform((env) => ({
  ...env,
  SEED_DEMO_DATA: env.SEED_DEMO_DATA ?? (env.NODE_ENV !== 'production'),
}));

export type AppEnv = z.output<typeof schema>;

export function loadEnv(rawEnv: NodeJS.ProcessEnv = process.env): AppEnv {
  return schema.parse(rawEnv);
}

export function requirePostgresUrl(url: string | undefined): string {
  if (!url || !/^postgres(?:ql)?:\/\/\S+$/.test(url)) {
    throw new Error('PostgreSQL requires DATABASE_URL starting with postgres:// or postgresql://');
  }
  return url;
}
