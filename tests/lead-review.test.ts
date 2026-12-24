// Sequences found by the review of the lead: each once lost a message, or let a job run without Antonio's yes
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import * as chat from '../src/core/chat.ts';
import { prepareStart } from '../src/core/db.ts';
import { ingest, schedule } from '../src/core/ingest.ts';
import { claim, enqueue, hasPendingInput, holdsInput, reclaimExpired } from '../src/core/jobs.ts';
import * as lead from '../src/core/lead.ts';
import { applyLeadDecision } from '../src/core/lead-triage.ts';
import { leadPass } from '../src/core/lead-chat.ts';
import { connect } from '../src/core/opencode.ts';
import { approve } from '../src/core/approval.ts';
import { close, expireWaits, muteTicket, ticketMessages } from '../src/core/tickets.ts';
import { arrive, later, leadFixture, NOW, queue } from './lead-support.ts';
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
  let at = NOW;
  const due = () => db.prepare("UPDATE job SET next_at='2000-01-01T00:00:00.000000Z' WHERE state='queued'").run();
  const exec = async (job: any) => (job.kind === 'start_chat' ? chat.startChat : job.kind === 'forward' ? chat.forward : job.kind === 'collect' ? chat.collect : chat.sync)(cfg, db, job);
  const run = async () => { due(); const job = claim(db, cfg, 'run'); if (!job) return null; await exec(job); return job.kind; };
  const turn = () => db.prepare('SELECT * FROM turn ORDER BY id DESC LIMIT 1').get() as any;
  const finish = (text: string) => peer.finish(turn().session_id, turn().prompt_id, text);
  const ticket = (id: number) => db.prepare('SELECT * FROM ticket WHERE id=?').get(id) as any;
  const one = (sql: string) => db.prepare(sql).all();
  const prompts = () => peer.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/prompt')).map((call) => ({ id: String(call.body.id), text: String(call.body.text) }));
  const interrupts: string[] = [];
  peer.state.hook = (call, response) => {
    if (!call.url.pathname.endsWith('/interrupt')) return false;
    interrupts.push(call.url.pathname);
    peer.json(response, { data: { interrupted: true } });
    return true;
  };
  return { peer, cfg, db, run, exec, due, turn, finish, ticket, one, prompts, interrupts, halt: () => chat.haltTurns(db, () => connect(cfg)),
    pass: (minutes = 0) => { at = later(minutes); return leadPass(cfg, db, { peer: () => connect(cfg), now: () => at }); },
    async [Symbol.asyncDispose]() { db.close(); await peer[Symbol.asyncDispose](); } };
}
type F = Awaited<ReturnType<typeof fixture>>;
const open = (f: F, conv: string, texts: string[], title = 'Rancher review') => { const q = queue(f.db, conv, texts); return { ...q, job: lead.openJob(f.db, f.cfg, 'acme', q.messages, { ...fields, title }, NOW) }; };
const edit = (f: F, id: number, conv: string, text: string) => {
  const saved = f.db.prepare('SELECT native_id FROM message WHERE id=?').get(id)!;
  ingest(f.db, { source: 'teamsrelay', account: 'me@acme.invalid', conversation_id: conv, message_id: saved.native_id, sender_is_me: false, sender: 'davide@acme.invalid', sender_name: 'Davide', sent_at: '2026-11-06T09:55:00Z', text });
};
const approvalWords = (text: string) => ({ approvedHeader: text.includes('Approval timestamp'), notApproved: text.includes('has not approved this job'), reminderOnly: text.startsWith('New input for ticket') });

it('edited then skipped message poisons the lead', async () => {
  await using f = await fixture();
  const a = queue(f.db, 'davide', ['Wrong text']);
  await f.pass(0);
  edit(f, a.messages[0]!, 'davide', 'Thanks');
  f.peer.finish('ses_1', f.prompts()[0]!.id, 'nothing');
  const batch = Number(f.db.prepare("INSERT INTO batch(conversation,state,created_at,outcome) VALUES (?,'pending',?,'triage')").run(a.conversation, NOW).lastInsertRowid);
  f.db.prepare('UPDATE message SET batch=? WHERE id=?').run(batch, a.messages[0]!);
  applyLeadDecision(f.db, f.cfg, 'acme', batch, { work: false, personal: null, reason: 'thanks', confidence: 1 }, later(1));
  await f.pass(2);
  f.peer.finish('ses_1', f.prompts().at(-1)!.id, 'nothing');
  await f.pass(3); await f.pass(30);
  expect(f.one('SELECT message,batch,turn,settled_at FROM lead_message')).toEqual([]);
  const b = queue(f.db, 'mail', ['Real work'], later(40));
  await f.pass(40);
  const n = f.prompts().length;
  f.peer.deliver('ses_1', f.prompts().at(-1)!.id);
  expect(f.prompts().at(-1)!.text.match(/New messages to route: .*/)?.[0]).toEqual('New messages to route: 2.');
  await f.pass(41);
  
  await f.pass(56);
  
});

