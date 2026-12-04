import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';
import postgres from 'postgres';
import { loadEnv } from '../../src/config/env.ts';
import { createRepositories } from '../../src/repositories/index.ts';
import type { CreateInput, DeliveryReport, MessageRequest } from '../../src/repositories/types.ts';
import { isDuplicateRequestIdError } from '../../src/utils/app-error.ts';

const since = new Date('2026-01-01T00:00:00.000Z');
const newer = new Date(since.getTime() + 1);
const newest = new Date(since.getTime() + 2);
const until = new Date(since.getTime() + 3);
const range = { since, until };

function contract(driver: 'memory' | 'sqlite' | 'postgres', file = false) {
  describe(file ? 'SQLite file' : driver, () => {
    let directory: string | undefined;
    let connection: Awaited<ReturnType<typeof createRepositories>>;
    let env: ReturnType<typeof loadEnv>;

    before(async () => {
      directory = file ? await mkdtemp(join(tmpdir(), 'gateway-contract-')) : undefined;
      env = loadEnv({
        STORAGE_DRIVER: driver,
        SQLITE_PATH: directory ? join(directory, 'nested', 'gateway.db') : ':memory:',
        DATABASE_URL: process.env.TEST_DATABASE_URL,
        SEED_DEMO_DATA: 'true',
      });
      connection = await createRepositories(env);
      assert.equal(connection.driver, driver);
    });

    after(async () => {
      try {
        await connection?.close();
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    });

    test('loads sanitized seeds', async () => {
      const { partnerRepository, templateRepository } = connection.repositories;
      const partner = await partnerRepository.findByAppId('demo-app');
      assert.equal(partner?.appSecret, 'demo-secret-replace-in-prod');
      assert.deepEqual(partner?.allowlistIps, ['127.0.0.1', '::1']);
      assert.deepEqual((await templateRepository.listAll()).map((row) => row.templateCode), [
        'LOGIN_CODE',
        'ORDER_NOTICE',
      ]);
    });

    test('round-trips partners and templates', async () => {
      const { partnerRepository, templateRepository } = connection.repositories;
      const partner = await partnerRepository.create({
        appId: 'fixture-app',
        appName: '示例应用',
        appSecret: 'fixture-only',
        defaultProvider: 'mock',
        status: 1,
        remark: null,
        allowlistIps: ['::1', '127.0.0.1', '::1'],
      });
      assert.deepEqual(partner.allowlistIps, ['::1', '127.0.0.1']);
      assert.deepEqual(await partnerRepository.findByAppId(partner.appId), partner);
      assert.deepEqual((await partnerRepository.listAll()).at(-1), partner);
      assert.equal(await partnerRepository.findByAppId('missing'), undefined);
      const template = await templateRepository.create({
        templateCode: 'FIXTURE',
        templateName: 'Fixture',
        contentPattern: 'Example {{code}}',
        signName: 'Example',
        signatureMode: 'prepend',
        providerName: null,
        providerTemplateId: null,
        varsSchema: { code: { type: 'string' } },
        status: 1,
      });
      assert.deepEqual(await templateRepository.findByCode(template.templateCode), template);
      assert.equal(await templateRepository.findByCode('missing'), undefined);
    });

    if (file || driver === 'postgres') {
      test('only enabled IPs appear in the partner allowlist, including when all IPs are disabled', async () => {
        const { partnerRepository } = connection.repositories;
        const partner = await partnerRepository.findByAppId('fixture-app');
        assert.ok(partner);
        const partnerId = partner.id;

        async function disableIp(ip: string) {
          if (driver === 'sqlite') {
            const database = new DatabaseSync(env.SQLITE_PATH);
            try {
              database.prepare('UPDATE partner_ip_allowlist SET status = 0 WHERE partner_id = ? AND ip_address = ?')
                .run(partnerId, ip);
            } finally {
              database.close();
            }
          } else {
            assert.ok(env.DATABASE_URL);
            const client = postgres(env.DATABASE_URL, { max: 1 });
            try {
              await client`
                UPDATE partner_ip_allowlist SET status = 0 WHERE partner_id = ${partnerId} AND ip_address = ${ip}
              `;
            } finally {
              await client.end();
            }
          }
        }

        await disableIp('::1');
        assert.deepEqual((await partnerRepository.findByAppId(partner.appId))?.allowlistIps, ['127.0.0.1']);
        await disableIp('127.0.0.1');
        assert.deepEqual(await partnerRepository.findByAppId(partner.appId), { ...partner, allowlistIps: [] });
        assert.deepEqual((await partnerRepository.listAll()).find((row) => row.id === partner.id)?.allowlistIps, []);
      });
    }

    async function requestInput(requestId: string, changes: Partial<CreateInput<MessageRequest>> = {}) {
      const partner = await connection.repositories.partnerRepository.findByAppId(changes.appId ?? 'demo-app');
      assert.ok(partner);
      return {
        requestId,
        partnerId: partner.id,
        appId: partner.appId,
        templateCode: 'LOGIN_CODE',
        mobile: '+12025550101',
        mobileMasked: '+1202***0101',
        varsJson: { code: 'fixture' },
        renderedContent: null,
        status: 'received',
        providerName: null,
        providerRequestId: null,
        requestHash: null,
        sourceIp: '::1',
        errorCode: null,
        errorMessage: null,
        acceptedAt: null,
        createdAt: since,
        ...changes,
      } satisfies CreateInput<MessageRequest>;
    }

    test('creates, rejects duplicate IDs, updates and looks up requests', async () => {
      const { requestRepository } = connection.repositories;
      const input = await requestInput('fixture-main', { createdAt: until });
      const row = await requestRepository.create(input);
      assert.deepEqual(await requestRepository.findByRequestId(input.requestId), row);
      await assert.rejects(requestRepository.create(input), (error: unknown) => {
        assert.ok(isDuplicateRequestIdError(error));
        assert.equal(error.statusCode, 409);
        assert.deepEqual(error.details, { requestId: input.requestId });
        return true;
      });
      const updated = await requestRepository.update(row.requestId, {
        status: 'accepted',
        providerName: 'mock',
        providerRequestId: 'provider-main',
        acceptedAt: newer,
        updatedAt: newer,
      });
      assert.equal(updated?.status, 'accepted');
      assert.deepEqual(updated?.updatedAt, newer);
      assert.deepEqual(await requestRepository.findByProviderRequestId('provider-main'), updated);
      assert.equal(await requestRepository.findByProviderRequestId('missing'), undefined);
      assert.equal(await requestRepository.findByProviderRequestId('provider-main', 'webhook'), undefined);
      assert.deepEqual(await requestRepository.findByProviderRequestId('provider-main', 'mock'), updated);
      assert.equal(await requestRepository.findByRequestId('missing'), undefined);
      assert.equal(await requestRepository.update('missing', {}), undefined);
    });

    test('round-trips attempts and provider responses', async () => {
      const { attemptRepository, providerResponseLogRepository } = connection.repositories;
      const requestId = 'fixture-main';
      const attempt = await attemptRepository.create({
        requestId,
        providerName: 'mock',
        attemptNo: 1,
        submitPayload: { fixture: true },
        httpStatus: 200,
        providerCode: 'OK',
        providerMessage: null,
        providerRequestId: 'provider-main',
        resultStatus: 'accepted',
        startedAt: since,
        finishedAt: newer,
      });
      const log = await providerResponseLogRepository.create({
        requestId,
        providerName: 'mock',
        httpStatus: 200,
        responseBody: '{"fixture":true}',
      });
      assert.deepEqual(await attemptRepository.findByRequestId(requestId), [attempt]);
      assert.deepEqual(await providerResponseLogRepository.findByRequestId(requestId), [log]);
    });

    test('upserts delivery reports by provider and orders by effective receive time', async () => {
      const { deliveryReportRepository } = connection.repositories;
      const input: CreateInput<DeliveryReport> = {
        requestId: 'fixture-main',
        providerName: 'mock',
        providerRequestId: 'provider-main',
        phone: '+12025550101',
        deliveryStatus: 'pending',
        receiveTime: null,
        smsCount: 1,
        diffStatus: [],
        rawPayload: { delivered: false },
        createdAt: since,
      };
      const original = await deliveryReportRepository.upsert(input);
      const updated = await deliveryReportRepository.upsert({
        ...input,
        deliveryStatus: 'delivered',
        receiveTime: newest,
        updatedAt: newest,
        createdAt: newer,
        rawPayload: { delivered: true },
      });
      assert.equal(updated.id, original.id);
      assert.deepEqual(updated.createdAt, since);
      assert.equal(updated.deliveryStatus, 'delivered');
      assert.deepEqual(await deliveryReportRepository.findByProviderRequestId('mock', 'provider-main'), updated);
      const other = await deliveryReportRepository.upsert({
        ...input,
        providerName: 'webhook',
        createdAt: until,
        updatedAt: newer,
      });
      assert.notEqual(other.id, updated.id);
      assert.deepEqual(await deliveryReportRepository.findLatestByRequestId(input.requestId), updated);
      assert.equal(await deliveryReportRepository.findLatestByRequestId('missing'), undefined);
    });

    test('claims nonces atomically, rejecting replay until the expiry boundary', async () => {
      const { nonceRepository } = connection.repositories;
      const nonce = 'fixture-nonce';
      const claims = await Promise.all(Array.from({ length: 5 }, () => (
        nonceRepository.claim('demo-app', nonce, newer, since)
      )));
      assert.equal(claims.filter(Boolean).length, 1);
      assert.equal(await nonceRepository.claim('fixture-app', nonce, newer, since), true);
      const replacements = await Promise.all(Array.from({ length: 5 }, () => (
        nonceRepository.claim('demo-app', nonce, until, newer)
      )));
      assert.equal(replacements.filter(Boolean).length, 1);
      assert.equal(await nonceRepository.claim('demo-app', nonce, until, newest), false);
    });

    test('filters, orders and limits recent requests and computes all five summaries', async () => {
      const { requestRepository } = connection.repositories;
      const a = await requestRepository.create(await requestInput('range%a', {
        createdAt: newest,
        status: 'submit_failed',
        providerName: 'mock',
        errorCode: 'FIXTURE_FAILURE',
      }));
      const b = await requestRepository.create(await requestInput('range_b', {
        createdAt: since,
        status: 'rejected',
        providerName: 'mock',
        errorCode: 'FIXTURE_FAILURE',
        mobile: '+12025550102',
      }));
      const c = await requestRepository.create(await requestInput('range-c', {
        createdAt: newer,
        appId: 'fixture-app',
        status: 'accepted',
        providerName: 'webhook',
        templateCode: 'FIXTURE',
      }));
      const d = await requestRepository.create(await requestInput('range-d', {
        createdAt: since,
        status: 'rejected',
        appId: 'fixture-app',
        templateCode: 'FIXTURE',
        errorCode: 'FIXTURE_OTHER',
      }));
      assert.deepEqual(await requestRepository.findMessagesByMobile({ mobile: b.mobile, limit: 2 }), [b]);
      assert.deepEqual(await requestRepository.findMessagesByMobile({ mobile: `00${b.mobile}`, limit: 2 }), []);
      assert.deepEqual(await requestRepository.findMessagesByMobile({ mobile: '0101', limit: 2 }), [
        await requestRepository.findByRequestId('fixture-main'), a,
      ]);
      assert.deepEqual(await requestRepository.findRecentFailures({ limit: 3, appId: 'demo-app' }), [a, b]);
      assert.deepEqual(await requestRepository.findRecentFailures({ limit: 1 }), [a]);
      assert.deepEqual(await requestRepository.findRecentFailures({ limit: 2, appId: 'fixture-app' }), [d]);
      assert.deepEqual(await requestRepository.listRecent({
        limit: 1,
        appId: 'demo-app',
        status: 'submit_failed',
        providerName: 'mock',
        query: '%',
      }), [a]);
      assert.deepEqual(await requestRepository.listRecent({ limit: 2, query: 'range' }), [a, c]);
      assert.deepEqual(await requestRepository.listRecent({ limit: 0 }), []);
      assert.deepEqual(await requestRepository.summarizeByApp(range), [
        { appId: 'demo-app', accepted: 0, submitFailed: 1, rejected: 1, received: 0, total: 2, lastSeen: newest },
        { appId: 'fixture-app', accepted: 1, submitFailed: 0, rejected: 1, received: 0, total: 2, lastSeen: newer },
      ]);
      assert.deepEqual(await requestRepository.summarizeByStatus(range), [
        { status: 'accepted', total: 1 },
        { status: 'rejected', total: 2 },
        { status: 'submit_failed', total: 1 },
      ]);
      assert.deepEqual(await requestRepository.summarizeErrorCodes({ ...range, limit: 1 }), [
        { errorCode: 'FIXTURE_FAILURE', total: 2 },
      ]);
      assert.deepEqual(await requestRepository.summarizeErrorCodes({ since: newest, limit: 1 }), [
        { errorCode: 'FIXTURE_FAILURE', total: 1 },
      ]);
      assert.deepEqual(await requestRepository.summarizeErrorsByApp({ ...range, limit: 2 }), [
        { appId: 'demo-app', errorCode: 'FIXTURE_FAILURE', total: 2 },
        { appId: 'fixture-app', errorCode: 'FIXTURE_OTHER', total: 1 },
      ]);
      assert.deepEqual(await requestRepository.summarizeFailedTemplatesByApp({ ...range, limit: 2 }), [
        { appId: 'demo-app', templateCode: 'LOGIN_CODE', total: 2 },
        { appId: 'fixture-app', templateCode: 'FIXTURE', total: 1 },
      ]);
    });

    if (file) {
      test('rejects nonce replays across independent SQLite connections', async () => {
        const second = await createRepositories(env);
        try {
          const a = connection.repositories.nonceRepository;
          const b = second.repositories.nonceRepository;
          const claim = (repo: typeof a) => repo.claim('demo-app', 'shared-nonce', until, since);
          assert.equal((await Promise.all([claim(a), claim(b)])).filter(Boolean).length, 1);
        } finally {
          await second.close();
        }
      });

      test('reopens persisted requests, seeds, reports, and nonce claims', async () => {
        await connection.close();
        await connection.close();
        connection = await createRepositories(env);
        const repos = connection.repositories;
        assert.equal((await repos.partnerRepository.listAll()).length, 2);
        assert.equal((await repos.templateRepository.listAll()).length, 3);
        assert.equal((await repos.requestRepository.findByRequestId('fixture-main'))?.status, 'accepted');
        assert.equal((await repos.deliveryReportRepository.findLatestByRequestId('fixture-main'))?.deliveryStatus, 'delivered');
        assert.equal(await repos.nonceRepository.claim('demo-app', 'fixture-nonce', until, newest), false);
      });
    }
  });
}

contract('memory');
contract('sqlite');
contract('sqlite', true);
if (process.env.TEST_DATABASE_URL) contract('postgres');

test('memory instances are isolated and seeding can be disabled', async () => {
  const seeded = await createRepositories(loadEnv({ STORAGE_DRIVER: 'memory' }));
  const empty = await createRepositories(loadEnv({ STORAGE_DRIVER: 'memory', SEED_DEMO_DATA: '0' }));
  try {
    assert.equal((await seeded.repositories.partnerRepository.listAll()).length, 1);
    assert.deepEqual(await empty.repositories.partnerRepository.listAll(), []);
    assert.deepEqual(await empty.repositories.templateRepository.listAll(), []);
  } finally {
    await Promise.all([seeded.close(), empty.close()]);
  }
});
