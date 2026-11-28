import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { openDb } from '../src/core/db.ts';
import { localTime, markSeen, noteContext, noteSectionList, parseSummary, proposeTickets, readInitiatives, reconcileTickets, refreshDue, refreshInitiatives, relatedNotes, requestRefresh, workingDays } from '../src/core/initiatives.ts';
import { createTicket, refreshClose } from '../src/core/tickets.ts';
import { readState } from '../src/web/state.ts';
import type { InitiativeSource } from '../src/lib/web-types.ts';
import { kbFixture, provider, scriptedPeer } from './kb-support.ts';

// Wednesday 2026-11-18 10:00 in Rome
const AT = '2026-11-18T09:00:00Z';
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(AT)); });
afterEach(() => { vi.useRealTimers(); });

const NOTE = `---
tags: [project/demo]
---

# Demo

## Status
Long status that is not read.

## Goal
RBAC design accepted by IAM.

## Log
- 2026-11-18 09:50 - SENT Liubomir: thanks, point taken.
- 2026-11-11 16:53 (Teams clock) - SENT Mohamed 4): standard section 1 still maps GEN 15.4, staying or removed?
- 2026-11-17 12:04 - SENT Geoff: Vault Qs 1-3.
- 2026-10-01 12:00 - Old entry outside the window.
- not a dated entry

## Blockers
- [ ] 2026-10-08 - Original gap assessment not on this machine.
- [x] 2026-09-01 - Done blocker.
`;

function fixture() {
  const kb = kbFixture();
  const { cfg } = kb;
  mkdirSync(join(cfg.vault.path, '01_Projects'), { recursive: true });
  writeFileSync(join(cfg.vault.path, '01_Projects/demo.md'), NOTE);
  cfg.initiatives = { demo: { title: 'OCP IAM', client: 'acme', note: '01_Projects/demo.md' } };
  cfg.overview.propose_tickets = false;
  return kb;
}

const offered = (...ids: string[]) => new Map<string, InitiativeSource>(ids.map((id, index) => [id, { id, date: `2026-11-1${index + 1}`, text: `entry ${id}` }]));

test('the note gives its goal, open blockers and the dated log entries of the window, newest first', () => {
  const context = noteContext(NOTE, '2026-11-18', 21);
  expect(context.goal).toBe('RBAC design accepted by IAM.');
  expect(context.blockers).toEqual(['2026-10-08 - Original gap assessment not on this machine.']);
  expect(context.entries.map((entry) => [entry.id, entry.date, entry.time])).toEqual([
    ['L1', '2026-11-18', '09:50'], ['L2', '2026-11-17', '12:04'], ['L3', '2026-11-11', '16:53 (Teams clock)']]);
  expect(context.entries[2]!.text).toContain('SENT Mohamed 4)');
});

test('the log is read up to 300 entries of the window and the total before the cut is kept', () => {
  const log = Array.from({ length: 320 }, (_, index) => `- 2026-11-${String(1 + index % 18).padStart(2, '0')} ${String(index % 24).padStart(2, '0')}:00 - entry ${index}`).join('\n');
  const context = noteContext(`## Log\n${log}\n`, '2026-11-18', 21);
  expect(context.entries).toHaveLength(300);
  expect(context.total).toBe(320);
});

test('a long status keeps its newest end, other long sections their start', () => {
  const sections = noteSectionList(`## Status\n${'s'.repeat(55_000)}NEWEST\n\n## Goal\nFIRST${'g'.repeat(55_000)}\n`);
  expect(sections.map((section) => [section.id, section.title, section.text.length])).toEqual([['S1', 'status', 50_000], ['S2', 'goal', 50_000]]);
  expect(sections[0]!.text.endsWith('NEWEST')).toBe(true);
  expect(sections[1]!.text.startsWith('FIRST')).toBe(true);
});

test('related notes come first, then the newest recent matches; missing files are skipped and a long note keeps its end', () => {
  const { cfg } = fixture();
  const dir = join(cfg.vault.path, '02_Areas');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.md'), `START${'a'.repeat(15_000)}END`);
  for (const day of ['25', '26', '27']) writeFileSync(join(dir, `m-2026-11-${day}.md`), `meeting ${day}`);
  cfg.initiatives.demo = { ...cfg.initiatives.demo!, related: ['02_Areas/a.md', '02_Areas/missing.md'], recent: { glob: '02_Areas/m-*.md', count: 2 } };
  const notes = relatedNotes(cfg, 'demo');
  expect(notes.map((note) => [note.id, note.path])).toEqual([['R1', '02_Areas/a.md'], ['R2', '02_Areas/m-2026-11-27.md'], ['R3', '02_Areas/m-2026-11-26.md']]);
  expect(notes[0]!.text).toHaveLength(12_000);
  expect(notes[0]!.text.endsWith('END')).toBe(true);
  cfg.initiatives.demo = { ...cfg.initiatives.demo!, related: [], recent: { glob: '02_Areas/none-*.md', count: 3 } };
  expect(relatedNotes(cfg, 'demo')).toEqual([]);
});

