import { z } from 'zod';
import type { AppEnv } from '../config/env.ts';
import { providerNames } from '../config/env.ts';
import { assertProviderEndpointSafety, providerEnvValue } from '../config/provider-env.ts';
import { AliyunSmsProvider } from './aliyun/adapter.ts';
import { AwsSnsSmsProvider } from './aws-sns/adapter.ts';
import { ChuanglanSmsProvider } from './chuanglan/adapter.ts';
import { It1688SmsProvider } from './it1688/adapter.ts';
import { HuaweiSmsProvider } from './huawei/adapter.ts';
import { MockSmsProvider } from './mock/adapter.ts';
import { ProviderRegistry } from './registry.ts';
import { TencentSmsProvider } from './tencent/adapter.ts';
import { TwilioSmsProvider } from './twilio/adapter.ts';
import type { SmsProvider } from './types.ts';
import { VonageSmsProvider } from './vonage/adapter.ts';
import { WebhookSmsProvider } from './webhook/adapter.ts';
import type { WebhookProviderConfig } from './webhook/adapter.ts';
import { YunpianSmsProvider } from './yunpian/adapter.ts';

interface FactoryOptions {
  includeMock?: boolean;
  clock?: () => number;
}

type Channel = Exclude<AppEnv['SMS_PROVIDER'], 'mock'>;
type StringEnvKey = {
  [Key in keyof AppEnv]-?: AppEnv[Key] extends string | undefined ? Key : never;
}[keyof AppEnv];

const httpUrl = z.url({ protocol: /^https?$/ });
const webhookConfigSchema = z.strictObject({
  url: httpUrl,
  endpoint: httpUrl.optional(),
  method: z.enum(['POST', 'GET']).optional(),
  contentType: z.enum(['json', 'form']).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  bodyTemplate: z.record(z.string(), z.unknown()),
  secretFields: z.array(z.string()).optional(),
  supportsInternational: z.boolean().optional(),
  timeoutMs: z.number().int().positive().optional(),
  responseMapping: z.strictObject({
    successPath: z.string().optional(),
    successValues: z.array(z.union([z.string(), z.number(), z.boolean()])).optional(),
    requestIdPath: z.string().optional(),
    errorCodePath: z.string().optional(),
    errorMessagePath: z.string().optional(),
    permanentErrorCodes: z.array(z.string()).optional(),
    transientErrorCodes: z.array(z.string()).optional(),
  }).optional(),
  webhookMapping: z.strictObject({
    providerRequestIdPath: z.string().optional(),
    phonePath: z.string().optional(),
    statusPath: z.string().optional(),
    receiveTimePath: z.string().optional(),
    smsCountPath: z.string().optional(),
  }).optional(),
});

class ProviderConfigError extends Error {
  constructor(provider: string, problem: string) {
    super(`SMS_PROVIDER configuration for ${provider}: ${problem}`);
  }
}

function parseWebhookConfig(raw: string): WebhookProviderConfig | undefined {
  try {
    const input: unknown = JSON.parse(raw);
    const config = webhookConfigSchema.safeParse(input);
    return config.success ? config.data : undefined;
  } catch {
    return undefined;
  }
}

