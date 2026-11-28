---
created: 2026-11-28
status: design, builder check done, waiting for approval
repo: Aptul9/everflow, base main (5f1bde2)
target path in repo: docs/superpowers/specs/2026-11-28-overview-refresh-design.md
---

# Everflow: per-client Overview refresh that also retires stale tickets

## Intent

Antonio presses Refresh on one client (Serco) and the Overview then shows that client as it stands: what is going on, what he owes, whom to push. The tickets of the client show what this run added, and nothing that the note shows as done, answered or overtaken. Old proposals stop piling up without him clicking through them.

## Current state (main 5f1bde2, live on oe-vm)

- Refresh writes one setting, `initiatives.requested` (`requestRefresh`, `src/core/initiative-state.ts`). The daemon (`refreshOverview`, `src/core/runtime.ts`) then runs `refreshInitiatives` (`src/core/initiatives.ts`) over every configured initiative, two provider calls each: `summarize` and, with `[overview] propose_tickets`, `proposeTickets`. The 2026-11-28 11:24 run on Serco also added 9 proposed tickets and 4 waits to tesco, roar and avvale.
- `summarize` input: note `## Goal`, open `## Blockers`, dated `## Log` entries of the last `window_days` (21) capped at `MAX_ENTRIES` 150 newest, the client's tickets. No `## Status`, no related notes. Serco had 230 entries in the window; 80 were dropped without a sign on the page.
- `proposeTickets` input: every section except the log, each cut at `NOTE_SECTION_CHARS` 6,000 from the start, 60,000 total. Serco `## Status` is 43,699 characters written oldest first, so the proposer sees October only; `## Blockers` (15,924) is cut too.
- The proposer can only create a ticket, turn a proposed ticket into a wait, or move a wait to Needs you (`waitAnswered`). Nothing closes a ticket. Serco had 55 open tickets on 2026-11-28, all `origin` `ai`, none with a chat; 15 proposals from 2026-11-22 never touched.
- The same run moved #249 (E5 on the ten dummies) to Needs you although the log shows it done.
- Closing paths exist: `close` and `dismiss` (`src/core/tickets.ts`, `finishTicket`), `dismissFromChat` with `dismissed_by = 'overview_chat'`, `restorable` and `restoreTicket` for those.
- `[initiatives.<id>] related` (up to 10 vault paths) exists in config and feeds the client chat brief only.

## Reference run

A read-only agent (whole note, linked meeting and topic notes, the 55 tickets) produced on 2026-11-28 a status, an "on Antonio" list, a push table and a verdict per ticket: 11 keep, 10 done, 19 obsolete, 6 duplicate, 9 reword. Spot checks of #122, #150, #255 against the log were correct. The file stays out of the repo (client data): `C:\Users\Antonio\AppData\Local\Temp\opencode\serco-agent-baseline.md`, tickets in `serco-open-tickets.json` beside it. It is the acceptance reference below.

## Goals

1. Refresh acts on one client: the client of the initiative open on the page, all initiatives of that client, nothing else.
2. Each run retires stale AI tickets on its own: done, obsolete and duplicate ones close with a reason and the log entry or note section behind it; wrong titles or states get corrected.
3. The summary carries the big picture plus two lists: steps Antonio owes, people to push with the days they have waited.
4. Tickets added by the latest run are visible as new.

## Non-goals

- An agent with tools doing the refresh (approach A, rejected for now).
- Changes to the schedule or timing of automatic runs; a later piece of work.
- Reading mailboxes, Teams or Jira; the vault is the only source.
- Restructuring the vault notes.

## Anti-goals (a failure even if it runs)

- A ticket closed while the note shows it still open.
- Churn: the same work closed by one run and proposed again by the next.
- A Refresh on one client touching another client's tickets or summary.
- A ticket with a chat, or one Antonio created, closed by the run.

## Approaches