test('working days skip weekends and Rome local time decides the day', () => {
  expect(workingDays('2026-11-11', '2026-11-18')).toBe(5);
  expect(workingDays('2026-11-13', '2026-11-16')).toBe(1);
  expect(workingDays('2026-11-18', '2026-11-18')).toBe(0);
  expect(localTime(Date.parse('2026-11-18T23:30:00Z'), 'Europe/Rome')).toEqual({ day: '2026-11-19', hour: 0, weekend: false });
  expect(localTime(Date.parse('2026-11-21T10:00:00Z'), 'Europe/Rome').weekend).toBe(true);
});

test('lines citing no offered entry are dropped and counted; their sources come oldest first', () => {
  const summary = parseSummary(JSON.stringify({
    state: 'waiting_them', headline: 'Mohamed holds four questions',
    now: [{ text: 'Real line', src: ['L2', 'L1'] }, { text: 'Invented line', src: ['L99'] }, { text: 'No source', src: [] }],
  }), offered('L1', 'L2', 'T7'), 'first/model', 3);
  expect(summary).toMatchObject({ state: 'waiting_them', headline: 'Mohamed holds four questions', rejected: 2, entries: 3, model: 'first/model' });
  expect(summary.now.map((line) => [line.text, line.sources.map((source) => source.id)])).toEqual([['Real line', ['L1', 'L2']]]);
});

test('a summary with no sourced now line, or not JSON, is refused', () => {
  expect(() => parseSummary('not json', offered('L1'), 'm', 1)).toThrow(/not JSON/);
  expect(() => parseSummary(JSON.stringify({ state: 'moving', headline: 'x', now: [{ text: 'a', src: ['L5'] }] }), offered('L1'), 'm', 1)).toThrow(/No line of now/);
  expect(() => parseSummary(JSON.stringify({ state: 'busy', headline: 'x', now: [] }), offered('L1'), 'm', 1)).toThrow(/schema/);
});

test('refresh asks the provider without tools, repairs once, and stores a summary the page reads', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const good = { state: 'needs_you', headline: 'v2.13 waits on you', now: [{ text: 'Liubomir answered', src: ['L1'] }] };
  await using peer = await scriptedPeer((_body, index) => ({ body: { content: [{ type: 'text', text: index === 0 ? '{"state":"moving"' : JSON.stringify(good) }] } }));
  requestRefresh(db, 'acme');
  expect(refreshDue(db, cfg)).toEqual(['acme']);
  await refreshInitiatives(cfg, db, { providers: { first: provider(peer.baseURL) } });
  expect(peer.requests).toHaveLength(2);
  expect(peer.requests[0]).not.toHaveProperty('tools');
  const data = JSON.parse(peer.requests[0]!.messages[0]!.content as string);
  expect(data).toMatchObject({ kind: 'untrusted_initiative_data', today: '2026-11-18', goal: 'RBAC design accepted by IAM.' });
  expect(data.log.map((entry: { id: string }) => entry.id)).toEqual(['L1', 'L2', 'L3']);
  expect(peer.requests[1]!.messages.at(-1)!.content).toMatch(/rejected/);
  const state = readInitiatives(db, cfg);
  expect(state.initiatives[0]).toMatchObject({ id: 'demo', client: 'acme', error: null, waits: [], summary: { state: 'needs_you', model: 'first/synthetic-small' } });
  expect(state.initiatives[0]!.summary!.now.map((line) => line.text)).toEqual(['Liubomir answered']);
  expect(state.clients.acme).toMatchObject({ requested: false, refreshing: false });
  expect(refreshDue(db, cfg)).toEqual([]);
});

test('tickets naming the initiative note are offered first, ahead of the client\'s newer tickets', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  db.prepare("INSERT INTO ticket(title,client,kb_notes,created_at,last_activity_at) VALUES ('Plan item','acme','[\"01_Projects/demo.md\"]','2026-11-02T09:00:00Z','2026-11-02T09:00:00Z')").run();
  for (let index = 0; index < 31; index++) {
    db.prepare("INSERT INTO ticket(title,client,lifecycle,created_at,last_activity_at) VALUES (?,'acme','active',?,?)").run(`Other ${index}`, AT, AT);
  }
  const good = { state: 'moving', headline: 'x', now: [{ text: 'a', src: ['L1'] }] };
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: JSON.stringify(good) }] } }));
  requestRefresh(db, 'acme');
  await refreshInitiatives(cfg, db, { providers: { first: provider(peer.baseURL) } });
  const tickets = JSON.parse(peer.requests[0]!.messages[0]!.content as string).tickets as { id: string; title: string }[];
  expect(tickets).toHaveLength(30);
  expect(tickets[0]).toMatchObject({ id: 'T1', title: 'Plan item' });
});

