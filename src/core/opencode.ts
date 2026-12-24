import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { OpenCode } from '@opencode/client';
import type { SessionMessageInfo, SessionStructuredError } from '@opencode/client';
import { z } from 'zod';
import type { Config } from './config.ts';
import { chatDirectories, clientMachine, remoteNode } from './policy.ts';

interface AuthOptions {
  url: string;
  password: string;
  openchamber: boolean;
  timeoutMs: number;
  fetch?: typeof globalThis.fetch;
  // The machine a session is on, null for this one. OpenChamber finds it by the session id alone, but forgets it when the
  // machine is unpaired and then answers 404, as for a deleted chat: named, an absent machine is a 503
  nodeOf?: ((session: string) => string | null) | undefined;
}

function endpoint(value: string): URL {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('OpenCode requires an HTTP origin without URL credentials, query or fragment');
  }
  return url;
}

function directoryKey(value: string): string {
  if (remoteNode(value)) return /^\/nodes\/[0-9a-f]{12}\/[A-Za-z]:/.test(value) ? value.replace(/\/+$/, '').toLowerCase() : value.replace(/\/+$/, '');
  const path = resolve(value);
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function httpError(status: number, fresh = false, headers?: Headers): Error {
  return Object.assign(new Error(`OpenCode HTTP ${status}`), { status, fresh_sign_in: fresh,
    ...(headers?.has('retry-after') ? { retry_after: headers.get('retry-after') } : {}) });
}

export function authenticatedFetch(options: AuthOptions): typeof globalThis.fetch {
  const origin = endpoint(options.url).origin;
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0) throw new RangeError('OpenCode timeout must be positive milliseconds');
  const fetch = options.fetch ?? globalThis.fetch;
  let cookie = '';
  let signingIn: Promise<void> | undefined;
  const signIn = (signal: AbortSignal) => {
    signingIn ??= (async () => {
      const response = await fetch(`${origin}/auth/session`, { method: 'POST', redirect: 'error', signal,
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: options.password }) });
      if (!response.ok) { await response.body?.cancel(); throw httpError(response.status, true); }
      cookie = response.headers.getSetCookie().map((value) => value.split(';', 1)[0]).filter(Boolean).join('; ');
      await response.body?.cancel();
      if (!cookie) throw httpError(401, true);
    })().finally(() => { signingIn = undefined; });
    return signingIn;
  };
  return async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== origin) throw new TypeError('OpenCode credential origin mismatch');
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(options.timeoutMs)]);
    signal.throwIfAborted();
    if (options.openchamber && !cookie) await signIn(signal);
    const target = new URL(request.url), session = /^\/api\/session\/(?!active$)([^/]+)/.exec(target.pathname)?.[1];
    // OpenChamber never looks for the machine in a body: a create that names it only there opens the chat on this machine
    const folder = request.method === 'POST' && target.pathname === '/api/session'
      ? ((await request.clone().json()) as { location?: { directory?: string } }).location?.directory : target.searchParams.get('directory');
    const node = session ? options.nodeOf?.(decodeURIComponent(session)) ?? null : remoteNode(folder ?? '');
    // The header beats the query: on a file request it would widen the folder in the query to that machine's whole disk
    const named = node !== null && !target.pathname.startsWith('/api/fs/');
    for (let attempt = 0; attempt < 2; attempt++) {
      const headers = new Headers(request.headers);
      headers.delete('cookie');
      headers.delete('authorization');
      if (named) headers.set('x-opencode-directory', `/nodes/${node}/`);
      if (options.openchamber) headers.set('cookie', cookie);
      else if (options.password) headers.set('authorization', `Basic ${Buffer.from(`opencode:${options.password}`).toString('base64')}`);
      const response = await fetch(request.clone(), { headers, redirect: 'error', signal });
      if (response.status === 401 && options.openchamber && attempt === 0) {
        await response.body?.cancel();
        cookie = '';
        await signIn(signal);
        continue;
      }
      if (!response.ok) {
        if (node && response.status === 404 && (await response.text()).includes('node_not_found')) {
          throw Object.assign(new Error(`OpenChamber is not paired with machine ${node}`), { status: 503 });
        }
        await response.body?.cancel().catch(() => {});
        const error = httpError(response.status, response.status === 401 && (options.openchamber || !!options.password), response.headers);
        if (response.status === 404 && session) Object.assign(error, { resource: 'session' });
        throw error;
      }
      return response;
    }
    throw httpError(401, true);
  };
}

