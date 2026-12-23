# Spent recovery budget: a later STATUS settles it, a removed model no longer causes it

## Problem

- A chat keeps the model it was created with. When that model is removed from `opencode.jsonc`, the next input fails with `provider.no-route`, both recoveries fail the same way within a minute, and the collector parks with `Input recovery budget exhausted after 2 recoveries`.
- `stage()` shows Failed while any job of the ticket is parked. When the chat carries on and ends a turn with a valid STATUS, the sync stores that report, but only collectors parked on a reply without a valid STATUS (`invalid_result`) are settled. The ticket stays Failed.

## Goals

- A later reply with a valid STATUS takes the ticket out of Failed.
- An input that fails because the chat's model is gone moves the chat to the current default model and goes on.

Non-goals: moving idle chats before their next input, changing the recovery budget, changing other parked job kinds.

## Approaches

- Settle in code and move the chat on `provider.no-route`: chosen. Covers existing and future chats and later model changes.
- Correct the database by hand: clears one ticket, returns with the next failure.
- Keep removed models in `opencode.jsonc`: hides the cause until the next model change, does not clear Failed.

## Design

- `unreadBefore` in `src/core/chat.ts` also returns collectors parked with a `failed_result` that completed before the reply. An input with outcome `lost` is left out: it never reached the chat, so no later reply covers it.
- `settleUnread` marks the batches of such a turn `forwarded` and sends on the input queued behind it.
- `failover` in `src/core/chat.ts` handles `provider.no-route`: the target is the chat model of new tickets (`modelChoice`), or `[opencode] model` when the chat already runs on that one. With no other model it changes nothing. The recovery goes out at once and still counts against the budget.
- `src/core/jobs.ts`: any parked collector leaves the ticket's sync on. The present condition does this only because a comparison with NULL is not true.

## Plan

- [x] Tests in `tests/recovery.test.ts`, failing on `main`: later STATUS settles; older STATUS does not; lost input stays Failed; removed model moves to the default; page choice wins over the config; no other model leaves the chat alone.
- [x] `src/core/chat.ts` and `src/core/jobs.ts` as above, README paragraph on recovery.
- [ ] Full gate, pull request, merge, deploy, check of ticket #563 on the live instance.