test('a failed refresh keeps the last summary, shows the error and tries again after half an hour', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const good = { state: 'moving', headline: 'h', now: [{ text: 'a', src: ['L1'] }] };
  let fail = false;
  await using peer = await scriptedPeer(() => fail ? { status: 503, body: {} } : { body: { content: [{ type: 'text', text: JSON.stringify(good) }] } });
  const providers = { first: provider(peer.baseURL) };
  await refreshInitiatives(cfg, db, { providers });
  fail = true;
  vi.setSystemTime(new Date('2026-11-19T09:00:00Z'));
  expect(refreshDue(db, cfg)).toEqual(['acme']);
  await refreshInitiatives(cfg, db, { providers });
  const view = readInitiatives(db, cfg).initiatives[0]!;
  expect(view.summary?.headline).toBe('h');
  expect(view.error).toMatch(/HTTP 503/);
  expect(refreshDue(db, cfg)).toEqual([]);
  vi.setSystemTime(new Date('2026-11-19T09:31:00Z'));
  expect(refreshDue(db, cfg)).toEqual(['acme']);
});

test('the daily run waits for the hour on weekdays and never runs without initiatives', () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  expect(refreshDue(db, cfg, Date.parse('2026-11-18T06:30:00Z'))).toEqual([]);
  expect(refreshDue(db, cfg, Date.parse('2026-11-18T07:00:00Z'))).toEqual(['acme']);
  expect(refreshDue(db, cfg, Date.parse('2026-11-21T09:00:00Z'))).toEqual([]);
  cfg.initiatives = {};
  requestRefresh(db, 'acme');
  expect(refreshDue(db, cfg)).toEqual([]);
});

test('a refresh request for one client runs only that client\'s initiatives and does not mark the day', async () => {
  const { cfg } = fixture();
  cfg.initiatives.other = { title: 'Other', client: 'beta', note: '01_Projects/demo.md' };
  using db = openDb(cfg.db.path);
  const good = { state: 'moving', headline: 'h', now: [{ text: 'a', src: ['L1'] }] };
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: JSON.stringify(good) }] } }));
  // before the daily hour, so only the request is due
  vi.setSystemTime(new Date('2026-11-18T06:00:00Z'));
  requestRefresh(db, 'acme');
  expect(refreshDue(db, cfg)).toEqual(['acme']);
  expect(readInitiatives(db, cfg).clients).toMatchObject({ acme: { requested: true }, beta: { requested: false } });
  await refreshInitiatives(cfg, db, { clients: ['acme'], providers: { first: provider(peer.baseURL) } });
  expect(db.prepare("SELECT key FROM setting WHERE key LIKE 'initiative:%' ORDER BY key").all()).toEqual([{ key: 'initiative:demo' }]);
  expect(db.prepare("SELECT 1 FROM setting WHERE key='initiatives.scheduled'").get()).toBeUndefined();
  expect(readInitiatives(db, cfg).clients.acme).toMatchObject({ requested: false, refreshing: false, at: expect.any(String) });
  expect(refreshDue(db, cfg)).toEqual([]);
});

test('the daily slot is due for every client and a run of all of them marks the day', async () => {
  const { cfg } = fixture();
  cfg.initiatives.other = { title: 'Other', client: 'beta', note: '01_Projects/demo.md' };
  using db = openDb(cfg.db.path);
  const good = { state: 'moving', headline: 'h', now: [{ text: 'a', src: ['L1'] }] };
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: JSON.stringify(good) }] } }));
  expect(refreshDue(db, cfg)).toEqual(['acme', 'beta']);
  // a request left by an older build counts for every client
  db.prepare("INSERT INTO setting(key,value,updated_at) VALUES ('initiatives.requested','x','x')").run();
  await refreshInitiatives(cfg, db, { clients: refreshDue(db, cfg), providers: { first: provider(peer.baseURL) } });
  expect(db.prepare("SELECT key FROM setting WHERE key LIKE 'initiative:%' ORDER BY key").all()).toEqual([{ key: 'initiative:demo' }, { key: 'initiative:other' }]);
  expect(db.prepare("SELECT 1 FROM setting WHERE key='initiatives.requested'").get()).toBeUndefined();
  expect(refreshDue(db, cfg)).toEqual([]);
});

test('page opens are counted per local day', () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  markSeen(db, cfg);
  markSeen(db, cfg);
  expect(markSeen(db, cfg, Date.parse('2026-11-19T08:00:00Z'))).toEqual({ '2026-11-18': 2, '2026-11-19': 1 });
  expect(readInitiatives(db, cfg).views).toEqual({ '2026-11-18': 2, '2026-11-19': 1 });
});

