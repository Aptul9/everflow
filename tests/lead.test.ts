import { writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { approve } from '../src/core/approval.ts';
import { loadConfig } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { ingest } from '../src/core/ingest.ts';
import * as lead from '../src/core/lead.ts';
import { batchMessages, close, ticketMessages } from '../src/core/tickets.ts';
import { readState } from '../src/web/state.ts';
import { arrive, later, leadFixture, NOW, queue } from './lead-support.ts';
import { scratch } from './support.ts';

const fields = (title: string) => ({ title, summary: 'Davide asks', ask: `Do ${title}` });
const ticket = (db: DatabaseSync, id: number) => db.prepare('SELECT * FROM ticket WHERE id=?').get(id)!;
const texts = (db: DatabaseSync, id: number) => ticketMessages(db, id).map((message) => message.text);

describe('client switch and tables', () => {
  it('is off unless the client sets it', () => {
    const files = scratch('lead-config-');
    writeFileSync(files.config, '[db]\npath = "fixture.db"\n[clients.acme]\nlead = true\n[clients.other]\n');
    const cfg = loadConfig(files.config);
    expect(cfg.clients.acme!.lead).toBe(true);
    expect(cfg.clients.other!.lead).toBeUndefined();
  });

  it('adds tables and columns to an existing database and keeps its rows', () => {
    const files = scratch('lead-db-');
    {
      using db = openDb(files.path);
      db.prepare("INSERT INTO ticket(title,created_at) VALUES ('Kept',?)").run(NOW);
      db.exec(`DROP TABLE lead_session; DROP TABLE lead_turn; DROP TABLE lead_message; DROP TABLE lead_share; DROP TABLE lead_update; DROP TABLE lead_note;
        ALTER TABLE ticket DROP COLUMN lead; ALTER TABLE ticket DROP COLUMN later_at`);
    }
    for (let round = 0; round < 2; round++) {
      using db = openDb(files.path);
      expect(ticket(db, 1)).toMatchObject({ title: 'Kept', lead: null, later_at: null });
      expect(db.prepare('SELECT COUNT(*) AS n FROM lead_message').get()!.n).toBe(0);
    }
  });
});

describe('settling messages', () => {
  it('sends one conversation to three jobs, each with its own message only', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages } = queue(db, 'davide', ['Grafana dashboards', 'Rancher review', { own: 'ok' }, 'DR alignment']);
    const others = messages.filter((id) => !db.prepare('SELECT sender_is_me FROM message WHERE id=?').get(id)!.sender_is_me);
    const jobs = ['Grafana', 'Rancher', 'DR'].map((title, index) => lead.openJob(db, cfg, 'acme', [others[index]!], fields(title), NOW));
    expect(new Set(jobs).size).toBe(3);
    expect(texts(db, jobs[0]!)).toEqual(['Grafana dashboards']);
    expect(texts(db, jobs[1]!)).toEqual(['Rancher review']);
    expect(texts(db, jobs[2]!)).toEqual(['ok', 'DR alignment']);
    expect(lead.waitingMessages(db, 'acme')).toEqual([]);
    for (const id of jobs) {
      expect(ticket(db, id)).toMatchObject({ lifecycle: 'active', lead: 'job', client: 'acme' });
      expect(db.prepare("SELECT kind,state FROM job WHERE ticket=?").all(id)).toEqual([{ kind: 'start_chat', state: 'queued' }]);
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM batch WHERE outcome='lead'").get()!.n).toBe(0);
  });

  it('gathers three conversations in one job', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const [mail, chat, group] = ['mail', 'chat', 'group'].map((name) => queue(db, name, [`DR from ${name}`]));
    const job = lead.openJob(db, cfg, 'acme', mail!.messages, fields('DR'), NOW);
    lead.assignMessages(db, cfg, 'acme', chat!.messages, job, {}, later(1));
    lead.assignMessages(db, cfg, 'acme', group!.messages, job, { note: 'Same procedure' }, later(2));
    expect(texts(db, job).sort()).toEqual(['DR from chat', 'DR from group', 'DR from mail']);
    expect(lead.leadJobs(db, cfg, 'acme', later(3))).toMatchObject([{ id: job, kind: 'job', conversations: [{}, {}, {}] }]);
    expect(db.prepare('SELECT note FROM lead_message WHERE message=?').get(group!.messages[0]!)!.note).toBe('Same procedure');
  });

  it('changes nothing when a command is repeated', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const first = queue(db, 'davide', ['Rancher review']);
    const second = queue(db, 'davide', ['Any news?']);
    const job = lead.openJob(db, cfg, 'acme', first.messages, fields('Rancher'), NOW);
    expect(lead.openJob(db, cfg, 'acme', first.messages, fields('Rancher'), later(1))).toBe(job);
    lead.assignMessages(db, cfg, 'acme', second.messages, job, {}, NOW);
    const before = db.prepare('SELECT * FROM batch ORDER BY id').all();
    lead.assignMessages(db, cfg, 'acme', second.messages, job, {}, later(1));
    expect(db.prepare('SELECT * FROM batch ORDER BY id').all()).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM ticket').get()!.n).toBe(1);
  });

  it('refuses a note that does the work of the job', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages } = queue(db, 'davide', ['Rancher review']);
    expect(() => lead.openJob(db, cfg, 'acme', messages, { ...fields('Rancher'), note: 'x'.repeat(301) }, NOW)).toThrow('at most 300');
    expect(lead.waitingMessages(db, 'acme')).toHaveLength(1);
  });

  it('refuses another client\'s ticket and a message it was not given', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages } = queue(db, 'davide', ['Rancher review']);
    const foreign = Number(db.prepare("INSERT INTO ticket(title,client,created_at) VALUES ('Foreign','other',?)").run(NOW).lastInsertRowid);
    const stranger = arrive(db, 'elsewhere', ['Hi'], { account: 'me@other.invalid' });
    expect(() => lead.assignMessages(db, cfg, 'acme', messages, foreign, {}, NOW)).toThrow('not a ticket of acme');
    expect(() => lead.openJob(db, cfg, 'acme', stranger.messages, fields('X'), NOW)).toThrow('was not given to the lead');
    expect(lead.waitingMessages(db, 'acme')).toHaveLength(1);
  });

  it('reopens a job closed within reopen_days and refuses an older one', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const job = lead.openJob(db, cfg, 'acme', queue(db, 'davide', ['Rancher review']).messages, fields('Rancher'), NOW);
    close(db, job, 'Sent', later(10));
    lead.assignMessages(db, cfg, 'acme', queue(db, 'davide', ['One more thing'], later(60)).messages, job, {}, later(60));
    expect(ticket(db, job)).toMatchObject({ lifecycle: 'active', report: null });
    close(db, job, 'Sent again', later(70));
    const late = queue(db, 'davide', ['Months later'], later(5 * 1_440));
    expect(() => lead.assignMessages(db, cfg, 'acme', late.messages, job, {}, later(5 * 1_440))).toThrow('open a new job');
    expect(lead.waitingMessages(db, 'acme')).toHaveLength(1);
  });

  it('quotes a message with two requests in both jobs and keeps its first owner', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages } = queue(db, 'davide', ['Check Rancher, and where are the dashboards?']);
    const first = lead.openJob(db, cfg, 'acme', messages, fields('Rancher'), NOW);
    const second = lead.openJob(db, cfg, 'acme', messages, fields('Dashboards'), NOW);
    expect(second).not.toBe(first);
    expect(texts(db, first)).toEqual(texts(db, second));
    expect(db.prepare('SELECT ticket FROM lead_message WHERE message=?').get(messages[0]!)!.ticket).toBe(first);
  });

  it('brings an edited message back, naming the job it had', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages, conversation } = queue(db, 'davide', ['Review by Friday']);
    const job = lead.openJob(db, cfg, 'acme', messages, fields('Review'), NOW);
    const saved = db.prepare('SELECT native_id FROM message WHERE id=?').get(messages[0]!)!;
    ingest(db, { source: 'teamsrelay', account: 'me@acme.invalid', conversation_id: 'davide', message_id: saved.native_id, sender_is_me: false,
      sender: 'davide@acme.invalid', sender_name: 'Davide', sent_at: '2026-11-06T09:55:00Z', text: 'Review by today' });
    const batch = Number(db.prepare("INSERT INTO batch(conversation,state,created_at,outcome) VALUES (?,'pending',?,'triage')").run(conversation, NOW).lastInsertRowid);
    db.prepare('UPDATE message SET batch=? WHERE id=?').run(batch, messages[0]!);
    lead.queueForLead(db, 'acme', batch, later(1));
    expect(lead.waitingMessages(db, 'acme')).toMatchObject([{ message: messages[0], ticket: job, settled_at: null }]);
    lead.assignMessages(db, cfg, 'acme', messages, job, {}, later(2));
    expect(texts(db, job)).toEqual(['Review by today']);
  });

  it('keeps personal requests without a chat and skips with a reason', () => {
    const { db } = leadFixture();
    using _ = db;
    const call = queue(db, 'elena', ['Ci possiamo sentire 5 minuti?']);
    const again = queue(db, 'elena', ['Ci sei?']);
    const noise = queue(db, 'davide', ['Grazie']);
    const personal = lead.personalTicket(db, 'acme', call.messages, { title: 'Call Elena', summary: '5 minutes' }, NOW);
    expect(lead.personalTicket(db, 'acme', again.messages, { title: 'Call Elena', summary: 'Asked twice', ticket: personal }, NOW)).toBe(personal);
    lead.skipMessages(db, 'acme', noise.messages, 'Thanks only', NOW);
    expect(ticket(db, personal)).toMatchObject({ lifecycle: 'proposed', lead: 'you', summary: 'Asked twice' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM job').get()!.n).toBe(0);
    expect(db.prepare('SELECT state,outcome FROM batch WHERE id=?').get(noise.batch)).toEqual({ state: 'done', outcome: 'not_on_us' });
    expect(db.prepare('SELECT reason FROM triage_log WHERE batch=?').get(noise.batch)!.reason).toBe('Thanks only');
  });
});

