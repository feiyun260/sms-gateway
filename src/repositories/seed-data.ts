import type { CreateInput, CreatePartnerInput, Template } from './types.ts';

export const seedData = {
  partners: [
    {
      appId: 'demo-app',
      appName: 'Demo App',
      appSecret: 'demo-secret-replace-in-prod',
      defaultProvider: 'mock',
      status: 1,
      remark: 'Open source example',
      allowlistIps: ['127.0.0.1', '::1'],
    },
  ],
  templates: [
    {
      templateCode: 'LOGIN_CODE',
      templateName: 'Login Code',
      contentPattern: 'Your verification code is {{code}}',
      signName: 'YourApp',
      signatureMode: 'keep',
      providerName: null,
      providerTemplateId: null,
      varsSchema: { code: { type: 'string' } },
      status: 1,
    },
    {
      templateCode: 'ORDER_NOTICE',
      templateName: 'Order Notice',
      contentPattern: 'Your order {{order}} is ready',
      signName: 'YourApp',
      signatureMode: 'keep',
      providerName: null,
      providerTemplateId: null,
      varsSchema: { order: { type: 'string' } },
      status: 1,
    },
  ],
} satisfies {
  partners: CreatePartnerInput[];
  templates: CreateInput<Template>[];
};
