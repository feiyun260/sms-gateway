import { and, isNotNull, or, sql } from 'drizzle-orm';
import type { SQLWrapper } from 'drizzle-orm';
import { failureStatuses, requestStatuses } from '../types.ts';
import type { RecentRequestsQuery, RequestStatus } from '../types.ts';

export function oneOf(column: SQLWrapper, values: readonly string[]) {
  // Only used with static domain literals from types.ts in schema constraints and predicates.
  const literals = values.map((value) => sql.raw(`'${value.replaceAll("'", "''")}'`));
  return sql`${column} in (${sql.join(literals, sql`, `)})`;
}

interface RequestQueryColumns {
  appId: SQLWrapper;
  createdAt: SQLWrapper;
  errorCode: SQLWrapper;
  mobile: SQLWrapper;
  providerName: SQLWrapper;
  requestId: SQLWrapper;
  status: SQLWrapper;
  templateCode: SQLWrapper;
}

export function rangeFilter(
  column: SQLWrapper,
  since: Date,
  until: Date | undefined,
  encode: (date: Date) => number | string,
) {
  return and(
    sql`${column} >= ${encode(since)}`,
    until === undefined ? undefined : sql`${column} < ${encode(until)}`,
  );
}

export function recentFilter(table: RequestQueryColumns, query: RecentRequestsQuery) {
  const term = query.query;
  return and(
    query.appId === undefined ? undefined : sql`${table.appId} = ${query.appId}`,
    query.status === undefined ? undefined : sql`${table.status} = ${query.status}`,
    query.providerName === undefined ? undefined : sql`${table.providerName} = ${query.providerName}`,
    term ? or(...[table.requestId, table.mobile, table.templateCode].map((column) => (
      sql`replace(${column}, ${term}, '') <> ${column}`
    ))) : undefined,
  );
}

export function mobileFilter(column: SQLWrapper, mobile: string) {
  if (!mobile) return undefined;
  return sql`length(${column}) >= length(${mobile})
    and substr(${column}, length(${column}) - length(${mobile}) + 1) = ${mobile}`;
}

export function failureFilter(column: SQLWrapper) {
  return oneOf(column, failureStatuses);
}

export function errorFilter(column: SQLWrapper) {
  return and(isNotNull(column), sql`${column} <> ''`);
}

export function countStatus(column: SQLWrapper, status: RequestStatus) {
  return sql<number>`count(case when ${column} = ${status} then 1 end)`.mapWith(Number);
}

export function appCounts(column: SQLWrapper) {
  const [received, accepted, submitFailed, rejected] = requestStatuses;
  return {
    accepted: countStatus(column, accepted),
    submitFailed: countStatus(column, submitFailed),
    rejected: countStatus(column, rejected),
    received: countStatus(column, received),
  };
}

export function matchesConstraint(error: unknown, matches: (cause: Error) => boolean): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (matches(cause)) return true;
  }
  return false;
}

export function reportUpdate<T extends { createdAt: Date; updatedAt: Date }>(values: T, updatedAt?: Date) {
  const { createdAt: _createdAt, ...changes } = values;
  return { ...changes, updatedAt: updatedAt ?? new Date() };
}