export interface TransportOptions {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
  password?: string;
  settingsPath?: string;
  readSettings?: (path: string) => unknown;
  nodeOf?: (session: string) => string | null;
}

// The reads of files Everflow asks OpenChamber for. path is relative to the folder of the request, which OpenChamber stays inside
export type FileQuery = { route: 'find-in-files' | 'search'; query: string; limit: number } | { route: 'stat' | 'read' | 'list'; path: string };

export interface TurnDetail {
  state: 'absent' | 'waiting' | 'running' | 'terminal';
  prompt_id: string;
  prompt_at: number | null;
  text: string;
  outcome: 'succeeded' | 'failed' | 'interrupted' | null;
  error: SessionStructuredError | null;
  assistant_id: string | null;
  completed_at: number | null;
  // Running turn whose latest step is a question to Antonio: it waits on him, not on the model
  asking?: boolean;
}

function interval(messages: readonly SessionMessageInfo[], target?: string): TurnDetail | null {
  let texts: string[] = [];
  let outcome: TurnDetail['outcome'] = null;
  let error: SessionStructuredError | null = null;
  let assistant: string | null = null;
  let lastAssistant: string | null = null;
  let latestWorkAt: number | null = null;
  let completed: number | null = null;
  let idle: number | null = null;
  let supersededAt: number | null = null;
  let asking = false;
  for (const message of messages) {
    if (message.type === 'user') {
      if (outcome === 'succeeded' && lastAssistant !== assistant) outcome = null;
      // A later input the session already worked on ends the target turn even though it never went idle (a steer in the chat)
      if (target === message.id && outcome === null && supersededAt !== null) {
        return { state: 'terminal', prompt_id: message.id, prompt_at: message.time.created, text: '', outcome: 'interrupted',
          error: { type: 'session.superseded', message: 'A later input took over the session before this turn finished' },
          assistant_id: lastAssistant, completed_at: supersededAt };
      }
      if (target === message.id || target === undefined && outcome === 'succeeded' && assistant !== null) {
        return { state: outcome === null ? 'running' : 'terminal', prompt_id: message.id, prompt_at: message.time.created, text: texts.reverse().join('\n'),
          outcome, error, assistant_id: outcome === 'failed' || outcome === 'interrupted' ? lastAssistant ?? assistant : assistant,
          completed_at: outcome === null ? null : outcome === 'succeeded' ? completed ?? idle : idle ?? completed,
          ...(outcome === null && asking ? { asking: true } : {}) };
      }
      supersededAt = lastAssistant !== null || idle !== null ? message.time.created : null;
      texts = []; outcome = null; error = null; assistant = null; lastAssistant = null; latestWorkAt = null; completed = null; idle = null; asking = false;
    } else if (message.type === 'idle' && outcome === null && (latestWorkAt === null || message.time.created >= latestWorkAt)) {
      outcome = message.outcome;
      error = message.error ?? null;
      idle = message.time.created;
    } else if (message.type === 'assistant') {
      if (lastAssistant === null) asking = message.content.some((part) => part.type === 'tool' && part.name === 'question' && part.state.status === 'running');
      lastAssistant ??= message.id;
      latestWorkAt = Math.max(latestWorkAt ?? 0, message.time.created, message.time.streamed ?? 0, message.time.completed ?? 0);
      if (idle !== null && latestWorkAt > idle) { outcome = null; idle = null; error = null; }
      error ??= message.error ?? null;
      if (!Number.isFinite(message.time.completed)) continue;
      if (assistant === null) {
        assistant = message.id;
        completed = message.time.completed!;
      }
      texts.push(message.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n'));
    }
  }
  return null;
}

// server.connected always arrives first on its own
export const SESSION_EVENTS = ['session.status', 'session.idle', 'session.execution.started', 'session.execution.succeeded',
  'session.execution.failed', 'session.execution.interrupted', 'session.renamed', 'form.created', 'form.replied', 'form.cancelled',
  'permission.asked', 'permission.replied'] as const;

// Something a chat waits on Antonio for: its question, a permission request or an OpenChamber page waiting on his choice
export interface Wait { id: string; text: string }

const firstText = (...values: unknown[]) => values.find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim() ?? '';

// The question tool's box in OpenChamber is a form: its header and the first question, as OpenChamber's own notification reads it
export function formQuestion(form: { id: string; title?: unknown; fields?: unknown }): Wait {
  const first = (Array.isArray(form.fields) ? form.fields[0] : null) as { title?: unknown; description?: unknown } | null;
  return { id: form.id, text: firstText(first?.description, first?.title, form.title) };
}

export function permissionWait(request: { id: string; action?: unknown; resources?: unknown; message?: unknown }): Wait {
  const resources = Array.isArray(request.resources) ? request.resources.filter((value) => typeof value === 'string').join(', ') : '';
  return { id: request.id, text: firstText(request.message, `Permission: ${firstText(request.action)} ${resources}`) };
}

// The JSON a ticket keeps for what its chat waits on: the same wait keeps its stored value, none clears it
export function askingValue(current: string | null | undefined, wait: Wait | undefined): string | null {
  if (!wait) return null;
  return current && (JSON.parse(current) as { id?: unknown }).id === wait.id ? current : JSON.stringify(wait);
}

type Pending = Record<string, { forms?: unknown[]; permissions?: unknown[]; pages?: unknown[] }>;

const settingsSchema = z.looseObject({ desktopLocalPort: z.number().int().min(1).max(65535), desktopUiPassword: z.string().default('') });

function settingsError(read: boolean): Error {
  return Object.assign(new Error(read ? 'OpenChamber settings could not be read (OC_SETTINGS_READ)' : 'OpenChamber settings are invalid (OC_SETTINGS_INVALID)'),
    { status: 400, type: read ? 'opencode.settings-read' : 'opencode.settings-invalid', code: read ? 'OC_SETTINGS_READ' : 'OC_SETTINGS_INVALID' });
}

function loadSettings(options: TransportOptions) {
  let input: unknown;
  try {
    const path = options.settingsPath ?? join(homedir(), '.config', 'openchamber', 'settings.json');
    input = options.readSettings ? options.readSettings(path) : readFileSync(path, 'utf8');
  } catch { throw settingsError(true); }
  try {
    return settingsSchema.parse(options.readSettings ? input : JSON.parse(input as string));
  } catch { throw settingsError(false); }
}

// Constructing the client starts no service, opens no connection and subscribes to no events.
export function connect(cfg: Config, options: TransportOptions = {}) {
  let url = cfg.opencode.url;
  let password = options.password ?? process.env.EVERFLOW_OPENCODE_PASSWORD ?? '';
  const openchamber = !url;
  if (openchamber && cfg.opencode.openchamber_port) {
    url = `http://127.0.0.1:${cfg.opencode.openchamber_port}`;
    password = options.password ?? process.env.OPENCHAMBER_UI_PASSWORD ?? '';
  } else if (openchamber) {
    const settings = loadSettings(options);
    url = `http://127.0.0.1:${settings.desktopLocalPort}`;
    password = settings.desktopUiPassword;
  }
  const base = endpoint(url).href.replace(/\/$/, '');
  const fetcher = authenticatedFetch({ url, password, openchamber, nodeOf: options.nodeOf, timeoutMs: options.timeoutMs ?? 30_000, ...(options.fetch ? { fetch: options.fetch } : {}) });
  const client = OpenCode.make({ baseUrl: base, fetch: fetcher });
  const request = (signal?: AbortSignal) => signal ? { signal } : {};
  // The sessions running a turn: OpenChamber answers for one machine at a time, this one without a folder
  const active = async (session: string, signal?: AbortSignal): Promise<Record<string, { type?: string }>> => {
    const node = options.nodeOf?.(session);
    if (!node) return client.session.active(request(signal));
    const response = await fetcher(`${base}/api/session/active?${new URLSearchParams({ directory: `/nodes/${node}/` })}`, request(signal));
    return ((await response.json()) as { data?: Record<string, { type?: string }> }).data ?? {};
  };
  // Newest first; enough ends the walk at the first page that settles what the caller reads
  const history = async (session: string, signal?: AbortSignal, enough?: (messages: SessionMessageInfo[]) => boolean) => {
    const messages: SessionMessageInfo[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.message.list({ sessionID: session, limit: 50, ...(cursor ? { cursor } : { order: 'desc' }) }, request(signal));
      messages.push(...page.data);
      if (enough?.(messages)) break;
      cursor = page.cursor.next ?? undefined;
      if (cursor && cursors.has(cursor)) throw new TypeError('OpenCode repeated a message cursor');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return messages;
  };
  // interval() stops at the turn it reports, so older pages cannot change its answer
  const report = async (session: string, target: string | undefined, signal?: AbortSignal) => {
    let found: TurnDetail | null = null;
    await history(session, signal, (messages) => (found = interval(messages, target)) !== null);
    return found as TurnDetail | null;
  };
  // The one session in these folders whose everflow tag has this store and this ticket or call, archived ones included
  const tagged = async (directories: string[], store: string, field: 'ticket' | 'call' | 'lead', value: string | number, signal?: AbortSignal) => {
    const matches = new Set<string>();
    for (const directory of directories) for (const archived of [false, true]) {
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.session.list({ directory, archived, limit: 100,
          ...(cursor ? { cursor } : { order: 'desc' }) }, request(signal));
        for (const session of page.data) {
          const tag = session.metadata?.everflow;
          if (tag && typeof tag === 'object' && !Array.isArray(tag) && tag.store_id === store && tag[field] === value
            && directoryKey(session.location.directory) === directoryKey(directory)) matches.add(session.id);
        }
        cursor = page.cursor.next ?? undefined;
        if (cursor && cursors.has(cursor)) throw new TypeError('OpenCode repeated a session cursor');
        if (cursor) cursors.add(cursor);
      } while (cursor);
    }
    if (matches.size > 1) throw Object.assign(new Error(`Duplicate OpenCode sessions for ${field} ${value}`), { type: 'opencode.duplicate-tag', status: 400 });
    return [...matches][0] ?? null;
  };
  // tag: the session's everflow metadata (store and ticket, or the client of an Overview chat)
  const createSession = async (title: string, tag: Record<string, string | number>, signal?: AbortSignal, choice?: { model: string; effort: string | null },
    directory = cfg.opencode.directory): Promise<{ id: string }> => {
    const selected = choice?.model ?? cfg.opencode.model;
    const [providerID, ...model] = selected.split('/');
    if (selected && (!providerID || !model.join('/'))) throw new TypeError('OpenCode model must be provider/model');
    return client.session.create({ title, location: { directory }, metadata: { everflow: tag },
      ...(selected ? { model: { providerID: providerID!, id: model.join('/'), ...(choice?.effort ? { variant: choice.effort } : {}) } } : {}) }, request(signal));
  };
  // OpenChamber's list of what each session waits on, kept from its own event watch; null on a plain opencode server
  const waits = async (signal?: AbortSignal): Promise<Pending | null> => {
    if (!openchamber) return null;
    const response = await fetcher(`${base}/api/sessions/status`, request(signal));
    return ((await response.json()) as { pending?: Pending }).pending ?? {};
  };
  return {
    file: (folder: string, query: FileQuery, signal?: AbortSignal): Promise<Response> =>
      fetcher(`${base}/api/fs/${query.route}?${new URLSearchParams({ directory: folder,
        ...('path' in query ? { path: `${folder}/${query.path}` } : { query: query.query, limit: String(query.limit), respectGitignore: 'false' }) })}`, request(signal)),
    // choice: the page's model/effort for new chats; without it the config model and the model's default effort
    // directory: the client's project folder, default [opencode] directory
    async create(title: string, store: string, ticket: number, signal?: AbortSignal, choice?: { model: string; effort: string | null },
      directory = cfg.opencode.directory): Promise<{ id: string }> {
      if (!store || !Number.isSafeInteger(ticket) || ticket <= 0) throw new TypeError('A durable store and ticket id are required');
      return createSession(title, { store_id: store, ticket }, signal, choice, directory);
    },
    createSession,
    // Context the session keeps for its next turns without running one now (resume false: no model call)
    async synthetic(session: string, id: string, text: string, description: string, signal?: AbortSignal): Promise<string> {
      const admitted = await client.session.synthetic({ sessionID: session, id, text, description, resume: false }, request(signal));
      if (admitted.id !== id || admitted.sessionID !== session) throw Object.assign(new Error('OpenCode returned a different synthetic identity'), { status: 400 });
      return admitted.id;
    },
    // The text of every message typed in the session, oldest first
    async userTexts(session: string, signal?: AbortSignal): Promise<string[]> {
      return (await history(session, signal)).flatMap((message) => message.type === 'user' ? [{ at: message.time.created, text: message.text }] : [])
        .sort((a, b) => a.at - b.at).map((message) => message.text);
    },
    async models(signal?: AbortSignal) {
      return (await client.model.list({ location: { directory: cfg.opencode.directory }, types: ['chat'] }, request(signal))).data;
    },
    async providers(signal?: AbortSignal) {
      return (await client.provider.list({ location: { directory: cfg.opencode.directory } }, request(signal))).data;
    },
    // Every chat folder of the client's machine: the ticket's client can change between a lost create and its recovery
    async findTicket(store: string, ticket: number, signal?: AbortSignal, owner: string | null = null): Promise<string | null> {
      return tagged(chatDirectories(cfg, owner), store, 'ticket', ticket, signal);
    },
    // The call's chat folder: a create that timed out here may still have opened the session there
    async findCall(store: string, call: string, directory: string, signal?: AbortSignal): Promise<string | null> {
      return tagged([directory], store, 'call', call, signal);
    },
    async findLead(store: string, name: string, directory: string, signal?: AbortSignal): Promise<string | null> {
      return tagged([directory], store, 'lead', name, signal);
    },
    // Ends the turn under way; the session stays and takes its next input
    interrupt: (session: string, signal?: AbortSignal) => client.session.interrupt({ sessionID: session, resume: false }, request(signal)),
    get: (session: string, signal?: AbortSignal) => client.session.get({ sessionID: session }, request(signal)),
    rename: (session: string, title: string, signal?: AbortSignal) => client.session.update({ sessionID: session, title }, request(signal)),
    // The model the session's next provider turn runs on
    switchModel: (session: string, model: { providerID: string; id: string; variant?: string }, signal?: AbortSignal) =>
      client.session.switchModel({ sessionID: session, model }, request(signal)),
    async prompt(session: string, id: string, text: string, signal?: AbortSignal): Promise<string> {
      const admitted = await client.session.prompt({ sessionID: session, id, text, delivery: 'queue' }, request(signal));
      if (admitted.id !== id || admitted.sessionID !== session) throw Object.assign(new Error('OpenCode returned a different prompt identity'), { status: 400 });
      return admitted.id;
    },
    inbox: (session: string, signal?: AbortSignal) => client.session.inbox.list({ sessionID: session }, request(signal)),
    // Drops an input still waiting in the inbox; one the session already took stays in its history
    cancelInput: (session: string, id: string, signal?: AbortSignal) => client.session.inbox.cancel({ sessionID: session, inboxID: id }, request(signal)),
    async turnDetail(session: string, prompt: string, signal?: AbortSignal): Promise<TurnDetail> {
      const detail = await report(session, prompt, signal);
      if (detail) return detail;
      const waiting = (await client.session.inbox.list({ sessionID: session }, request(signal))).find((input) => input.id === prompt);
      return { state: waiting ? 'waiting' : 'absent', prompt_id: prompt, prompt_at: waiting?.time.created ?? null,
        text: '', outcome: null, error: null, assistant_id: null, completed_at: null };
    },
    async latestReport(session: string, signal?: AbortSignal): Promise<TurnDetail | null> {
      return report(session, undefined, signal);
    },
    // Every input the session holds, Everflow's or typed in the chat
    async inputs(session: string, signal?: AbortSignal): Promise<{ id: string; created: number }[]> {
      return (await history(session, signal)).flatMap((message) => message.type === 'user' ? [{ id: message.id, created: message.time.created }] : []);
    },
    async running(session: string, signal?: AbortSignal): Promise<boolean> {
      return (await active(session, signal))[session]?.type === 'running';
    },
    waits,
    // The first thing the session waits on Antonio for: its open questions, read from opencode itself, then permission
    // requests and pages from OpenChamber's list (listed: one read of it for several sessions), or opencode's permission
    // requests without OpenChamber
    async waiting(session: string, signal?: AbortSignal, listed?: Pending | null): Promise<Wait | undefined> {
      const question = (await client.session.form.list({ sessionID: session }, request(signal))).map(formQuestion)[0];
      if (question) return question;
      const pending = listed === undefined ? await waits(signal) : listed;
      if (pending) {
        const own = pending[session];
        const permission = (own?.permissions ?? []).filter((item): item is { id: string } => typeof (item as { id?: unknown })?.id === 'string').map(permissionWait)[0];
        const page = (own?.pages ?? []).filter((item): item is { id: string; title?: unknown } => typeof (item as { id?: unknown })?.id === 'string')
          .map((item) => ({ id: item.id, text: firstText(item.title) }))[0];
        return permission ?? page;
      }
      const directory = (await client.session.get({ sessionID: session }, request(signal))).location.directory;
      return (await client.permission.request.list({ location: { directory } }, request(signal))).data
        .filter((item) => item.sessionID === session).map(permissionWait)[0];
    },
    archive: (session: string, archived = true, signal?: AbortSignal) => client.session.update({ sessionID: session, archived }, request(signal)),
    // Server-sent events; the connection needs a peer made with a timeout longer than the stream should live.
    // onActivity also fires on keepalive frames, so a silent stream can be told apart from a dead one.
    events: (signal: AbortSignal, onActivity: () => void) => client.event.subscribe({ types: [...SESSION_EVENTS], signal, onActivity }),
  };
}

export type Peer = ReturnType<typeof connect>;

// The machine id a chat of this database is on, null for this machine
export function sessionNode(cfg: Config, db: DatabaseSync, session: string): string | null {
  const row = db.prepare('SELECT machine FROM ticket WHERE session_id=?1 UNION ALL SELECT machine FROM lead_session WHERE session_id=?1').get(session);
  if (!row) {
    // An Overview chat, today's or the one it replaced
    const chat = db.prepare(`SELECT json_extract(value,'$.session_id')=?1 AS current,json_extract(value,'$.directory') AS directory,json_extract(value,'$.previous_directory') AS previous
      FROM setting WHERE key GLOB 'overview.chat:*' AND json_valid(value) AND ?1 IN (json_extract(value,'$.session_id'),json_extract(value,'$.previous'))`).get(session);
    if (chat) return remoteNode(String((chat.current ? chat.directory : chat.previous) ?? ''));
  }
  const machine = row ? row.machine as string | null : clientMachine(cfg, db.prepare('SELECT client FROM call_prep WHERE session_id=?').get(session)?.client as string | null | undefined);
  return (machine ? cfg.machines[machine]?.node : undefined) ?? null;
}

/** connect for the chats this database knows, each addressed on the machine it was opened on. */
export function connectFor(cfg: Config, db: DatabaseSync, options: TransportOptions = {}): Peer {
  if (!Object.keys(cfg.machines).length) return connect(cfg, options);
  return connect(cfg, { ...options, nodeOf: (session) => sessionNode(cfg, db, session) });
}