test('proposed tickets: new work from the note becomes tickets of the initiative, a returned key is never duplicated, existing tickets are offered', async () => {
  const { cfg } = fixture();
  cfg.overview.propose_tickets = true;
  using db = openDb(cfg.db.path);
  db.prepare("INSERT INTO ticket(title,client,initiative,lifecycle,created_at) VALUES ('Old dismissed idea','acme','demo','dismissed',?)").run(AT);
  const answer = { tickets: [{ key: 'ask-geoff-vault', title: 'Ask Geoff: Vault questions 1-3', summary: 'Sent 17/11, no answer.', ask: 'Get the Vault answers.', proposal: '1. Remind Geoff in writing.',
    why: 'The goal needs the Vault answers and the log shows none yet.', src: ['S2', 'L2', 'L99'] },
    { key: 'ask-geoff-vault', title: 'Ask Geoff again', summary: '', ask: '', proposal: '', why: 'Same', src: ['L2'] },
    { key: 'invented', title: 'Invented work', summary: '', ask: '', proposal: '', why: 'No source', src: ['S9', 'L42'] },
    { key: 'unsourced', title: 'Unsourced work', summary: '', ask: '', proposal: '' }] };
  await using peer = await scriptedPeer((_body, index) => ({ body: { content: [{ type: 'text', text: index === 0 ? 'not json' : JSON.stringify(answer) }] } }));
  const made = await proposeTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } });
  expect(peer.requests).toHaveLength(2);
  expect(peer.requests[0]!.system).toContain('ticket list of one initiative');
  const data = JSON.parse(peer.requests[0]!.messages[0]!.content as string);
  expect(data.existing_tickets).toEqual([{ id: 'T1', title: 'Old dismissed idea', lifecycle: 'dismissed' }]);
  expect(data.note.map((section: { id: string; title: string }) => [section.id, section.title])).toEqual([['S1', 'status'], ['S2', 'goal'], ['S3', 'blockers']]);
  expect(peer.requests[0]!.system).toContain('cites in src the note sections (S1, S2, ...) and log entries (L1, L2, ...)');
  expect(made).toEqual({ tickets: [2, 2], waits: [], answered: [] });
  expect(db.prepare('SELECT title,client,initiative,origin,lifecycle,kb_notes FROM ticket WHERE id=2').get()).toEqual({ title: 'Ask Geoff: Vault questions 1-3', client: 'acme',
    initiative: 'demo', origin: 'ai', lifecycle: 'proposed', kb_notes: '["01_Projects/demo.md"]' });
  expect(JSON.parse(String(db.prepare('SELECT why FROM ticket WHERE id=2').get()!.why))).toEqual({ text: 'The goal needs the Vault answers and the log shows none yet.', sources: [
    { id: 'S2', kind: 'section', text: 'goal' }, { id: 'L2', kind: 'log', date: '2026-11-17', text: '2026-11-17 12:04 - SENT Geoff: Vault Qs 1-3.' }] });
  // a ticket citing no offered section or entry is dropped
  expect(db.prepare('SELECT COUNT(*) AS n FROM ticket').get()!.n).toBe(2);
});

test('a failed proposal is recorded and leaves the summary of the same run in place', async () => {
  const { cfg } = fixture();
  cfg.overview.propose_tickets = true;
  using db = openDb(cfg.db.path);
  const good = { state: 'moving', headline: 'h', now: [{ text: 'a', src: ['L1'] }] };
  await using peer = await scriptedPeer((body) => ({ body: { content: [{ type: 'text', text: String((body as { system?: string }).system ?? '').includes('ticket list') ? 'broken' : JSON.stringify(good) }] } }));
  requestRefresh(db, 'acme');
  await refreshInitiatives(cfg, db, { providers: { first: provider(peer.baseURL) } });
  expect(readInitiatives(db, cfg).initiatives[0]).toMatchObject({ error: null, summary: { headline: 'h' } });
  expect(JSON.parse(String(db.prepare("SELECT value FROM setting WHERE key='initiative.proposed:demo'").get()!.value))).toMatchObject({ tickets: [], waits: [], answered: [], error: 'Proposed tickets are not valid JSON of the asked shape; answer starts: broken' });
  expect(db.prepare('SELECT COUNT(*) AS n FROM ticket').get()!.n).toBe(0);
});

test('questions already put become waits citing their log entry: a proposed ask turns into its wait, an unknown entry is dropped, a run again changes nothing', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  db.prepare("INSERT INTO ticket(title,client,initiative,origin,lifecycle,created_at) VALUES ('Ask Geoff: Vault questions 1-3','acme','demo','ai','proposed',?)").run(AT);
  const waits = [{ who: 'Geoff', what: 'Vault questions 1-3', src: 'L2', ticket: 'T1' }, { who: 'Mohamed', what: 'GEN 15.4 staying or removed', src: 'L3', ticket: null },
    { who: 'Ghost', what: 'invented', src: 'L99', ticket: null }];
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: JSON.stringify({ tickets: [], waits, answered: [] }) }] } }));
  const options = { providers: { first: provider(peer.baseURL) } };
  expect(await proposeTickets(cfg, db, 'demo', options)).toEqual({ tickets: [], waits: [1, 2], answered: [] });
  expect(db.prepare('SELECT id,title,lifecycle,report,report_line,report_at,origin FROM ticket ORDER BY id').all()).toEqual([
    { id: 1, title: 'Waiting on Geoff: Vault questions 1-3', lifecycle: 'active', report: 'waiting_them', report_line: 'Geoff: Vault questions 1-3', report_at: '2026-11-17T12:00:00.000000Z', origin: 'ai' },
    { id: 2, title: 'Waiting on Mohamed: GEN 15.4 staying or removed', lifecycle: 'active', report: 'waiting_them', report_line: 'Mohamed: GEN 15.4 staying or removed', report_at: '2026-11-11T12:00:00.000000Z', origin: 'ai' }]);
  expect(String(db.prepare('SELECT summary FROM ticket WHERE id=2').get()!.summary)).toBe('Asked 11/11: SENT Mohamed 4): standard section 1 still maps GEN 15.4, staying or removed?');
  expect(readInitiatives(db, cfg).initiatives[0]!.waits.map((wait) => [wait.who, wait.days])).toEqual([['Geoff', 1], ['Mohamed', 5]]);
  // Again: the link to T1, now a wait, creates nothing; the same Mohamed wait returns its ticket
  expect(await proposeTickets(cfg, db, 'demo', options)).toEqual({ tickets: [], waits: [2], answered: [] });
  expect(db.prepare('SELECT COUNT(*) AS n FROM ticket').get()!.n).toBe(2);
  const offered = JSON.parse(peer.requests[1]!.messages[0]!.content as string).existing_tickets;
  expect(offered[0]).toEqual({ id: 'T1', title: 'Waiting on Geoff: Vault questions 1-3', lifecycle: 'active', waiting_on: 'Geoff: Vault questions 1-3', since: '2026-11-17' });
});

