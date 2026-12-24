import { writeFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import * as chat from '../src/core/chat.ts';
import { answerCommands, commandLines, words } from '../src/core/commands.ts';
import { chatDirectories, chatDirectory, loadConfig } from '../src/core/config.ts';
import { openDb, prepareStart } from '../src/core/db.ts';
import * as jobs from '../src/core/jobs.ts';
import { leadPass } from '../src/core/lead-chat.ts';
import * as lead from '../src/core/lead.ts';
import { connectFor } from '../src/core/opencode.ts';
import { Away, retitlePass } from '../src/core/retitle.ts';
import { assessmentPayload, route, syncMachines } from '../src/core/tickets.ts';
import { AT, chatFixture, claimed, proposed, row } from './chat-support.ts';
import { arrive, later, leadFixture, NOW, queue } from './lead-support.ts';
import { scriptedPeer } from './opencode-support.ts';
import { scratch } from './support.ts';

const NODE = '0123456789ab', FOLDER = `/nodes/${NODE}/home/me/acme`;
type Peer = Awaited<ReturnType<typeof scriptedPeer>>;

// acme is pinned to the machine "far"; "off" makes every call that concerns it answer as OpenChamber does for an absent one
function pin(cfg: ReturnType<typeof loadConfig>, client: string, fields: Record<string, unknown> = {}): void {
  cfg.machines = { far: { node: NODE, vault: '/home/me/Vault' } };
  cfg.clients[client] = { accounts: [], domains: [], keywords: [], ...cfg.clients[client], ...fields, machine: 'far', directory: FOLDER };
}

// As OpenChamber routes: the machine is the one named in the query or the header, or the one that holds the session. A folder
// in the body names none, so such a create lands here (strays) and is not found on the machine
function remote(peer: Peer) {
  const state = { off: false, strays: new Set<string>() };
  peer.state.hook = (call, response, request) => {
    const id = /^\/api\/session\/(ses_[^/]+)/.exec(call.url.pathname)?.[1];
    const named = [call.url.searchParams.get('directory'), request.headers['x-opencode-directory']].some((value) => String(value ?? '').startsWith('/nodes/'));
    if (!named && call.method === 'POST' && call.url.pathname === '/api/session') {
      if (String((call.body.location as { directory: string }).directory).startsWith('/nodes/')) state.strays.add(`ses_${peer.sessions.size + 1}`);
      return false;
    }
    if (named && id && state.strays.has(id)) { peer.json(response, { _tag: 'SessionNotFoundError', sessionID: id }, 404); return true; }
    const far = named || !!id && !state.strays.has(id) && !!peer.sessions.get(id)?.location.directory.startsWith('/nodes/');
    if (far && state.off) { peer.json(response, { error: 'The machine did not answer in time through the relay', code: 'node_unreachable' }, 503); return true; }
    // OpenChamber answers for one machine at a time
    if (call.url.pathname === '/api/session/active') {
      peer.json(response, { data: Object.fromEntries([...peer.sessions.values()].filter((session) => session.location.directory.startsWith('/nodes/') === far
        && (session.time.busy ?? 0) > (session.time.idle ?? 0)).map((session) => [session.id, { type: 'running' }])) });
      return true;
    }
    return false;
  };
  return state;
}

const prompts = (peer: Peer) => peer.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/prompt')).map((call) => ({ id: String(call.body.id), text: String(call.body.text) }));
const due = (db: DatabaseSync) => db.prepare("UPDATE job SET next_at='2026-11-06T00:00:00.000000Z' WHERE state='queued'").run();

async function chatOnMachine(options: { lead?: boolean } = {}) {
  const peer = await scriptedPeer(), files = chatFixture(peer.url), db = openDb(files.path);
  pin(files.cfg, 'synthetic-client', options);
  return { peer, machine: remote(peer), cfg: files.cfg, db, async [Symbol.asyncDispose]() { db.close(); await peer[Symbol.asyncDispose](); } };
}

describe('the config', () => {
  const load = (text: string) => { const files = scratch(); writeFileSync(files.config, `[db]\npath = "x.db"\n${text}`); return loadConfig(files.config); };
  const machine = `[machines.far]\nnode = "${NODE}"\n`;

  it('names a folder on a machine as OpenChamber does, POSIX and Windows', () => {
    const cfg = load(`${machine}[clients.a]\nmachine = "far"\ndirectory = "/home/me/a/"\n[clients.b]\nmachine = "far"\ndirectory = 'C:\\work\\b'\n[clients.c]\ndirectory = "c"\n`);
    expect(chatDirectory(cfg, 'a')).toBe(`/nodes/${NODE}/home/me/a`);
    expect(chatDirectory(cfg, 'b')).toBe(`/nodes/${NODE}/C:/work/b`);
    expect(chatDirectories(cfg, 'a')).toEqual([`/nodes/${NODE}/home/me/a`, `/nodes/${NODE}/C:/work/b`]);
    expect(chatDirectories(cfg).some((directory) => directory.startsWith('/nodes/'))).toBe(false);
  });

  it.each([
    ['an unknown machine', '[clients.a]\nmachine = "far"\ndirectory = "/a"\n'],
    ['no folder', `${machine}[clients.a]\nmachine = "far"\n`],
    ['a relative folder', `${machine}[clients.a]\nmachine = "far"\ndirectory = "a"\n`],
    ['a folder with ..', `${machine}[clients.a]\nmachine = "far"\ndirectory = "/home/../etc"\n`],
    ['a plain OpenCode server', `[opencode]\nurl = "http://127.0.0.1:1"\n${machine}[clients.a]\nmachine = "far"\ndirectory = "/a"\n`],
    ['a bad machine id', '[machines.far]\nnode = "oe-vm"\n'],
    ['a reserved name', `[machines.events]\nnode = "${NODE}"\n`],
  ])('refuses %s', (_name, text) => { expect(() => load(text)).toThrow(); });
});

describe('a ticket chat on another machine', () => {
  it('opens there, is found there again and tells the chat how to reach Everflow', async () => {
    await using f = await chatOnMachine();
    const ticket = proposed(f.db);
    chat.approve(f.cfg, f.db, ticket, 'Go');
    f.peer.state.loseCreate = true;
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    due(f.db);
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    expect([...f.peer.sessions.values()].map((session) => session.location.directory)).toEqual([FOLDER]);
    expect(row(f.db, 'ticket', ticket)).toMatchObject({ machine: 'far', session_id: 'ses_1' });
    expect(f.machine.strays.size).toBe(0);
    const text = prompts(f.peer)[0]!.text;
    expect(text).toContain('This chat runs on far');
    expect(text).toContain('/home/me/Vault');
    expect(text).toContain('```everflow');
    expect(text).not.toContain('cli.js');
    expect(text).not.toContain(f.cfg.vault.path);
    expect(f.db.prepare("SELECT state FROM health WHERE dependency='opencode:far'").get()).toEqual({ state: 'ok' });
  });

  it('asks the right machine whether it is running', async () => {
    await using f = await chatOnMachine();
    const api = connectFor(f.cfg, f.db), there = await api.create('There', 'store', 1, undefined, undefined, FOLDER), here = await api.create('Here', 'store', 2);
    f.db.prepare("UPDATE ticket SET session_id=?,machine='far' WHERE id=?").run(there.id, proposed(f.db));
    f.peer.sessions.get(there.id)!.time.busy = Date.now();
    expect(await api.running(there.id)).toBe(true);
    expect(await api.running(here.id)).toBe(false);
  });

  it('runs the commands of a reply once, for its client only, and sends back what was asked', async () => {
    await using f = await chatOnMachine();
    const ticket = proposed(f.db), foreign = proposed(f.db, { client: 'someone-else', title: 'Foreign secret' });
    chat.approve(f.cfg, f.db, ticket, 'Go');
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    f.peer.finish('ses_1', prompts(f.peer)[0]!.id, `Looking.\n\`\`\`everflow\nmessages search --query 'it''s here'\nticket show ${foreign}\nmessages search --client someone-else\nticket close ${ticket}\n\`\`\`\nSTATUS: working | searching`);
    due(f.db);
    await chat.collect(f.cfg, f.db, claimed(f.db, f.cfg));
    const queued = f.db.prepare("SELECT payload FROM job WHERE kind='forward'").all();
    expect(queued).toHaveLength(1);
    due(f.db);
    await chat.forward(f.cfg, f.db, claimed(f.db, f.cfg));
    const text = prompts(f.peer)[1]!.text;
    expect(text).toContain("> messages search --query 'it''s here'");
    expect(text).toContain('"client":"synthetic-client"');
    expect(text).toContain(`Ticket ${foreign} is not a ticket of synthetic-client`);
    expect(text).toContain('This chat belongs to synthetic-client');
    expect(text).toContain('ticket close is not a command of this chat');
    expect(text).not.toContain('Foreign secret');
    expect(row(f.db, 'ticket', ticket).lifecycle).toBe('active');
  });

  it('stops answering a chat that only asks', async () => {
    await using f = await chatOnMachine();
    const ticket = proposed(f.db);
    chat.approve(f.cfg, f.db, ticket, 'Go');
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    let rounds = 0;
    for (; rounds < 30; rounds++) {
      f.peer.finish('ses_1', prompts(f.peer).at(-1)!.id, "```everflow\nmessages search --query 'x'\n```\nSTATUS: working | again", 'succeeded', undefined, Date.now() + rounds * 1_000);
      due(f.db);
      await chat.collect(f.cfg, f.db, claimed(f.db, f.cfg));
      due(f.db);
      const job = jobs.claim(f.db, f.cfg, 'run');
      if (!job) break;
      expect(job.kind).toBe('forward');
      await chat.forward(f.cfg, f.db, job);
    }
    expect(rounds).toBe(chat.ANSWER_ROUNDS + 1);
  });

  it('keeps the machine it was opened on when its client moves', async () => {
    await using f = await chatOnMachine();
    const ticket = proposed(f.db);
    chat.approve(f.cfg, f.db, ticket, 'Go');
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    f.cfg.clients['synthetic-client']!.machine = undefined;
    f.peer.finish('ses_1', prompts(f.peer)[0]!.id, 'STATUS: needs_you | pick one');
    due(f.db);
    await chat.collect(f.cfg, f.db, claimed(f.db, f.cfg));
    expect(row(f.db, 'ticket', ticket)).toMatchObject({ machine: 'far', report: 'needs_you' });
  });
});

describe('a machine that is off', () => {
  it('waits with its own tickets and opens none of them here', async () => {
    await using f = await chatOnMachine();
    f.machine.off = true;
    f.cfg.jobs.turn_concurrency = 1;
    const far = proposed(f.db), here = proposed(f.db, { client: null });
    chat.approve(f.cfg, f.db, far, 'Go');
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    expect(f.peer.sessions.size).toBe(0);
    expect(f.db.prepare('SELECT state,error_class FROM job WHERE ticket=?').get(far)).toEqual({ state: 'queued', error_class: 'dependency' });
    expect(f.db.prepare("SELECT dependency FROM health WHERE dependency LIKE 'opencode%'").all()).toEqual([{ dependency: 'opencode:far' }]);
    // Its reserved slot is its own: with one slot per machine the other ticket still starts
    chat.approve(f.cfg, f.db, here, 'Go');
    const job = claimed(f.db, f.cfg);
    expect(job.ticket).toBe(here);
    await chat.startChat(f.cfg, f.db, job);
    expect([...f.peer.sessions.values()].map((session) => session.location.directory)).toEqual([f.cfg.opencode.directory]);
    const waiting = Number(f.db.prepare('SELECT id FROM job WHERE ticket=?').get(far)!.id);
    expect(jobs.holdsInput(f.db, waiting, AT, f.cfg)).toBe(false);
    f.machine.off = false;
    due(f.db);
    f.db.prepare("UPDATE job SET next_at='2099-01-01T00:00:00.000000Z' WHERE ticket=?").run(here);
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    expect(row(f.db, 'ticket', far)).toMatchObject({ machine: 'far' });
  });

  it('is never taken for a deleted chat, not even once OpenChamber forgot whose chat it is', async () => {
    await using f = await chatOnMachine();
    const ticket = proposed(f.db);
    chat.approve(f.cfg, f.db, ticket, 'Go');
    await chat.startChat(f.cfg, f.db, claimed(f.db, f.cfg));
    f.peer.finish('ses_1', prompts(f.peer)[0]!.id, 'STATUS: needs_you | pick one');
    due(f.db);
    await chat.collect(f.cfg, f.db, claimed(f.db, f.cfg));
    const kept = f.peer.sessions.get('ses_1')!;
    f.peer.sessions.delete('ses_1');
    // Unpaired: a request that names the machine says so, one that does not finds no such session here
    f.peer.state.hook = (_call, response, request) => {
      const named = request.headers['x-opencode-directory'] === `/nodes/${NODE}/`;
      f.peer.json(response, named ? { error: 'There is no such machine.', code: 'node_not_found' } : { _tag: 'SessionNotFoundError' }, 404);
      return true;
    };
    jobs.enqueue(f.db, 'sync', 'sync:one', {}, ticket);
    await chat.sync(f.cfg, f.db, claimed(f.db, f.cfg));
    expect(row(f.db, 'ticket', ticket)).toMatchObject({ session_id: 'ses_1', machine: 'far' });
    expect(f.db.prepare("SELECT error_class FROM job WHERE key='sync:one'").get()).toEqual({ error_class: 'dependency' });
    // Paired again and the chat deleted there: now it is gone
    f.peer.state.hook = undefined;
    f.peer.sessions.set('ses_other', { ...kept, id: 'ses_other' });
    due(f.db);
    await chat.sync(f.cfg, f.db, claimed(f.db, f.cfg));
    expect(row(f.db, 'ticket', ticket)).toMatchObject({ session_id: null, machine: null });
  });

  it('counts chat slots per machine', async () => {
    await using f = await chatOnMachine();
    f.cfg.jobs.turn_concurrency = 1;
    for (let n = 0; n < 2; n++) chat.approve(f.cfg, f.db, proposed(f.db), 'Go');
    expect(jobs.claim(f.db, f.cfg, 'run')).not.toBeNull();
    expect(jobs.claim(f.db, f.cfg, 'run')).toBeNull();
  });

  it('does not hold the titles of the other chats', async () => {
    await using f = await chatOnMachine();
    const far = proposed(f.db), here = proposed(f.db, { client: null });
    for (const [ticket, session, machine] of [[far, 'ses_far', 'far'], [here, 'ses_here', null]] as const) {
      f.db.prepare("UPDATE ticket SET lifecycle='active',approved_at=?,session_id=?,machine=? WHERE id=?").run(AT, session, machine, ticket);
    }
    const asked: string[] = [], titles = new Map<string, string>();
    const peer = { rename: async (session: string, title: string) => { asked.push(session); if (session === 'ses_far') throw Object.assign(new Error('off'), { status: 503 }); titles.set(session, title); },
      get: async (session: string) => ({ title: titles.get(session) }) };
    const away = new Away();
    await retitlePass(f.db, peer as never, undefined, away);
    await retitlePass(f.db, peer as never, undefined, away);
    expect(asked.filter((session) => session === 'ses_far')).toHaveLength(1);
    expect(titles.has('ses_here')).toBe(true);
    expect(f.db.prepare('SELECT ticket FROM stage_dirty').all()).toEqual([{ ticket: far }]);
  });
});

describe('messages stay with their client', () => {
  function fixture() {
    const files = leadFixture();
    prepareStart(files.db, undefined, NOW);
    files.cfg.clients.acme!.lead = false;
    pin(files.cfg, 'acme');
    syncMachines(files.db, files.cfg);
    return files;
  }
  const ticketWithRef = (db: DatabaseSync, client: string) => {
    const id = Number(db.prepare("INSERT INTO ticket(title,client,lifecycle,created_at,last_activity_at) VALUES ('T',?,'proposed',?,?)").run(client, NOW, NOW).lastInsertRowid);
    db.prepare("INSERT INTO ticket_ref(ticket,kind,key,seen_in) VALUES (?,'jira','RCA-12','message')").run(id);
    return id;
  };

  it('a shared reference carries nothing to or from a client with a machine', () => {
    const { db, cfg } = fixture();
    const pinned = ticketWithRef(db, 'acme');
    const other = arrive(db, 'other-chat', ['About RCA-12'], { account: 'me@other.invalid' });
    expect(route(db, other.batch)).toMatchObject({ mode: 'new', ticket: null, candidates: [] });
    const unknown = arrive(db, 'unknown-chat', ['About RCA-12'], { account: 'me@nobody.invalid' });
    db.prepare("UPDATE message SET sender='someone@nobody.invalid' WHERE batch=?").run(unknown.batch);
    expect(route(db, unknown.batch).ticket).toBeNull();
    expect(assessmentPayload(db, cfg, unknown.batch, route(db, unknown.batch)).candidate_ids).toEqual([]);
    const own = arrive(db, 'own-chat', ['About RCA-12']);
    expect(route(db, own.batch).ticket).toBe(pinned);
    db.close();
  });

  it('triage cannot name another client', () => {
    const { db, cfg } = fixture();
    const own = arrive(db, 'own-chat', ['Hi']), other = arrive(db, 'other-chat', ['Hi'], { account: 'me@other.invalid' });
    expect(assessmentPayload(db, cfg, own.batch, route(db, own.batch))).toMatchObject({ allowed_clients: ['acme'], pinned_client: 'acme' });
    const payload = assessmentPayload(db, cfg, other.batch, route(db, other.batch));
    expect(payload.allowed_clients).toEqual(['other']);
    expect(payload).not.toHaveProperty('pinned_client');
    db.close();
  });
});

describe('a lead on another machine', () => {
  async function fixture() {
    const peer = await scriptedPeer(), files = leadFixture(), { cfg, db } = files;
    cfg.opencode.url = peer.url;
    pin(cfg, 'acme');
    prepareStart(db, undefined, NOW);
    let at = NOW;
    return { peer, machine: remote(peer), cfg, db, pass: (minutes = 0) => { at = later(minutes); return leadPass(cfg, db, { peer: () => connectFor(cfg, db), now: () => at }); },
      async [Symbol.asyncDispose]() { db.close(); await peer[Symbol.asyncDispose](); } };
  }

  it('routes by the commands of its reply and hears about a refusal', async () => {
    await using f = await fixture();
    const { messages } = queue(f.db, 'davide', ['Rancher review', 'Thanks']);
    await f.pass();
    expect(f.peer.sessions.get('ses_1')!.location.directory).toBe(FOLDER);
    const first = prompts(f.peer)[0]!;
    expect(first.text).toContain('\n- lead assign JOB');
    expect(first.text).not.toContain('E lead');
    f.peer.finish('ses_1', first.id, `\`\`\`everflow\nlead open --messages ${messages[0]} --title 'Rancher review' --summary 'S' --ask 'A'\nlead skip --messages ${messages[1]}\n\`\`\`\nDone`);
    await f.pass(1);
    expect(f.db.prepare('SELECT title,client,lead FROM ticket').all()).toEqual([{ title: 'Rancher review', client: 'acme', lead: 'job' }]);
    const second = prompts(f.peer)[1]!;
    expect(second.text).toContain('Refused: unknown or missing option');
    expect(second.text).toContain(`Settle each one now: ${messages[1]}.`);
    f.peer.finish('ses_1', second.id, `\`\`\`everflow\nlead skip --messages ${messages[1]} --reason 'Thanks only'\n\`\`\``);
    await f.pass(2);
    expect(lead.waitingMessages(f.db, 'acme')).toEqual([]);
    expect(prompts(f.peer)).toHaveLength(2);
  });

  it('does not count the time its machine is off', async () => {
    await using f = await fixture();
    f.machine.off = true;
    queue(f.db, 'davide', ['Rancher review']);
    await f.pass();
    await f.pass(60);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM ticket').get()!.n).toBe(0);
    expect(f.peer.sessions.size).toBe(0);
  });

  it('runs what Antonio asks for in the chat itself, once', async () => {
    await using f = await fixture();
    const { messages } = queue(f.db, 'davide', ['Rancher review']);
    await f.pass();
    f.peer.finish('ses_1', prompts(f.peer)[0]!.id, `\`\`\`everflow\nlead open --messages ${messages[0]} --title 'Rancher' --summary 'S' --ask 'A'\n\`\`\``);
    await f.pass(1);
    const job = Number(f.db.prepare('SELECT id FROM ticket').get()!.id), at = Date.now() + 5_000;
    f.peer.messages.get('ses_1')!.push({ id: 'msg_typed', type: 'user', text: 'Tell it', time: { created: at } } as never,
      { id: 'asst_typed', type: 'assistant', time: { created: at, completed: at + 1 }, agent: 'build', model: { providerID: 'p', id: 'm' }, content: [{ type: 'text', text: `\`\`\`everflow\nlead note ${job} --text 'From Antonio'\n\`\`\`` }] } as never,
      { id: 'idle_typed', type: 'idle', time: { created: at + 2 }, outcome: 'succeeded' } as never);
    await f.pass(2);
    expect(f.db.prepare('SELECT ticket,text FROM lead_note').all()).toEqual([{ ticket: job, text: 'From Antonio' }]);
  });
});

describe('command lines', () => {
  it('are read from their block only, with quotes', () => {
    expect(commandLines("lead skip --messages 1\n```sh\nlead skip --messages 2\n```\n```everflow\nlead skip --messages 3\n\n```\n")).toEqual(['lead skip --messages 3']);
    expect(words(`lead note 3 --text 'it''s "here"' --x "two words"`)).toEqual(['lead', 'note', '3', '--text', 'it\'s "here"', '--x', 'two words']);
    expect(() => words("lead note 3 --text 'open")).toThrow();
  });

  it('cannot bring their own config, speak for another ticket or run what is not theirs', () => {
    const { db, cfg } = leadFixture();
    pin(cfg, 'acme');
    const run = (line: string, ticket?: number) => answerCommands(db, cfg, { client: 'acme', ...(ticket ? { ticket } : {}) }, `\`\`\`everflow\n${line}\n\`\`\``)[0]!;
    for (const line of ["messages search --query 'x' --config C:/other.toml", 'lead jobs', 'job list', 'ticket dismiss 1 --reason x']) expect(run(line, 1).ok, line).toBe(false);
    expect(run("lead tell 2 --kind done --text 'x'", 1).text).toContain('speaks for ticket 1 only');
    expect(run('lead jobs --client other').ok).toBe(false);
    expect(run('lead jobs').ok).toBe(true);
    db.close();
  });
});