describe('corrections', () => {
  it('moves a message and tells the job that keeps other work', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages } = queue(db, 'davide', ['Dashboards', 'Rancher']);
    const wrong = lead.openJob(db, cfg, 'acme', messages, fields('Dashboards'), NOW);
    const right = lead.openJob(db, cfg, 'acme', queue(db, 'mail', ['Rancher package']).messages, fields('Rancher'), NOW);
    lead.moveMessages(db, cfg, 'acme', [messages[1]!], right, later(1));
    expect(texts(db, wrong)).toEqual(['Dashboards']);
    expect(texts(db, right)).toContain('Rancher');
    expect(ticket(db, wrong)).toMatchObject({ lifecycle: 'active', halt: 'move' });
    expect(String(db.prepare('SELECT text FROM lead_note WHERE ticket=?').get(wrong)!.text)).toContain(`#${right}`);
  });

  it('stops a job left without input and never reuses a batch a chat received', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages, batch } = queue(db, 'davide', ['Rancher']);
    const wrong = lead.openJob(db, cfg, 'acme', messages, fields('Wrong'), NOW);
    db.prepare("UPDATE batch SET state='delivered',prompt_id='msg_sent' WHERE id=?").run(batch);
    const right = lead.openJob(db, cfg, 'acme', messages, { ...fields('Right'), move: true }, later(1));
    expect(ticket(db, wrong).lifecycle).toBe('dismissed');
    expect(texts(db, right)).toEqual(['Rancher']);
    expect(db.prepare('SELECT state,prompt_id FROM batch WHERE id=?').get(batch)).toEqual({ state: 'delivered', prompt_id: 'msg_sent' });
    expect(batchMessages(db, batch)).toEqual([]);
  });

  it('joins two jobs that are the same work, not one Antonio wrote in', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const [a, b, c] = ['a', 'b', 'c'].map((name) => lead.openJob(db, cfg, 'acme', queue(db, name, [`DR ${name}`]).messages, fields(name), NOW));
    db.prepare("UPDATE ticket SET report_line='Doc found' WHERE id=?").run(b!);
    lead.joinJobs(db, cfg, 'acme', b!, a!, later(1));
    expect(lead.joinJobs(db, cfg, 'acme', b!, a!, later(2))).toBe(a);
    expect(ticket(db, b!)).toMatchObject({ lifecycle: 'done', merged_into: a });
    expect(texts(db, a!).sort()).toEqual(['DR a', 'DR b']);
    expect(String(db.prepare('SELECT text FROM lead_note WHERE ticket=?').get(a!)!.text)).toContain('Doc found');
    db.prepare('UPDATE ticket SET owner_wrote_at=? WHERE id=?').run(NOW, c!);
    expect(() => lead.joinJobs(db, cfg, 'acme', c!, a!, later(3))).toThrow('Antonio has written');
  });
});

