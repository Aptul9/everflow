import type { DatabaseSync } from 'node:sqlite';
import type { Config } from './config.ts';
import { transaction } from './db.ts';
import { enqueue } from './jobs.ts';
import { attachBatch, batchClients, batchMessages, boardColumn, dismiss, stage, TicketError } from './tickets.ts';
import type { Message, Ticket } from './tickets.ts';
import { utc } from './time.ts';

// The lead of a client routes its relevant messages: triage queues them here, the lead's chat settles each one by command,
// and a settled message is a normal batch of a normal ticket. This module holds the queue and the commands, no network.

export type LeadAction = 'assign' | 'open' | 'you' | 'skip' | 'unrouted';
export interface QueuedMessage {
  message: number; client: string; batch: number; queued_at: string; held_seconds: number; turn: number | null;
  settled_at: string | null; action: LeadAction | null; ticket: number | null; reason: string | null; note: string | null;
}

export const ROUTE_MINUTES = 15;
// On a turn's last_error: Everflow took it back itself (chat.ts haltTurns)
export const HALTED = 'everflow.halted';

const conflict = (message: string) => new TicketError('ticket.conflict', message);
const invalid = (message: string) => new TicketError('ticket.invalid-input', message);

function ticketRow(db: DatabaseSync, id: number): Ticket {
  const row = db.prepare('SELECT * FROM ticket WHERE id=?').get(id);
  if (!row) throw new TicketError('ticket.not-found', `Ticket ${id} not found`);
  return row as unknown as Ticket;
}

function clientTicket(db: DatabaseSync, client: string, id: number): Ticket {
  const row = ticketRow(db, id);
  if (row.client !== client) throw invalid(`Ticket ${id} is not a ticket of ${client}`);
  if (row.merged_into !== null) throw conflict(`Ticket ${id} was joined into #${row.merged_into}; use #${row.merged_into}`);
  return row;
}

function event(db: DatabaseSync, ticket: number, at: string, kind: 'triage' | 'status' | 'comment' | 'merge', body: string): void {
  const seq = Number(db.prepare('SELECT COALESCE(MAX(id),0)+1 AS seq FROM timeline').get()!.seq);
  db.prepare('INSERT INTO timeline(ticket,at,kind,actor,body,event_key) VALUES (?,?,?,?,?,?)').run(ticket, at, kind, 'lead', body, `lead:${ticket}:${seq}`);
}

// The one client with a lead a batch belongs to; null sends the batch down the usual path
export function leadClient(db: DatabaseSync, cfg: Pick<Config, 'clients'>, batch: number): string | null {
  // Part of a split batch may name no address of the client any more: what it was given to says whose it is
  const known = db.prepare(`SELECT t.client FROM batch b JOIN ticket t ON t.id=b.ticket WHERE b.id=?1 AND t.lead IS NOT NULL
    UNION SELECT client FROM lead_message WHERE batch=?1`).get(batch)?.client;
  if (typeof known === 'string' && cfg.clients[known]?.lead) return known;
  const clients = batchClients(db, cfg, batch);
  return clients.length === 1 && cfg.clients[clients[0]!]?.lead ? clients[0]! : null;
}

// Open tickets of a client whose lead is on are its jobs, made by hand or before the switch included; with the lead off they
// are ordinary tickets again and what waited for the lead goes back to triage
export function syncLeads(db: DatabaseSync, cfg: Pick<Config, 'clients'>): void {
  const on = JSON.stringify(Object.keys(cfg.clients).filter((client) => cfg.clients[client]!.lead));
  if (on === '[]' && !db.prepare('SELECT 1 FROM ticket WHERE lead IS NOT NULL LIMIT 1').get() && !db.prepare('SELECT 1 FROM lead_message WHERE settled_at IS NULL LIMIT 1').get()) return;
  transaction(db, () => {
    db.prepare("UPDATE ticket SET lead='job' WHERE lead IS NULL AND lifecycle IN ('proposed','active') AND client IN (SELECT value FROM json_each(?))").run(on);
    db.prepare("UPDATE ticket SET lead=NULL,later_at=NULL,halt=NULL WHERE lead IS NOT NULL AND lifecycle IN ('proposed','active') AND client NOT IN (SELECT value FROM json_each(?))").run(on);
    db.prepare(`UPDATE batch SET outcome='pending' WHERE state='pending' AND outcome='lead'
      AND id IN (SELECT batch FROM lead_message WHERE settled_at IS NULL AND client NOT IN (SELECT value FROM json_each(?)))`).run(on);
    db.prepare('DELETE FROM lead_message WHERE settled_at IS NULL AND client NOT IN (SELECT value FROM json_each(?))').run(on);
  });
}

// Antonio's own messages are context: they follow the messages around them and need no settling.
// A message queued again (it was edited) keeps the job it had, so the lead is told where it went the first time.
export function queueForLead(db: DatabaseSync, client: string, batch: number, at?: string): void {
  transaction(db, () => {
    const now = utc(at);
    db.prepare("UPDATE batch SET state='pending',outcome='lead',ticket=NULL,done_at=NULL WHERE id=?").run(batch);
    const queue = db.prepare(`INSERT INTO lead_message(message,client,batch,queued_at) VALUES (?,?,?,?)
      ON CONFLICT(message) DO UPDATE SET client=excluded.client,batch=excluded.batch,queued_at=excluded.queued_at,held_seconds=0,turn=NULL,
        settled_at=NULL,action=NULL,reason=NULL,note=NULL`);
    for (const message of batchMessages(db, batch)) if (!message.sender_is_me && message.batch === batch) queue.run(message.id, client, batch, now);
  });
}

