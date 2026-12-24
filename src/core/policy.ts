import type { Config } from './config.ts';

export function excluded(name: string): boolean {
  return name.toLowerCase() === '_secrets' || name.toLowerCase().startsWith('.unison.');
}

export function safeComponent(name: string): boolean {
  return name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' && !/[. ]$/.test(name)
    && !/[\x00-\x1f<>:"|?*%\\/]/.test(name) && !excluded(name)
    && !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name);
}

export function isNotePath(value: string): boolean {
  return typeof value === 'string' && value.length <= 1_024 && value.normalize('NFKC') === value
    && /\.md$/i.test(value) && value.split('/').every(safeComponent);
}

// null: every account of the source is on. A list turns every other account of that source off.
export function sourceAccounts(cfg: object, source: string): Set<string> | null {
  const value = (cfg as { sources?: Record<string, { accounts?: unknown } | undefined> }).sources?.[source]?.accounts;
  return Array.isArray(value) ? new Set(value.filter((item): item is string => typeof item === 'string').map((item) => item.trim().toLowerCase())) : null;
}

export function sourceEnabled(cfg: object, source: string): boolean {
  return (cfg as { sources?: Record<string, { enabled?: unknown } | undefined> }).sources?.[source]?.enabled === true;
}

// A folder on another OpenChamber machine, as the local OpenChamber names it: /nodes/<machine id>/<path there>
export function remoteNode(directory: string): string | null {
  return /^\/nodes\/([0-9a-f]{12})(?:\/|$)/.exec(directory)?.[1] ?? null;
}

export function remoteDirectory(node: string, path: string): string {
  const there = path.replaceAll('\\', '/').replace(/\/+$/, '');
  return `/nodes/${node}${there.startsWith('/') || !there ? '' : '/'}${there}`;
}

// An absolute path on another machine, POSIX or Windows, with no way up
export function absoluteThere(path: string | undefined): boolean {
  const there = path?.replaceAll('\\', '/');
  return !!there && /^(?:\/|[A-Za-z]:\/)/.test(there) && !there.split('/').some((part) => part === '..' || part === '.');
}

// The machine a client's chats run on ([clients.<name>] machine); null is the one Everflow runs on
export function clientMachine(cfg: Pick<Config, 'clients'>, client: string | null | undefined): string | null {
  return (client && Object.hasOwn(cfg.clients, client) ? cfg.clients[client]!.machine : undefined) ?? null;
}

// A chat stays on the machine it was opened on; a ticket without one opens it on its client's
export function ticketMachine(cfg: Pick<Config, 'clients'>, ticket: { client: string | null; session_id: string | null; machine?: string | null }): string | null {
  return ticket.session_id ? ticket.machine ?? null : clientMachine(cfg, ticket.client);
}

// A ticket chat opens in its client's project folder; no client or no folder, in [opencode] directory
export function chatDirectory(cfg: Pick<Config, 'clients' | 'opencode'>, client: string | null): string {
  return (client ? cfg.clients[client]?.directory : undefined) ?? cfg.opencode.directory;
}

// The chat folders on the machine of this client: another machine may be off and must not hold this one's tickets
export function chatDirectories(cfg: Pick<Config, 'clients' | 'opencode'>, client: string | null = null): string[] {
  const node = remoteNode(chatDirectory(cfg, client));
  return [...new Set([cfg.opencode.directory, ...Object.values(cfg.clients).flatMap((entry) => entry.directory ?? [])])].filter((directory) => remoteNode(directory) === node);
}

export function clientsFor(cfg: Pick<Config, 'clients'>, account: string, addresses: readonly string[]): string[] {
  const clients = Object.entries(cfg.clients);
  const hit = clients.filter(([, client]) => client.accounts.some((value) => value.toLowerCase() === account.toLowerCase()));
  if (hit.length) return hit.map(([name]) => name);
  const domains = new Set([...addresses, account].filter((value) => value.includes('@')).map((value) => value.split('@').at(-1)!.toLowerCase()));
  return clients.filter(([, client]) => client.domains.some((domain) => domains.has(domain.toLowerCase()))).map(([name]) => name);
}
