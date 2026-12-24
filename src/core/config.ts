import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { parse as parseJsonc, printParseErrorCode } from 'jsonc-parser';
import type { ParseError } from 'jsonc-parser';
import { z } from 'zod';
import { absoluteThere, clientMachine, isNotePath, remoteDirectory } from './policy.ts';
import { utc } from './time.ts';

const positive = z.number().int().positive();
const nonnegative = z.number().int().nonnegative();
const rollout = z.object({ enabled: z.preprocess((value) => value === true, z.boolean()) }).prefault({ enabled: false });
const jobs = z.strictObject({
  triage_concurrency: positive.default(3),
  turn_concurrency: positive.default(4),
  maintenance_concurrency: positive.default(3),
  lease_seconds: positive.default(120),
  renew_seconds: positive.default(30),
  backoff_initial_seconds: positive.default(10),
  backoff_max_seconds: positive.default(1800),
  backoff_jitter: z.number().min(0).max(1).default(0.2),
  max_attempts: positive.default(5),
  max_recoveries: nonnegative.default(2),
  dependency_failure_threshold: positive.default(3),
  collect_seconds: positive.default(10),
  sync_seconds: positive.default(300),
  heartbeat_seconds: positive.default(10),
  archive_hours: positive.default(24),
  reopen_days: nonnegative.default(2),
  purge_days: positive.default(30),
  // Working days a ticket stays in Waiting on them before it closes as done; 0 keeps it there
  wait_days: nonnegative.default(5),
  log_max_bytes: positive.default(10485760),
  log_files: positive.default(5),
}).refine((value) => value.renew_seconds < value.lease_seconds, {
  path: ['renew_seconds'], message: 'renew_seconds must be less than lease_seconds',
}).refine((value) => value.backoff_initial_seconds <= value.backoff_max_seconds, {
  path: ['backoff_initial_seconds'], message: 'backoff initial must not exceed maximum',
}).prefault({});

const origin = (name: string) => z.string().regex(/^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/i, `${name} must be https://host[:port]`).transform((value) => value.toLowerCase());