it('shared second request on a closed job', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Two requests'], 'A');
  const b = lead.openJob(f.db, f.cfg, 'acme', a.messages, { ...fields, title: 'B' }, NOW);
  f.db.prepare("UPDATE ticket SET lifecycle='done',closed_at=? WHERE id=?").run(NOW, b);
  schedule(f.db, f.cfg);
  
  
  lead.assignMessages(f.db, f.cfg, 'acme', a.messages, a.job, {}, later(1));
  
  expect(lead.waitingMessages(f.db, 'acme').length).toEqual(0);
});

it('off with a job still queued', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Delete the cluster']);
  f.cfg.clients.acme!.lead = false;
  schedule(f.db, f.cfg);
  expect(f.one('SELECT kind,state,ticket FROM job')).toMatchObject([{ kind: 'start_chat', state: 'queued' }]); expect(f.one('SELECT id,ticket,state,outcome FROM batch')).toMatchObject([{ ticket: 1, state: 'pending', outcome: 'routed' }]);
  f.due();
  const job = f.db.prepare("SELECT * FROM job WHERE kind='start_chat'").get();
  f.db.prepare("UPDATE job SET state='cancelled' WHERE kind='triage'").run();
  await f.run();
  expect({ ...approvalWords(f.turn().text), hasMessage: f.turn().text.includes('Delete the cluster'), job: !!job, a: a.job }).toMatchObject({ approvedHeader: false, notApproved: true, hasMessage: true });
});

it('off with a pending note loops', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.finish('STATUS: needs_you | x'); await f.run();
  lead.noteForJob(f.db, a.job, 'Drop it', NOW);
  f.cfg.clients.acme!.lead = false;
  const kinds: unknown[] = [];
  for (let i = 0; i < 5; i++) { schedule(f.db, f.cfg); kinds.push(await f.run()); }
  expect(f.one("SELECT COUNT(*) AS n FROM job WHERE kind='forward'")).toMatchObject([{ n: 1 }]);
});

it('reopened before its first brief', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Delete the cluster']);
  lead.stopJob(f.db, a.job, 'no');
  const m = queue(f.db, 'davide', ['Now please also restart prod']);
  lead.assignMessages(f.db, f.cfg, 'acme', m.messages, a.job, {}, later(5));
  schedule(f.db, f.cfg); const kind = await f.run();
  expect({ kind, ...approvalWords(f.turn().text), text: f.turn().text.slice(0, 200) }).toMatchObject({ kind: 'forward', approvedHeader: false, notApproved: true, reminderOnly: false });
});

it('later while the brief waits in the inbox', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review the package']);
  await f.run(); lead.putLater(f.db, a.job); await f.halt(); await f.run();
  expect(f.one('SELECT state,outcome FROM batch')).toMatchObject([{ state: 'pending', outcome: 'routed' }]); 
  lead.resumeTicket(f.db, a.job); schedule(f.db, f.cfg); const kind = await f.run();
  expect({ kind, ...approvalWords(f.turn().text), hasMessage: f.turn().text.includes('Review the package') }).toMatchObject({ notApproved: true, hasMessage: true });
});

it('later while input waits behind his own turn', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.finish('STATUS: needs_you | x'); await f.run();
  lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['IMPORTANT INPUT']).messages, a.job, {}, NOW);
  schedule(f.db, f.cfg); await f.run();
  lead.putLater(f.db, a.job); await f.halt(); await f.run();
  lead.resumeTicket(f.db, a.job); schedule(f.db, f.cfg); await f.run();
  expect({ hasMessage: f.turn().text.includes('IMPORTANT INPUT'), batches: f.one('SELECT id,state,outcome FROM batch') }).toMatchObject({ hasMessage: true });
});

it('later before the prompt is sent', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  const job = claim(f.db, f.cfg, 'run');
  lead.putLater(f.db, a.job); await f.halt();
  await f.exec(job); await f.halt();
  expect({ prompts: f.prompts().length, later: f.ticket(a.job).later_at, halt: f.ticket(a.job).halt }).toMatchObject({ prompts: 0 });
});

