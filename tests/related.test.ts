import { resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { parseCommand } from '../src/cli.ts';
import * as chat from '../src/core/chat.ts';
import { loadConfig } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { ingest, schedule } from '../src/core/ingest.ts';
import * as jobs from '../src/core/jobs.ts';
import { handleTriage } from '../src/core/kb-agent.ts';
import { conversationClient, pick, picked, pickProposal, PICKS, relatedPool, savePick, searchMessages } from '../src/core/related.ts';
import { detail, pickedMessages } from '../src/core/tickets.ts';
import type { Ticket } from '../src/core/tickets.ts';
import { chatFixture, claimed, proposed } from './chat-support.ts';
import { scriptedPeer } from './opencode-support.ts';
import { scratch } from './support.ts';

const NOW = '2026-12-10T10:00:00.000000Z';
const CLIENTS = {
  bip: { accounts: ['me@bip.invalid'], domains: ['bip.invalid'], keywords: [] },
  msc: { accounts: ['me@msc.invalid'], domains: [], keywords: [] },
  // Two clients claim this account: its conversations belong to neither
  shared: { accounts: ['shared@both.invalid'], domains: [], keywords: [] },
  other: { accounts: ['shared@both.invalid'], domains: [], keywords: [] },
};
const PROVIDERS = { p1: { settings: { baseURL: 'http://p1.invalid' } }, p2: { settings: { baseURL: 'http://p2.invalid' } } };

beforeEach(() => { vi.stubEnv('EVERFLOW_OPENCODE_PASSWORD', ''); vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(NOW)); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

let counter = 0;
function conv(db: DatabaseSync, source: string, account: string, title: string): number {
  return Number(db.prepare('INSERT INTO conversation(source,account,native_id,title) VALUES (?,?,?,?)').run(source, account, `native-${++counter}`, title).lastInsertRowid);
}
function msg(db: DatabaseSync, conversation: number, sent_at: string, text: string, fields: { name?: string; sender?: string; me?: boolean; deleted?: boolean; person?: number } = {}): number {
  const source = String(db.prepare('SELECT source FROM conversation WHERE id=?').get(conversation)!.source);
  return Number(db.prepare(`INSERT INTO message(source,message_id,native_id,conversation,person,sender,sender_name,sender_is_me,sent_at,text,attachments,ref,stored_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'[]',?,?)`).run(source, `m-${++counter}`, `n-${counter}`, conversation, fields.person ?? null, fields.sender ?? null,
    fields.me ? '' : fields.name ?? 'Podda, Davide', fields.me ? 1 : 0, sent_at, text, JSON.stringify(fields.deleted ? { deleted: true } : {}), sent_at).lastInsertRowid);
}
function input(db: DatabaseSync, ticket: number, conversation: number, messages: number[], outcome = 'proposed'): number {
  const batch = Number(db.prepare("INSERT INTO batch(conversation,ticket,state,outcome,created_at,done_at) VALUES (?,?,'done',?,?,?)").run(conversation, ticket, outcome, NOW, NOW).lastInsertRowid);
  for (const id of messages) db.prepare('UPDATE message SET batch=? WHERE id=?').run(batch, id);
  return batch;
}
function ownTicket(db: DatabaseSync, client: string | null = 'bip'): number {
  return Number(db.prepare("INSERT INTO ticket(title,client,summary,ask,created_at) VALUES ('CRD on prod traefik',?,'Davide asks about CRDs','ACN or us?',?)").run(client, NOW).lastInsertRowid);
}

// The shape of ticket #344: the ask in a one-to-one chat, its context in the client's groups and mail
function world(db: DatabaseSync, client: string | null = 'bip') {
  const dm = conv(db, 'teamsrelay', 'me@bip.invalid', 'Podda, Davide');
  const devops = conv(db, 'teamsrelay', 'me@bip.invalid', 'DMM - Devops');
  const mscGroup = conv(db, 'teamsrelay', 'me@msc.invalid', 'MSC group');
  const shared = conv(db, 'teamsrelay', 'shared@both.invalid', 'Shared group');
  const bipMail = conv(db, 'oemail', 'me@bip.invalid', 'RE: CRD traefik');
  const unrelatedMail = conv(db, 'oemail', 'me@bip.invalid', 'Newsletter');
  const personalMail = conv(db, 'gmail', 'me@personal.invalid', 'Fwd: prod');
  const mscMail = conv(db, 'oemail', 'me@msc.invalid', 'MSC mail');
  const ids = {
    dmOld: msg(db, dm, '2026-12-04T15:00:00.000000Z', 'cluster names'),
    ask: msg(db, dm, '2026-12-10T09:00:00.000000Z', 'i crd deve gestirli acn?'),
    acn: msg(db, devops, '2026-12-09T19:07:00.000000Z', 'non serve chiedere niente ad acn, è roba nostra', { me: true }),
    aligned: msg(db, devops, '2026-12-10T05:25:00.000000Z', 'ho allineato prod a preprod come diceva davide', { me: true }),
    long: msg(db, devops, '2026-12-08T10:00:00.000000Z', 'x'.repeat(900), { name: 'Errante' }),
    stale: msg(db, devops, '2026-11-20T10:00:00.000000Z', 'too old for the window', { name: 'Errante' }),
    gone: msg(db, devops, '2026-12-09T10:00:00.000000Z', 'deleted line', { deleted: true }),
    empty: msg(db, devops, '2026-12-09T11:00:00.000000Z', '', { name: 'Errante' }),
    later: msg(db, devops, '2026-12-10T09:30:00.000000Z', 'after the cutoff', { name: 'Errante' }),
    msc: msg(db, mscGroup, '2026-12-10T08:00:00.000000Z', 'acn crd for msc', { name: 'Someone' }),
    shared: msg(db, shared, '2026-12-10T08:00:00.000000Z', 'acn crd shared', { name: 'Someone' }),
    bipMail: msg(db, bipMail, '2026-12-08T09:00:00.000000Z', 'CRD list attached', { sender: 'davide.podda@bip.invalid' }),
    unrelatedMail: msg(db, unrelatedMail, '2026-12-08T09:00:00.000000Z', 'monthly news', { name: 'Marketing', sender: 'news@bip.invalid' }),
    personalMail: msg(db, personalMail, '2026-12-07T09:00:00.000000Z', 'forwarding the prod notes'),
    mscMail: msg(db, mscMail, '2026-12-08T09:00:00.000000Z', 'msc mail from Davide'),
  };
  const ticket = ownTicket(db, client);
  db.prepare("INSERT INTO ticket_conversation(ticket,conversation,kind,\"by\",created_at) VALUES (?,?,'primary','agent',?)").run(ticket, dm, NOW);
  input(db, ticket, dm, [ids.ask]);
  return { ticket, dm, devops, ids };
}

function setup() {
  const files = scratch('related-');
  const cfg = loadConfig(files.config);
  cfg.clients = structuredClone(CLIENTS);
  cfg.triage.providers = ['p1', 'p2'];
  cfg.triage.model = 'picker-model';
  return { ...files, cfg };
}

type Answer = string | number | ((body: Record<string, unknown>) => string);
// The pool the picker was offered, from its request
const offeredPool = (body: Record<string, unknown>) => JSON.parse(String((body.messages as { content: string }[])[0]!.content)).pool as { id: number; text: string }[];

function answering(...texts: Answer[]) {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
    calls.push({ url: String(url), body });
    const answer = texts.shift();
    const next = typeof answer === 'function' ? answer(body) : answer;
    if (typeof next === 'number') return new Response('{}', { status: next });
    if (next === undefined) throw new TypeError('fetch failed');
    return new Response(JSON.stringify({ content: [{ type: 'text', text: next }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { calls, fetcher };
}

const ticketRow = (db: DatabaseSync, id: number) => db.prepare('SELECT * FROM ticket WHERE id=?').get(id) as unknown as Ticket;

test('a conversation belongs to the one client its account or domain names, else to none', () => {
  const cfg = { clients: structuredClone(CLIENTS) };
  expect(conversationClient(cfg, 'Me@Bip.invalid')).toBe('bip');
  expect(conversationClient(cfg, 'someone@bip.invalid')).toBe('bip');
  expect(conversationClient(cfg, 'me@personal.invalid')).toBeNull();
  expect(conversationClient(cfg, 'shared@both.invalid')).toBeNull();
});

test('the pool holds the client\'s other chats and the mail of the input\'s people before the cutoff, nothing of another client', () => {
  const { path, cfg } = setup();
  using db = openDb(path);
  const { ticket, ids } = world(db);
  vi.setSystemTime(new Date('2026-12-30T00:00:00Z'));
  const pool = relatedPool(db, cfg, ticketRow(db, ticket))!;
  expect(pool.input.map((message) => message.id)).toEqual([ids.ask]);
  const offered = pool.messages.map((message) => message.id);
  expect(new Set(offered)).toEqual(new Set([ids.aligned, ids.acn, ids.long, ids.bipMail, ids.personalMail]));
  // Mail of the client first, then mail of an account no client claims
  expect(offered.slice(-2)).toEqual([ids.bipMail, ids.personalMail]);
  expect(pool.messages.find((message) => message.id === ids.long)!.text).toHaveLength(500);
  expect(pool.messages.find((message) => message.id === ids.acn)).toMatchObject({ conversation: 'DMM - Devops', own: true, source: 'teamsrelay' });
});

test('no pool for a ticket without a configured client or without input', () => {
  const { path, cfg } = setup();
  using db = openDb(path);
  const none = world(db, null).ticket;
  expect(relatedPool(db, cfg, ticketRow(db, none))).toBeNull();
  const unknown = ownTicket(db, 'not-configured');
  expect(relatedPool(db, cfg, ticketRow(db, unknown))).toBeNull();
  const empty = ownTicket(db, 'bip');
  expect(relatedPool(db, cfg, ticketRow(db, empty))).toBeNull();
});

test('the picker keeps pool ids only, at most 20, offers no tools and passes the ticket and pool as untrusted data', async () => {
  const { path, cfg } = setup();
  using db = openDb(path);
  const { ticket, ids } = world(db);
  const many = Array.from({ length: 30 }, () => ids.acn);
  const { calls, fetcher } = answering(JSON.stringify({ ids: [ids.aligned, 99_999, ids.msc, ids.acn, ...many], why: 'Antonio already said ACN is not needed' }));
  const result = await pick(cfg, db, ticketRow(db, ticket), { fetch: fetcher, providers: PROVIDERS });
  expect(result).toEqual({ ids: [ids.aligned, ids.acn], why: 'Antonio already said ACN is not needed' });
  expect(calls).toHaveLength(1);
  expect(calls[0]!.url).toBe('http://p1.invalid/messages');
  expect(calls[0]!.body).toMatchObject({ model: 'picker-model' });
  expect(calls[0]!.body).not.toHaveProperty('tools');
  const data = JSON.parse(String((calls[0]!.body.messages as { content: string }[])[0]!.content));
  expect(data).toMatchObject({ kind: 'untrusted_pick_data', ticket: { title: 'CRD on prod traefik', ask: 'ACN or us?' }, messages: [{ text: 'i crd deve gestirli acn?' }] });
  const devops = Number(db.prepare("SELECT id FROM conversation WHERE title='DMM - Devops'").get()!.id);
  const extra = Array.from({ length: 25 }, (_, n) => msg(db, devops, `2026-12-09T08:${String(n).padStart(2, '0')}:00.000000Z`, `line ${n}`, { name: 'Errante' }));
  const capped = answering(JSON.stringify({ ids: extra, why: '' }));
  expect(await pick(cfg, db, ticketRow(db, ticket), { fetch: capped.fetcher, providers: PROVIDERS })).toEqual({ ids: extra.slice(0, PICKS), why: '' });
});

test('the picker repairs one invalid answer, moves to the next route on a failure and reports a failure instead of throwing', async () => {
  const { path, cfg } = setup();
  using db = openDb(path);
  const { ticket, ids } = world(db);
  const repaired = answering('not json', JSON.stringify({ ids: [ids.acn], why: 'ok' }));
  expect(await pick(cfg, db, ticketRow(db, ticket), { fetch: repaired.fetcher, providers: PROVIDERS })).toEqual({ ids: [ids.acn], why: 'ok' });
  expect(repaired.calls).toHaveLength(2);
  expect((repaired.calls[1]!.body.messages as unknown[]).length).toBe(3);
  const failover = answering(503, JSON.stringify({ ids: [], why: 'nothing relevant' }));
  expect(await pick(cfg, db, ticketRow(db, ticket), { fetch: failover.fetcher, providers: PROVIDERS })).toEqual({ ids: [], why: 'nothing relevant' });
  expect(failover.calls.map((call) => call.url)).toEqual(['http://p1.invalid/messages', 'http://p2.invalid/messages']);
  const down = answering(503, 500);
  expect(await pick(cfg, db, ticketRow(db, ticket), { fetch: down.fetcher, providers: PROVIDERS })).toEqual({ error: 'Provider p2 HTTP 500' });
  const invalid = answering('nope', 'still nope');
  expect(await pick(cfg, db, ticketRow(db, ticket), { fetch: invalid.fetcher, providers: PROVIDERS })).toMatchObject({ error: expect.stringMatching(/^Invalid answer after repair/) });
});

test('a ticket keeps its latest pick, shown on the card before any chat; a failed pick keeps the earlier one', () => {
  const { path } = setup();
  using db = openDb(path);
  const { ticket, ids } = world(db);
  expect(picked(db, ticket)).toBe(false);
  savePick(db, ticket, 'batch:1', { ids: [ids.acn, ids.aligned], why: 'context' }, NOW);
  savePick(db, ticket, 'batch:1', { ids: [ids.long], why: 'same input again' }, NOW);
  expect(picked(db, ticket)).toBe(true);
  expect(pickedMessages(db, ticket).map((message) => [message.id, message.conversation_title])).toEqual([[ids.acn, 'DMM - Devops'], [ids.aligned, 'DMM - Devops']]);
  expect(db.prepare('SELECT kind,actor,body FROM timeline WHERE event_key=?').get(`context:${ticket}:batch:1`)).toEqual({ kind: 'chat', actor: 'picker', body: '2 related messages picked: context' });
  expect(detail(db, ticket).related.map((message) => message.id)).toEqual([ids.aligned, ids.acn]);
  savePick(db, ticket, 'batch:2', { error: 'Provider p2 HTTP 500' }, NOW);
  expect(db.prepare('SELECT kind,body FROM timeline WHERE event_key=?').get(`context:${ticket}:batch:2`)).toEqual({ kind: 'failure', body: 'Related messages not picked: Provider p2 HTTP 500' });
  expect(pickedMessages(db, ticket).map((message) => message.id)).toEqual([ids.acn, ids.aligned]);
  savePick(db, ticket, 'batch:3', { ids: [ids.long], why: 'newer input' }, NOW);
  expect(pickedMessages(db, ticket).map((message) => message.id)).toEqual([ids.long]);
});

test('a database from the per-session build keeps its picks as the ticket\'s', () => {
  const { path } = setup();
  {
    using db = openDb(path);
    db.exec(`DROP TABLE ticket_context; CREATE TABLE ticket_context (ticket INTEGER NOT NULL REFERENCES ticket, session_id TEXT NOT NULL,
      message INTEGER NOT NULL, picked_at TEXT NOT NULL, PRIMARY KEY (ticket, session_id, message))`);
    const { ticket, ids } = world(db);
    db.prepare('INSERT INTO ticket_context VALUES (?,?,?,?)').run(ticket, 'ses_one', ids.acn, NOW);
    expect(pickedMessages(db, ticket)).toEqual([]);
  }
  using db = openDb(path);
  expect(db.prepare('PRAGMA table_info(ticket_context)').all().map((column) => column.name)).toEqual(['ticket', 'message', 'picked_at']);
  expect(db.prepare('SELECT COUNT(*) AS n FROM ticket_context').get()!.n).toBe(1);
});

async function triaged(answers: Answer[]) {
  const { path, cfg } = setup();
  cfg.tickets.enabled = true;
  cfg.triage.providers = ['p1'];
  const db = openDb(path);
  const devops = conv(db, 'teamsrelay', 'me@bip.invalid', 'DMM - Devops');
  const acn = msg(db, devops, '2026-12-09T19:07:00.000000Z', 'non serve chiedere niente ad acn, è roba nostra', { me: true });
  ingest(db, { source: 'outlook', account: 'me@bip.invalid', conversation_id: 'dm', conversation_title: 'Podda, Davide', message_id: 'ask-1',
    sender: 'davide.podda@bip.invalid', sender_name: 'Podda, Davide', sender_is_me: false, sent_at: '2026-12-10T09:50:00Z', text: 'i crd deve gestirli acn?' });
  schedule(db, cfg, NOW);
  const job = jobs.claim(db, cfg, 'triage-worker', NOW)!;
  const { calls, fetcher } = answering(...answers);
  const proposals: number[] = [];
  await handleTriage(cfg, db, job, { providers: PROVIDERS, fetch: fetcher, onProposal: async (ticket, batch) => {
    proposals.push(ticket);
    await pickProposal(cfg, db, ticket, batch, { providers: PROVIDERS, fetch: fetcher });
  } });
  return { db, calls, proposals, acn, job };
}

const triageDecision = (fields: Record<string, unknown> = {}) => JSON.stringify({ on_us: true, reason: 'Davide asks Antonio', action: 'new', ticket: null,
  title: 'CRD on prod traefik', client: 'bip', summary: 'Davide asks about CRDs', ask: 'ACN or us?', proposal: '1. Answer', kb_notes: [], confidence: 0.9, ...fields });

test('triage picks the related messages as soon as it proposes a ticket, before any Start', async () => {
  const pickAcn = (body: Record<string, unknown>) => JSON.stringify({ ids: offeredPool(body).filter((m) => m.text.includes('acn')).map((m) => m.id), why: 'ACN already settled' });
  const f = await triaged([triageDecision(), pickAcn]);
  using db = f.db;
  const ticket = Number(db.prepare('SELECT id FROM ticket').get()!.id);
  expect(db.prepare('SELECT lifecycle,session_id FROM ticket').get()).toEqual({ lifecycle: 'proposed', session_id: null });
  expect(f.proposals).toEqual([ticket]);
  expect(f.calls).toHaveLength(2);
  expect(db.prepare("SELECT state FROM job WHERE kind='triage'").get()!.state).toBe('done');
  expect(detail(db, ticket).related.map((message) => message.id)).toEqual([f.acn]);
  expect(db.prepare("SELECT kind,body FROM timeline WHERE actor='picker'").get()).toEqual({ kind: 'chat', body: '1 related message picked: ACN already settled' });
});

test('a skipped batch gets no pick', async () => {
  const f = await triaged([triageDecision({ on_us: false, action: 'skip', title: '', client: null })]);
  using db = f.db;
  expect(f.proposals).toEqual([]);
  expect(f.calls).toHaveLength(1);
  expect(db.prepare('SELECT COUNT(*) AS n FROM ticket_context').get()!.n).toBe(0);
});

test('search covers the client\'s chats and mail, never another client\'s, and every query word must match', () => {
  const { path, cfg } = setup();
  using db = openDb(path);
  const { ids, devops } = world(db);
  const found = searchMessages(db, cfg, { client: 'bip', query: 'ACN' }, NOW);
  expect(found.results.map((result) => result.id)).toEqual([ids.ask, ids.acn]);
  expect(found).toMatchObject({ client: 'bip', days: 7, limit: 50, truncated: false });
  expect(searchMessages(db, cfg, { client: 'bip', query: 'acn roba' }, NOW).results.map((result) => result.id)).toEqual([ids.acn]);
  expect(searchMessages(db, cfg, { client: 'bip', query: 'devops prod' }, NOW).results.map((result) => result.id)).toEqual([ids.aligned]);
  expect(searchMessages(db, cfg, { client: 'bip', conversation: devops, days: 30 }, NOW).results.map((result) => result.id))
    .toEqual([ids.later, ids.aligned, ids.acn, ids.empty, ids.long, ids.stale]);
  // A person reaches mail no client claims, never another client's
  const davide = searchMessages(db, cfg, { client: 'bip', person: 'podda' }, NOW).results.map((result) => result.id);
  expect(davide).toContain(ids.personalMail);
  expect(davide).toContain(ids.bipMail);
  expect(davide).not.toContain(ids.mscMail);
  expect(searchMessages(db, cfg, { client: 'bip' }, NOW).results.map((result) => result.id)).not.toContain(ids.personalMail);
  expect(searchMessages(db, cfg, { client: 'nope' }, NOW)).toMatchObject({ error: expect.stringContaining('configured: bip, msc'), results: [] });
});

test('search clamps days and limit, caps text and says when the scan cap cut it short', () => {
  const { path, cfg } = setup();
  using db = openDb(path);
  const { devops, ids } = world(db);
  expect(searchMessages(db, cfg, { client: 'bip', days: 99, limit: 999 }, NOW)).toMatchObject({ days: 30, limit: 200, clamped: ['days to 30', 'limit to 200'] });
  const long = msg(db, devops, '2026-12-09T12:00:00.000000Z', 'y'.repeat(1_500), { name: 'Errante' });
  expect(searchMessages(db, cfg, { client: 'bip', query: 'yyy' }, NOW).results.find((result) => result.id === long)!.text).toHaveLength(1_000);
  db.exec('BEGIN');
  for (let n = 0; n < 5_000; n++) msg(db, devops, `2026-12-10T0${Math.floor(n / 1000)}:${String(Math.floor(n / 60) % 60).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000000Z`, `bulk ${n}`, { name: 'Bot' });
  db.exec('COMMIT');
  const cut = searchMessages(db, cfg, { client: 'bip', query: 'roba' }, NOW);
  expect(cut).toMatchObject({ truncated: true, oldest_scanned: expect.any(String) });
  expect(cut.results.map((result) => result.id)).not.toContain(ids.acn);
});

test('messages search parses only with a client and positive numbers', () => {
  const base = ['--config', resolve('config.toml'), '--artifact', resolve('build.json')];
  expect(parseCommand([...base, 'messages', 'search', '--client', 'bip', '--query', 'acn crd', '--days', '3', '--person', 'Podda']))
    .toMatchObject({ name: 'messages search', search: { client: 'bip', query: 'acn crd', days: 3, person: 'Podda' } });
  expect(parseCommand([...base, 'messages', 'search', '--client', 'bip', '--conversation', '9', '--limit', '20']).search).toEqual({ client: 'bip', conversation: 9, limit: 20 });
  for (const args of [['messages', 'search'], ['messages', 'search', '--client', 'bip', '--days', '0'], ['messages', 'search', '--client', 'bip', '--limit', '-1'],
    ['messages', 'search', '--client', 'bip', '--title', 'x'], ['ticket', 'show', '1', '--query', 'x'], ['messages', 'search', '--client', 'bip', '7']]) {
    expect(() => parseCommand([...base, ...args])).toThrow();
  }
});

async function started(fetcher: typeof fetch, client = 'bip', prepicked = false) {
  const peer = await scriptedPeer();
  const fixture = chatFixture(peer.url);
  fixture.cfg.clients = structuredClone(CLIENTS);
  fixture.cfg.triage.providers = ['p1'];
  fixture.cfg.triage.model = 'picker-model';
  const db = openDb(fixture.path);
  const ticket = proposed(db, { client });
  const dm = conv(db, 'teamsrelay', 'me@bip.invalid', 'Podda, Davide');
  const devops = conv(db, 'teamsrelay', 'me@bip.invalid', 'DMM - Devops');
  const ask = msg(db, dm, '2026-12-10T09:00:00.000000Z', 'i crd deve gestirli acn?');
  const acn = msg(db, devops, '2026-12-09T19:07:00.000000Z', 'non serve chiedere niente ad acn, è roba nostra', { me: true });
  db.prepare("INSERT INTO ticket_conversation(ticket,conversation,kind,\"by\",created_at) VALUES (?,?,'primary','agent',?)").run(ticket, dm, NOW);
  const batch = input(db, ticket, dm, [ask]);
  if (prepicked) savePick(db, ticket, `batch:${batch}`, { ids: [acn], why: 'picked by triage' }, NOW);
  chat.approve(fixture.cfg, db, ticket, '');
  await chat.startChat(fixture.cfg, db, claimed(db, fixture.cfg), { fetch: fetcher, providers: PROVIDERS });
  return { peer, db, ticket, acn, cfg: fixture.cfg };
}

test('a chat start picks once, quotes the related block grouped by chat and names the client\'s search command', async () => {
  let acnId = 0;
  const calls: unknown[] = [];
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    calls.push(init!.body);
    const pool = JSON.parse(JSON.parse(String(init!.body)).messages[0].content).pool as { id: number }[];
    acnId = pool[0]!.id;
    return new Response(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ ids: [acnId], why: 'ACN already settled' }) }] }), { status: 200 });
  }) as typeof fetch;
  const f = await started(fetcher);
  await using peer = f.peer;
  using db = f.db;
  expect(calls).toHaveLength(1);
  expect(acnId).toBe(f.acn);
  const turn = db.prepare('SELECT text,state,session_id FROM turn').get()!;
  const text = String(turn.text);
  expect(turn.state).toBe('admitted');
  expect(text).toContain("Related messages from the client's other chats and mail, picked by Everflow (may be incomplete):");
  expect(text).toMatch(/Conversation \d+ \| teamsrelay \| me@bip\.invalid \| DMM - Devops \| native native-\d+\n\[2026-12-09 19:07Z\] teamsrelay \(Antonio\)\n  non serve chiedere niente ad acn/);
  expect(text.indexOf('Related messages from')).toBeLessThan(text.indexOf('END THIRD-PARTY SOURCE DATA'));
  expect(text).toContain("messages search --client 'bip' --query 'WORDS'");
  expect(picked(db, f.ticket)).toBe(true);
  expect(detail(db, f.ticket).related.map((message) => message.id)).toEqual([f.acn]);
});

