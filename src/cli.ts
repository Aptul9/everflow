import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { plainParents, readBuildReceipt, samePath } from './web/build-artifact.ts';

export const HELP = `Everflow
Usage: npm run everflow -- --artifact ABSOLUTE_BUILD_RECEIPT --config ABSOLUTE_CONFIG COMMAND
       node ABSOLUTE_STAGED_DIST_CLI --artifact ABSOLUTE_BUILD_RECEIPT --config ABSOLUTE_CONFIG COMMAND
Artifact may also be supplied explicitly through EVERFLOW_ARTIFACT.
No default configuration, checkout artifact or newest-stage fallback exists.

Commands:
  start [--port 0..65535]       Manual native startup; 0 selects an owned loopback port
  stop                        Graceful owned stop, exact-identity bounded fallback
  status                      Read-only status; no migration or first-start cutoff
  ticket show ID
  ticket create --client NAME --title TEXT [--summary TEXT] [--ask TEXT] [--proposal TEXT] [--kb-note PATH]... [--key KEY] [--initiative ID] [--ai]
  ticket list --client NAME [--initiative ID]
  ticket dismiss ID [ID...] --client NAME --reason TEXT
  ticket merge SOURCE_ID TARGET_ID
  ticket relink CONVERSATION_ID TARGET_ID
  ticket close ID [--reason TEXT]
  messages search --client NAME [--query WORDS] [--person NAME] [--conversation ID] [--days N] [--limit N]
  lead jobs --client NAME
  lead assign ID --client NAME --messages ID,ID [--note TEXT] [--urgent]
  lead open --client NAME --messages ID,ID --title TEXT --summary TEXT --ask TEXT [--note TEXT] [--related ID] [--move]
  lead you --client NAME --messages ID,ID --title TEXT --summary TEXT [--ticket ID]
  lead skip --client NAME --messages ID,ID --reason TEXT
  lead move ID --client NAME --messages ID,ID
  lead join SOURCE_ID TARGET_ID --client NAME
  lead note ID --client NAME --text TEXT
  lead tell ID --kind scope|overlap|done --text TEXT
  job list
  job retry ID
  job park ID [--reason TEXT]
  quarantine replay ID | --all
  --help                      Opens no config or database
`;

export class CliError extends Error { readonly code = 'cli.arguments'; }
const failureStages = new Set(['heartbeat.store', 'heartbeat.receipt', 'runtime.schedule', 'runtime.maintenance', 'runtime.claim', 'runtime.renewal', 'runtime.settle', 'source.reader', 'child.capture', 'child.parent', 'child.packet', 'child.publish', 'runtime.children', 'runtime.close']);
const failureReasons = new Set(`EACCES EPERM EBUSY ENOENT EEXIST EINVAL EIO EMFILE ENFILE ENOSPC ENOMEM EPIPE ENOTDIR EISDIR ENOTEMPTY ETIMEDOUT ECONNRESET ECONNREFUSED
ERR_SQLITE_ERROR ERR_INVALID_ARG_TYPE ERR_INVALID_ARG_VALUE ERR_OUT_OF_RANGE ERR_STREAM_PREMATURE_CLOSE ERR_IPC_CHANNEL_CLOSED
native.process-open native.open-failed native.process-times native.process-image native.process-image-limit native.process-wait native.process-parent native.spawn-identity native.cleanup native.process-inventory native.process-inventory-limit native.invalid-process-identity
exception exception.type exception.range identity-mismatch invalid-packet`.split(/\s+/));
const failureOperations = new Set(['rename', 'open', 'read', 'write', 'stat', 'lstat', 'mkdir', 'unlink', 'close', 'scandir']);
export interface FailureFields { stage?: string; reason?: string; operation?: string; status?: number; os_errno?: number; sqlite_code?: number }
export function failureFields(error: unknown, stage: unknown): FailureFields {
  if (typeof stage !== 'string' || !failureStages.has(stage)) return {};
  const value = error && typeof error === 'object' ? error as Record<string, unknown> : {};
  const reason = [value.reason, value.code].find((code) => typeof code === 'string' && failureReasons.has(code));
  const fields: FailureFields = { stage, reason: typeof reason === 'string' ? reason : value.name === 'TypeError' ? 'exception.type' : value.name === 'RangeError' ? 'exception.range' : 'exception' };
  const operation = value.operation ?? value.syscall;
  if (typeof operation === 'string' && failureOperations.has(operation)) fields.operation = operation;
  for (const [input, output] of [['status', 'status'], ['errno', 'os_errno'], ['errcode', 'sqlite_code'], ['os_errno', 'os_errno'], ['sqlite_code', 'sqlite_code']] as const) {
    if (Number.isSafeInteger(value[input])) fields[output] = Number(value[input]);
  }
  return fields;
}
export function childEnvironment(): NodeJS.ProcessEnv & Record<string, string> {
  const removed = new Set(['NODE_OPTIONS', 'NODE_PATH', 'NODE_V8_COVERAGE', 'NODE_CHANNEL_FD', 'NODE_CHANNEL_SERIALIZATION_MODE']);
  return { ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !removed.has(entry[0].toUpperCase()))), NODE_ENV: process.env.NODE_ENV ?? 'production' };
}
export interface Command {
  name: string; args: number[]; configPath?: string; buildReceipt?: string; port?: number; reason?: string; all?: boolean; runId?: string;
  ticket?: { client: string; title: string; summary?: string; ask?: string; proposal?: string; kb_notes?: string[]; key?: string; initiative?: string; origin?: 'ai' };
  // ticket list and ticket dismiss: the client, and for list the initiative
  scope?: { client: string; initiative?: string };
  search?: { client: string; query?: string; person?: string; conversation?: number; days?: number; limit?: number };
  lead?: LeadOptions;
}
export interface LeadOptions {
  client?: string; messages?: number[]; title?: string; summary?: string; ask?: string; note?: string; reason?: string; text?: string;
  kind?: 'scope' | 'overlap' | 'done'; related?: number; ticket?: number; urgent?: boolean; move?: boolean;
}