// Input a job was closed on without reading it goes back to the lead. A request quoted from another job's message stays that
// job's, so the part the closed one never read becomes a card of its own
export function returnToLead(db: DatabaseSync, client: string, batch: number, at?: string): void {
  transaction(db, () => {
    const now = utc(at), ticket = Number(db.prepare('SELECT ticket FROM batch WHERE id=?').get(batch)!.ticket);
    const messages = batchMessages(db, batch), shared = messages.filter((message) => message.batch !== batch);
    if (shared.length) {
      const title = String(ticketRow(db, ticket).title);
      const id = Number(db.prepare("INSERT INTO ticket(title,client,summary,lifecycle,lead,lead_related,created_at,last_activity_at) VALUES (?,?,?,'proposed','unrouted',?,?,?)")
        .run(`Not read before #${ticket} closed: ${title}`.slice(0, 200), client, shared.map((message) => message.text ?? '').join('\n').slice(0, 1_000), ticket, now, now).lastInsertRowid);
      shareMessages(db, shared.map((message) => message.id), { ticket: id, state: 'done', outcome: 'proposed' }, now);
      event(db, id, now, 'triage', `#${ticket} closed before its chat read these messages; their first job keeps them too`);
    }
    if (messages.some((message) => message.batch === batch && !message.sender_is_me)) queueForLead(db, client, batch, now);
    else db.prepare("UPDATE batch SET state='done',outcome='closed',done_at=? WHERE id=?").run(now, batch);
  });
}

function queued(db: DatabaseSync, client: string, messages: readonly number[]): QueuedMessage[] {
  if (!messages.length) throw invalid('At least one message id is required');
  return [...new Set(messages)].map((id) => {
    const row = db.prepare('SELECT * FROM lead_message WHERE message=?').get(id) as unknown as QueuedMessage | undefined;
    if (!row || row.client !== client) throw invalid(`Message ${id} was not given to the lead of ${client}`);
    if (db.prepare('SELECT batch FROM message WHERE id=?').get(id)?.batch !== row.batch && !row.settled_at) {
      throw conflict(`Message ${id} was edited after this delivery and will be delivered again; leave it out`);
    }
    return row;
  });
}

// The message is this ticket's own input or quoted there
const holds = (db: DatabaseSync, ticket: number, message: number) => batchMessagesOf(db, ticket).has(message);
const batchMessagesOf = (db: DatabaseSync, ticket: number) => new Set(db.prepare(`SELECT m.id FROM batch b JOIN message m ON m.batch=b.id WHERE b.ticket=?1
  UNION SELECT s.message FROM batch b JOIN lead_share s ON s.batch=b.id WHERE b.ticket=?1`).all(ticket).map((row) => Number(row.id)));

// The ticket an identical command made the first time
function madeBefore(db: DatabaseSync, client: string, kind: 'job' | 'you', title: string, messages: readonly number[]): number | null {
  const row = db.prepare("SELECT id FROM ticket WHERE client=? AND lead=? AND title=? AND lifecycle IN ('proposed','active') ORDER BY id DESC").all(client, kind, title)
    .find((ticket) => messages.every((message) => holds(db, Number(ticket.id), message)));
  return row ? Number(row.id) : null;
}

const openRow = (row: QueuedMessage) => row.settled_at === null || row.action === 'skip';

function refuseUnrouted(rows: readonly QueuedMessage[]): void {
  const late = rows.find((row) => row.action === 'unrouted');
  if (late) throw conflict(`Message ${late.message} waited more than ${ROUTE_MINUTES} minutes and is now ticket #${late.ticket} (Not routed); use lead move to take it from there`);
}

interface Placement { ticket: number | null; state: 'pending' | 'done'; outcome: string }

// Gives the messages to a ticket as batches. A batch given away whole keeps its identity; part of one, or one a chat already
// received (fresh), moves to a new batch, since a turn's input never changes. Own messages follow the last message around them.
function place(db: DatabaseSync, messages: readonly number[], to: Placement, now: string, fresh = false): void {
  const groups = new Map<number, number[]>();
  for (const id of messages) {
    const batch = Number(db.prepare('SELECT batch FROM message WHERE id=?').get(id)!.batch);
    groups.set(batch, [...groups.get(batch) ?? [], id]);
  }
  for (const [source, named] of groups) {
    const rest = batchMessages(db, source).filter((message) => !named.includes(message.id));
    const whole = rest.every((message) => !!message.sender_is_me);
    let target = source;
    if (!whole || fresh) {
      const conversation = db.prepare('SELECT conversation FROM batch WHERE id=?').get(source)!.conversation!;
      target = Number(db.prepare("INSERT INTO batch(conversation,state,created_at,outcome) VALUES (?,'pending',?,'lead')").run(conversation, now).lastInsertRowid);
      for (const id of whole ? [...named, ...rest.map((message) => message.id)] : named) db.prepare('UPDATE message SET batch=? WHERE id=?').run(target, id);
      // Nothing left to send of an input that waited: its queued forward finds it corrected and sends without it
      if (whole) db.prepare("UPDATE batch SET state='done',outcome='corrected',done_at=? WHERE id=? AND state='pending'").run(now, source);
    }
    db.prepare('UPDATE batch SET ticket=?,state=?,outcome=?,done_at=? WHERE id=?').run(to.ticket, to.state, to.outcome, to.state === 'done' ? now : null, target);
    for (const id of named) db.prepare('UPDATE lead_message SET batch=? WHERE message=?').run(target, id);
    if (to.ticket !== null) attachBatch(db, target, to.ticket, now);
  }
}

