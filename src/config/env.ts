import { z } from 'zod';

const booleanFromEnv = z.stringbool({
  truthy: ['true', '1'],
  falsy: ['false', '0'],
  case: 'sensitive',
});

export const providerNames = [
  'mock',
  'it1688',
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

const placeholders = new Set([
  'change_me',
  'change_me_in_production',
  'replace_me',
  'admin',
  '123456',
  'password',
  'replace_me_with_a_long_random_secret_value',
]);

export function isPlaceholder(value: string): boolean {
  return placeholders.has(value.trim().toLowerCase());
}

const positiveInteger = z.coerce.number().int().positive();
const optionalValue = z.string().trim().transform((value) => value || undefined).optional();
const awsSmsType = z.preprocess(
  (value) => typeof value === 'string' ? value.trim() || undefined : value,
  z.enum(['Transactional', 'Promotional']).optional(),
);
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: positiveInteger.max(65535).default(3000),
  LOG_LEVEL: z.string().default('info'),
  TRUST_PROXY: booleanFromEnv.default(false),
  PROXY_SHARED_SECRET: optionalValue,
  LEGACY_V1_COMPAT_APP_IDS: z.string().default('').transform((value) => [...new Set(value.split(',').map(id => id.trim()).filter(Boolean))]),
  DELIVERY_PULL_INTERVAL_MS: positiveInteger.min(30000).default(60000),
  IT1688_BASE_URL: z.url({ protocol: /^https?$/ }).default('https://send.it1688.com.cn:8443/sms'),
  IT1688_USERNAME: optionalValue,
  IT1688_PASSWORD: optionalValue,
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
  DELIVERY_WEBHOOK_SECRET: optionalValue,
  PROVIDER_TIMEOUT_MS: positiveInteger.default(10000),
  ALIYUN_ACCESS_KEY_ID: optionalValue,
  ALIYUN_ACCESS_KEY_SECRET: optionalValue,
  ALIYUN_SIGN_NAME: optionalValue,
  ALIYUN_ENDPOINT: optionalValue,
  TENCENT_SECRET_ID: optionalValue,
  TENCENT_SECRET_KEY: optionalValue,
  TENCENT_SMS_SDK_APP_ID: optionalValue,
  TENCENT_SIGN_NAME: optionalValue,
  TENCENT_REGION: optionalValue,
  TENCENT_ENDPOINT: optionalValue,
  HUAWEI_APP_KEY: optionalValue,
  HUAWEI_APP_SECRET: optionalValue,
  HUAWEI_SENDER: optionalValue,
  HUAWEI_SIGNATURE: optionalValue,
  HUAWEI_ENDPOINT: optionalValue,
  HUAWEI_STATUS_CALLBACK: optionalValue,
  YUNPIAN_API_KEY: optionalValue,
  YUNPIAN_ENDPOINT: optionalValue,
  CHUANGLAN_ACCOUNT: optionalValue,
  CHUANGLAN_PASSWORD: optionalValue,
  CHUANGLAN_ENDPOINT: optionalValue,
  TWILIO_ACCOUNT_SID: optionalValue,
  TWILIO_AUTH_TOKEN: optionalValue,
  TWILIO_FROM: optionalValue,
  TWILIO_MESSAGING_SERVICE_SID: optionalValue,
  TWILIO_WEBHOOK_URL: optionalValue,
  TWILIO_ENDPOINT: optionalValue,
  AWS_SNS_REGION: optionalValue,
  AWS_SNS_ACCESS_KEY_ID: optionalValue,
  AWS_SNS_SECRET_ACCESS_KEY: optionalValue,
  AWS_SNS_SESSION_TOKEN: optionalValue,
  AWS_SNS_SENDER_ID: optionalValue,
  AWS_SNS_SMS_TYPE: awsSmsType,
  AWS_SNS_ENDPOINT: optionalValue,
  VONAGE_API_KEY: optionalValue,
  VONAGE_API_SECRET: optionalValue,
  VONAGE_FROM: optionalValue,
  VONAGE_ENDPOINT: optionalValue,
  WEBHOOK_CONFIG_JSON: optionalValue,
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