const configSchema = z.looseObject({
  db: z.looseObject({ path: z.string().min(1) }),
  tickets: rollout,
  chats: rollout,
  // Calls flagged with "Prepara call" in the OE Copilot calendar: each gets a chat prepared lead_minutes before it starts
  calls: z.looseObject({
    enabled: z.preprocess((value) => value === true, z.boolean()),
    lead_minutes: positive.max(1_440).default(30),
    // Window read from OE Copilot and listed on the page
    horizon_days: positive.max(31).default(7),
  }).prefault({ enabled: false }),
  vault: z.looseObject({ path: z.string().min(1).default('.'), guide: z.string().max(4_000).default('') }).prefault({}),
  opencode: z.looseObject({
    url: z.string().default(''), directory: z.string().min(1).default('.'), model: z.string().default(''),
    timeout_seconds: positive.max(120).optional(),
    // Empty url and a port: an OpenChamber web server (`openchamber serve`) on that loopback port, password from OPENCHAMBER_UI_PASSWORD
    openchamber_port: positive.max(65535).optional(),
  }).prefault({}),
  triage: z.looseObject({
    providers: z.array(z.string().min(1)).default([]), model: z.string().default(''),
    tool_limit: positive.max(8).default(8), timeout_seconds: positive.max(600).default(120),
    min_confidence: z.number().min(0).max(1).default(0.75), history_messages: nonnegative.max(100).default(40),
    provider_config_path: z.string().min(1).optional(),
  }).prefault({}),
  windows: z.looseObject({
    outlook: positive.min(300).default(300), teams: positive.min(120).default(120), teamsrelay: positive.min(120).default(120),
    gchat: positive.min(120).default(120), gmail: positive.min(300).default(300), oemail: positive.min(120).default(180),
    slack: positive.min(120).default(120),
  }).catchall(nonnegative).prefault({}),
  // The OE Copilot endpoint the OE-hosted sources read through (communication service /everflow/*), and the file holding
  // its read-only token, relative to this config
  oe: z.object({ url: z.url(), token_file: z.string().min(1) }).optional(),
  web: z.object({
    port: positive.max(65535).default(8789),
    // The HTTPS address a reverse proxy in front of the loopback port serves the page under (scheme and host, no path)
    public_origin: origin('public_origin').optional(),
    // The HTTPS address a reverse proxy serves the local OpenChamber web UI under, behind this page's sign-in
    chat_origin: origin('chat_origin').optional(),
    // EverID subjects (`sub`) that may hold the Everflow account; members of everid-admins are matched by email instead
    everid_subjects: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,256}$/, 'everid_subjects are EverID sub values')).max(32).default([]),
  }).refine((web) => !web.chat_origin || !!web.public_origin && web.chat_origin !== web.public_origin, {
    path: ['chat_origin'], message: 'chat_origin needs public_origin and must differ from it',
  }).prefault({}),
  jobs,
  start: z.looseObject({
    triage_after: z.string({ error: 'triage_after must be a quoted aware timestamp' }).transform(utc).optional(),
    lookback_minutes: nonnegative.default(0),
  }).prefault({}),
  // OpenChamber machines paired with the local OpenChamber, which reaches them through its relay or directly
  machines: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'machine names are kebab-case')
    .refine((name) => name !== 'events' && name !== 'execution', 'events and execution are reserved names'), z.strictObject({
    // The machine's id in OpenChamber
    node: z.string().regex(/^[0-9a-f]{12}$/, 'node is the 12-character machine id of OpenChamber'),
    // Where the knowledge base is on that machine, its real path and no link: read by triage and the Overview, told to its chats
    vault: z.string().min(1).max(1_024).refine(absoluteThere, 'vault must be an absolute path on that machine').optional(),
    // How that vault is laid out, for triage, as [vault] guide is for the one here
    guide: z.string().max(4_000).optional(),
    // provider/model of its new chats, when that machine does not have the model picked on the page
    model: z.string().regex(/^[\w.-]+\/[\w./:-]+$/, 'model must be provider/model').optional(),
  })).default({}),
  clients: z.record(z.string().min(1), z.looseObject({
    accounts: z.array(z.string()).default([]), domains: z.array(z.string()).default([]), keywords: z.array(z.string()).default([]),
    directory: z.string().min(1).optional(),
    // The one machine this client's chats run on, never another: directory is then a path on that machine
    machine: z.string().min(1).optional(),
    // What is Antonio's work at this client, for triage (trusted text in its system prompt)
    role: z.string().max(2_000).optional(),
    // One lead chat routes this client's relevant messages to its jobs, which start by themselves (core/lead.ts)
    lead: z.boolean().optional(),
  })).default({}),
  // Initiatives on the Overview page: larger pieces of work, each summed up from its vault note. None configured, none run
  initiatives: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'initiative ids are kebab-case'), z.strictObject({
    title: z.string().min(1).max(80),
    client: z.string().min(1).max(40),
    // Note relative to [vault] path
    note: z.string().min(1).max(1_024).refine(isNotePath, 'note must be a relative Markdown path in the vault'),
    // Further notes the guide reads besides the main note and the notes it links
    related: z.array(z.string().min(1).max(1_024).refine(isNotePath, 'related must be relative Markdown paths in the vault')).max(10).optional(),
    // The newest notes matching a glob (* in the file name only), read by the Overview refresh after related, so new meeting notes come in by themselves
    recent: z.strictObject({
      glob: z.string().min(1).max(1_024).refine((value) => !value.slice(0, value.lastIndexOf('/') + 1).includes('*') && isNotePath(value.replaceAll('*', 'x')),
        'recent glob must be a relative Markdown pattern in the vault, * in the file name only'),
      count: z.number().int().min(1).max(10),
    }).optional(),
  })).default({}),
  overview: z.looseObject({
    // provider/model or a model id on the triage routes; empty takes the triage model
    model: z.string().default(''),
    hour: z.number().int().min(0).max(23).default(8),
    timezone: z.string().min(1).default('Europe/Rome'),
    window_days: positive.max(90).default(21),
    timeout_seconds: positive.max(600).default(300),
    explainer_timeout_seconds: positive.max(1_800).default(900),
    // With each summary run, new work found in the note becomes proposed tickets of the initiative
    propose_tickets: z.boolean().default(true),
  }).prefault({}),
}).refine((cfg) => !cfg.web.chat_origin || !!cfg.opencode.openchamber_port, {
  path: ['web', 'chat_origin'], message: 'chat_origin needs [opencode] openchamber_port',
}).superRefine((cfg, context) => {
  for (const [name, client] of Object.entries(cfg.clients)) {
    if (client.machine === undefined) continue;
    const issue = (key: string, message: string) => context.addIssue({ code: 'custom', path: ['clients', name, key], message });
    if (!Object.hasOwn(cfg.machines, client.machine)) issue('machine', `machine ${client.machine} is not in [machines]`);
    if (cfg.opencode.url) issue('machine', 'machine needs OpenChamber: leave [opencode] url empty');
    if (!absoluteThere(client.directory)) issue('directory', 'a client on a machine needs directory, an absolute path on that machine');
  }
  for (const [id, initiative] of Object.entries(cfg.initiatives)) {
    const machine = clientMachine(cfg, initiative.client);
    if (machine !== null && !cfg.machines[machine]?.vault) context.addIssue({ code: 'custom', path: ['initiatives', id, 'note'], message: `the notes of ${initiative.client} are on ${machine}: set [machines.${machine}] vault` });
  }
});

export type Config = z.infer<typeof configSchema> & { _config_path: string };

export function loadConfig(path: string): Config {
  const absolute = resolve(path);
  const root = dirname(absolute);
  const raw = parseToml(readFileSync(/* turbopackIgnore: true */ absolute, 'utf8'));
  for (const obsolete of ['mode', 'dispatch', 'approval', 'delivery', 'watchers']) delete raw[obsolete];
  const cfg = configSchema.parse(raw);
  return {
    ...cfg, _config_path: absolute,
    db: { ...cfg.db, path: resolve(root, cfg.db.path) },
    vault: { ...cfg.vault, path: resolve(root, cfg.vault.path) },
    opencode: { ...cfg.opencode, directory: resolve(root, cfg.opencode.directory) },
    triage: { ...cfg.triage, ...(cfg.triage.provider_config_path ? { provider_config_path: resolve(root, cfg.triage.provider_config_path) } : {}) },
    ...(cfg.oe ? { oe: { ...cfg.oe, token_file: resolve(root, cfg.oe.token_file) } } : {}),
    clients: Object.fromEntries(Object.entries(cfg.clients).map(([name, client]) =>
      [name, { ...client, ...(client.directory ? { directory: client.machine ? remoteDirectory(cfg.machines[client.machine]!.node, client.directory) : resolve(root, client.directory) } : {}) }])),
  };
}

export function readJsonc(path: string): unknown {
  const errors: ParseError[] = [];
  const value: unknown = parseJsonc(readFileSync(/* turbopackIgnore: true */ path, 'utf8'), errors, { allowTrailingComma: true });
  if (errors.length) {
    throw new SyntaxError(`Invalid JSONC in ${path}: ${errors.map((error) => `${printParseErrorCode(error.error)} at ${error.offset}`).join(', ')}`);
  }
  return value;
}

export { chatDirectories, chatDirectory, clientsFor } from './policy.ts';
