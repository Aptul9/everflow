import type { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/core/db.ts';
import { ingest } from '../src/core/ingest.ts';
import { queueForLead } from '../src/core/lead.ts';
import { kbFixture } from './kb-support.ts';

export const NOW = '2026-11-06T10:00:00.000000Z';
export const later = (minutes: number) => new Date(Date.parse(NOW) + minutes * 60_000).toISOString();

// acme has a lead, other does not
export function leadFixture() {
  const files = kbFixture();
  files.cfg.chats.enabled = true;
  files.cfg.clients = {
    acme: { accounts: ['me@acme.invalid'], domains: ['acme.invalid'], keywords: [], lead: true },
    other: { accounts: ['me@other.invalid'], domains: ['other.invalid'], keywords: [], lead: false },
  };
  return { ...files, db: openDb(files.path) };
}

let native = 0;

// One batch of a conversation, as schedule makes it; returns the batch and its message ids
export function arrive(db: DatabaseSync, conversation: string, texts: readonly (string | { own: string })[], options: { account?: string; at?: string } = {}) {
  for (const text of texts) {
    const own = typeof text !== 'string';
    ingest(db, { source: 'teamsrelay', account: options.account ?? 'me@acme.invalid', conversation_id: conversation, conversation_title: `Chat ${conversation}`,
      message_id: `lead-${++native}`, sender_is_me: own, sender: own ? 'me@acme.invalid' : 'davide@acme.invalid', sender_name: own ? 'Antonio' : 'Davide',
      sent_at: options.at ?? '2026-11-06T09:55:00Z', text: own ? text.own : text });
  }
  const id = Number(db.prepare('SELECT id FROM conversation WHERE native_id=?').get(conversation)!.id);
  const batch = Number(db.prepare("INSERT INTO batch(conversation,state,created_at,outcome) VALUES (?,'pending',?,'triage')").run(id, NOW).lastInsertRowid);
  db.prepare('UPDATE message SET batch=? WHERE conversation=? AND batch IS NULL').run(batch, id);
  return { batch, conversation: id, messages: db.prepare('SELECT id FROM message WHERE batch=? ORDER BY id').all(batch).map((row) => Number(row.id)) };
}

export function queue(db: DatabaseSync, conversation: string, texts: readonly (string | { own: string })[], at = NOW) {
  const arrived = arrive(db, conversation, texts);
  queueForLead(db, 'acme', arrived.batch, at);
  return arrived;
}
