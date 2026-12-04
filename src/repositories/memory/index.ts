import { createDuplicateRequestIdError } from '../../utils/app-error.ts';
import { compareText, definedChanges, normalizeLimit, timestamps } from '../query-utils.ts';
import { seedData } from '../seed-data.ts';
import { classifyObservation, selectParent } from '../delivery-match.ts';
import type { InboxInput, MatchStatus, PullState } from '../types.ts';
import { failureStatuses } from '../types.ts';
import type {
  AppSummary,
  CreatePartnerInput,
  DeliveryReport,
  GatewayRepositories,
  MessageAttempt,
  MessageRequest,
  Partner,
  ProviderResponseLog,
  RequestNonce,
  RequestStatus,
  Template,
} from '../types.ts';

const byNewest = (a: MessageRequest, b: MessageRequest) =>
  b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id;
const failed = (row: MessageRequest) => failureStatuses.some((status) => row.status === status);

function group<T, K extends string>(rows: T[], key: (row: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const value = key(row);
    const existing = groups.get(value);
    if (existing) existing.push(row);
    else groups.set(value, [row]);
  }
  return groups;
}

export function createMemoryRepositories({ seed = false } = {}): GatewayRepositories {
  let nextId = 1;
  const partners: Partner[] = [];
  const templates: Template[] = [];
  const requests: MessageRequest[] = [];
  const attempts: MessageAttempt[] = [];
  const logs: ProviderResponseLog[] = [];
  const reports: DeliveryReport[] = [];
  const batches = new Map<
    string,
    {
      name: string;
      items: (Omit<InboxInput, 'matchStatus'> & { matchStatus: MatchStatus; matchedRequestId: string | null })[];
    }
  >();
  const pullStates = new Map<string, PullState>();
  const nonces: RequestNonce[] = [];

  function insert<T extends { id: number }>(rows: T[], input: Omit<T, 'id'>): T {
    const row = structuredClone({ ...input, id: nextId++ }) as T;
    rows.push(row);
    return structuredClone(row);
  }

  function createPartner(input: CreatePartnerInput) {
    if (partners.some((row) => row.appId === input.appId)) {
      throw new Error('Partner appId already exists');
    }
    return insert(partners, { ...input, ...timestamps(input), allowlistIps: [...new Set(input.allowlistIps)] });
  }

  function checkRequestReferences(partnerId: number, templateCode: string) {
    if (!partners.some((row) => row.id === partnerId)) throw new Error('Unknown partner');
    if (!templates.some((row) => row.templateCode === templateCode)) throw new Error('Unknown template');
  }

  function requireRequest(requestId: string) {
    if (!requests.some((row) => row.requestId === requestId)) throw new Error('Unknown requestId');
  }

  if (seed) {
    for (const row of seedData.partners) createPartner(row);
    for (const row of seedData.templates) insert(templates, { ...row, ...timestamps({}) });
  }

  const range = (since: Date, until?: Date) =>
    requests.filter((row) => row.createdAt >= since && (until === undefined || row.createdAt < until));
  const errors = (since: Date, until?: Date) =>
    range(since, until).flatMap((row) => (row.errorCode ? [{ appId: row.appId, errorCode: row.errorCode }] : []));
  const recent = (limit: number, filter: (row: MessageRequest) => boolean) =>
    structuredClone(requests.filter(filter).sort(byNewest).slice(0, normalizeLimit(limit)));

  return {
    inboxRepository: {
      async persistInboxBatch(id, name, items) {
        if (batches.has(id)) throw new Error('Duplicate batch');
        batches.set(id, { name, items: structuredClone(items.map((r) => ({ ...r, matchedRequestId: null }))) });
      },
      async reconcileInboxItems(id) {
        const results: MatchStatus[] = [];
        for (const [batch, { name, items }] of batches) {
          if (id !== undefined && batch !== id) continue;
          for (const item of items) {
            if (item.matchStatus !== 'pending' && item.matchStatus !== 'unmatched') continue;
            const candidates = new Map(
              requests
                .filter((r) => r.providerName === name && r.providerRequestId === item.providerRequestId)
                .map((r) => [r.requestId, { requestId: r.requestId, mobile: r.mobile }]),
            );
            const parent = selectParent([...candidates.values()], item.phoneNormalized);
            const existing = reports.find(
              (r) => r.providerName === name && r.providerRequestId === item.providerRequestId,
            );
            const decision = 'status' in parent ? parent : classifyObservation(parent, item, existing);
            if (decision.status === 'matched' && !('status' in parent)) {
              const values = {
                requestId: parent.requestId,
                providerName: name,
                providerRequestId: item.providerRequestId!,
                phone: parent.mobile,
                deliveryStatus: item.deliveryStatus!,
                receiveTime: item.receiveTime,
                smsCount: item.smsCount,
                diffStatus: Array.isArray(item.rawSummary.diffStatus) ? item.rawSummary.diffStatus : [],
                rawPayload: item.rawSummary,
                updatedAt: new Date(),
              };
              if (existing) Object.assign(existing, values);
              else insert(reports, { ...values, createdAt: new Date() });
            }
            item.matchStatus = decision.status;
            item.matchedRequestId = decision.requestId;
            results.push(decision.status);
          }
        }
        return results;
      },
    },
    pullStateRepository: {
      async list() {
        return structuredClone([...pullStates.values()]);
      },
      async control(name, enabled, interval, now, defaultInterval = 60000) {
        const old = pullStates.get(name);
        const state = {
          providerName: name,
          enabled,
          minIntervalMs: interval ?? old?.minIntervalMs ?? defaultInterval,
          lastPulledAt: old?.lastPulledAt ?? null,
          updatedAt: now,
        };
        if (state.minIntervalMs < 30000) throw new Error('Invalid pull interval');
        pullStates.set(name, state);
        return structuredClone(state);
      },
      async reserve(name, now) {
        const state = pullStates.get(name);
        if (!state?.enabled) return 'disabled';
        if (state.lastPulledAt && now.getTime() - state.lastPulledAt.getTime() < state.minIntervalMs)
          return 'cooldown';
        state.lastPulledAt = now;
        state.updatedAt = now;
        return 'claimed';
      },
    },
    partnerRepository: {
      async listAll() {
        return structuredClone(partners);
      },
      async findByAppId(appId) {
        return structuredClone(partners.find((row) => row.appId === appId));
      },
      async create(input) {
        return createPartner(input);
      },
    },
    templateRepository: {
      async listAll() {
        return structuredClone(templates);
      },
      async findByCode(templateCode) {
        return structuredClone(templates.find((row) => row.templateCode === templateCode));
      },
      async create(input) {
        if (templates.some((row) => row.templateCode === input.templateCode)) {
          throw new Error('Template code already exists');
        }
        return insert(templates, { ...input, ...timestamps(input) });
      },
    },
    requestRepository: {
      async create(input) {
        if (requests.some((row) => row.requestId === input.requestId)) {
          throw createDuplicateRequestIdError(input.requestId);
        }
        checkRequestReferences(input.partnerId, input.templateCode);
        return insert(requests, { ...input, ...timestamps(input) });
      },
      async update(requestId, changes) {
        const row = requests.find((row) => row.requestId === requestId);
        if (!row) return undefined;
        const next = { ...definedChanges(changes), updatedAt: changes.updatedAt ?? new Date() };
        checkRequestReferences(next.partnerId ?? row.partnerId, next.templateCode ?? row.templateCode);
        Object.assign(row, structuredClone(next));
        return structuredClone(row);
      },
      async findByRequestId(requestId) {
        return structuredClone(requests.find((row) => row.requestId === requestId));
      },
      async findByProviderRequestId(providerRequestId, providerName) {
        return recent(
          1,
          (row) =>
            row.providerRequestId === providerRequestId &&
            (providerName === undefined || row.providerName === providerName),
        )[0];
      },
      async findMessagesByMobile({ mobile, limit }) {
        return recent(limit, (row) => row.mobile.endsWith(mobile));
      },
      async findRecentFailures({ limit, appId }) {
        return recent(limit, (row) => failed(row) && (appId === undefined || row.appId === appId));
      },
      async listRecent({ limit, appId, status, providerName, query }) {
        return recent(
          limit,
          (row) =>
            (appId === undefined || row.appId === appId) &&
            (status === undefined || row.status === status) &&
            (providerName === undefined || row.providerName === providerName) &&
            (!query || [row.requestId, row.mobile, row.templateCode].some((value) => value.includes(query))),
        );
      },
      async summarizeByApp({ since, until }) {
        const results: AppSummary[] = [];
        for (const [appId, rows] of group(range(since, until), (row) => row.appId)) {
          const counts = group(rows, (row) => row.status);
          const count = (status: RequestStatus) => counts.get(status)?.length ?? 0;
          const lastSeen = rows.reduce(
            (latest, row) => (row.createdAt > latest ? row.createdAt : latest),
            rows[0].createdAt,
          );
          results.push({
            appId,
            accepted: count('accepted'),
            submitFailed: count('submit_failed'),
            rejected: count('rejected'),
            received: count('received'),
            total: rows.length,
            lastSeen,
          });
        }
        return structuredClone(results.sort((a, b) => b.total - a.total || compareText(a.appId, b.appId)));
      },
      async summarizeByStatus({ since, until }) {
        return [...group(range(since, until), (row) => row.status)]
          .map(([status, rows]) => ({ status, total: rows.length }))
          .sort((a, b) => compareText(a.status, b.status));
      },
      async summarizeErrorCodes({ since, until, limit }) {
        return [...group(errors(since, until), (row) => row.errorCode)]
          .map(([errorCode, rows]) => ({ errorCode, total: rows.length }))
          .sort((a, b) => b.total - a.total || compareText(a.errorCode, b.errorCode))
          .slice(0, normalizeLimit(limit));
      },
      async summarizeErrorsByApp({ since, until, limit }) {
        return [...group(errors(since, until), (row) => row.appId)]
          .flatMap(([appId, rows]) =>
            [...group(rows, (row) => row.errorCode)].map(([errorCode, matches]) => ({
              appId,
              errorCode,
              total: matches.length,
            })),
          )
          .sort(
            (a, b) => b.total - a.total || compareText(a.appId, b.appId) || compareText(a.errorCode, b.errorCode),
          )
          .slice(0, normalizeLimit(limit));
      },
      async summarizeFailedTemplatesByApp({ since, until, limit }) {
        return [...group(range(since, until).filter(failed), (row) => row.appId)]
          .flatMap(([appId, rows]) =>
            [...group(rows, (row) => row.templateCode)].map(([templateCode, matches]) => ({
              appId,
              templateCode,
              total: matches.length,
            })),
          )
          .sort(
            (a, b) =>
              b.total - a.total || compareText(a.appId, b.appId) || compareText(a.templateCode, b.templateCode),
          )
          .slice(0, normalizeLimit(limit));
      },
    },
    attemptRepository: {
      async create(input) {
        requireRequest(input.requestId);
        return insert(attempts, { ...input, createdAt: input.createdAt ?? new Date() });
      },
      async findByRequestId(requestId) {
        return structuredClone(
          attempts
            .filter((row) => row.requestId === requestId)
            .sort((a, b) => a.attemptNo - b.attemptNo || a.id - b.id),
        );
      },
    },
    providerResponseLogRepository: {
      async create(input) {
        requireRequest(input.requestId);
        return insert(logs, { ...input, createdAt: input.createdAt ?? new Date() });
      },
      async findByRequestId(requestId) {
        return structuredClone(
          logs
            .filter((row) => row.requestId === requestId)
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id - b.id),
        );
      },
    },
    deliveryReportRepository: {
      async upsert(input) {
        requireRequest(input.requestId);
        const existing = reports.find(
          (row) => row.providerName === input.providerName && row.providerRequestId === input.providerRequestId,
        );
        if (!existing) return insert(reports, { ...input, ...timestamps(input) });
        Object.assign(
          existing,
          structuredClone({
            ...input,
            createdAt: existing.createdAt,
            updatedAt: input.updatedAt ?? new Date(),
          }),
        );
        return structuredClone(existing);
      },
      async findLatestByRequestId(requestId) {
        const time = (row: DeliveryReport) => (row.receiveTime ?? row.updatedAt ?? row.createdAt).getTime();
        return structuredClone(
          reports.filter((row) => row.requestId === requestId).sort((a, b) => time(b) - time(a) || b.id - a.id)[0],
        );
      },
      async findByProviderRequestId(providerName, providerRequestId) {
        return structuredClone(
          reports.find((row) => row.providerName === providerName && row.providerRequestId === providerRequestId),
        );
      },
    },
    nonceRepository: {
      async claim(appId, nonce, expiredAt, now = new Date()) {
        const index = nonces.findIndex((row) => row.appId === appId && row.nonce === nonce);
        if (index !== -1) {
          if (nonces[index].expiredAt > now) return false;
          nonces.splice(index, 1);
        }
        insert(nonces, { appId, nonce, expiredAt, createdAt: now });
        return true;
      },
    },
  };
}
