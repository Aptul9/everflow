import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';
import { loadConfig } from '../src/core/config.ts';
import { openDb } from '../src/core/db.ts';
import { ingest, schedule, sourceStart } from '../src/core/ingest.ts';
import { createSourceReader, validateRuntimeConfig } from '../src/core/runtime.ts';
import { applyDecision, dismiss, makeTicket, mute, MUTE_FOREVER, muteTicket, pauseInput, TicketError } from '../src/core/tickets.ts';
import { actionPost } from '../src/web/api.ts';
import { initialize, release } from '../src/web/instance.ts';
import { readState } from '../src/web/state.ts';
import { scratch } from './support.ts';
import { webFixture } from './web-fixture.ts';

const AT = '2026-11-06T10:00:00.000000Z';
const later = (minutes: number) => new Date(Date.parse(AT) + minutes * 60_000).toISOString();
const line = (value: unknown) => Buffer.from(JSON.stringify(value));

function instance(toml = '') {
  const files = scratch('everflow-switch-');
  writeFileSync(files.config, `[db]\npath = "fixture.db"\n[tickets]\nenabled = true\n${toml}`);
  return { ...files, cfg: loadConfig(files.config) };
}

function message(account: string, id: string, extra: Record<string, unknown> = {}) {
  return { source: 'teams', account, conversation_id: `chat-${account}`, conversation_title: `Chat ${account}`, message_id: id, sender: 'oid-third-party',
    sender_name: 'Third party', sender_is_me: false, sent_at: AT, text: `Synthetic ${id}`, attachments: [], ref: {}, ...extra };
}

function storedAccounts(db: DatabaseSync): string[] {
  return db.prepare('SELECT DISTINCT c.account FROM message m JOIN conversation c ON c.id=m.conversation ORDER BY c.account').all().map((row) => String(row.account));
}

test('a source account list stores only listed accounts and keeps checkpoint coverage for every account', () => {
  const f = instance('[sources.teams]\nenabled = true\naccounts = [" On@Example.invalid "]\n');
  using db = openDb(f.path);
  sourceStart(db, f.cfg, 'teams', AT);
  const reader = createSourceReader(db, f.cfg, 'teams');
  expect(reader.stdout(line({ source: 'teams', accounts: ['on@example.invalid', 'off@example.invalid'] }))).toBe(true);
  expect(reader.stdout(line(message('Off@example.invalid', 'off-1')))).toBe(false);
  expect(reader.stdout(line(message('on@example.invalid', 'on-1')))).toBe(true);
  expect(storedAccounts(db)).toEqual(['on@example.invalid']);
  expect(reader.stdout(line({ source: 'teams', checkpoint: later(1), accounts: ['on@example.invalid', 'off@example.invalid'] }))).toBe(true);
  expect(db.prepare("SELECT account,since FROM cursor WHERE source='teams' AND account<>'*' ORDER BY account").all().map((row) => ({ ...row }))).toEqual([
    { account: 'off@example.invalid', since: '2026-11-06T10:01:00.000000Z' }, { account: 'on@example.invalid', since: '2026-11-06T10:01:00.000000Z' }]);
  expect(db.prepare('SELECT COUNT(*) AS n FROM quarantine').get()!.n).toBe(0);
  const health = Object.fromEntries(readState(db, f.cfg, new Date(later(2))).health.map((item) => [item.dependency, item.state]));
  expect(health['teams:off@example.invalid']).toBe('disabled');
  expect(health['teams:on@example.invalid']).toBe('ok');

  const all = instance('[sources.teams]\nenabled = true\n');
  using every = openDb(all.path);
  sourceStart(every, all.cfg, 'teams', AT);
  const open = createSourceReader(every, all.cfg, 'teams');
  for (const account of ['on@example.invalid', 'off@example.invalid']) expect(open.stdout(line(message(account, `${account}-1`)))).toBe(true);
  expect(storedAccounts(every)).toEqual(['off@example.invalid', 'on@example.invalid']);
});

