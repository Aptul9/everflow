import { mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { answerClientChats, ANSWER_ROUNDS, ClientChats } from '../src/core/client-chat.ts';
import { loadConfig } from '../src/core/config.ts';
import { openDb, prepareStart } from '../src/core/db.ts';
import { explainerInputs } from '../src/core/explainer.ts';
import { refreshInitiatives, relatedNotes, summarize } from '../src/core/initiatives.ts';
import { assess } from '../src/core/kb-agent.ts';
import { NotesAway, notesOf } from '../src/core/notes.ts';
import { connectFor } from '../src/core/opencode.ts';
import { createTicket } from '../src/core/tickets.ts';
import { context, decision, kbFixture, provider, scriptedPeer as scriptedModel, text, tools, use } from './kb-support.ts';
import { scriptedPeer } from './opencode-support.ts';
import { scratch } from './support.ts';

const NODE = '0123456789ab', VAULT = '/home/me/Vault';
type Peer = Awaited<ReturnType<typeof scriptedPeer>>;

afterEach(() => { vi.useRealTimers(); });

// The file routes of OpenChamber on a paired machine whose disk is disk: the folder in the header beats the one in the
// query, a path has to be inside it, and stat gives the real path
function files(peer: Peer, disk: string) {
  const state = { off: false, status: 0, asked: [] as { route: string; workspace: string; path: string | null }[] };
  const strip = (value: string) => value.replace(`/nodes/${NODE}`, '') || '/';
  const here = (path: string) => join(disk, path);
  const walk = (folder: string): string[] => readdirSync(here(folder), { withFileTypes: true }).flatMap((entry) => {
    const path = posix.join(folder, entry.name);
    return entry.isDirectory() ? walk(path) : entry.isFile() ? [path] : [];
  });
  const other = peer.state.hook;
  peer.state.hook = (call, response, request) => {
    const route = /^\/api\/fs\/(.+)$/.exec(call.url.pathname)?.[1];
    if (!route) return other?.(call, response, request) ?? false;
    if (state.off) { peer.json(response, { error: 'The machine did not answer', code: 'node_unreachable' }, 503); return true; }
    if (state.status) { peer.json(response, { error: 'no' }, state.status); return true; }
    const query = call.url.searchParams, header = request.headers['x-opencode-directory'];
    const workspace = strip(String(header ?? query.get('directory')));
    const path = query.get('path') === null ? null : strip(query.get('path')!);
    state.asked.push({ route, workspace, path });
    try { if (!statSync(here(workspace)).isDirectory()) throw new Error(); } catch { peer.json(response, { error: 'Directory not found' }, 400); return true; }
    const limit = Number(query.get('limit'));
    if (route === 'find-in-files') {
      const word = query.get('query')!, found = walk(workspace).flatMap((file) => readFileSync(here(file), 'utf8').split('\n').flatMap((line, at) =>
        line.toLowerCase().includes(word) ? [{ path: file, relativePath: posix.relative(workspace, file), line: at + 1, column: 1, text: line.slice(0, 200), ranges: [], cutStart: false }] : []));
      peer.json(response, { matches: found.slice(0, limit), stopped: found.length > limit ? 'limit' : null });
    } else if (route === 'search') {
      const word = query.get('query')!;
      peer.json(response, { files: walk(workspace).map((file) => posix.relative(workspace, file)).filter((file) => file.toLowerCase().includes(word.toLowerCase())).slice(0, limit).map((relativePath) => ({ relativePath })) });
    } else if (path === null || route !== 'list' && !path.startsWith(`${workspace}/`)) peer.json(response, { error: 'Path is outside of active workspace' }, 400);
    else {
      try {
        if (route === 'list') peer.json(response, { path, entries: readdirSync(here(path)).map((name) => ({ name })) });
        else if (route === 'stat') {
          const real = realpathSync(here(path));
          peer.json(response, { path: `/${real.slice(realpathSync(disk).length + 1).replaceAll('\\', '/')}`, isFile: true, mtimeMs: statSync(real).mtimeMs });
        } else { const body = readFileSync(here(path)); response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); response.end(body); }
      } catch { peer.json(response, { error: 'File not found' }, 404); }
    }
    return true;
  };
  return state;
}

const LOG = '## Goal\nMove the firewall.\n\n## Log\n- 2026-11-18 09:50 - SENT Bob: rules for Milan, see [[people]] and [[keys]].\n';

