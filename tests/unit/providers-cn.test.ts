import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AliyunSmsProvider, signAliyunRequest } from '../../src/providers/aliyun/adapter.ts';
import { ChuanglanSmsProvider } from '../../src/providers/chuanglan/adapter.ts';
import { HuaweiSmsProvider, createHuaweiWsseHeader } from '../../src/providers/huawei/adapter.ts';
import { TencentSmsProvider, signTencentRequest } from '../../src/providers/tencent/adapter.ts';
import type { ProviderSubmitInput, ProviderWebhookInput, SmsProvider } from '../../src/providers/types.ts';
import { YunpianSmsProvider } from '../../src/providers/yunpian/adapter.ts';

const instant = '2025-01-01T00:00:00Z';
const clock = () => Date.parse(instant);
const secret = 'test-secret';
const input: ProviderSubmitInput = {
  requestId: 'test-request',
  appId: 'test-app',
  templateCode: 'test-template-code',
  providerTemplateId: 'test-template-id',
  mobile: '13800138000',
  vars: { name: '测试', count: 2 },
  content: '【测试签名】测试 2',
  signName: null,
};

function stub(body: unknown, inspect?: (url: string, init: RequestInit) => void, status = 200): typeof fetch {
  return async (request, init) => {
    assert.ok(init);
    inspect?.(String(request), init);
    return Response.json(body, { status });
  };
}

const aliyun = (fetchImpl: typeof fetch, timeoutMs?: number) => new AliyunSmsProvider({
  accessKeyId: 'test-key-id', accessKeySecret: secret, defaultSignName: '测试签名', fetchImpl, clock, timeoutMs,
});
const tencent = (fetchImpl: typeof fetch) => new TencentSmsProvider({
  secretId: 'test-key-id', secretKey: secret, smsSdkAppId: 'test-sdk-app', region: 'ap-guangzhou',
  defaultSignName: '测试签名', templateParamOrder: ['count', 'name'], fetchImpl, clock,
});
const huawei = (fetchImpl: typeof fetch) => new HuaweiSmsProvider({
  appKey: 'test-key-id', appSecret: secret, sender: 'test-sender', endpoint: 'https://huawei.example.test/sms/batchSendSms/v1',
  statusCallback: 'https://gateway.example.test/huawei', fetchImpl, clock,
});
const yunpian = (fetchImpl: typeof fetch) => new YunpianSmsProvider({ apiKey: secret, fetchImpl, clock });
const chuanglan = (fetchImpl: typeof fetch) => new ChuanglanSmsProvider({
  account: 'test-account', password: secret, fetchImpl, clock,
});

async function failure(provider: SmsProvider, failureClass: string, scope?: string, code?: string) {
  const result = await provider.submit(input);
  assert.equal(result.accepted, false);
  assert.equal(result.failure.failureClass, failureClass);
  assert.equal(result.failure.scope, scope);
  if (code) {
    assert.equal(result.failure.code, code);
  }
}

function webhook(body: unknown): ProviderWebhookInput {
  return { body, rawBody: JSON.stringify(body), headers: {} };
}

async function delivered(provider: SmsProvider, body: unknown, count = 1) {
  const reports = await provider.parseDeliveryWebhook?.(webhook(body));
  assert.equal(reports?.length, 1);
  assert.equal(reports[0]?.providerRequestId, 'test-id');
  assert.equal(reports[0]?.phone, input.mobile);
  assert.equal(reports[0]?.deliveryStatus, 'delivered');
  assert.equal(reports[0]?.receiveTime?.getTime(), clock());
  assert.equal(reports[0]?.smsCount, count);
}

function auditIsRedacted(payload: Record<string, unknown>) {
  const audit = JSON.stringify(payload);
  assert.doesNotMatch(audit, /test-secret|test-key-id|test-account|password|apikey|13800138000/iu);
}

test('阿里云签名规范化重复查询项和空请求体', () => {
  const result = signAliyunRequest({
    url: new URL('https://dysmsapi.aliyuncs.com/?Z=*&Name=a%2Bb&Name=a+b'),
    accessKeyId: 'test-key-id', accessKeySecret: secret, date: instant, nonce: 'test-nonce',
  });
  assert.match(result.canonicalRequest, /^POST\n\/\nName=a%20b&Name=a%2Bb&Z=%2A\nhost:dysmsapi\.aliyuncs\.com\n/u);
  assert.equal(result.signature, 'b3df51edebdc45d3da95fd50381e4b2ca7e48d38fedaaf320b5dee115a997e56');
});