test('a relay account switched on later keeps its earlier messages as history, the accounts already read go on as they were', () => {
  const f = instance('[sources.teamsrelay]\nenabled = true\naccounts = ["old@example.invalid"]\n');
  using db = openDb(f.path);
  sourceStart(db, f.cfg, 'teamsrelay', AT);
  const relay = (account: string, id: string, sent_at: string) => line({ ...message(account, id), source: 'teamsrelay', sent_at });
  const reader = (...accounts: string[]) => createSourceReader(db, { ...f.cfg, sources: { teamsrelay: { enabled: true, accounts } } }, 'teamsrelay');
  const starts = () => JSON.parse(String(db.prepare("SELECT value FROM setting WHERE key='source.accounts:teamsrelay'").get()!.value)) as Record<string, string | null>;
  const outcomes = () => Object.fromEntries(db.prepare('SELECT m.native_id,b.outcome,b.cleared_at FROM message m LEFT JOIN batch b ON b.id=m.batch').all()
    .map((row) => [row.native_id, row.outcome === 'backlog' && row.cleared_at ? 'history' : row.outcome]));
  const soon = new Date(Date.now() + 1000).toISOString(), after = new Date(Date.now() + 3_600_000).toISOString();
  // A new store has no history
  reader('old@example.invalid').stdout(relay('old@example.invalid', 'old-1', AT));
  expect(starts()).toEqual({ 'old@example.invalid': null });
  // A store of before the switch times were kept: the account with messages goes on as it was
  db.prepare("DELETE FROM setting WHERE key='source.accounts:teamsrelay'").run();
  const both = reader('old@example.invalid', 'New@example.invalid');
  both.stdout(relay('new@example.invalid', 'new-1', later(5)));
  both.stdout(relay('new@example.invalid', 'new-2', soon));
  schedule(db, f.cfg, after);
  expect(outcomes()).toEqual({ 'old-1': 'triage', 'new-1': 'history', 'new-2': 'triage' });
  expect(db.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='triage'").get()!.n).toBe(2);
  // An earlier message that arrives or is edited later is history too, and the next start keeps the moment
  const kept = starts();
  const again = reader('old@example.invalid', 'new@example.invalid');
  expect(starts()).toEqual(kept);
  again.stdout(relay('new@example.invalid', 'new-3', later(6)));
  again.stdout(line({ ...message('new@example.invalid', 'new-1', { text: 'Edited' }), source: 'teamsrelay', sent_at: later(5) }));
  schedule(db, f.cfg, after);
  expect(outcomes()).toMatchObject({ 'new-1': 'history', 'new-3': 'history' });
  // Off and on again starts anew
  reader('new@example.invalid');
  reader('old@example.invalid', 'new@example.invalid');
  expect(starts()['old@example.invalid']).not.toBeNull();
});

test('a checkpoint with failed accounts marks the source and the read accounts ok, the failed one keeps its error and cursor', () => {
  const f = instance('[sources.teams]\nenabled = true\n');
  using db = openDb(f.path);
  sourceStart(db, f.cfg, 'teams', AT);
  const reader = createSourceReader(db, f.cfg, 'teams');
  const accounts = ['good@example.invalid', 'bad@example.invalid'];
  expect(reader.stdout(line({ source: 'teams', accounts }))).toBe(true);
  reader.stderr(line({ source: 'teams', code: 'teams.http', account: 'bad@example.invalid', status: 502 }));
  reader.stderr(line({ source: 'teams', code: 'teams.http', status: 503 }));
  expect(reader.stdout(line(message('good@example.invalid', 'good-1', { sent_at: later(3) })))).toBe(true);
  expect(reader.stdout(line({ source: 'teams', checkpoint: AT, accounts, failed: ['bad@example.invalid'] }))).toBe(true);
  const health = Object.fromEntries(db.prepare('SELECT dependency,state,last_error FROM health').all().map((row) => [row.dependency, [row.state, row.last_error]]));
  expect(health.teams![0]).toBe('ok');
  expect(health['teams:good@example.invalid']![0]).toBe('ok');
  expect(health['teams:bad@example.invalid']).toEqual(['failing', 'teams.http (502)']);
  expect(db.prepare("SELECT since FROM cursor WHERE source='teams' AND account='bad@example.invalid'").get()!.since).toBe(AT);
  expect(reader.stdout(line({ source: 'teams', checkpoint: AT, accounts, failed: ['other@example.invalid'] }))).toBe(false);
  expect(db.prepare('SELECT COUNT(*) AS n FROM quarantine').get()!.n).toBe(1);
});

test('a source switched off in config reads disabled and the source-wide cursor is no account', () => {
  const f = instance('[sources.teams]\nenabled = false\n[sources.teamsrelay]\nenabled = true\naccounts = ["on@example.invalid"]\n');
  using db = openDb(f.path);
  const cursor = db.prepare('INSERT INTO cursor(source,account,since) VALUES (?,?,?)');
  for (const [source, account] of [['teams', '*'], ['teams', 'on@example.invalid'], ['teamsrelay', '*'], ['teamsrelay', 'on@example.invalid'], ['teamsrelay', 'off@example.invalid']]) cursor.run(source!, account!, AT);
  const health = db.prepare('INSERT INTO health(dependency,state,since) VALUES (?,?,?)');
  for (const [dependency, state] of [['teams', 'stopped'], ['teams:on@example.invalid', 'ok'], ['teamsrelay', 'ok'], ['teamsrelay:on@example.invalid', 'ok']]) health.run(dependency!, state!, AT);
  const states = Object.fromEntries(readState(db, f.cfg, new Date(later(2))).health.map((item) => [item.dependency, item.state]));
  expect(states).toMatchObject({ teams: 'disabled', 'teams:on@example.invalid': 'disabled', teamsrelay: 'ok', 'teamsrelay:on@example.invalid': 'ok', 'teamsrelay:off@example.invalid': 'disabled', outlook: 'disabled' });
  expect(states).not.toHaveProperty('teams:*');
  expect(states).not.toHaveProperty('teamsrelay:*');
});

test('an invalid source account list fails runtime validation', () => {
  const f = instance();
  for (const accounts of [['*'], [''], 'me@example.invalid', ['line\nbreak@example.invalid']]) {
    expect(() => validateRuntimeConfig({ ...f.cfg, sources: { teams: { enabled: false, accounts } } }, process.env.TEST_BUILD_RECEIPT!)).toThrow('source.config');
  }
});

test('opening an earlier v2 database adds the mute column in place, and the page refuses it before that', () => {
  const f = instance();
  {
    using db = openDb(f.path);
    ingest(db, message('me@example.invalid', 'm1'));
    db.exec('ALTER TABLE conversation DROP COLUMN muted_until');
  }
  const current = { config: f.cfg, configPath: f.cfg._config_path, port: 12347, token: 'c'.repeat(64) };
  expect(() => initialize(current)).toThrow('Web instance requires an initialized current database');
  using db = openDb(f.path);
  expect(db.prepare('PRAGMA user_version').get()!.user_version).toBe(2);
  expect(db.prepare('SELECT title,muted_until FROM conversation').all().map((row) => ({ ...row }))).toEqual([{ title: 'Chat me@example.invalid', muted_until: null }]);
  initialize(current);
  release(current);
});

test('opening an earlier v2 database adds the batch and ticket clear columns in place, and the page refuses it before that', () => {
  const f = instance();
  {
    using db = openDb(f.path);
    ingest(db, message('me@example.invalid', 'm1'));
    schedule(db, f.cfg, later(10));
    db.exec('ALTER TABLE batch DROP COLUMN cleared_at');
    db.exec('ALTER TABLE ticket DROP COLUMN cleared_at');
  }
  const current = { config: f.cfg, configPath: f.cfg._config_path, port: 12348, token: 'd'.repeat(64) };
  expect(() => initialize(current)).toThrow('Web instance requires an initialized current database');
  using db = openDb(f.path);
  expect(db.prepare('SELECT cleared_at FROM batch').all().map((row) => ({ ...row }))).toEqual([{ cleared_at: null }]);
  expect(db.prepare('PRAGMA table_info(ticket)').all().some((column) => column.name === 'cleared_at')).toBe(true);
  initialize(current);
  release(current);
});

test('page clear hides a skipped batch, keeps its messages and refuses other batches', async () => {
  const fixture = webFixture();
  const current = { config: fixture.cfg, configPath: fixture.cfg._config_path, port: 12349, token: 'e'.repeat(64) };
  const post = (id: number, body: unknown) => actionPost(new Request(`http://127.0.0.1:12349/api/batch/${id}/clear`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { host: '127.0.0.1:12349', origin: 'http://127.0.0.1:12349', 'x-everflow-token': current.token, 'content-type': 'application/json' },
  }), 'batch', String(id), 'clear');
  const routed = (() => { using db = new DatabaseSync(fixture.path, { readOnly: true }); return Number(db.prepare('SELECT id FROM batch WHERE ticket IS NOT NULL ORDER BY id LIMIT 1').get()!.id); })();
  initialize(current);
  try {
    expect((await post(fixture.skipped, { extra: true })).status).toBe(400);
    const cleared = await post(fixture.skipped, {});
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ batch: fixture.skipped });
    expect((await post(fixture.skipped, {})).status).toBe(200);
    expect((await post(routed, {})).status).toBe(409);
    expect((await post(999_999, {})).status).toBe(404);
    using db = new DatabaseSync(fixture.path, { readOnly: true });
    expect(readState(db, fixture.cfg).skipped.map((batch) => batch.id)).toEqual(expect.not.arrayContaining([fixture.skipped]));
    expect(readState(db, fixture.cfg).skipped.map((batch) => batch.id)).toEqual(expect.arrayContaining([fixture.backlog, fixture.answered]));
    expect(db.prepare("SELECT outcome,cleared_at IS NOT NULL AS cleared FROM batch WHERE id=?").get(fixture.skipped)).toMatchObject({ outcome: 'not_on_us', cleared: 1 });
  } finally { release(current); }
});