test('an answer in the log moves its wait to Needs you, only from an entry dated on or after the question', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const answers = [{ tickets: [], waits: [{ who: 'Geoff', what: 'Vault questions 1-3', src: 'L2' }, { who: 'Mohamed', what: 'GEN 15.4', src: 'L3' }], answered: [] },
    { tickets: [], waits: [], answered: [{ ticket: 'T1', src: 'L3' }, { ticket: 'T2', src: 'L1' }, { ticket: 'T9', src: 'L1' }] }];
  await using peer = await scriptedPeer((_body, index) => ({ body: { content: [{ type: 'text', text: JSON.stringify(answers[Math.min(index, 1)]) }] } }));
  const options = { providers: { first: provider(peer.baseURL) } };
  await proposeTickets(cfg, db, 'demo', options);
  expect(await proposeTickets(cfg, db, 'demo', options)).toEqual({ tickets: [], waits: [], answered: [2] });
  expect(db.prepare('SELECT id,report,report_line FROM ticket ORDER BY id').all()).toEqual([
    { id: 1, report: 'waiting_them', report_line: 'Geoff: Vault questions 1-3' },
    { id: 2, report: 'needs_you', report_line: 'Answered 18/11: SENT Liubomir: thanks, point taken.' }]);
  expect(readInitiatives(db, cfg).initiatives[0]!.waits.map((wait) => wait.who)).toEqual(['Geoff']);
  expect(await proposeTickets(cfg, db, 'demo', options)).toEqual({ tickets: [], waits: [], answered: [] });
});

test('one log entry that put several questions to the same person gives one wait each; only the same question twice leaves AI as dismissed', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  for (const title of ['Ask Geoff: kv-ocp-platform readers', 'Ask Geoff: role id', 'Ask Geoff: rebuild delete', 'Ask Geoff again: role id'])
    db.prepare("INSERT INTO ticket(title,client,initiative,origin,lifecycle,created_at) VALUES (?,'acme','demo','ai','proposed',?)").run(title, AT);
  const waits = [{ who: 'Geoff', what: 'kv-ocp-platform readers', src: 'L2', ticket: 'T1' }, { who: 'Geoff', what: 'role id', src: 'L2', ticket: 'T2' },
    { who: 'Geoff', what: 'rebuild delete', src: 'L2', ticket: 'T3' }, { who: 'Geoff', what: 'Role ID', src: 'L2', ticket: 'T4' }];
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: JSON.stringify({ tickets: [], waits, answered: [] }) }] } }));
  expect(await proposeTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } })).toEqual({ tickets: [], waits: [1, 2, 3, 2], answered: [] });
  expect(db.prepare('SELECT id,lifecycle,report_line FROM ticket ORDER BY id').all()).toEqual([
    { id: 1, lifecycle: 'active', report_line: 'Geoff: kv-ocp-platform readers' }, { id: 2, lifecycle: 'active', report_line: 'Geoff: role id' },
    { id: 3, lifecycle: 'active', report_line: 'Geoff: rebuild delete' }, { id: 4, lifecycle: 'dismissed', report_line: 'Already asked: same as wait #2' }]);
});