it('later while a recovery waits out its backoff', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'failed', { type: 'provider.rate-limit', message: 'limit' } as never); await f.run();
  lead.putLater(f.db, a.job); await f.halt();
  const kind = await f.run();
  expect({ kind, prompts: f.prompts().length, later: !!f.ticket(a.job).later_at, turn: f.turn().state }).toMatchObject({ kind: null, prompts: 1, later: true });
  const text = f.turn().text as string;
  expect({ normalRules: text.includes("continue only remaining work under Antonio's normal rules"), notApprovedOutsideQuote: text.split('Original immutable request')[0]!.includes('not approved') }).toMatchObject({ notApprovedOutsideQuote: true });
});

it('later holds a slot', async () => {
  await using f = await fixture();
  f.cfg.jobs.turn_concurrency = 1;
  const a = open(f, 'davide', ['A'], 'A'); open(f, 'mail', ['B'], 'B');
  const hook = f.peer.state.hook; f.peer.state.hook = (_c, r) => { f.peer.json(r, {}, 503); return true; };
  await f.run(); f.peer.state.hook = hook;
  lead.putLater(f.db, a.job); f.due();
  expect(claim(f.db, f.cfg, 'run')?.ticket ?? null).toEqual(2); 
});

it('stale halt after resume', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.finish('STATUS: needs_you | x'); await f.run();
  lead.putLater(f.db, a.job); lead.resumeTicket(f.db, a.job);
  schedule(f.db, f.cfg); await f.run(); f.peer.deliver(f.turn().session_id, f.turn().prompt_id);
  await f.halt();
  f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'interrupted'); await f.run(); schedule(f.db, f.cfg);
  expect({ interrupts: f.interrupts.length, open: f.one("SELECT kind FROM job WHERE state IN ('queued','running')"), later: f.ticket(a.job).later_at }).toMatchObject({ interrupts: 0, open: [{ kind: 'forward' }], later: null });
});

it('move away from a ticket Antonio made and started', async () => {
  await using f = await fixture();
  const id = Number(f.db.prepare("INSERT INTO ticket(title,client,created_at) VALUES ('By hand','acme',?)").run(NOW).lastInsertRowid);
  lead.syncLeads(f.db, f.cfg); approve(f.cfg, f.db, id, 'Go');
  const right = open(f, 'mail', ['Other']);
  const m = queue(f.db, 'davide', ['Not for it']);
  lead.assignMessages(f.db, f.cfg, 'acme', m.messages, id, {}, NOW);
  lead.moveMessages(f.db, f.cfg, 'acme', m.messages, right.job, later(1));
  expect({ lifecycle: f.ticket(id).lifecycle, line: f.ticket(id).report_line }).toMatchObject({ lifecycle: 'active' });
});

it('join with only a shared request, and one approved by hand', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Two requests in one'], 'A');
  const b = lead.openJob(f.db, f.cfg, 'acme', a.messages, { ...fields, title: 'B' }, NOW);
  const c = open(f, 'mail', ['C'], 'C');
  lead.joinJobs(f.db, f.cfg, 'acme', b, c.job, later(1));
  expect(ticketMessages(f.db, c.job).map((m) => m.text)).toEqual(['Two requests in one', 'C']);
  const id = Number(f.db.prepare("INSERT INTO ticket(title,client,created_at) VALUES ('By hand','acme',?)").run(NOW).lastInsertRowid);
  lead.syncLeads(f.db, f.cfg); approve(f.cfg, f.db, id, 'Do it like this');
  expect(() => lead.joinJobs(f.db, f.cfg, 'acme', id, c.job, later(1))).toThrow('Antonio started');
  expect(f.ticket(id).lifecycle).toEqual('active');
});

it('repeated open for a second request', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Two requests'], 'A');
  const b = [1, 2].map(() => lead.openJob(f.db, f.cfg, 'acme', a.messages, { ...fields, title: 'B' }, NOW));
  const y = [1, 2].map(() => lead.personalTicket(f.db, 'acme', a.messages, { title: 'Call', summary: '' }, NOW));
  expect({ a: a.job, b, y }).toMatchObject({ b: [2, 2], y: [3, 3] });
});

