import type { DatabaseSync } from 'node:sqlite';
import type postgres from 'postgres';
import { classifyObservation, selectParent } from '../delivery-match.ts';
import type { Decision, Parent } from '../delivery-match.ts';
import type { GatewayRepositories, MatchStatus, PullState } from '../types.ts';

// A transaction program yields parameterized statements, never promises. The SQLite
// runner drives it synchronously from BEGIN IMMEDIATE through COMMIT, including errors.
interface Row {
  [column: string]: unknown;
}
type Param = string | number | null;
type Statement = { sql: string; params: Param[] };
type SavepointStep = { savepoint: string; program: Program<unknown> };
type Step = Statement | SavepointStep;
type Program<T> = Generator<Step, T, any>;
type Transaction = <T>(program: Program<T>) => Promise<T>;
type Repos = Pick<GatewayRepositories, 'inboxRepository' | 'pullStateRepository'>;
const SAFE_ERROR_NAMES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'SqliteError',
  'PostgresError',
  'AppError',
]);

function safeErrorName(error: unknown): string {
  return error instanceof Error && SAFE_ERROR_NAMES.has(error.name) ? error.name : 'ReconcileError';
}

function q(sql: string, ...params: Param[]): Statement {
  return { sql, params };
}
function asDate(value: unknown) {
  return value == null ? null : new Date(value as string | number);
}
function state(row: Row): PullState {
  return {
    providerName: String(row.provider_name),
    enabled: row.enabled === 1,
    minIntervalMs: Number(row.min_interval_ms),
    lastPulledAt: asDate(row.last_pulled_at),
    updatedAt: asDate(row.updated_at)!,
  };
}

