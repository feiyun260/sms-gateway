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