// acme's notes are on "far", with a secret, a link out and another client's folder beside the vault; the vault here has its own
async function fixture() {
  const peer = await scriptedPeer(), kb = kbFixture(), { cfg } = kb, disk = join(kb.root, 'far');
  const put = (path: string, body: string) => { mkdirSync(dirname(join(disk, path)), { recursive: true }); writeFileSync(join(disk, path), body); };
  put(`${VAULT}/01_Projects/acme/firewall.md`, '# Firewall\nThe firewall change.\n\nIt is for the Milan site.\n');
  put(`${VAULT}/01_Projects/acme/plan.md`, LOG);
  put(`${VAULT}/02_Areas/people.md`, '# People\nBob leads Milan.\n');
  put(`${VAULT}/02_Areas/milan-site.md`, 'Two firewall pairs.\n');
  put(`${VAULT}/02_Areas/_secrets/keys.md`, 'firewall milan hunter2\n');
  put(`${VAULT}/99_Inbox/script.sh`, 'firewall milan\n');
  put('/home/me/other-client/notes.md', 'firewall milan of somebody else\n');
  cfg.opencode.url = peer.url;
  cfg.machines = { far: { node: NODE, vault: VAULT } };
  cfg.clients.acme = { ...cfg.clients.acme!, machine: 'far', directory: `/nodes/${NODE}/home/me/acme` };
  cfg.initiatives = { plan: { title: 'Firewall move', client: 'acme', note: '01_Projects/acme/plan.md' } };
  return { ...kb, peer, disk, put, machine: files(peer, disk), async [Symbol.asyncDispose]() { await peer[Symbol.asyncDispose](); } };
}

describe('the notes on a machine', () => {
  it('a search finds the notes holding every word, on any line or in the path, and never a secret, a script or another folder', async () => {
    await using f = await fixture();
    const notes = notesOf(f.cfg, 'acme');
    const hits = await notes.search('Firewall MILAN');
    expect(hits.map((hit) => hit.path)).toEqual(['01_Projects/acme/firewall.md', '01_Projects/acme/plan.md', '02_Areas/milan-site.md']);
    expect(hits[0]).toMatchObject({ title: 'firewall', line: 1, snippet: '# Firewall' });
    expect(await notes.search('hunter2')).toEqual([]);
    expect(await notes.search('firewall', 1)).toHaveLength(1);
    // The folder of every request is the vault itself: named in a header it would have been the whole disk
    expect(new Set(f.machine.asked.map((call) => call.workspace))).toEqual(new Set([VAULT]));
  });

  it('a word on too many lines ranks notes and rules none out', async () => {
    await using f = await fixture();
    for (let n = 0; n < 6; n++) f.put(`${VAULT}/00_Bulk/n${n}.md`, 'milan\n'.repeat(100));
    expect((await notesOf(f.cfg, 'acme').search('firewall milan')).map((hit) => hit.path)).toContain('01_Projects/acme/firewall.md');
    expect((await notesOf(f.cfg, 'acme').search('milan', 50)).length).toBeGreaterThan(0);
  });

  it('a read gives the note up to its cap and refuses every path that leaves the vault', async () => {
    await using f = await fixture();
    f.put(`${VAULT}/02_Areas/long.md`, `# Lungo\n${'è'.repeat(20_000)}`);
    const notes = notesOf(f.cfg, 'acme');
    expect(await notes.read('01_Projects/acme/firewall.md')).toMatchObject({ title: 'Firewall', truncated: false });
    const long = await notes.read('02_Areas/long.md', 1_000);
    expect(long.truncated).toBe(true);
    expect(Buffer.byteLength(long.text)).toBeLessThanOrEqual(1_000);
    expect(long.text).not.toContain('\ufffd');
    const asked = f.machine.asked.length;
    for (const path of ['../other-client/notes.md', '/etc/passwd.md', '02_Areas/_secrets/keys.md', '99_Inbox/script.sh', 'C:/x.md', '%2e%2e/x.md']) await expect(notes.read(path), path).rejects.toThrow(/Unsafe/);
    expect(f.machine.asked).toHaveLength(asked);
    await expect(notes.read('02_Areas/missing.md')).rejects.toThrow(/missing/);
    expect(notes.away).toBeNull();
  });

  it('a link inside the vault is refused by the real path it leads to', async () => {
    await using f = await fixture();
    // A junction needs no rights on Windows, where a file link does
    symlinkSync(join(f.disk, VAULT, '02_Areas/_secrets'), join(f.disk, VAULT, '02_Areas/open'), 'junction');
    await expect(notesOf(f.cfg, 'acme').read('02_Areas/open/keys.md')).rejects.toThrow(/links/);
  });

  it('a client on a machine never reads the vault here, and the others never read a machine', async () => {
    await using f = await fixture();
    expect(await notesOf(f.cfg, 'acme').search('marker-417')).toEqual([]);
    expect((await notesOf(f.cfg, null).search('marker-417')).map((hit) => hit.path)).toEqual(['02_Areas/workflows/deploy.md']);
    f.cfg.machines.far!.vault = undefined;
    await expect(notesOf(f.cfg, 'acme').search('marker-417')).rejects.toThrow(/No knowledge base/);
  });

  it('a machine that is off is asked once, and a wrong folder says so', async () => {
    await using f = await fixture();
    f.machine.off = true;
    const notes = notesOf(f.cfg, 'acme');
    await expect(notes.read('02_Areas/people.md')).rejects.toBeInstanceOf(NotesAway);
    const calls = f.peer.calls.length;
    await expect(notes.search('milan')).rejects.toThrow(/far could not be read: the machine does not answer/);
    expect(f.peer.calls).toHaveLength(calls);
    f.machine.off = false;
    f.cfg.machines.far!.vault = '/home/me/Nowhere';
    await expect(notesOf(f.cfg, 'acme').search('milan')).rejects.toThrow('no folder /home/me/Nowhere there');
  });
});

