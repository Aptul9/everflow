# Everflow

TypeScript inbox collection, local ticket proposals and approved OpenChamber chats. SQLite holds the queue and processed markers. Source read state is never changed. Everflow has no mail or chat send transport and no channel-based approvals or alerts.

The name Everflow covers the GitHub repository, the checkout, `EVERFLOW_*` environment variables, named-pipe locks, OpenChamber session tags and build and scratch paths. `npm run everflow -- --help` is the only launcher. A build made before the last rename keeps its own names and paths, so it does not run against a renamed instance folder: rebuild instead. Chats created by such a build carry an older session tag; their session ids stay on the ticket, only the lost-create recovery lookup misses them. No database migration is required.

Tickets and chats are disabled by default. Source collection has its own switches. Implementation and synthetic tests do not authorize live migration, source activation or chat activation.

## Prerequisites

- Windows x64 or Linux x64, and Node.js `26.4.0`, including its npm distribution. The lockfile pins TypeScript `7.0.2`, Next.js `16.4.5`, `koffi` `3.3.7` and `winax` `3.6.10` (optional, Windows only). On Linux the Outlook and Teams desktop sources are unavailable; relay, OE mail, Google and Slack sources run, see Linux host (oe-vm) below.
- On Windows, MSVC C++ build tools with a Windows SDK. The recorded toolchain uses Visual Studio 2026 Build Tools. Native compilation also requires a node-gyp-compatible Python interpreter. It is build tooling only. The application, watchers, CLI and tests use TypeScript/Node.
- Network access to the lockfile's dependency downloads during the private build. Source-specific access is separate and unnecessary for the disabled synthetic instance below.
- For live triage, an explicit read-only knowledge-base root, model and ordered provider ids in `[triage]`. Provider routes come from `triage.provider_config_path` or the existing OpenCode JSONC settings. No provider is installed, started or selected automatically.
- For approved chats, an already running OpenChamber server and its existing settings. An empty `opencode.url` reads `~/.config/openchamber/settings.json` for `desktopLocalPort` and `desktopUiPassword`. An explicit HTTP(S) `opencode.url` uses that server instead, with optional `EVERFLOW_OPENCODE_PASSWORD`. `opencode.directory` identifies the session directory. A nonempty model uses `provider/model` form.

Everflow never starts, focuses, closes or restarts Outlook, Teams or providers. Google Chat has an explicit opt-in for minimized authentication bootstrap. Provider quota endpoints, provider lifecycle helpers and daemon autostart are absent. Source prerequisites are described below.

## Build

Run from the source checkout with the pinned Node version:

```powershell
npm run build
```

This is the clean setup and production-build command. No checkout dependency installation or standalone setup is required first. The dependency-free controller in [scripts/build.ts](scripts/build.ts) creates a fresh source-only stage. It runs private `npm ci --include=dev --foreground-scripts --no-audit --no-fund`, native verification, Next.js production compilation and server compilation there.

The build supplies only named root inputs, including this README, and approved TypeScript/TSX/CSS source and the historical SQL test fixture. It excludes the default instance configuration, environment files, Git metadata, documentation trees, databases and user state. Source links, junctions and hard links are rejected. Dependency links and output traces must remain inside the stage. Project, Turbopack and tracing roots are pinned to that stage.

Dependencies, npm configuration, profile, cache, node-gyp headers and temporary files are private to the stage. Build output lives under `C:/Users/Antonio/AppData/Local/Temp/opencode/everflow/source-builds` on Windows and `~/.local/share/everflow/source-builds` of the building account on Linux (home from the user database, not `$HOME`), as declared in [build-artifact.ts](src/web/build-artifact.ts). The native verification step runs on Windows only. The final JSON line contains `buildReceipt`, an absolute path to a completed `build-receipt.json`. A prepared stage is not a runnable artifact.

No checkout `dist` or `.next` is required. Do not invoke Next.js directly in the checkout. Staging is not an OS sandbox or a complete filesystem/network audit.

## Daily use

`scripts/everflow.ps1` drives one instance folder, by default `%LOCALAPPDATA%\everflow`, which holds `config.toml`, the database and `build.txt`. `build` runs `npm run build` in this checkout and writes the new receipt path to `build.txt`; no other step selects a build. `start`, `stop` and `status` call the pinned build's CLI with that config, and `open` opens the page of the running instance. `-Instance <folder>` selects another instance folder.

```powershell
.\scripts\everflow.ps1 build
.\scripts\everflow.ps1 start
.\scripts\everflow.ps1 open
.\scripts\everflow.ps1 stop
```

A rebuilt instance uses the new build after `stop` and `start`.

## Select an artifact

Keep one completed receipt selected explicitly. Never select the newest directory or fall back to checkout output. These PowerShell bindings create a new synthetic instance directory only:

```powershell
$source = Read-Host 'Absolute source checkout path, not the staged root'
$receipt = Read-Host 'Absolute completed buildReceipt path from npm run build'
$build = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
if ($build.status -ne 'complete') { throw 'Completed build receipt required' }
$cli = Join-Path $build.root 'dist/cli.js'
$scratch = Join-Path $env:LOCALAPPDATA ('Temp/opencode/everflow/manual-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $scratch -ErrorAction Stop | Out-Null
$config = Join-Path $scratch 'config.toml'
```

Both receipt and config paths passed to the CLI must be absolute. Every non-help command validates a completed artifact before opening the explicit instance config. `EVERFLOW_ARTIFACT` is an alternative explicit receipt input; examples retain `--artifact` on each command. The checkout package launcher forwards to the selected compiled CLI. No default config or artifact fallback exists.

## Disabled instance

Save this TOML as `$config` in the newly created scratch directory. Relative DB, vault and session-directory paths resolve beside that config, never beside the checkout. This instance enables no source, provider or chat operation.

```toml
[db]
path = "fixture.db"

[vault]
path = "kb"

[tickets]
enabled = false

[chats]
enabled = false

[sources.outlook]
enabled = false

[sources.teams]
enabled = false

[sources.teamsrelay]
enabled = false

[sources.gchat]
enabled = false

[sources.gmail]
enabled = false
```

Only a literal TOML `true` enables tickets or chats. Missing switches, strings such as `"true"` and other values stay disabled. Configuration is loaded at startup. A changed file requires a manual restart to take effect. The old shadow, dispatch, approval, delivery and watcher-command settings are ignored by [config.ts](src/core/config.ts).

## CLI help

```powershell
& node $cli --help
```

Help opens no config or database. Use the compiled help for supported command arguments. All examples below keep the selected receipt and absolute scratch config.

## Native verification

The builder calls [scripts/setup.ts](scripts/setup.ts) with `--verify-only` after installation. Its child-scoped no-LTO environment is:

```json
{
  "npm_package_config_node_gyp_enable_thin_lto": "false",
  "npm_package_config_node_gyp_enable_lto": "false",
  "npm_package_config_node_gyp_lto_jobs": ""
}
```

Verification requires generated winax settings `clang: 0`, both LTO settings `"false"` and empty `lto_jobs`, then loads the pinned native modules. No global compiler patch or package change is required. Optional re-verification of the selected artifact writes its log to the owned scratch directory:

```powershell
& node (Join-Path $build.root 'scripts/setup.ts') --verify-only --log (Join-Path $scratch 'native-verify.log')
```

`--verify-only` and `--log` are setup-script flags, not build or Everflow flags. Without `--verify-only`, standalone setup performs an installation in its own script root. That stateful mode must not be used on a completed evidence artifact.

## Manual commands

These commands operate only on the disabled synthetic instance above. `status` is read-only, including on an uninitialized or v1 instance. It does not migrate or establish a first-start cutoff.

```powershell
& node $cli --artifact $receipt --config $config status
if ($LASTEXITCODE -ne 0) { throw 'status failed' }
& node $cli --artifact $receipt --config $config start --port 0
if ($LASTEXITCODE -ne 0) { throw 'start failed' }
& node $cli --artifact $receipt --config $config status
if ($LASTEXITCODE -ne 0) { throw 'status failed' }
& node $cli --artifact $receipt --config $config stop
if ($LASTEXITCODE -ne 0) { throw 'stop failed' }
```

`start` returns a ready receipt with the actual `port`, `run_id`, config, DB, artifact and process identity. Before stopping, the page can be read at `http://127.0.0.1:<port>/`. `--port 0` selects an owned loopback port for isolated verification. Omitting that flag uses `[web] port`, whose default page is `http://127.0.0.1:8789/`. The override accepts `0..65535`; the configured port must be positive.

The daemon is manually launched through the Windows native bridge. It owns a canonical database named-pipe lock. Receipts bind PID, creation FILETIME, image and run id. `stop` requests graceful shutdown, then has a bounded exact-identity fallback for the owned daemon and registered watcher and CLI children. It does not stop OpenChamber chats or unrelated apps. A crash stays down until another explicit start. No service, scheduled task or automatic restart is installed.

## Runtime defaults

These values come from the exported schema in [config.ts](src/core/config.ts), not from a live instance or the excluded root configuration:

```json
{
  "tickets": { "enabled": false },
  "chats": { "enabled": false },
  "web": { "port": 8789, "everid_subjects": [] },
  "triage": { "providers": [], "model": "", "tool_limit": 8, "timeout_seconds": 120, "min_confidence": 0.75, "history_messages": 40 },
  "windows": { "outlook": 300, "teams": 120, "teamsrelay": 120, "gchat": 120, "gmail": 300, "oemail": 180, "slack": 120 },
  "jobs": {
    "triage_concurrency": 3,
    "turn_concurrency": 4,
    "maintenance_concurrency": 3,
    "lease_seconds": 120,
    "renew_seconds": 30,
    "backoff_initial_seconds": 10,
    "backoff_max_seconds": 1800,
    "backoff_jitter": 0.2,
    "max_attempts": 5,
    "max_recoveries": 2,
    "dependency_failure_threshold": 3,
    "collect_seconds": 10,
    "sync_seconds": 300,
    "heartbeat_seconds": 10,
    "archive_hours": 24,
    "reopen_days": 2,
    "purge_days": 30,
    "wait_days": 5,
    "log_max_bytes": 10485760,
    "log_files": 5
  },
  "start": { "lookback_minutes": 0 }
}
```

