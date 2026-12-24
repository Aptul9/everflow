import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.ts';
import { ingest, schedule } from '../src/core/ingest.ts';
import { claim } from '../src/core/jobs.ts';
import { leadClient, openJob, syncLeads, waitingMessages } from '../src/core/lead.ts';
import { runJob } from '../src/core/runtime.ts';
import { candidates, close, route } from '../src/core/tickets.ts';
import { provider, scriptedPeer, text } from './kb-support.ts';
import { arrive, leadFixture, NOW, queue } from './lead-support.ts';

const answer = (overrides: Record<string, unknown> = {}) => ({ body: text(JSON.stringify({ work: false, personal: null, reason: 'Synthetic', confidence: 0.9, ...overrides })) });
let n = 0;
function message(db: DatabaseSync, conversation: string, body: string, fields: Record<string, unknown> = {}) {
  ingest(db, { source: 'teamsrelay', account: 'me@acme.invalid', conversation_id: conversation, conversation_title: conversation, message_id: `triage-${++n}`,
    sender_is_me: false, sender: 'davide@acme.invalid', sender_name: 'Davide', sent_at: '2026-11-06T09:00:00Z', text: body, ...fields });
}

async function triage(cfg: Config, db: DatabaseSync, reply: Parameters<typeof scriptedPeer>[0]) {
  await using peer = await scriptedPeer(reply);
  const { writeFileSync } = await import('node:fs');
  cfg.triage.provider_config_path = `${cfg.db.path}.providers.json`;
  writeFileSync(cfg.triage.provider_config_path, JSON.stringify({ providers: { first: provider(peer.baseURL) } }));
  schedule(db, cfg);
  for (let job = claim(db, cfg, 'run'); job; job = claim(db, cfg, 'run')) {
    if (job.kind !== 'triage') throw new Error(`Unexpected ${job.kind}`);
    await runJob(cfg, db, job);
  }
  expect(peer.errors).toEqual([]);
  return peer.requests;
}

describe('triage for a client with a lead', () => {
  it('skips noise, keeps a personal request without the lead and queues work', async () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    message(db, 'noise', 'Grazie');
    message(db, 'elena', 'Ci possiamo sentire 5 minuti?');
    message(db, 'davide', 'Check the T110');
    await triage(cfg, db, (body) => {
      const input = JSON.stringify(body.messages);
      return input.includes('Grazie') ? answer() : input.includes('5 minuti') ? answer({ personal: { title: 'Call Elena', summary: '5 minutes', ticket: null } }) : answer({ work: true });
    });
    expect(db.prepare('SELECT outcome,state FROM batch ORDER BY id').all()).toEqual([{ outcome: 'not_on_us', state: 'done' }, { outcome: 'proposed', state: 'done' }, { outcome: 'lead', state: 'pending' }]);
    expect(db.prepare('SELECT title,lead,lifecycle FROM ticket').all()).toEqual([{ title: 'Call Elena', lead: 'you', lifecycle: 'proposed' }]);
    expect(waitingMessages(db, 'acme')).toHaveLength(1);
  });

  it('splits a message that is work and a call, and updates the same personal ticket', async () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    message(db, 'davide', 'Support on the T110, let us talk before 17:30');
    await triage(cfg, db, () => answer({ work: true, personal: { title: 'Call Davide', summary: 'Before 17:30', ticket: null } }));
    const made = Number(db.prepare('SELECT id FROM ticket').get()!.id);
    message(db, 'davide', 'Can you talk now?', { sent_at: '2026-11-06T09:30:00Z' });
    const requests = await triage(cfg, db, () => answer({ personal: { title: 'Call Davide', summary: 'Now', ticket: made } }));
    expect(JSON.stringify(requests[0]!.messages)).toContain('Before 17:30');
    expect(db.prepare('SELECT id,summary FROM ticket').all()).toEqual([{ id: made, summary: 'Now' }]);
    expect(waitingMessages(db, 'acme')).toHaveLength(1);
  });

  it('sends an unsure skip and an unreadable answer to the lead', async () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    message(db, 'unsure', 'Perhaps');
    message(db, 'broken', 'Garbled');
    await triage(cfg, db, (body) => JSON.stringify(body.messages[0]).includes('Perhaps') ? answer({ confidence: 0.4 }) : { body: text('no JSON at all') });
    expect(waitingMessages(db, 'acme')).toHaveLength(2);
    expect(db.prepare("SELECT COUNT(*) AS n FROM job WHERE state='parked'").get()!.n).toBe(0);
  });

  it('takes mail of the client on an unmapped account and leaves other clients on the usual path', async () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const unmapped = arrive(db, 'unmapped', ['From acme'], { account: 'me@nowhere.invalid' });
    const other = arrive(db, 'other', ['From other'], { account: 'me@other.invalid' });
    expect(leadClient(db, cfg, unmapped.batch)).toBe('acme');
    expect(leadClient(db, cfg, other.batch)).toBeNull();
    const requests = await triage(cfg, db, (body) => body.system.includes('a lead with a view') ? answer()
      : { body: text(JSON.stringify({ on_us: false, reason: 'No', action: 'skip', ticket: null, title: '', client: null, summary: '', ask: '', proposal: '', kb_notes: [], confidence: 0.9 })) });
    expect(requests.filter((request) => request.system.includes('Assess whether incoming work needs a ticket proposal'))).toHaveLength(1);
  });
});