function repositories(pg: boolean, tx: Transaction): Repos {
  const time = (d: Date | null) => d && (pg ? d.toISOString() : d.getTime());
  const lock = pg ? ' FOR UPDATE' : '';
  const epoch = pg ? 'to_timestamp(0)' : '0';
  function* existing(r: Row): Program<(ReturnType<typeof observation> & { requestId: string }) | undefined> {
    const [row] = yield q(
      'SELECT request_id, delivery_status, receive_time FROM delivery_reports WHERE provider_name=? AND provider_request_id=?' +
        lock,
      String(r.provider_name),
      String(r.provider_request_id),
    );
    return row && { ...observation(row), requestId: String(row.request_id) };
  }
  function observation(r: Row) {
    return {
      deliveryStatus: String(r.delivery_status),
      receiveTime: asDate(r.receive_time),
    };
  }
  function* reconcile(r: Row): Program<Decision> {
    const name = String(r.provider_name),
      id = String(r.provider_request_id);
    const rows = (yield q(
      'SELECT request_id,mobile FROM message_requests WHERE provider_name=? AND provider_request_id=?',
      name,
      id,
    )) as Row[];
    const candidates = new Map<string, Parent>(
      rows.map((p) => [String(p.request_id), { requestId: String(p.request_id), mobile: String(p.mobile) }]),
    );
    const parent = selectParent([...candidates.values()], r.phone_normalized as string | null);
    if ('status' in parent) return parent;
    const item = observation(r),
      decision = classifyObservation(parent, item, yield* existing(r));
    if (decision.status !== 'matched') return decision;
    const summary = (typeof r.raw_summary === 'string' ? JSON.parse(r.raw_summary) : r.raw_summary) as Record<
      string,
      unknown
    >;
    const received = time(asDate(r.received_at));
    const updated = yield q(
      `INSERT INTO delivery_reports (request_id,provider_name,provider_request_id,phone,delivery_status,receive_time,sms_count,diff_status,raw_payload,created_at,updated_at)
 VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider_name,provider_request_id) DO UPDATE SET delivery_status=excluded.delivery_status,receive_time=excluded.receive_time,
 sms_count=excluded.sms_count,diff_status=excluded.diff_status,raw_payload=excluded.raw_payload,updated_at=excluded.updated_at
 WHERE delivery_reports.request_id=excluded.request_id AND ((delivery_reports.delivery_status='pending' AND excluded.delivery_status IN ('failed','delivered'))
 OR (delivery_reports.delivery_status=excluded.delivery_status AND COALESCE(excluded.receive_time,${epoch}) >= COALESCE(delivery_reports.receive_time,${epoch}))) RETURNING id`,
      parent.requestId,
      name,
      id,
      parent.mobile,
      item.deliveryStatus,
      time(item.receiveTime),
      Number(r.sms_count),
      JSON.stringify(summary.diffStatus ?? []),
      JSON.stringify(summary),
      received,
      received,
    );
    if (updated.length === 1) return decision;
    const current = yield* existing(r);
    if (!current) throw new Error('Conditional delivery upsert returned no row');
    const lost = classifyObservation(parent, item, current);
    return lost.status === 'matched' ? { ...lost, status: 'ignored_stale' } : lost;
  }
  return {
    inboxRepository: {
      persistInboxBatch(batchId, name, items, receivedAt) {
        return tx(
          (function* () {
            for (const [i, r] of items.entries())
              yield q(
                `INSERT INTO delivery_report_inbox
 (batch_id,seq_no,provider_name,provider_request_id,phone_masked,phone_normalized,delivery_status,receive_time,sms_count,match_status,raw_summary,received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
                batchId,
                i,
                name,
                r.providerRequestId,
                r.phoneMasked,
                r.phoneNormalized,
                r.deliveryStatus,
                time(r.receiveTime),
                r.smsCount,
                r.matchStatus,
                JSON.stringify(r.rawSummary),
                time(receivedAt),
              );
          })(),
        );
      },
      reconcileInboxItems(batchId) {
        return tx(
          (function* (): Program<MatchStatus[]> {
            const rows = yield q(
              `SELECT * FROM delivery_report_inbox WHERE match_status IN ('pending','unmatched')${batchId === undefined ? '' : ' AND batch_id=?'} ORDER BY id${lock}`,
              ...(batchId === undefined ? [] : [batchId]),
            );
            const states: MatchStatus[] = [];
            for (const [i, r] of rows.entries()) {
              const sp = `sp_item_${i}`;
              try {
                const status = (yield {
                  savepoint: sp,
                  program: (function* (): Program<MatchStatus> {
                    const decision = yield* reconcile(r);
                    yield q(
                      'UPDATE delivery_report_inbox SET match_status=?,matched_request_id=? WHERE id=?',
                      decision.status,
                      decision.requestId,
                      Number(r.id),
                    );
                    return decision.status;
                  })(),
                }) as MatchStatus;
                states.push(status);
              } catch (error) {
                yield q(
                  "UPDATE delivery_report_inbox SET match_status='error',matched_request_id=NULL WHERE id=?",
                  Number(r.id),
                );
                states.push('error');
                console.error(
                  JSON.stringify({
                    event: 'delivery_reconcile_error',
                    inboxId: r.id,
                    errorName: safeErrorName(error),
                  }),
                );
              }
            }
            return states;
          })(),
        );
      },
    },
    pullStateRepository: {
      list() {
        return tx(
          (function* (): Program<PullState[]> {
            return (yield q('SELECT * FROM provider_pull_state ORDER BY provider_name')).map(state);
          })(),
        );
      },
      control(name, enabled, interval, now, defaultInterval = 60000) {
        return tx(
          (function* (): Program<PullState> {
            const rows = yield q(
              `INSERT INTO provider_pull_state (provider_name,enabled,min_interval_ms,updated_at) VALUES (?,?,?,?)
 ON CONFLICT(provider_name) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at${interval === undefined ? '' : ',min_interval_ms=excluded.min_interval_ms'} RETURNING *`,
              name,
              Number(enabled),
              interval ?? defaultInterval,
              time(now),
            );
            return state(rows[0]);
          })(),
        );
      },
      reserve(name, now) {
        return tx(
          (function* (): Program<'disabled' | 'claimed' | 'cooldown'> {
            const [row] = yield q('SELECT * FROM provider_pull_state WHERE provider_name=?' + lock, name);
            if (!row || row.enabled !== 1) return 'disabled';
            const last = asDate(row.last_pulled_at);
            if (last && now.getTime() - last.getTime() < Math.max(30000, Number(row.min_interval_ms)))
              return 'cooldown';
            yield q(
              'UPDATE provider_pull_state SET last_pulled_at=?,updated_at=? WHERE provider_name=?',
              time(now),
              time(now),
              name,
            );
            return 'claimed';
          })(),
        );
      },
    },
  };
}

export function sqliteDeliveryRepositories(db: DatabaseSync, begin: <T>(fn: () => T) => T): Repos {
  function runSync<T>(program: Program<T>): T {
    let step = program.next();
    while (!step.done) {
      let value: unknown;
      try {
        if ('savepoint' in step.value) {
          const sp = step.value.savepoint;
          db.exec(`SAVEPOINT ${sp}`);
          try {
            value = runSync(step.value.program);
            db.exec(`RELEASE SAVEPOINT ${sp}`);
          } catch (innerError) {
            db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
            db.exec(`RELEASE SAVEPOINT ${sp}`);
            throw innerError;
          }
        } else {
          value = db.prepare(step.value.sql).all(...step.value.params);
        }
      } catch (error) {
        step = program.throw(error);
        continue;
      }
      step = program.next(value);
    }
    return step.value;
  }
  return repositories(false, async (program) => begin(() => runSync(program)));
}
export function pgDeliveryRepositories(client: postgres.Sql): Repos {
  async function runOn<T>(sql: postgres.TransactionSql, program: Program<T>): Promise<T> {
    let step = program.next();
    while (!step.done) {
      let value: unknown;
      try {
        if ('savepoint' in step.value) {
          const sub = step.value.program;
          const wrapped = (await sql.savepoint(async (spSql) => ({
            result: await runOn(spSql, sub),
          }))) as { result: unknown };
          value = wrapped.result;
        } else {
          let n = 0;
          const statement = step.value.sql.replace(/\?/g, () => `$${++n}`);
          value = await sql.unsafe(statement, step.value.params);
        }
      } catch (error) {
        step = program.throw(error);
        continue;
      }
      step = program.next(value);
    }
    return step.value;
  }
  async function run<T>(program: Program<T>): Promise<T> {
    // postgres.js unwraps array results from begin; wrap generic result in an object.
    const { result } = await client.begin(async (sql) => ({
      result: await runOn(sql, program),
    }));
    return result;
  }
  return repositories(true, run);
}