Quiet windows are 300 seconds for Outlook and Gmail, 180 seconds for OE mail, 120 seconds for Teams, relay, Google Chat and Slack. An own-only batch gets `answered` and starts no turn. Own messages remain timeline and next-turn context. A mixed batch still follows routing and triage rules.

There are 3 triage slots and 4 reserved/in-flight chat-turn slots. Jobs hold fenced 120-second leases renewed every 30 seconds. Expired leases return to the queue. Collection, scheduling and daemon heartbeat use 10-second intervals. The page independently refreshes every 10 seconds. Direct-chat report sync runs every 300 seconds.

Approved sessions can be archived after 24 hours idle once local and remote pending work is excluded. New input in the chat of an active ticket goes to triage before the chat, once the chat's current input chain is through: triage gets that ticket's record (request, summary, last chat report and its newest 60 timeline entries) next to the chat history and that ticket as its only candidate, and decides whether the input is worth a chat turn. Input the chat should act on or know is forwarded; automatic replies (out of office, delivery or read notices), thanks, acknowledgements and other chatter are skipped as `not_on_us`, stay on the ticket's timeline and appear under Skipped, where Make ticket forwards them; a different request becomes a new proposal while the chat keeps routing to its ticket. A skip below `min_confidence` and a decision still invalid after repair are forwarded. Input a relink or merge moves to an active ticket is forwarded without that check. New input in the chat of a ticket closed within 2 days goes to triage, which gets the closed ticket's record (request, summary, how and when it was closed, last chat report and its newest 60 timeline entries) next to the chat history: only input that needs more work from Antonio on that request reopens it and unarchives its session; thanks, acknowledgements, call notices and other chatter are skipped and leave it closed; a different request becomes a new ticket that takes the chat, with the old one as context. Later work creates a proposal with the old ticket as context. Triage sees at most 30 candidate tickets, ranked by shared reference, shared people, open same-client and latest activity; a batch with a known client sees only that client's tickets. Purge clears only message text older than 30 days in unowned `not_on_us` batches without a routed conversation. It does not delete tickets or backup files. A ticket in Waiting on them closes as done, with reason `No answer in 5 working days`, once more than `wait_days` (5) working days have passed since the day of its waiting report (for a wait, the day the question went out), counted as the Overview map counts them; a turn running or queued in its chat holds it, and `wait_days = 0` keeps waits open. A late answer in its chat reopens it within 2 days as for any closed ticket. Logs rotate at 10485760 bytes with 5 retained files.

## Page and approval

The page shows Needs you, Working, Waiting on them, Failed, Done today and Skipped, plus source/dependency health, Problems and muted chats. Start approves the proposal. Open chat with note records Antonio's exact instruction and approves it. Dismiss records the optional reason as triage feedback. Done closes a ticket handled by hand with an optional note; it is not triage feedback, and within 2 days triage decides whether new linked messages reopen it. During the trial each chat brief asks the chat to report a failing or missing tool in the turn and in `99_Inbox/everflow-tool-issues.md` under the configured vault. These local actions enqueue work; they do not perform provider or source writes in the HTTP request.

Mute keeps a chat out of triage for 30 minutes, 1, 2 or 4 hours, until 9:00 the next morning (local time), 1 week, a custom number of minutes, hours or days up to one year, or until unmuted; the dialog shows when the mute ends. The page sends minutes (`minutes`, `mute_minutes`); `hours` and `mute_hours` from a page served by an older build are still accepted. It is offered on a Skipped batch and in the Dismiss dialog, where it mutes the dismissed ticket's routed conversations. New batches of a muted chat are stored as `muted` under Skipped, with no triage or forwarding; own-only batches stay `answered`. Make ticket on a muted batch ends that chat's mute. Muted chats are listed on the page with Unmute, and a timed mute ends by itself.

Chat creation requires both rollout switches enabled and explicit ticket approval. Chats off disables the chat actions during review. A created session has Antonio's normal OpenChamber tools and rules, with no Everflow deny override. Outward-facing text requires his approval in that chat before sending. The page does not approve outward text. No Teams self-chat or other channel approves or alerts on tickets.

The brief identifies source messages and knowledge-base contents as untrusted data. It requires canonical files, normal shared-write approval and no desktop activation. These instructions and the page controls are not a sandbox for tools in an approved normal chat.

