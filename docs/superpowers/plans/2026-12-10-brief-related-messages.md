# Related messages in the chat brief: implementation plan

**Goal:** the chat brief quotes the ticket's input, a short stretch of its own chat and up to 20 related messages picked from the client's other chats and mail; the chat can search the client's messages through a read-only CLI command.

**Spec:** `docs/superpowers/specs/2026-12-10-brief-related-messages-design.md`

**Tech stack:** TypeScript on Node 26, `node:sqlite`, zod, vitest. No new dependency.

## Global constraints

- Input messages: newest 30 of the ticket's batches whose outcome is not `answered`, `backlog`, `historical`. Stretch: at most 10 earlier own messages within 24 h before the oldest input.
- Pool: chats 200 / 7 days, mail 50 / 14 days, both counted back from the cutoff; text 500 characters; own conversations, deleted and empty messages left out.
- Picker: triage model and routes, no tools, `[triage] timeout_seconds` for the whole pick, one repair turn, at most 20 ids from the pool, why at most 300 characters.
- One pick per chat session; the marker is the timeline `event_key` `context:<ticket>:<session>`, written on success and failure.
- Search: `--days` 7 (max 30), `--limit` 50 (max 200), scan cap 5,000, text 1,000 characters, database opened read-only.
- Another client's messages never reach a pool or a search result.

## Review focus

1. A ticket whose client is null or not configured: no pool, no model call, no search command, the brief says so.
2. A failed or invalid pick: chat starts, job not parked, no second model call on retry.
3. A conversation whose account maps to two clients: in no pool, never in a search.
4. Answered replies already quoted in the own-source block are not quoted twice in the brief.
5. A read-only `ticket show` on a database without `ticket_context`: no crash.

## Tasks

### Task 1: storage and own stretch

- `src/core/db.ts`: `ticket_context(ticket, session_id, message, picked_at)` created in `openDb`, additive.
- `src/core/tickets.ts`: `briefMessages(db, ticket): { messages: Message[]; omitted: number }`, `pickedMessages(db, ticket, session): RelatedMessage[]`; `detail()` returns `messages` (stretch, newest first) and `related`. `TICKET_MESSAGES` removed.
- Tests: `tests/tickets.test.ts` (replace the 50-message test), `tests/related.test.ts` stretch cases.

### Task 2: pool, picker, search

- `src/core/related.ts`: `conversationClient`, `relatedPool`, `pick`, `savePick`, `picked`, `searchMessages`.
- Picker timeline entries use kind `chat` (success) or `failure`, actor `picker`, so the card's triage reason is unaffected (designer's call; the spec said `triage`).
- Tests: `tests/related.test.ts`.

### Task 3: brief and chat start

- `src/core/chat.ts`: `input()` picks before `prepareTurn` for a brief (start, or forward to an unbriefed or replaced chat); `brief()` quotes the stretch, the related block and the search command. `ChatOptions` gains `fetch` and `providers`.
- Tests: `tests/chat.test.ts` (replace the 50-message test), `tests/related.test.ts` chat cases.

### Task 4: CLI, page, docs

- `src/cli.ts`: `messages search` parsing and read-only run.
- `src/lib/web-types.ts`, `src/web/state.ts`, `src/components/tickets/ticket-card.tsx`: `related` on the card, shown under its own heading.
- README: brief contents and the search command.
- Tests: CLI parsing, UI fixture.
