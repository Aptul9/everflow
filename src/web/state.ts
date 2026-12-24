import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Config } from '../core/config.ts';
import { chatDirectory, clientsFor, sourceAccounts, sourceEnabled } from '../core/policy.ts';
import { batchClients, batchMessages, batchPaused, boardColumn, detail, feedback, MUTE_FOREVER, parseWhy, pausedInputs, restorable } from '../core/tickets.ts';
import type { Column, Message, Stage } from '../core/tickets.ts';
import { modelChoice, readModelOptions } from '../core/settings.ts';
import { callViews } from '../core/calls.ts';
import { calendarDay, utc } from '../core/time.ts';
import { leadClient } from '../core/lead.ts';
import type { Health, LeadView, OverviewState, Reference, SkippedBatch, SourceMessage, TicketCard, TicketDetail, TriageBatch } from '../lib/web-types.ts';
import { relayAttachment } from './message-attachment.ts';

export { calendarDay };

const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp)$/i;

function message(row: Message): SourceMessage {
  let ref: Record<string, unknown> = {}, list: unknown = [];
  try { ref = JSON.parse(row.ref ?? '{}'); list = JSON.parse(row.attachments ?? '[]'); } catch { /* Source metadata is not executable. */ }
  const deleted = ref.deleted === true;
  const fetchable = relayAttachment(row.source, ref);
  const attachments = deleted || !Array.isArray(list) ? [] : list.flatMap((item: unknown, index) => {
    const value = item && typeof item === 'object' ? item as { name?: unknown; kind?: unknown } : {};
    if (typeof value.name !== 'string') return [];
    const known = value.kind === 'image' || value.kind === 'file';
    return [{ name: value.name, kind: value.kind === 'image' || IMAGE_NAME.test(value.name) ? 'image' as const : 'file' as const,
      url: fetchable && known ? `/api/message/${row.id}/attachment/${index + 1}` : null }];
  });
  return { id: row.id, source: row.source, sender: row.sender_name || row.sender, sent_at: row.sent_at,
    text: deleted ? '[Source message deleted]' : row.text, attachments };
}

const laterMessages = (db: DatabaseSync, ticket: number, since: string) => Number(db.prepare("SELECT COUNT(*) AS n FROM batch b JOIN message m ON m.batch=b.id WHERE b.ticket=? AND m.sender_is_me=0 AND m.stored_at>=?").get(ticket, since)!.n);

export function ticketDetail(db: DatabaseSync, id: number): TicketDetail {
  const view = detail(db, id);
  const row = view.ticket;
  const messages = view.messages.map(message);
  const related = view.related.map((row) => ({ ...message(row), conversation: row.conversation_title ?? '(untitled)' }));
  const timeline = view.timeline.map(({ id, at, kind, actor, body, link }) => ({ id, at, kind, actor, body, link }));
  const refs = (view.refs as unknown as (Reference & { ticket: number })[]).map(({ id, kind, key, url, seen_in }) => ({ id, kind, key, url, seen_in }))
    .sort((a, b) => b.id - a.id);
  const waiting = row.lifecycle === 'active' && row.approved_at ? db.prepare(`SELECT MIN(created_at) AS at FROM job WHERE ticket=?
    AND kind IN ('start_chat','forward') AND state='queued' AND turn_id IS NULL AND reserved_at IS NULL`).get(id)?.at : null;
  const ticket: TicketCard = { id: row.id, title: row.title, client: row.client, lifecycle: row.lifecycle,
    stage: row.lifecycle === 'dismissed' ? 'Dismissed' : row.lifecycle === 'done' ? 'Done' : view.stage,
    summary: row.summary, ask: row.ask, proposal: row.proposal, confidence: row.confidence, maybe_ticket: row.maybe_ticket,
    kb_notes: (JSON.parse(row.kb_notes) as unknown[]).filter((value): value is string => typeof value === 'string'),
    origin: row.origin === 'ai' ? 'ai' : null, created_at: row.created_at, last_activity_at: row.last_activity_at, closed_at: row.closed_at, report: row.report,
    report_line: row.report_line, session_id: row.session_id, chat_running: !!row.chat_running_at,
    asking: row.lifecycle === 'active' && row.asking ? String((JSON.parse(row.asking) as { text?: unknown }).text ?? '') : null, chat_waiting_since: typeof waiting === 'string' ? waiting : null, session_title: row.session_title, reason: timeline.find((event) => event.kind === 'triage')?.body ?? null,
    why: parseWhy(row.why), dismissed_by: row.dismissed_by === 'overview_chat' || row.dismissed_by === 'overview_refresh' ? row.dismissed_by : null, restorable: restorable(row), fresh: null,
    ...(row.lead ? { lead: row.lead, ...(row.lead === 'unrouted' && row.lead_related ? { lead_shared: true } : {}), later_at: row.later_at ?? null, ...(row.later_at ? { later_messages: laterMessages(db, id, row.later_at) } : {}) } : {}),
    ...(row.machine ? { machine: row.machine } : {}), timeline_revision: representation(timeline).etag, messages, related, refs };
  return { ticket, messages, refs, timeline };
}