// Per lead command: its ids, the options it needs and those it may take
const leadCommands: Record<string, { ids: number; needs: string[]; may?: string[] }> = {
  'lead jobs': { ids: 0, needs: ['client'] },
  'lead assign': { ids: 1, needs: ['client', 'messages'], may: ['note', 'urgent'] },
  'lead open': { ids: 0, needs: ['client', 'messages', 'title', 'summary', 'ask'], may: ['note', 'related', 'move'] },
  'lead you': { ids: 0, needs: ['client', 'messages', 'title', 'summary'], may: ['ticket'] },
  'lead skip': { ids: 0, needs: ['client', 'messages', 'reason'] },
  'lead move': { ids: 1, needs: ['client', 'messages'] },
  'lead join': { ids: 2, needs: ['client'] },
  'lead note': { ids: 1, needs: ['client', 'text'] },
  'lead tell': { ids: 1, needs: ['kind', 'text'] },
};
const leadOnly = ['messages', 'note', 'urgent', 'related', 'move', 'ticket', 'kind', 'text'];

function leadOptions(name: string, values: Record<string, unknown>, ids: number): LeadOptions {
  const shape = leadCommands[name]!;
  const given = Object.keys(values).filter((option) => !['config', 'artifact'].includes(option) && values[option] !== undefined);
  if (ids !== shape.ids || shape.needs.some((option) => !given.includes(option)) || given.some((option) => !shape.needs.includes(option) && !shape.may?.includes(option))) throw new CliError('cli.arguments');
  const id = (value: unknown) => {
    if (typeof value !== 'string' || !/^[1-9]\d{0,14}$/.test(value.trim())) throw new CliError('cli.arguments');
    return Number(value);
  };
  if (values.kind !== undefined && !['scope', 'overlap', 'done'].includes(String(values.kind))) throw new CliError('cli.arguments');
  return { ...Object.fromEntries(given.map((option) => [option, option === 'messages' ? String(values.messages).split(',').map(id)
    : option === 'related' || option === 'ticket' ? id(values[option]) : values[option]])) } as LeadOptions;
}