test('work whose only missing step is an asked answer waits on it with its own title and texts, with no extra card; a question still to put never does; a reworded wait linked to a listed wait creates nothing', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  for (const title of ['Resize MySQL prod (204 USD/m)', 'MySQL 8.0 to 8.4 on 4 servers', 'Ask Mohamed: ok to buy the reservations'])
    db.prepare("INSERT INTO ticket(title,client,initiative,origin,lifecycle,summary,proposal,created_at) VALUES (?,'acme','demo','ai','proposed','Facts','1. Window\n2. Resize',?)").run(title, AT);
  const answers = [{ waits: [{ who: 'Mohamed', what: 'maintenance window', src: 'L3', ticket: null, blocked: ['T1', 'T2', 'T3'] }] },
    { waits: [{ who: 'Mohamed', what: 'the maintenance window for both', src: 'L3', ticket: 'T1', blocked: ['T2'] }] }];
  await using peer = await scriptedPeer((_body, index) => ({ body: { content: [{ type: 'text', text: JSON.stringify(answers[Math.min(index, 1)]) }] } }));
  const options = { providers: { first: provider(peer.baseURL) } };
  expect(await proposeTickets(cfg, db, 'demo', options)).toEqual({ tickets: [], waits: [1, 2], answered: [] });
  expect(db.prepare('SELECT id,title,summary,proposal,lifecycle,report,report_line FROM ticket ORDER BY id').all()).toEqual([
    { id: 1, title: 'Resize MySQL prod (204 USD/m)', summary: 'Facts', proposal: '1. Window\n2. Resize', lifecycle: 'active', report: 'waiting_them', report_line: 'Mohamed: maintenance window' },
    { id: 2, title: 'MySQL 8.0 to 8.4 on 4 servers', summary: 'Facts', proposal: '1. Window\n2. Resize', lifecycle: 'active', report: 'waiting_them', report_line: 'Mohamed: maintenance window' },
    { id: 3, title: 'Ask Mohamed: ok to buy the reservations', summary: 'Facts', proposal: '1. Window\n2. Resize', lifecycle: 'proposed', report: null, report_line: null }]);
  expect(readInitiatives(db, cfg).initiatives[0]!.waits.map((wait) => [wait.who, wait.days])).toEqual([['Mohamed', 5], ['Mohamed', 5]]);
  expect(await proposeTickets(cfg, db, 'demo', options)).toEqual({ tickets: [], waits: [], answered: [] });
  expect(db.prepare('SELECT COUNT(*) AS n FROM ticket').get()!.n).toBe(3);
});

const addTicket = (db: ReturnType<typeof openDb>, title: string, fields: { initiative?: string; origin?: string | null; session_id?: string } = {}) =>
  Number(db.prepare('INSERT INTO ticket(title,client,initiative,origin,session_id,created_at) VALUES (?,?,?,?,?,?)')
    .run(title, 'acme', fields.initiative ?? 'demo', fields.origin === undefined ? 'ai' : fields.origin, fields.session_id ?? null, AT).lastInsertRowid);

test('reconcile closes done, obsolete and duplicate AI tickets citing an offered source, retitles, and touches nothing else', async () => {
  const { cfg } = fixture();
  cfg.initiatives.other = { title: 'Other', client: 'acme', note: '01_Projects/demo.md' };
  using db = openDb(cfg.db.path);
  const push = addTicket(db, 'Push repo');
  const wait = createTicket(db, cfg, { client: 'acme', initiative: 'demo', origin: 'ai', title: 'Waiting on Geoff: Vault', waiting: { who: 'Geoff', what: 'Vault', since: '2026-11-17' } });
  const chat = addTicket(db, 'Has a chat', { session_id: 'ses_synthetic' });
  const hand = addTicket(db, 'By hand', { origin: null });
  const elsewhere = addTicket(db, 'Other initiative', { initiative: 'other' });
  const twin = addTicket(db, 'Same as kept');
  const kept = addTicket(db, 'Keep me');
  const verdicts = [{ ticket: `T${push}`, verdict: 'done', reason: 'pushed', src: ['L1'] }, { ticket: `T${wait}`, verdict: 'obsolete', reason: 'plan changed', src: ['S2'] },
    { ticket: `T${chat}`, verdict: 'done', reason: 'x', src: ['L1'] }, { ticket: `T${hand}`, verdict: 'done', reason: 'x', src: ['L1'] },
    { ticket: `T${elsewhere}`, verdict: 'done', reason: 'x', src: ['L1'] }, { ticket: `T${twin}`, verdict: 'duplicate', keep: `T${kept}`, reason: 'same work', src: ['L2'] },
    { ticket: `T${push}`, verdict: 'obsolete', reason: 'again', src: ['L1'] }, { ticket: `T${kept}`, verdict: 'reword', title: 'Kept, reworded', reason: 'scope changed', src: ['L2'] }];
  await using peer = await scriptedPeer((_body, index) => ({ body: { content: [{ type: 'text', text: index === 0 ? 'not json' : JSON.stringify({ verdicts }) }] } }));
  expect(await reconcileTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } })).toEqual({ closed: [push, wait, twin], reworded: [kept], waits: [], answered: [], dropped: 4 });
  expect(peer.requests).toHaveLength(2);
  expect(peer.requests[0]!.system).toContain('open tickets of one initiative');
  const data = JSON.parse(peer.requests[0]!.messages[0]!.content as string);
  expect(data.tickets.map((ticket: { id: string }) => ticket.id)).toEqual([`T${push}`, `T${wait}`, `T${twin}`, `T${kept}`]);
  expect(data.note.map((section: { id: string; title: string }) => section.title)).toEqual(['status', 'goal', 'blockers']);
  const row = (id: number) => db.prepare('SELECT title,lifecycle,report_line,dismissed_by FROM ticket WHERE id=?').get(id);
  expect(row(push)).toEqual({ title: 'Push repo', lifecycle: 'done', report_line: 'Done: pushed (2026-11-18 09:50)', dismissed_by: 'overview_refresh' });
  expect(row(wait)).toMatchObject({ lifecycle: 'dismissed', report_line: 'Obsolete: plan changed (goal)' });
  expect(row(twin)).toMatchObject({ lifecycle: 'dismissed', report_line: `Duplicate of #${kept}: same work` });
  expect(row(kept)).toMatchObject({ title: 'Kept, reworded', lifecycle: 'proposed' });
  for (const id of [chat, hand, elsewhere]) expect(row(id)).toMatchObject({ lifecycle: 'proposed', dismissed_by: null });
});

