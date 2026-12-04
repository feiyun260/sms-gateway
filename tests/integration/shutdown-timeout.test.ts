import assert from 'node:assert/strict';
import test from 'node:test';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';

test('shutdown drain timeout reports INCOMPLETE_DRAIN without force-killing the in-flight process',{timeout:55000},async t=>{
 const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 const vendor=createServer(async(_req,res)=>{started.resolve();await release.promise;res.end('{"code":0,"data":[{"msgId":"drain-item-1","phone":"13800138000","status":"DELIVRD"}]}');});
 vendor.listen(0,'127.0.0.1');await once(vendor,'listening');t.after(()=>{release.resolve();vendor.closeAllConnections();vendor.close();});
 const reservation=createServer();reservation.listen(0,'127.0.0.1');await once(reservation,'listening');const port=(reservation.address() as AddressInfo).port;await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const dir=await mkdtemp(join(tmpdir(),'gateway-timeout-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 const stderr=join(dir,'stderr.log'),path=join(dir,'fixture.db'),password=randomUUID();
 const child=spawn(process.execPath,['src/server.ts'],{env:{PATH:process.env.PATH,NODE_ENV:'test',HOST:'127.0.0.1',PORT:String(port),STORAGE_DRIVER:'sqlite',SQLITE_PATH:path,PROVIDER_TIMEOUT_MS:'60000',IT1688_USERNAME:'fixture-user',IT1688_PASSWORD:randomUUID(),IT1688_BASE_URL:`http://127.0.0.1:${(vendor.address() as AddressInfo).port}`,ADMIN_PASSWORD:password,ADMIN_SESSION_SECRET:randomUUID()},stdio:['ignore','ignore', 'pipe']});
 const file=(await import('node:fs')).createWriteStream(stderr);child.stderr.pipe(file);
 t.after(()=>{if(child.exitCode===null)child.kill('SIGKILL');});const exit=once(child,'exit'),base=`http://127.0.0.1:${port}`;
 for(let i=0;i<100;i++){if((await fetch(base+'/healthz').catch(()=>undefined))?.ok)break;await delay(50);}
 const login=await fetch(base+'/api/admin/auth/login',{method:'POST',headers:{'content-type':'application/json',Origin:`http://127.0.0.1:${port}`},body:JSON.stringify({username:'admin',password})});assert.equal(login.status,200);const cookie=login.headers.get('set-cookie')!.split(';')[0];
 const post=(route:string,body:object)=>fetch(base+'/api/admin/'+route,{method:'POST',headers:{'content-type':'application/json',Origin:`http://127.0.0.1:${port}`,Cookie:cookie},body:JSON.stringify(body)});
 assert.equal((await post('providers/it1688/pull-control',{enabled:true})).status,200);const pull=post('providers/it1688/pull-reports',{});await started.promise;child.kill('SIGTERM');
 await delay(36500);assert.equal(child.exitCode,null,'drain deadline must not force process termination');
 await new Promise<void>(resolve=>file.end(resolve));
 const log=await readFile(stderr,'utf8');assert.match(log,/INCOMPLETE_DRAIN/);release.resolve();assert.equal((await pull).status,200);assert.deepEqual(await exit,[1,null]);
 const db=new DatabaseSync(path,{readOnly:true});
 try{
  const integrity=db.prepare('PRAGMA integrity_check').get() as {integrity_check:string};
  assert.equal(integrity.integrity_check,'ok');
  const persisted=db.prepare('SELECT provider_request_id, match_status FROM delivery_report_inbox').all() as {provider_request_id:string;match_status:string}[];
  assert.deepEqual(persisted.map((row) => ({ ...row })),[{provider_request_id:'drain-item-1',match_status:'unmatched'}]);
 }finally{db.close();}
});