function health(db: DatabaseSync, cfg: Config): Health[] {
  const saved = db.prepare('SELECT dependency,state,since,last_ok,last_error,detail FROM health ORDER BY dependency').all();
  const result = new Map<string, Health>();
  const sources = new Set([...Object.keys(cfg.windows), ...db.prepare('SELECT DISTINCT source FROM conversation ORDER BY source').all().map((row) => String(row.source))]);
  const scope = (name: string): Health['scope'] => name === 'daemon' ? 'daemon' : name.startsWith('provider:') ? 'provider'
    : name === 'opencode' || name.startsWith('opencode:') ? 'openchamber' : sources.has(name) ? 'source' : name.startsWith('jobs:') ? 'jobs' : 'account';
  for (const dependency of ['daemon', 'opencode', ...sources, ...cfg.triage.providers.map((id) => `provider:${id}`)]) {
    result.set(dependency, { dependency, scope: scope(dependency), state: 'unknown', since: null, last_ok: null, last_error: null });
  }
  for (const row of saved) {
    const detail = JSON.parse(String(row.detail ?? '{}')) as Record<string, unknown>;
    const coverage = detail.coverage === 'recent-topics' || detail.coverage === 'saved-history-replay' ? detail.coverage : undefined;
    const used = detail.usage && typeof detail.usage === 'object' ? Object.fromEntries(Object.entries(detail.usage as Record<string, unknown>)
      .filter(([key, value]) => (key === 'five_hour' || key === 'seven_day') && typeof value === 'number')) as NonNullable<Health['usage']> : {};
    result.set(String(row.dependency), { dependency: String(row.dependency), scope: scope(String(row.dependency)),
      state: row.state as Health['state'], since: row.since as string, last_ok: row.last_ok as string | null, last_error: row.last_error as string | null,
      ...(coverage ? { coverage } : {}), ...(typeof detail.observed_at === 'string' ? { observed_at: detail.observed_at } : {}),
      ...(Object.keys(used).length ? { usage: used } : {}) });
  }
  for (const source of sources) {
    if (!sourceEnabled(cfg, source)) result.set(source, { ...result.get(source)!, state: 'disabled' });
  }
  const paused = pausedInputs(db);
  const waiting = new Map(db.prepare(`SELECT c.source||':'||lower(c.account) AS input,COUNT(*) AS n FROM batch b JOIN conversation c ON c.id=b.conversation
    WHERE b.state='pending' AND b.outcome IN ('pending','triage','routed') GROUP BY input`).all().map((row) => [String(row.input), Number(row.n)]));
  for (const account of db.prepare(`SELECT source,account FROM conversation UNION SELECT source,account FROM cursor WHERE account<>'*' ORDER BY source,account`).all()) {
    const dependency = `${account.source}:${account.account}`;
    const key = `${account.source}:${String(account.account).toLowerCase()}`;
    const checkpoint = db.prepare('SELECT since FROM cursor WHERE source=? AND account=?').get(account.source!, account.account!);
    const row = result.get(dependency);
    const source = result.get(String(account.source));
    const allowed = sourceAccounts(cfg, String(account.source));
    const off = !sourceEnabled(cfg, String(account.source)) || allowed && !allowed.has(String(account.account).toLowerCase());
    result.set(dependency, { ...(row ?? { dependency, scope: 'account', state: 'unknown', since: null, last_ok: null, last_error: null }),
      ...(off ? { state: 'disabled' as const } : {}),
      ...(source?.coverage ? { coverage: source.coverage } : {}),
      checkpoint: checkpoint ? String(checkpoint.since) : null,
      paused: paused.has(key), waiting: paused.has(key) ? waiting.get(key) ?? 0 : 0, clients: clientsFor(cfg, String(account.account), []) });
  }
  if (!cfg.tickets.enabled) result.set('tickets', { dependency: 'tickets', scope: 'jobs', state: 'disabled', since: null, last_ok: null, last_error: null });
  return [...result.values()].sort((a, b) => a.dependency.localeCompare(b.dependency));
}