describe('triage', () => {
  const NOTE = '01_Projects/acme/firewall.md';

  it('searches and reads the KB of the client the messages came from, with that machine\'s layout', async () => {
    await using f = await fixture();
    f.cfg.vault.guide = 'Layout here';
    f.cfg.machines.far!.guide = 'Layout there';
    await using model = await scriptedModel((_request, index) => ({ body: index === 0 ? tools(use('s', 'vault_search', { query: 'firewall milan' })) : index === 1
      ? tools(use('r', 'vault_read', { path: NOTE })) : text(JSON.stringify(decision({ kb_notes: [NOTE] }))) }));
    expect(await assess(f.cfg, context(), [], 'new', undefined, { providers: { first: provider(model.baseURL) } })).toMatchObject({ kb_notes: [NOTE], summary: 'Deployment needs review' });
    expect(JSON.stringify(model.requests[2]!.messages.at(-1))).toContain('It is for the Milan site');
    expect(JSON.stringify(model.requests)).not.toMatch(/hunter2|somebody else/);
    expect(model.requests[0]!.system).toContain('Layout there');
    expect(model.requests[0]!.system).not.toContain('Layout here');
    expect(model.requests[0]!.tools.map((tool) => tool.name)).toEqual(['vault_search', 'vault_read']);
    // The machine was asked for reads of files only
    expect(new Set(f.peer.calls.map((call) => `${call.method} ${call.url.pathname}`))).toEqual(new Set(['GET /api/fs/find-in-files', 'GET /api/fs/search', 'GET /api/fs/stat', 'GET /api/fs/read']));
  });

  it('proposes the ticket without the KB while the machine is off, and says so on it', async () => {
    await using f = await fixture();
    f.machine.off = true;
    await using model = await scriptedModel((_request, index) => ({ body: index === 0 ? tools(use('s')) : text() }));
    expect(await assess(f.cfg, context(), [], 'new', undefined, { providers: { first: provider(model.baseURL) } }))
      .toMatchObject({ action: 'new', summary: 'Deployment needs review KB not checked: far could not be read.' });
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain('Decide without the knowledge base');
  });

  it('of an unknown sender reads the vault here only, and its paths do not follow the ticket to a machine', async () => {
    await using f = await fixture();
    const local = '02_Areas/workflows/deploy.md';
    await using model = await scriptedModel((_request, index) => ({ body: index === 0 ? tools(use('s')) : text(JSON.stringify(decision({ kb_notes: [local] }))) }));
    const result = await assess(f.cfg, { ...context(), inferred_clients: [] }, [], 'new', undefined, { providers: { first: provider(model.baseURL) } });
    expect(result).toMatchObject({ client: 'acme', kb_notes: [] });
    expect(JSON.stringify(model.requests[1]!.messages.at(-1))).toContain(local);
    expect(f.machine.asked).toEqual([]);
  });
});

