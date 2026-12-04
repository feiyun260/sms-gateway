import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import type { AsyncRemoteCallback, SqliteRemoteDatabase } from 'drizzle-orm/sqlite-proxy';
import { and, asc, count, desc, eq, lte as le, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { createDuplicateRequestIdError } from '../../utils/app-error.ts';
import { normalizeLimit, timestamps } from '../query-utils.ts';
import { seedData } from '../seed-data.ts';
import type { GatewayRepositories, Partner, RepositoryConnection, RequestRepository } from '../types.ts';
import {
  deliveryReports,
  messageAttempts,
  messageRequests,
  partnerIpAllowlist,
  partners,
  providerResponseLogs,
  requestNonces,
  templates,
} from './schema-sqlite.ts';
import {
  appCounts,
  errorFilter,
  failureFilter,
  matchesConstraint,
  mobileFilter,
  rangeFilter,
  recentFilter,
  reportUpdate,
} from './shared.ts';

import { sqliteDeliveryRepositories } from './delivery-transactions.ts';

type Database = SqliteRemoteDatabase;
const initialSchema = new URL('./migrations/sqlite_initial.sql', import.meta.url);

function isRequestIdConflict(error: Error) {
  return 'errcode' in error && error.errcode === 2067
    && error.message === 'UNIQUE constraint failed: message_requests.request_id';
}

export async function createSqliteRepositories(options: {
  path: string;
  seed?: boolean;
}): Promise<RepositoryConnection> {
  const { path, seed = false } = options;
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const connection = new DatabaseSync(path);
  try {
    connection.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
    `);
    type Method = Parameters<AsyncRemoteCallback>[2];
    const execute = (query: string, params: SQLInputValue[], method: Method) => {
      const statement = connection.prepare(query);
      if (method === 'run') {
        statement.run(...params);
        return { rows: [] };
      }
      // Node's types still describe object rows after setReturnArrays(true).
      // The proxy requires positional rows even when column names are repeated.
      statement.setReturnArrays(true);
      const rows = statement.all(...params) as unknown as SQLOutputValue[][];
      return { rows: method === 'get' ? rows[0] : rows };
    };

    // Execute each batch synchronously inside a write transaction, without yielding
    // the event loop (including the lock acquisition and release).
    const transaction = <T>(apply: () => T): T => {
      connection.exec('BEGIN IMMEDIATE');
      try {
        const result = apply();
        connection.exec('COMMIT');
        return result;
      } catch (error) {
        if (connection.isTransaction) connection.exec('ROLLBACK');
        throw error;
      }
    };
    transaction(() => connection.exec(readFileSync(initialSchema, 'utf8')));
    // The proxy's runtime `get` supports undefined for no row, though its type only allows arrays.
    const executeRemote = (async (query, params, method) => execute(query, params, method)) as AsyncRemoteCallback;
    const db = drizzle(
      executeRemote,
      async (queries) => transaction(() => queries.map(({ sql, params, method }) => execute(sql, params, method))),
    );
    const repositories = buildRepositories(db, sqliteDeliveryRepositories(connection,transaction));
    if (seed) await seedSqlite(db);
    return {
      repositories,
      async close() {
        if (connection.isOpen) connection.close();
      },
    };
  } catch (error) {
    connection.close();
    throw error;
  }
}

function writeAllowlist(appId: string, ips: string[], createdAt: Date, updatedAt: Date) {
  const values = ips.map((ip) => sql`(${ip}, ${createdAt.getTime()}, ${updatedAt.getTime()})`);
  return sql`
    with allowlist(ip, created_at, updated_at) as (values ${sql.join(values, sql`, `)})
    insert into partner_ip_allowlist (partner_id, ip_address, status, created_at, updated_at)
    select p.id, a.ip, 1, a.created_at, a.updated_at
    from partners p cross join allowlist a where p.app_id = ${appId}
  `;
}

async function seedSqlite(db: Database): Promise<void> {
  // The emptiness checks and writes run in the same write transaction.
  const [partnerSeed] = seedData.partners;
  const { allowlistIps, ...partner } = partnerSeed;
  const dates = timestamps({});
  const partnerInsert = db.run(sql`
    insert into partners (app_id, app_name, app_secret, default_provider, status, remark, created_at, updated_at)
    select ${partner.appId}, ${partner.appName}, ${partner.appSecret}, ${partner.defaultProvider},
      ${partner.status}, ${partner.remark}, ${dates.createdAt.getTime()}, ${dates.updatedAt.getTime()}
    where not exists (select 1 from partners)
  `);
  const allowlistInsert = db.run(sql`${writeAllowlist(partner.appId, allowlistIps, dates.createdAt, dates.updatedAt)}
    and changes() = 1`);
  const templateValues = seedData.templates.map((row) => sql`(
    ${row.templateCode}, ${row.templateName}, ${row.contentPattern}, ${row.signName}, ${row.signatureMode},
    ${row.providerName}, ${row.providerTemplateId}, ${JSON.stringify(row.varsSchema)}, ${row.status},
    ${dates.createdAt.getTime()}, ${dates.updatedAt.getTime()}
  )`);
  const templateInsert = db.run(sql`
    with seed_rows as (values ${sql.join(templateValues, sql`, `)})
    insert into templates (template_code, template_name, content_pattern, sign_name, signature_mode,
      provider_name, provider_template_id, vars_schema, status, created_at, updated_at)
    select * from seed_rows where not exists (select 1 from templates)
  `);
  await db.batch([partnerInsert, allowlistInsert, templateInsert]);
}

function buildRepositories(db: Database, delivery: ReturnType<typeof sqliteDeliveryRepositories>): GatewayRepositories {
  const range = (since: Date, until?: Date) => rangeFilter(messageRequests.createdAt, since, until, (date) => date.getTime());

  async function findPartners(appId?: string) {
    const rows = await db.select({ partner: partners, ip: partnerIpAllowlist.ipAddress })
      .from(partners)
      .leftJoin(partnerIpAllowlist, and(
        eq(partners.id, partnerIpAllowlist.partnerId),
        eq(partnerIpAllowlist.status, 1),
      ))
      .where(appId === undefined ? undefined : eq(partners.appId, appId))
      .orderBy(asc(partners.id), asc(partnerIpAllowlist.id));
    const result = new Map<number, Partner>();
    for (const { partner, ip } of rows) {
      let row = result.get(partner.id);
      if (!row) {
        row = { ...partner, allowlistIps: [] };
        result.set(row.id, row);
      }
      if (ip !== null) row.allowlistIps.push(ip);
    }
    return [...result.values()];
  }

  async function recent(limit: number, filter?: SQL) {
    const size = normalizeLimit(limit);
    if (size === 0) return [];
    return db.select().from(messageRequests).where(filter)
      .orderBy(desc(messageRequests.createdAt), desc(messageRequests.id)).limit(size);
  }

  const requestRepository: RequestRepository = {
    async create(input) {
      try {
        const [row] = await db.insert(messageRequests).values({ ...input, ...timestamps(input) }).returning();
        return row;
      } catch (error) {
        if (matchesConstraint(error, isRequestIdConflict)) {
          throw createDuplicateRequestIdError(input.requestId);
        }
        throw error;
      }
    },
    async update(requestId, changes) {
      const [row] = await db.update(messageRequests).set({ ...changes, updatedAt: changes.updatedAt ?? new Date() })
        .where(eq(messageRequests.requestId, requestId)).returning();
      return row;
    },
    async findByRequestId(requestId) {
      const [row] = await db.select().from(messageRequests).where(eq(messageRequests.requestId, requestId)).limit(1);
      return row;
    },
    async findByProviderRequestId(providerRequestId, providerName) {
      const [row] = await recent(1, and(
        eq(messageRequests.providerRequestId, providerRequestId),
        providerName === undefined ? undefined : eq(messageRequests.providerName, providerName),
      ));
      return row;
    },
    async findMessagesByMobile({ mobile, limit }) {
      return recent(limit, mobileFilter(messageRequests.mobile, mobile));
    },
    async findRecentFailures({ limit, appId }) {
      return recent(limit, and(
        failureFilter(messageRequests.status),
        appId === undefined ? undefined : eq(messageRequests.appId, appId),
      ));
    },
    async listRecent(query) {
      return recent(query.limit, recentFilter(messageRequests, query));
    },
    async summarizeByApp({ since, until }) {
      const total = count();
      const createdAt = messageRequests.createdAt;
      return db.select({
        appId: messageRequests.appId,
        ...appCounts(messageRequests.status),
        total,
        lastSeen: sql`max(${createdAt})`.mapWith(createdAt),
      }).from(messageRequests).where(range(since, until))
        .groupBy(messageRequests.appId).orderBy(desc(total), asc(messageRequests.appId));
    },
    async summarizeByStatus({ since, until }) {
      return db.select({ status: messageRequests.status, total: count() })
        .from(messageRequests).where(range(since, until))
        .groupBy(messageRequests.status).orderBy(asc(messageRequests.status));
    },
    async summarizeErrorCodes({ since, until, limit }) {
      const total = count();
      const errorCode = messageRequests.errorCode;
      return db.select({ errorCode: sql<string>`${errorCode}`, total }).from(messageRequests)
        .where(and(range(since, until), errorFilter(errorCode)))
        .groupBy(errorCode).orderBy(desc(total), asc(errorCode)).limit(normalizeLimit(limit));
    },
    async summarizeErrorsByApp({ since, until, limit }) {
      const total = count();
      const { appId, errorCode } = messageRequests;
      return db.select({ appId, errorCode: sql<string>`${errorCode}`, total }).from(messageRequests)
        .where(and(range(since, until), errorFilter(errorCode)))
        .groupBy(appId, errorCode).orderBy(desc(total), asc(appId), asc(errorCode)).limit(normalizeLimit(limit));
    },
    async summarizeFailedTemplatesByApp({ since, until, limit }) {
      const total = count();
      const { appId, templateCode, status } = messageRequests;
      return db.select({ appId, templateCode, total }).from(messageRequests)
        .where(and(range(since, until), failureFilter(status)))
        .groupBy(appId, templateCode).orderBy(desc(total), asc(appId), asc(templateCode)).limit(normalizeLimit(limit));
    },
  };

  return {
    ...delivery,
    partnerRepository: {
      async listAll() {
        return findPartners();
      },
      async findByAppId(appId) {
        const [row] = await findPartners(appId);
        return row;
      },
      async create(input) {
        const { allowlistIps: ips = [], ...partner } = input;
        const allowlistIps = [...new Set(ips)];
        const dates = timestamps(input);
        const insert = db.insert(partners).values({ ...partner, ...dates }).returning();
        if (allowlistIps.length === 0) {
          const [row] = await insert;
          return { ...row, allowlistIps };
        }
        const [[row]] = await db.batch([
          insert,
          db.run(writeAllowlist(partner.appId, allowlistIps, dates.createdAt, dates.updatedAt)),
        ]);
        return { ...row, allowlistIps };
      },
    },
    templateRepository: {
      async listAll() {
        return db.select().from(templates).orderBy(asc(templates.id));
      },
      async findByCode(templateCode) {
        const [row] = await db.select().from(templates).where(eq(templates.templateCode, templateCode)).limit(1);
        return row;
      },
      async create(input) {
        const [row] = await db.insert(templates).values({ ...input, ...timestamps(input) }).returning();
        return row;
      },
    },
    requestRepository,
    attemptRepository: {
      async create(input) {
        const [row] = await db.insert(messageAttempts)
          .values({ ...input, createdAt: input.createdAt ?? new Date() }).returning();
        return row;
      },
      async findByRequestId(requestId) {
        return db.select().from(messageAttempts).where(eq(messageAttempts.requestId, requestId))
          .orderBy(asc(messageAttempts.attemptNo), asc(messageAttempts.id));
      },
    },
    providerResponseLogRepository: {
      async create(input) {
        const [row] = await db.insert(providerResponseLogs)
          .values({ ...input, createdAt: input.createdAt ?? new Date() }).returning();
        return row;
      },
      async findByRequestId(requestId) {
        return db.select().from(providerResponseLogs).where(eq(providerResponseLogs.requestId, requestId))
          .orderBy(asc(providerResponseLogs.createdAt), asc(providerResponseLogs.id));
      },
    },
    deliveryReportRepository: {
      async upsert(input) {
        const values = { ...input, ...timestamps(input) };
        const [row] = await db.insert(deliveryReports).values(values).onConflictDoUpdate({
          target: [deliveryReports.providerName, deliveryReports.providerRequestId],
          set: reportUpdate(values, input.updatedAt),
        }).returning();
        return row;
      },
      async findLatestByRequestId(requestId) {
        const { receiveTime, updatedAt, createdAt, id } = deliveryReports;
        const [row] = await db.select().from(deliveryReports).where(eq(deliveryReports.requestId, requestId))
          .orderBy(desc(sql`coalesce(${receiveTime}, ${updatedAt}, ${createdAt})`), desc(id)).limit(1);
        return row;
      },
      async findByProviderRequestId(providerName, providerRequestId) {
        const [row] = await db.select().from(deliveryReports).where(and(
          eq(deliveryReports.providerName, providerName),
          eq(deliveryReports.providerRequestId, providerRequestId),
        )).limit(1);
        return row;
      },
    },
    nonceRepository: {
      async claim(appId, nonce, expiredAt, now = new Date()) {
        const target = [requestNonces.appId, requestNonces.nonce];
        const expired = and(eq(requestNonces.appId, appId), eq(requestNonces.nonce, nonce), le(requestNonces.expiredAt, now));
        const values = { appId, nonce, expiredAt, createdAt: now };
        const [, rows] = await db.batch([
          db.delete(requestNonces).where(expired),
          db.insert(requestNonces).values(values).onConflictDoNothing({ target }).returning({ id: requestNonces.id }),
        ]);
        return rows.length === 1;
      },
    },
  };
}