function prepareProvider(env: AppEnv, channel: Channel, clock?: () => number): () => SmsProvider {
  assertProviderEndpointSafety(env);
  const http = { timeoutMs: env.PROVIDER_TIMEOUT_MS, clock };
  const value = (key: StringEnvKey) => {
    return providerEnvValue(env, key);
  };
  const required = <Key extends StringEnvKey>(...keys: Key[]): Record<Key, string> => {
    const values: Partial<Record<Key, string>> = {};
    const missing = [];
    for (const key of keys) {
      const configured = value(key);
      if (configured === undefined) missing.push(key);
      else values[key] = configured;
    }
    if (missing.length) {
      throw new ProviderConfigError(channel, `missing or unsafe ${missing.join(', ')}`);
    }
    // Every key is populated after the missing-value check.
    return values as Record<Key, string>;
  };

  switch (channel) {
    case 'it1688': {
      const config = required('IT1688_USERNAME', 'IT1688_PASSWORD');
      return () => new It1688SmsProvider({ ...http, username: config.IT1688_USERNAME, password: config.IT1688_PASSWORD, baseUrl: env.IT1688_BASE_URL });
    }
    case 'aliyun': {
      const config = required('ALIYUN_ACCESS_KEY_ID', 'ALIYUN_ACCESS_KEY_SECRET', 'ALIYUN_SIGN_NAME');
      return () => new AliyunSmsProvider({
        ...http,
        accessKeyId: config.ALIYUN_ACCESS_KEY_ID,
        accessKeySecret: config.ALIYUN_ACCESS_KEY_SECRET,
        defaultSignName: config.ALIYUN_SIGN_NAME,
        endpoint: env.ALIYUN_ENDPOINT,
      });
    }
    case 'tencent': {
      const config = required(
        'TENCENT_SECRET_ID', 'TENCENT_SECRET_KEY', 'TENCENT_SMS_SDK_APP_ID', 'TENCENT_REGION',
      );
      return () => new TencentSmsProvider({
        ...http,
        secretId: config.TENCENT_SECRET_ID,
        secretKey: config.TENCENT_SECRET_KEY,
        smsSdkAppId: config.TENCENT_SMS_SDK_APP_ID,
        region: config.TENCENT_REGION,
        defaultSignName: env.TENCENT_SIGN_NAME,
        endpoint: env.TENCENT_ENDPOINT,
      });
    }
    case 'huawei': {
      const config = required('HUAWEI_APP_KEY', 'HUAWEI_APP_SECRET', 'HUAWEI_SENDER', 'HUAWEI_ENDPOINT');
      return () => new HuaweiSmsProvider({
        ...http,
        appKey: config.HUAWEI_APP_KEY,
        appSecret: config.HUAWEI_APP_SECRET,
        sender: config.HUAWEI_SENDER,
        endpoint: config.HUAWEI_ENDPOINT,
        defaultSignName: env.HUAWEI_SIGNATURE,
        statusCallback: env.HUAWEI_STATUS_CALLBACK,
      });
    }
    case 'yunpian': {
      const config = required('YUNPIAN_API_KEY');
      return () => new YunpianSmsProvider({
        ...http,
        apiKey: config.YUNPIAN_API_KEY,
        endpoint: env.YUNPIAN_ENDPOINT,
      });
    }
    case 'chuanglan': {
      const config = required('CHUANGLAN_ACCOUNT', 'CHUANGLAN_PASSWORD');
      return () => new ChuanglanSmsProvider({
        ...http,
        account: config.CHUANGLAN_ACCOUNT,
        password: config.CHUANGLAN_PASSWORD,
        endpoint: env.CHUANGLAN_ENDPOINT,
      });
    }
    case 'twilio': {
      const config = required('TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN');
      const from = value('TWILIO_FROM');
      const messagingServiceSid = value('TWILIO_MESSAGING_SERVICE_SID');
      if (!from && !messagingServiceSid) {
        throw new ProviderConfigError(
          channel, 'missing or unsafe TWILIO_FROM or TWILIO_MESSAGING_SERVICE_SID',
        );
      }
      return () => new TwilioSmsProvider({
        ...http,
        accountSid: config.TWILIO_ACCOUNT_SID,
        authToken: config.TWILIO_AUTH_TOKEN,
        from,
        messagingServiceSid,
        webhookUrl: env.TWILIO_WEBHOOK_URL,
        endpoint: env.TWILIO_ENDPOINT,
      });
    }
    case 'aws-sns': {
      const config = required('AWS_SNS_REGION', 'AWS_SNS_ACCESS_KEY_ID', 'AWS_SNS_SECRET_ACCESS_KEY');
      return () => new AwsSnsSmsProvider({
        ...http,
        region: config.AWS_SNS_REGION,
        accessKeyId: config.AWS_SNS_ACCESS_KEY_ID,
        secretAccessKey: config.AWS_SNS_SECRET_ACCESS_KEY,
        sessionToken: env.AWS_SNS_SESSION_TOKEN,
        senderId: env.AWS_SNS_SENDER_ID,
        smsType: env.AWS_SNS_SMS_TYPE,
        endpoint: env.AWS_SNS_ENDPOINT,
      });
    }
    case 'vonage': {
      const config = required('VONAGE_API_KEY', 'VONAGE_API_SECRET', 'VONAGE_FROM');
      return () => new VonageSmsProvider({
        ...http,
        apiKey: config.VONAGE_API_KEY,
        apiSecret: config.VONAGE_API_SECRET,
        from: config.VONAGE_FROM,
        endpoint: env.VONAGE_ENDPOINT,
      });
    }
    case 'webhook': {
      const { WEBHOOK_CONFIG_JSON } = required('WEBHOOK_CONFIG_JSON');
      const config = parseWebhookConfig(WEBHOOK_CONFIG_JSON);
      if (!config) {
        throw new ProviderConfigError(
          channel, 'invalid WEBHOOK_CONFIG_JSON (expected HTTP(S) url and bodyTemplate)',
        );
      }
      return () => new WebhookSmsProvider({ ...http, ...config });
    }
  }
}

export function assertDefaultProviderConfig(env: AppEnv): void {
  if (env.SMS_PROVIDER !== 'mock') {
    prepareProvider(env, env.SMS_PROVIDER);
  }
}

export function createProviderRegistryFromEnv(env: AppEnv, options: FactoryOptions = {}): ProviderRegistry {
  const registry = new ProviderRegistry();
  if (env.NODE_ENV !== 'production' || options.includeMock) {
    registry.register(new MockSmsProvider({ clock: options.clock }));
  } else if (env.SMS_PROVIDER === 'mock') {
    throw new ProviderConfigError('mock', 'cannot be used as the production default');
  }

  for (const channel of providerNames) {
    if (channel === 'mock') continue;
    let createProvider: () => SmsProvider;
    try {
      createProvider = prepareProvider(env, channel, options.clock);
    } catch (error) {
      if (!(error instanceof ProviderConfigError) || channel === env.SMS_PROVIDER) {
        throw error;
      }
      continue;
    }
    registry.register(createProvider());
  }
  return registry;
}
