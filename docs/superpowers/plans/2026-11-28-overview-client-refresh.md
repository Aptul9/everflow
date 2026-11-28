# Overview per-client refresh with ticket reconcile Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refresh on the Overview runs one client, closes stale AI tickets with a cited reason, and the summary says what Antonio owes and whom to push.

**Architecture:** Same one-shot provider calls as today (`complete` in `src/core/initiatives.ts`), with richer inputs, a third call (reconcile) run first, per-client request and running marks in the `setting` table, a prior-state snapshot on tickets closed by refresh so Restore puts them back exactly.

**Tech Stack:** TypeScript on Node 26 (`node:sqlite`), zod, Next.js page with React, vitest.

**Spec:** `docs/superpowers/specs/2026-11-28-overview-refresh-design.md`

## Global Constraints

- No tools offered to the provider; same routes and model as today (`overviewModel`).
- Every applied item cites an offered id (`L`, `S`, `R`); anything else is dropped and counted.
- Only tickets with `origin = 'ai'`, `session_id IS NULL`, `merged_into IS NULL` are touched by reconcile.
- A Refresh of one client writes no setting key and no ticket of another client.
- Log cap 300 entries; section caps 20,000 characters each, 100,000 total; `status` keeps its end, other sections their start.
- Related notes: 12,000 characters each (end kept), 60,000 total, ids `R1`, `R2`, ...
- Summary: `now` 2 to 5 lines, `you` 0 to 6, `push` 0 to 8.
- Dates in model text day first (27/11); prompts in English; no meeting proposals.
- Code style of the surrounding files: dense one-line statements, sparse comments, no docstrings.

## Review Focus

- A verdict for a ticket of another initiative or client: ignored (test in Task 4).
- A verdict on a ticket that has a chat, or `origin` null: ignored (Task 4).
- Two verdicts for the same ticket in one answer: the first applies, the second is dropped (Task 4).
- Restore after the ticket changed again (already reopened or merged): refused with `ticket.conflict` (Task 3).
- `recent` glob matching nothing, or a related path missing: skipped, run goes on (Task 1).

---

### Task 1: Inputs: section caps, log cap, related and recent notes

**Files:**
- Modify: `src/core/initiatives.ts` (`MAX_ENTRIES`, `noteSectionList`, new `relatedNotes`)
- Modify: `src/core/config.ts:88-95` (initiative `recent`)
- Test: `tests/initiatives.test.ts`

**Interfaces:**
- Produces: `noteSectionList(text: string): { id: string; title: string; text: string }[]` (caps per Global Constraints, `status` tail rule), `relatedNotes(cfg: Config, id: string): { id: string; path: string; text: string }[]`, `noteContext(...)` result gains `total: number` (entries in window before the cap).
- Config: `recent?: { glob: string; count: number }` on an initiative; `glob` relative Markdown pattern inside the vault (`*` within one path segment only), `count` 1 to 10.

- [ ] **Step 1: Write failing tests**
  - `noteSectionList keeps the end of a long status and the start of other long sections`: status of 25,000 chars ending `NEWEST`, goal of 25,000 chars starting `FIRST` gives status text of 20,000 chars ending `NEWEST`, goal of 20,000 chars starting `FIRST`.
  - `noteContext caps at 300 entries and reports the total`: 320 dated entries in window give `entries.length === 300`, `total === 320`.
  - `relatedNotes reads related paths then the newest recent matches, skipping missing files`: related `['02_Areas/a.md', '02_Areas/missing.md']`, recent `{ glob: '02_Areas/m-*.md', count: 2 }` with files `m-2026-11-25.md`, `m-2026-11-26.md`, `m-2026-11-27.md` gives ids `R1..R3` with paths `a.md`, `m-2026-11-27.md`, `m-2026-11-26.md`; a 15,000-char note is cut to its last 12,000.
  - Config: `recent` with `../x.md` glob is refused by `loadConfig`.
- [ ] **Step 2: Run** `npx vitest run tests/initiatives.test.ts` and expect the new tests to fail.
- [ ] **Step 3: Implement** in `initiatives.ts` and `config.ts`. Glob: list the directory of the pattern with `readdirSync`, match the file part with a regex built from `*`, sort names descending, then mtime descending. Reuse `vaultNote` for reading.
- [ ] **Step 4: Run** the file again, all pass; `npm run typecheck` clean.
- [ ] **Step 5: Commit** `feat(overview): read status, related and recent notes into refresh inputs`

### Task 2: Per-client request, due and run