it('urgent repeat', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A']); lead.putLater(f.db, a.job);
  const m = queue(f.db, 'davide', ['prod down']);
  lead.assignMessages(f.db, f.cfg, 'acme', m.messages, a.job, {}, NOW);
  lead.assignMessages(f.db, f.cfg, 'acme', m.messages, a.job, { urgent: true, note: 'overlap note' }, NOW);
  expect({ later: !!f.ticket(a.job).later_at, notes: f.one('SELECT note FROM lead_message'), jobnotes: f.one('SELECT * FROM lead_note') }).toMatchObject({ later: false, jobnotes: [{ text: 'overlap note' }] });
});

it('stop on Later without a chat, then reopened', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A']); lead.putLater(f.db, a.job); lead.stopJob(f.db, a.job, '');
  lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['new ask']).messages, a.job, {}, later(5));
  schedule(f.db, f.cfg);
  expect({ lifecycle: f.ticket(a.job).lifecycle, later: !!f.ticket(a.job).later_at, ran: await f.run() }).toMatchObject({ lifecycle: 'active', later: false, ran: 'forward' });
});

it('done with input the lead just gave', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A']);
  const m = queue(f.db, 'davide', ['UNREAD']);
  await new Promise((r) => setTimeout(r, 20));
  await f.run(); f.peer.deliver(f.turn().session_id, f.turn().prompt_id);
  lead.assignMessages(f.db, f.cfg, 'acme', m.messages, a.job, {}); schedule(f.db, f.cfg);
  f.finish('STATUS: needs_you | x'); await f.run();
  close(f.db, a.job, 'ok'); schedule(f.db, f.cfg);
  expect({ batch: f.one(`SELECT state,outcome,prompt_id FROM batch WHERE id=${m.batch}`), waiting: lead.waitingMessages(f.db, 'acme').length }).toMatchObject({ batch: [{ state: 'pending', outcome: 'lead' }], waiting: 1 });
});

it('two messages in one timed out turn', async () => {
  await using f = await fixture();
  queue(f.db, 'davide', ['old'], NOW); const b = queue(f.db, 'mail', ['young'], later(10));
  await f.pass(12); f.peer.deliver('ses_1', f.prompts()[0]!.id);
  await f.pass(15); await f.pass(16); await f.pass(20);
  expect({ prompts: f.prompts().length, interrupts: f.interrupts.length, young: f.one(`SELECT turn,settled_at FROM lead_message WHERE message=${b.messages[0]}`), turns: f.one('SELECT id,state FROM lead_turn') }).toMatchObject({ prompts: 2, young: [{ turn: 2, settled_at: null }] });
  await f.pass(25); 
});

it('daemon away for 20 minutes does not count towards the wait', async () => {
  await using f = await fixture();
  queue(f.db, 'davide', ['queued before shutdown']);
  lead.holdDowntime(f.db, later(1), later(21));
  await f.pass(21);
  expect(f.prompts()).toHaveLength(1);
  expect(f.one('SELECT lead FROM ticket')).toEqual([]);
  await f.pass(35);
  expect(f.one('SELECT lead FROM ticket')).toEqual([{ lead: 'unrouted' }]);
});

it('wait expiry on Later, mute', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A']); f.db.prepare("UPDATE job SET state='done'").run(); f.db.prepare("UPDATE batch SET state='done',outcome='forwarded'").run();
  f.db.prepare("UPDATE ticket SET report='waiting_them',report_at=? WHERE id=?").run(NOW, a.job);
  lead.putLater(f.db, a.job);
  expect(expireWaits(f.db, () => 'No answer', later(99))).toEqual([]);
  expect(muteTicket(f.db, a.job, 60)).toEqual([1]);
});

it('closed job, batch with no inferable client', async () => {
  await using f = await fixture();
  const m = arrive(f.db, 'x', ['from acme', 'second'], { account: 'me@nowhere.invalid' });
  f.db.prepare("UPDATE message SET sender='external' WHERE id=?").run(m.messages[1]!);
  lead.queueForLead(f.db, 'acme', m.batch, NOW);
  const job = lead.openJob(f.db, f.cfg, 'acme', [m.messages[0]!], fields, NOW);
  lead.assignMessages(f.db, f.cfg, 'acme', [m.messages[1]!], job, {}, NOW);
  f.db.prepare("UPDATE ticket SET lifecycle='done',closed_at=? WHERE id=?").run(NOW, job);
  schedule(f.db, f.cfg); schedule(f.db, f.cfg);
  expect({ batches: f.one('SELECT id,ticket,state,outcome FROM batch'), waiting: lead.waitingMessages(f.db, 'acme').map((r) => r.message), jobs: f.one("SELECT kind,state FROM job WHERE kind<>'start_chat'") }).toMatchObject({ waiting: [1, 2] });
});

