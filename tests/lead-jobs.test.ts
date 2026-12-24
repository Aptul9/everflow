import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as chat from '../src/core/chat.ts';
import { prepareStart } from '../src/core/db.ts';
import { schedule } from '../src/core/ingest.ts';
import { claim, enqueue } from '../src/core/jobs.ts';
import * as lead from '../src/core/lead.ts';
import { connect } from '../src/core/opencode.ts';
import { approve } from '../src/core/approval.ts';
import { arrive, leadFixture, NOW, queue } from './lead-support.ts';
import { scriptedPeer } from './opencode-support.ts';

const fields = { title: 'Rancher review', summary: 'Davide asks', ask: 'Review Rancher' };

async function fixture() {
  const peer = await scriptedPeer();
  const files = leadFixture();
  files.cfg.opencode.url = peer.url;
  files.cfg.triage.providers = [];
  files.cfg.clients.acme!.directory = join(files.root, 'acme');
  writeFileSync(join(dirname(files.cfg._config_path), 'build.txt'), 'C:/synthetic/build-receipt.json');
  prepareStart(files.db, undefined, NOW);
  const { cfg, db } = files;
  const run = async (kind: string) => {
    const job = claim(db, cfg, 'run');
    expect(job?.kind).toBe(kind);
    await (kind === 'start_chat' ? chat.startChat : kind === 'forward' ? chat.forward : kind === 'collect' ? chat.collect : chat.sync)(cfg, db, job!);
  };
  const turn = () => db.prepare('SELECT * FROM turn ORDER BY id DESC LIMIT 1').get()! as { id: number; prompt_id: string; text: string; session_id: string };
  const finish = (text: string) => { peer.finish(turn().session_id, turn().prompt_id, text); db.prepare("UPDATE job SET next_at='2000-01-01T00:00:00.000000Z' WHERE state='queued'").run(); };
  const ticket = (id: number) => db.prepare('SELECT * FROM ticket WHERE id=?').get(id)!;
  return { peer, cfg, db, run, turn, finish, ticket, async [Symbol.asyncDispose]() { db.close(); await peer[Symbol.asyncDispose](); } };
}