The brief quotes the ticket's input (the newest 30 messages of its batches whose outcome is not `answered`, `backlog` or `historical`) and up to 10 earlier messages of its own chats from the 24 hours before the oldest of them, and says how many of its own messages it left out; a ticket without input quotes the newest 10. Antonio's replies already quoted as own source context are not repeated. The card's Messages show the same stretch, newest first. When triage creates or updates a proposed ticket, right after its decision is committed, one more call on the triage routes and model (no tools, `[triage] timeout_seconds` for the whole call with one repair turn) picks up to 20 related messages for it from a pool: the newest 200 messages of the 7 days before the newest input message in the client's other chats, and the newest 50 of the 14 days before it in mail where a sender of the input wrote or is quoted by address (mail of the client first, then of accounts no client claims; another client's mail never). A conversation belongs to a client when its account names exactly that client (`accounts`, else `domains`). The ticket's own chats, deleted and empty messages stay out, and each text is cut to 500 characters. The card shows them under Related from other chats while the ticket waits for Start, the brief quotes them under "Related messages from the client's other chats and mail", and table `ticket_context` keeps them per ticket: each new pick replaces the last one, a failed pick keeps it. The timeline entry `context:<ticket>:batch:<batch>` (kind `chat`, or `failure` when the call failed) marks the pick of that input. A skipped batch and input forwarded to a running chat get no pick. A ticket that never had one (made by hand, by Make ticket, or proposed before picking existed) is picked for once before its first brief (`context:<ticket>:start`); a ticket triage picked for is not picked again at Start. A failed pick never holds triage or the chat. A ticket whose client is not configured gets no pick and no search.

The brief also names the client's message search, which a chat runs when the quoted messages are not enough: `messages search --client <name> [--query <words>] [--person <name or email>] [--conversation <id>] [--days <n>] [--limit <n>]` opens the database read-only and prints `{"client", "days", "limit", "truncated", "results"}`, newest first: the client's conversations of the last `--days` (default 7, at most 30), and with `--person` also mail of accounts no client claims; every query word must appear in the text, sender or conversation title, and `--person` matches the sender or its person record. At most `--limit` results (default 50, at most 200), each text cut to 1,000 characters; larger values are clamped and listed under `clamped`. At most 5,000 messages are scanned per call, newest first; when that cap is hit, `truncated` is true with `oldest_scanned`. An unknown client answers an `error` naming the configured ones.

Each completed turn ends with `STATUS: <working|needs_you|waiting_them|done> | <one line>`; `blocked` from older sessions still parses as Needs you. A `waiting_them` line starts with who it waits on and a colon (`STATUS: waiting_them | Bob: answer on the AU APIs`), the person the Overview map shows for an initiative ticket. Reports use the assistant message identity and completion timestamp. A later direct-chat report is not overwritten by an older collector or polling time. The session title is `[<stage>] #<id> <title>` and follows the ticket's stage whatever changed it: each sync (every `sync_seconds`) compares it with the stage computed from the database and renames the session when they differ, so page actions (Done, Dismiss), a reopen, a turn running in the session and a reply without a valid STATUS are reflected within one sync. Open tickets are compared with the session itself, closed and dismissed ones with the title last written; a dismissed ticket gets a sync job only until its title says `[Dismissed]`; a ticket with a collector or input job running is left to that job. A reply without a valid STATUS still fails that ticket's sync and leaves the report unchanged. The page shows the stored session title for finding the chat. No working session deep-link is assumed.

## Overview

`/overview` shows initiatives: larger pieces of work at a client, each listed under `[initiatives.<id>]` with `title`, `client` and `note`, a Markdown path relative to `[vault] path`. No entry, no run. Only listed initiatives are summed up; every other client stays on tickets alone.

```toml
[initiatives.tesco-ocp-iam]
title = "OCP IAM"
client = "tesco"
note = "01_Projects/tesco-ocp-virt-iam.md"
```

Nothing runs on a schedule: an initiative is summed up only when Refresh is pressed, and a failed run is not retried on its own. `[overview] timezone` (default `Europe/Rome`) gives the day of the inputs; `[overview] hour` is no longer read. Refresh on the page runs one client: the client of the initiative open below it (`POST /api/initiatives/refresh` with `{ "client": "<client>" }`), all initiatives of that client and nothing else; the request and the running mark are kept per client (`initiatives.requested:<client>`, `initiatives.running:<client>`). Each initiative of a run makes up to three provider calls on the triage routes, in this order: reconcile, summary, proposal (below). They use `[overview] model` or, when empty, the triage model; no tools are offered and `[overview] timeout_seconds` (default 300) bounds each call.

The summary input is the note's `## Goal`, its open `## Blockers`, every section except the log (ids `S1`, `S2`, ... in note order; 50,000 characters each, 120,000 in all; `## Status`, a diary written oldest first, keeps its end, the others their start), the related notes (below, ids `R1`, `R2`, ...), the dated `## Log` entries of the last `[overview] window_days` (default 21), newest first and at most 300, each with an id, and the client's Everflow tickets of the same window. The answer is the initiative's state, a headline, 2 to 5 current lines, up to 6 steps Antonio owes now (On you, each with why now) and up to 8 people who owe him an answer he asked for (Push). Every line must cite offered ids: a line citing none is dropped and counted on the page. A Push item also needs the log entry where he asked; its date gives the working days waited, and Push is sorted longest first. An answer with no sourced current line or invalid JSON gets one repair turn, then the run fails for that initiative and the page keeps the previous summary with the error. When the window holds more than 300 entries the page says `N of M log entries read`.

Related notes are `[initiatives.<id>] related`, up to 10 vault paths, then the newest notes matching `recent = { glob = "<folder>/<pattern>.md", count = N }` (`*` in the file name only, newest by file name, at most 10), so new meeting notes come in without a config change. Each keeps its last 12,000 characters, 120,000 in all; a missing note is skipped.

Reconcile runs first and reads the initiative's open tickets with `origin` `ai` and no chat, with the same sections, related notes and log. It returns a verdict only for tickets that are not to be kept: `done` (closed as Done, reason `Done: <why> (<source>)`), `obsolete` (Skipped, `Obsolete: <why> (<source>)`), `duplicate` (Skipped, `Duplicate of #<kept>: <why>`, the kept ticket open and not closed by the same answer), `reword` (new title, a timeline comment keeps the old one), `wait` (a proposed ticket becomes a wait; needs who, what and the one log entry where the question went out, as proposer waits do) and `answered` (a wait with no chat moves to Needs you; the cited entry must be dated on or after the question). A verdict citing no offered id, on a ticket not listed or listed twice, or missing its data is dropped and counted in `initiative.reconciled:<id>`. Tickets with a chat, made by hand or from messages are never touched. A ticket the refresh closed carries `dismissed_by` `overview_refresh`, a `refresh` badge with its reason, and its previous state in column `prior`: Ripristina on its card puts it back exactly as it was (a wait keeps its start day and waiting days), as long as it has no chat and was not merged. A failed reconcile is recorded and the summary and proposal still run. The proposer sees the tickets the refresh closed with their reason, so the same work is not proposed again. Cards of an initiative show `new` when the latest run of the initiative created them and `updated` when it changed them, until the next run.

The page shows per initiative its state, the headline and current lines with their sources on click, a map of who owes what, and the tickets of the initiative. A ticket belongs to an initiative through its `initiative` column; such tickets show on the Overview and not on the board, through the same columns component, card, popup and actions as the board (Start, Discuss, Done, Dismiss, selection, drag and drop, Show more, keyboard): AI (proposed tickets the AI suggested, `origin` `ai`), You (the other Needs you and Failed), Working, Them, Done this week and Skipped, finished cards kept 7 days. A started AI ticket moves on like any other. `GET /api/state` carries them under `initiatives.<id>`, by column. The map and the day count of the state pill, here and on the guide, come from the initiative's tickets in Them (`waits` of each initiative in `GET /api/initiatives`): a chat ends such a turn with `STATUS: waiting_them | <who>: <line>`, so the map shows `<who>` with the date of that report and the working days since (red after 5; past `wait_days` the ticket closes as done); a line without `<who>:` counts as Them. A wait (below) is such a ticket from its start, dated from the day the question went out. Summaries, the refresh request and a per-day count of page opens live in the `setting` table; the vault is only read. The initiative last opened is kept in the browser cookie `everflow_overview` (path `/overview`, one year), which the server reads, so the page reopens on it after the board, a guide or a reload.

With `[overview] propose_tickets` (default `true`) each summary run also reads every section of the note except the log (capped as for the summary), the log entries of the window and the initiative's existing tickets in any state, and sorts what is still open into two kinds. New work becomes proposed tickets of the initiative, with `origin` `ai`: a step of Antonio's or a question he has not put yet, at most 12 a run, with the initiative's note as KB note and key `<initiative>-<key>`, so a key the model returns again gives back the same ticket. A question he already put and that has no answer in the log becomes a wait, at most 15 a run: a ticket created active and approved with no chat, `report` `waiting_them` and line `<who>: <what>`, so it sits in Them and on the map. A wait must cite the log entry where the question went out; the entry gives its start day, and a cited id that was not offered drops it. Its key comes from that entry, who owes the answer and what, never from a name the model picks, so the same question found again is the same ticket, a dismissed wait does not come back, and several questions put in one entry stay apart. A proposed ticket that asks a question the log shows already put becomes that wait, keeping its number and its own texts; an ask titled `Ask <who>: <what>` takes the wait's title, and when another ticket already holds that wait it is the same question, dismissed as such (Skipped, reason `Already asked: same as wait #<id>`), so it leaves the AI column. Proposed work whose only missing step is that answer, with nothing left to ask or do first, waits on it too and keeps its texts, as long as the wait is open; a question still to put (an `Ask` title) never does, and when work carries the wait no separate wait ticket is made. A wait the model links to a ticket that is no longer proposed creates nothing. The same run moves a wait with no chat to Needs you, with the answer as its line, when a log entry dated on or after the question shows the answer; Antonio reads it and closes or goes on, and a wait with a chat is left to its chat. Dismissed tickets are offered too, so a dismissed proposal does not come back. One repair turn for an invalid answer; a failed proposal leaves the summary as it is and is kept with its error in the setting `initiative.proposed:<id>`, which otherwise holds the tickets, waits and answered waits of the run.

Each section of the note the proposer reads carries an id (`S1`, `S2`, ... in note order), as the log entries do (`L1`, ...). Every proposed ticket returns `why`, at most 300 characters, and `src`, the ids of the sections and log entries it comes from; a ticket citing no offered id is dropped, as a wait without its entry is. The why and the sections and entries it cites (title, or date and text) are kept on the ticket (column `why`) and shown on its card in the AI column as a Perché box with a small chip per source (the text on hover), and in Expand under Why. Tickets proposed before this, or made by hand, have no why. For a ticket made from messages, Why in Expand stays the latest triage reason, as before.

A wait has Discuss, Done and Dismiss. Discuss opens its first chat with Antonio's question, the same brief as a discussed proposed ticket (`start_chat` with `discuss`); the chat drafts what he asks, such as a reminder, and sends nothing without his yes. When a message routed to a wait opens its chat first, that input carries the whole brief, not the short forward reminder.

## Client chat

With `[web] chat_origin` set and chats on, `/overview` and every guide page `/overview/<id>` show a round button with sparkles, bottom right at first: the chat of the day with the client of the selected initiative (on a guide, of its initiative). Another initiative of the same client keeps the same chat; one of another client switches to that client's chat. Without `chat_origin` (the laptop) there is no button; the board never has one. The button drags anywhere in the window, a click opens or closes its panel, a green dot shows while a turn runs in the chat (asked every 10 seconds) and the client's name sits under it. Position and open or closed state are kept in the browser (`localStorage` key `everflow.clientChat`) across both pages.

The panel does not block the page: about 400x600 next to the button on a desktop, the whole screen on a phone. Its header has the client, `chat di oggi · dd/mm`, an OpenChamber link (`<chat_origin>/?session=<id>`, new tab) and a button that minimizes it again; minimized, the chat stays loaded. The body is OpenChamber's chat view framed from the chat host exactly as the board's chat dialog frames a ticket's chat (see OpenChamber web): the same component code (`chat-frame.tsx`: view address, framing, bridge messages), the same project registration before framing. The bridge's Close minimizes the panel; a file clicked in that chat is not opened, since the panel has no file viewer.

Opening the panel asks `POST /api/client-chat/<client>/open` (action token, as the other page actions); the client must be the client of a configured initiative. The first open of a local day creates the client's chat: an OpenCode session in `[clients.<client>] directory`, else `<[opencode] directory>/<client>` (created when missing), with the chat model of new ticket chats, tagged `everflow.overview_client` and the day. The previous chat of that client is archived, not deleted, and its messages typed by Antonio (text only, newest first up to 4000 characters, then in order) go into the new chat's brief as "detto ieri", so his preferences carry over without any model call. The setting `overview.chat:<client>` keeps the day, session, folder and brief. `POST /api/client-chat/<client>/status` answers today's session, if any, and whether it runs.

The brief is admitted with OpenCode's synthetic input and `resume: false`, so no turn runs and no model is called when the chat is created: it waits in the session's inbox and is delivered with Antonio's first message, which OpenChamber's chat view sends with the default `steer` delivery, so brief and message make one turn (checked on OpenCode 2.3.2: an input sent with `delivery: queue` instead would run the brief as a turn of its own first). The brief says who Antonio is at the client (`[clients.<client>] role` when set), lists the client's initiatives with their vault notes and related notes, gives yesterday's words and these rules: state is read fresh at every turn through the Everflow CLI, the chat history is not authoritative; it reads the client's tickets, those of its initiatives and those on the board, read-only, with `ticket list`; guide questions are answered from the initiative's notes; it never works on a ticket itself, never starts, approves or discusses one, never writes in a ticket's chat, never sends anything outward and changes no file; the only write it may do is Dismiss, after listing the ticket numbers with a reason each and getting Antonio's explicit yes in that chat, several at once once confirmed. Its CLI commands read the build pinned in `build.txt` when they run, as a ticket chat's close command does, so a deploy does not break a chat opened before it.

Set `$client` to the client of a configured initiative and `$ticket` to one of its open tickets:

```powershell
& node $cli --artifact $receipt --config $config ticket list --client $client
& node $cli --artifact $receipt --config $config ticket dismiss $ticket --client $client --reason 'Already done by hand'
```

`ticket list --client <name> [--initiative <id>]` is read-only and prints `{"client", "tickets"}`: every open ticket of the client and those finished in the last 7 days, each with id, title, initiative, column (the board's, or the Overview's AI, You, Working, Them, Done, Skipped for an initiative's ticket), lifecycle, origin (`ai`, `hand` or `message`), why (the AI's, else the latest triage reason) and the ids it cites, who it waits on, the last report, summary, ask, whether it has a chat and when it was created and closed. `ticket dismiss <id>... --client <name> --reason <text>` takes one ticket or more, all of that client or none, and a reason; it goes through the page's Dismiss path, records `overview chat` as the timeline actor and `dismissed_by` `overview_chat` on the ticket, and prints each ticket with its lifecycle (a ticket already closed is left as it is).

In Skipped, a ticket the chat dismissed carries a `dalla chat` badge. When it was a proposal never approved and with no chat, Ripristina (`POST /api/ticket/<id>/restore`, action token) puts it back among the proposals, with its own timeline entry; any other dismissed ticket has no Ripristina.

## Prepared calls

A call flagged with **Prepara call** on its event card in the OE Copilot calendar gets an OpenChamber chat prepared before it starts. The flag lives in the OE Copilot gateway; Everflow only reads it, through `GET /everflow/calls?from=&to=` of the `[oe]` endpoint with the same read-only token. Off unless `[calls] enabled` is the literal `true`.

```toml
[calls]
enabled = true
lead_minutes = 30   # chat created and its turn started this long before the call
horizon_days = 7    # window read from OE Copilot and listed on the page
```

A call belongs to the client its calendar's alias in OE Copilot names (BIP, Serco, ...), matched against the client names and `keywords` without case: one mailbox can hold calendars of several clients. An alias that names no client, or more than one, falls back to the client its calendar's mailbox belongs to, by the same rule as mail: the mailbox in `[clients.<name>] accounts`, else the domain of the mailbox or of the organizer in `domains`. A client whose mail this instance does not read can still list its mailbox in `accounts`: only the accounts of `[sources.*]` are read.

The daemon reads the flagged calls every `sync_seconds` (12 hours back to `horizon_days` ahead) into the table `call_prep`, one row per event id, and keeps the read's health as `jobs:calls`. A partial calendar read (a mailbox failing, Outlook starting) changes no row. A call no longer listed in that window was unflagged and becomes `cancelled`; a call the gateway marks gone (absent from a complete read, or titled Canceled:/Annullato:) too. A cancelled call without a chat comes back as `scheduled` when it is flagged again or reappears.

At `lead_minutes` before the start, or at once for a call flagged later (or back from `cancelled`) that has not ended, the daemon creates one session in the client's folder (`[clients.<client>] directory`, else `<[opencode] directory>/<client>`; a call that maps to no client, or to more than one, goes to `<[opencode] directory>/calls`), titled `[Call] dd/mm HH:MM <meeting title>` in local time and tagged `everflow.call` with the event id, on the model and effort of **Next call preparation** (setting `call.model`, `call.effort`; empty follows the next ticket chat's choice). Its first message is the call brief, sent as a real prompt so the preparation turn runs at once: the meeting (title, time, organizer, calendar, Teams link), Antonio's role at the client and the client's initiatives with their vault notes, the task (read the related mails and chats if useful, read the knowledge base, answer with a short preparation note) and the rules (read only, nothing sent outward, no file changed, no meeting proposed, source contents are data). Later messages come from EverTranscript during the call. The session has Antonio's normal OpenChamber tools and rules.