export function parseCommand(args: string[], artifactEnvironment = process.env.EVERFLOW_ARTIFACT): Command {
  const parsed = (() => {
    try { return parseArgs({ args, strict: true, allowPositionals: true, tokens: true, options: {
      help: { type: 'boolean', short: 'h' }, config: { type: 'string' }, artifact: { type: 'string' }, port: { type: 'string' },
      reason: { type: 'string' }, all: { type: 'boolean' }, 'run-id': { type: 'string' },
      client: { type: 'string' }, title: { type: 'string' }, summary: { type: 'string' }, ask: { type: 'string' }, proposal: { type: 'string' },
      'kb-note': { type: 'string', multiple: true }, key: { type: 'string' }, initiative: { type: 'string' }, ai: { type: 'boolean' },
      messages: { type: 'string' }, note: { type: 'string' }, urgent: { type: 'boolean' }, related: { type: 'string' }, move: { type: 'boolean' },
      ticket: { type: 'string' }, kind: { type: 'string' }, text: { type: 'string' },
      query: { type: 'string' }, person: { type: 'string' }, conversation: { type: 'string' }, days: { type: 'string' }, limit: { type: 'string' },
    } }); } catch { throw new CliError('cli.arguments'); }
  })();
  const { values, positionals } = parsed;
  const names = (parsed.tokens ?? []).filter((token) => token.kind === 'option' && token.name !== 'kb-note').map((token) => token.name);
  if (new Set(names).size !== names.length) throw new CliError('cli.arguments');
  if (values.help || !args.length || positionals[0] === 'help') return { name: 'help', args: [] };
  const name = positionals.slice(0, ['ticket', 'job', 'quarantine', 'messages', 'lead'].includes(positionals[0] ?? '') ? 2 : 1).join(' ');
  const count: Record<string, number> = { start: 0, stop: 0, status: 0, 'ticket show': 1, 'ticket create': 0, 'ticket list': 0, 'ticket merge': 2, 'ticket relink': 2, 'ticket close': 1,
    'messages search': 0, 'job list': 0, 'job retry': 1, 'job park': 1, 'quarantine replay': values.all ? 0 : 1, _run: 0 };
  const lead = Object.hasOwn(leadCommands, name);
  if (!(name in count) && name !== 'ticket dismiss' && !lead) throw new CliError('cli.arguments');
  const rest = positionals.slice(name.includes(' ') ? 2 : 1);
  if (lead) count[name] = leadCommands[name]!.ids;
  else if (leadOnly.some((option) => (values as Record<string, unknown>)[option] !== undefined)) throw new CliError('cli.arguments');
  const leadFields = lead ? leadOptions(name, values, rest.length) : undefined;
  // ticket dismiss takes one ticket or more
  if ((name === 'ticket dismiss' ? !rest.length : rest.length !== count[name]) || rest.some((id) => !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)))) throw new CliError('cli.arguments');
  if (values.all && name !== 'quarantine replay' || values.port !== undefined && !['start', '_run'].includes(name)
    || values.reason !== undefined && !['job park', 'ticket close', 'ticket dismiss', 'lead skip'].includes(name) || values['run-id'] !== undefined && name !== '_run') throw new CliError('cli.arguments');
  const ticketFields = (['client', 'title', 'summary', 'ask', 'proposal', 'kb-note', 'key', 'initiative', 'ai'] as const).filter((option) => values[option] !== undefined);
  const allowed = name === 'ticket list' ? ['client', 'initiative'] : name === 'ticket dismiss' || name === 'messages search' ? ['client'] : [];
  if (lead ? false : name === 'ticket create' ? typeof values.client !== 'string' || typeof values.title !== 'string'
    : ticketFields.some((option) => !allowed.includes(option)) || allowed.length > 0 && typeof values.client !== 'string') throw new CliError('cli.arguments');
  // messages search: a positive whole number for each numeric option; words and a person only there
  const numeric = (['conversation', 'days', 'limit'] as const).map((option) => [option, values[option]] as const);
  if (name !== 'messages search' && (values.query !== undefined || values.person !== undefined || numeric.some(([, value]) => value !== undefined))
    || numeric.some(([, value]) => value !== undefined && !/^[1-9]\d{0,8}$/.test(value))) throw new CliError('cli.arguments');
  // the Overview chat's dismissal always says why
  if (name === 'ticket dismiss' && (typeof values.reason !== 'string' || !values.reason.trim())) throw new CliError('cli.arguments');
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (typeof values.port !== 'string' || !/^\d+$/.test(values.port) || !Number.isInteger(port) || port < 0 || port > 65535)) throw new CliError('cli.arguments');
  if (typeof values.config !== 'string' || !isAbsolute(values.config) || values.config.includes('\0')) throw new CliError('cli.arguments');
  const artifact = values.artifact ?? artifactEnvironment;
  if (typeof artifact !== 'string' || !isAbsolute(artifact) || artifact.includes('\0')) throw new CliError('cli.arguments');
  if (name === '_run' && (typeof values['run-id'] !== 'string' || !/^[a-f0-9-]{36}$/i.test(values['run-id']))) throw new CliError('cli.arguments');
  return { name, args: rest.map(Number), configPath: resolve(values.config), buildReceipt: resolve(artifact),
    ...(port === undefined ? {} : { port }), ...(typeof values.reason === 'string' ? { reason: values.reason } : {}),
    ...(values.all ? { all: true } : {}), ...(typeof values['run-id'] === 'string' ? { runId: values['run-id'] } : {}),
    ...(name === 'ticket create' ? { ticket: { client: values.client!, title: values.title!, ...(values.summary === undefined ? {} : { summary: values.summary }),
      ...(values.ask === undefined ? {} : { ask: values.ask }), ...(values.proposal === undefined ? {} : { proposal: values.proposal }),
      ...(values['kb-note'] === undefined ? {} : { kb_notes: values['kb-note'] }), ...(values.key === undefined ? {} : { key: values.key }),
      ...(values.initiative === undefined ? {} : { initiative: values.initiative }), ...(values.ai ? { origin: 'ai' as const } : {}) } } : {}),
    ...(leadFields ? { lead: leadFields } : {}),
    ...(name === 'ticket list' || name === 'ticket dismiss' ? { scope: { client: values.client!, ...(values.initiative === undefined ? {} : { initiative: values.initiative }) } } : {}),
    ...(name === 'messages search' ? { search: { client: values.client!, ...(values.query === undefined ? {} : { query: values.query }),
      ...(values.person === undefined ? {} : { person: values.person }),
      ...Object.fromEntries(numeric.flatMap(([option, value]) => value === undefined ? [] : [[option, Number(value)]])) } } : {}) };
}