| | Approach | Trade-off | Outcome |
|---|---|---|---|
| A | Headless OpenCode agent per client with the client-chat brief and CLI writes | Best verdicts (reads linked notes freely), minutes per client, an agent that writes | Rejected for now |
| B | Keep one-shot calls, fix their inputs, add a reconcile call | Cheap and predictable, no tools; linked notes only through `related` | **Chosen** |
| C | One-shot daily, agent on manual Refresh | Two engines to keep in step | Rejected |

## Design

### 1. Per-client request and run

- `POST /api/initiatives/refresh` takes `{ "client": "<client>" }`; 409 when the client has no initiative.
- Request mark per client: setting `initiatives.requested:<client>`; running mark `initiatives.running:<client>`. `readInitiatives` reports `requested` and `refreshing` per client.
- `refreshDue` returns the clients due: those requested, or all clients when the daily weekday slot is due (unchanged rule: weekdays from `[overview] hour`, once a day, retry 30 min after a failure).
- `refreshInitiatives(cfg, db, clients)` runs only the initiatives of the given clients. One run at a time as today; a client requested while another runs waits for the next tick.
- The daily `initiatives.scheduled` mark is written only by a run that covered all clients.
- Page: the Refresh button sends the selected initiative's client and its label says so ("Refresh Serco"); the busy state and "Updated" time are per client.

### 2. Order of calls per initiative

reconcile, then summarize, then propose. Summary and proposer then see the cleaned ticket list. Three provider calls per initiative on the same routes and model as today. A failed reconcile is recorded and the run goes on with summarize and propose, as a failed proposal does today.

### 3. Inputs

- Log: cap raised from 150 to 300 entries in the window; when entries are cut the page line reads "N of M log entries read".
- Note sections for summary, reconcile and proposer: `## Status` included. A section longer than its cap keeps its end when it is `status` (written oldest first) and its start otherwise. Caps: 20,000 characters a section, 100,000 in all. (My call; the builder may tune the numbers, not the tail rule.)
- Related notes: `[initiatives.<id>] related` files offered to reconcile and summary as sections `R1`, `R2`, ... (12,000 characters each, newest end kept, 60,000 in all). (My call, from "automated as much as possible":) `related` also accepts a vault glob with a count, so new meeting notes come in without config edits: new key `[initiatives.<id>] recent = { glob = "02_Areas/serco/serco-eunify-meetings-*.md", count = 3 }`, newest by file name then mtime, added after the fixed `related` paths. For Serco: `related` = `02_Areas/serco/eunify-dummy-users.md`, `02_Areas/serco/eunify-uam-daily-report.md`; `recent = { glob = "01_Projects/serco/serco-eunify-meetings-*.md", count = 3 }` (the meeting notes live under `01_Projects/serco/`). The instance config is edited in `deploy/vm/config.toml`.

### 4. Reconcile call

- Input: the initiative's open tickets with id, lifecycle, report, report line, created, title, summary, ask; the sections, related notes and log entries above; today.
- Output, one JSON object: `{"verdicts":[{"ticket":"T150","verdict":"done|obsolete|duplicate|reword|wait|answered","reason":"...","src":["L12"],"keep":"T128","title":"...","who":"...","what":"..."}]}`. Keep is the default and is not returned.
- State moves allowed (my call), each with the data the existing path needs; a verdict missing it is dropped:
  - `wait`: proposed ticket to waiting on others through `becomeWait`. Needs `who`, `what` and exactly one cited `L` entry, which gives the asked date and the wait key (`waitKey`), checked as proposer waits are.
  - `answered`: waiting on others to Needs you through `waitAnswered`. Needs one cited `L` entry dated on or after the wait's `report_at`; the answer line is built from it as the proposer does.
  - Needs you back to waiting on others: not allowed.
  - `reword`: title only.
- Each verdict must cite at least one offered `L`, `S` or `R` id, else it is dropped and counted (same rule as summary lines). A duplicate must name a `keep` ticket that is open and not itself closed in the same answer.
- Eligible tickets: `origin` `ai`, no `session_id`, not merged. Anything else in the answer is ignored.
- Applying:
  - done: `close`, reason `Done: <reason> (<entry date time>)`.
  - obsolete: `dismiss`, reason `Obsolete: <reason> (<source>)`.
  - duplicate: `dismiss`, reason `Duplicate of #<keep>: <reason>`.
  - reword: new title.
  - wait, answered: as listed above.
  - Actor `overview` for all of them; closed tickets get `dismissed_by = 'overview_refresh'` (done ones too).