// The second request in a message that already has its job: the other ticket quotes it, the first stays its owner
export function shareMessages(db: DatabaseSync, messages: readonly number[], to: Placement & { ticket: number }, at?: string): void {
  transaction(db, () => {
    const now = utc(at);
    const conversations = new Map<number, number[]>();
    for (const id of messages) {
      if (db.prepare('SELECT 1 FROM lead_share s JOIN batch b ON b.id=s.batch WHERE s.message=? AND b.ticket=?').get(id, to.ticket)) continue;
      const conversation = Number(db.prepare('SELECT conversation FROM message WHERE id=?').get(id)!.conversation);
      conversations.set(conversation, [...conversations.get(conversation) ?? [], id]);
    }
    for (const [conversation, ids] of conversations) {
      const batch = Number(db.prepare('INSERT INTO batch(conversation,ticket,state,outcome,created_at,done_at) VALUES (?,?,?,?,?,?)')
        .run(conversation, to.ticket, to.state, to.outcome, now, to.state === 'done' ? now : null).lastInsertRowid);
      for (const id of ids) db.prepare('INSERT INTO lead_share(batch,message) VALUES (?,?)').run(batch, id);
      attachBatch(db, batch, to.ticket, now);
    }
  });
}

function settle(db: DatabaseSync, messages: readonly number[], action: LeadAction, ticket: number | null, now: string, fields: { reason?: string; note?: string } = {}): void {
  for (const id of messages) db.prepare('UPDATE lead_message SET settled_at=?,action=?,ticket=?,reason=?,note=? WHERE message=?')
    .run(now, action, ticket, fields.reason ?? null, fields.note?.trim() || null, id);
}

// Input for a job goes to its chat; for a ticket not started yet it waits on the card
const jobPlacement = (ticket: Ticket): Placement & { ticket: number } => ticket.lifecycle === 'active'
  ? { ticket: ticket.id, state: 'pending', outcome: 'routed' } : { ticket: ticket.id, state: 'done', outcome: 'proposed' };

function daysBefore(at: string, days: number): string { return utc(new Date(Date.parse(at) - days * 86_400_000).toISOString()); }

// The ticket ready to take input, reopened when it was closed within reopen_days
function receiving(db: DatabaseSync, cfg: Pick<Config, 'jobs'>, client: string, id: number, now: string): Ticket {
  const row = clientTicket(db, client, id);
  if (row.lead === 'you') throw invalid(`Ticket ${id} is a personal ticket with no chat; use lead you --ticket ${id}`);
  if (row.lifecycle === 'proposed' || row.lifecycle === 'active') return row;
  if (!row.closed_at || utc(row.closed_at) < daysBefore(now, cfg.jobs.reopen_days)) {
    throw conflict(`Ticket ${id} was closed more than ${cfg.jobs.reopen_days} days ago; open a new job and name it as related`);
  }
  db.prepare('UPDATE ticket SET lifecycle=?,report=NULL,cleared_at=NULL,last_activity_at=? WHERE id=?').run(row.approved_at ? 'active' : 'proposed', now, id);
  event(db, id, now, 'status', 'Reopened by the lead');
  return ticketRow(db, id);
}

function give(db: DatabaseSync, rows: readonly QueuedMessage[], ticket: Ticket, action: 'assign' | 'open', now: string, note?: string): void {
  const open = rows.filter(openRow).map((row) => row.message);
  const shared = rows.filter((row) => !openRow(row) && row.ticket !== ticket.id).map((row) => row.message);
  if (open.length) {
    place(db, open, jobPlacement(ticket), now);
    settle(db, open, action, ticket.id, now, note === undefined ? {} : { note });
  }
  if (shared.length) {
    shareMessages(db, shared, jobPlacement(ticket), now);
    if (note?.trim()) noteForJob(db, ticket.id, note, now);
  }
}

// Longer notes did the job's own thinking in the replay; its agent reads the messages itself
export const NOTE_CHARS = 300;
function checkNote(note?: string): void {
  if (note && note.trim().length > NOTE_CHARS) throw invalid(`The note has ${note.trim().length} characters, at most ${NOTE_CHARS}: only what the job cannot see in its messages`);
}

