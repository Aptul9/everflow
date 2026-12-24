---
created: 2026-12-24
status: built, design review and triage KB open
repo: Aptul9/everflow, stacked on feat/bip-lead (3495646)
---

# Everflow: one instance, each client's chats on its own OpenChamber

## Why

Two Everflow instances run today, one per machine, each with its own board. One central Everflow should read every mailbox and chat, and send each client's work to the OpenChamber machine set aside for that client, which has the tools, access and knowledge base for it.

## Goals

- One board and one message store.
- A client's ticket chats, lead chat and prepared calls run on that client's machine and on no other.
- A machine that is off delays its own client only.
- An instance without machines behaves as before.

## Non-goals

- A second Everflow, a worker or a CLI on the client's machine.
- Sending mail or chat through Everflow. Chats keep using their communication tools.
- Moving the live clients to one instance.

## Anti-goals

- A chat that falls back to another machine because its own is off.
- A message of one client that reaches another client's machine.
- A chat taken for deleted because its machine is away.

## Approaches

1. **Central Everflow over OpenChamber's own link to its paired machines** (chosen). OpenChamber already names a folder on a paired machine `/nodes/<machine id>/<path>` and serves its sessions through the same API. Everflow only has to use those folders. Messages stay central, so the workflow changes least.
2. **An Everflow worker on each machine, summaries only in the centre.** Keeps source messages on the client's machine. Needs a second program to deploy and a protocol between the two.
3. **Everflow connects to each OpenChamber directly.** Needs a public address or a tunnel per machine, which the relay already replaces.

## Design

**Config.** `[machines.<name>]` holds the machine id in OpenChamber, and optionally its vault path and chat model. `[clients.<name>] machine` pins a client; `directory` is then an absolute path on that machine. An unknown machine or a missing folder stops the start.

**Where a chat runs.** The ticket stores the machine its chat was opened on. The client's setting decides for new chats only, so a client can be moved while its open chats finish where they are. A lead moves with its next delivery.

**Commands.** Chats use Everflow's command line for message search and routing, which does not exist on another machine. A remote chat writes the command in a fenced `everflow` block of its reply. Everflow runs it when it collects the reply and sends the answer back as the next input.

- A job may search its client's messages, show its client's tickets and tell its own lead something. A lead may run the routing commands of its client. Everything else is refused, and so is another client's name.
- Commands run in the transaction that settles the reply, so a restart runs none twice.
- At most 40 commands per reply and 10 answers in a row for a job, then the chat is told to go on without them.

**Client separation.** While a client is pinned, a reference shared between customers, such as a ticket key, links nothing across it. Triage may name only the client a message came from, when that is known. Mail of accounts no client claims is left out of a pinned client's search and related messages.

**A machine that is off.** `turn_concurrency` counts per machine. Health is kept per machine (`opencode:<name>`). Titles and waits leave its chats out for a minute after a failed call, and maintenance asks it for one chat at a time. Each request names the machine of its chat: OpenChamber then answers 503 for an absent machine and 404 only for a deleted chat.

## Limits accepted

- The Overview's client chat stays on the machine Everflow runs on: it reads the notes and runs the commands that live there.
- A remote chat's files do not open in the board's file panel. They open in OpenChamber.
- A message from no known client can still be assigned to a pinned client by triage.
- Separation covers what Everflow hands out. The communication tools of a machine are not limited per client by this change.

## Left open

- **Triage and the KB.** Triage still searches the vault on Everflow's machine. The options are that copy, a live lookup on the client's machine, or triage on that machine.
- **Where the central instance runs.** It needs an OpenChamber paired with every client machine. On 2026-12-24 the laptop is paired with oe-vm; oe-vm is paired with none.
- **Google Chat.** One instance reads one Google Chat account, and the two live instances use different ones.
