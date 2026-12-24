import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { connect } from './opencode.ts';
import type { FileQuery, Peer } from './opencode.ts';
import { clientMachine, isNotePath, remoteDirectory, safeComponent } from './policy.ts';
import { noteText, VAULT_LIMITS, VaultError, vaultNote, vaultRead, vaultSearch } from './vault.ts';
import type { Note, SearchHit } from './vault.ts';

// The knowledge base of a client: the vault here, or the one on the client's machine, read through OpenChamber's file
// routes. Only reads, and only of notes inside that vault.

/** The notes are on a machine that could not be read; a missing or refused note is a plain VaultError. */
export class NotesAway extends VaultError {}

export interface Notes {
  /** The machine the notes are on, null for this one. */
  machine: string | null;
  /** Why they could not be read, once a lookup found out: later ones fail at once. */
  readonly away: string | null;
  search(query: string, limit?: number, signal?: AbortSignal): Promise<SearchHit[]>;
  read(path: string, cap?: number, signal?: AbortSignal): Promise<Note>;
  whole(path: string, signal?: AbortSignal): Promise<Note>;
  /** Names in a folder matching the pattern, newest first by name. */
  newest(folder: string, pattern: RegExp, signal?: AbortSignal): Promise<string[]>;
  /** The path of the note each file name stands for in the two knowledge folders, null for none. */
  locate(names: readonly string[], signal?: AbortSignal): Promise<(string | null)[]>;
  modified(path: string, signal?: AbortSignal): Promise<number | null>;
}

const TIMEOUT_MS = 20_000;
const PARALLEL = 8;
// OpenChamber stops a search at this many matching lines
const LINES = 500;
const WORDS = 8;
const LINKS = 60;
const TOPS = ['01_Projects/', '02_Areas/'];

export async function inTurns<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const done: R[] = [];
  for (let at = 0; at < items.length; at += PARALLEL) done.push(...await Promise.all(items.slice(at, at + PARALLEL).map(work)));
  return done;
}

const byName = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

// Notes of the two knowledge folders by lower-case file name; _secrets and links are never entered
function noteIndex(root: string): Map<string, string> {
  const found = new Map<string, string>();
  let seen = 0;
  const walk = (folder: string, depth: number) => {
    if (depth > 8) return;
    let listed;
    try { listed = readdirSync(join(root, folder), { withFileTypes: true }); } catch { return; }
    listed.sort((a, b) => byName(a.name, b.name));
    for (const entry of listed) {
      if (++seen > 8_192) return;
      if (!safeComponent(entry.name) || entry.isSymbolicLink()) continue;
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) walk(path, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name) && !found.has(entry.name.slice(0, -3).toLowerCase())) found.set(entry.name.slice(0, -3).toLowerCase(), path);
    }
  };
  for (const top of TOPS) walk(top.slice(0, -1), 0);
  return found;
}

function localNotes(root: string): Notes {
  return {
    machine: null, away: null,
    search: async (query, limit) => vaultSearch(root, query, limit),
    read: async (path, cap) => vaultRead(root, path, cap),
    whole: async (path) => vaultNote(root, path),
    newest: async (folder, pattern) => {
      let names: string[] = [];
      try { names = readdirSync(join(root, folder)).filter((name) => pattern.test(name)); } catch { /* no folder, no notes */ }
      const mtime = (name: string) => { try { return statSync(join(root, folder, name)).mtimeMs; } catch { return 0; } };
      return names.sort((a, b) => b.localeCompare(a) || mtime(b) - mtime(a));
    },
    locate: async (names) => { const index = noteIndex(root); return names.map((name) => index.get(name.toLowerCase()) ?? null); },
    modified: async (path) => { try { return statSync(join(root, path)).mtimeMs; } catch { return null; } },
  };
}

async function capped(response: Response, cap: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  while (reader && size <= cap) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.byteLength;
  }
  await reader?.cancel().catch(() => {});
  return { bytes: Buffer.concat(parts).subarray(0, cap), truncated: size > cap };
}

interface Match { relativePath: string; line: number; text: string }