export function assignMessages(db: DatabaseSync, cfg: Pick<Config, 'jobs'>, client: string, messages: readonly number[], ticket: number,
  options: { note?: string; urgent?: boolean } = {}, at?: string): number {
  checkNote(options.note);
  return transaction(db, () => {
    const now = utc(at);
    const rows = queued(db, client, messages);
    refuseUnrouted(rows);
    if (rows.every((row) => !openRow(row) && holds(db, ticket, row.message))) {
      const note = options.note?.trim();
      if (note && !rows.some((row) => row.note === note) && !db.prepare('SELECT 1 FROM lead_note WHERE ticket=? AND text=?').get(ticket, note)) noteForJob(db, ticket, note, now);
      if (options.urgent) resumeTicket(db, ticket, now, 'Resumed: urgent input');
      return ticket;
    }
    const target = receiving(db, cfg, client, ticket, now);
    give(db, rows, target, 'assign', now, options.note);
    if (options.urgent) resumeTicket(db, ticket, now, 'Resumed: urgent input');
    return ticket;
  });
}

export interface JobFields { title: string; summary: string; ask: string; note?: string; related?: number; move?: boolean }

export function openJob(db: DatabaseSync, cfg: Pick<Config, 'jobs'>, client: string, messages: readonly number[], fields: JobFields, at?: string): number {
  const title = fields.title.trim().slice(0, 200);
  if (!title) throw invalid('A job needs a title');
  checkNote(fields.note);
  return transaction(db, () => {
    const now = utc(at);
    const rows = queued(db, client, messages);
    // The same command again: the job it opened the first time
    const made = rows.some(openRow) ? null : madeBefore(db, client, 'job', title, rows.map((row) => row.message));
    if (made !== null) return made;
    if (!fields.move) refuseUnrouted(rows);
    if (fields.related !== undefined) clientTicket(db, client, fields.related);
    const id = Number(db.prepare(`INSERT INTO ticket(title,client,summary,ask,lifecycle,lead,lead_related,created_at,approved_at,approval_note,last_activity_at)
      VALUES (?,?,?,?,'active','job',?,?,?,'',?)`).run(title, client, fields.summary.trim(), fields.ask.trim(), fields.related ?? null, now, now, now).lastInsertRowid);
    db.prepare("INSERT INTO timeline(ticket,at,kind,actor,body,event_key) VALUES (?,?,'triage','lead',?,?)").run(id, now, `Opened by the lead${fields.related === undefined ? '' : `, related to #${fields.related}`}`, `lead-open:ticket:${id}`);
    if (fields.move) {
      take(db, rows, ticketRow(db, id), now);
      settle(db, rows.map((row) => row.message), 'open', id, now, fields.note === undefined ? {} : { note: fields.note });
    } else give(db, rows, ticketRow(db, id), 'open', now, fields.note);
    enqueue(db, 'start_chat', `start:ticket:${id}`, {}, id);
    return id;
  });
}

// A request only Antonio can carry out: a card in Needs you, with no chat. ticket: the open one it repeats
export function makePersonal(db: DatabaseSync, client: string, fields: { title: string; summary: string; ticket?: number | null }, at?: string): number {
  const title = fields.title.trim().slice(0, 200);
  if (!title) throw invalid('A personal ticket needs a title');
  return transaction(db, () => {
    const now = utc(at);
    if (fields.ticket) {
      const row = clientTicket(db, client, fields.ticket);
      if (row.lead !== 'you' || row.lifecycle !== 'proposed') throw invalid(`Ticket ${row.id} is not an open personal ticket`);
      db.prepare('UPDATE ticket SET title=?,summary=?,last_activity_at=? WHERE id=?').run(title, fields.summary.trim(), now, row.id);
      return row.id;
    }
    return Number(db.prepare("INSERT INTO ticket(title,client,summary,lifecycle,lead,created_at,last_activity_at) VALUES (?,?,?,'proposed','you',?,?)")
      .run(title, client, fields.summary.trim(), now, now).lastInsertRowid);
  });
}

export function personalTicket(db: DatabaseSync, client: string, messages: readonly number[], fields: { title: string; summary: string; ticket?: number | null }, at?: string): number {
  return transaction(db, () => {
    const now = utc(at);
    const rows = queued(db, client, messages);
    refuseUnrouted(rows);
    const made = rows.some(openRow) ? null : madeBefore(db, client, 'you', fields.title.trim().slice(0, 200), rows.map((row) => row.message));
    if (made !== null && (fields.ticket ?? made) === made) return made;
    const id = makePersonal(db, client, fields, now);
    const to = { ticket: id, state: 'done' as const, outcome: 'proposed' };
    const open = rows.filter(openRow).map((row) => row.message);
    if (open.length) { place(db, open, to, now); settle(db, open, 'you', id, now); }
    const shared = rows.filter((row) => !openRow(row) && row.ticket !== id).map((row) => row.message);
    if (shared.length) shareMessages(db, shared, to, now);
    return id;
  });
}

export function skipMessages(db: DatabaseSync, client: string, messages: readonly number[], reason: string, at?: string): void {
  if (!reason.trim()) throw invalid('A reason is required');
  transaction(db, () => {
    const now = utc(at);
    const rows = queued(db, client, messages);
    refuseUnrouted(rows);
    const given = rows.find((row) => !openRow(row));
    if (given) throw conflict(`Message ${given.message} is already on #${given.ticket}`);
    const open = rows.filter((row) => row.action !== 'skip').map((row) => row.message);
    if (!open.length) return;
    place(db, open, { ticket: null, state: 'done', outcome: 'not_on_us' }, now);
    settle(db, open, 'skip', null, now, { reason: reason.trim() });
    for (const batch of new Set(open.map((id) => Number(db.prepare('SELECT batch FROM message WHERE id=?').get(id)!.batch)))) {
      db.prepare(`INSERT INTO triage_log(batch,conversation,at,relevant,assigned_to_me,action,reason,raw) SELECT id,conversation,?,0,0,'skip',?,'{"by":"lead"}' FROM batch WHERE id=?`)
        .run(now, reason.trim(), batch);
    }
  });
}

// Text Everflow or the lead leaves for a job, sent with its next input or on its own
export function noteForJob(db: DatabaseSync, ticket: number, text: string, at?: string): void {
  db.prepare('INSERT INTO lead_note(ticket,text,at) VALUES (?,?,?)').run(ticket, text.trim(), utc(at));
}

export const noteForwards = (db: DatabaseSync) => db.prepare(`SELECT DISTINCT n.ticket FROM lead_note n JOIN ticket t ON t.id=n.ticket WHERE n.turn IS NULL
  AND t.lifecycle='active' AND t.approved_at IS NOT NULL AND t.later_at IS NULL ORDER BY n.ticket`).all().map((row) => Number(row.ticket));

const openedByLead = (db: DatabaseSync, ticket: number) => !!db.prepare('SELECT 1 FROM timeline WHERE event_key=?').get(`lead-open:ticket:${ticket}`);
// What the lead made and Antonio neither started nor wrote in: only that may a routing command close
const leadsOwn = (db: DatabaseSync, ticket: Ticket) => !ticket.owner_wrote_at && (ticket.lead !== 'job' ? ticket.lifecycle === 'proposed' : openedByLead(db, ticket.id) && selfStarted(db, ticket));

const inputLeft = (db: DatabaseSync, ticket: number) => db.prepare('SELECT id FROM batch WHERE ticket=?').all(ticket)
  .some((batch) => batchMessages(db, Number(batch.id)).some((message) => !message.sender_is_me));

// Moves messages off the tickets that hold them. A job left with no input of its own stops; one with other work is told to drop these.
function take(db: DatabaseSync, rows: readonly QueuedMessage[], target: Ticket, now: string): void {
  const moving = rows.filter((row) => row.ticket !== target.id || openRow(row));
  const texts = new Map(moving.map((row) => [row.message, db.prepare('SELECT * FROM message WHERE id=?').get(row.message) as unknown as Message]));
  place(db, moving.map((row) => row.message), jobPlacement(target), now, true);
  for (const source of new Set(moving.flatMap((row) => row.ticket !== null && !openRow(row) ? [row.ticket] : []))) {
    const owner = ticketRow(db, source);
    if (owner.lifecycle === 'done' || owner.lifecycle === 'dismissed') continue;
    if (!inputLeft(db, source) && leadsOwn(db, owner)) dismiss(db, source, `Its messages were for #${target.id}`, now, 'agent');
    else if (owner.lead !== 'you') {
      noteForJob(db, source, `These messages were not for this job and now belong to #${target.id}. Drop what you did with them:\n${moving.filter((row) => row.ticket === source)
        .map((row) => { const message = texts.get(row.message)!; return `- ${utc(message.sent_at).slice(0, 16)}Z ${message.sender_name || message.sender || message.source}: ${(message.text ?? '').replace(/\s+/g, ' ').slice(0, 200)}`; }).join('\n')}`, now);
    }
    if (owner.lead !== 'you') db.prepare('UPDATE ticket SET halt=? WHERE id=?').run('move', source);
  }
}

export function moveMessages(db: DatabaseSync, cfg: Pick<Config, 'jobs'>, client: string, messages: readonly number[], target: number, at?: string): number {
  return transaction(db, () => {
    const now = utc(at);
    const rows = queued(db, client, messages).filter((row) => openRow(row) || row.ticket !== target);
    if (!rows.length) return target;
    take(db, rows, receiving(db, cfg, client, target, now), now);
    settle(db, rows.map((row) => row.message), 'assign', target, now);
    return target;
  });
}

// Two jobs that are the same work: the source closes into the target, which gets its messages and its last report
export function joinJobs(db: DatabaseSync, cfg: Pick<Config, 'jobs'>, client: string, source: number, target: number, at?: string): number {
  return transaction(db, () => {
    const now = utc(at);
    if (source === target) throw invalid('Cannot join a job into itself');
    const from = ticketRow(db, source);
    if (from.merged_into === target) return target;
    clientTicket(db, client, source);
    if (from.lead === 'you') throw invalid(`Ticket ${source} is a personal ticket`);
    if (from.owner_wrote_at) throw conflict(`Antonio has written in the chat of #${source}; tell both jobs with lead note that they overlap instead`);
    if (from.lifecycle !== 'proposed' && !leadsOwn(db, from)) throw conflict(`Antonio started #${source} himself; tell both jobs with lead note that they overlap instead`);
    const to = receiving(db, cfg, client, target, now);
    const inputs = db.prepare('SELECT id FROM batch WHERE ticket=? ORDER BY id').all(source).flatMap((batch) => batchMessages(db, Number(batch.id)))
      .filter((message) => !message.sender_is_me && message.batch !== null).map((message) => message.id);
    const own = inputs.filter((id) => ticketRow(db, Number(db.prepare('SELECT b.ticket FROM message m JOIN batch b ON b.id=m.batch WHERE m.id=?').get(id)?.ticket ?? source)).id === source);
    if (own.length) {
      place(db, own, jobPlacement(to), now, true);
      for (const id of own) db.prepare("UPDATE lead_message SET ticket=?,action='assign' WHERE message=?").run(target, id);
    }
    const quoted = inputs.filter((id) => !own.includes(id) && !holds(db, target, id));
    if (quoted.length) shareMessages(db, quoted, jobPlacement(to), now);
    if (from.lifecycle === 'proposed' || from.lifecycle === 'active') dismiss(db, source, `Same work as #${target}`, now, 'agent');
    db.prepare("UPDATE ticket SET lifecycle='done',merged_into=?,halt='move' WHERE id=?").run(target, source);
    event(db, source, now, 'merge', `Joined into #${target}`);
    event(db, target, now, 'merge', `Joined #${source} into this job`);
    noteForJob(db, target, `Job #${source} "${from.title}" was the same work and is now part of this one.${from.report_line ? ` Its last report: ${from.report_line}` : ''}`, now);
    return target;
  });
}

// A job no one has approved: opened by the lead, also once the lead is off, or a ticket of its client without Antonio's Start
export const selfStarted = (db: DatabaseSync, ticket: Pick<Ticket, 'id' | 'lead'>) => (ticket.lead === 'job' || openedByLead(db, ticket.id))
  && !db.prepare('SELECT 1 FROM timeline WHERE event_key=?').get(`approval:ticket:${ticket.id}`);

export const pendingNotes = (db: DatabaseSync, ticket: number) => db.prepare('SELECT id,text FROM lead_note WHERE ticket=? AND turn IS NULL ORDER BY id').all(ticket)
  .map((row) => ({ id: Number(row.id), text: String(row.text) }));

// What the lead wrote for the messages of these batches
export const batchNotes = (db: DatabaseSync, batches: readonly number[]) => db.prepare(`SELECT DISTINCT note FROM lead_message WHERE note IS NOT NULL
  AND batch IN (SELECT value FROM json_each(?)) ORDER BY settled_at`).all(JSON.stringify([...batches])).map((row) => String(row.note));

// Antonio's own messages in the chats that feed a job, after a moment: he may have answered by himself
export function ownReplies(db: DatabaseSync, ticket: number, since: string): Message[] {
  return (db.prepare(`SELECT * FROM message WHERE sender_is_me=1 AND sent_at>? AND conversation IN (SELECT conversation FROM batch WHERE ticket=?)
    ORDER BY sent_at DESC,id DESC LIMIT 20`).all(utc(since), ticket) as unknown as Message[]).reverse();
}

// Antonio puts a card aside: its turn stops, new input attaches without one, until he resumes it or urgent input does
export function putLater(db: DatabaseSync, ticket: number, at?: string): number {
  return transaction(db, () => {
    const now = utc(at), row = ticketRow(db, ticket);
    if (!row.lead || row.lifecycle !== 'active' && row.lead !== 'you' || row.lifecycle !== 'active' && row.lifecycle !== 'proposed') throw conflict(`Ticket ${ticket} is not an open job or personal ticket of a lead`);
    if (row.later_at) return ticket;
    db.prepare('UPDATE ticket SET later_at=?,halt=? WHERE id=?').run(now, row.session_id ? 'later' : row.halt ?? null, ticket);
    // Input not sent yet waits without holding a chat slot
    db.prepare("UPDATE turn SET reserved_at=NULL WHERE ticket=? AND state='prepared' AND id IN (SELECT turn_id FROM job WHERE ticket=? AND state='queued')").run(ticket, ticket);
    db.prepare("UPDATE job SET reserved_at=NULL WHERE ticket=? AND state='queued' AND kind IN ('start_chat','forward')").run(ticket);
    event(db, ticket, now, 'status', 'Put aside for later');
    return ticket;
  });
}

// Stop on a job: its turn is interrupted and it closes with Antonio's reason, which the lead reads in its job list
export function stopJob(db: DatabaseSync, ticket: number, reason = '', at?: string): number {
  return transaction(db, () => {
    dismiss(db, ticket, reason, at);
    db.prepare("UPDATE ticket SET later_at=NULL,halt=CASE WHEN session_id IS NULL THEN NULL ELSE 'stop' END WHERE id=?").run(ticket);
    return ticket;
  });
}

const RECHECK = 'This job was put aside and now goes on. Time has passed: check your earlier findings and drafts again before you show or use them.';

export function resumeTicket(db: DatabaseSync, ticket: number, at?: string, reason = 'Resumed'): number {
  return transaction(db, () => {
    const now = utc(at), row = ticketRow(db, ticket);
    if (!row.later_at) return ticket;
    db.prepare('UPDATE ticket SET later_at=NULL,halt=CASE WHEN halt=\'later\' THEN NULL ELSE halt END,last_activity_at=? WHERE id=?').run(now, ticket);
    // Not taken back yet: the turn goes on, and a later failure of it is a real one
    if (row.halt === 'later') db.prepare("UPDATE turn SET last_error=NULL WHERE ticket=? AND last_error=? AND state IN ('prepared','admitted','running')").run(ticket, HALTED);
    event(db, ticket, now, 'status', reason);
    if (row.lifecycle === 'active' && row.session_id) noteForJob(db, ticket, RECHECK, now);
    return ticket;
  });
}

function requeue(db: DatabaseSync, client: string, batch: number, now: string, note?: string): number {
  const messages = db.prepare('SELECT id,conversation,sender_is_me FROM message WHERE batch=? ORDER BY id').all(batch);
  if (!messages.some((message) => !message.sender_is_me)) return 0;
  const fresh = Number(db.prepare("INSERT INTO batch(conversation,state,created_at,outcome) VALUES (?,'pending',?,'lead')").run(messages[0]!.conversation!, now).lastInsertRowid);
  for (const message of messages) db.prepare('UPDATE message SET batch=? WHERE id=?').run(fresh, message.id!);
  queueForLead(db, client, fresh, now);
  if (note?.trim()) db.prepare('UPDATE lead_message SET note=? WHERE batch=?').run(note.trim(), fresh);
  return messages.length;
}

// A personal or Not routed card, or a skipped batch, goes to the lead after all
export function giveTicket(db: DatabaseSync, cfg: Pick<Config, 'clients'>, ticket: number, note?: string, at?: string): number {
  return transaction(db, () => {
    const now = utc(at), row = ticketRow(db, ticket);
    if (!row.client || !cfg.clients[row.client]?.lead || row.lifecycle !== 'proposed') throw conflict(`Only an open ticket not started yet, of a client with a lead, can go to the lead`);
    const batches = db.prepare('SELECT id FROM batch WHERE ticket=? ORDER BY id').all(ticket);
    const given = batches.reduce((sum, batch) => sum + requeue(db, row.client!, Number(batch.id), now, note), 0);
    if (!given) throw conflict('The lead already has these messages on a job');
    dismiss(db, ticket, 'Given to the lead', now);
    db.prepare('UPDATE ticket SET cleared_at=? WHERE id=?').run(now, ticket);
    return ticket;
  });
}

export function giveBatch(db: DatabaseSync, cfg: Pick<Config, 'clients'>, batch: number, note?: string, at?: string): number {
  return transaction(db, () => {
    const row = db.prepare('SELECT outcome FROM batch WHERE id=?').get(batch);
    if (!row) throw new TicketError('ticket.not-found', `Batch ${batch} not found`);
    const client = leadClient(db, cfg, batch);
    if (!client || !['not_on_us', 'answered', 'muted', 'backlog'].includes(String(row.outcome))) throw conflict('Only skipped messages of a client with a lead can go to it');
    if (!requeue(db, client, batch, utc(at), note)) throw conflict('Nothing in it but your own messages');
    db.prepare("UPDATE batch SET outcome='corrected',cleared_at=? WHERE id=?").run(utc(at), batch);
    return batch;
  });
}

export type UpdateKind = 'scope' | 'overlap' | 'done';

export function tellLead(db: DatabaseSync, cfg: Pick<Config, 'clients'>, ticket: number, kind: UpdateKind, text: string, at?: string): number {
  if (!text.trim()) throw invalid('The update needs a text');
  const row = ticketRow(db, ticket);
  if (!row.client || !cfg.clients[row.client]?.lead) throw invalid(`Ticket ${ticket} has no lead`);
  return Number(db.prepare('INSERT INTO lead_update(client,ticket,kind,text,at) VALUES (?,?,?,?,?)').run(row.client, ticket, kind, text.trim().slice(0, 1_000), utc(at)).lastInsertRowid);
}

// Text from the lead for one job, such as that another one overlaps
export function noteJob(db: DatabaseSync, client: string, ticket: number, text: string, at?: string): number {
  if (!text.trim()) throw invalid('The note needs a text');
  checkNote(text);
  const row = clientTicket(db, client, ticket);
  if (row.lead === 'you' || row.lifecycle !== 'active') throw invalid(`Ticket ${ticket} is not a running job`);
  if (!db.prepare('SELECT 1 FROM lead_note WHERE ticket=? AND text=? AND turn IS NULL').get(ticket, text.trim())) noteForJob(db, ticket, text, at);
  return ticket;
}

// The time the daemon was down is not the lead's either. since: its last sign of life
export function holdDowntime(db: DatabaseSync, since: string, at?: string): void {
  const now = Date.parse(utc(at));
  // Already without OpenChamber when it went down: one stretch, counted here, and the next one starts now
  const unreachable = new Map(db.prepare('SELECT client,unreachable_at FROM lead_session WHERE unreachable_at IS NOT NULL').all().map((row) => [String(row.client), Date.parse(String(row.unreachable_at))]));
  db.prepare('UPDATE lead_session SET unreachable_at=? WHERE unreachable_at IS NOT NULL').run(utc(at));
  for (const row of db.prepare('SELECT message,client,queued_at FROM lead_message WHERE settled_at IS NULL').all()) {
    const from = Math.min(Date.parse(since), unreachable.get(String(row.client)) ?? Infinity);
    const seconds = Math.round((now - Math.max(from, Date.parse(String(row.queued_at)))) / 1_000);
    if (seconds > 60) db.prepare('UPDATE lead_message SET held_seconds=held_seconds+? WHERE message=?').run(seconds, row.message!);
  }
}

export interface LeadJob {
  id: number; kind: 'job' | 'personal' | 'not routed'; column: string; title: string; ask: string; report: string | null; closed: string | null;
  conversations: { id: number; title: string | null }[]; last_activity_at: string | null;
}

// What the lead chooses from: everything open and what closed within reopen_days, built from the database every time
export function leadJobs(db: DatabaseSync, cfg: Pick<Config, 'jobs'>, client: string, at?: string): LeadJob[] {
  const rows = db.prepare(`SELECT * FROM ticket WHERE client=? AND merged_into IS NULL AND (lifecycle IN ('proposed','active') OR closed_at>=?) ORDER BY id`)
    .all(client, daysBefore(utc(at), cfg.jobs.reopen_days)) as unknown as Ticket[];
  return rows.map((row) => {
    const finished = row.lifecycle === 'done' || row.lifecycle === 'dismissed';
    return { id: row.id, kind: row.lead === 'you' ? 'personal' : row.lead === 'unrouted' && row.lifecycle === 'proposed' ? 'not routed' : 'job',
      column: finished ? row.lifecycle === 'done' ? 'Done' : 'Dismissed' : row.later_at ? 'Later' : boardColumn(stage(db, row.id), row.lifecycle),
      title: row.title, ask: (row.ask || row.summary).slice(0, 400), report: finished ? null : row.report_line,
      closed: finished ? `${String(row.closed_at).slice(0, 16)}Z${row.report_line ? `: ${row.report_line}` : ''}` : null,
      conversations: db.prepare(`SELECT c.id,c.title FROM conversation c WHERE c.id IN (SELECT conversation FROM batch WHERE ticket=?1
        UNION SELECT conversation FROM ticket_conversation WHERE ticket=?1 AND kind IN ('primary','linked')) ORDER BY c.id`).all(row.id)
        .map((conversation) => ({ id: Number(conversation.id), title: conversation.title as string | null })),
      last_activity_at: row.last_activity_at };
  });
}

export function waitingMessages(db: DatabaseSync, client: string): QueuedMessage[] {
  // An edited message left its batch: it comes back through triage, and until then this row stands for nothing
  return db.prepare(`SELECT l.* FROM lead_message l JOIN message m ON m.id=l.message AND m.batch=l.batch
    WHERE l.client=? AND l.settled_at IS NULL ORDER BY l.queued_at,l.message`).all(client) as unknown as QueuedMessage[];
}

// Messages the lead did not settle in time become one proposed ticket per conversation, joined by later ones of that conversation
export function expireUnrouted(db: DatabaseSync, client: string, at?: string): number[] {
  return transaction(db, () => {
    const now = utc(at);
    const late = waitingMessages(db, client).filter((row) => Date.parse(row.queued_at) + (row.held_seconds + ROUTE_MINUTES * 60) * 1_000 <= Date.parse(now)
      && db.prepare('SELECT batch FROM message WHERE id=?').get(row.message)?.batch === row.batch);
    const groups = new Map<number, number[]>();
    for (const row of late) {
      const conversation = Number(db.prepare('SELECT conversation FROM message WHERE id=?').get(row.message)!.conversation);
      groups.set(conversation, [...groups.get(conversation) ?? [], row.message]);
    }
    return [...groups].map(([conversation, messages]) => {
      const open = db.prepare(`SELECT t.id FROM ticket t JOIN batch b ON b.ticket=t.id WHERE b.conversation=? AND t.client=? AND t.lead='unrouted'
        AND t.lifecycle='proposed' ORDER BY t.id DESC LIMIT 1`).get(conversation, client);
      const rows = messages.map((id) => db.prepare('SELECT * FROM message WHERE id=?').get(id) as unknown as Message);
      const id = open ? Number(open.id) : Number(db.prepare("INSERT INTO ticket(title,client,summary,lifecycle,lead,created_at,last_activity_at) VALUES (?,?,?,'proposed','unrouted',?,?)")
        .run(String(db.prepare('SELECT title FROM conversation WHERE id=?').get(conversation)!.title || `Messages from ${rows[0]!.sender_name || rows[0]!.sender || rows[0]!.source}`).slice(0, 200),
          client, rows.map((row) => row.text ?? '').join('\n').slice(0, 1_000), now, now).lastInsertRowid);
      place(db, messages, { ticket: id, state: 'done', outcome: 'proposed' }, now);
      settle(db, messages, 'unrouted', id, now, { reason: `Not routed within ${ROUTE_MINUTES} minutes` });
      event(db, id, now, 'triage', `${messages.length} message${messages.length === 1 ? '' : 's'} not routed by the lead within ${ROUTE_MINUTES} minutes`);
      return id;
    });
  });
}