it('started Not routed card', async () => {
  await using f = await fixture();
  queue(f.db, 'davide', ['late']); const [id] = lead.expireUnrouted(f.db, 'acme', later(16));
  approve(f.cfg, f.db, id!, 'go'); schedule(f.db, f.cfg);
  f.db.prepare("UPDATE conversation SET muted_until='9999-12-31T23:59:59.000000Z'").run();
  ingest(f.db, { source: 'teamsrelay', account: 'me@acme.invalid', conversation_id: 'davide', message_id: 'zz1', sender_is_me: false, sender: 'davide@acme.invalid', sender_name: 'D', sent_at: '2026-11-06T09:56:00Z', text: 'follow up' });
  schedule(f.db, f.cfg);
  expect({ lead: f.ticket(id!).lead, lifecycle: f.ticket(id!).lifecycle, followUp: f.one('SELECT outcome FROM batch ORDER BY id DESC LIMIT 1') }).toMatchObject({ lead: 'job', followUp: [{ outcome: 'triage' }] });
});

it('reminder for queued brief with overlap update lost on failure', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A']);
  lead.tellLead(f.db, f.cfg, a.job, 'overlap', 'same as other', NOW);
  await f.pass(0); f.peer.finish('ses_1', f.prompts()[0]!.id, '', 'failed', { type: 'provider.rate-limit', message: 'x' } as never);
  await f.pass(1); await f.pass(120); await f.pass(240);
  expect({ prompts: f.prompts().length, updates: f.one('SELECT turn FROM lead_update') }).toMatchObject({ prompts: 2, updates: [{ turn: 2 }] });
});

const typed = (f: F, session: string, id: string) => { const h = f.peer.messages.get(session) ?? []; h.push({ id, type: 'user', text: 'yes, do it', time: { created: Date.now() } } as never); f.peer.messages.set(session, h); };
const chain = (f: F, more: (call: any, response: any, request: any) => boolean | Promise<boolean>) => { const base = f.peer.state.hook!; f.peer.state.hook = async (c, r, q) => await more(c, r, q) || await base(c, r, q); };

it('daemon restart with a prepared input on Later holds every chat', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review'], 'A');
  await f.run(); f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'failed', { type: 'provider.rate-limit', message: 'limit' } as never); await f.run();
  lead.putLater(f.db, a.job); await f.halt(); f.due();
  open(f, 'mail', ['B'], 'B');
  // The two expressions of startRuntime: reconcile at start, holding() per tick
  const reconcile = f.db.prepare("SELECT id FROM job WHERE state IN ('queued','running') AND (kind='collect' OR turn_id IS NOT NULL OR reserved_at IS NOT NULL)").all().map((r) => Number(r.id));
  const now = new Date().toISOString().replace('Z', '000Z');
  const holding = reconcile.some((id) => holdsInput(f.db, id, now));
  expect({ reconcile, holding, next: claim(f.db, f.cfg, 'run', undefined, { runtime: true, inputReady: !holding })?.ticket ?? null }).toMatchObject({ holding: false, next: 2 });
});

it('halted mark survives a re-sent prompt', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  f.peer.state.losePrompt = true;
  await f.run();
  
  lead.putLater(f.db, a.job); await f.halt();
  expect({ err: f.turn().last_error, inbox: f.peer.admissions.size }).toMatchObject({ inbox: 0 });
  lead.resumeTicket(f.db, a.job); schedule(f.db, f.cfg);
  expect({ kind: await f.run(), prompts: f.prompts().map((p) => p.id === f.turn().prompt_id), err: f.turn().last_error }).toMatchObject({ prompts: [true] });
  f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'failed', { type: 'provider.rate-limit', message: 'limit' } as never);
  await f.run();
  
});

it('cancel fails while waiting', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run();
  let fail = true;
  chain(f, (c, r) => { if (c.method === 'DELETE' && fail) { fail = false; f.peer.json(r, {}, 503); return true; } return false; });
  lead.putLater(f.db, a.job); await f.halt(); await f.halt();
  expect({ halt: f.ticket(a.job).halt, later: !!f.ticket(a.job).later_at, inbox: f.peer.admissions.size }).toMatchObject({ halt: null, later: true, inbox: 0 });
});