test('阿里云提交签名请求并记录脱敏审计', async () => {
  let inspected = false;
  const result = await aliyun(stub({ Code: 'OK', BizId: 'test-id' }, (url, init) => {
    const query = new URL(url).searchParams;
    assert.equal(query.get('PhoneNumbers'), input.mobile);
    assert.equal(query.get('SignName'), '测试签名');
    assert.equal(query.get('TemplateCode'), input.providerTemplateId);
    assert.deepEqual(JSON.parse(query.get('TemplateParam') ?? ''), input.vars);
    const headers = new Headers(init.headers);
    assert.equal(init.method, 'POST');
    assert.equal(headers.get('x-acs-action'), 'SendSms');
    assert.equal(headers.get('x-acs-version'), '2017-05-25');
    assert.equal(headers.get('x-acs-date'), instant);
    assert.ok(headers.get('x-acs-signature-nonce'));
    assert.match(headers.get('Authorization') ?? '', /^ACS3-HMAC-SHA256 Credential=test-key-id,/u);
    inspected = true;
  })).submit(input);
  assert.ok(inspected);
  assert.equal(result.accepted, true);
  assert.equal(result.providerRequestId, 'test-id');
  auditIsRedacted(result.submitPayload);
});

test('阿里云按限流、余额、鉴权和模板分类', async () => {
  for (const code of ['isv.BUSINESS_LIMIT_CONTROL', 'Throttling']) {
    await failure(aliyun(stub({ Code: code })), 'provider_transient');
  }
  for (const code of ['isv.AMOUNT_NOT_ENOUGH', 'InvalidAccessKeyId.NotFound']) {
    await failure(aliyun(stub({ Code: code })), 'provider_permanent', 'provider');
  }
  for (const code of ['isv.SMS_TEMPLATE_ILLEGAL', 'isv.TEMPLATE_MISSING_PARAMETERS']) {
    await failure(aliyun(stub({ Code: code })), 'provider_permanent', 'template');
  }
});

test('短信提交超时中止请求且没有重试', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async (_url, init) => {
    calls++;
    assert.ok(init?.signal);
    const signal = init.signal;
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  await failure(aliyun(fetchImpl, 5), 'provider_transient', undefined, 'PROVIDER_TIMEOUT');
  assert.equal(calls, 1);
});

test('阿里云解析对象或数组回执及中国时间', async () => {
  const report = {
    biz_id: 'test-id', phone_number: input.mobile, success: true,
    report_time: '2025-01-01 08:00:00', err_code: 'DELIVRD', sms_size: '2',
  };
  const provider = aliyun(stub(null));
  await delivered(provider, report, 2);
  await delivered(provider, [report], 2);
});

test('腾讯云 TC3 确定性签名', () => {
  const result = signTencentRequest({
    url: new URL('https://sms.tencentcloudapi.com/'), body: '{}',
    secretId: 'test-key-id', secretKey: secret, timestamp: clock() / 1000,
  });
  assert.match(result.canonicalRequest, /\nx-tc-action:sendsms\n/u);
  assert.equal(result.signature, 'a003e2b0fa01f8eb99a79d47a4e4c2ffd0b51d254d017d3349b04e5a1291431d');
});

test('腾讯云按配置排列模板参数并规范大陆号，国际号透传', async () => {
  const international = '+1' + '4155550100';
  for (const [mobile, expected] of [[input.mobile, `+86${input.mobile}`], [international, international]] as const) {
    let inspected = false;
    const result = await tencent(stub({ Response: { SendStatusSet: [{ Code: 'Ok', SerialNo: 'test-id' }] } }, (_url, init) => {
      assert.deepEqual(JSON.parse(String(init.body)), {
        SmsSdkAppId: 'test-sdk-app', SignName: '测试签名', TemplateId: input.providerTemplateId,
        PhoneNumberSet: [expected], TemplateParamSet: ['2', '测试'],
      });
      const headers = new Headers(init.headers);
      assert.equal(headers.get('X-TC-Region'), 'ap-guangzhou');
      assert.equal(headers.get('X-TC-Version'), '2021-01-11');
      assert.equal(headers.get('X-TC-Timestamp'), String(clock() / 1000));
      inspected = true;
    })).submit({ ...input, mobile });
    assert.ok(inspected);
    assert.equal(result.accepted, true);
    assert.equal(result.providerRequestId, 'test-id');
    auditIsRedacted(result.submitPayload);
  }
});

