import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRepositories } from '../../src/repositories/index.ts';
import { loadEnv } from '../../src/config/env.ts';
import type { InboxInput } from '../../src/repositories/types.ts';
import {DeliveryReportService} from '../../src/services/delivery-report-service.ts';
import {ProviderRegistry} from '../../src/providers/registry.ts';
import {MockSmsProvider} from '../../src/providers/mock/adapter.ts';
const mobile = '13800138000';
for (const driver of ['memory', 'sqlite', ...(process.env.TEST_DATABASE_URL ? ['postgres'] : [])])
  test(`${driver}: batch evidence, replay, stale terminal, ambiguity, and durable cooldown`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'inbox-test-'));
    const path = join(dir, 'fixture.db');
    const env = loadEnv({
      STORAGE_DRIVER: driver,
      SQLITE_PATH: path,
      DATABASE_URL: process.env.TEST_DATABASE_URL,
      SEED_DEMO_DATA: 'true',
    });
    const connection = await createRepositories(env);
    t.after(async () => {
      await connection.close();
      await rm(dir, { recursive: true, force: true });
    });
    const {
      inboxRepository: inbox,
      pullStateRepository: pull,
      requestRepository: requests,
      partnerRepository,
      nonceRepository,
    } = connection.repositories;
    const name = randomUUID();
    const receipt = randomUUID();
    const requestId = randomUUID();
    const initial = {
      providerRequestId: receipt,
      phoneNormalized: '86' + mobile,
      phoneMasked: '138****8000',
      deliveryStatus: 'delivered',
      receiveTime: new Date(1000),
      smsCount: 1,
      matchStatus: 'pending',
      rawSummary: {},
    } satisfies InboxInput;
    const persist = async (items: InboxInput[]) => {
      const id = randomUUID();
      await inbox.persistInboxBatch(id, name, items, new Date());
      return id;
    };
    const batch = await persist([
      { ...initial, phoneNormalized: null, matchStatus: 'invalid_format' },
      initial,
      { ...initial, providerRequestId: null, matchStatus: 'missing_id' },
    ]);
    await assert.rejects(inbox.persistInboxBatch(batch, name, [initial], new Date()));
    assert.deepEqual(await inbox.reconcileInboxItems(batch), ['unmatched']);
    const partner = await partnerRepository.findByAppId('demo-app');
    const request = {
      requestId,
      partnerId: partner!.id,
      appId: 'demo-app',
      templateCode: 'LOGIN_CODE',
      mobile,
      mobileMasked: 'masked',
      varsJson: {},
      renderedContent: null,
      status: 'accepted' as const,
      providerName: name,
      providerRequestId: receipt,
      requestHash: null,
      sourceIp: null,
      errorCode: null,
      errorMessage: null,
      acceptedAt: null,
    };
    await requests.create(request);
    assert.deepEqual(await inbox.reconcileInboxItems(batch), ['matched']);
    const zeroBatchA=await persist([{...initial,receiveTime:new Date(1100)}]);
    const zeroBatchB=await persist([{...initial,receiveTime:new Date(1050)}]);
    const zeroOutcomes=await Promise.all([inbox.reconcileInboxItems(zeroBatchA),inbox.reconcileInboxItems(zeroBatchB)]);
    assert.deepEqual(zeroOutcomes.flat().sort(),['ignored_stale','matched']);
    assert.ok(!zeroOutcomes.flat().includes('pending'));
    const next = await persist([
      { ...initial, deliveryStatus: 'pending' },
      { ...initial, receiveTime: new Date(999) },
      { ...initial, deliveryStatus: 'failed' },
      { ...initial, receiveTime: new Date(1200) },
    ]);
    assert.deepEqual(await inbox.reconcileInboxItems(next), [
      'ignored_stale',
      'ignored_stale',
      'conflict',
      'matched',
    ]);
    const report = await connection.repositories.deliveryReportRepository.findByProviderRequestId(name, receipt);
    assert.equal(report?.deliveryStatus, 'delivered');
    if (driver === 'sqlite') {
      const db = new DatabaseSync(path);
      t.after(() => db.close());
      assert.deepEqual(
        db
          .prepare('select match_status from delivery_report_inbox where batch_id=? order by seq_no')
          .all(batch)
          .map((r) => r.match_status),
        ['invalid_format', 'matched', 'missing_id'],
      );
      db.exec(`CREATE TRIGGER fail_item BEFORE UPDATE ON delivery_reports WHEN NEW.sms_count=9 BEGIN SELECT RAISE(ABORT,'test failure'); END;
        CREATE TRIGGER zero_item BEFORE UPDATE ON delivery_reports WHEN NEW.sms_count=8 BEGIN SELECT RAISE(IGNORE); END;`);
      const id = await persist([{ ...initial, smsCount: 9,receiveTime:new Date(1300) }, {...initial,smsCount:8,receiveTime:new Date(2000)}]);
      const [states] = await Promise.all([
        inbox.reconcileInboxItems(id),
        nonceRepository.claim('demo-app', id, new Date(Date.now() + 10000)),
        requests.create({ ...request, requestId: id, providerRequestId: null }),
      ]);
      assert.deepEqual(states, ['error', 'ignored_stale']);
      assert.equal((await requests.findByRequestId(id))?.id !== undefined, true);
      assert.equal(await nonceRepository.claim('demo-app', id, new Date(Date.now() + 10000)), false);
      assert.deepEqual(
        db
          .prepare('select match_status from delivery_report_inbox where batch_id=? order by seq_no')
          .all(id)
          .map((r) => r.match_status),
        states,
      );
    }
    if (driver === 'postgres' && process.env.TEST_DATABASE_URL) {
      const { default: postgres } = await import('postgres');
      const pg = postgres(process.env.TEST_DATABASE_URL);
      t.after(async () => {
        await pg.unsafe('DROP TRIGGER IF EXISTS fail_pg_item ON delivery_reports');
        await pg.unsafe('DROP FUNCTION IF EXISTS fail_pg_item_fn()');
        await pg.end({ timeout: 5 });
      });
      await pg.unsafe(`
        CREATE OR REPLACE FUNCTION fail_pg_item_fn() RETURNS trigger AS $$
        BEGIN
          IF NEW.sms_count = 9 THEN RAISE EXCEPTION 'test pg savepoint failure'; END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        DROP TRIGGER IF EXISTS fail_pg_item ON delivery_reports;
        CREATE TRIGGER fail_pg_item BEFORE UPDATE ON delivery_reports FOR EACH ROW EXECUTE FUNCTION fail_pg_item_fn();
      `);
      const pgBatch = await persist([
        { ...initial, smsCount: 9, receiveTime: new Date(1300) },
        { ...initial, smsCount: 2, receiveTime: new Date(1400) },
      ]);
      const pgStates = await inbox.reconcileInboxItems(pgBatch);
      assert.deepEqual(pgStates, ['error', 'matched']);
      const savedRows = await pg.unsafe(
        'SELECT match_status FROM delivery_report_inbox WHERE batch_id = $1 ORDER BY seq_no',
        [pgBatch],
      );
      assert.deepEqual(
        savedRows.map((row) => row.match_status),
        ['error', 'matched'],
      );
    }
    const alien = {
      ...request,
      requestId: randomUUID(),
      providerRequestId: null,
    };
    await requests.create(alien);
    const { id: _generated, ...previous } = report!;
    await connection.repositories.deliveryReportRepository.upsert({
      ...previous,
      requestId: alien.requestId,
    });
    assert.deepEqual(await inbox.reconcileInboxItems(await persist([initial])), ['conflict']);
    await requests.create({
      ...request,
      requestId: randomUUID(),
      mobile: '13900000000',
    });
    assert.deepEqual(await inbox.reconcileInboxItems(await persist([initial])), ['conflict']);
    const service=new DeliveryReportService(connection.repositories,new ProviderRegistry().register(new MockSmsProvider()));
    const captured=await service.receive(name,[{providerRequestId:randomUUID(),phoneRaw:mobile,deliveryStatus:'delivered',receiveTime:null,smsCount:1,diffStatus:[],parseStatus:'parsed',rawSummary:{status:'DELIVRD',time:'fixture-time',count:'2',message:'must be discarded',phone:mobile,secret:'private'}}]);
    assert.equal(captured.received,1);
    const dbRead=driver==='sqlite'?new DatabaseSync(path):undefined;
    if(dbRead){t.after(()=>dbRead.close());const saved=dbRead.prepare("select raw_summary from delivery_report_inbox where match_status='unmatched' order by id desc limit 1").get() as {raw_summary:string};const summary=JSON.parse(saved.raw_summary);assert.deepEqual(Object.keys(summary).sort(),['count','status','time']);assert.equal(JSON.stringify(summary).includes('private'),false);}
    const now = new Date(12345);
    assert.equal(await pull.reserve(name, now), 'disabled');
    await pull.control(name, true, 30000, now);
    assert.deepEqual((await Promise.all([pull.reserve(name, now), pull.reserve(name, now)])).sort(), [
      'claimed',
      'cooldown',
    ]);
    await pull.control(name, false, 60000, now);
    await pull.control(name, true, 30000, now);
    if (driver !== 'memory') {
      const second = await createRepositories(env);
      try {
        assert.equal(
          (await second.repositories.pullStateRepository.list())
            .find((r) => r.providerName === name)
            ?.lastPulledAt?.getTime(),
          12345,
        );
        assert.equal(await second.repositories.pullStateRepository.reserve(name, now), 'cooldown');
      } finally {
        await second.close();
      }
    }
    assert.equal(await pull.reserve(name, new Date(42344)), 'cooldown');
    assert.equal(await pull.reserve(name, new Date(42345)), 'claimed');
  });