- Restore puts a ticket back exactly as it was (owner choice). Before closing, the run saves the ticket's prior state in a new nullable ticket column `prior` (JSON: lifecycle, report, report line, report_at, approved_at, title), cleared on restore. A new restore path for `dismissed_by = 'overview_refresh'` writes that state back unchanged, so a wait keeps its start date and waiting days. It is allowed for done and dismissed refresh closes, also on approved waits, as long as the ticket still has no chat. Restore shows in Skipped and in Done this week. The existing `overview_chat` restore stays as it is.
- Every applied verdict writes a timeline row with reason and source; the run record `initiative.reconciled:<id>` keeps counts and dropped items.

### 5. Proposer against churn

- Existing tickets passed to the proposer include those closed by refresh in the last `window_days`, with their close reason; the prompt already forbids returning a listed ticket. Keys stay `<initiative>-<key>`, so a key returned again maps to the closed ticket and does not reopen it.

### 6. Summary output

- Schema adds `you` (0 to 6 items: step Antonio owes, why now, `src`) and `push` (0 to 8: who, what, `asked` date from the cited entry, `src`). Same citation rule; working days computed in code from `asked` to today, list sorted longest first.
- `now` keeps 2 to 5 lines and may cite `S` and `R` ids, so it can carry programme state.
- Page Detail: headline, then three blocks Now, On you, Push (with days); people map unchanged.

### 7. New badge

- Ticket ids created or reworded by the latest run of the initiative (`initiative.proposed:<id>` and `initiative.reconciled:<id>`) show a "new" or "updated" badge on their card until the next run of that client.

## Error handling

| Case | Behavior |
|---|---|
| Reconcile answer invalid JSON | One repair turn, then recorded as failed; summary and proposer still run |
| Verdict without valid source, or on an ineligible ticket | Dropped, counted in `initiative.reconciled:<id>` |
| Duplicate whose keep is closed or missing | Dropped |
| Provider timeout or abort | As today: run marked failed for that initiative, previous summary kept |
| Daemon stopped mid-run | Stale running mark after 20 min, as today, per client |

## Testing

- Unit: per-client request and due logic; a Serco refresh writes no setting and no ticket of another client; daily run covers all and writes `initiatives.scheduled`.
- Unit: reconcile parsing and guards (citation, eligibility, duplicate keep, wait and answered data), each verdict's effect, restore of a done proposal, a dismissed wait on others and a dismissed Needs you ticket, each back to its exact prior state.
- Unit: section tail rule for `status`, caps, related notes, "N of M" count.
- Unit: summary schema with `you` and `push`, working-day sort.
- Full gate as in README (`TEST_BUILD_RECEIPT`, `EVERFLOW_ARTIFACT`, `TEST_TRACKED_LEGACY_PATHS`, `isolatedEnvironment`).
- Live acceptance on oe-vm, Serco, one Refresh after deploy, compared with the reference run:
  - at least 25 of its 35 closes (done, obsolete, duplicate) also closed;
  - none of its 11 keep tickets closed;
  - no ticket of tesco, roar or avvale created or changed;
  - On you contains the Spiros content-load ask (#360 in the reference) and Push lists Rashid for Katie Waller's SAP export first or second.

## Rollout

- Branch `feat/overview-client-refresh`, PR into main, deploy with the existing VM pipeline.
- Rollback: previous build; new settings keys are additive. Tickets closed by refresh can be restored from the page.

## Left to the builder

- Prompt wording of reconcile, summary and proposer, within the rules above.
- Exact storage shapes of the new settings, UI layout of On you and Push and the badges.
- Glob matching details for `recent` (within the vault, Markdown only, same path checks as `related`).
