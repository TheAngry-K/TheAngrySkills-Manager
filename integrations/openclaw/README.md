# TheAngrySkills for OpenClaw

An OpenClaw plugin that gives agents four native tools over the operator's skill vault, served by the local TheAngrySkills gateway:

| Tool | Does |
|---|---|
| `vault_search` | finds skills in the vault by a short task description |
| `vault_load` | returns a skill's body and file list, by `handle` or `name` |
| `vault_read` | reads a file a loaded skill lists, by resource handle |
| `vault_usage` | which vault skills are used most, from OpenClaw's own skill memory |

The vault holds far more skills than fit in an agent's skill list. Instead of listing them, the plugin ships one entry skill,
`skill-vault` (`skills/skill-vault/SKILL.md`, loaded through the manifest's `skills` field while the plugin is enabled). Its
short description points the agent to the vault before substantial work. Its body explains how to call the tools, including through
`dispatch_action` when OpenClaw has deferred them. The plugin also adds a line of prompt guidance.

An agent whose skill list still holds the vault's skills directly (OpenClaw reads `~/.agents/skills` as one of its own roots) has
little reason to search: narrow its list with OpenClaw's per-agent allowlist (`agents.entries.<id>.skills`) and keep `skill-vault`
in it.

## Install

Use the [OpenClaw section of the macOS install guide](../../docs/install.md#openclaw), after completing its earlier gateway and vault steps. The guide covers the default OpenClaw profile and checks both gateways. It starts TheAngrySkills on loopback; the installer writes the plugin’s `gatewayUrl` as `http://127.0.0.1:4791/mcp` by default, or uses the port you set in the guide.

The installer links a local copy of this plugin and accepts its declared conversation-read capability. Review the plugin before installing it: that capability lets its `before_prompt_build` hook read your message when hints are enabled. The installer configures the MCP endpoint (`gatewayUrl`), the path to the harness token file (`tokenFile`), and the vault folder (`vaultRoot`). The token file is private (mode `0600`); the token itself is not put in the plugin config. The plugin rereads the file on each call.

## Hint configuration

The vault tools work without a hint model or a TypeSafe key. For **vault only**, set `plugins.entries.theangry-skills.config.hint` to `false` as shown in the install guide. The plugin enables hints by default when this field is unset.

With hints enabled, `plugins.entries.theangry-skills.config.hintSource` chooses the decision provider:

| Value | Who decides |
| --- | --- |
| `gateway` | The local TheAngrySkills gateway alone. Use the guide’s optional TypeSafe setup. |
| `native` | OpenClaw’s decision model alone. It uses OpenClaw’s configured provider and does not fall back to TypeSafe. |
| `auto` (plugin default) | OpenClaw’s decision model first, then the TheAngrySkills gateway if the native path is unavailable or fails. |

A model call can receive prompt text, part of the previous assistant reply, skill names and descriptions, and excerpts from shortlisted skills. This can happen even when the hook gives no hint, and calls may count toward the chosen provider’s usage. Vault files stay local as a collection; anything an agent loads or reads into context can reach the host’s model provider independently of hints.

The hint can name one skill, suggest up to three to check, or stay quiet. A hint is not a load. An optional OpenAI-compatible prediction model on the gateway can check Jev’s shortlist; when it participates, a single-skill hint requires agreement. The gateway limits a harness to four gateway hints at once and 60 starts per minute; `hint_busy` leaves the turn running without a gateway hint.

For troubleshooting, you can set `plugins.entries.theangry-skills.config.hintLog` to an absolute path for a JSON-lines log of outcomes such as `hint`, `search`, `quiet`, `skipped`, or `off`, without the message text. Keep that file private: it can include skill names. The gateway records decisions and observed follow-through per agent without storing the message in its usage store. The [prompt check in the install guide](../../docs/install.md#check-the-prompt-path) shows the stats command for the gateway-hint setup.

## Which skills each agent sees

Each agent sees the vault skills OpenClaw would show it, by OpenClaw's own rules. A skill is left out of that agent's search, load,
hint and `vault_usage` when any of these holds:

- it is switched off in `skills.entries.<name>.enabled`;
- it is missing from the agent's `skills` list (an agent with no list takes `agents.defaults.skills`, and no list at all allows every skill);
- it says `disable-model-invocation: true`, so only a person starts it by name.

The plugin reads OpenClaw's current config on each call. It sends that agent's view to the gateway under
`_meta["theangryskills/view"]`. The gateway applies the view on top of the harness's scope (`v2 gateway scope`). A view can only
take skills away, and one the gateway cannot read shows nothing. Skill requirements (binaries, env) are not checked.

To inspect the per-agent skill lists, use `v2 gateway assign` from the checkout and setup terminal used in the install guide:

```sh
./bin/theangry-skills v2 gateway assign --json --gateway-dir "$GATEWAY_DIR" --harness openclaw --vault-root "$VAULT_ROOT" --openclaw-bin "$OPENCLAW_BIN" --action show
```

The same command accepts `give`, `take`, `inherit`, and `undo` as actions. For example, on a host with fictional agents `agent-alpha` and `agent-beta`, you could take `meeting-checklist` from the first and give it to the second. Use your actual agent IDs and skill names with `--agent` and `--skill`. `assign` changes the list through OpenClaw’s own `config set` and `config unset`, not by editing `openclaw.json` directly.

- **`show`.** For each agent, it shows where its skills come from (its own list, `agents.defaults.skills`, or every skill), how many it
  sees (OpenClaw's and the vault's), how many vault skills are among them, and how many description characters the usable OpenClaw
  skills put in its prompt.
- **Previews.** `give`, `take` and `inherit` preview the change, with the before and after counts and characters, and change nothing
  until `--apply`. A `give` or `take` that would not change what the agent sees writes nothing, and a name neither OpenClaw nor the
  vault has is refused.
- **An agent with no list of its own.** OpenClaw's own list replaces the default instead of adding to it. So giving or taking one skill
  from such an agent writes the whole set it sees today, OpenClaw's skills and the vault's, changed by that skill. From then on it does
  not pick up new skills until `inherit` puts it back on the default.
- **Undo.** Each change is written first to `assignments/openclaw.jsonl` in the gateway folder. `undo` puts the previous list back, one
  change at a time, and refuses if the list was changed some other way since, or if the agent was removed. Undo without `--agent`
  stops at the newest change it cannot undo; pass `--agent <id>` to reach another agent's changes. A line cut short by a crash is
  skipped.
- **Refused writes.** OpenClaw refuses a config write that leaves the file under half its size. This only happens when the list is most
  of the file, so in practice only with a small test config, and it can refuse an `undo` of a `take` the same way. The command
  reports OpenClaw's own message, and nothing changes. OpenClaw keeps the refused file next to its config as `openclaw.json.rejected.*`.

## How use is recorded

Each successful `vault_load` calls `api.runtime.skills.recordUsed` for `<vaultRoot>/<folder>/SKILL.md` from inside the tool's
`execute`, so OpenClaw counts it under the vault skill's name and attributes it to the running agent. A native read of that file adds
to the same row. The source is `workspace`, and the path marks a vault skill. Without `vaultRoot` (a remote gateway) the path is the
stand-in `/theangryskills-vault/<folder>/SKILL.md`. The call works from a native plugin tool. An external MCP server or a hook runs
outside the tool call that carries the recorder. A recording failure never fails the load.

On OpenClaw 2026.11.10 the use shows up in three places.

- **`vault_usage`.** Ask the agent which skills you use most. It reads OpenClaw's counts for every skill the gateway shows this
  harness. The answer leaves out skills outside the vault, and skills since removed or renamed.
- **Metrics.** With the bundled `diagnostics-prometheus` plugin and `diagnostics.enabled` on, `/api/diagnostics/prometheus` has
  `openclaw_skill_used_total{skill="to-tickets",...}`. `diagnostics-otel` exports the same event.
- **Run hooks.** `agent_end` lists the skill in `event.skillsUsed`, which Skill Workshop's background review receives.

We found no built-in "most used skills" screen in this version for skills OpenClaw did not write. The Skill Workshop ranks the skills
it learned. Only the Gateway saves skill use, so a headless `openclaw agent exec` turn counts nothing.

## What OpenClaw installs itself

When OpenClaw installs a skill into an agent's workspace, from ClawHub or from a folder, the skill stays where OpenClaw put it. OpenClaw
keeps its lock, its updates and its checks. The manager does not move the skill into the vault. It sees the install in two ways.

- **The workspaces.** The fleet reads `workspace` (the default agent) and `workspace-<agent>` in OpenClaw's state folder
  (`OPENCLAW_STATE_DIR`, else `~/.openclaw`). For each skill it reads ClawHub's `.clawhub/lock.json`, the skill's
  `.clawhub/origin.json`, or a folder install's `.openclaw/source-origin.json`. It records the slug, version and install time. When the vault
  has a skill with the same name, it compares the two SKILL.md files: the same text, an older one (written before the vault's, so
  most likely a revision the vault has moved past), or a variant (written after it, or a ClawHub install, which keeps its own
  versions). The vault keeps no history, so older and variant are told apart by when each file was last written. Every install shows up this way, including one made with `openclaw skills install` in a
  terminal. A workspace configured somewhere else is not read.
- **`skill_changed`.** When an install, update or removal goes through the Gateway, the plugin sends the action, source, skill name,
  version, content hash and owning agents to the gateway, which keeps them for 180 days. That covers ClawHub installs from the Control
  UI or the `skills.install` method, and skills the Workshop writes. The CLI's `openclaw skills install` loads no plugins, so it raises
  no event. A library import stages the skill in a temporary folder that no agent owns, so the plugin does not send it.

## When something is wrong

- **Token file missing, unreadable, or refused:** The tool error tells you which check failed. Don’t print or share the token. Check that the installer’s `tokenFile` still points at the private file it created. Use the [guide](../../docs/install.md#openclaw) to uninstall and reconnect if the enrollment needs replacing.
- **TheAngrySkills gateway unreachable:** Return to [step 2 of the guide](../../docs/install.md#2-start-the-local-theangryskills-gateway) and use the same gateway folder and port as the install. Check `"listening":true`.
- **OpenClaw Gateway reachable but vault tools unavailable:** Check that the plugin is enabled and follow the guide’s fresh-session `vault_search` check. For `not_found`, check the vault path and the agent’s allowlist.