describe('messages not routed in time', () => {
  it('become one ticket per conversation and refuse a late command', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const first = queue(db, 'davide', ['One']);
    const second = queue(db, 'davide', ['Two'], later(1));
    queue(db, 'mail', ['Three']);
    expect(lead.expireUnrouted(db, 'acme', later(14))).toEqual([]);
    const made = lead.expireUnrouted(db, 'acme', later(15));
    expect(made).toHaveLength(2);
    expect(lead.expireUnrouted(db, 'acme', later(16))).toEqual([made[0]]);
    expect(texts(db, made[0]!).sort()).toEqual(['One', 'Two']);
    expect(ticket(db, made[0]!)).toMatchObject({ lifecycle: 'proposed', lead: 'unrouted' });
    expect(() => lead.openJob(db, cfg, 'acme', first.messages, fields('Late'), later(17))).toThrow('Not routed');
    expect(lead.openJob(db, cfg, 'acme', [...first.messages, ...second.messages], { ...fields('Late'), move: true }, later(18))).toBeGreaterThan(made[1]!);
    expect(ticket(db, made[0]!).lifecycle).toBe('dismissed');
  });

  it('do not count the time OpenChamber was unreachable', () => {
    const { db } = leadFixture();
    using _ = db;
    queue(db, 'davide', ['One']);
    db.prepare('UPDATE lead_message SET held_seconds=600').run();
    expect(lead.expireUnrouted(db, 'acme', later(24))).toEqual([]);
    expect(lead.expireUnrouted(db, 'acme', later(25))).toHaveLength(1);
  });
});

