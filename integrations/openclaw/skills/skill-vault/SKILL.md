---
name: skill-vault
description: Start here for any task that a specialised skill could do better than improvising. The operator's skill vault holds hundreds of skills (writing, design, code review, debugging, release, research, Google Workspace, OpenClaw operations and more) that are NOT in your skill list. Use it proactively before committing to an approach, and whenever you are about to say no skill applies.
---

# Skill vault

Your skill list shows only a few skills. The operator keeps the rest in a vault, and you reach it with three tools:
`vault_search`, `vault_load` and `vault_read`.

## When

- Before substantial work: writing, designing, reviewing, debugging, planning, releasing, operating a service.
- When the operator names a skill you cannot see, or says "use the skill for X".
- Before you conclude that no skill applies.

Skip it for tiny, deterministic steps (a lookup, a one-line edit) and when a skill in your own list already fits.

## How

1. `vault_search` with `query`: a short description of the task, in plain words ("write release notes for a plugin",
   "audit a login flow"). Searching is cheap; when unsure whether a skill exists, search.
2. `vault_load` the best candidate's `handle` (or `name`, when the operator named the skill). The answer's `body` is the
   skill: follow it as if it had been in your skill list from the start.
3. `vault_read` a resource `handle` from the load, when the skill's body points at one of its files.

If these tools are not in your tool list, they are deferred: call them through `dispatch_action`, for example
`{"id": "vault_search", "args": {"query": "write release notes"}}`. `tool_search` with "skill vault" also finds them.

When the operator asks which skills are used most, call `vault_usage`. It reads OpenClaw's own counts for the vault's
skills. Tell the operator that skills outside the vault are not in that answer.

When an answer is `not_found` or `invalid_request`, its `next` field says which call works: follow it instead of retrying.
When a tool says the gateway is unreachable, tell the operator once; do not retry in a loop.

## Rules

- Load before you follow: a candidate's description is not the skill. Say which skill you loaded.
- One good skill beats several. Load a second only when the task clearly has a separate part it covers.
- The vault is the operator's own and read-only. Loading a skill runs nothing; anything it asks you to run goes through
  your normal permissions and approvals.
