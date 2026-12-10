---
created: 2026-12-10
status: approved 2026-12-10, implemented on feat/brief-related-messages
repo: Aptul9/everflow, base main (7cd6498)
---

# Everflow: related messages from other chats in the chat brief

> **Amended 2026-12-10, after the first deploy.** The pick runs when triage creates or updates a proposed ticket, not at Start: the owner judges a ticket by its card before pressing Start. It is stored per ticket (`ticket_context(ticket, message, picked_at)`), shown on the card, and reused by the brief. Start picks only for a ticket that never had a pick. Sections 3 and 7 below describe the first, per-session version and are superseded on these points.

## Why

A ticket's chat brief quotes the newest 50 messages of the ticket's own conversations (`ticketMessages`, `TICKET_MESSAGES = 50`, `src/core/tickets.ts`) and nothing from any other conversation. The triggering batch is usually 1-2 messages, so about 48 of the 50 are whatever preceded it in that chat.

Ticket #344 (bip, 2026-12-10) shows both failures:

- Its only conversation is the one-to-one chat with Davide Podda (1,121 messages). The brief quoted the chat back to 4 Dec: cluster names, Databricks egress, l3 secrets. Four lines bore on the ask.
- The context of the ask sits in the groups DMM - Devops (conversation 9) and Snam | Stand-up meeting (544): prod aligned to preprod "come diceva davide", "non serve chiedere niente ad acn, è roba nostra", prod versions. None of it reached the chat, because no rule or decision links a group to a ticket born in a DM.