it('Later during a prompt whose answer is lost', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  let once = true;
  chain(f, async (c, _r, q) => {
    if (!c.url.pathname.endsWith('/prompt') || !once) return false;
    once = false; lead.putLater(f.db, a.job); await f.halt();
    const s = c.url.pathname.split('/')[3]!;
    f.peer.admissions.set(String(c.body.id), { id: String(c.body.id), sessionID: s, time: { created: Date.now() }, type: 'user', payload: { text: String(c.body.text) }, delivery: 'queue' } as never);
    q.socket.destroy(); return true;
  });
  await f.run(); f.peer.deliver(f.turn().session_id, f.turn().prompt_id); await f.halt(); const kind = await f.run(); await f.halt();
  expect({ kind, later: !!f.ticket(a.job).later_at, halt: f.ticket(a.job).halt, interrupts: f.interrupts.length, turn: f.turn().state }).toMatchObject({ later: true, interrupts: 1 });
});

it('join while the prompt goes out', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Same work'], 'A'); f.db.prepare("UPDATE job SET state='done' WHERE ticket=1").run();
  const b = open(f, 'mail', ['Same work 2'], 'B');
  let once = true;
  chain(f, async (c) => { if (c.url.pathname.endsWith('/prompt') && once) { once = false; lead.joinJobs(f.db, f.cfg, 'acme', b.job, a.job); await f.halt(); } return false; });
  await f.run(); f.peer.deliver(f.turn().session_id, f.turn().prompt_id); await f.halt();
  expect({ turnTicket: f.turn().ticket, merged: f.ticket(b.job).merged_into, halt: f.ticket(b.job).halt, interrupts: f.interrupts.length }).toMatchObject({ merged: 1, interrupts: 1 });
});

it('recovery on Later then Stop', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'failed', { type: 'provider.rate-limit', message: 'limit' } as never); await f.run();
  lead.putLater(f.db, a.job); await f.halt(); lead.stopJob(f.db, a.job, 'no'); await f.halt();
  expect({ turns: f.one('SELECT kind,state FROM turn'), batches: f.one('SELECT state,outcome FROM batch'), pending: hasPendingInput(f.db, a.job, -1, true), jobs: f.one("SELECT kind,state FROM job WHERE state<>'done'") }).toMatchObject({ batches: [{ state: 'done', outcome: 'closed' }], pending: false });
  lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['new ask']).messages, a.job, {}); schedule(f.db, f.cfg);
  await f.run(); f.finish('STATUS: needs_you | ok?'); await f.run();
  expect(hasPendingInput(f.db, a.job, -1, true)).toEqual(false);
});

it('Done while an unread input waits out a retry', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.finish('STATUS: needs_you | x'); await f.run();
  lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['UNREAD']).messages, a.job, {}); schedule(f.db, f.cfg);
  let down = true; chain(f, (c, r) => { if (down && c.url.pathname.endsWith('/prompt')) { f.peer.json(r, {}, 503); return true; } return false; });
  await f.run(); down = false;
  close(f.db, a.job, 'ok'); schedule(f.db, f.cfg); await f.run(); schedule(f.db, f.cfg);
  expect({ batches: f.one('SELECT id,state,outcome FROM batch'), waiting: lead.waitingMessages(f.db, 'acme').length, sent: f.prompts().filter((p) => p.text.includes('UNREAD')).length }).toMatchObject({ waiting: 1, sent: 1 });
});

it('Done on a job that never started', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Did it already']);
  close(f.db, a.job, 'Done by hand'); schedule(f.db, f.cfg);
  expect({ waiting: lead.waitingMessages(f.db, 'acme').map((m) => m.message) }).toMatchObject({ waiting: [] });
  lead.assignMessages(f.db, f.cfg, 'acme', a.messages, a.job, {});
  
  close(f.db, a.job, 'Done'); schedule(f.db, f.cfg); lead.expireUnrouted(f.db, 'acme', new Date(Date.now() + 16 * 60000).toISOString());
  
});

it('Discuss withdrawn', async () => {
  await using f = await fixture();
  const id = Number(f.db.prepare("INSERT INTO ticket(title,client,created_at) VALUES ('By hand','acme',?)").run(NOW).lastInsertRowid);
  lead.syncLeads(f.db, f.cfg); approve(f.cfg, f.db, id, 'Is it safe?', true);
  await f.run(); expect({ discuss: f.turn().text.includes('Nothing is approved yet'), ...approvalWords(f.turn().text) }).toMatchObject({ discuss: true, approvedHeader: false });
  lead.putLater(f.db, id); await f.halt(); await f.run(); lead.resumeTicket(f.db, id); schedule(f.db, f.cfg); const kind = await f.run();
  expect({ kind, discuss: f.turn().text.includes('Nothing is approved yet'), ...approvalWords(f.turn().text) }).toMatchObject({ kind: 'forward', discuss: true, approvedHeader: false });
});