**Files:**
- Modify: `src/core/initiative-state.ts` (`requestRefresh`, `readInitiatives`), `src/core/initiatives.ts` (`refreshDue`, `refreshInitiatives`), `src/core/runtime.ts:417-422`, `src/web/api.ts:149-159`, `src/lib/web-types.ts` (`InitiativesState`)
- Test: `tests/initiatives.test.ts`, `tests/web.test.ts` (route body)

**Interfaces:**
- Produces: `requestRefresh(db, client: string): void` writing `initiatives.requested:<client>`; `refreshDue(db, cfg, at?): string[]` (clients due, sorted; all clients when the daily slot is due); `RefreshOptions.clients?: string[]` (undefined = all); `InitiativesState.clients: Record<string, { requested: boolean; refreshing: boolean; at: string | null }>` replacing top-level `requested` and `refreshing`.
- Running mark `initiatives.running:<client>` per client in the run; `initiatives.scheduled` written only when the run covered every client. The old `initiatives.requested` key, if present after deploy, counts as a request for all clients and is deleted by the run.
- API: `POST /api/initiatives/refresh` body `{ client: string }` (strict); 409 `initiatives.none` when that client has no initiative; `seen` keeps the empty body.

- [ ] **Step 1: Write failing tests**
  - `a refresh request for one client runs only that client's initiatives`: initiatives `demo` (acme) and `other` (beta); `requestRefresh(db, 'acme')`; `refreshDue` returns `['acme']`; after `refreshInitiatives(cfg, db, { clients: ['acme'], providers })` the setting `initiative:other` does not exist, `initiatives.scheduled` does not exist, `readInitiatives(...).clients.acme.requested === false`.
  - `the daily slot returns every client and the run marks the day`: no request, 2026-11-18T07:00Z gives `['acme', 'beta']`; after the run, `refreshDue` gives `[]`.
  - Update existing tests from `toBe(true)` / `toBe(false)` to `toEqual(['acme'])` / `toEqual([])` and `state.requested` to `state.clients.acme.requested`.
  - Web: refresh with `{ client: 'acme' }` gives 200 and the setting `initiatives.requested:acme`; with `{ client: 'nobody' }` gives 409.
- [ ] **Step 2: Run** both files, expect failures.
- [ ] **Step 3: Implement.** Runtime: `const clients = refreshDue(db, cfg); if (!clients.length) return;` then pass `clients`. A run that is not daily covers only requested clients; the daily slot result takes precedence when both apply.
- [ ] **Step 4: Run** both files and `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(overview): refresh one client at a time`

### Task 3: Refresh close and exact restore on tickets

**Files:**
- Modify: `src/core/db.ts:238-241` (column `prior`), `src/core/tickets.ts` (`finishTicket` actor, `refreshClose`, `restorable`, `restoreTicket`), `src/lib/web-types.ts:53-55`, `src/web/state.ts:49`
- Test: `tests/tickets.test.ts`

**Interfaces:**
- Produces: `refreshClose(db, ticket: number, kind: 'done' | 'dismissed', reason: string, at?: string): boolean` (false when ineligible or already closed). Saves `prior` = JSON `{ lifecycle, report, report_line, report_at, approved_at, title, closed_at, last_activity_at }`, then `finishTicket` with actor `'overview'`, sets `dismissed_by = 'overview_refresh'`. `Actor` gains `'overview'`.
- `restorable(row)` true also for `dismissed_by === 'overview_refresh'` with `lifecycle` done or dismissed, `session_id` null, `merged_into` null, `prior` not null (approved allowed).
- `restoreTicket` for `overview_refresh`: writes every `prior` field back, clears `closed_at`, `dismissed_by`, `prior`, `cleared_at`; timeline `Restored: closed by the Overview refresh`. `overview_chat` path unchanged.
- `TicketCard.dismissed_by: 'overview_chat' | 'overview_refresh' | null`.

- [ ] **Step 1: Write failing tests**
  - `refresh close then restore puts a wait back with its start day`: wait created via `createTicket` with `waiting: { who: 'Rashid', what: 'SAP export', since: '2026-11-13' }`, `origin: 'ai'`; `refreshClose(db, id, 'dismissed', 'Duplicate of #2: same export')`; row `lifecycle 'dismissed'`, `dismissed_by 'overview_refresh'`, `report_line 'Duplicate of #2: same export'`; `restorable` true; after `restoreTicket` row equals its pre-close values for `lifecycle, report, report_line, report_at, approved_at, title` and `prior` is null.
  - Same for a done proposal (`kind 'done'`) and a Needs you ticket.
  - `refresh close refuses a ticket with a chat or not from AI`: returns false, row unchanged.
  - `restore refuses a refresh close that was merged since`: `ticket.conflict`.