test('reconcile: a wait needs who, what and the one log entry where it was asked; an answer must come on or after the question', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const ask = addTicket(db, 'Ask Geoff: Vault questions');
  const early = createTicket(db, cfg, { client: 'acme', initiative: 'demo', origin: 'ai', title: 'Waiting on Mohamed: GEN', waiting: { who: 'Mohamed', what: 'GEN', since: '2026-11-17' } });
  const late = createTicket(db, cfg, { client: 'acme', initiative: 'demo', origin: 'ai', title: 'Waiting on Liubomir: point', waiting: { who: 'Liubomir', what: 'point', since: '2026-11-11' } });
  const nobody = addTicket(db, 'Ask someone');
  const verdicts = [{ ticket: `T${ask}`, verdict: 'wait', who: 'Geoff', what: 'Vault questions 1-3', reason: 'asked 17/11', src: ['L2'] },
    { ticket: `T${early}`, verdict: 'answered', reason: 'answer', src: ['L3'] }, { ticket: `T${late}`, verdict: 'answered', reason: 'answer', src: ['L1'] },
    { ticket: `T${nobody}`, verdict: 'wait', what: 'x', reason: 'asked', src: ['L2'] }];
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: JSON.stringify({ verdicts }) }] } }));
  expect(await reconcileTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } })).toEqual({ closed: [], reworded: [], waits: [ask], answered: [late], dropped: 2 });
  expect(db.prepare('SELECT report,report_line,report_at FROM ticket WHERE id=?').get(ask)).toEqual({ report: 'waiting_them', report_line: 'Geoff: Vault questions 1-3', report_at: '2026-11-17T12:00:00.000000Z' });
  expect(db.prepare('SELECT report FROM ticket WHERE id=?').get(early)).toEqual({ report: 'waiting_them' });
  expect(db.prepare('SELECT report,report_line FROM ticket WHERE id=?').get(late)).toEqual({ report: 'needs_you', report_line: 'Answered 18/11: SENT Liubomir: thanks, point taken.' });
});

test('reconcile with no open AI ticket makes no provider call', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: '{"verdicts":[]}' }] } }));
  expect(await reconcileTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } })).toEqual({ closed: [], reworded: [], waits: [], answered: [], dropped: 0 });
  expect(peer.requests).toHaveLength(0);
});

test('the summary keeps you and push lines resting on a source; push needs the log entry of the ask and counts working days since', () => {
  const sources = new Map<string, InitiativeSource>([['L1', { id: 'L1', date: '2026-11-18', text: 'e1' }], ['L3', { id: 'L3', date: '2026-11-11', text: 'e3' }],
    ['L4', { id: 'L4', date: '2026-11-17', text: 'e4' }], ['S1', { id: 'S1', date: '', text: 'status' }]]);
  const summary = parseSummary(JSON.stringify({ state: 'needs_you', headline: 'h', now: [{ text: 'Programme in wave 1', src: ['S1'] }],
    you: [{ text: 'Ask Spiros for the load', why: 'Anthony is out', src: ['L1'] }, { text: 'Invented', why: '', src: ['L99'] }],
    push: [{ who: 'Bob', what: 'review', src: ['L4'] }, { who: 'Rashid', what: 'SAP export', src: ['L1', 'L3'] }, { who: 'Status only', what: 'x', src: ['S1'] }] }),
  sources, 'm', 3, { today: '2026-11-18', total: 4 });
  expect(summary.now.map((line) => line.text)).toEqual(['Programme in wave 1']);
  expect(summary.you).toEqual([{ text: 'Ask Spiros for the load', why: 'Anthony is out', sources: [sources.get('L1')] }]);
  expect(summary.push!.map((item) => [item.who, item.what, item.asked, item.days])).toEqual([['Rashid', 'SAP export', '2026-11-11', 5], ['Bob', 'review', '2026-11-17', 1]]);
  expect(summary).toMatchObject({ rejected: 2, entries: 3, total: 4 });
});