describe('the Overview', () => {
  const AT = '2026-11-18T09:00:00Z';
  const freeze = () => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(AT)); };

  it('sums up and explains an initiative from the notes on its client\'s machine', async () => {
    freeze();
    await using f = await fixture();
    for (const day of ['25', '26', '27']) f.put(`${VAULT}/02_Areas/m-2026-11-${day}.md`, `meeting ${day}`);
    f.cfg.initiatives.plan = { ...f.cfg.initiatives.plan!, related: ['02_Areas/missing.md'], recent: { glob: '02_Areas/m-*.md', count: 2 } };
    using db = openDb(f.cfg.db.path);
    await using model = await scriptedModel(() => ({ body: text(JSON.stringify({ state: 'moving', headline: 'Rules sent', now: [{ text: 'Rules sent to Bob', src: ['L1'] }] })) }));
    expect(await summarize(f.cfg, db, 'plan', { providers: { first: provider(model.baseURL) } })).toMatchObject({ headline: 'Rules sent', entries: 1 });
    expect((await relatedNotes(f.cfg, 'plan')).map((note) => note.path)).toEqual(['02_Areas/m-2026-11-27.md', '02_Areas/m-2026-11-26.md']);
    const input = await explainerInputs(f.cfg, db, 'plan');
    expect(input.notes.map((note) => note.path)).toEqual(['02_Areas/people.md']);
    expect(JSON.stringify(input)).not.toContain('hunter2');
  });

  it('keeps the last summary when the machine is off, also when only a related note is lost', async () => {
    freeze();
    await using f = await fixture();
    f.cfg.overview.propose_tickets = false;
    using db = openDb(f.cfg.db.path);
    await using model = await scriptedModel(() => ({ body: text(JSON.stringify({ state: 'moving', headline: 'Rules sent', now: [{ text: 'Rules sent to Bob', src: ['L1'] }] })) }));
    const options = { providers: { first: provider(model.baseURL) } };
    const saved = () => JSON.parse(String(db.prepare("SELECT value FROM setting WHERE key='initiative:plan'").get()!.value));
    await refreshInitiatives(f.cfg, db, options);
    f.machine.off = true;
    await refreshInitiatives(f.cfg, db, options);
    expect(saved()).toMatchObject({ summary: { headline: 'Rules sent' }, error: 'The notes on far could not be read: the machine does not answer' });
    f.machine.off = false;
    f.cfg.initiatives.plan!.related = ['02_Areas/people.md'];
    const route = f.peer.state.hook!;
    f.peer.state.hook = (call, response, request) => call.url.searchParams.get('path')?.endsWith('people.md') ? (f.peer.json(response, {}, 503), true) : route(call, response, request);
    await expect(summarize(f.cfg, db, 'plan', options)).rejects.toBeInstanceOf(NotesAway);
  });

  async function overview() {
    freeze();
    const f = await fixture();
    const db = openDb(f.cfg.db.path);
    prepareStart(db);
    f.cfg.chats.enabled = true;
    const chats = new ClientChats(f.cfg, { open: async (session) => session, peer: () => connectFor(f.cfg, db), now: () => new Date() });
    const pass = () => answerClientChats(f.cfg, db, { peer: () => connectFor(f.cfg, db) });
    // A turn Antonio starts in the chat, and the reply it ends with
    let turns = 0;
    const turn = async (said: string, reply: string) => { const id = `msg_own${++turns}`; await connectFor(f.cfg, db).prompt('ses_1', id, said); f.peer.finish('ses_1', id, reply, 'succeeded', undefined, Date.now() + turns * 1_000); };
    const answers = () => f.peer.calls.filter((call) => call.method === 'POST' && call.url.pathname.endsWith('/prompt') && String(call.body.text).startsWith('Everflow answers')).map((call) => ({ id: String(call.body.id), text: String(call.body.text) }));
    return { ...f, db, chats, pass, turn, answers, async [Symbol.asyncDispose]() { db.close(); await f.peer[Symbol.asyncDispose](); } };
  }

  it('opens the client\'s chat on its machine and answers the commands it writes, once, for its own client', async () => {
    await using f = await overview();
    const own = createTicket(f.db, f.cfg, { client: 'acme', title: 'Ask Bob', origin: 'ai' });
    f.cfg.clients.other = { accounts: [], domains: [], keywords: [] };
    const foreign = createTicket(f.db, f.cfg, { client: 'other', title: 'Foreign secret' });
    await f.chats.open('acme');
    expect(f.peer.sessions.get('ses_1')!.location.directory).toBe(`/nodes/${NODE}/home/me/acme`);
    const brief = String(f.peer.calls.find((call) => call.url.pathname.endsWith('/synthetic'))!.body.text);
    expect(brief).toContain(`Note: ${VAULT}/01_Projects/acme/plan.md`);
    expect(brief).toContain('```everflow');
    expect(brief).not.toMatch(/cli\.js|--artifact/);
    await f.pass();
    expect(f.answers()).toEqual([]);

    await f.turn('What is open?', '```everflow\nticket list\nticket list --client other\nmessages search --query \'x\'\n```');
    await f.pass();
    await f.pass();
    expect(f.answers()).toHaveLength(1);
    expect(f.answers()[0]!.text).toContain('Ask Bob');
    expect(f.answers()[0]!.text).toContain('This chat belongs to acme');
    expect(f.answers()[0]!.text).toContain('messages search is not a command of this chat');
    expect(f.answers()[0]!.text).not.toContain('Foreign secret');

    await f.turn('Yes, drop it', `\`\`\`everflow\nticket dismiss ${own} --reason 'Not needed'\nticket dismiss ${foreign} --reason 'x'\n\`\`\``);
    await f.pass();
    expect(f.db.prepare('SELECT id,lifecycle FROM ticket ORDER BY id').all()).toEqual([{ id: own, lifecycle: 'dismissed' }, { id: foreign, lifecycle: 'proposed' }]);
    expect(f.answers()[1]!.text).toContain('"lifecycle":"dismissed"');
  });

  it('sends an answer whose delivery failed again without running the commands twice', async () => {
    await using f = await overview();
    const own = createTicket(f.db, f.cfg, { client: 'acme', title: 'Ask Bob', origin: 'ai' });
    await f.chats.open('acme');
    await f.turn('Drop it', `\`\`\`everflow\nticket dismiss ${own} --reason 'Not needed'\n\`\`\``);
    f.peer.state.losePrompt = true;
    await expect(f.pass()).rejects.toThrow();
    // A chat out of reach is left alone for a minute
    await f.pass();
    expect(f.answers()).toHaveLength(1);
    vi.setSystemTime(new Date(Date.parse(AT) + 61_000));
    await f.pass();
    expect(new Set(f.answers().map((answer) => answer.id)).size).toBe(1);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM timeline WHERE ticket=? AND actor='overview chat'").get(own)!.n).toBe(1);
  });

  it('stops answering a chat that only asks, and none of its answers counts as Antonio\'s words the next day', async () => {
    await using f = await overview();
    await f.chats.open('acme');
    await f.turn('My own words', '```everflow\nticket list\n```');
    for (let round = 0; round < ANSWER_ROUNDS + 3; round++) {
      await f.pass();
      const last = f.answers().at(-1)!;
      if (f.peer.admissions.has(last.id)) f.peer.finish('ses_1', last.id, '```everflow\nticket list\n```', 'succeeded', undefined, Date.now() + 10_000 + round * 1_000);
    }
    expect(f.answers()).toHaveLength(ANSWER_ROUNDS + 1);
    expect(f.answers().at(-1)!.text).toContain('No more commands in a row');
    vi.setSystemTime(new Date('2026-11-19T09:00:00Z'));
    await f.chats.open('acme');
    const second = String(f.peer.calls.filter((call) => call.url.pathname.endsWith('/synthetic')).at(-1)!.body.text);
    expect(second).toContain('- My own words');
    expect(second).not.toContain('Everflow answers');
    expect(f.peer.sessions.get('ses_1')!.time.archived).toBeDefined();
    // Yesterday's chat is still named on its machine
    const archive = f.peer.calls.findLast((call) => call.method === 'PATCH');
    expect(archive?.url.pathname).toBe('/api/session/ses_1');
  });
});

describe('the config', () => {
  const load = (body: string) => { const place = scratch(); writeFileSync(place.config, `[db]\npath = "x.db"\n${body}`); return loadConfig(place.config); };
  const base = (vault: string) => `[machines.far]\nnode = "${NODE}"\n${vault}[clients.a]\nmachine = "far"\ndirectory = "/a"\n`;
  const initiative = '[initiatives.x]\ntitle = "X"\nclient = "a"\nnote = "01_Projects/x.md"\n';

  it('takes an absolute vault on the machine and needs one for an initiative of its client', () => {
    expect(load(base('vault = "/v"\nguide = "g"\n') + initiative).machines.far).toMatchObject({ vault: '/v', guide: 'g' });
    expect(() => load(base('') + initiative)).toThrow(/set \[machines\.far\] vault/);
    for (const vault of ['Vault', '~/Vault', '/home/../etc']) expect(() => load(base(`vault = "${vault}"\n`)), vault).toThrow(/absolute/);
  });
});