- [ ] **Step 2: Run** `npx vitest run tests/tickets.test.ts`, expect failures.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file, `tests/web-state.test.ts`, typecheck.
- [ ] **Step 5: Commit** `feat(tickets): close from the overview refresh and restore exactly`

### Task 4: Reconcile call

**Files:**
- Modify: `src/core/initiatives.ts` (new prompt `reconciler`, `reconcileTickets`)
- Test: `tests/initiatives.test.ts`

**Interfaces:**
- Consumes: Task 1 inputs, Task 3 `refreshClose`, existing `becomeWait`, `waitAnswered`, `waitKey`, `waitTexts`, `complete`.
- Produces: `reconcileTickets(cfg, db, id, options): Promise<Reconciled>` with `interface Reconciled { closed: number[]; reworded: number[]; waits: number[]; answered: number[]; dropped: number }`.
- Model input: `{ kind: 'untrusted_initiative_data', today, initiative, note: sections, related, log, tickets }`, tickets = eligible open tickets of the initiative as `{ id: 'T<n>', lifecycle, report, report_line, created, title, summary, ask }`.
- Model output: `{"verdicts":[{ticket, verdict, reason, src, keep?, title?, who?, what?}]}`, verdicts `done | obsolete | duplicate | reword | wait | answered`.
- Apply rules (spec section 4): done → `refreshClose(..., 'done', 'Done: <reason> (<first cited source label>)')`; obsolete → `'dismissed'`, `'Obsolete: ...'`; duplicate → `'dismissed'`, `'Duplicate of #<keep>: <reason>'`, keep must be eligible, open and not closed earlier in this answer; reword → `UPDATE ticket SET title` (max 120) plus timeline comment `Retitled by the Overview refresh: <reason>`; wait → needs `who`, `what`, exactly one cited `L`, applied with `becomeWait(..., { waiting: { who, what, since: entry.date }, title: waitTexts(...).title, question: false }, waitKey(...))`; answered → one cited `L` with date ≥ `report_at` day, `waitAnswered(db, n, 'Answered dd/mm: <entry text>', ...)`. Source label: log entry `date time`, section title, or related note file name.
- One repair turn on invalid JSON, then `InvalidSummary`.

- [ ] **Step 1: Write failing tests** (scripted peer as the existing tests)
  - `reconcile closes done and obsolete AI tickets with their cited source and leaves the rest`: tickets T1 proposed 'Push repo', T2 wait, T3 proposed with `session_id`, T4 `origin` null; verdicts done T1 src L1, obsolete T2 src S2, done T3 src L1, done T4 src L1; result `closed [1, 2]`; T1 `lifecycle 'done'`, `report_line` starts `Done: `; T3 and T4 unchanged.
  - `a verdict citing nothing offered, a duplicate of a closed ticket, or a second verdict on the same ticket is dropped`: `dropped === 3`.
  - `wait and answered verdicts need their data`: wait without `who` dropped; wait with `who, what, src ['L2']` gives `report 'waiting_them'`, `report_at` 2026-11-17; answered citing L3 (before the wait) dropped.
  - `reconcile only sees and touches the initiative's own tickets`: a ticket of initiative `other` is not in the request's `tickets` and a verdict on it is ignored.
  - `reword changes only the title`.
- [ ] **Step 2: Run**, expect failures.
- [ ] **Step 3: Implement** `reconcileTickets` and the prompt (rules of spec section 4 in plain English, same register as `proposer`).
- [ ] **Step 4: Run**, all pass.
- [ ] **Step 5: Commit** `feat(overview): reconcile open AI tickets against the note`

### Task 5: Run order, proposer history, summary you and push

**Files:**
- Modify: `src/core/initiatives.ts` (`refreshInitiatives`, `summarize`, `parseSummary`, `system`, `proposeTickets` existing list), `src/lib/web-types.ts` (`InitiativeSummary`)
- Test: `tests/initiatives.test.ts`

