import assert from 'node:assert/strict';
import test from 'node:test';
import { loadEnv } from '../../src/config/env.ts';
import { createMemoryRepositories } from '../../src/repositories/memory/index.ts';
import { ProviderRegistry } from '../../src/providers/registry.ts';
import { MockSmsProvider } from '../../src/providers/mock/adapter.ts';
import { DeliveryReportService } from '../../src/services/delivery-report-service.ts';
import { DeliveryPullCoordinator } from '../../src/services/delivery-pull-coordinator.ts';

test('admin interval changes take effect on the fixed 30-second scheduler cadence', () => {
 const env=loadEnv({NODE_ENV:'test',DELIVERY_PULL_INTERVAL_MS:'60000'});
 const coordinator=new DeliveryPullCoordinator(new ProviderRegistry().register(new MockSmsProvider()),new DeliveryReportService(createMemoryRepositories(),new ProviderRegistry().register(new MockSmsProvider())),createMemoryRepositories().pullStateRepository,env.DELIVERY_PULL_INTERVAL_MS);
 const old=globalThis.setInterval;
 let delay:number|undefined;
 globalThis.setInterval=((_callback:TimerHandler,ms?:number)=>{delay=ms;return {unref(){}} as unknown as ReturnType<typeof setInterval>;}) as unknown as typeof setInterval;
 try { coordinator.start(); assert.equal(delay,30000); }
 finally { globalThis.setInterval=old; coordinator.stop(); }
});

test('raw IT1688 429 response without explicit temporary-rejection evidence is unknown', async()=>{
 const provider=await import('../../src/providers/it1688/adapter.ts').then(m=>new m.It1688SmsProvider({username:'fixture',password:'fixture',baseUrl:'https://example.invalid',clock:()=>1,fetchImpl:async()=>Response.json({code:999,message:'busy'}, {status:429})}));
 const result=await provider.submit({requestId:'r',appId:'a',templateCode:'t',mobile:'13800138000',vars:{},content:'fixture',signName:null,providerTemplateId:null});
 assert.equal(result.accepted,false);if(!result.accepted){assert.equal(result.failure.code,'PROVIDER_UNKNOWN');assert.equal(result.failure.action,'WAIT_AND_QUERY');assert.equal(result.failure.retryable,false);}
});

test('IT1688 abort and timeout failures are named without retry permission', async()=>{
 for(const name of ['AbortError','TimeoutError']) {
 const provider=await import('../../src/providers/it1688/adapter.ts').then(m=>new m.It1688SmsProvider({username:'fixture',password:'fixture',baseUrl:'https://example.invalid',clock:()=>1,fetchImpl:async()=>{throw new DOMException('',name);}}));
 const result=await provider.submit({requestId:'r',appId:'a',templateCode:'t',mobile:'13800138000',vars:{},content:'fixture',signName:null,providerTemplateId:null});
 assert.equal(result.accepted,false);if(!result.accepted){assert.equal(result.failure.code,'PROVIDER_TIMEOUT');assert.equal(result.failure.failureClass,'provider_unknown');assert.equal(result.failure.retryable,false);}
 }
});

test('inbox rawSummary strips nested objects and non-scalar values even under allowed keys', async () => {
 const { createSqliteRepositories } = await import('../../src/repositories/drizzle/sqlite.ts');
 const { DatabaseSync } = await import('node:sqlite');
 const { mkdtemp, rm } = await import('node:fs/promises');
 const { join } = await import('node:path');
 const { tmpdir } = await import('node:os');
 const dir = await mkdtemp(join(tmpdir(), 'gateway-summary-'));
 const path = join(dir, 'summary.db');
 try {
  const storage = await createSqliteRepositories({ path, seed: false });
  const registry = new ProviderRegistry().register(new MockSmsProvider());
  const service = new DeliveryReportService(storage.repositories, registry);
  await service.receive('mock', [{
   providerRequestId: 'req-summary-1',
   phoneRaw: '13800138000',
   deliveryStatus: 'delivered',
   receiveTime: null,
   smsCount: 1,
   diffStatus: ['DELIVRD'],
   rawSummary: { status: { leaked: 'secret-object' }, time: { nested: true }, count: 'not-a-number', extra: 'drop' },
   parseStatus: 'parsed',
  }]);
  await storage.close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
   const row = db.prepare('SELECT raw_summary FROM delivery_report_inbox').get() as { raw_summary: string };
   const parsed = JSON.parse(row.raw_summary);
   assert.deepEqual(parsed, { status: null, diffStatus: ['DELIVRD'], time: null, count: null });
  } finally { db.close(); }
 } finally { await rm(dir, { recursive: true, force: true }); }
});

test('production TRUST_PROXY fails closed with 403 even when PROXY_SHARED_SECRET is unset', async () => {
 const { createApp } = await import('../../src/app.ts');
 const env = loadEnv({
  NODE_ENV: 'production',
  TRUST_PROXY: 'true',
  STORAGE_DRIVER: 'memory',
  SMS_PROVIDER: 'it1688',
  IT1688_USERNAME: 'fixture-user',
  IT1688_PASSWORD: 'fixture-password',
  ADMIN_PASSWORD: 'StrongPassword123',
  ADMIN_SESSION_SECRET: 'abcdefghijklmnopqrstuvwxyz123456',
 });
 const app = createApp({ env, repositories: createMemoryRepositories({ seed: true }) });
 const res = await app.fetch(new Request('http://localhost/api/v1/messages/send', { method: 'POST', body: '{}' }), {
  incoming: { socket: { remoteAddress: '127.0.0.1' }, headers: {} },
 });
 assert.equal(res.status, 403);
});

test('out-of-range smsCount exceeding 32-bit integer is clamped safely in IT1688 and inbox receive', async () => {
 const { It1688SmsProvider } = await import('../../src/providers/it1688/adapter.ts');
 const provider = new It1688SmsProvider({
  username: 'fixture',
  password: 'fixture',
  baseUrl: 'https://example.invalid',
  clock: () => 1,
  fetchImpl: async () => new Response('{"code":0,"data":[{"msgId":"m-overflow","phone":"13800138000","status":"DELIVRD","smsCount":3000000000}]}'),
 });
 const pulled = await provider.pullRawDeliveryReports();
 assert.equal(pulled[0].smsCount, 1);

 const { createSqliteRepositories } = await import('../../src/repositories/drizzle/sqlite.ts');
 const { DatabaseSync } = await import('node:sqlite');
 const { mkdtemp, rm } = await import('node:fs/promises');
 const { join } = await import('node:path');
 const { tmpdir } = await import('node:os');
 const dir = await mkdtemp(join(tmpdir(), 'gateway-smscount-'));
 const path = join(dir, 'count.db');
 try {
  const storage = await createSqliteRepositories({ path, seed: false });
  const registry = new ProviderRegistry().register(new MockSmsProvider());
  const service = new DeliveryReportService(storage.repositories, registry);
  await service.receive('mock', [{
   providerRequestId: 'req-overflow-1',
   phoneRaw: '13800138000',
   deliveryStatus: 'delivered',
   receiveTime: null,
   smsCount: 3_000_000_000,
   diffStatus: [],
   rawSummary: { status: 'DELIVRD' },
   parseStatus: 'parsed',
  }]);
  await storage.close();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
   const row = db.prepare('SELECT sms_count FROM delivery_report_inbox').get() as { sms_count: number };
   assert.equal(row.sms_count, 1);
  } finally { db.close(); }
 } finally { await rm(dir, { recursive: true, force: true }); }
});