function remoteNotes(machine: string, node: string, vault: string, peer: () => Peer): Notes {
  const root = remoteDirectory(node, vault), there = root.slice(`/nodes/${node}`.length);
  const windows = /^\/[A-Za-z]:/.test(there);
  const plain = (path: string) => { const value = path.replaceAll('\\', '/').replace(/^\/+/, ''); return windows ? value.toLowerCase() : value; };
  let away: string | null = null;
  let link: Peer | undefined;

  const lost = (error: unknown) => {
    const { status, message } = error as { status?: unknown; message?: unknown };
    const why = status === 502 || status === 503 || status === 504 ? 'the machine does not answer' : status === 400 ? `no folder ${vault} there`
      : status === 404 || status === 501 ? 'its OpenChamber cannot search files' : String(message ?? error).slice(0, 200);
    away = `The notes on ${machine} could not be read: ${why}`;
    return new NotesAway(away);
  };
  // missing: what a refused path means, for a request about one note
  const ask = async <T>(query: FileQuery, take: (response: Response) => Promise<T>, signal?: AbortSignal, missing = false): Promise<T> => {
    if (away) throw new NotesAway(away);
    try { return await take(await (link ??= peer()).file(root, query, signal)); }
    catch (error) {
      if (signal?.aborted) throw error;
      const status = (error as { status?: unknown }).status;
      if (missing && (status === 404 || status === 400 || status === 403)) throw new VaultError('Note or path is missing or inaccessible');
      throw lost(error);
    }
  };
  const list = async (query: FileQuery, key: string, signal?: AbortSignal, missing = false): Promise<unknown[]> => ask(query, async (response) => {
    const value = (await response.json() as Record<string, unknown>)[key];
    if (!Array.isArray(value)) throw new TypeError('OpenChamber gave an unexpected answer');
    return value;
  }, signal, missing);
  const files = async (name: string, signal?: AbortSignal) => (await list({ route: 'search', query: name, limit: LINES }, 'files', signal))
    .map((file) => String((file as { relativePath?: unknown }).relativePath)).filter(isNotePath);

  // The real path has to be the asked one: a link inside the vault could lead out of it or into the credential notes
  const stat = async (path: string, signal?: AbortSignal): Promise<number> => {
    const found = await ask({ route: 'stat', path }, async (response) => await response.json() as { path?: unknown; mtimeMs?: unknown }, signal, true);
    if (typeof found.path !== 'string' || plain(found.path) !== plain(`${there}/${path}`)) throw new VaultError('Note path must not contain links');
    return Number(found.mtimeMs);
  };
  const note = async (path: string, cap: number, signal?: AbortSignal): Promise<Note> => {
    if (!isNotePath(path)) throw new VaultError('Unsafe relative Markdown note path');
    const [, content] = await Promise.all([stat(path, signal), ask({ route: 'read', path }, (response) => capped(response, cap), signal, true)]);
    return noteText(path, content.bytes, content.truncated);
  };

  return {
    machine, get away() { return away; },
    // One search per word, since a line search cannot ask for words on different lines of a note
    async search(query, limit = 10, signal) {
      if (!query.trim() || query.length > VAULT_LIMITS.queryChars) throw new TypeError('Query must contain 1 to 256 characters');
      const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length).slice(0, WORDS);
      const lines = new Map<string, Match>();
      const found = await inTurns(words, async (word) => {
        const [inside, named] = await Promise.all([list({ route: 'find-in-files', query: word, limit: LINES }, 'matches', signal), files(word, signal)]);
        const paths = new Set(named.filter((path) => path.toLowerCase().includes(word)));
        for (const match of inside as Match[]) {
          if (!isNotePath(match.relativePath)) continue;
          paths.add(match.relativePath);
          const first = lines.get(match.relativePath);
          if (!first || match.line < first.line) lines.set(match.relativePath, match);
        }
        return { paths, whole: inside.length < LINES };
      });
      // A word on too many lines came back in part: it ranks notes and rules none out, unless every word is one
      const whole = found.filter((item) => item.whole), partial = found.filter((item) => !item.whole);
      const candidates = whole.length ? [...whole[0]!.paths].filter((path) => whole.every((item) => item.paths.has(path)))
        : [...new Set(partial.flatMap((item) => [...item.paths]))];
      const seen = (path: string) => partial.filter((item) => item.paths.has(path)).length;
      return candidates.sort((a, b) => seen(b) - seen(a) || byName(a, b)).slice(0, limit).map((path) => {
        const match = lines.get(path);
        return { path, title: path.split('/').at(-1)!.slice(0, -3).slice(0, VAULT_LIMITS.snippetChars), line: match?.line ?? 1, snippet: (match?.text ?? '').slice(0, VAULT_LIMITS.snippetChars) };
      });
    },
    read: (path, cap = 16_384, signal) => note(path, Math.min(cap, VAULT_LIMITS.noteBytes), signal),
    whole: (path, signal) => note(path, VAULT_LIMITS.wholeNoteBytes, signal),
    async newest(folder, pattern, signal) {
      if (!isNotePath(`${folder}x.md`)) return [];
      const entries = await list({ route: 'list', path: folder.replace(/\/$/, '') }, 'entries', signal, true).catch((error: unknown) => { if (error instanceof NotesAway || !(error instanceof VaultError)) throw error; return []; });
      return entries.map((entry) => String((entry as { name?: unknown }).name)).filter((name) => pattern.test(name) && isNotePath(`${folder}${name}`)).sort((a, b) => b.localeCompare(a));
    },
    async locate(names, signal) {
      const wanted = [...new Set(names.map((name) => name.toLowerCase()))].filter((name) => isNotePath(`${name}.md`)).slice(0, LINKS);
      const index = new Map(await inTurns(wanted, async (name) => [name, (await files(`${name}.md`, signal))
        .filter((path) => TOPS.some((top) => path.startsWith(top)) && path.split('/').at(-1)!.toLowerCase() === `${name}.md`).sort(byName)[0] ?? null] as const));
      return names.map((name) => index.get(name.toLowerCase()) ?? null);
    },
    async modified(path, signal) { try { return await stat(path, signal); } catch { return null; } },
  };
}

const none = (machine: string): Notes => {
  const refuse = async (): Promise<never> => { throw new VaultError(`No knowledge base is configured for ${machine}`); };
  return { machine, away: null, search: refuse, read: refuse, whole: refuse, newest: async () => [], locate: async (names) => names.map(() => null), modified: async () => null };
};

/** Where the notes of a client are: never another client's machine, and never this one for a client that has its own. */
export function notesOf(cfg: Config, client: string | null, peer?: () => Peer): Notes {
  const machine = clientMachine(cfg, client);
  if (machine === null) return localNotes(cfg.vault.path);
  const { node, vault } = cfg.machines[machine]!;
  return vault ? remoteNotes(machine, node, vault, peer ?? (() => connect(cfg, { timeoutMs: TIMEOUT_MS }))) : none(machine);
}