it('later input after his yes', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  await f.run(); f.finish('STATUS: needs_you | ok?'); await f.run();
  const s = f.turn().session_id; typed(f, s, 'msg_his'); f.peer.finish(s, 'msg_his', 'Sent.\nSTATUS: waiting_them | Bob: answer', 'succeeded', undefined, Date.now() + 1000);
  enqueue(f.db, 'sync', 'sync:x', {}, a.job); await f.run();
  lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['Thanks, go on']).messages, a.job, {}); schedule(f.db, f.cfg); await f.run();
  expect({ wrote: !!f.ticket(a.job).owner_wrote_at, notApproved: f.turn().text.includes('has not approved this job') }).toMatchObject({ wrote: true, notApproved: false });
});

it('counts one hour down once when OpenChamber was already unreachable', async () => {
  await using f = await fixture();
  queue(f.db, 'davide', ['x']); await f.pass(0);
  f.db.prepare('DELETE FROM lead_message').run();
queue(f.db, 'mail', ['y'], later(500));
  f.db.prepare('UPDATE lead_session SET unreachable_at=?').run(later(501));
  lead.holdDowntime(f.db, later(501), later(561)); await f.pass(561); 
  expect(f.one('SELECT held_seconds FROM lead_message WHERE settled_at IS NULL')).toMatchObject([{ held_seconds: 3600 }]);
});

it('lost original, recovery withdrawn', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['NEVER READ']);
  await f.run(); f.peer.admissions.clear(); await f.run(); await f.run();
  
  lead.putLater(f.db, a.job); await f.halt(); await f.run(); lead.resumeTicket(f.db, a.job); schedule(f.db, f.cfg); await f.run();
  expect({ kind: f.turn().kind, has: f.turn().text.includes('NEVER READ'), notApproved: f.turn().text.includes('has not approved this job') }).toMatchObject({ has: true, notApproved: true });
});

it('crash between mark, cancel and collect; tail; normal end', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['ONE']); await f.run();
  lead.assignMessages(f.db, f.cfg, 'acme', queue(f.db, 'davide', ['TWO']).messages, a.job, {}); schedule(f.db, f.cfg);
  let boom = true; chain(f, (c, r) => { if (boom && c.url.pathname.endsWith('/interrupt')) { boom = false; f.peer.json(r, {}, 503); return true; } return false; });
  f.peer.deliver(f.turn().session_id, f.turn().prompt_id);
  lead.putLater(f.db, a.job); await f.halt().catch(() => undefined);
  expect(f.ticket(a.job).halt).toEqual('later');
  f.finish('STATUS: needs_you | finished'); await f.halt(); await f.run();
  expect({ turn: f.turn().state, err: f.turn().last_error, report: f.ticket(a.job).report_line }).toMatchObject({ turn: 'done', err: null, report: 'finished' });
  lead.resumeTicket(f.db, a.job); for (let i = 0; i < 4; i++) { schedule(f.db, f.cfg); await f.run(); }
  expect(f.prompts().filter((p) => p.text.includes('TWO')).length).toEqual(1);
});

it('interrupt failed, resumed, then a real failure', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['ONE']); await f.run(); f.peer.deliver(f.turn().session_id, f.turn().prompt_id);
  let boom = true; chain(f, (c, r) => { if (boom && c.url.pathname.endsWith('/interrupt')) { boom = false; f.peer.json(r, {}, 503); return true; } return false; });
  lead.putLater(f.db, a.job); await f.halt().catch(() => undefined); lead.resumeTicket(f.db, a.job); await f.halt();
  f.peer.finish(f.turn().session_id, f.turn().prompt_id, '', 'failed', { type: 'provider.rate-limit', message: 'limit' } as never); await f.run();
  expect({ recoveries: f.one("SELECT 1 FROM turn WHERE kind='recovery'").length }).toMatchObject({ recoveries: 1 });
});

