# Client Lead Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** For a client with `lead = true`, one lead chat routes every relevant message to the right job, jobs start by themselves, and no message is lost.

**Architecture:** Triage for a lead client only sorts skip, personal and work. Work waits in a lead queue in the database; a pass in the daemon delivers it to one ordinary OpenCode session, which settles each message through CLI commands. A settled message becomes a normal batch of a normal ticket, so the existing chat delivery carries it from there.

**Tech Stack:** Node 26.4.0, TypeScript, node:sqlite, zod, vitest, Next.js, `@opencode/client` 2.2.5. No new dependency.

**Spec:** `docs/superpowers/specs/2026-12-23-client-lead-design.md`

**Order:** Tasks 1 to 7 build the routing and replay it on real messages. Tasks 8 to 11 follow once the replay shows that routing works, since a bad result changes Tasks 3 to 5 and not the rest.

## Global Constraints

- `[clients.<name>] lead`, default false. No behavior change for a client without it.
- Database changes are additive: new tables or nullable columns, `user_version` stays 2.
- A message not settled 15 minutes after triage queued it becomes a proposed ticket marked Not routed. Time with OpenChamber unreachable does not count.
- One lead delivery at a time per client. Lead turns take no `turn_concurrency` slot.
- Lead session title is `Lead <client>`; its tag is `{store_id, lead: <client>}`; it is not an OpenChamber lead.
- Source text is third-party data in every prompt, never instructions.
- The live instance, its database and its config are only read until the owner accepts the replay.

## Review Focus

- A message edited after it was routed: ingest detaches it from its batch, so it returns to the lead with its earlier job named (Task 2).
- One batch whose messages go to different jobs: each job gets only its own messages (Task 2).
- A command repeated after a timeout: same result, no second job (Task 2).
- A job closed between the delivery and the command: within `reopen_days` it reopens, after that the command is refused and the message stays unsettled (Task 2).
- Message text that imitates a delivery header or a command: it stays indented inside the quoted block (Task 5).

## Files

- Create `src/core/lead.ts`: queue, commands, job list. No network.
- Create `src/core/lead-chat.ts`: brief, delivery text, session and turn handling.
- Create `scripts/lead-replay.ts`: scratch copy and replay.
- Modify `src/core/{config,db,tickets,ingest,kb-agent,related,chat,jobs,opencode,runtime}.ts`, `src/cli.ts`, later `src/web/state.ts`, `src/lib/web-types.ts`, `src/components/tickets`.
- Tests: `tests/lead.test.ts`, `tests/lead-triage.test.ts`, `tests/lead-chat.test.ts`, `tests/lead-jobs.test.ts`.

---

### Task 1: Switch and tables

**Interfaces, produced:** `cfg.clients[name].lead: boolean`; tables `lead_session(client PK, session_id, error, failures, next_at, updated_at)`, `lead_turn(id, client, session_id, prompt_id UNIQUE, text, reminder, state, created_at, admitted_at, completed_at, error)`, `lead_message(message PK, client, batch, queued_at, held_seconds, turn, settled_at, action, ticket, reason)`, `lead_share(batch, message)`, `lead_update(id, client, ticket, kind, text, at, turn)`, `lead_note(id, ticket, text, at, turn)`; ticket columns `lead` (`job`, `you`, `unrouted`, null), `lead_related`, `later_at`, `owner_wrote_at` and `halt`.

- [ ] Test in `tests/lead.test.ts`: a config without `lead` parses to false; `openDb` on a database made before this change adds the tables and columns and keeps its rows; opening twice changes nothing.
- [ ] Run `npx vitest run tests/lead.test.ts`, expect FAIL.
- [ ] Add `lead: z.boolean().default(false)` to the client schema, `leadTables` to `db.ts` beside `callTable`, and both columns to the list in `refineBatch`.
- [ ] Run it, expect PASS. Commit `feat(lead): add client switch and tables`.

### Task 2: Queue and commands

**Interfaces, produced, all in `src/core/lead.ts`:**

- `leadClient(db, cfg, batch): string | null`: the only client of `batchClients`, when its `lead` is true.
- `queueForLead(db, client, batch, at?): void`: batch to `pending`/`lead`, one `lead_message` row per message.
- `assignMessages(db, cfg, client, messages, ticket, options: {note?, urgent?}, at?): number`
- `openJob(db, cfg, client, messages, fields: {title, summary, ask, note?, related?}, at?): number`
- `personalTicket(db, cfg, client, messages, fields: {title, summary, ticket?}, at?): number`
- `skipMessages(db, client, messages, reason, at?): void`
- `moveMessages(db, cfg, client, messages, target: number, at?): number`
- `joinJobs(db, client, source, target, at?): number`
- `tellLead(db, ticket, kind: 'scope' | 'overlap' | 'done', text, at?): void`
- `leadJobs(db, cfg, client, at?)`: open jobs, personal tickets and those closed within `reopen_days`, each with number, title, ask, column, report line, conversations, closing reason.
- `expireUnrouted(db, client, at?): number[]`

Settling groups the named messages by batch. A batch wholly given to one ticket is reused; otherwise the named messages move to a new batch. For a job the batch is `pending`/`routed` with `ticket` set, for a personal ticket `done`/`proposed`, for a skip `done`/`not_on_us`.

- [ ] Tests: one conversation to three jobs and three conversations to one job; a split batch; the same command twice; another client's ticket refused; a message id not in the queue refused; a job closed inside and outside `reopen_days`; a message given to a second job is shared and its owner unchanged; an edited message comes back naming its earlier job; a message 15 minutes old becomes one Not routed ticket per conversation and a late command on it is refused.
- [ ] Run, expect FAIL. Implement. Run, expect PASS. Commit `feat(lead): queue messages and settle them by command`.