// The page reads without refining the schema: a database the daemon has not opened since calls exist has no table yet
const hasCalls = (db: DatabaseSync) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='call_prep'").get() !== undefined;

// The page reads a database the daemon may not have opened since leads exist
function leadViews(db: DatabaseSync, cfg: Config): LeadView[] {
  const clients = Object.keys(cfg.clients).filter((client) => cfg.clients[client]!.lead);
  if (!clients.length || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='lead_message'").get()) return [];
  return clients.map((client) => {
    const session = db.prepare('SELECT session_id,error FROM lead_session WHERE client=?').get(client);
    const waiting = db.prepare('SELECT COUNT(*) AS n,MIN(l.queued_at) AS since FROM lead_message l JOIN message m ON m.id=l.message AND m.batch=l.batch WHERE l.client=? AND l.settled_at IS NULL').get(client)!;
    return { client, session_id: (session?.session_id ?? null) as string | null, waiting: Number(waiting.n), since: waiting.since as string | null,
      routing: !!db.prepare("SELECT 1 FROM lead_turn WHERE client=? AND state IN ('prepared','admitted')").get(client), error: (session?.error ?? null) as string | null };
  });
}

export function readState(db: DatabaseSync, cfg: Config, at = new Date()): OverviewState {
  const day = calendarDay(at);
  const groups: OverviewState['groups'] = { needs_you: [], working: [], waiting_them: [], failed: [], done_today: [], skipped: [] };
  // Finished cards and skipped batches leave the board at the end of the local day they finished
  const midnight = new Date(at);
  midnight.setHours(0, 0, 0, 0);
  const shownSince = utc(midnight.toISOString());
  const finished = (row: { lifecycle?: unknown }) => row.lifecycle === 'done' || row.lifecycle === 'dismissed';
  // Only cards on show get their detail built: the page polls this every 10 s and closed tickets pile up.
  // Tickets of an Overview initiative show there, not on the board, and keep their finished cards for 7 days.
  const weekAgo = utc(new Date(midnight.getTime() - 6 * 86_400_000).toISOString());
  const rows = db.prepare('SELECT id,lifecycle,closed_at,cleared_at,initiative FROM ticket ORDER BY id').all();
  const shown = (row: (typeof rows)[number], since: string) => !finished(row) || !!row.closed_at && row.cleared_at === null && utc(String(row.closed_at)) >= since;
  const cards = (selected: typeof rows) => selected.map((row) => ticketDetail(db, Number(row.id)).ticket)
    .sort((a, b) => Number(b.lifecycle === 'proposed') - Number(a.lifecycle === 'proposed')
      || utc(b.last_activity_at ?? b.created_at).localeCompare(utc(a.last_activity_at ?? a.created_at)) || b.id - a.id);
  const board = cards(rows.filter((row) => row.initiative === null && shown(row, shownSince)));
  const aside = (ticket: TicketCard) => !!ticket.later_at && !finished(ticket);
  const later = board.filter(aside), tickets = board.filter((ticket) => !aside(ticket));
  // Same column function as the session title, so card and title never disagree
  const group: Record<Column, keyof OverviewState['groups']> = { 'Needs you': 'needs_you', Working: 'working', 'Waiting on them': 'waiting_them',
    Failed: 'failed', Done: 'done_today', Skipped: 'skipped' };
  const place = (target: OverviewState['groups'], list: readonly TicketCard[]) => { for (const ticket of list) target[group[boardColumn(ticket.stage as Stage, ticket.lifecycle)]].push(ticket); };
  place(groups, tickets);
  // The latest Overview run of each initiative: tickets it created show as new, those it changed as updated, until the next run
  const latest = (key: string): Record<string, unknown> => {
    try { return JSON.parse(String(db.prepare('SELECT value FROM setting WHERE key=?').get(key)?.value ?? '{}')) as Record<string, unknown>; } catch { return {}; }
  };
  const ids = (value: unknown) => new Set(Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number') : []);
  const initiatives: OverviewState['initiatives'] = Object.fromEntries(Object.keys(cfg.initiatives).map((id) => {
    const target: OverviewState['groups'] = { needs_you: [], working: [], waiting_them: [], failed: [], done_today: [], skipped: [] };
    const proposed = latest(`initiative.proposed:${id}`), reconciled = latest(`initiative.reconciled:${id}`);
    const since = typeof proposed.at === 'string' ? utc(proposed.at) : null;
    const made = new Set([...ids(proposed.tickets), ...ids(proposed.waits)]);
    const changed = new Set([...ids(proposed.waits), ...ids(proposed.answered), ...ids(reconciled.reworded), ...ids(reconciled.waits), ...ids(reconciled.answered)]);
    place(target, cards(rows.filter((row) => row.initiative === id && shown(row, weekAgo))).map((card): TicketCard => ({ ...card,
      fresh: made.has(card.id) && !!since && utc(card.created_at) >= since ? 'new' : changed.has(card.id) ? 'updated' : null })));
    return [id, target];
  }));
  const leads = leadViews(db, cfg);
  const skipped = db.prepare(`SELECT b.id,c.title,c.source,c.account,b.outcome,b.created_at,
    (SELECT t.reason FROM triage_log t WHERE t.batch=b.id ORDER BY t.id DESC LIMIT 1) AS reason FROM batch b JOIN conversation c ON c.id=b.conversation
    WHERE b.outcome IN ('not_on_us','backlog','answered','muted') AND b.cleared_at IS NULL AND COALESCE(b.done_at,b.created_at)>=?
    ORDER BY b.created_at DESC,b.id DESC`).all(shownSince).map((row) => ({
    id: Number(row.id), title: row.title as string | null, source: String(row.source), account: String(row.account),
    outcome: row.outcome as SkippedBatch['outcome'], created_at: String(row.created_at), reason: row.reason as string | null,
    ...(leads.length && leadClient(db, cfg, Number(row.id)) ? { lead: true } : {}),
    messages: batchMessages(db, Number(row.id)).reverse().map(message),
  }));
  const paused = pausedInputs(db);
  const triaging = db.prepare(`SELECT b.id,c.title,c.source,c.account,b.created_at,
    (SELECT j.state FROM job j WHERE j.kind='triage' AND json_extract(j.payload,'$.batch')=b.id AND j.state IN ('queued','running','parked') ORDER BY j.id DESC LIMIT 1) AS job
    FROM batch b JOIN conversation c ON c.id=b.conversation
    WHERE b.state='pending' AND b.ticket IS NULL AND b.outcome IN ('pending','triage') ORDER BY b.created_at DESC,b.id DESC`).all().map((row) => ({
    id: Number(row.id), title: row.title as string | null, source: String(row.source), account: String(row.account), created_at: String(row.created_at),
    job: row.job as TriageBatch['job'], clients: batchClients(db, cfg, Number(row.id)), held: !row.job && batchPaused(db, Number(row.id), paused),
    messages: batchMessages(db, Number(row.id)).reverse().map(message),
  }));
  const agents: OverviewState['agents'] = [
    ...triaging.filter((batch) => batch.job === 'running').map((batch) => ({ kind: 'triage' as const, clients: batch.clients, title: batch.title, ticket: null })),
    ...[...tickets, ...Object.values(initiatives).flatMap((target) => target.working)].filter((ticket) => ticket.chat_running && ticket.lifecycle === 'active').map((ticket) => ({ kind: 'chat' as const,
      clients: ticket.client ? [ticket.client] : [], title: ticket.title, ticket: ticket.id })),
  ];
  const muted = db.prepare('SELECT id,title,source,account,muted_until FROM conversation WHERE muted_until > ? ORDER BY muted_until,id').all(utc(at.toISOString()))
    .map((row) => ({ id: Number(row.id), title: row.title as string | null, source: String(row.source), account: String(row.account),
      until: String(row.muted_until), forever: row.muted_until === MUTE_FOREVER }));
  const jobs = db.prepare("SELECT id,kind,ticket,last_error,updated_at,payload FROM job WHERE state='parked' ORDER BY updated_at DESC,id DESC").all().map((row) => {
    const evidence = (JSON.parse(String(row.payload)) as { assessment_error?: { raw?: unknown; parse_error?: unknown } }).assessment_error;
    return { id: Number(row.id), kind: String(row.kind), ticket: row.ticket === null ? null : Number(row.ticket),
      last_error: row.last_error as string | null, updated_at: String(row.updated_at), raw: typeof evidence?.raw === 'string' ? evidence.raw : null,
      parse_error: typeof evidence?.parse_error === 'string' ? evidence.parse_error : null };
  });
  const quarantine = db.prepare('SELECT id,source,line,error,at,truncated FROM quarantine WHERE replayed_at IS NULL ORDER BY at DESC,id DESC').all()
    .map((row) => ({ id: Number(row.id), source: String(row.source), line: String(row.line), error: String(row.error), at: String(row.at), truncated: row.truncated === 1 }));
  const triage = db.prepare(`SELECT id,batch,at,reason,raw FROM triage_log t WHERE action='invalid'
    AND NOT EXISTS (SELECT 1 FROM triage_log v WHERE v.batch=t.batch AND v.id>t.id AND v.action IN ('new','update','skip'))
    AND NOT EXISTS (SELECT 1 FROM batch b WHERE b.id=t.batch AND b.outcome='forwarded') ORDER BY at DESC,id DESC`).all()
    .map((row) => ({ id: Number(row.id), batch: row.batch === null ? null : Number(row.batch), at: String(row.at),
      raw: row.raw as string | null, parse_error: row.reason as string | null }));
  return { tickets_enabled: cfg.tickets.enabled === true, chats_enabled: cfg.chats.enabled === true, day, groups, initiatives, skipped, triaging, agents, ...(leads.length ? { leads, later } : {}),
    models: { triage: modelChoice(db, cfg, 'triage'), chat: modelChoice(db, cfg, 'chat'), call: modelChoice(db, cfg, 'call'), options: readModelOptions(db), triage_routes: cfg.triage.providers },
    calls_enabled: cfg.calls.enabled === true, calls: cfg.calls.enabled && hasCalls(db) ? callViews(db, at, cfg.calls.lead_minutes) : [], chat_project: basename(cfg.opencode.directory || ''),
    chat_projects: Object.fromEntries(Object.keys(cfg.clients).map((client) => [client, basename(chatDirectory(cfg, client))])), muted,
    ...(cfg.web.chat_origin ? { chat_origin: cfg.web.chat_origin } : {}),
    health: health(db, cfg), problems: { jobs, quarantine, triage }, feedback: feedback(db) };
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

export function representation(value: unknown): { json: string; etag: string } {
  const json = canonicalJson(value);
  return { json, etag: `"${createHash('sha256').update(json).digest('hex')}"` };
}