export function cliFailure(error: unknown): { error: { code: string; message?: string; reason?: string; native_status?: number } & FailureFields } {
  const value = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown; reason?: unknown; status?: unknown; stage?: unknown } : {};
  const code = value.code === 'source.invalid-record' && typeof value.message === 'string' && /^(source|quarantine)\.[a-z0-9.-]+$/.test(value.message) ? value.message
    : typeof value.code === 'string' && /^[a-z][a-z0-9.-]+$/.test(value.code) ? value.code
    : typeof value.message === 'string' && /^(source|quarantine)\.[a-z0-9.-]+$/.test(value.message) ? value.message : 'cli.failed';
  // A lead command's refusal says what to do instead: its reader is the lead's chat
  const told = (value as { told?: unknown }).told === true && typeof value.message === 'string' ? { message: value.message } : {};
  return { error: { code, ...told, ...(typeof value.reason === 'string' && /^[A-Z_0-9.-]+$/.test(value.reason) ? { reason: value.reason } : {}),
    ...(Number.isSafeInteger(value.status) ? { native_status: Number(value.status) } : {}), ...failureFields(value, value.stage) } };
}

export async function main(args = process.argv.slice(2)): Promise<number> {
  const command = parseCommand(args);
  if (command.name === 'help') { process.stdout.write(HELP); return 0; }
  const artifact = readBuildReceipt(command.buildReceipt);
  const cli = join(artifact.root, 'dist', 'cli.js');
  plainParents(cli);
  if (!fs.lstatSync(cli).isFile()) throw new CliError('cli.arguments');
  if (!samePath(fileURLToPath(import.meta.url), cli)) {
    const child = spawnSync(process.execPath, [cli, ...args], { cwd: artifact.root, env: childEnvironment(), windowsHide: true, stdio: 'inherit' });
    if (child.error) throw child.error;
    return child.status ?? 1;
  }
  process.chdir(artifact.root);
  process.env.EVERFLOW_ARTIFACT = command.buildReceipt!;
  const { loadConfig } = await import('./core/config.ts');
  const cfg = loadConfig(command.configPath!);
  if (command.name === '_run') {
    try {
      const { startDaemon } = await import('./server.ts');
      const daemon = await startDaemon({ configPath: command.configPath!, buildReceipt: command.buildReceipt!, runId: command.runId!, ...(command.port === undefined ? {} : { port: command.port }) });
      await daemon.done;
      return 0;
    } catch (error) {
      const { atomicJson, instancePaths } = await import('./core/daemon.ts');
      atomicJson(instancePaths(cfg.db.path, command.runId!).ready, { status: 'error', run_id: command.runId, ...cliFailure(error).error });
      return 1;
    }
  }
  let result: unknown;
  if (['start', 'stop', 'status'].includes(command.name)) {
    const { launchDaemon, readStatus, stopDaemon } = await import('./core/daemon.ts');
    result = command.name === 'start' ? await launchDaemon(cfg, command.buildReceipt!, command.port)
      : command.name === 'stop' ? await stopDaemon(cfg) : await readStatus(cfg);
  } else {
    if (!fs.existsSync(cfg.db.path)) throw Object.assign(new Error('instance.unavailable'), { code: 'instance.unavailable' });
    const { DatabaseSync } = await import('node:sqlite');
    const write = !['ticket show', 'ticket list', 'messages search', 'job list', 'lead jobs'].includes(command.name);
    using db = new DatabaseSync(cfg.db.path, { readOnly: !write, timeout: 30000 });
    if (db.prepare('PRAGMA user_version').get()!.user_version !== 2) throw Object.assign(new Error('instance.schema'), { code: 'instance.schema' });
    const { transaction } = await import('./core/db.ts');
    const tickets = await import('./core/tickets.ts');
    const jobs = await import('./core/jobs.ts');
    const related = await import('./core/related.ts');
    const leads = await import('./core/lead.ts');
    const leadOperation = () => {
      const [one, two] = command.args;
      const { client = '', messages = [], title = '', summary = '', ask = '', note, related, move, ticket, urgent, reason = '', kind, text = '' } = command.lead!;
      if (command.name !== 'lead tell' && !cfg.clients[client]?.lead) throw new tickets.TicketError('ticket.invalid-input', `Client ${client} has no lead`);
      switch (command.name) {
        case 'lead jobs': return { client, jobs: leads.leadJobs(db, cfg, client) };
        case 'lead assign': return { job: leads.assignMessages(db, cfg, client, messages, one!, { ...(note === undefined ? {} : { note }), ...(urgent ? { urgent } : {}) }), messages };
        case 'lead open': return { job: leads.openJob(db, cfg, client, messages, { title, summary, ask, ...(note === undefined ? {} : { note }), ...(related === undefined ? {} : { related }), ...(move ? { move } : {}) }), messages };
        case 'lead you': return { ticket: leads.personalTicket(db, client, messages, { title, summary, ...(ticket === undefined ? {} : { ticket }) }), messages };
        case 'lead skip': leads.skipMessages(db, client, messages, reason); return { skipped: messages };
        case 'lead move': return { job: leads.moveMessages(db, cfg, client, messages, one!), messages };
        case 'lead note': return { job: leads.noteJob(db, client, one!, text) };
        case 'lead join': return { job: leads.joinJobs(db, cfg, client, one!, two!) };
        default: return { update: leads.tellLead(db, cfg, one!, kind!, text) };
      }
    };
    const operation = () => {
      const [one, two] = command.args;
      if (command.lead) {
        try { return leadOperation(); } catch (error) { throw error instanceof tickets.TicketError ? Object.assign(error, { told: true }) : error; }
      }
      switch (command.name) {
        case 'ticket show': return tickets.detail(db, one!);
        case 'ticket create': return { ticket: tickets.createTicket(db, cfg, command.ticket!) };
        case 'ticket list': return { client: command.scope!.client, tickets: tickets.ticketList(db, cfg, command.scope!.client, command.scope!.initiative) };
        case 'ticket dismiss': return { tickets: tickets.dismissFromChat(db, command.scope!.client, command.args, command.reason!) };
        case 'ticket merge': return { ticket: tickets.merge(db, one!, two!) };
        case 'ticket relink': return { ticket: tickets.relink(db, one!, two!) };
        case 'ticket close': {
          const owner = tickets.detail(db, one!).ticket;
          // A job that started by itself waits as Ready to close until Antonio wrote in its chat
          if (owner.lifecycle === 'active' && owner.session_id && leads.selfStarted(db, owner) && !owner.owner_wrote_at) throw Object.assign(new tickets.TicketError('ticket.conflict', 'This job started by itself: end with STATUS: done and Antonio closes it'), { told: true });
          const ticket = tickets.close(db, one!, command.reason ?? '');
          return { ticket, lifecycle: db.prepare('SELECT lifecycle FROM ticket WHERE id=?').get(ticket)!.lifecycle };
        }
        case 'messages search': return related.searchMessages(db, cfg, command.search!);
        case 'job list': return db.prepare('SELECT * FROM job ORDER BY id').all();
        case 'job retry': case 'job park': {
          if (!db.prepare('SELECT 1 FROM job WHERE id=?').get(one!)) throw Object.assign(new Error('job.not-found'), { code: 'job.not-found' });
          if (command.name === 'job retry') jobs.retry(db, one!, { queued: true }); else jobs.park(db, one!, command.reason ?? 'Parked manually');
          return { job: one! };
        }
      }
      throw new CliError('cli.arguments');
    };
    // Replay owns its message/cursor/receipt transaction, including the --all rollback boundary.
    if (command.name === 'quarantine replay') result = (await import('./core/runtime.ts')).replayQuarantine(db, command.all ? 'all' : command.args[0]!);
    else if (write) result = transaction(db, operation);
    else { db.exec('BEGIN'); try { result = operation(); } finally { db.exec('ROLLBACK'); } }
  }
  process.stdout.write(JSON.stringify(result) + '\n');
  return 0;
}

if (import.meta.main) void main().then((code) => { process.exitCode = code; }, (error: unknown) => { process.stderr.write(JSON.stringify(cliFailure(error)) + '\n'); process.exitCode = error instanceof CliError ? 2 : 1; });