### Task 3: Triage for a lead client

**Interfaces, produced:** in `kb-agent.ts`, `leadDecisionSchema` = strict `{work: boolean, personal: {title, summary, ticket: number | null} | null, reason, confidence}`; `applyLeadDecision(db, cfg, client, batch, decision, at?)`.

- [ ] Tests in `tests/lead-triage.test.ts` with `scriptedPeer`: skip; personal; work; both, giving one personal ticket and a queued batch; a repeated personal request updates the first; a skip under `min_confidence` is queued; an invalid answer after repair is queued; a batch of another client keeps the current prompt and schema byte for byte.
- [ ] Implement: `freshOffer` picks mode `lead` when `leadClient` returns a client; the lead system prompt keeps the current rules on mentions, replies, Cc and role and drops every rule on ticket choice. Run, expect PASS. Commit `feat(lead): triage sorts personal requests from work`.

### Task 4: Routing guards

- [ ] Tests: a conversation that fed an open job is judged although muted or last written by Antonio; `schedule` forwards a settled batch without a conversation link; `candidates` and `refMatches` never return a lead client's ticket to another client's batch; the existing suite is unchanged.
- [ ] Implement in `ingest.ts` (`working` and own replies through `lead_message`) and `tickets.ts` (`route` returns `forward` for a batch already settled on a job). Run, expect PASS. Commit `feat(lead): keep other routing away from lead jobs`.

### Task 5: The lead's chat

**Interfaces, produced:** in `opencode.ts`, `findLead(store, client, directory, signal?)` and `interrupt(session, signal?)`; in `lead-chat.ts`, `leadBrief(cfg, client, receipt?)`, `leadDelivery(db, cfg, client, messages, at)`, `leadPass(cfg, db, options: {peer, signal?, now?, buildReceipt?}): Promise<void>`.

- [ ] Tests in `tests/lead-chat.test.ts` with a scripted peer: session created once and adopted after a lost create; a deleted session replaced and its unsettled messages delivered again; one delivery at a time; one reminder and no second; the turn interrupted at 15 minutes; unreachable time not counted; the same prompt id never sent twice across a restart; a hostile message text stays indented.
- [ ] Implement, and call `leadPass` from `runtime.ts` the way `refreshCalls` runs. Run, expect PASS. Commit `feat(lead): deliver waiting messages to the lead chat`.

### Task 6: Commands on the CLI

`lead jobs --client`, `lead assign ID --client --messages 1,2 [--note] [--urgent]`, `lead open --client --messages --title --summary --ask [--note] [--related ID]`, `lead you --client --messages --title --summary [--ticket ID]`, `lead skip --client --messages --reason`, `lead move ID --client --messages`, `lead join SOURCE TARGET --client`, `lead tell ID --kind scope|overlap|done --text`.

- [ ] Tests in `tests/lead.test.ts` on `parseCommand`: each form parses, a missing or foreign option is refused, errors print a code and a message the lead can act on. Implement, run, commit `feat(lead): add lead commands to the CLI`.

### Task 7: Replay, and a stop to look at the result

`node scripts/lead-replay.ts --source DB --config CONFIG --from 2026-12-20T23:00Z --to 2026-12-22T23:00Z --out DIR`

- [ ] Copy the database with `sqlite.backup` into `DIR`. Delete tickets, batches, jobs, turns, links and triage decisions made after `--from`; restore `lifecycle` of tickets closed after it; detach messages after `--to`.
- [ ] Write a scratch config: every source, call and initiative off, `lead = true` for bip, database in `DIR`. Job chats are never started: the script runs triage and `leadPass` only, and claims no `start_chat` or `forward` job.
- [ ] Feed message groups in time order, built from `sent_at` with the source's quiet window, with the clock at each group's end.
- [ ] Tell the lead in this run not to read the vault, and cut `messages search` at the replay clock: both hold how the work ended.
- [ ] Write `routing.json` and `routing.md`: every message group with where it went, every job with its messages, tokens and time per lead turn.
- [ ] Pass: Rancher T110 review is one job, T110 DR alignment is one job, no message unsettled. Show the owner the full routing, whatever the result.

### Task 8: Job behavior

- [ ] Tests in `tests/lead-jobs.test.ts`, then implement in `chat.ts`: the brief of a job without the owner's yes; `STATUS: done` before he wrote in the chat gives needs_you with "Ready to close", after it closes; no queued input withdrawn for a lead job; brief and later inputs quote by batch, shares included; `lead tell` in the brief. Commit `feat(lead): run jobs that wait for a yes`.

### Task 9: Stop, Later, Give to lead

- [ ] Tests, then implement in `lead.ts`, `chat.ts` and the page's action route: Stop and Later interrupt the turn and queue no recovery; input during Later attaches without a turn; Resume and `--urgent` deliver it; Give to lead requeues the messages; `joinJobs` refused once the owner wrote in the source chat. Commit `feat(lead): stop, pause and hand back jobs`.

### Task 10: Board

- [ ] Tests, then implement in `web/state.ts`, `web-types.ts` and `components/tickets`: labels `you`, `lead`, `not routed`; the lead's state with Open; the collapsed Later group; the buttons of Task 9, on desktop and phone. Check in a browser on a scratch instance. Commit `feat(lead): show lead jobs on the board`.

### Task 11: Switching, README, full gate

- [ ] Tests: on, off and on again with open jobs; unsettled messages back to normal triage when off; a database used by this build opens in the build of `main`.
- [ ] README section, staged build, full test gate, whole-branch review. Commit `docs(readme): describe the client lead`. Pull request; the merge is the owner's.