test('page clear hides a dismissed or done ticket and refuses open tickets', async () => {
  const fixture = webFixture();
  const current = { config: fixture.cfg, configPath: fixture.cfg._config_path, port: 12350, token: 'f'.repeat(64) };
  const post = (id: number) => actionPost(new Request(`http://127.0.0.1:12350/api/ticket/${id}/clear`, {
    method: 'POST', body: '{}',
    headers: { host: '127.0.0.1:12350', origin: 'http://127.0.0.1:12350', 'x-everflow-token': current.token, 'content-type': 'application/json' },
  }), 'ticket', String(id), 'clear');
  initialize(current);
  try {
    const cleared = await post(fixture.dismissed);
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toEqual({ ticket: fixture.dismissed });
    expect((await post(fixture.dismissed)).status).toBe(200);
    expect((await post(fixture.done)).status).toBe(200);
    expect((await post(fixture.proposal)).status).toBe(409);
    expect((await post(fixture.active)).status).toBe(409);
    expect((await post(999_999)).status).toBe(404);
    using db = new DatabaseSync(fixture.path, { readOnly: true });
    const state = readState(db, fixture.cfg);
    expect(state.groups.skipped.map((ticket) => ticket.id)).not.toContain(fixture.dismissed);
    expect(state.groups.done_today.map((ticket) => ticket.id)).not.toContain(fixture.done);
    expect(db.prepare('SELECT lifecycle FROM ticket WHERE id=?').get(fixture.dismissed)!.lifecycle).toBe('dismissed');
  } finally { release(current); }
});