**Interfaces:**
- `InitiativeSummary` gains `you: { text: string; why: string; sources: InitiativeSource[] }[]`, `push: { who: string; what: string; asked: string; days: number; sources: InitiativeSource[] }[]` (sorted by `days` desc), `total: number` (log entries in window). `asked` is the date of the first cited `L` source; items without one are dropped.
- Summary input adds `note` (sections incl. status), `related`; `offered` map gains `S` and `R` ids.
- Run per initiative: `reconcileTickets` (outcome to `initiative.reconciled:<id>` as `{ at, ...Reconciled, error }`), then `summarize`, then `proposeTickets`. A failed reconcile is recorded and the rest goes on.
- `proposeTickets` existing list: open tickets plus those closed with `dismissed_by = 'overview_refresh'` in the window, each with `closed_reason`.

- [ ] **Step 1: Write failing tests**
  - `the run reconciles first, then summarizes and proposes`: requests in order with systems containing the reconcile prompt marker, `overview of one initiative`, `ticket list of one initiative`.
  - `parseSummary keeps you and push lines with a source and computes waiting days`: push `{ who: 'Rashid', what: 'SAP export', src: ['L3'] }` with L3 dated 2026-11-11 and today 2026-11-18 gives `days 5`; push citing only `S1` dropped and counted in `rejected`.
  - `a failed reconcile is recorded and the summary still lands`.
  - `the proposer sees tickets the refresh closed, with the reason`.
- [ ] **Step 2: Run**, expect failures.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the file and the whole suite `npx vitest run`.
- [ ] **Step 5: Commit** `feat(overview): summary lists what Antonio owes and whom to push`

### Task 6: Page: per-client Refresh, On you, Push, badges

**Files:**
- Modify: `src/components/initiatives/initiatives-page.tsx`, `src/components/tickets/ticket-card.tsx:334-336`, `src/web/state.ts` (card `fresh`), `src/lib/web-types.ts` (`TicketCard.fresh`)
- Test: `tests/ui/initiatives-page.test.tsx`, `tests/ui/ticket-board.test.tsx`, `tests/ui/fixtures.ts`

**Interfaces:**
- `TicketCard.fresh: 'new' | 'updated' | null`: `new` when the id is in the latest `initiative.proposed:<id>` tickets or waits, `updated` when in the latest `initiative.reconciled:<id>` reworded, waits or answered; null otherwise and for tickets without an initiative.
- Refresh button label `Refresh <client>` (client as configured, first letter upper case), posts `{ client }`, busy and "Updated" from `state.clients[client]`.
- Detail: after the headline, `Now`, `On you`, `Push` blocks; Push rows `who: what` with `Nd` (working days) and the asked date; an empty block is not shown. Log line: `N log entries read` or `N of M log entries read` when cut.
- Card badges: `new` / `updated` (outline); `overview_refresh` close shows badge `refresh` with the reason as title.

- [ ] **Step 1: Write failing tests**: page posts `{ client: 'acme' }` on Refresh; label `Refresh Acme`; On you and Push render with `5d`; card shows `new` badge; restore button shows on an `overview_refresh` done card.
- [ ] **Step 2: Run** the UI tests, expect failures.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** UI tests, typecheck.
- [ ] **Step 5: Commit** `feat(overview): per-client refresh button, on you and push blocks, ticket badges`

### Task 7: Docs, instance config, gate

**Files:**
- Modify: `README.md` (section `## Overview`), `deploy/vm/config.toml` (`[initiatives.serco-eunify]` `related`, `recent`)

- [ ] **Step 1:** README Overview: per-client Refresh, reconcile rules, inputs and caps, restore, summary blocks. One line per paragraph, no hard wrap.
- [ ] **Step 2:** Serco config: `related = ["02_Areas/serco/eunify-dummy-users.md", "02_Areas/serco/eunify-uam-daily-report.md"]`, `recent = { glob = "02_Areas/serco/serco-eunify-meetings-*.md", count = 3 }`. Check the paths exist in the vault first.
- [ ] **Step 3:** `npm run typecheck` and `npx vitest run`: all pass (README-receipt tests per `## Test gates` if their env is set; otherwise note them as not run).
- [ ] **Step 4: Commit** `docs(overview): per-client refresh and reconcile`

### Task 8: Dry acceptance on a copy of the live data

- [ ] **Step 1:** On oe-vm, copy `everflow.db` to a scratch folder; run `reconcileTickets` and `summarize` for `serco-eunify` from the branch build against the copy with the instance providers, no write to the live DB.
- [ ] **Step 2:** Compare with `serco-agent-baseline.md`: closes ≥ 25 of its 35, none of its 11 keeps closed, Spiros content-load ask in `you`, Rashid/Katie first or second in `push`. Record the numbers.
- [ ] **Step 3:** Push branch, open PR (empty body). Deploy and the live Refresh wait for Antonio's yes.