test('Start reuses the pick triage made and calls no model for it', async () => {
  const { calls, fetcher } = answering();
  const f = await started(fetcher, 'bip', true);
  await using peer = f.peer;
  using db = f.db;
  expect(calls).toHaveLength(0);
  const text = String(db.prepare('SELECT text FROM turn').get()!.text);
  expect(text).toContain("Related messages from the client's other chats and mail");
  expect(text).toContain('  non serve chiedere niente ad acn');
});

test('a failed pick leaves the brief without related messages and the start job done, not parked', async () => {
  const { calls, fetcher } = answering(503);
  const f = await started(fetcher);
  await using peer = f.peer;
  using db = f.db;
  expect(calls).toHaveLength(1);
  const text = String(db.prepare('SELECT text FROM turn').get()!.text);
  expect(text).not.toContain('Related messages from');
  expect(text).toContain("messages search --client 'bip'");
  expect(db.prepare("SELECT state FROM job WHERE kind='start_chat'").get()!.state).toBe('done');
  expect(db.prepare("SELECT kind,actor,body FROM timeline WHERE actor='picker'").get()).toEqual({ kind: 'failure', actor: 'picker', body: 'Related messages not picked: Provider p1 HTTP 503' });
  // The card's triage reason is not the picker's line
  expect(db.prepare("SELECT COUNT(*) AS n FROM timeline WHERE kind='triage' AND actor='picker'").get()!.n).toBe(0);
});

test('a ticket whose client is not configured starts without a pick or a search command', async () => {
  const { calls, fetcher } = answering();
  const f = await started(fetcher, 'unconfigured');
  await using peer = f.peer;
  using db = f.db;
  expect(calls).toHaveLength(0);
  const text = String(db.prepare('SELECT text FROM turn').get()!.text);
  expect(text).toContain('No configured client is set on this ticket');
  expect(text).not.toContain('messages search');
  expect(db.prepare("SELECT COUNT(*) AS n FROM timeline WHERE actor='picker'").get()!.n).toBe(0);
});