test('腾讯云区分接口层错误与号码状态错误', async () => {
  await failure(tencent(stub({ Response: { Error: { Code: 'AuthFailure.SignatureFailure' } } })), 'provider_permanent', 'provider');
  await failure(tencent(stub({ Response: { Error: { Code: 'RequestLimitExceeded' } } })), 'provider_transient');
  for (const [code, scope] of [
    ['FailedOperation.InsufficientBalanceInSmsPackage', 'provider'],
    ['FailedOperation.TemplateIncorrectOrUnapproved', 'template'],
  ]) {
    await failure(tencent(stub({ Response: { SendStatusSet: [{ Code: code }] } })), 'provider_permanent', scope);
  }
});

test('腾讯云解析数组回执与秒级时间', async () => {
  await delivered(tencent(stub(null)), [{
    sid: 'test-id', mobile: `+86${input.mobile}`, report_status: 'SUCCESS', user_receive_time: clock() / 1000, errmsg: 'OK',
  }]);
});

test('华为云 WSSE PasswordDigest 确定性校验', () => {
  assert.equal(createHuaweiWsseHeader('test-key-id', secret, 'test-nonce', instant),
    'UsernameToken Username="test-key-id",PasswordDigest="SKJz/tnIHb+afHxcJAHg+CYhIuHaOd0xAVwYMln/Ckw=",Nonce="test-nonce",Created="2025-01-01T00:00:00Z"');
});

test('华为云表单提交与二级成功码', async () => {
  let inspected = false;
  const result = await huawei(stub({ code: '000000', result: [{ status: '000000', smsMsgId: 'test-id' }] }, (url, init) => {
    assert.equal(url, 'https://huawei.example.test/sms/batchSendSms/v1');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'WSSE realm="SDP",profile="UsernameToken",type="Appkey"');
    assert.match(headers.get('X-WSSE') ?? '', /^UsernameToken Username="test-key-id",PasswordDigest="/u);
    assert.equal(headers.get('Content-Type'), 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init.body))), {
      from: 'test-sender', to: `+86${input.mobile}`, templateId: 'test-template-id',
      templateParas: '["测试","2"]', signature: '测试签名', statusCallback: 'https://gateway.example.test/huawei',
    });
    inspected = true;
  })).submit({ ...input, signName: '测试签名' });
  assert.ok(inspected);
  assert.equal(result.accepted, true);
  assert.equal(result.providerRequestId, 'test-id');
  auditIsRedacted(result.submitPayload);
});

test('华为云按顶层与明细错误码分类', async () => {
  await failure(huawei(stub({ code: 'E000101' })), 'provider_permanent', 'provider');
  await failure(huawei(stub({ code: '000000', result: [{ status: 'E000510' }] })), 'provider_permanent', 'template');
  await failure(huawei(stub({ code: 'E000001' })), 'provider_transient');
});

test('华为云解析回执', async () => {
  await delivered(huawei(stub(null)), {
    smsMsgId: 'test-id', to: `+86${input.mobile}`, status: 'DELIVRD', updateTime: instant, total: 2,
  }, 2);
});

test('云片表单提交且审计不含 apikey，保留长数字短信 ID', async () => {
  let inspected = false;
  const result = await yunpian(async (url, init) => {
    assert.equal(String(url), 'https://sms.yunpian.com/v2/sms/single_send.json');
    assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init?.body))), {
      apikey: secret, mobile: input.mobile, text: input.content, uid: input.requestId,
    });
    inspected = true;
    return new Response('{"code":0,"sid":9007199254740993}');
  }).submit(input);
  assert.ok(inspected);
  assert.equal(result.accepted, true);
  assert.equal(result.providerRequestId, '9007199254740993');
  auditIsRedacted(result.submitPayload);
});

