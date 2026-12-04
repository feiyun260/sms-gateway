import type { AppEnv } from './env.ts';
import { isPlaceholder } from './env.ts';

export type ProviderEnvKey = {
  [Key in keyof AppEnv]-?: AppEnv[Key] extends string | undefined ? Key : never;
}[keyof AppEnv];

export function assertProviderEndpointSafety(env: AppEnv): void {
  if (env.NODE_ENV !== 'production') {
    return;
  }
  const endpoints: ProviderEnvKey[] = [
    'ALIYUN_ENDPOINT', 'TENCENT_ENDPOINT', 'HUAWEI_ENDPOINT', 'HUAWEI_STATUS_CALLBACK',
    'YUNPIAN_ENDPOINT', 'CHUANGLAN_ENDPOINT', 'TWILIO_ENDPOINT', 'TWILIO_WEBHOOK_URL',
    'AWS_SNS_ENDPOINT', 'VONAGE_ENDPOINT', 'IT1688_BASE_URL',
  ];
  for (const key of endpoints) {
    const value = env[key];
    if (typeof value === 'string' && value && !value.startsWith('https://')) {
      throw new Error(`Production ${key} must use HTTPS`);
    }
  }
  if (env.WEBHOOK_CONFIG_JSON) {
    try {
      const parsed: unknown = JSON.parse(env.WEBHOOK_CONFIG_JSON);
      if (parsed && typeof parsed === 'object') {
        if ('url' in parsed && typeof parsed.url === 'string' && !parsed.url.startsWith('https://')) {
          throw new Error('Production WEBHOOK_CONFIG_JSON url must use HTTPS');
        }
        if ('endpoint' in parsed && typeof parsed.endpoint === 'string' && !parsed.endpoint.startsWith('https://')) {
          throw new Error('Production WEBHOOK_CONFIG_JSON endpoint must use HTTPS');
        }
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('must use HTTPS')) {
        throw error;
      }
    }
  }
}

export function assertRequiredProviderEnv(env: AppEnv): void {
  const requirements: Partial<Record<AppEnv['SMS_PROVIDER'], ProviderEnvKey[]>> = {
    it1688: ['IT1688_USERNAME', 'IT1688_PASSWORD'],
    aliyun: ['ALIYUN_ACCESS_KEY_ID', 'ALIYUN_ACCESS_KEY_SECRET', 'ALIYUN_SIGN_NAME'],
    tencent: ['TENCENT_SECRET_ID', 'TENCENT_SECRET_KEY', 'TENCENT_SMS_SDK_APP_ID', 'TENCENT_REGION'],
    huawei: ['HUAWEI_APP_KEY', 'HUAWEI_APP_SECRET', 'HUAWEI_SENDER', 'HUAWEI_ENDPOINT'],
    yunpian: ['YUNPIAN_API_KEY'],
    chuanglan: ['CHUANGLAN_ACCOUNT', 'CHUANGLAN_PASSWORD'],
    twilio: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'],
    'aws-sns': ['AWS_SNS_REGION', 'AWS_SNS_ACCESS_KEY_ID', 'AWS_SNS_SECRET_ACCESS_KEY'],
    vonage: ['VONAGE_API_KEY', 'VONAGE_API_SECRET', 'VONAGE_FROM'],
    webhook: ['WEBHOOK_CONFIG_JSON'],
  };
  const required = requirements[env.SMS_PROVIDER] ?? [];
  const missing = required.filter((key) => providerEnvValue(env, key) === undefined);
  if (env.SMS_PROVIDER === 'twilio'
    && providerEnvValue(env, 'TWILIO_FROM') === undefined
    && providerEnvValue(env, 'TWILIO_MESSAGING_SERVICE_SID') === undefined) {
    missing.push('TWILIO_FROM');
  }
  if (missing.length > 0) {
    throw new Error(`SMS_PROVIDER configuration for ${env.SMS_PROVIDER}: missing or unsafe ${missing.join(', ')}`);
  }
}

export function providerEnvValue(env: AppEnv, key: ProviderEnvKey): string | undefined {
  const value = env[key];
  if (typeof value !== 'string' || !value.trim()) {
    return undefined;
  }
  if (env.NODE_ENV === 'production' && isPlaceholder(value)) {
    return undefined;
  }
  return value;
}
