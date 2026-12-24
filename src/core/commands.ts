import type { DatabaseSync } from 'node:sqlite';
import { CliError, parseCommand } from '../cli.ts';
import type { Command } from '../cli.ts';
import type { Config } from './config.ts';
import { transaction } from './db.ts';
import * as jobs from './jobs.ts';
import * as leads from './lead.ts';
import * as related from './related.ts';
import * as tickets from './tickets.ts';

// The Everflow commands on an open database: run by the CLI, and by the daemon for a chat on another machine, which has no
// CLI and writes its commands in its reply.

export const READS: readonly string[] = ['ticket show', 'ticket list', 'messages search', 'job list', 'lead jobs'];

function runLead(db: DatabaseSync, cfg: Config, command: Command): unknown {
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
}

export function runCommand(db: DatabaseSync, cfg: Config, command: Command): unknown {
  const [one, two] = command.args;
  if (command.lead) {
    try { return runLead(db, cfg, command); } catch (error) { throw error instanceof tickets.TicketError ? Object.assign(error, { told: true }) : error; }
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
}

// What a chat on another machine may run: a job its client's messages, its client's tickets and its own word to the lead; a
// lead the routing of its client; the Overview's chat the list and Dismiss. Nothing reaches another client.
export interface CommandScope { client: string; ticket?: number; overview?: boolean }
export interface CommandAnswer { command: string; ok: boolean; read: boolean; text: string }

const JOB_COMMANDS: readonly string[] = ['messages search', 'ticket show', 'lead tell'];
const LEAD_COMMANDS: readonly string[] = ['lead jobs', 'lead assign', 'lead open', 'lead you', 'lead skip', 'lead move', 'lead join', 'lead note', 'ticket show', 'messages search'];
const OVERVIEW_COMMANDS: readonly string[] = ['ticket list', 'ticket dismiss'];
export const MAX_COMMANDS = 40;
const ANSWER_CHARS = 40_000;

const refuse = (message: string) => new tickets.TicketError('ticket.invalid-input', message);

/** The lines of every ```everflow block of a reply. */
export function commandLines(text: string): string[] {
  return [...text.matchAll(/^```everflow[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)].flatMap((block) => block[1]!.split(/\r?\n/).map((line) => line.trim()).filter(Boolean));
}

/** Words of a command line; a text stands in single quotes, a quote inside it doubled, or in double quotes. */
export function words(line: string): string[] {
  const found: string[] = [];
  for (let rest = line.trim(); rest; rest = rest.trimStart()) {
    const match = /^(?:'((?:[^']|'')*)'|"([^"]*)"|([^\s'"]+))(?=\s|$)/.exec(rest);
    if (!match) throw refuse('Unbalanced quotes: put a text in single quotes on one line and double a single quote inside it');
    found.push(match[1] !== undefined ? match[1].replaceAll("''", "'") : match[2] ?? match[3]!);
    rest = rest.slice(match[0].length);
  }
  return found;
}

function runScoped(db: DatabaseSync, cfg: Config, scope: CommandScope, line: string): { name: string; result: unknown } {
  const args = words(line), name = args.slice(0, 2).join(' ');
  if (!(scope.overview ? OVERVIEW_COMMANDS : scope.ticket === undefined ? LEAD_COMMANDS : JOB_COMMANDS).includes(name)) throw refuse(`${name || 'This'} is not a command of this chat`);
  const named = args.some((arg) => arg === '--client' || arg.startsWith('--client='));
  const command = parseCommand([...args, ...(named || name === 'ticket show' || name === 'lead tell' ? [] : ['--client', scope.client]),
    '--config', cfg._config_path, '--artifact', cfg._config_path]);
  const client = command.lead?.client ?? command.search?.client ?? command.scope?.client;
  if (client !== undefined && client !== scope.client) throw refuse(`This chat belongs to ${scope.client}`);
  if (name === 'lead tell' && command.args[0] !== scope.ticket) throw refuse(`This chat speaks for ticket ${scope.ticket} only`);
  if (name === 'ticket show' && db.prepare('SELECT client FROM ticket WHERE id=?').get(command.args[0]!)?.client !== scope.client) throw refuse(`Ticket ${command.args[0]} is not a ticket of ${scope.client}`);
  return { name, result: transaction(db, () => runCommand(db, cfg, command)) };
}

/** Runs the commands of a reply in order; one refused does not hold the others. */
export function answerCommands(db: DatabaseSync, cfg: Config, scope: CommandScope, text: string): CommandAnswer[] {
  const lines = commandLines(text);
  const answers = lines.slice(0, MAX_COMMANDS).map((line): CommandAnswer => {
    try {
      const { name, result } = runScoped(db, cfg, scope, line);
      const json = JSON.stringify(result);
      return { command: line, ok: true, read: !!scope.overview || READS.includes(name), text: json.length > ANSWER_CHARS ? `${json.slice(0, ANSWER_CHARS)} [cut, ${json.length - ANSWER_CHARS} more characters: narrow the command]` : json };
    } catch (error) {
      if (error instanceof CliError) return { command: line, ok: false, read: false, text: 'Refused: unknown or missing option' };
      if (error instanceof tickets.TicketError) return { command: line, ok: false, read: false, text: `Refused: ${error.message}` };
      throw error;
    }
  });
  if (lines.length > MAX_COMMANDS) answers.push({ command: `${lines.length - MAX_COMMANDS} more`, ok: false, read: false, text: `Refused: at most ${MAX_COMMANDS} commands in one reply` });
  return answers;
}

/** What the chat has to read back: the answers of reads and every refusal, none for a write that worked. */
export function answersText(answers: readonly CommandAnswer[]): string {
  return answers.filter((answer) => answer.read || !answer.ok).map((answer) => `> ${answer.command}\n${answer.text}`).join('\n');
}

export const REMOTE_COMMANDS = `Everflow runs on another machine, so its command line does not exist here: never look for it in a shell. To use one of its commands, write it in your reply in a block like this one, one command per line:
\`\`\`everflow
messages search --query 'WORDS'
\`\`\`
Everflow runs the block after your turn and sends back what you asked for as the next input. Put each text in single quotes on one line and double a single quote inside it.`;
