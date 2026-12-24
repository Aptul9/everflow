import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { clientMachine } from './policy.ts';
import { openDb, transaction } from './db.ts';
import { utc } from './time.ts';
import type { ErrorClass, JobKind, JobState } from './types.ts';

export type JobPayload = Record<string, unknown>;
export type RetryAfter = number | string | null | undefined;
export type BackoffPolicy = Pick<Config['jobs'], 'backoff_initial_seconds' | 'backoff_max_seconds' | 'backoff_jitter'>;

export interface Failure {
  error_class: ErrorClass;
  message: string;
  retry_after: RetryAfter;
}

export interface Job {
  id: number;
  kind: JobKind;
  key: string;
  ticket: number | null;
  payload: JobPayload;
  state: JobState;
  attempts: number;
  failures: number;
  next_at: string;
  lease_until: string | null;
  lease_token: string | null;
  run_id: string | null;
  lease_seconds: number | null;
  reserved_at: string | null;
  turn_id: number | null;
  merged_into: number | null;
  error_class: ErrorClass | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function readJob(db: DatabaseSync, id: number): Job {
  const row = db.prepare('SELECT * FROM job WHERE id=?').get(id)!;
  return { ...row, payload: JSON.parse(String(row.payload)) } as unknown as Job;
}

function afterSeconds(at: string, seconds: number): string {
  const stamp = utc(at);
  const micros = BigInt(Date.parse(stamp)) * 1000n + BigInt(stamp.slice(23, 26)) + BigInt(Math.ceil(seconds * 1_000_000));
  const remainder = (micros % 1000n + 1000n) % 1000n;
  return utc(new Date(Number((micros - remainder) / 1000n)).toISOString().replace('Z', `${String(remainder).padStart(3, '0')}Z`));
}

const fence = "id=? AND state='running' AND lease_token=? AND run_id=? AND lease_until>?";

export function owns(db: DatabaseSync, job: Job, at: string): boolean {
  return db.prepare(`SELECT 1 FROM job WHERE ${fence}`).get(job.id, job.lease_token, job.run_id, at) !== undefined;
}

function payloadText(payload: JobPayload): string {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('Job payload must be a JSON object');
  const text = JSON.stringify(payload, (_key, value: unknown) => {
    if (value === undefined || ['function', 'symbol', 'bigint'].includes(typeof value)
      || typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Job payload must contain only JSON values');
    return value;
  });
  const saved: unknown = JSON.parse(text);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new TypeError('Job payload must be a JSON object');
  return text;
}

function batchIds(value: unknown, field: string): number[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw new TypeError(`Invalid ${field}`);
  return [...new Set(value as number[])];
}

function forwardPayload(payload: JobPayload): JobPayload {
  const batches = batchIds(payload.batch_ids, 'batch_ids');
  const result: JobPayload = { ...payload, batch_ids: batches };
  if (payload.pending_batch_ids !== undefined) {
    result.pending_batch_ids = batchIds(payload.pending_batch_ids, 'pending_batch_ids').filter((id) => !batches.includes(id));
  }
  return result;
}

function mergeForward(db: DatabaseSync, head: Job, incoming: JobPayload, at: string): void {
  const batches = batchIds(head.payload.batch_ids, 'batch_ids');
  const tail = [...new Set([...batchIds(head.payload.pending_batch_ids, 'pending_batch_ids'),
    ...batchIds(incoming.batch_ids, 'batch_ids'), ...batchIds(incoming.pending_batch_ids, 'pending_batch_ids')])];
  let payload: JobPayload;
  if (head.turn_id !== null) payload = { ...head.payload, pending_batch_ids: tail.filter((id) => !batches.includes(id)) };
  else {
    const { pending_batch_ids: _pending, ...saved } = head.payload;
    payload = { ...saved, batch_ids: [...new Set([...batches, ...tail])] };
  }
  db.prepare('UPDATE job SET payload=?,updated_at=? WHERE id=?').run(payloadText(payload), at, head.id);
}

export function enqueue(db: DatabaseSync, kind: JobKind, key: string, payload: JobPayload, ticket?: number): number {
  const at = utc();
  const incoming = JSON.parse(payloadText(payload)) as JobPayload;
  const normalized = kind === 'forward' ? forwardPayload(incoming) : incoming;
  return transaction(db, () => {
    if (normalized.chain_job !== undefined) {
      const root = Number.isSafeInteger(normalized.chain_job) && Number(normalized.chain_job) > 0
        ? db.prepare('SELECT ticket FROM job WHERE id=?').get(Number(normalized.chain_job)) : undefined;
      if (!root || ticket === undefined || root.ticket !== ticket) throw new TypeError('Continuation must belong to its root job ticket');
    }
    const existing = db.prepare('SELECT id,kind,ticket,merged_into FROM job WHERE key=?').get(key);
    if (existing) {
      if (existing.kind !== kind || existing.ticket !== (ticket ?? null)) throw new Error(`Job key ${key} belongs to different work`);
      const target = readJob(db, Number(existing.merged_into ?? existing.id));
      if (kind === 'forward' && normalized.chain_job === undefined && target.state === 'parked') mergeForward(db, target, normalized, at);
      return target.id;
    }
    const parked = kind === 'forward' && normalized.chain_job === undefined && ticket !== undefined
      ? db.prepare("SELECT id FROM job WHERE kind='forward' AND ticket=? AND state='parked' ORDER BY id LIMIT 1").get(ticket) : undefined;
    const target = parked ? Number(parked.id) : null;
    const saved = db.prepare(`INSERT INTO job(kind,key,ticket,payload,state,merged_into,next_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(kind, key, ticket ?? null, payloadText(normalized), target === null ? 'queued' : 'cancelled', target, at, at, at);
    if (target !== null) mergeForward(db, readJob(db, target), normalized, at);
    return target ?? Number(saved.lastInsertRowid);
  });
}

// A parked collector holds the ticket's input but not its sync, which reads the chat on: a later reply with a valid STATUS
// settles one parked on a reply without it or on a spent recovery budget (chat.ts finishReport)
const parkedCollector = (job: string) => `(${job}.kind='collect' AND ${job}.state='parked')`;

// reading: SQL condition under which a parked collector does not count, true for a sync
function pendingInputSql(ticket: string, except: string, reading = '0'): string {
  return `(EXISTS (SELECT 1 FROM job input WHERE input.ticket=${ticket} AND input.id<>${except}
      AND input.kind IN ('triage','start_chat','forward','collect')
      AND (input.state IN ('queued','running','parked') OR input.reserved_at IS NOT NULL AND input.turn_id IS NULL)
      AND NOT (${reading} AND ${parkedCollector('input')}))
    OR EXISTS (SELECT 1 FROM turn WHERE ticket=${ticket} AND state IN ('prepared','admitted','running'))
    OR EXISTS (SELECT 1 FROM batch WHERE ticket=${ticket} AND state IN ('pending','prepared','delivered'))
    OR EXISTS (SELECT 1 FROM message m JOIN ticket_conversation l ON l.conversation=m.conversation
      WHERE l.ticket=${ticket} AND l.kind IN ('primary','linked') AND m.batch IS NULL))`;
}

export function hasPendingInput(db: DatabaseSync, ticket: number, except = -1, reading = false): boolean {
  return db.prepare(`SELECT 1 WHERE ${pendingInputSql('$ticket', '$except', reading ? '1' : '0')}`).get({ ticket, except }) !== undefined;
}

// Where a ticket's chat runs, '' for this machine: where it was opened, before that its client's machine. ?1: machinesOf
const placeOf = (ticket: string) => `CASE WHEN ${ticket}.session_id IS NOT NULL THEN COALESCE(${ticket}.machine,'') ELSE COALESCE((SELECT value FROM json_each(?1) WHERE key=${ticket}.client),'') END`;
const machinesOf = (cfg?: Pick<Config, 'clients'>) => JSON.stringify(Object.fromEntries(Object.keys(cfg?.clients ?? {}).flatMap((client) => {
  const machine = clientMachine(cfg!, client);
  return machine ? [[client, machine]] : [];
})));

// After a restart, unfinished input holds new input back until it is reconciled. Not a recovery waiting out its rate limit, nor
// the input of a ticket put aside: neither moves on its own soon, and other tickets do not wait for it
export function holdsInput(db: DatabaseSync, id: number, at?: string, cfg?: Pick<Config, 'clients'>): boolean {
  // Another machine may stay off for days: its chats have their own slots and never hold the rest
  return !db.prepare(`SELECT 1 FROM job j JOIN ticket t ON t.id=j.ticket WHERE j.id=?2 AND ${placeOf('t')}<>''`).get(machinesOf(cfg), id)
    && !db.prepare(`SELECT 1 FROM job j JOIN turn t ON t.id=j.turn_id WHERE j.id=? AND j.state='queued' AND j.next_at>? AND t.kind='recovery' AND t.state='prepared'`).get(id, utc(at))
    && !db.prepare("SELECT 1 FROM job j JOIN ticket t ON t.id=j.ticket WHERE j.id=? AND j.state='queued' AND j.kind IN ('start_chat','forward') AND t.later_at IS NOT NULL").get(id)
    // Put aside and resumed since: it gave its slot back and nothing of it was sent, so it is new input itself
    && !db.prepare("SELECT 1 FROM job WHERE id=? AND state='queued' AND kind IN ('start_chat','forward') AND turn_id IS NULL AND reserved_at IS NULL").get(id);
}

export function reclaimExpired(db: DatabaseSync, at?: string): void {
  const now = utc(at);
  db.prepare(`UPDATE job SET state='queued',lease_until=NULL,lease_token=NULL,run_id=NULL,updated_at=?
    WHERE state='running' AND lease_until<=?`).run(now, now);
  // A daemon that died while a ticket was put aside: its unsent input waits without a slot
  db.prepare(`UPDATE job SET reserved_at=NULL WHERE state='queued' AND turn_id IS NULL AND reserved_at IS NOT NULL AND kind IN ('start_chat','forward')
    AND ticket IN (SELECT id FROM ticket WHERE later_at IS NOT NULL)`).run();
}

export function claim(db: DatabaseSync, cfg: Config, runId: string, at?: string, options: { runtime?: boolean; inputReady?: boolean } = {}): Job | null {
  if (!runId) throw new TypeError('A nonempty run id is required');
  return transaction(db, () => {
    const now = utc(at);
    reclaimExpired(db, now);
    const triage = Number(db.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='triage' AND state='running'").get()!.n);
    // Each sync or archive reads a chat history from OpenCode on the page's own thread: uncapped, they starved both
    const maintenance = Number(db.prepare("SELECT COUNT(*) AS n FROM job WHERE kind IN ('sync','archive','purge') AND state='running'").get()!.n);
    const full = JSON.stringify([...reservations(db, cfg)].filter(([, held]) => held >= cfg.jobs.turn_concurrency).map(([place]) => place));
    const row = db.prepare(`WITH ordered AS (
      SELECT job.*,COALESCE(json_extract(payload,'$.chain_job'),id) AS fifo FROM job)
      SELECT j.id FROM ordered j WHERE j.state='queued' AND j.next_at<=?2
      AND NOT EXISTS (SELECT 1 FROM ordered earlier WHERE earlier.ticket=j.ticket
        AND (earlier.fifo<j.fifo OR earlier.fifo=j.fifo AND earlier.id<j.id)
        AND earlier.state IN ('queued','running','parked')
        AND NOT (j.kind='sync' AND ${parkedCollector('earlier')})
        ${options.runtime ? "AND (earlier.kind NOT IN ('sync','archive','purge') OR earlier.state='running')" : ''})
      AND (j.kind<>'triage' OR ?3<?4)
      AND (j.kind NOT IN ('start_chat','forward') OR NOT EXISTS (SELECT 1 FROM ticket aside WHERE aside.id=j.ticket AND aside.later_at IS NOT NULL))
      AND (j.kind NOT IN ('start_chat','forward') OR j.reserved_at IS NOT NULL OR j.turn_id IS NOT NULL OR json_extract(j.payload,'$.force')=1
        OR COALESCE((SELECT ${placeOf('k')} FROM ticket k WHERE k.id=j.ticket),'') NOT IN (SELECT value FROM json_each(?5)))
      AND (j.kind NOT IN ('sync','archive','purge') OR ?6<?7)
      ${options.runtime ? `AND (j.kind<>'triage' OR ?8=1)
        AND (j.kind NOT IN ('start_chat','forward') OR j.turn_id IS NOT NULL OR j.reserved_at IS NOT NULL OR ?9=1 OR json_extract(j.payload,'$.force')=1 AND ?10=1)
        AND (j.kind NOT IN ('sync','archive','purge') OR j.ticket IS NULL OR NOT ${pendingInputSql('j.ticket', 'j.id', "j.kind='sync'")})` : ''}
      ORDER BY j.fifo,j.id LIMIT 1`).get(machinesOf(cfg), now, triage, cfg.jobs.triage_concurrency, full, maintenance, cfg.jobs.maintenance_concurrency,
        ...(options.runtime ? [Number(cfg.tickets.enabled), Number(cfg.tickets.enabled && cfg.chats.enabled && options.inputReady !== false),
          Number(cfg.tickets.enabled && cfg.chats.enabled)] : []));
    if (!row) return null;
    const id = Number(row.id);
    db.prepare(`UPDATE job SET state='running',lease_until=?,lease_token=?,run_id=?,lease_seconds=?,updated_at=?,
      reserved_at=CASE WHEN kind IN ('start_chat','forward') AND turn_id IS NULL THEN COALESCE(reserved_at,?) ELSE reserved_at END WHERE id=?`)
      .run(afterSeconds(now, cfg.jobs.lease_seconds), randomUUID(), runId, cfg.jobs.lease_seconds, now, now, id);
    return readJob(db, id);
  });
}

export function renew(db: DatabaseSync, id: number, leaseToken: string, at?: string): boolean {
  return transaction(db, () => {
    const now = utc(at);
    const row = db.prepare("SELECT lease_seconds FROM job WHERE id=? AND state='running' AND lease_token=? AND lease_until>?")
      .get(id, leaseToken, now);
    if (!row || typeof row.lease_seconds !== 'number' || row.lease_seconds <= 0) return false;
    db.prepare('UPDATE job SET lease_until=?,updated_at=? WHERE id=?')
      .run(afterSeconds(now, Number(row.lease_seconds)), now, id);
    return true;
  });
}

const leaseLost = Symbol('lease lost');

export function complete(db: DatabaseSync, job: Job, effects: (db: DatabaseSync) => void, clock: () => string = utc): boolean {
  try {
    return transaction(db, () => {
      if (!owns(db, job, utc(clock()))) return false;
      const result: unknown = effects(db);
      if (result && typeof (result as { then?: unknown }).then === 'function') {
        throw new TypeError('Completion effects must be synchronous');
      }
      const now = utc(clock());
      const updated = db.prepare(`UPDATE job SET state='done',lease_until=NULL,lease_token=NULL,run_id=NULL,reserved_at=NULL,updated_at=? WHERE ${fence}`)
        .run(now, job.id, job.lease_token, job.run_id, now);
      if (!updated.changes) throw leaseLost;
      return true;
    });
  } catch (error) {
    if (error === leaseLost) return false;
    throw error;
  }
}

export function defer(db: DatabaseSync, job: Job, nextAt: string, payload?: JobPayload, clock: () => string = utc): boolean {
  const next = utc(nextAt);
  const saved = payload === undefined ? null : payloadText(payload);
  return transaction(db, () => {
    const now = utc(clock());
    return db.prepare(`UPDATE job SET state='queued',next_at=?,payload=COALESCE(?,payload),lease_until=NULL,lease_token=NULL,
      run_id=NULL,updated_at=? WHERE ${fence}`)
      .run(next, saved, now, job.id, job.lease_token, job.run_id, now).changes !== 0;
  });
}

export function retry(db: DatabaseSync, id: number, options: { queued?: boolean } = {}): void {
  const now = utc();
  const changed = db.prepare(`UPDATE job SET state='queued',attempts=0,failures=0,error_class=NULL,last_error=NULL,next_at=?,
    lease_until=NULL,lease_token=NULL,run_id=NULL,updated_at=? WHERE id=? AND
    (state='parked' OR ?=1 AND state='queued' AND failures>0 AND error_class IS NOT NULL)`).run(now, now, id, Number(options.queued === true)).changes;
  if (!changed) throw new Error(`Job ${id} is not ${options.queued ? 'parked or failed queued work' : 'parked'}`);
}

// Start now on a card whose chat input is not sent yet: that input skips the chat slots and the restart hold, keeping its ticket's order
export function startNow(db: DatabaseSync, ticket: number): number {
  const now = utc();
  return Number(db.prepare(`UPDATE job SET payload=json_set(payload,'$.force',json('true')),next_at=?,updated_at=?
    WHERE ticket=? AND kind IN ('start_chat','forward') AND state='queued' AND turn_id IS NULL AND reserved_at IS NULL`).run(now, now, ticket).changes);
}

export function park(db: DatabaseSync, id: number, reason: string): void {
  const job = readJob(db, id);
  if (maintenance(job.kind)) throw new Error(`Cannot park maintenance job ${id}`);
  const changed = db.prepare(`UPDATE job SET state='parked',last_error=?,lease_until=NULL,lease_token=NULL,run_id=NULL,updated_at=?
    WHERE id=? AND state IN ('queued','running','parked')`).run(reason, utc(), id).changes;
  if (!changed) throw new Error(`Job ${id} cannot be parked`);
}

function records(error: unknown): Record<string, unknown>[] {
  const seen = new Set<unknown>();
  const queue = [error];
  const result: Record<string, unknown>[] = [];
  for (const value of queue) {
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      queue.push(...value);
      continue;
    }
    const record = value as Record<string, unknown>;
    result.push(record);
    for (const key of ['cause', 'error', 'errors', 'data', 'detail', 'details', 'response']) queue.push(record[key]);
    // a provider error relayed by OpenCode keeps the upstream body as text, Retry-After included
    if (typeof record.body === 'string') queue.push(jsonBody(record.body));
  }
  return result;
}

function jsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const networkCodes = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET']);
const programmingErrors = new Set(['TypeError', 'ReferenceError', 'SyntaxError', 'RangeError', 'EvalError', 'URIError']);

function errorMessage(error: unknown, nodes = records(error)): string {
  const message = nodes.find((node) => typeof node.message === 'string')?.message;
  if (typeof message === 'string') return message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

// OpenCode answered 404 on the session itself: the chat was deleted
export const sessionGone = (error: unknown) => records(error).some((node) => node.resource === 'session' || node.type === 'session.not-found');

export function classify(error: unknown): Failure {
  const nodes = records(error);
  const freshSignIn = nodes.some((node) => node.fresh_sign_in === true || node.auth_refreshed === true);
  const session = nodes.some((node) => node.resource === 'session' || node.type === 'session.not-found');
  const statuses = nodes.flatMap((node) => [node.status, node.statusCode, node.status_code])
    .filter((value) => typeof value === 'number' || typeof value === 'string' && /^\d{3}$/.test(value)).map(Number);
  let errorClass: ErrorClass = 'unknown';
  if (nodes.some((node) => node.type === 'provider.no-route' || node.type === 'session.not-found'
    || node.type === 'model.invalid-decision' && node.repaired === true)) errorClass = 'job';
  else if (statuses.some((status) => status === 400 || status === 403 || status === 401 && freshSignIn || status === 404 && session)) errorClass = 'job';
  else if (statuses.some((status) => status === 408 || status === 429 || status >= 500 && status <= 599)) errorClass = 'dependency';
  else if (nodes.some((node) => {
    const code = String(node.code ?? '');
    const com = [node.code, node.hresult, node.errno].some((value) => {
      const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
      return Number.isInteger(number) && ((number >>> 0) === 0x800706BA || (number >>> 0) === 0x80010001);
    });
    const sqlite = typeof node.errcode === 'number' && ((node.errcode & 255) === 5 || (node.errcode & 255) === 6);
    return networkCodes.has(code) || /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code) || com || sqlite
      || node.name === 'TimeoutError' || node.name === 'AbortError' || node.type === 'provider.transport' || node.type === 'provider.rate-limit';
  })) errorClass = 'dependency';
  else if (nodes.some((node) => programmingErrors.has(String(node.name)))) errorClass = 'job';

  let retryAfter: RetryAfter;
  for (const node of nodes) {
    const milliseconds = typeof node.retryAfterMs === 'number' && Number.isFinite(node.retryAfterMs) && node.retryAfterMs >= 0
      ? node.retryAfterMs / 1000 : undefined;
    const direct = node.retry_after ?? node.retryAfter ?? milliseconds;
    const headers = node.headers;
    const header = headers instanceof Headers ? headers.get('retry-after') : headers && typeof headers === 'object'
      ? Object.entries(headers).find(([key]) => key.toLowerCase() === 'retry-after')?.[1] : undefined;
    const value = direct ?? header;
    if (typeof value === 'number' || typeof value === 'string') {
      retryAfter = value;
      break;
    }
  }
  return { error_class: errorClass, message: errorMessage(error, nodes), retry_after: retryAfter };
}

// Delay is in seconds. Retry-After accepts delta seconds or an HTTP-date.
export function backoff(failures: number, policy: BackoffPolicy, retryAfter: RetryAfter, randomValue: number, at?: string): number {
  const initial = policy.backoff_initial_seconds;
  const cap = policy.backoff_max_seconds;
  const jitter = policy.backoff_jitter;
  if (!Number.isSafeInteger(initial) || initial <= 0 || !Number.isSafeInteger(cap) || cap < initial
    || !Number.isFinite(jitter) || jitter < 0 || jitter > 1) throw new RangeError('Invalid backoff policy');
  if (!Number.isSafeInteger(failures) || failures < 0) throw new RangeError('Invalid failures counter');
  if (!Number.isFinite(randomValue) || randomValue < 0 || randomValue > 1) throw new RangeError('Invalid random value');
  let floor = 0;
  if (typeof retryAfter === 'number') {
    if (!Number.isFinite(retryAfter)) throw new RangeError('Invalid Retry-After seconds');
    floor = retryAfter;
  } else if (typeof retryAfter === 'string') {
    const value = retryAfter.trim();
    floor = /^\d+$/.test(value) ? Number(value) : (Date.parse(value) - Date.parse(utc(at))) / 1000;
    if (!Number.isFinite(floor)) floor = 0;
  }
  const base = Math.min(cap, initial * 2 ** Math.min(Math.max(0, failures - 1), 30));
  return Math.max(Math.max(0, floor), Math.min(cap, base * (1 - jitter + 2 * jitter * randomValue)));
}

function maintenance(kind: JobKind): boolean {
  return kind === 'sync' || kind === 'archive' || kind === 'purge';
}

export function healthError(db: DatabaseSync, cfg: Config, dependency: string, error: unknown, at?: string, source = false): void {
  const now = utc(at);
  transaction(db, () => {
    const row = db.prepare('SELECT state,since,detail FROM health WHERE dependency=?').get(dependency);
    const detail = row ? JSON.parse(String(row.detail)) as Record<string, unknown> : {};
    const previous = Number.isSafeInteger(detail.consecutive_errors) && Number(detail.consecutive_errors) > 0
      ? Number(detail.consecutive_errors) : 0;
    const count = previous + 1;
    const state = source || count >= cfg.jobs.dependency_failure_threshold ? 'failing' : 'retrying';
    const since = previous && (row?.state === 'retrying' || row?.state === 'failing') ? String(row.since) : now;
    db.prepare(`INSERT INTO health(dependency,state,since,last_error,detail) VALUES (?,?,?,?,?)
      ON CONFLICT(dependency) DO UPDATE SET state=excluded.state,since=excluded.since,last_error=excluded.last_error,detail=excluded.detail`)
      .run(dependency, state, since, errorMessage(error), JSON.stringify({ ...detail, consecutive_errors: count }));
  });
}

export function healthOk(db: DatabaseSync, dependency: string, at?: string, detail: Record<string, unknown> = {}): void {
  const now = utc(at);
  transaction(db, () => {
    const row = db.prepare('SELECT detail FROM health WHERE dependency=?').get(dependency);
    const previous = row ? JSON.parse(String(row.detail)) as Record<string, unknown> : {};
    db.prepare(`INSERT INTO health(dependency,state,since,last_ok,detail) VALUES (?,'ok',?,?,?)
      ON CONFLICT(dependency) DO UPDATE SET state='ok',since=excluded.since,last_ok=excluded.last_ok,last_error=NULL,detail=excluded.detail`)
      .run(dependency, now, now, JSON.stringify({ ...previous, ...detail, consecutive_errors: 0 }));
  });
}

export interface FailOptions {
  dependency?: string;
  at?: string;
  randomValue?: number;
}

export function fail(db: DatabaseSync, cfg: Config, job: Job, error: unknown, options: FailOptions = {}): boolean {
  return transaction(db, () => {
    if (!owns(db, job, utc(options.at))) return false;
    const current = readJob(db, job.id);
    const failure = classify(error);
    const failures = current.failures + 1;
    const attempts = current.attempts + (failure.error_class === 'dependency' ? 0 : 1);
    const parked = !maintenance(current.kind) && (failure.error_class === 'job'
      || failure.error_class === 'unknown' && attempts >= cfg.jobs.max_attempts);
    const now = utc(options.at);
    const next = parked ? now : afterSeconds(now, backoff(failures, cfg.jobs, failure.retry_after, options.randomValue ?? Math.random(), now));
    const updated = db.prepare(`UPDATE job SET state=?,attempts=?,failures=?,next_at=?,error_class=?,last_error=?,lease_until=NULL,
      lease_token=NULL,run_id=NULL,updated_at=? WHERE ${fence}`)
      .run(parked ? 'parked' : 'queued', attempts, failures, next, failure.error_class, failure.message, now,
        job.id, job.lease_token, job.run_id, now);
    if (!updated.changes) return false;
    const dependency = options.dependency ?? (maintenance(current.kind) ? `jobs:${current.kind}` : undefined);
    if (dependency) healthError(db, cfg, dependency, failure.message, now);
    return true;
  });
}

// The chat slots taken on each machine: turn_concurrency counts per machine, so a slow or absent one takes none from the others
function reservations(db: DatabaseSync, cfg: Pick<Config, 'clients'>): Map<string, number> {
  // An admitted turn whose collector saw it asking Antonio a question holds no slot: it can wait on him for hours
  return new Map(db.prepare(`SELECT place,COUNT(*) AS n FROM (
    SELECT ${placeOf('k')} AS place FROM job j LEFT JOIN ticket k ON k.id=j.ticket WHERE j.reserved_at IS NOT NULL AND j.turn_id IS NULL
    UNION ALL SELECT ${placeOf('k')} FROM turn t LEFT JOIN ticket k ON k.id=t.ticket WHERE t.state IN ('admitted','running') AND NOT EXISTS (SELECT 1 FROM job c WHERE c.kind='collect'
      AND c.ticket=t.ticket AND json_extract(c.payload,'$.turn')=t.id AND json_extract(c.payload,'$.asking')=1)
      OR t.state='prepared' AND t.reserved_at IS NOT NULL) GROUP BY place`).all(machinesOf(cfg)).map((row) => [String(row.place), Number(row.n)]));
}

export function reserveTurn(db: DatabaseSync, cfg: Config, job: Job, turnId: number, at?: string): boolean {
  return transaction(db, () => {
    const now = utc(at);
    if (!owns(db, job, now)) return false;
    const current = readJob(db, job.id);
    const turn = db.prepare('SELECT ticket,state,reserved_at FROM turn WHERE id=?').get(turnId);
    if (!turn || turn.ticket !== current.ticket) throw new Error('Turn must belong to the job ticket');
    if (current.turn_id !== null) {
      if (current.turn_id !== turnId) throw new Error(`Job ${job.id} is already bound to a different turn`);
      return true;
    }
    if (turn.state === 'done' || turn.state === 'cancelled') throw new Error('Cannot reserve a terminal turn');
    if (db.prepare('SELECT id FROM job WHERE turn_id=?').get(turnId)) throw new Error('Turn is already bound to another job');
    const held = current.reserved_at !== null || turn.reserved_at !== null || turn.state === 'admitted' || turn.state === 'running';
    const place = String(db.prepare(`SELECT ${placeOf('k')} AS place FROM ticket k WHERE k.id=?2`).get(machinesOf(cfg), Number(turn.ticket))!.place);
    if (!held && (reservations(db, cfg).get(place) ?? 0) >= cfg.jobs.turn_concurrency) return false;
    db.prepare('UPDATE turn SET reserved_at=COALESCE(reserved_at,?) WHERE id=?').run(now, turnId);
    db.prepare(`UPDATE job SET turn_id=?,reserved_at=COALESCE(reserved_at,?),updated_at=? WHERE ${fence}`)
      .run(turnId, now, now, job.id, job.lease_token, job.run_id, now);
    return true;
  });
}

export interface Renewal extends Disposable {
  readonly lost: boolean;
  readonly error: unknown;
  stop(): void;
}

export function startRenewal(cfg: Config, job: Job, onLost?: (error: unknown) => void): Renewal {
  if (!job.lease_token || !job.run_id || job.state !== 'running') throw new TypeError('A claimed job is required for renewal');
  const db = openDb(cfg.db.path);
  let stopped = false;
  let lost = false;
  let error: unknown;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    db.close();
  };
  const timer = setInterval(() => {
    try {
      if (renew(db, job.id, job.lease_token!)) return;
      error = new Error(`Job ${job.id} lease lost`);
    } catch (failure) {
      error = failure;
    }
    lost = true;
    stop();
    onLost?.(error);
  }, cfg.jobs.renew_seconds * 1000);
  timer.unref();
  return { get lost() { return lost; }, get error() { return error; }, stop, [Symbol.dispose]: stop };
}