test('云片频控、余额和模板分类', async () => {
  for (const code of [8, 9, 17, 22, 33]) {
    await failure(yunpian(stub({ code })), 'provider_transient');
  }
  for (const code of [1, 2, 3]) {
    await failure(yunpian(stub({ code })), 'provider_permanent', 'provider');
  }
  for (const code of [5, 7]) {
    await failure(yunpian(stub({ code })), 'provider_permanent', 'template');
  }
});

test('云片解析数组、表单对象、URL 编码回执及长数字 ID', async () => {
  const body = [{ sid: 'test-id', mobile: input.mobile, report_status: 'SUCCESS', user_receive_time: instant, error_msg: '' }];
  const provider = yunpian(stub(null));
  const json = JSON.stringify(body);
  for (const payload of [body, { sms_status: json }, { sms_status: encodeURIComponent(json) }, new URLSearchParams({ sms_status: json }).toString()]) {
    await delivered(provider, payload);
  }
  const longId = json.replace('"test-id"', '9007199254740993');
  const reports = await provider.parseDeliveryWebhook(webhook({ sms_status: longId }));
  assert.equal(reports[0]?.providerRequestId, '9007199254740993');
});

test('创蓝提交 JSON 且审计不含账号密码', async () => {
  let inspected = false;
  const result = await chuanglan(stub({ code: '0', msgId: 'test-id' }, (url, init) => {
    assert.equal(url, 'https://smssh1.253.com/msg/v1/send/json');
    assert.deepEqual(JSON.parse(String(init.body)), {
      account: 'test-account', password: secret, phone: input.mobile, msg: input.content, report: 'true', uid: input.requestId,
    });
    inspected = true;
  })).submit(input);
  assert.ok(inspected);
  assert.equal(result.accepted, true);
  assert.equal(result.providerRequestId, 'test-id');
  auditIsRedacted(result.submitPayload);
});

test('创蓝按账号、余额、模板、限流错误分类', async () => {
  for (const code of ['101', '102', '103', '104', '108', '110', '111', '123']) {
    await failure(chuanglan(stub({ code })), 'provider_permanent', 'provider');
  }
  for (const code of ['106', '114', '125']) {
    await failure(chuanglan(stub({ code })), 'provider_permanent', 'template');
  }
  for (const code of ['107', '113', '120']) {
    await failure(chuanglan(stub({ code })), 'provider_transient');
  }
});

test('创蓝解析送达和失败的回执', async () => {
  const provider = chuanglan(stub(null));
  const body = { msgid: 'test-id', mobile: input.mobile, status: 'DELIVRD', reportTime: '2501010800', statusDesc: 'OK' };
  await delivered(provider, body);
  const reports = await provider.parseDeliveryWebhook(webhook([{ ...body, status: 'UNDELIV', statusDesc: 'FAILED' }]));
  assert.equal(reports[0]?.deliveryStatus, 'failed');
});

test('五家都将 HTTP 429 和 5xx 视为暂时故障，避免泄露代理回显', async () => {
  for (const provider of [aliyun, tencent, huawei, yunpian, chuanglan]) {
    for (const status of [429, 503]) {
      await failure(provider(async () => new Response('<html>Proxy error</html>', { status })), 'provider_transient');
    }
    const result = await provider(stub({ code: secret, message: secret, echoed: secret })).submit(input);
    assert.doesNotMatch(JSON.stringify(result), /test-secret/u);
  }
});

test('无业务流水号时不误报发送成功，回执缺字段时跳过', async () => {
  for (const provider of [
    aliyun(stub({ Code: 'OK' })), tencent(stub({ Response: { SendStatusSet: [{ Code: 'Ok' }] } })),
    huawei(stub({ code: '000000', result: [{ status: '000000' }] })), yunpian(stub({ code: 0 })), chuanglan(stub({ code: '0' })),
  ]) {
    const result = await provider.submit(input);
    assert.equal(result.accepted, false);
    assert.equal(result.providerRequestId, null);
    assert.deepEqual(await provider.parseDeliveryWebhook?.(webhook([null, { status: 'DELIVRD' }])), []);
  }
});