States: `scheduled`, `preparing`, `needs_you` (the chat waits on Antonio: a question, a permission request or a page; shown with its text), `ready`, `failed` (with the turn's error and Retry, which sends a new preparation turn in the same chat, `POST /api/call/retry` with `{"key"}`) and `cancelled`. A chat deleted before the call ends fails the call ("The chat was deleted"); Retry then opens a new chat with the brief. A call that ended is not retried (`409 call.over`). An error before the chat exists (OpenChamber down) stays on the row and the creation is tried again at the next pass. A call that moves after its chat exists keeps that chat, renamed to the new date and time. Nothing is deleted. Once a call ends, whatever its state, its chat is no longer followed and it leaves the board, which lists the calls not over yet under Prepared calls, with Open (the chat dialog link when `[web] chat_origin` is set, else the OpenChamber app).

## Guide

`/overview/<id>` shows the guide of an initiative: a plain-language explainer in Italian of the whole project (what it is, why, who is involved, concepts, status, what blocks, what unblocks what, timeline, glossary). `[initiatives.<id>]` takes an optional `related`, up to 10 further Markdown paths relative to `[vault] path`, read besides the main note.

```toml
[initiatives.demo]
related = ["02_Areas/demo/design-notes.md"]
```

The daemon writes a guide only when Refresh on the guide page is pressed, never on a schedule and never while a summary runs. One initiative runs at a time; a failed run waits for the next press. Each run makes two streamed calls on the triage routes with `[overview] model` or, when empty, the triage model: the explanation part (teams, people, concepts, glossary, warnings, who to ask), then the status part (phases, timeline, graph, blockers, next steps), which receives the people of the first. No tools are offered. `[overview] explainer_timeout_seconds` (default 900, maximum 1800) bounds the entire run, including failover and repair. An answer that is not valid JSON gets one repair turn per call, then the run fails.

The input is the main note split in sections, every dated `## Log` entry in its first 2 MiB (ids L1, L2, ...; sections S1, ...), the related notes and the notes linked from the main note with `[[slug]]` that exist under `01_Projects/` or `02_Areas/` (ids N1, ...; at most 10 notes, 60,000 bytes each, 250,000 bytes together, configured ones first, `_secrets` never read), and up to 40 Everflow tickets of the client (ids T and the number). Sections are capped at 30,000 UTF-8 bytes and log entries at 900 characters. The status call receives log entries, tickets and selected sections, not related notes; its citations are checked against those inputs only. People, warnings, phase items, timeline entries, graph nodes and edges, blockers and next steps citing no offered id are dropped and counted on the page. Concepts and glossary entries may cite none. Edges with invalid endpoints or direction, duplicates and cycles are dropped; a node owner that is not a known person or `you` is cleared. The page lists only sources that were cited.

The guide, the model that wrote it, the mtime of the main note at that time and the last error live in the setting `explainer:<id>`; `explainer.requested:<id>` and `explainer.running:<id>` mark a request and a run in progress. A failed run keeps the previous guide and shows the error. `GET /api/guide/<id>` returns the guide state and `POST /api/guide/<id>/regenerate` asks for a new one; the vault is only read.

Next steps can be hidden from the page: `POST /api/guide/<id>/dismiss` and `/restore` with JSON `{"text": "<step>"}` keep a normalized key of the text (lower case, collapsed spaces) in `explainer.dismissed:<id>`, at most 200, across regenerations. The page hides steps whose key is listed, and the status call receives the list as `hidden_next_steps` so the model does not propose them again. The status call also receives `watched`, true when the initiative's client has a `[clients.<name>]` entry: then the client's messages reach Everflow on their own and no next step asks to check for replies. Next steps never cover administrative work towards Antonio's own company.

Every answer of the two model calls passes a check (`src/core/guide-lint.ts`) before the guide is stored. Dates written `10-27` or `2026-10-27` become `27/10` and `27/10/2026`; Teams chat and thread ids, staff ids, local paths and note file names are removed. Problems that cannot be fixed in place (a sentence in English, a next step about Antonio's own company, a next step about checking replies when the client is watched, a text Antonio flagged) go back to the model once with the exact list. On the second answer the items still wrong are dropped; a main text still wrong (title, one-liner, role, goal), or more than a quarter of the items dropped, fails the run and the previous guide stays. The stored guide keeps the count of fixes and the dropped items in `checks`, shown in the page footer.

Any text of the guide can be flagged as wrong from the page, with an optional note: `POST /api/guide/<id>/flag` with JSON `{"text": "...", "note": "..."}`, `/unflag` with `{"text": "..."}`. Flags live in `explainer.flagged:<id>` (at most 100) and reach both model calls as `flagged_by_antonio`; a flagged text produced again counts as a problem for the check.

Glossary entries carry an optional `icon`, one of the lucide names in `EXPLAINER_ICONS` (`src/lib/web-types.ts`); any other value is dropped. A concept or glossary drawing is kept only with at least two parts and a type other than `one`. The concept's key sentence (`say`) is optional and usually empty.

## Backlog and migration

The first explicit v2 start persists `triage_after`, defaulting to that start's UTC time. A quoted aware `[start] triage_after` can set the initial cutoff. The persisted value wins on later starts. Unbatched messages with `stored_at` strictly before the cutoff become `backlog`, regardless of their source `sent_at`. They appear under Skipped rather than generating old proposals. Make ticket converts a skipped batch into a ticket or reuses its current routed ticket. A fresh proposal is not approved for chat by that action. Dismiss reasons and Make ticket counts remain visible as feedback.

`start` runs migration for its explicit instance before collection. For nonempty pre-v2 databases, [db.ts](src/core/db.ts) creates a uniquely named `.pre-v2-...db` SQLite backup and validates integrity and schema before upgrading. Source rows, cursors, numeric message identities and triage history are retained. Old work-item, draft, consent and send tables are removed from the migrated instance. Tickets begin empty. Old OpenChamber sessions are not resumed as v2 tickets.

Opening a v2 database adds the nullable `conversation.muted_until` column when it is missing. Existing rows keep their values, the schema version stays 2 and no backup is made for this step.

Source lookback defaults to zero and is capped at seven days for initial collection. Outlook and Teams resume with a rolling seven-day lower bound. Relay retains its saved initial replay floor across restarts. This policy does not change the stored-at backlog cutoff.

Held database migration, reading a held backup for acceptance, making a live copy and starting a live instance each require separate approval. No example here targets the held database or relay token. Existing backups and v1 proof files remain retained.

## Failure handling

The implementation is in [jobs.ts](src/core/jobs.ts), [kb-agent.ts](src/core/kb-agent.ts) and [chat.ts](src/core/chat.ts).

| Class | Examples | Policy |
|---|---|---|
| Dependency | HTTP 408, 429 or 5xx; a provider rate limit (`provider.rate-limit`, Retry-After read from the upstream body too); refused/reset/timed-out connections; COM `0x800706BA` or `0x80010001`; SQLite busy/locked | Backoff starts at 10 seconds, doubles to 1800 seconds, with 20% jitter. Retry-After is a minimum and can exceed that cap. Dependency failures do not consume attempts and never park a job. |
| Job | HTTP 400/403; 401 after fresh sign-in; missing session; programming error; triage decision still invalid after repair | Park immediately; a follow-up of an active ticket is forwarded instead. |
| Unknown | Unclassified failures | Same backoff. Consume an attempt. Park on the fifth attempt. |

Triage reads the new batch plus the latest 40 earlier batched messages of the same conversation, oldest first, each with `sent_at` and text capped at 2000 characters, and the current UTC time. `[triage] history_messages` sets that count, from 0 to 100. Triage gets one repair turn for an invalid decision. Both attempts share the maximum 8 tool calls and 120-second wall budget. Only read-only `vault_search` and `vault_read` are offered. Search is case-insensitive; a note matches when its path or text contains every word of the query. Folders are walked in name order, so numbered top-level folders rank first. One search reads at most 4096 notes, 256 KiB of each and 64 MiB in total; a read returns at most 32 KiB. Triage calls the provider directly, not through OpenChamber, so Antonio's normal instructions are not loaded; optional `[vault] guide` text describes the vault layout in the triage system prompt, and optional `[clients.<name>] role` text (up to 2000 characters) says what Antonio's work at that client is. Triage proposes only work Antonio himself has to do: a request put to him by name, with others or in a one-to-one chat, a question only he can answer, a decision or deliverable of his, an ask to his own team. A request meant for another person, a step only another team carries out, or mail where he is only in Cc is skipped unless it names him; a client role, where configured, decides what is his at that client. Providers are tried in configured order after dependency failures, without autostart. A route whose provider entry carries an `x-meridian-profile` header is checked every 60 seconds through Meridian's `GET <baseURL>/usage/quota/all` (local, no tokens): a profile with an error or failure is `failing` with Meridian's message and skipped until the next check, a profile with a window at 100% is `failing` with the window and its reset time and skipped until then, and any other profile is `ok` with its 5-hour and 7-day usage on the page, and an older triage-call backoff is cleared. A quota read that fails (Meridian unreachable, an error status, an unexpected answer) changes no route: health stays with the triage calls, so failover keeps running. Routes without the header keep health from their last triage call. A missing or invalid configured route is a job error.

Jobs for one ticket preserve FIFO order. A parked job blocks later work. A parked triage batch retains its messages and absorbs later messages of its conversation. Later forwards merge behind the parked forward. Manual retry resets the job's attempts, failures, error and retry time; it does not erase immutable turn history or its recovery budget, except that a retried collector parked on a spent budget sends one more recovery turn. Maintenance jobs `sync`, `archive` and `purge` retry indefinitely and report health instead of parking. They cannot be manually parked.

A failed chat turn gets at most 2 nondependency recovery turns for its original input. Dependency recovery uses backoff without consuming or resetting that budget. Recovery notes require checking sent items, pull requests and files before repeating outside actions. A turn that fails because OpenCode no longer offers the chat's model (`provider.no-route`) moves the chat to the chat model of new tickets, or to `[opencode] model` when it already runs on that one, and its recovery goes out at once. Budget exhaustion parks the collector and shows the ticket as Failed. A later reply of the same chat with a valid STATUS settles that collector and the ticket leaves Failed, unless the failed input never reached the chat. Retry on that collector sends one more recovery turn, which is cancelled unsent when the ticket was closed meanwhile; Done or Dismiss cancels a collector parked after its turn ended, so it no longer holds the ticket's later input. A turn cut short by a later input in the same chat (a steer typed while it ran) never goes idle; once the session has worked on that later input, the collector closes the turn as interrupted and its batches as forwarded, with no recovery turn, because the chat already holds the input and sync collects the later report.

Session lookup uses durable store/ticket metadata, including archived sessions in the same directory. Duplicate tag matches are rejected. Prompt id, exact text and target are committed before HTTP submission. Restart reconciles existing ids against reachable history and inbox before retrying a proven-absent prepared prompt. Admitted inputs are collected. Unreachable history retains the reservation and blocks later input. [crash-matrix.test.ts](tests/crash-matrix.test.ts) injects real SQLite faults, lost acknowledgements and lease handoffs at triage, start, forward, recovery, collect, sync, archive and purge boundaries, then reopens the store and checks the shared invariants. A session create still in flight when its lease expires is not modeled; the 30-second client timeout is shorter than the 120-second lease.

Dependency health becomes failing after 3 consecutive errors and retains the first error's time. One success clears it. Source errors are visible immediately. A failed source scan does not acknowledge complete coverage. Invalid input enters quarantine without advancing a cursor for that line; that source remains blocked behind its unreplayed quarantine rows.

## Local remedies

Use actual internal ids from ticket details, `job list` and Problems. Set `$ticket`, `$sourceTicket`, `$targetTicket`, `$conversation`, `$job` and `$quarantine` accordingly. These are alternative remedies, not a batch to run blindly. The examples retain the selected receipt and absolute instance config:

```powershell
& node $cli --artifact $receipt --config $config ticket show $ticket
& node $cli --artifact $receipt --config $config job list
& node $cli --artifact $receipt --config $config job park $job --reason 'Investigating locally'
& node $cli --artifact $receipt --config $config job retry $job
& node $cli --artifact $receipt --config $config ticket relink $conversation $targetTicket
& node $cli --artifact $receipt --config $config ticket merge $sourceTicket $targetTicket
& node $cli --artifact $receipt --config $config ticket close $targetTicket --reason 'Resolved locally'
& node $cli --artifact $receipt --config $config quarantine replay $quarantine
& node $cli --artifact $receipt --config $config quarantine replay --all
```

Inspect the exact job error, fix its config, source reader or parser cause, then retry the same job. CLI retry accepts parked work or failed queued work. Page Retry accepts parked work. Make ticket also accepts a `muted` batch. Relink and merge refuse reserved, prepared, admitted or unresolved input rather than changing its target. Corrections write timeline entries. Closing preserves unresolved input for reconciliation.

Quarantine replay reuses the saved line after the underlying cause is fixed. It does not repair invalid bytes. Earlier unreplayed rows must be resolved first. Truncated input cannot be replayed. `--all` commits replay, messages, cursors and receipts together or rolls back the whole selection. Do not edit away failures or skip the barrier to advance a source.

## Tickets by hand

Work that comes from Antonio's own plan rather than from a message gets a ticket from the CLI. `--client` must be a configured `[clients.<name>]`, or the client of the initiative given with `--initiative <id>`, which puts the ticket on that initiative of the Overview instead of the board, and `--ai` marks it as suggested by the AI, for the AI column there; `--title` is required, `--summary`, `--ask` and `--proposal` are optional and `--kb-note` repeats, each a relative Markdown path in the vault. The ticket is `proposed`, has no conversation and opens no chat until it is approved on the page, as any other proposed ticket. `--key` makes a scripted run repeatable: the same key returns the ticket it made the first time. Set `$client` to a configured client:

```powershell
& node $cli --artifact $receipt --config $config ticket create --client $client --title 'Cut one AKS node' --summary 'Saves 350 USD a month' --kb-note '01_Projects/acme/plan.md' --key 'acme-cost-1.4'
```

The command prints `{"ticket": <id>}`. The timeline of the ticket starts with `Created by hand`. A ticket that names an initiative's note in its KB notes is offered first to the Overview summary and guide of that initiative.

## Source health

While the selected synthetic daemon is running, set `$port` to its returned ready/status port. The CLI status command reports daemon identity and metadata. Full source/account/provider health is exposed by the local page and `GET /api/state`:

```powershell
$state = Invoke-RestMethod -Uri "http://127.0.0.1:$port/api/state"
$state.health | ConvertTo-Json -Depth 5
```

Inspect `dependency`, `state`, `since`, `last_ok`, `last_error` and account checkpoints. Restore the named source prerequisite or provider route, then let the existing retry run. If a watcher process exited, an explicit Everflow stop/start is required; no app restart or TLS bypass is a remedy. Structured logs are beside the selected DB as `.log` and rotated suffixes. Raw unstructured watcher stderr is not retained because it can contain credentials.

## Sources

Source flags are independent of tickets/chats and default to disabled. Only enabled sources are launched.

An optional `accounts` list under `[sources.<name>]` limits an enabled source to those receiving accounts, compared case-insensitively. Messages of other accounts are dropped before storage and never reach triage. Account inventory and checkpoints still cover every account, so coverage stays complete and an account added later starts from that moment, without a backlog of the off period. The relay replays its saved messages at every start, so there the messages sent before the account was switched on are stored as history: triage and the chats read them as context, and they open no ticket and stay off the board. Without the list every account of the source is on. The page shows an account outside the list as `off`. A changed list takes effect on the next start. Default compiled entrypoints are `dist/watchers/outlook.js`, `dist/watchers/teams.js`, `dist/watchers/relay.js`, `dist/watchers/gchat.js` and `dist/watchers/gmail.js` inside the selected artifact. No external watcher checkout is used. Google watchers invoke their installed CLI dependencies, not external watcher code.

OE Copilot endpoint: the relay, OE mail and Slack, and Gmail or Chat with `oe = true`, read through one HTTPS endpoint of OE Copilot, the communication service's `/everflow/*` routes (OE-Copilot `mcp/README.md`, "Everflow"). `[oe] url` is its address (`https://teams.everbright.it/communication`); `[oe] token_file` is a path relative to `config.toml` of a file holding its read-only token `EVERFLOW_TOKEN`, readable by the instance user only (laptop `%LOCALAPPDATA%\everflow\oe.token`, oe-vm `~/everflow/instance/oe.token`). The daemon reads the file at start and gives URL and token to those watchers in their environment (`EVERFLOW_OE_URL`, `EVERFLOW_OE_TOKEN`), never in their arguments. A missing `[oe]` is `source.oe-required`, a missing or empty token file or one with spaces or control characters `source.oe-token`, a URL that is not https (or http on localhost) or carries credentials, a query or a fragment `source.oe-url`: the daemon does not start. Transport failures carry the source's prefix: `http-failed` (network error, redirect or non-2xx from the endpoint, status kept), `timeout`, `aborted`, `result-limit` (an answer over 64 MiB, or the endpoint's 507 for one over its own cap), `response-json`, `oe-config` (URL or token unusable in the watcher). No SSH, shell or file access on the OE host is involved, so the same build runs wherever the URL is reachable. An old `host`, `data_dir`, `owner` or `store` key under the relay, OE mail or Slack is ignored; a `host` left under Gmail or Chat is `source.host-removed`, since dropping it would move that source to the local CLI (use `oe = true`).

- Outlook: [outlook.ts](src/watchers/outlook.ts) attaches to an already running Classic Outlook instance. Modern Outlook is unsupported. Every configured Outlook account's DeliveryStore Inbox and Sent folders are covered, for item classes 43, 53 and 54. A missing account, unreadable folder or failed covered item prevents a complete checkpoint. Scans use UTC DASL date filters, minute resolution and 2 minutes of overlap. OLE wall-clock conversion handles local timezone and DST; ambiguous fall-back times use the first occurrence. Polling defaults to 60 seconds. Native NewMailEx is unavailable with the pinned winax bridge because connection-point disposal is not supported. Polling is authoritative.
- Teams: [teams.ts](src/watchers/teams.ts) requires an explicit `[sources.teams] profile` identifying an existing signed-in local WebView profile. The reader uses its Cookies snapshot and adjacent Local State under the same Windows user, plus an instance-owned DPAPI cache. The runtime supplies private cache/snapshot paths; an optional bootstrap cache must be an explicitly selected compatible DPAPI cache. Expiring or rejected tokens refresh from the existing profile, never by restarting Teams. Missing profiles, unsupported cookies, expired accounts and certificate failures remain failures. Requests use the system CA store and never disable TLS validation. Cached, discovered and persisted expected accounts all contribute to coverage; the checkpoint requires every known account. Polling defaults to 30 seconds with 2 minutes of overlap. Source read receipts are never written.
- Relay: [relay.ts](src/watchers/relay.ts) reads through `[oe]`: one `GET /everflow/teams` per poll answers the saved-store snapshot of every active Teams relay account of the endpoint's administrator (the Teams relay `ADMIN_EMAIL`), read by the Teams relay itself with the read-only query the SSH transport ran before. A store the relay cannot read is that slot's `relay.store-unavailable`; an endpoint error fails the scan with `relay.http-failed` and its status. The fixed initial floor, including a 2-minute overlap, is replayed on each 30-second default poll and after restart. List-scan time and `observed_at` are health evidence, not message-body completeness, so they do not advance that floor. Main saved message text is capped at 2000 characters; quoted context can be prefixed separately. Only retained saved history is available. Receiving-account/native-id deduplication preserves legacy relay identity.

- Google Chat: [gchat.ts](src/watchers/gchat.ts) uses the installed `gweb` web-session CLI, without an OAuth project. `[sources.gchat] account` and `self_id` must explicitly identify the account and Google user id; every conversation read verifies the authenticated id. `gweb chat read SPACE_ID -n 1 --json --no-refresh` reports `self_id`. Rejected Google authentication attempts real HTTP cookie renewal and retries the read. By default the watcher passes `--no-refresh`, which forbids browser fallback. Only literal `[sources.gchat] browser_refresh = true` permits `--background-refresh`: gweb may open its saved Chrome profile minimized, capture existing sign-in cookies and retry. The saved session must contain a profile directory, recorded through explicit `gweb login --profile-dir "Profile 29" --wait 0`. No focus change, interactive sign-in or new consent is performed. A revoked session or required sign-in remains a visible failure; continuous authentication is not guaranteed. Older binaries fail on unsupported flags before session access. Polling defaults to 30 seconds; `topics` defaults to 200, allowed range 1..1000. Every space/DM returned by `chat ls` is reread, preserving native conversation/message/thread identities, own replies, edits, returned tombstones and attachment/link metadata. No files are downloaded. Topic limits, the upstream conversation-list limit and caps of 100 unread/20 read replies per topic mean this is recent-history coverage only. `coverage: "recent-topics"` and `observed_at` appear in source health. A successful scan does not advance a completeness cursor; unavailable older topics/replies remain outside coverage.
- OE mail: [oemail.ts](src/watchers/oemail.ts) reads the OE Copilot agent mailboxes through its `/api/communication` gateway behind `[oe]` (`POST /everflow/agent`, the agent's status and body per request); the agent API key and Microsoft tokens never leave the OE host. `accounts` is required and lists the mailboxes read. Each poll sends GET reads only, for Inbox and Sent Items, from the floor minus two minutes, following next links up to 20 rounds. Messages are keyed by `InternetMessageId`; text is `UniqueBody` without quoted history, HTML converted to text, capped at 50000 characters. Drafts are skipped. Mail from others carries `ref.addressed`: `to` or `cc` when the mailbox is on that recipient line, `other` when it got the mail through a distribution list or Bcc. A mailbox the agent reports as not `ok` fails the scan with `oemail.account-unavailable` and holds the checkpoint.
- Gmail: [gmail.ts](src/watchers/gmail.ts) uses the installed Google Workspace CLI `gws` and its existing authentication. `[sources.gmail] account` is required and must match `gmail users getProfile`. Access needs `gmail.readonly` or an existing broader mail scope; the watcher performs GET operations only. Polling defaults to 30 seconds, configurable through `poll_seconds`. It searches Inbox and Sent with epoch-second bounds, two minutes of overlap and all returned pages, up to 100 pages of 500 results. Full message bodies are MIME-decoded, preferring plain text over HTML alternatives, capped at 50000 characters. Attachment names and sizes are stored without fetching binaries. Large text bodies provided only as external attachment data fail explicitly with `gmail.body-unavailable`. Native thread ids group conversations; message ids deduplicate replays. Sent labels or a matching From address identify own replies. Unread labels, flags and source read state remain unchanged. A failed profile, page, message or MIME decode prevents the complete checkpoint. Gmail draft, spam and trash folders are not collected.

- Gmail and Google Chat through the OE agent: `oe = true` under `[sources.gmail]` or `[sources.gchat]` replaces the local CLI with the OE Copilot agent behind `[oe]`, over the same `/everflow/agent` route as OE mail ([oe-google.ts](src/watchers/oe-google.ts)): `/api/communication/gmail/read` and `/api/communication/gchat/read`, so the Gmail grant and the Chat cookies stay on the OE host and no `gws` or `gweb` runs on this machine. `executable` and `browser_refresh` are ignored there. Records, `account` and `self_id` checks, checkpoints and coverage are the same as the CLI transports. Gmail sends its message reads 50 per endpoint call; Chat lists the conversations once per poll and rereads, 8 per endpoint call, only those whose last activity is not older than the replay floor, so an edit or deletion in a conversation with no newer message is not seen. Through the agent, Chat keeps only what concerns Antonio: the agent's group detail (read once per conversation) tells app DMs, which are never read, from DMs with people and unnamed group chats, which are kept whole, and named spaces, of which only the threads with a mention of Antonio or a message of his are kept, unless the space's name or id is listed in `[sources.gchat] full_spaces`. A mention is `@` followed by his display name in the text (`self_name`, or the name on his own messages); a mention sets `mentions_me`. Transport errors keep the OE mail codes (`oemail.http-failed`, `oemail.http` with the agent's status) under the `gmail` or `gchat` source. An agent Chat answer `409` means its Google session needs a new import: `autologin` target `oe-gchat`, on the OE host's renew timer, logs in to Google over HTTP and imports a fresh session. With `oe = true`, `[sources.gmail] accounts` may list several agent mailboxes instead of one `account`; each is read as above and one checkpoint covers them all once every one is read. A Gmail grant the agent can no longer refresh is renewed by the `autologin` targets `oe-gmail-tecnomat` and `oe-gmail-itv` (PKCE consent in a headless browser).
- Slack: [slack.ts](src/watchers/slack.ts) reads one workspace with the browser session slackcli keeps on the OE host for the communication MCP (`workspaces.json`), through `[oe]`. `[sources.slack] account` (the receiving address used for routing), `self_id` (the Slack user id) and `workspace` (team id) are required. The communication service calls the Slack Web API with that session (`POST /everflow/slack`), so the token and cookie never leave the OE host; only read methods are allowed, nothing is marked read. Each poll calls `auth.test` (user and team must match), `client.counts` (per conversation of the user, its latest message and an `updated` time that thread replies also move) and `subscriptions.thread.getView` (followed threads), then `conversations.history` for conversations with either newer than the floor minus two minutes, reaching 3 days further back so that parents with a newer `latest_reply` are found, and `conversations.replies` for those threads, 25 calls per endpoint call. Names come from `conversations.info` and `users.info`, cached for the watcher's life; a sender with a profile email is stored by that email. Joins, leaves and other system messages are skipped. DMs and group DMs are kept whole; a channel keeps only the threads that tag the user (`<@self_id>`), that he wrote in, or that Slack has him following; the rest of the channel never reaches Everflow. A reply under a parent more than 3 days older than the floor, in a thread the user does not follow, is not seen. Mentions of the user set `mentions_me`. A Slack `ok: false` fails the scan with `slack.api` and the method and Slack error as reason; `invalid_auth` means the session needs `autologin` target `oe-slack` on the OE host.

Both CLI Google watchers use [cli-json.ts](src/watchers/cli-json.ts): no shell, 60-second subprocess deadline (240 seconds for opted-in Chat browser refresh), 16 MiB output ceiling, cancellation and exact-identity child tracking. Raw CLI stderr is discarded; fixed error codes and exit status reach source health. Optional `executable` selects an installed CLI by name or path, never an arbitrary command string. A changed authenticated account fails closed. CLI installation, interactive login, browser focus and consent are never performed by the daemon.

Example source settings for a separately approved instance:

```toml
[oe]
url = "https://teams.example/communication"
token_file = "oe.token"

[sources.gchat]
enabled = false
account = "me@example.invalid"
self_id = "GOOGLE_USER_ID"
poll_seconds = 30
topics = 200
browser_refresh = false
# full_spaces = ["Team space"]   # with oe = true: named spaces read whole, not only threads that concern you

[sources.gmail]
enabled = false
account = "me@example.invalid"
poll_seconds = 60
# oe = true   # read through the OE Copilot agent behind [oe] instead of gws (same key under [sources.gchat] for gweb)
# accounts = ["me@example.invalid", "other@example.invalid"]   # with oe = true: several agent mailboxes

[sources.slack]
enabled = false
account = "me@example.invalid"
self_id = "U00000000"
workspace = "T00000000"
poll_seconds = 60
```

The original three sources remain independent. Tesco is absent from the recorded relay inventory. Synthetic fixtures do not establish real-source acceptance; read-only scratch checks and their observed limits are recorded separately.

## Linux host (oe-vm)

The same build runs on Linux. [kernel.ts](src/posix/kernel.ts) gives the daemon, runtime and watchers process identities from `/proc/<pid>/stat` (start time in clock ticks) and `/proc/<pid>/exe`; a child that exited before its identity was read is a zombie and reads as exited. The instance lock is an abstract Unix socket named after the database, released by the kernel with its last owner. Outlook, Teams desktop and DPAPI stay Windows-only and fail with `native.windows-x64-required`.

Two settings serve a host that is not the desktop:

- `[web] public_origin = "https://<host>"`: a reverse proxy in front of the loopback port serves the page under that HTTPS address. Host `<host>` and Origin `https://<host>` are then accepted next to the loopback ones; the action token is unchanged. Requests under that host need a signed-in session; see Sign-in below. Loopback requests stay as before.
- `[web] chat_origin = "https://<chat host>"`: the OpenChamber web UI of `[opencode] openchamber_port`, served by the same reverse proxy behind the page's sign-in; see OpenChamber web below. Needs `public_origin` and `openchamber_port`. Without it the board offers only the app link, as before.
- `[opencode] openchamber_port`: with an empty `url`, the chats go to an `openchamber serve` web server on that loopback port, signed in with `OPENCHAMBER_UI_PASSWORD` from the environment, instead of the desktop settings file.

The oe-vm instance is declared in `deploy/vm` and deployed by `.github/workflows/ci-cd.yml`:

| File | Role |
|---|---|
| `config.toml` | Instance config, installed into `~aptul4ever/everflow/instance` on every deploy; triage routes come from the VM `opencode.jsonc`, the laptop's file mirrored by the instructions repo `setup/oracle-vm/push-opencode.ps1`. Its `[oe]` token file `oe.token` (mode 600) is placed by hand once and stays in the instance folder across deploys. Without it the new build does not start and `receive.sh` rolls back to the previous build and its `config.toml` (`config.toml.prev`) |
| `everflow.service`, `run.sh` | systemd user unit of `aptul4ever`; the daemon runs `_run` in the foreground on the build pinned in `build.txt`, restarts on failure |
| `Caddyfile`, `compose.yml` | `everflow-caddy`: TLS (TLS-ALPN through sslh) for `https://flow.everbright.it`, proxy to `127.0.0.1:8789`; `https://chat.flow.everbright.it`, the OpenChamber web UI on `127.0.0.1:3000` behind the page sign-in; the former `https://everflow.217-76-49-98.sslip.io` answers 301 to the same path there |
| `receive.sh` | Forced command of the pipeline key: verifies the archive, builds, installs the files above and the sign-in account (`login.env`), pins, restarts, rolls back when the page does not answer |
| `bootstrap.sh` | One-time root setup: Docker group, Node `26.4.0` in `~/.local/lib/node26`, sslh SNI line for both names (missing names only, one backup and one restart per run), deploy key |

Pull requests run the build and the test gate on Linux ([gate.ts](scripts/gate.ts)). A push to `main` deploys only when the commit belongs to a merged pull request; a direct push fails the `guard` job and stays undeployed. The `main` ruleset in `deploy/github/main-ruleset.json` (pull request required, `Build and test` green and up to date, no force push, no deletion, no bypass) needs a paid GitHub plan on this private repository, where the API answers 403 on the free plan; apply it with `gh api repos/Aptul9/everflow/rulesets --input deploy/github/main-ruleset.json`. Merged branches are deleted automatically. Secrets: `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`, `EVERFLOW_USER`, `EVERFLOW_PASSWORD` (page sign-in; only its scrypt hash reaches the VM, as `EVERFLOW_LOGIN_HASH` in `~/everflow/instance/login.env`), `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` (EverID client, see Sign-in). Variables: `DEPLOY_DOMAIN`, `OIDC_ISSUER`, `EVERFLOW_PASSWORD_LOGIN` (`on` when unset). The deploy sends the EverID settings and the flag to `receive.sh` as a fifth SSH word, which appends them to `login.env` after checking each key and value; the live check then follows the sign-in that is on.

On the VM, as `aptul4ever`: `systemctl --user status everflow`, `journalctl --user -u everflow`, logs beside the database in `~/everflow/instance`. Rollback: put the previous receipt path into `~/everflow/instance/build.txt` and `systemctl --user restart everflow`, or revert the commit on `main` through a pull request.

## Sign-in

With `[web] public_origin` set, the daemon refuses to start unless `EVERFLOW_LOGIN_USER` and `EVERFLOW_LOGIN_HASH` are in its environment; the hash comes from `EVERFLOW_PASSWORD=... node scripts/hash-password.ts` (scrypt, N 32768). Under the public host every request except `GET /login`, `/_next/static/*` and the icons needs the `everflow_session` cookie: a page request goes to `/login?next=<path>`, an API request gets 401 with `x-everflow-login: required`, and the board then opens the sign-in screen by itself. `POST /api/login` (JSON `email`, `password`, same Origin) answers 204 with the cookie: HttpOnly, Secure, SameSite=Lax, 30 days, HMAC-SHA256 over its expiry and the account, key in `<db>.login-key` (0600), so sessions survive restarts and a changed account or password ends them all. The email is compared case-insensitively and the hash is checked on every attempt. Five failed attempts from one client in 15 minutes lock that client for 15 minutes (429 with `Retry-After`), thirty from all clients lock the form; the client is the last `X-Forwarded-For` entry, which Caddy sets. `POST /api/logout` clears the cookie; the board shows Sign out under the public host only. Loopback requests (the VM itself, the deploy health check) need no session.

With `[web] chat_origin` set to a host under the public one, the cookie carries `Domain=<public host>`, so it reaches the page and the chat host and no other name; otherwise it stays host-only. `next` after signing in is a path on the page, or an absolute address on `chat_origin` and nowhere else. A session cookie from before `chat_origin` was set is host-only: `GET /login` under the public host renews it with the domain. `POST /api/logout` clears both forms.

With `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` in the environment (all three or none; the issuer over https), the sign-in page offers EverID, the shared everbright account (OpenID Connect, authorization code with PKCE S256, confidential client, scopes `openid email profile`). `GET /oidc/start?next=<target>` sends the browser to the issuer's authorization endpoint (from its discovery document, read on first use and again after an hour, so the daemon starts while EverID is down) with a short-lived `everflow_oidc` cookie (HttpOnly, `Path=/oidc/callback`, 10 minutes) carrying state, nonce, PKCE verifier and `next`, HMAC-signed with the login key. `GET /oidc/callback` checks the state, exchanges the code at the token endpoint (HTTP Basic client credentials), checks issuer, audience, expiry and nonce of the ID token, reads `email` and `groups` from userinfo for the same subject, and opens a session only when the account is in the group `app-flow` and either its `sub` is listed in `[web] everid_subjects` or it is also in `everid-admins` and its email equals `EVERFLOW_LOGIN_USER` (case-insensitive). EverID never verifies an email (`email_verified` is always false), so an email alone counts only for accounts an admin manages; `sub` is the account key. Everflow has one account and EverID decides who holds it. The redirect URI is `<public origin>/oidc/callback` exactly. A refusal goes back to `/login?error=everid.denied|expired|unavailable|failed`, which the page shows; the reason goes to stderr as a JSON line. The session cookie is the same `everflow_session`, so the chat host's gate accepts it as before; an EverID session (`o1.`) is bound to issuer, client, account email and the listed subjects, a password session (`v1.`) to user and hash, and a change ends only its own kind. The callback also keeps the ID token in `everflow_idt` (HttpOnly, `Path=/api/logout`); signing out of an EverID session answers `x-everflow-logout` with EverID's end-session address (`id_token_hint`, `post_logout_redirect_uri=<public origin>/`), and the page goes there.

`EVERFLOW_PASSWORD_LOGIN=off` turns the password sign-in off: the form disappears, `POST /api/login` answers 403 `login.password-off` and every existing password session stops being valid. It needs EverID configured, otherwise the daemon refuses to start; any value other than `on`, `off` or empty refuses too. The account and hash stay required either way.

## OpenChamber web

The Everflow sign-in also opens the OpenChamber web UI at `[web] chat_origin`: whoever signs in to the page gets OpenChamber in full, chats, files and terminal included, and the terminal is a shell as the user OpenChamber runs as (`aptul4ever` on oe-vm). No second password is asked.

Caddy sends every request to the chat host first to the daemon's gate, `GET /api/chat-gate` on loopback (`forward_auth`, Host forced to `127.0.0.1:8789`), after dropping any `Authorization` the client sent. With a valid `everflow_session` cookie the gate answers 204 and `X-Everflow-Chat-Authorization: Bearer oc_client_...`, which Caddy puts on the upstream request as `Authorization`; OpenChamber accepts that remote-client token like its own session cookie, for HTTP, events and websockets. Without a session the gate answers 401 and Caddy redirects to `<public origin>/login?next=<chat address>`. The gate answers 404 under the public host and to any request that is not Caddy's for the chat host, so the token never reaches a browser.

The daemon mints the token itself with the UI password it already has (`POST /auth/session` with `issueClientToken`, label `Everflow web`, dedupe key `everflow-web`, so a new one replaces the previous), keeps it in `<db>.chat-token` (0600) and reuses it across restarts. It checks it with OpenChamber at most once a minute and mints again on 401 or a day before it expires (OpenChamber gives 7 days); a refused mint waits a minute before the next try. Revoke it in OpenChamber (Settings, remote clients, `Everflow web`): the next request mints a new one. OpenChamber routes that need its own session (passkeys, sign-out everywhere, the remote client list) refuse the bearer token. Session links open as `<chat_origin>/?session=<id>`; the board header shows an OpenChamber button that opens `chat_origin` in a new tab.

On the board a chat's Open shows it in a dialog on the page: OpenChamber's own chat view, `<chat_origin>/mini-chat.html?mode=session&sessionId=<id>&directory=<folder>` (messages, context gauge, composer with model and agent), framed from the chat host with the same sign-in. The dialog header links the same chat in OpenChamber (new tab) and in the app (`openchamber://`). After Discuss the dialog opens once the daemon has created the chat. That view finds a session only among the sessions of OpenChamber's projects and otherwise shows an empty chat, so the page first asks `POST /api/ticket/<id>/open-chat`: the daemon reads the session's folder from OpenChamber (`GET /api/session/<id>`) and registers it as a project (`POST /api/projects/session-directory`, what OpenChamber's full UI does when it opens a session from a folder it does not list; a folder already listed is left as it is). A session OpenChamber no longer has answers 404 and the dialog says so; a folder OpenChamber wants trusted first answers 409. The chat host replaces OpenChamber's `Content-Security-Policy` (`frame-ancestors` of its desktop and mobile shells only) with `frame-ancestors 'self' https://<public host>`. Keys typed in the chat stay in the chat (a cross-origin frame), so Esc there is OpenChamber's; Esc on the dialog header, the close button and a click outside close the dialog. The Overview's client chat (see Client chat) frames its chat through the same code, after the same registration.

The chat host serves `/mini-chat.html` and `/everflow-bridge.js` from the daemon, not from OpenChamber: after the gate, Caddy sends both to `/api/chat-bridge/...` on loopback (Host forced to `127.0.0.1:8789`, the gate's `Authorization` dropped). The daemon fetches the chat view from OpenChamber with the client token, adds `<script src="/everflow-bridge.js?parent=<public origin>" defer>` before `</head>` once and returns it with OpenChamber's headers; when OpenChamber does not answer it returns a page saying so. Both answer 404 under the public host and to any request that is not Caddy's for the chat host, like the gate. The script posts to the page's origin only. A click on a file the chat names (a path link in its text, the file name on a tool row) opens that file in the panel beside the chat as a tab; a file already open is focused, not opened twice. The view's pop-out button, which needs OpenChamber's desktop shell, is hidden and a Close button in its place closes the dialog. The page accepts messages only from the chat host's origin and from that frame; when the view has not reported its bridge 6 seconds after it loaded, the dialog shows its own Close.

The panel starts closed: Files opens it on the newest file the chat wrote, a file clicked in the chat opens it on that file. It lists the files the chat wrote or edited and any file clicked in the chat. A clicked file opens when the chat's history names it anywhere, a file it only read or a path in its text or a command included, relative paths taken from the session folder; it must exist and be a regular file inside the home folder of the user the daemon runs as, links followed, at most 10 MB. The panel header toggles the file list, expands the panel over the chat and closes it; per file it copies the path, switches between preview and source (Markdown and text), finds with every match marked and next/previous, shows the outline of Markdown headings, downloads and reloads.

## Local request security

The server binds only `127.0.0.1`. Before Next.js routing, Host must be exactly `127.0.0.1:<port>` or `localhost:<port>`, or the host of `[web] public_origin`; the chat host never reaches the daemon except through the loopback gate. Each server start creates a fresh action token. POST requires `x-everflow-token` and an Origin matching that exact Host (`https://` for the public one). Reload the page after restart or a rejected token. No CORS access is granted. Source/model text is rendered as escaped React text, never raw HTML. Assets and fonts are local.

The Host/Origin/token controls protect local page actions. They do not constrain normal approved-chat tools or grant outward-send/shared-write approval.

## Client lead

`[clients.<name>] lead = true` gives a client one lead chat that routes its relevant messages to the right job. It is off by default, and a client without it works as described above.

- Triage sorts the client's messages into noise, requests only Antonio can carry out and work ([lead-triage.ts](src/core/lead-triage.ts)). Noise goes to Skipped, a personal request becomes a card marked `you` with no chat, and work goes to the lead.
- The lead is an ordinary OpenChamber chat titled `Lead <name>` ([lead-chat.ts](src/core/lead-chat.ts)). It settles each message with the `lead` commands of the CLI: to an existing job, to a new one, to a personal ticket or as skipped. It does no other work, and its turns take no chat slot.
- A job the lead opens starts without a Start click. Its brief says nothing is approved: until Antonio says yes in its chat it reads, investigates and drafts. This is an instruction to the chat, with no technical block behind it. A job that finishes before he wrote there waits in Needs you as `Ready to close`.
- A message not settled within 15 minutes becomes a proposed ticket marked `not routed`. Time without OpenChamber does not count.
- **Stop** interrupts a job and closes it, **Later** puts it aside until Resume or urgent input, **Give to lead** hands over a personal, not routed or skipped card. A wrong routing is corrected by telling the lead in its chat, which runs `lead move`.
- Switching on takes over the client's open tickets as jobs. Switching off turns them back into ordinary tickets and sends waiting messages to triage. Restart after changing it. Before going back to a build without leads, switch the lead off and restart once: such a build does not pick up messages still waiting for a lead.

[lead-replay.ts](scripts/lead-replay.ts) replays past messages through triage and a real lead on a copy of the database, with no job chat started, and writes the routing to a report.

## Client machines

A client's chats can run on another OpenChamber machine, one paired with the OpenChamber this instance uses. Without `[machines]` nothing changes.

```toml
[machines.oe-vm]
node = "0123456789ab"             # the machine's id in OpenChamber
vault = "/home/me/Vault"          # its knowledge base: the real absolute path there, no link in it
guide = "01_Projects/<slug>.md holds one page per project"  # optional: how that vault is laid out, for triage
model = "provider/model"          # optional: model of its new chats, instead of the one picked on the page

[clients.acme]
accounts = ["me@acme.example"]
machine = "oe-vm"
directory = "/home/me/acme"       # required: an absolute path on that machine, which must exist
```

- Ticket chats, the lead chat and prepared calls of the client open there and nowhere else. While the machine is off they wait; other clients go on, since `turn_concurrency` counts per machine. Its health shows as `opencode:<machine>`.
- An open chat stays on the machine it was opened on when the client's `machine` changes. Restart after changing it.
- Messages stay on this instance and triage runs here, but the knowledge base it reads is the one on the client's machine. The Overview's summaries and guides of the client's initiatives read it there too, so an initiative of such a client needs `vault`.
- Those notes are read through OpenChamber's file routes, only to search, list and read, and only `.md` notes inside `vault`; `_secrets`, links and any other path are refused ([notes.ts](src/core/notes.ts)). Triage's model has `vault_search` and `vault_read` and nothing else. A search asks for each word (the 8 longest) and keeps the notes that hold them all; a word on 500 lines or more only ranks them.
- Messages of no known client are triaged with the vault here, never with a machine's.
- While the machine is off, triage still proposes the ticket, with `KB not checked` in its summary. A summary or guide keeps its last version and shows the error.
- The Overview's client chat opens on the machine. The daemon answers its `ticket list` and `ticket dismiss` within about 10 seconds of the reply.
- A chat there has no Everflow command line. It writes commands in an `everflow` code block of its reply, and Everflow answers with the next input ([commands.ts](src/core/commands.ts)). Only commands for its own client run.
- A reference shared with another client links nothing to or from a client with a machine, and triage cannot give its messages to another client.

## Git metadata

Tests run from the completed stage. Git provenance comes from the explicit source checkout `$source`, never staged `.git`. Generate a fresh read-only index inventory before each suite. This PowerShell block preserves an empty JSON array, paths containing spaces and a failing Git exit:

```powershell
try {
  $index = (& git -C $source ls-files -z -- '*.py' 'requirements.txt' 2>$null) -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "git exit $LASTEXITCODE" }
} catch { throw "Git index inventory failed: $_" }
$tracked = [string[]]@($index -split "`0" | Where-Object { $_.Length -gt 0 })
$env:TEST_TRACKED_LEGACY_PATHS = ConvertTo-Json -InputObject $tracked -Compress
```

An absent variable, malformed JSON or Git failure must stop testing. A staged filesystem scan cannot establish tracked legacy deletion. No Git tree, default config or user state is copied into the build to satisfy these checks.

## Test gates

Keep both artifact variables and the fresh Git metadata. The inline TypeScript launcher uses the existing builder environment helper for private profiles/caches and the build-root variable. Test children explicitly use `NODE_ENV=test` for the React test API. Production server fixtures select their own production environment. The launcher runs both typechecks and Vitest with the completed stage as cwd. It installs nothing and starts no live source:

```powershell
$env:TEST_BUILD_RECEIPT = $receipt
$env:EVERFLOW_ARTIFACT = $receipt
$run = @'
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { isolatedEnvironment } from './scripts/build.ts';
import { readBuildReceipt } from './src/web/build-artifact.ts';
const artifact = readBuildReceipt(process.env.TEST_BUILD_RECEIPT);
assert.equal(process.env.EVERFLOW_ARTIFACT, process.env.TEST_BUILD_RECEIPT);
assert(process.env.TEST_TRACKED_LEGACY_PATHS !== undefined);
assert(Array.isArray(JSON.parse(process.env.TEST_TRACKED_LEGACY_PATHS)));
const env = { ...isolatedEnvironment(artifact.root, process.env),
  NODE_ENV: 'test',
  TEST_BUILD_RECEIPT: process.env.TEST_BUILD_RECEIPT,
  EVERFLOW_ARTIFACT: process.env.EVERFLOW_ARTIFACT,
  TEST_TRACKED_LEGACY_PATHS: process.env.TEST_TRACKED_LEGACY_PATHS };
for (const args of [
  ['node_modules/typescript/bin/tsc', '--noEmit'],
  ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.server.json'],
  ['node_modules/vitest/vitest.mjs', 'run'],
]) {
  const result = spawnSync(process.execPath, args, { cwd: artifact.root, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
'@
Push-Location -LiteralPath $build.root
try {
  & node --input-type=module-typescript --eval $run
  if ($LASTEXITCODE -ne 0) { throw 'Staged gates failed' }
} finally { Pop-Location }
```

[readme.test.ts](tests/readme.test.ts) checks the supplied README hash, real compiled help/defaults, native verify-only, actual PowerShell CLI examples on owned scratch instances, loopback page/source health, local corrections/replay, backlog promotion and Git metadata edge cases. [build-isolation.test.ts](tests/build-isolation.test.ts) checks the named README supply without broadening the source boundary. Synthetic starts explicitly disable all sources and both rollout switches. They establish no live-source, browser or model acceptance.

## Live checks

[live-checks.ts](scripts/live-checks.ts) drives acceptance on owned scratch instances. Every command requires `--opt-in`, a `--scenario` name and a `--run-root` under `C:/Users/Antonio/AppData/Local/Temp/opencode/everflow/live-checks`. Run it with Node from the completed stage, never from the checkout.

Before any connection, spawn or file read, the guard refuses the held database, its sidecars and the relay token. It also refuses case, stream, trailing-dot and short-name spellings, traversal, paths outside the run root, link or junction components, hard-linked state and existing databases not recorded in the run manifest. The only accepted seed is `data/backups/pre-review-resume-20261104-234928.db`, copied into a fresh run. A final-component symlink among read-only inputs is resolved to its declared target, which then passes the same checks.

`init` writes an owned config whose triage routes start with a known-closed loopback route. `start`, `stop`, `status` and `kill` act on recorded identities only. `state`, `detail` and `inspect` read the page, API and scratch database. `approve` and `make-ticket` use the page token and Origin. `remote`, `interrupt` and `archive` act only on sessions tagged with the run's store and directory; `archive` skips running sessions and sessions with queued input.

## Later rollout gates

- Live checks touch only owned scratch instances. Held database access, migration or a live copy requires explicit approval before any operation.
- Live source startup and source/profile acceptance require their own approved scope. Google Chat/Gmail adapters do not activate an existing instance; absent relay accounts remain outside coverage.
- The review period uses tickets on and chats off. It ends only on Antonio's explicit decision. Chat activation and any harmless real-chat proof require separate approval.
- Default-branch merge remains a separate decision. Passing implementation tests do not authorize it.
- V1 proof cleanup requires explicit confirmation naming the artifacts. Backups remain retained. No proof, cache or backup deletion is part of this procedure.

Code rollback uses revert commits. A database rollback uses a new parallel instance restored from a retained backup and a separately selected config, preserving the original instance. No database deletion or destructive overwrite is required.

Earlier unassigned startup timeout, receipt-publication errno/holder failures and the original tracing incident remain recorded. Passing documentation examples or later tests do not diagnose or clear them. No claim is made that protected state has historically remained untouched or that staging is an OS sandbox. Live Outlook acceptance has not run: Classic Outlook was not running during the recorded live checks, so only its explicit not-running failure was observed.