describe('the page state of a client with a lead', () => {
  it('lists the lead, keeps tickets put aside off the columns and marks skipped batches', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    expect(readState(db, { ...cfg, clients: {} } as typeof cfg)).not.toHaveProperty('leads');
    const job = lead.openJob(db, cfg, 'acme', queue(db, 'davide', ['Rancher']).messages, fields('Rancher'), NOW);
    lead.putLater(db, job, NOW);
    lead.assignMessages(db, cfg, 'acme', queue(db, 'davide', ['More']).messages, job, {}, NOW);
    const noise = queue(db, 'mail', ['Thanks']);
    lead.skipMessages(db, 'acme', noise.messages, 'Thanks');
    queue(db, 'group', ['Waiting']);
    const state = readState(db, cfg);
    expect(state.leads).toEqual([{ client: 'acme', session_id: null, waiting: 1, since: NOW, routing: false, error: null }]);
    expect(state.later).toMatchObject([{ id: job, lead: 'job', later_at: NOW }]);
    expect(Object.values(state.groups).flat()).toEqual([]);
    expect(state.skipped).toMatchObject([{ id: noise.batch, lead: true }]);
  });

  it('gives a personal ticket no chat', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const id = lead.personalTicket(db, 'acme', queue(db, 'elena', ['Call me']).messages, { title: 'Call Elena', summary: '' }, NOW);
    expect(() => approve(cfg, db, id)).toThrow('Only you can do this one');
  });
});

