import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import sqlite, { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parse, stringify } from 'smol-toml';
import type { Config } from '../src/core/config.ts';

// Replays a client's past messages through triage and a real lead chat, on a copy of the database wound back to --from.
// Job chats never start: this script claims triage work only. The source database and config are only read.
// node scripts/lead-replay.ts --source DB --config CONFIG --receipt RECEIPT --client NAME --from T --to T --out DIR [--limit GROUPS]
// Run again with the same --out it goes on where it stopped.

const { values } = parseArgs({ options: { source: { type: 'string' }, config: { type: 'string' }, receipt: { type: 'string' }, client: { type: 'string' },
  from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' }, limit: { type: 'string' } } });
for (const name of ['source', 'config', 'receipt', 'client', 'from', 'to', 'out'] as const) if (!values[name]) throw new Error(`--${name} is required`);
for (const name of ['source', 'config', 'receipt', 'out'] as const) if (!isAbsolute(values[name]!)) throw new Error(`--${name} must be absolute`);
// The compiled code of the build the lead's commands run, as live-checks.ts does
const core = <T>(name: string) => import(pathToFileURL(join(dirname(values.receipt!), 'dist', 'core', `${name}.js`)).href) as Promise<T>;
const { loadConfig } = await core<typeof import('../src/core/config.ts')>('config');
const { openDb, transaction } = await core<typeof import('../src/core/db.ts')>('db');
const { schedule } = await core<typeof import('../src/core/ingest.ts')>('ingest');
const { claim } = await core<typeof import('../src/core/jobs.ts')>('jobs');
const { leadPass } = await core<typeof import('../src/core/lead-chat.ts')>('lead-chat');
const { handleLeadTriage } = await core<typeof import('../src/core/lead-triage.ts')>('lead-triage');
const { waitingMessages } = await core<typeof import('../src/core/lead.ts')>('lead');
const { connectFor } = await core<typeof import('../src/core/opencode.ts')>('opencode');
const { utc } = await core<typeof import('../src/core/time.ts')>('time');
const client = values.client!, from = utc(values.from!), to = utc(values.to!), out = resolve(values.out!), limit = Number(values.limit ?? Infinity);
const say = (value: unknown) => console.log(JSON.stringify(value));

const NOTICE = `This is a test replay of past messages on a copy of the database. Files, vault notes, other sessions and live systems hold how this work ended, so reading them would spoil the test: read none of them, and use only the commands of this chat. Do not ask Antonio anything; decide with what you have.`;

async function prepare(): Promise<void> {
  fs.mkdirSync(join(out, 'vault'), { recursive: true });
  fs.mkdirSync(join(out, 'chat'), { recursive: true });
  const raw = parse(fs.readFileSync(values.config!, 'utf8')) as Record<string, Record<string, unknown>>;
  const clients = Object.fromEntries(Object.entries(raw.clients as Record<string, Record<string, unknown>>).map(([name, entry]) => {
    const { directory: _directory, lead: _lead, ...rest } = entry;
    return [name, name === client ? { ...rest, lead: true, directory: 'chat' } : rest];
  }));
  if (!clients[client]) throw new Error(`Unknown client ${client}`);
  const keep = Object.fromEntries(['opencode', 'triage', 'windows'].flatMap((name) => raw[name] ? [[name, raw[name]]] : []));
  fs.writeFileSync(join(out, 'config.toml'), stringify({ ...keep, db: { path: 'everflow.db' }, vault: { path: 'vault' }, tickets: { enabled: true }, chats: { enabled: true },
    // The commands run at today's date: a wider window shows the lead the tickets closed shortly before the replayed days
    jobs: { reopen_days: 5 }, clients }));
  fs.writeFileSync(join(out, 'build.txt'), values.receipt!);
  const partial = join(out, 'everflow.partial.db');
  fs.rmSync(partial, { force: true });
  { using source = new DatabaseSync(values.source!, { readOnly: true, timeout: 30_000 }); await sqlite.backup(source, partial); }
  {
    using db = openDb(partial);
    db.exec('PRAGMA foreign_keys = OFF');
    const cfg = loadConfig(join(out, 'config.toml'));
    transaction(db, () => {
      const accounts = JSON.stringify(cfg.clients[client]!.accounts.map((account) => account.toLowerCase()));
      db.exec('CREATE TABLE replay_message AS SELECT m.*,b.ticket AS original FROM message m LEFT JOIN batch b ON b.id=m.batch WHERE 0');
      db.prepare(`INSERT INTO replay_message SELECT m.*,b.ticket FROM message m JOIN conversation c ON c.id=m.conversation LEFT JOIN batch b ON b.id=m.batch
        WHERE m.sent_at>=? AND m.sent_at<? AND lower(c.account) IN (SELECT value FROM json_each(?))`).run(from, to, accounts);
      db.exec('CREATE TABLE replay_ticket AS SELECT id,title,lifecycle,merged_into FROM ticket');
      db.exec('CREATE TABLE replay_group (seq INTEGER PRIMARY KEY, conversation INTEGER, ended TEXT, messages TEXT)');
      db.prepare('DELETE FROM message WHERE sent_at>=?').run(from);
      db.exec('DELETE FROM job; DELETE FROM stage_dirty');
      const later = 'SELECT id FROM ticket WHERE created_at>=$from';
      for (const table of ['timeline', 'ticket_conversation', 'ticket_ref', 'ticket_context', 'turn']) db.prepare(`DELETE FROM ${table} WHERE ticket IN (${later})`).run({ from });
      for (const [table, column] of [['timeline', 'at'], ['triage_log', 'at'], ['turn', 'created_at'], ['ticket_conversation', 'created_at']]) db.prepare(`DELETE FROM ${table} WHERE ${column}>=?`).run(from);
      db.prepare("UPDATE turn SET state='done' WHERE state IN ('prepared','admitted','running')").run();
      db.prepare('DELETE FROM batch WHERE created_at>=?').run(from);
      db.prepare(`UPDATE batch SET ticket=NULL WHERE ticket IN (${later})`).run({ from });
      db.prepare("UPDATE batch SET state='done',done_at=COALESCE(done_at,created_at) WHERE state<>'done'").run();
      db.prepare('UPDATE message SET batch=NULL WHERE batch NOT IN (SELECT id FROM batch)').run();
      // Earlier messages whose batch was made in the replayed days are history, not new input
      for (const row of db.prepare('SELECT DISTINCT conversation FROM message WHERE batch IS NULL').all()) {
        const batch = db.prepare("INSERT INTO batch(conversation,state,created_at,done_at,outcome,cleared_at) VALUES (?,'done',?,?,'historical',?)").run(row.conversation!, from, from, from).lastInsertRowid;
        db.prepare('UPDATE message SET batch=? WHERE conversation=? AND batch IS NULL').run(batch, row.conversation!);
      }
      db.prepare(`UPDATE ticket SET maybe_ticket=NULL WHERE maybe_ticket IN (${later})`).run({ from });
      db.prepare('DELETE FROM ticket WHERE created_at>=?').run(from);
      db.prepare(`UPDATE ticket SET lifecycle=CASE WHEN approved_at IS NOT NULL AND approved_at<$from THEN 'active' ELSE 'proposed' END,closed_at=NULL,merged_into=NULL,cleared_at=NULL
        WHERE closed_at>=$from`).run({ from });
      db.prepare("UPDATE ticket SET lifecycle='proposed',approved_at=NULL,approval_note=NULL WHERE approved_at>=? AND lifecycle='active'").run(from);
      db.exec('UPDATE ticket SET chat_running_at=NULL,asking=NULL,session_id=NULL,report_turn=NULL');
      // The last report before the replayed days; the later ones say how the work ended
      for (const row of db.prepare('SELECT id FROM ticket WHERE report_at>=?').all(from)) {
        const report = /^STATUS: (\w+) \| (.*)$/s.exec(String(db.prepare("SELECT body FROM timeline WHERE ticket=? AND kind='status' AND body LIKE 'STATUS: %' ORDER BY at DESC,id DESC LIMIT 1").get(row.id!)?.body ?? ''));
        const open = db.prepare("SELECT 1 FROM ticket WHERE id=? AND lifecycle IN ('proposed','active')").get(row.id!);
        if (open) db.prepare('UPDATE ticket SET report=?,report_line=?,report_at=NULL,report_message_id=NULL WHERE id=?').run(report && report[1] !== 'done' ? report[1]! : null, report?.[2] ?? null, row.id!);
      }
      db.prepare('UPDATE ticket SET last_activity_at=? WHERE last_activity_at>=?').run(from, from);
      // Its own identity: the live instance never finds this chat, nor this one the live chats
      db.prepare("UPDATE health SET detail=json_set(detail,'$.store_id',?) WHERE dependency='daemon'").run(randomUUID());
      db.exec("DELETE FROM health WHERE dependency<>'daemon'; DELETE FROM input_pause");
    });
    const broken = db.prepare('PRAGMA foreign_key_check').all();
    if (broken.length) throw new Error(`Rewind left ${broken.length} broken references: ${JSON.stringify(broken.slice(0, 5))}`);
    const windows = cfg.windows as Record<string, number>;
    const groups: { conversation: number; ended: string; messages: number[] }[] = [];
    let last: (typeof groups)[number] | undefined, stamp = 0;
    for (const row of db.prepare('SELECT m.id,m.conversation,m.sent_at,c.source FROM replay_message m JOIN conversation c ON c.id=m.conversation ORDER BY m.conversation,m.sent_at,m.id').all()) {
      const quiet = (windows[String(row.source)] ?? 300) * 1_000, at = Date.parse(String(row.sent_at));
      if (!last || last.conversation !== row.conversation || at - stamp > quiet) groups.push(last = { conversation: Number(row.conversation), ended: '', messages: [] });
      last.messages.push(Number(row.id));
      last.ended = utc(new Date(at + quiet + 1_000).toISOString());
      stamp = at;
    }
    groups.sort((a, b) => a.ended.localeCompare(b.ended) || a.conversation - b.conversation);
    groups.forEach((group, index) => db.prepare('INSERT INTO replay_group VALUES (?,?,?,?)').run(index + 1, group.conversation, group.ended, JSON.stringify(group.messages)));
    say({ prepared: out, groups: groups.length, messages: groups.reduce((sum, group) => sum + group.messages.length, 0),
      open_tickets: db.prepare("SELECT COUNT(*) AS n FROM ticket WHERE client=? AND lifecycle IN ('proposed','active')").get(client)!.n });
  }
  for (const suffix of ['-wal', '-shm']) fs.rmSync(partial + suffix, { force: true });
  fs.renameSync(partial, join(out, 'everflow.db'));
}

interface Group { seq: number; conversation: number; ended: string; messages: string }

async function triage(cfg: Config, db: DatabaseSync, at: string): Promise<void> {
  // With chats off, claim hands out no chat work
  const only = { ...cfg, chats: { ...cfg.chats, enabled: false } };
  const provider = cfg.triage.provider_config_path ? { providerConfigPath: cfg.triage.provider_config_path } : {};
  for (;;) {
    const jobs = [];
    for (let job = claim(db, only, 'replay', undefined, { runtime: true }); job; job = claim(db, only, 'replay', undefined, { runtime: true })) {
      if (job.kind !== 'triage' || job.payload.lead !== client) throw new Error(`Unexpected job ${job.id} ${job.kind}`);
      jobs.push(job);
    }
    if (!jobs.length) {
      if (!db.prepare("SELECT 1 FROM job WHERE kind='triage' AND state='queued'").get()) return;
      await new Promise((done) => setTimeout(done, 5_000));
      continue;
    }
    await Promise.all(jobs.map((job) => handleLeadTriage(cfg, db, job, client, { ...provider, now: () => Date.parse(at) })));
  }
}

async function route(cfg: Config, db: DatabaseSync, at: string): Promise<void> {
  // The minutes a message may wait run on today's clock, the prompt shows the replayed one
  db.prepare('UPDATE lead_message SET queued_at=? WHERE settled_at IS NULL AND turn IS NULL').run(utc());
  for (;;) {
    await leadPass(cfg, db, { peer: () => connectFor(cfg, db), buildReceipt: values.receipt!, shown: at, extra: NOTICE });
    if (!db.prepare("SELECT 1 FROM lead_turn WHERE state IN ('prepared','admitted')").get() && !waitingMessages(db, client).some((row) => row.turn === null)) return;
    await new Promise((done) => setTimeout(done, 3_000));
  }
}

function report(db: DatabaseSync): void {
  const original = (id: unknown): string | null => {
    if (id === null || id === undefined) return null;
    const row = db.prepare('SELECT title FROM replay_ticket WHERE id=?').get(id as number);
    return `#${id} ${row?.title ?? ''}`;
  };
  const rows = db.prepare(`SELECT m.id,m.sent_at,m.sender_name,m.sender,m.sender_is_me,m.text,m.batch,c.title,c.source,b.outcome,b.ticket,l.action,l.ticket AS job,l.reason,l.note,r.original,
    (SELECT reason FROM triage_log t WHERE t.batch=m.batch ORDER BY t.id DESC LIMIT 1) AS why
    FROM message m JOIN conversation c ON c.id=m.conversation JOIN replay_message r ON r.id=m.id LEFT JOIN batch b ON b.id=m.batch LEFT JOIN lead_message l ON l.message=m.id ORDER BY m.sent_at,m.id`).all();
  const tickets = db.prepare("SELECT id,title,summary,ask,lead,lifecycle,merged_into,report_line,created_at FROM ticket WHERE id IN (SELECT ticket FROM lead_message UNION SELECT b.ticket FROM batch b JOIN message m ON m.batch=b.id JOIN replay_message r ON r.id=m.id) ORDER BY id").all();
  const turns = db.prepare('SELECT id,reminder,state,error,created_at,completed_at,length(text) AS characters FROM lead_turn ORDER BY id').all()
    .map((turn) => ({ ...turn, seconds: turn.completed_at ? Math.round((Date.parse(String(turn.completed_at)) - Date.parse(String(turn.created_at))) / 1_000) : null }));
  fs.writeFileSync(join(out, 'routing.json'), JSON.stringify({ rows, tickets, turns, updates: db.prepare('SELECT * FROM lead_note').all() }, null, 2));
  const text = (value: unknown, cap = 160) => String(value ?? '').replace(/\s+/g, ' ').replaceAll('|', '/').slice(0, cap);
  const parts = [`# Replay ${client}, ${from.slice(0, 16)}Z to ${to.slice(0, 16)}Z`, ''];
  for (const ticket of tickets) {
    const own = rows.filter((row) => (row.job ?? row.ticket) === ticket.id);
    const before = [...new Set(own.flatMap((row) => original(row.original) ?? []))];
    parts.push(`## #${ticket.id} ${ticket.title} (${ticket.lead ?? 'ticket'}, ${ticket.lifecycle}${ticket.merged_into ? `, joined into #${ticket.merged_into}` : ''})`, '', `Ask: ${text(ticket.ask || ticket.summary, 400)}`, '',
      `Before: ${before.join('; ') || 'no ticket'}`, '', ...own.map((row) => `- ${String(row.sent_at).slice(5, 16)} ${text(row.title, 40)}, ${row.sender_is_me ? 'Antonio' : text(row.sender_name || row.sender, 30)}: ${text(row.text)}`), '');
  }
  const none = rows.filter((row) => !(row.job ?? row.ticket) && !row.sender_is_me);
  parts.push('## Skipped', '', ...none.map((row) => `- ${String(row.sent_at).slice(5, 16)} ${text(row.title, 40)}, ${text(row.sender_name || row.sender, 30)}: ${text(row.text)} | ${row.outcome}${row.action ? ' by the lead' : ''}: ${text(row.reason ?? row.why, 200)}${row.original ? ` | before: ${original(row.original)}` : ''}`));
  fs.writeFileSync(join(out, 'routing.md'), parts.join('\n') + '\n');
  say({ report: join(out, 'routing.md'), tickets: tickets.length, lead_turns: turns.length, unsettled: waitingMessages(db, client).length });
}

if (!fs.existsSync(join(out, 'everflow.db'))) await prepare();
const cfg = loadConfig(join(out, 'config.toml'));
if (resolve(cfg.db.path) !== join(out, 'everflow.db') || resolve(cfg.db.path) === resolve(values.source!)) throw new Error('The replay must run on its own copy');
using db = openDb(cfg.db.path);
let done = 0, free = from;
while (done < limit) {
  const next = db.prepare('SELECT * FROM replay_group ORDER BY seq LIMIT 1').get() as unknown as Group | undefined;
  if (!next) break;
  // While the lead works on one delivery, the messages that arrive in the meantime wait together for the next
  const at = next.ended > free ? next.ended : free;
  const groups = db.prepare('SELECT * FROM replay_group WHERE ended<=? ORDER BY seq').all(at) as unknown as Group[];
  for (const group of groups) {
    transaction(db, () => {
      const columns = db.prepare('PRAGMA table_info(message)').all().map((column) => String(column.name));
      db.prepare(`INSERT INTO message(${columns.join(',')}) SELECT ${columns.map((column) => column === 'batch' ? 'NULL' : column).join(',')} FROM replay_message WHERE id IN (SELECT value FROM json_each(?))`).run(group.messages);
      schedule(db, cfg, group.ended);
      db.prepare('DELETE FROM replay_group WHERE seq=?').run(group.seq);
    });
    done++;
  }
  const started = Date.now();
  await triage(cfg, db, at);
  const routed = Date.now(), waiting = waitingMessages(db, client).length;
  if (waiting) await route(cfg, db, at);
  free = utc(new Date(Date.parse(at) + (waiting ? Date.now() - routed : 0)).toISOString());
  say({ at: at.slice(5, 16), groups: groups.length, left: db.prepare('SELECT COUNT(*) AS n FROM replay_group').get()!.n, triage_s: Math.round((routed - started) / 1_000), to_lead: waiting,
    lead_s: Math.round((Date.now() - routed) / 1_000), jobs: db.prepare("SELECT COUNT(*) AS n FROM ticket WHERE lead IN ('job','unrouted') AND id IN (SELECT ticket FROM lead_message)").get()!.n,
    parked: db.prepare("SELECT COUNT(*) AS n FROM job WHERE state='parked'").get()!.n });
}
report(db);
