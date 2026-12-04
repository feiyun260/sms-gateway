import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import type { PostgresJsDatabase, PostgresJsQueryResultHKT } from 'drizzle-orm/postgres-js';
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
} from './schema-pg.ts';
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

import { pgDeliveryRepositories } from './delivery-transactions.ts';

type Database = PostgresJsDatabase | PgTransaction<PostgresJsQueryResultHKT, Record<string, never>, Record<string, never>>;

function isRequestIdConflict(error: Error) {
  return 'code' in error && error.code === '23505'
    && 'constraint_name' in error && error.constraint_name === 'message_requests_request_id_key';
}

export async function createPostgresRepositories(options: {
  url: string;
  seed?: boolean;
}): Promise<RepositoryConnection> {
  const client = postgres(options.url);
  const close = () => client.end({ timeout: 5 });
  const db = drizzle(client);
  const delivery = pgDeliveryRepositories(client);
  try {
    // Verify connectivity on startup, even when demo seeding is disabled.
    await client`select 1 from message_requests limit 0`;
    if (options.seed) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`lock table partners, templates in share row exclusive mode`);
        const repositories = buildRepositories(tx,delivery);
        if ((await tx.select({ id: partners.id }).from(partners).limit(1)).length === 0) {
          for (const row of seedData.partners) await repositories.partnerRepository.create(row);
        }
        if ((await tx.select({ id: templates.id }).from(templates).limit(1)).length === 0) {
          for (const row of seedData.templates) await repositories.templateRepository.create(row);
        }
      });
    }
    return { repositories: buildRepositories(db,delivery), close };
  } catch (error) {
    await close();
    throw error;
  }
}

function buildRepositories(db: Database, delivery: ReturnType<typeof pgDeliveryRepositories>): GatewayRepositories {
  const range = (since: Date, until?: Date) => rangeFilter(messageRequests.createdAt, since, until, (date) => date.toISOString());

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
        return db.transaction(async (tx) => {
          const [row] = await tx.insert(partners).values({ ...partner, ...dates }).returning();
          if (allowlistIps.length > 0) {
            await tx.insert(partnerIpAllowlist).values(allowlistIps.map((ipAddress) => ({
              partnerId: row.id,
              ipAddress,
              status: 1,
              ...dates,
            })));
          }
          return { ...row, allowlistIps };
        });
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
        return db.transaction(async (tx) => {
          await tx.delete(requestNonces).where(expired);
          const rows = await tx.insert(requestNonces).values(values).onConflictDoUpdate({
            target,
            set: { expiredAt, createdAt: now },
            // Recheck under the unique-key lock if a concurrent insert won the race.
            setWhere: le(requestNonces.expiredAt, now),
          }).returning({ id: requestNonces.id });
          return rows.length === 1;
        });
      },
    },
  };
}