describe('routing around lead jobs', () => {
  it('judges a muted conversation, or one Antonio wrote in last, while it feeds an open job', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const job = openJob(db, cfg, 'acme', queue(db, 'davide', ['Rancher']).messages, { title: 'Rancher', summary: '', ask: '' }, NOW);
    db.prepare("UPDATE conversation SET muted_until='9999-12-31T23:59:59.000000Z'").run();
    message(db, 'davide', 'Any news?');
    message(db, 'davide', 'Looking', { sender_is_me: true, sent_at: '2026-11-06T09:01:00Z' });
    schedule(db, cfg);
    expect(db.prepare('SELECT outcome FROM batch ORDER BY id DESC LIMIT 1').get()!.outcome).toBe('triage');
    db.prepare("UPDATE job SET state='cancelled'").run();
    close(db, job);
    message(db, 'davide', 'Hello', { sent_at: '2026-11-06T09:02:00Z' });
    schedule(db, cfg);
    expect(db.prepare('SELECT outcome FROM batch ORDER BY id DESC LIMIT 1').get()!.outcome).toBe('muted');
  });

  it('forwards a settled batch without a conversation link or a second triage', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const job = openJob(db, cfg, 'acme', queue(db, 'davide', ['Rancher']).messages, { title: 'Rancher', summary: '', ask: '' }, NOW);
    db.prepare("UPDATE job SET state='done'").run();
    schedule(db, cfg);
    expect(db.prepare("SELECT kind,ticket FROM job WHERE state='queued'").all()).toEqual([{ kind: 'forward', ticket: job }]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM ticket_conversation').get()!.n).toBe(0);
  });

  it('gives input a close left unread back to the lead', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const { messages, batch } = queue(db, 'davide', ['Rancher']);
    const job = openJob(db, cfg, 'acme', messages, { title: 'Rancher', summary: '', ask: '' }, NOW);
    db.prepare("UPDATE ticket SET lifecycle='done' WHERE id=?").run(job);
    schedule(db, cfg);
    expect(db.prepare('SELECT outcome,ticket FROM batch WHERE id=?').get(batch)).toEqual({ outcome: 'lead', ticket: null });
    expect(waitingMessages(db, 'acme')).toMatchObject([{ message: messages[0], ticket: job }]);
  });

  it('never offers or attaches a lead job to another client\'s batch', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const job = openJob(db, cfg, 'acme', queue(db, 'davide', ['See RCA-12']).messages, { title: 'Rancher', summary: '', ask: '' }, NOW);
    expect(db.prepare('SELECT key FROM ticket_ref WHERE ticket=?').get(job)!.key).toBe('RCA-12');
    const stranger = arrive(db, 'stranger', ['Also RCA-12'], { account: 'me@nowhere.invalid' });
    db.prepare("UPDATE message SET sender='someone@nowhere.invalid' WHERE batch=?").run(stranger.batch);
    expect(candidates(db, cfg, stranger.batch, NOW)).toEqual([]);
    expect(route(db, stranger.batch, NOW)).toMatchObject({ ticket: null, mode: 'new' });
  });

  it('takes over open tickets when switched on and hands everything back when switched off', () => {
    const { db, cfg } = leadFixture();
    using _ = db;
    const old = Number(db.prepare("INSERT INTO ticket(title,client,created_at) VALUES ('Old','acme',?)").run(NOW).lastInsertRowid);
    const waiting = queue(db, 'davide', ['Rancher']);
    syncLeads(db, cfg);
    expect(db.prepare('SELECT lead FROM ticket WHERE id=?').get(old)!.lead).toBe('job');
    db.prepare('UPDATE ticket SET later_at=? WHERE id=?').run(NOW, old);
    cfg.clients.acme!.lead = false;
    syncLeads(db, cfg);
    expect(db.prepare('SELECT lead,later_at FROM ticket WHERE id=?').get(old)).toEqual({ lead: null, later_at: null });
    expect(db.prepare('SELECT outcome FROM batch WHERE id=?').get(waiting.batch)!.outcome).toBe('pending');
    expect(waitingMessages(db, 'acme')).toEqual([]);
  });
});