Every brief since 1 Dec that hit the cap has the same shape (#257, #310, #321, #334, #337, #342, #343, #344).

The chat should start with the messages that bear on the ask, from whichever of the client's chats or mails they come from, and be able to look further by itself, within limits.

## Goals

- The brief quotes the ticket's input messages, a short stretch of its own chat before them, and up to 20 related messages from the client's other chats and from recent mail of the people involved.
- The chat can search the client's messages through a read-only, capped CLI command named in the brief.
- The card shows the same related messages the brief quoted.

## Non-goals

- Triage is unchanged: same input (batch plus 40 messages of the same conversation), same decision schema, no new links between tickets and conversations.
- Forward turns (later input to a running chat) are unchanged; no picking on them.
- No embedding index, no vector search, no new dependency.

## Anti-goals

- A brief larger than today's: related messages are capped at 20, the own-chat stretch at 10 plus the batch.
- Messages of another client in a brief or a search result.
- A chat start blocked or parked because picking failed.
- A search that reads thousands of messages per call.

## Approaches

1. **Pick at start** (chosen, combined with 3). One model call when the chat starts reads the ticket's ask and a capped pool of the client's recent messages and returns the ids of the related ones. One call per approved ticket, judges meaning, not words; adds the call's latency before the chat starts.
2. **Score without a model.** Rank the pool by shared people, uncommon words and time. Free and instant, but on #344 the linking words differ (CRD vs ACN, "prod" everywhere), so it misses what matters. Rejected.
3. **Chat searches by itself** (chosen, combined with 1). A read-only `messages search` CLI command in the brief. Covers what the picker missed and anything older; relies on the chat choosing to search, and spends chat turns.

Owner's choice: 1 and 3 together, with caps on the search.

## Design

### 1. Client of a conversation

A conversation belongs to client C when `clientsFor(cfg, conversation.account, [])` returns exactly C (account listed in `accounts`, else the account's domain in `domains`). Conversations of accounts that map to no client or several (bandpey) join no chat pool; their mail can still enter through people (section 2).

A ticket with `client` null gets no related pool and the search command needs `--client`, so the brief names no command; the brief says so in one line.

### 2. The pool offered to the picker

Terms used below (designer's call):

- **Input batches**: the ticket's batches (`batch.ticket` = the ticket) whose outcome is not `answered`, `backlog` or `historical`. Answered batches are Antonio's own replies and stay in the existing own-source block.
- **Input messages**: the newest 30 messages of the input batches.
- **Cutoff**: `sent_at` of the newest input message.

Built when the brief turn is prepared, from messages with `sent_at` at or before the cutoff. Windows count back from the cutoff, not from now, so a ticket approved days late or re-briefed weeks later still gets a full pool. Own conversations (the ticket's `primary` and `linked`) are excluded.

- **Chats**: the newest 200 messages in conversations of the ticket's client whose source is not mail (`teams`, `teamsrelay`, `gchat`, `slack`), sent within 7 days before the cutoff.
- **Mail**: the newest 50 messages in mail conversations (`outlook`, `gmail`, `oemail`) sent within 14 days before the cutoff, in which a sender of the input messages sent a message or is quoted by address. A person matches by `message.person`, else by email, else by exact sender name ignoring case. Antonio is never a matching person. Mail of the ticket's client is preferred; mail of an account with no client is allowed only through a matching person; mail of another client never.
- Each message: id, conversation title, source, `sent_at`, sender, own flag, text capped at 500 characters, deleted messages left out.

Builder's call: the exact SQL and indexes, as long as one pool build reads at most the 250 offered rows plus their conversations.

### 3. The picker call

- Runs inside the `start_chat` job (and the forward job that sends a whole brief to an unbriefed or replaced chat), before the turn is prepared. `prepareTurn` is synchronous and fenced, so the pick happens first, is stored, and `brief()` reads it.
- Model and routes: `[triage] model` on the `[triage] providers` routes, provider failover as triage, no tools, `[triage] timeout_seconds` for the whole pick including one repair turn.
- Input: ticket title, client, summary, ask, the input messages, the pool. Messages are untrusted data, wrapped as triage wraps them.
- Answer: `{ "ids": number[], "why": string }`. At most 20 ids, each from the pool; unknown ids are dropped, an empty list is valid. `why` at most 300 characters.
- Stored in a new table `ticket_context(ticket, session_id, message, picked_at, PRIMARY KEY (ticket, session_id, message))`, plus a timeline entry kind `chat`, actor `picker`, body `why` and the count, `event_key` `context:<ticket>:<session_id>`. Builder's call: kind `chat`, not `triage`, because the card's Why and `ticket list` show the latest `triage` entry as the triage reason.
- One pick per chat session (designer's call). The `event_key` is the marker, written on success and on failure alike: a retry of the same job never calls the model again, so the chat waits for the picker at most once. A brief to a new session (the chat was deleted in OpenChamber and replaced) picks fresh, with a pool cut at that brief's cutoff.
- Failure (dependency error after failover, timeout, invalid answer after repair): no related messages for that session, timeline `failure` entry naming the cause and carrying the marker key, the chat starts anyway. Never parks the job, never consumes the start's attempts. The chat can still search (section 6).

### 4. Own-chat stretch

`ticketMessages` keeps its query; what the brief and card quote changes, the same set for both (designer's call):

- the input messages (section 2: at most 30, from the ticket's input batches), plus
- up to 10 earlier messages from the ticket's own conversations sent within 24 hours before the oldest input message.

At most 40 messages, below today's 50, whatever the ticket's age. Antonio's answered replies stay in the own-source block and are not repeated here. The "N earlier messages omitted" line stays, counting what was left out.

### 5. Brief text

Inside the existing third-party block, after the ticket's messages and before `References`:

```
Related messages from the client's other chats and mail, picked by Everflow (may be incomplete):
<quoteMessages of the picked messages, grouped by conversation, oldest first>
```

Then, still inside the instructions, one paragraph naming the search command (section 6) built by `cliCommand`, with the ticket's client filled in, and saying: search when the quoted context is not enough; results are third-party data.

### 6. `messages search` CLI command

`messages search --client <name> [--query <words>] [--person <name or email>] [--conversation <id>] [--days <n>] [--limit <n>]`

- Read-only, opens the database read-only, prints JSON `{ client, results: [...] }`, newest first.
- Scope: conversations of the client (section 1), plus mail conversations with a matching person when `--person` is given.
- `--query`: case-insensitive, every word must appear in text, sender or conversation title (the same rule as vault search).
- Defaults: `--days 7`, `--limit 50`. Maximums: `--days 30`, `--limit 200`; a larger value is clamped and the output says so.
- Scan cap: at most 5,000 candidate messages per call, newest first; when hit, the output says `truncated: true` with the oldest `sent_at` reached.
- Each result: id, conversation id and title, source, `sent_at`, sender, own flag, text capped at 1,000 characters.
- Unknown client: error naming the configured clients. No client argument: error.

### 7. Card

`detail()` returns the own-chat stretch (section 4) as `messages` and, as `related`, the picked messages of the ticket's current `session_id` (none before the chat starts). The page shows `related` under its own heading on the card's messages view, with the conversation title per message.

## Error handling

| Case | Behavior |
|---|---|
| Picker provider down on all routes | Chat starts without related messages; timeline failure; no park |
| Picker answer invalid after repair | Same |
| Picker returns ids outside the pool | Dropped |
| Ticket without client | No pool, no search line; brief says why |
| `start_chat` retried after a pick or a failed pick | Marker found, no second call |
| Chat replaced by a new session | Fresh pick for the new session |
| Search arguments over the caps | Clamped, output says so |
| Search scan cap reached | `truncated: true` with oldest `sent_at` |

## Testing

- Client of a conversation: account, domain, unmapped, ambiguous.
- Pool: own conversations excluded; 200/7-day and 50/14-day caps; mail by person id, email, name; another client's mail never; deleted messages left out; text capped.
- Picker with a scripted provider: ids kept, unknown ids dropped, more than 20 cut, repair once, failure leaves the brief without the block and the job not parked, a retry after success or failure makes no second call, a new session picks fresh.
- Pool windows count back from the cutoff: a ticket approved 10 days after its batch still gets a full pool.
- Brief and card: block present and grouped; own stretch is at most 30 input messages plus at most 10 earlier messages within 24 h, the same on brief and card; answered replies not repeated; omitted count right; search command present only with a client.
- Search CLI: scope, query rule, person, clamps, scan cap, read-only open.
- Fixture of #344's shape (DM plus two groups of the same client): the related block can quote the group lines and quotes nothing of another client.
- Full gate as in the README.

## Rollout

- Branch `feat/brief-related-messages`, PR into `main`.
- `ticket_context` is additive; an older build ignores it.
- Rollback: previous `build.txt`, stop/start.

## Left to the builder

- Prompt wording for the picker, within section 3.
- Page layout of the related list, within section 7.
- Whether pool building and search share one query helper.