it('move takes back a prompt whose answer was lost', async () => {
  await using f = await fixture();
  const q = queue(f.db, 'davide', ['MINE', 'NOT MINE']); const a = lead.openJob(f.db, f.cfg, 'acme', q.messages, { ...fields, title: 'A' }, NOW);
  f.peer.state.losePrompt = true; await f.run();
  const b = open(f, 'mail', ['B'], 'B'); f.db.prepare('UPDATE job SET state=\'done\' WHERE ticket=?').run(b.job);
  lead.moveMessages(f.db, f.cfg, 'acme', [q.messages[1]!], b.job); await f.halt();
  await f.run();
  expect({ sentAgainWithMoved: f.prompts().length === 2 && f.prompts()[1]!.text.includes('NOT MINE'), err: f.turn().last_error, a }).toMatchObject({ sentAgainWithMoved: false });
});
it('second request a started job never read becomes a card of its own when the job closes', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Two requests'], 'A'), b = open(f, 'mail', ['Other'], 'B');
  f.db.prepare("UPDATE job SET state='done' WHERE ticket=?").run(a.job);
  await f.run(); f.finish('STATUS: needs_you | x'); await f.run();
  lead.assignMessages(f.db, f.cfg, 'acme', a.messages, b.job, {}, NOW);
  close(f.db, b.job, 'x'); schedule(f.db, f.cfg);
  const card = f.one("SELECT id FROM ticket WHERE lead='unrouted'")[0]!;
  expect(ticketMessages(f.db, Number(card.id)).map((m) => m.text)).toEqual(['Two requests']);
  expect(ticketMessages(f.db, a.job).map((m) => m.text)).toEqual(['Two requests']);
});

it('start that failed, then Later and Resume, holds nobody after a restart', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A'], 'A');
  const hook = f.peer.state.hook!; f.peer.state.hook = (_c, r) => { f.peer.json(r, {}, 503); return true; };
  await f.run(); f.peer.state.hook = hook;
  const id = Number(f.one("SELECT id FROM job WHERE kind='start_chat'")[0]!.id);
  expect(holdsInput(f.db, id)).toBe(true);
  lead.putLater(f.db, a.job); lead.resumeTicket(f.db, a.job);
  expect(holdsInput(f.db, id)).toBe(false);
});

it('failed cancel after a lost answer is tried again', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['Review']);
  f.peer.state.losePrompt = true; await f.run();
  lead.putLater(f.db, a.job); f.db.prepare('UPDATE ticket SET halt=NULL').run();
  let fail = true; chain(f, (c, r) => { if (c.method === 'DELETE' && fail) { fail = false; f.peer.json(r, {}, 503); return true; } return false; });
  await f.halt();
  expect({ halt: f.ticket(a.job).halt, inbox: f.peer.admissions.size }).toEqual({ halt: 'later', inbox: 1 });
  await f.halt();
  expect({ halt: f.ticket(a.job).halt, inbox: f.peer.admissions.size }).toEqual({ halt: null, inbox: 0 });
});

it('failed read keeps the mark of a withdrawn input, so it never goes out under the same id', async () => {
  await using f = await fixture();
  const q = queue(f.db, 'davide', ['MINE', 'NOT MINE']); const a = lead.openJob(f.db, f.cfg, 'acme', q.messages, { ...fields, title: 'A' }, NOW);
  f.peer.state.losePrompt = true; await f.run();
  const b = open(f, 'mail', ['B'], 'B'); f.db.prepare("UPDATE job SET state='done' WHERE ticket=?").run(b.job);
  lead.moveMessages(f.db, f.cfg, 'acme', [q.messages[1]!], b.job); await f.halt();
  let down = true; chain(f, (c, r) => { if (down && c.method === 'GET' && c.url.pathname.endsWith('/message')) { down = false; f.peer.json(r, {}, 503); return true; } return false; });
  await f.run(); await f.run(); schedule(f.db, f.cfg); await f.run();
  const sent = f.prompts().filter((p) => p.text.includes('MINE') && f.db.prepare('SELECT ticket FROM turn WHERE prompt_id=?').get(p.id)!.ticket === a);
  expect(new Set(sent.map((p) => p.id)).size).toBe(sent.length);
  const [around, own] = sent.at(-1)!.text.split('Messages of this job:');
  expect(around).toContain('do not work on it');
  expect(own).toContain('MINE');
  expect(own).not.toContain('NOT MINE');
});

it('slot of a Later job is free again after the daemon died in its start', async () => {
  await using f = await fixture();
  const a = open(f, 'davide', ['A']); claim(f.db, f.cfg, 'run'); lead.putLater(f.db, a.job);
  reclaimExpired(f.db, new Date(Date.now() + 3_600_000).toISOString());
  expect(f.one('SELECT state,reserved_at FROM job')).toEqual([{ state: 'queued', reserved_at: null }]);
});