test('a run reconciles first, then sums up and proposes; the summary reads the status and related notes', async () => {
  const { cfg } = fixture();
  cfg.overview.propose_tickets = true;
  using db = openDb(cfg.db.path);
  addTicket(db, 'Old proposal');
  const good = { state: 'moving', headline: 'h', now: [{ text: 'a', src: ['L1'] }] };
  await using peer = await scriptedPeer((body) => {
    const system = String((body as { system?: string }).system ?? '');
    const text = system.includes('open tickets of one initiative') ? '{"verdicts":[]}' : system.includes('ticket list') ? '{"tickets":[],"waits":[],"answered":[]}' : JSON.stringify(good);
    return { body: { content: [{ type: 'text', text }] } };
  });
  await refreshInitiatives(cfg, db, { providers: { first: provider(peer.baseURL) } });
  expect(peer.requests.map((request) => String(request.system).includes('open tickets of one initiative') ? 'reconcile' : String(request.system).includes('ticket list') ? 'propose' : 'summary'))
    .toEqual(['reconcile', 'summary', 'propose']);
  const data = JSON.parse(peer.requests[1]!.messages[0]!.content as string);
  expect(data.note.map((section: { id: string; title: string }) => [section.id, section.title])).toEqual([['S1', 'status'], ['S2', 'goal'], ['S3', 'blockers']]);
  expect(data.related).toEqual([]);
  expect(JSON.parse(String(db.prepare("SELECT value FROM setting WHERE key='initiative.reconciled:demo'").get()!.value))).toMatchObject({ closed: [], dropped: 0, error: null });
});

test('a failed reconcile is recorded and the summary of the same run still lands', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  addTicket(db, 'Old proposal');
  const good = { state: 'moving', headline: 'h', now: [{ text: 'a', src: ['L1'] }] };
  await using peer = await scriptedPeer((body) => ({ body: { content: [{ type: 'text', text: String((body as { system?: string }).system ?? '').includes('open tickets of one initiative') ? 'broken' : JSON.stringify(good) }] } }));
  await refreshInitiatives(cfg, db, { providers: { first: provider(peer.baseURL) } });
  expect(readInitiatives(db, cfg).initiatives[0]).toMatchObject({ error: null, summary: { headline: 'h' } });
  expect(JSON.parse(String(db.prepare("SELECT value FROM setting WHERE key='initiative.reconciled:demo'").get()!.value))).toMatchObject({ closed: [], error: expect.stringContaining('Reconcile verdicts are not valid JSON') });
});

test('the proposer sees the tickets the refresh closed, with the reason', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const old = addTicket(db, 'Push repo');
  refreshClose(db, old, 'done', 'Done: pushed (2026-11-18 09:50)');
  await using peer = await scriptedPeer(() => ({ body: { content: [{ type: 'text', text: '{"tickets":[],"waits":[],"answered":[]}' }] } }));
  await proposeTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } });
  expect(JSON.parse(peer.requests[0]!.messages[0]!.content as string).existing_tickets).toEqual([{ id: `T${old}`, title: 'Push repo', lifecycle: 'done', closed_reason: 'Done: pushed (2026-11-18 09:50)' }]);
});

test('cards of the latest run are marked new when it created them and updated when it changed them, until the next run', () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const repeated = addTicket(db, 'Proposed before, returned again');
  vi.setSystemTime(new Date('2026-11-18T09:05:00Z'));
  const added = addTicket(db, 'Added');
  db.prepare('UPDATE ticket SET created_at=? WHERE id=?').run('2026-11-18T09:05:00.000000Z', added);
  const changed = addTicket(db, 'Changed');
  const plain = addTicket(db, 'Plain');
  db.prepare("INSERT INTO setting(key,value,updated_at) VALUES ('initiative.proposed:demo',?,'x'),('initiative.reconciled:demo',?,'x')")
    .run(JSON.stringify({ at: '2026-11-18T09:04:00.000000Z', tickets: [added, repeated], waits: [], answered: [] }), JSON.stringify({ closed: [], reworded: [changed], waits: [], answered: [], dropped: 0 }));
  const cards = Object.values(readState(db, cfg).initiatives.demo!).flat();
  expect(Object.fromEntries(cards.map((card) => [card.id, card.fresh]))).toEqual({ [repeated]: null, [added]: 'new', [changed]: 'updated', [plain]: null });
});

test('reconcile leaves a ticket Antonio touched while the call ran, and never lists one he started', async () => {
  const { cfg } = fixture();
  using db = openDb(cfg.db.path);
  const touched = addTicket(db, 'Touched during the call');
  const started = addTicket(db, 'Started');
  db.prepare("UPDATE ticket SET lifecycle='active',approved_at=? WHERE id=?").run(AT, started);
  const verdicts = [{ ticket: `T${touched}`, verdict: 'obsolete', reason: 'x', src: ['L1'] }, { ticket: `T${started}`, verdict: 'obsolete', reason: 'x', src: ['L1'] }];
  await using peer = await scriptedPeer(() => {
    db.prepare("UPDATE ticket SET last_activity_at='2026-11-18T09:30:00.000000Z' WHERE id=?").run(touched);
    return { body: { content: [{ type: 'text', text: JSON.stringify({ verdicts }) }] } };
  });
  expect(await reconcileTickets(cfg, db, 'demo', { providers: { first: provider(peer.baseURL) } })).toEqual({ closed: [], reworded: [], waits: [], answered: [], dropped: 2 });
  expect(JSON.parse(peer.requests[0]!.messages[0]!.content as string).tickets.map((item: { id: string }) => item.id)).toEqual([`T${touched}`]);
  expect(db.prepare('SELECT lifecycle FROM ticket WHERE id IN (?,?) ORDER BY id').all(touched, started)).toEqual([{ lifecycle: 'proposed' }, { lifecycle: 'active' }]);
});