test('a batch waiting for or in triage shows as triaging until its assessment lands', () => {
  const f = instance();
  using db = openDb(f.path);
  ingest(db, message('me@example.invalid', 'fresh-1'));
  expect(readState(db, f.cfg, new Date(later(1))).triaging).toEqual([]);
  schedule(db, f.cfg, later(10));
  const triaging = readState(db, f.cfg, new Date(later(11))).triaging;
  expect(triaging).toHaveLength(1);
  expect(triaging[0]).toMatchObject({ title: 'Chat me@example.invalid', source: 'teams', account: 'me@example.invalid', job: 'queued' });
  expect(triaging[0]!.messages.map((item) => item.text)).toEqual(['Synthetic fresh-1']);
  db.prepare("UPDATE job SET state='running' WHERE kind='triage'").run();
  expect(readState(db, f.cfg, new Date(later(12))).triaging[0]!.job).toBe('running');
  db.prepare("UPDATE batch SET state='done',outcome='not_on_us',done_at=?").run(later(13));
  expect(readState(db, f.cfg, new Date(later(14))).triaging).toEqual([]);
});

test('a chat muted at the source skips triage unless a message mentions the owner, and unmuting restores triage', () => {
  const f = instance();
  using db = openDb(f.path);
  const chat = 'chat-me@example.invalid';
  const outcome = () => String(db.prepare('SELECT outcome FROM batch ORDER BY id DESC').get()!.outcome);
  expect(ingest(db, { source: 'teams', account: 'Me@Example.invalid', muted: [chat, 'other-chat'] })).toBe(true);
  ingest(db, message('me@example.invalid', 'quiet-1'));
  schedule(db, f.cfg, later(10));
  expect(outcome()).toBe('muted');
  expect(db.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='triage'").get()!.n).toBe(0);
  expect(db.prepare('SELECT cleared_at FROM batch ORDER BY id DESC').get()!.cleared_at).not.toBeNull();
  expect(readState(db, f.cfg, new Date(later(11))).skipped).toEqual([]);
  ingest(db, message('me@example.invalid', 'tagged-1', { sent_at: later(20), ref: { mentions_me: true } }));
  expect(schedule(db, f.cfg, later(30))).toHaveLength(1);
  expect(outcome()).toBe('triage');
  ingest(db, { source: 'teams', account: 'me@example.invalid', muted: [] });
  ingest(db, message('me@example.invalid', 'after-unmute', { conversation_id: 'other-chat', sent_at: later(60) }));
  schedule(db, f.cfg, later(70));
  expect(outcome()).toBe('triage');
  expect(db.prepare("SELECT COUNT(*) AS n FROM batch WHERE outcome='muted'").get()!.n).toBe(1);
  expect(() => ingest(db, { source: 'teams', account: 'me@example.invalid', muted: [''] })).toThrow();
});

test('in a chat muted at the source a reply quoting one of the owner\'s messages reaches triage like a mention', () => {
  const f = instance();
  using db = openDb(f.path);
  const chat = 'chat-me@example.invalid';
  const outcome = () => String(db.prepare('SELECT outcome FROM batch ORDER BY id DESC').get()!.outcome);
  ingest(db, { source: 'teams', account: 'me@example.invalid', muted: [chat] });
  ingest(db, message('me@example.invalid', 'reply-other', { ref: { quote: { author: 'Alice', text: 'x' } } }));
  schedule(db, f.cfg, later(10));
  expect(outcome()).toBe('muted');
  ingest(db, message('me@example.invalid', 'reply-me', { sent_at: later(20), ref: { quote: { author: 'Owner', text: 'y' }, replies_to_me: true } }));
  expect(schedule(db, f.cfg, later(30))).toHaveLength(1);
  expect(outcome()).toBe('triage');
});

test('a paused source account holds its new input before triage and releases it when switched back on', () => {
  const f = instance('[sources.teams]\nenabled = true\n[clients.acme]\naccounts = ["me@example.invalid"]\n');
  using db = openDb(f.path);
  ingest(db, message('me@example.invalid', 'seen'));
  schedule(db, f.cfg, later(10));
  db.prepare("UPDATE batch SET state='done',outcome='not_on_us'").run();
  db.prepare("UPDATE job SET state='done' WHERE kind='triage'").run();
  expect(() => pauseInput(db, 'teams', 'stranger@example.invalid', true)).toThrow(TicketError);
  expect(pauseInput(db, 'teams', ' Me@Example.invalid ', true, AT)).toBe('teams:me@example.invalid');
  pauseInput(db, 'teams', 'me@example.invalid', true, later(1));
  ingest(db, message('me@example.invalid', 'held-1', { sent_at: later(20) }));
  expect(schedule(db, f.cfg, later(30))).toEqual([]);
  expect(db.prepare('SELECT state,outcome FROM batch ORDER BY id DESC').get()).toMatchObject({ state: 'pending', outcome: 'pending' });
  const held = readState(db, f.cfg, new Date(later(31)));
  expect(held.triaging).toMatchObject([{ clients: ['acme'], held: true, job: null }]);
  expect(held.health.find((item) => item.dependency === 'teams:me@example.invalid')).toMatchObject({ paused: true, waiting: 1, clients: ['acme'] });
  pauseInput(db, 'teams', 'me@example.invalid', false);
  expect(schedule(db, f.cfg, later(32))).toHaveLength(1);
  expect(readState(db, f.cfg, new Date(later(33))).triaging).toMatchObject([{ held: false, job: 'queued' }]);
  expect(readState(db, f.cfg, new Date(later(33))).health.find((item) => item.dependency === 'teams:me@example.invalid')).toMatchObject({ paused: false, waiting: 0 });
});

test('a muted chat that feeds a running ticket chat still takes every follow-up to triage for that chat', () => {
  const f = instance('[chats]\nenabled = true\n');
  using db = openDb(f.path);
  const chat = 'chat-me@example.invalid';
  ingest(db, { source: 'teams', account: 'me@example.invalid', muted: [chat] });
  ingest(db, message('me@example.invalid', 'first'));
  schedule(db, f.cfg, later(10));
  const conversation = Number(db.prepare('SELECT id FROM conversation').get()!.id);
  const ticket = Number(db.prepare(`INSERT INTO ticket(title,summary,ask,proposal,kb_notes,created_at,last_activity_at,lifecycle,approved_at,session_id)
    VALUES ('Running','s','a','p','[]',?,?,'active',?,'ses_running')`).run(AT, AT, AT).lastInsertRowid);
  db.prepare("INSERT INTO ticket_conversation(ticket,conversation,kind,\"by\",created_at) VALUES (?,?,'primary','agent',?)").run(ticket, conversation, AT);
  ingest(db, message('me@example.invalid', 'follow-up', { sent_at: later(20) }));
  const [triage] = schedule(db, f.cfg, later(30));
  const batch = db.prepare('SELECT id,ticket,outcome,cleared_at FROM batch ORDER BY id DESC').get()!;
  expect({ ...batch }).toMatchObject({ ticket, outcome: 'triage', cleared_at: null });
  expect(db.prepare("SELECT ticket,json_extract(payload,'$.mode') AS mode FROM job WHERE id=?").get(triage!)).toEqual({ ticket, mode: 'follow' });
  applyDecision(db, Number(batch.id), { on_us: true, reason: 'News the chat waits for', action: 'update', ticket, title: 'Running', client: null,
    summary: '', ask: '', proposal: '', kb_notes: [], confidence: 0.9 });
  db.prepare("UPDATE job SET state='done' WHERE id=?").run(triage!);
  expect(schedule(db, f.cfg, later(31))).toHaveLength(1);
  const job = db.prepare("SELECT ticket,payload FROM job WHERE kind='forward'").get()!;
  expect(job.ticket).toBe(ticket);
  expect(JSON.parse(String(job.payload)).batch_ids).toEqual([batch.id]);
  db.prepare("UPDATE ticket SET lifecycle='done',closed_at=? WHERE id=?").run(later(40), ticket);
  ingest(db, message('me@example.invalid', 'after-done', { sent_at: later(50) }));
  schedule(db, f.cfg, later(60));
  expect(db.prepare('SELECT outcome FROM batch ORDER BY id DESC').get()!.outcome).toBe('muted');
});

test('a muted chat stays out of triage until the mute ends, and own-only batches stay answered', () => {
  const f = instance();
  using db = openDb(f.path);
  ingest(db, message('me@example.invalid', 'm1'));
  const conversation = Number(db.prepare('SELECT id FROM conversation').get()!.id);
  mute(db, conversation, 1_440, AT);
  expect(schedule(db, f.cfg, later(10))).toEqual([]);
  expect(db.prepare('SELECT state,outcome FROM batch').get()).toMatchObject({ state: 'done', outcome: 'muted' });
  expect(db.prepare("SELECT COUNT(*) AS n FROM job WHERE kind='triage'").get()!.n).toBe(0);
  const state = readState(db, f.cfg, new Date(later(20)));
  expect(state.skipped.map((batch) => batch.outcome)).toEqual(['muted']);
  expect(state.muted).toEqual([{ id: conversation, title: 'Chat me@example.invalid', source: 'teams', account: 'me@example.invalid',
    until: '2026-11-07T10:00:00.000000Z', forever: false }]);
  ingest(db, message('me@example.invalid', 'own', { sender: 'oid-me', sender_is_me: true, sent_at: later(30) }));
  schedule(db, f.cfg, later(40));
  expect(db.prepare('SELECT outcome FROM batch ORDER BY id DESC').get()!.outcome).toBe('answered');
  // Skipped batches leave the board at the end of the local day they finished
  const midnight = new Date(later(40));
  midnight.setHours(24, 0, 0, 0);
  expect(readState(db, f.cfg, new Date(midnight.getTime() - 60_000)).skipped.map((batch) => batch.outcome)).toContain('answered');
  expect(readState(db, f.cfg, midnight).skipped).toEqual([]);
  ingest(db, message('me@example.invalid', 'm2', { sent_at: later(25 * 60) }));
  expect(schedule(db, f.cfg, later(25 * 60 + 10))).toHaveLength(1);
  expect(db.prepare('SELECT outcome FROM batch ORDER BY id DESC').get()!.outcome).toBe('triage');
  expect(readState(db, f.cfg, new Date(later(25 * 60 + 10))).muted).toEqual([]);
});

test('mute until unmuted, Make ticket from a muted batch, dismiss with mute and unmute', () => {
  const f = instance();
  using db = openDb(f.path);
  ingest(db, message('me@example.invalid', 'm1'));
  const conversation = Number(db.prepare('SELECT id FROM conversation').get()!.id);
  mute(db, conversation, null, AT);
  expect(readState(db, f.cfg, new Date('2099-01-01T00:00:00Z')).muted[0]).toMatchObject({ id: conversation, until: MUTE_FOREVER, forever: true });
  schedule(db, f.cfg, later(10));
  const batch = Number(db.prepare("SELECT id FROM batch WHERE outcome='muted'").get()!.id);
  const ticket = makeTicket(db, batch, later(11));
  expect(db.prepare('SELECT muted_until FROM conversation WHERE id=?').get(conversation)!.muted_until).toBeNull();
  expect(db.prepare('SELECT lifecycle FROM ticket WHERE id=?').get(ticket)!.lifecycle).toBe('proposed');
  dismiss(db, ticket, 'Noise', later(12));
  expect(muteTicket(db, ticket, 10_080, later(12))).toEqual([conversation]);
  expect(db.prepare('SELECT muted_until FROM conversation WHERE id=?').get(conversation)!.muted_until).toBe('2026-11-13T10:12:00.000000Z');
  mute(db, conversation, 0, later(13));
  expect(readState(db, f.cfg, new Date(later(14))).muted).toEqual([]);
  for (const minutes of [-1, 525_601, 1.5]) expect(() => mute(db, conversation, minutes, AT)).toThrow(TicketError);
  expect(() => mute(db, 999_999, 1, AT)).toThrow('Conversation 999999 not found');
});

test('page actions mute a skipped chat, dismiss with mute and unmute, rejecting invalid hours', async () => {
  const fixture = webFixture();
  const current = { config: fixture.cfg, configPath: fixture.cfg._config_path, port: 12346, token: 'b'.repeat(64) };
  const post = (scope: 'ticket' | 'batch' | 'conversation', id: number, action: string, body: unknown) => actionPost(new Request(`http://127.0.0.1:12346/api/${scope}/${id}/${action}`, {
    method: 'POST', body: JSON.stringify(body),
    headers: { host: '127.0.0.1:12346', origin: 'http://127.0.0.1:12346', 'x-everflow-token': current.token, 'content-type': 'application/json' },
  }), scope, String(id), action);
  const mutedUntil = (conversation: number) => {
    using db = new DatabaseSync(fixture.path, { readOnly: true });
    return db.prepare('SELECT muted_until FROM conversation WHERE id=?').get(conversation)?.muted_until ?? null;
  };
  initialize(current);
  try {
    for (const body of [{ hours: 0 }, { hours: 8_761 }, { hours: 1.5 }, {}, { hours: 1, extra: true }, { minutes: 0 }, { minutes: 525_601 }, { minutes: 1, hours: 1 }]) expect((await post('batch', fixture.skipped, 'mute', body)).status).toBe(400);
    const short = Date.now();
    const thirty = await post('batch', fixture.skipped, 'mute', { minutes: 30 });
    expect(thirty.status).toBe(200);
    const { conversation } = await thirty.json() as { conversation: number };
    expect(Date.parse(String(mutedUntil(conversation))) - short).toBeGreaterThanOrEqual(30 * 60_000 - 1_000);
    expect(Date.parse(String(mutedUntil(conversation))) - short).toBeLessThan(31 * 60_000);
    // A page served by an older build still sends hours
    const muted = await post('batch', fixture.skipped, 'mute', { hours: null });
    expect(muted.status).toBe(200);
    expect(mutedUntil(conversation)).toBe(MUTE_FOREVER);

    const before = Date.now();
    expect((await post('ticket', fixture.proposal, 'dismiss', { reason: 'Noise', mute_minutes: 60, mute_hours: 1 })).status).toBe(400);
    const dismissed = await post('ticket', fixture.proposal, 'dismiss', { reason: 'Noise', mute_minutes: 1_440 });
    expect(dismissed.status).toBe(200);
    expect(await dismissed.json()).toEqual({ ticket: fixture.proposal });
    {
      using db = new DatabaseSync(fixture.path, { readOnly: true });
      const linked = db.prepare("SELECT c.muted_until FROM ticket_conversation t JOIN conversation c ON c.id=t.conversation WHERE t.ticket=?").all(fixture.proposal);
      expect(linked.length).toBeGreaterThan(0);
      for (const row of linked) expect(Date.parse(String(row.muted_until)) - before).toBeGreaterThanOrEqual(24 * 3_600_000 - 1_000);
      expect(db.prepare('SELECT lifecycle FROM ticket WHERE id=?').get(fixture.proposal)!.lifecycle).toBe('dismissed');
    }

    const unmuted = await post('conversation', conversation, 'unmute', {});
    expect(await unmuted.json()).toEqual({ conversation });
    expect(mutedUntil(conversation)).toBeNull();
    expect((await post('conversation', 999_999, 'unmute', {})).status).toBe(404);
  } finally { release(current); }
});