describe('a job the lead opened', () => {
  it('is told that nothing is approved, with the note, the related job and the chat around its message', async () => {
    await using f = await fixture();
    arrive(f.db, 'davide', ['Earlier talk', { own: 'My earlier answer' }], { at: '2026-11-06T09:40:00Z' });
    const earlier = lead.openJob(f.db, f.cfg, 'acme', queue(f.db, 'mail', ['Older']).messages, { ...fields, title: 'Older job' }, NOW);
    f.db.prepare("UPDATE job SET state='done'").run();
    const job = lead.openJob(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Review the package']).messages, { ...fields, note: 'Same package as the mail', related: earlier }, NOW);
    await f.run('start_chat');
    const text = f.turn().text;
    expect(text).toContain('Antonio has not approved this job');
    expect(text).not.toContain('Approval timestamp');
    expect(text).toContain('Same package as the mail');
    expect(text).toContain(`#${earlier} Older job`);
    expect(f.ticket(job).lead_related).toBe(earlier);
    expect(text).toContain('Earlier talk');
    expect(text).toContain('My earlier answer');
    expect(text).toContain(`lead tell ${job}`);
  });

  it('waits as Ready to close until Antonio wrote in its chat', async () => {
    await using f = await fixture();
    const job = lead.openJob(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Review']).messages, fields, NOW);
    await f.run('start_chat');
    f.finish('All fine.\nSTATUS: done | Package checked');
    await f.run('collect');
    expect(f.ticket(job)).toMatchObject({ lifecycle: 'active', report: 'needs_you', report_line: 'Ready to close: Package checked', owner_wrote_at: null });
    const session = String(f.ticket(job).session_id);
    f.peer.admissions.set('msg_his', { id: 'msg_his', sessionID: session, time: { created: Date.now() + 5 }, type: 'user', payload: { text: 'ok close' }, delivery: 'queue' } as never);
    f.peer.finish(session, 'msg_his', 'Closing.\nSTATUS: done | Closed on his word', 'succeeded', undefined, Date.now() + 1_000);
    enqueue(f.db, 'sync', 'sync:test', {}, job);
    await f.run('sync');
    expect(f.ticket(job)).toMatchObject({ lifecycle: 'done', report: 'done' });
    expect(f.ticket(job).owner_wrote_at).not.toBeNull();
  });

  it('closes by itself as before when Antonio started it', async () => {
    await using f = await fixture();
    const id = Number(f.db.prepare("INSERT INTO ticket(title,client,created_at) VALUES ('By hand','acme',?)").run(NOW).lastInsertRowid);
    lead.syncLeads(f.db, f.cfg);
    approve(f.cfg, f.db, id, 'Go');
    await f.run('start_chat');
    expect(f.turn().text).toContain('Approval timestamp');
    f.finish('STATUS: done | Done');
    await f.run('collect');
    expect(f.ticket(id).lifecycle).toBe('done');
  });

  it('gets later input with his own reply quoted, never withdrawn, and a note on its own', async () => {
    await using f = await fixture();
    const job = lead.openJob(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Review']).messages, fields, NOW);
    await f.run('start_chat');
    f.finish('STATUS: needs_you | Approve the text');
    await f.run('collect');
    const at = new Date(Date.now() + 60_000).toISOString();
    const more = queue(f.db, 'davide', ['Also the sizing']);
    const reply = arrive(f.db, 'davide', [{ own: 'I told him myself' }], { at });
    f.db.prepare("UPDATE batch SET state='done',outcome='answered' WHERE id=?").run(reply.batch);
    lead.assignMessages(f.db, f.cfg, 'acme', more.messages, job, { note: 'Second ask' }, NOW);
    schedule(f.db, f.cfg);
    await f.run('forward');
    expect(f.turn().text).toContain('Also the sizing');
    expect(f.turn().text).toContain('I told him myself');
    expect(f.turn().text).toContain('Second ask');
    f.db.prepare("UPDATE job SET next_at='2000-01-01T00:00:00.000000Z' WHERE state='queued'").run();
    await f.run('collect');
    expect(f.db.prepare('SELECT state FROM turn ORDER BY id DESC LIMIT 1').get()!.state).toBe('admitted');
    expect(f.peer.admissions.size).toBe(1);
    f.finish('STATUS: needs_you | Approve');
    await f.run('collect');
    lead.noteForJob(f.db, job, 'Drop the sizing', NOW);
    schedule(f.db, f.cfg);
    await f.run('forward');
    expect(f.turn().text).toContain('Drop the sizing');
    schedule(f.db, f.cfg);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='forward' AND state='queued'").get()!.n).toBe(0);
  });
});

describe('stop, later and give to lead', () => {
  const interrupts = (f: Awaited<ReturnType<typeof fixture>>) => {
    const seen: string[] = [];
    f.peer.state.hook = (call, response) => {
      if (!call.url.pathname.endsWith('/interrupt')) return false;
      seen.push(call.url.pathname);
      f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'interrupted');
      f.peer.json(response, { data: { interrupted: true } });
      return true;
    };
    return seen;
  };
  const due = (f: Awaited<ReturnType<typeof fixture>>) => f.db.prepare("UPDATE job SET next_at='2000-01-01T00:00:00.000000Z' WHERE state='queued'").run();

  it.each(['later', 'stop'] as const)('%s interrupts the turn under way and queues no recovery', async (action) => {
    await using f = await fixture();
    const seen = interrupts(f);
    const job = lead.openJob(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Review']).messages, fields, NOW);
    await f.run('start_chat');
    f.peer.deliver(f.turn().session_id, f.turn().prompt_id);
    if (action === 'later') lead.putLater(f.db, job); else lead.stopJob(f.db, job, 'Not for me');
    await chat.haltTurns(f.db, () => connect(f.cfg));
    expect(seen).toHaveLength(1);
    due(f);
    await f.run('collect');
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM turn WHERE kind='recovery'").get()!.n).toBe(0);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM job WHERE state IN ('queued','running','parked')").get()!.n).toBe(0);
    expect(f.ticket(job)).toMatchObject({ halt: null, lifecycle: action === 'later' ? 'active' : 'dismissed' });
  });

  it('holds input while put aside, then delivers it with a warning on resume or at once when urgent', async () => {
    await using f = await fixture();
    const job = lead.openJob(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Review']).messages, fields, NOW);
    await f.run('start_chat');
    f.finish('STATUS: needs_you | Approve');
    await f.run('collect');
    lead.putLater(f.db, job);
    lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['More']).messages, job, {}, NOW);
    schedule(f.db, f.cfg);
    expect(claim(f.db, f.cfg, 'run')).toBeNull();
    lead.resumeTicket(f.db, job);
    await f.run('forward');
    expect(f.turn().text).toContain('More');
    expect(f.turn().text).toContain('check your earlier findings');
    f.finish('STATUS: needs_you | Approve');
    await f.run('collect');
    lead.putLater(f.db, job);
    lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Prod is down']).messages, job, { urgent: true }, NOW);
    expect(f.ticket(job).later_at).toBeNull();
  });

  it('gives a personal card and a skipped batch to the lead with a note', async () => {
    await using f = await fixture();
    const call = queue(f.db, 'elena', ['Can you look at the quota?']);
    const card = lead.personalTicket(f.db, 'acme', call.messages, { title: 'Elena', summary: '' }, NOW);
    lead.giveTicket(f.db, f.cfg, card, 'This is work', NOW);
    expect(f.ticket(card).lifecycle).toBe('dismissed');
    const noise = queue(f.db, 'davide', ['Thanks']);
    lead.skipMessages(f.db, 'acme', noise.messages, 'Thanks', NOW);
    lead.giveBatch(f.db, f.cfg, noise.batch, undefined, NOW);
    expect(lead.waitingMessages(f.db, 'acme')).toMatchObject([{ message: call.messages[0], note: 'This is work' }, { message: noise.messages[0], note: null }]);
    expect(() => lead.giveTicket(f.db, f.cfg, card, '', NOW)).toThrow();
  });
});
