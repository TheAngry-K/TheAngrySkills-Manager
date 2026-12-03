# Install TheAngrySkills on macOS

Use Terminal in your logged-in macOS desktop session, as yourself and without sudo. The steps start one local service and connect one host. Start with vault access alone, or opt in to an external decision provider for automatic hints. Check the result at each step before moving on.

## Before you start

- Use a Mac with Git, [Node.js 26](https://nodejs.org/en/download) (26.14.0 is the version used in CI), npm, and Apple’s Command Line Tools. The build needs npm registry access and a working C compiler. In the terminal you’ll install from, run:

  ```sh
  node -v
  node -p 'process.execPath'
  /usr/bin/cc --version
  ```

  Expect `v26.x.x`, the absolute path to the Node you intend to use, and Apple Clang version output. After switching Node versions, repeat the first two checks in the install terminal; if the old version or path persists, open a fresh terminal and recheck.
- Install at least one host: Claude Code, Codex, OpenClaw, or Hermes. The `command -v` in that host’s install block must resolve to an absolute executable path, not an alias. Sign in or configure a model in your host before the live prompt test; that’s separate from registering the local vault.

## Choose vault only or add hints

- **Vault only:** Skip step 3. On a fresh gateway, Claude Code and Codex can use the vault without a TypeSafe key; their installed hooks don’t call TypeSafe without hint configuration. You don’t need to trust the Codex hook for vault access. Follow the OpenClaw section to turn its hint off; without that step the plugin can still use OpenClaw’s decision model. Hermes only supports vault access.
- **Gateway hints (optional):** Use step 3 with your own [TypeSafe](https://typesafe.ai/) API key. The vault stays on your Mac, but Jev can receive prompt text, previous-turn context passed by OpenClaw, and descriptions or excerpts of candidate skills. Calls may count toward your TypeSafe usage even when the hook gives no hint. Use a sample vault and non-sensitive prompts. OpenClaw can use its own decision model instead of Jev; see the [plugin reference](../integrations/openclaw/README.md#hint-configuration) for that option.

In either mode, your host’s model provider may receive anything the agent loads into context.

## 1. Get the code and build

```sh
git clone https://github.com/TheAngryPit/TheAngrySkills-Manager.git &&
cd TheAngrySkills-Manager &&
npm ci --ignore-scripts && npm run build
```

The build must exit successfully. Run the rest from the checkout and keep it in place: the login service runs the built CLI from this folder.

## 2. Start the local TheAngrySkills gateway

```sh
export GATEWAY_DIR="$HOME/.theangryskills/gateway"
PORT=${PORT:-4791}
./bin/theangry-skills v2 gateway autostart --gateway-dir "$GATEWAY_DIR" --port "$PORT" --json --apply
```

Autostart registers the login service with launchd and starts it on `127.0.0.1`. Continue only on exit 0 with `"status":"ok"` and `"listening":true`. If the gateway never starts listening, autostart exits non-zero; use the `log` path in the response to diagnose the startup failure. The login job can still be registered. If the port is in use, set `PORT` to a free port, rerun autostart and keep that value for step 5. This guide assumes a first install, not a move to a new port after connecting a host.

## 3. Set and test the TypeSafe key

Skip this step for vault-only access or if you’ll use OpenClaw’s own decision model instead. To enable the gateway hint, run this separately after the gateway is listening:

```sh
./scripts/set-typesafe-key.sh
```

At the prompt, paste the key and press Return. The characters stay hidden. The helper saves the key in a mode `0600` file in the gateway folder, not in shell history. It registers the file and calls TypeSafe directly with a made-up meeting note. A final line such as `TypeSafe test hint: hint` (or `search` or `quiet`) means Jev answered. If the test fails, fix the key or connectivity and rerun the helper before testing hints. Local host registration does not require the key, and this test does not check the local gateway or the host. It may count toward your TypeSafe usage.

## 4. Choose a vault

A vault is a folder with one subfolder per skill. Each subfolder has a `SKILL.md`. To try the install without your own skills, make a small sample vault:

```sh
VAULT_ROOT=$(mktemp -d "$HOME/theangryskills-demo-vault.XXXXXX")
mkdir -p "$VAULT_ROOT/meeting-checklist" "$VAULT_ROOT/unit-converter"
cat > "$VAULT_ROOT/meeting-checklist/SKILL.md" <<'SKILL'
---
name: meeting-checklist
description: Turn meeting notes into a checklist of action items with owners.
---
List each action as a checkbox, with its owner if known. Do not invent owners.
SKILL
cat > "$VAULT_ROOT/unit-converter/SKILL.md" <<'SKILL'
---
name: unit-converter
description: Convert measurements between metric and US units.
---
Show the converted value and its unit.
SKILL
```

If you already have a vault, set `VAULT_ROOT` to its absolute path instead. Use a separate folder, not any host’s installed skills folder. The host installer sets the vault it can read; it does not copy or move your skills. Automatic hints need at least two skills visible to the host.

### Share a vault with Git

Keep just the skill folders and their resources in a shared Git repository. Each member clones or pulls that repository into a local folder and sets `VAULT_ROOT` to the absolute path of their checkout before running step 5. When someone changes a skill, teammates pull that change into their own checkout. Review what the repository and its history contain before sharing it.

Keep `GATEWAY_DIR`, gateway databases, host configuration, harness tokens, and provider keys outside the shared repository. Each member starts their own local gateway and connects their own host. Git shares the skill files, not a running gateway or anyone’s credentials.

## 5. Connect a host

Pick one or more sections. Keep using the same terminal for the folder and port variables. Each install makes user-level changes only for the chosen host. Check that the installer reports `"status":"ok"` before opening a new session.

### Claude Code

```sh
./bin/theangry-skills v2 gateway install --target claude --claude-bin "$(command -v claude)" --gateway-dir "$GATEWAY_DIR" --vault-root "$VAULT_ROOT" --port "$PORT" --json --apply
claude mcp list
```

This registers the user-level HTTP MCP server `theangry-skills` and adds a router skill and a prompt hook. The hook asks the local gateway for a hint. Look for `theangry-skills` to show as connected. Then [verify a skill load](#verify-a-vault-load) in a fresh Claude Code session.

Uninstall:

```sh
./bin/theangry-skills v2 gateway uninstall --target claude --claude-bin "$(command -v claude)" --gateway-dir "$GATEWAY_DIR" --json
```

### Codex

```sh
./bin/theangry-skills v2 gateway install --target codex --codex-bin "$(command -v codex)" --gateway-dir "$GATEWAY_DIR" --vault-root "$VAULT_ROOT" --port "$PORT" --json --apply
```

This adds the `theangry-skills` MCP server to Codex’s `config.toml`, installs the `theangry-skills-router` skill, and appends one `UserPromptSubmit` hook to `hooks.json` in your Codex home. It creates `hooks.json` if needed and leaves your other hooks in order.

If you opted in to gateway hints, open `/hooks` in Codex and find the new `UserPromptSubmit` hook. Its command runs a `codex-hint-…mjs` script from the `installs` folder inside `GATEWAY_DIR`. Review the command and mark that hook as trusted. The installer does not grant trust for you. In a fresh session, use `/mcp` to check that the `theangry-skills` tools are available, then [verify a skill load](#verify-a-vault-load).

Uninstall removes the hook entry it added only if it is unchanged and unambiguous. It leaves your other hooks alone. Check `kept` even if the command reports `"status":"ok"`. If an edited or duplicated hook was left behind, review it in `/hooks` before treating the uninstall as complete.

```sh
./bin/theangry-skills v2 gateway uninstall --target codex --codex-bin "$(command -v codex)" --gateway-dir "$GATEWAY_DIR" --json
```

### OpenClaw

Run this on the Mac that runs your OpenClaw Gateway. If you haven’t set one up, follow [OpenClaw’s Getting Started guide](https://docs.openclaw.ai/start/getting-started). The commands here assume the default local OpenClaw profile and config in the same terminal, without custom state or config overrides. Don’t use them against a different profile by accident.

Restart **OpenClaw’s** Gateway (not the TheAngrySkills gateway) and verify that it answers RPC before installing the plugin:

```sh
OPENCLAW_BIN=$(command -v openclaw) &&
"$OPENCLAW_BIN" gateway restart &&
"$OPENCLAW_BIN" gateway status --require-rpc
```

Continue only if the status check succeeds and reports a successful RPC probe. Registration of a service alone is not proof that it is reachable. If the check fails, resolve the OpenClaw Gateway startup issue and rerun the status check.

The installer copies and links a local plugin, sets its gateway URL and vault path, and points it at a private token file. It accepts the local plugin’s conversation-read capability, which the hint hook uses to read prompts when enabled. Review the [plugin files](../integrations/openclaw/) before applying the install. Stop at any error; don’t send prompts in OpenClaw until you’ve chosen the hint setting and verified the restart.

```sh
./bin/theangry-skills v2 gateway install --target openclaw --openclaw-bin "$OPENCLAW_BIN" --gateway-dir "$GATEWAY_DIR" --vault-root "$VAULT_ROOT" --port "$PORT" --json --apply
```

For **vault only**, turn off the plugin’s hint:

```sh
"$OPENCLAW_BIN" config set plugins.entries.theangry-skills.config.hint false --strict-json
```

If you **opted into the TypeSafe gateway hint** and step 3 succeeded, run this instead:

```sh
"$OPENCLAW_BIN" config set plugins.entries.theangry-skills.config.hintSource gateway &&
"$OPENCLAW_BIN" config set plugins.entries.theangry-skills.config.hint true --strict-json
```

To use **OpenClaw’s decision model only**, use `native` instead of `gateway` in that block, keeping `hint` set to `true`. This path skips the TypeSafe key and the gateway-hint prompt test.

After configuring hints, restart and verify the OpenClaw Gateway:

```sh
"$OPENCLAW_BIN" gateway restart &&
"$OPENCLAW_BIN" gateway status --require-rpc
```

The final status check verifies the OpenClaw Gateway is reachable again, not that the plugin works. In a fresh OpenClaw session, ask the agent to call `vault_search` for a known skill in your chosen vault (`meeting-checklist` in the sample) and confirm it returns a match. If you use an agent skill allowlist, include `skill-vault` and the vault skills you want this agent to see. Allow at least two vault skills for the hint test. Use a separate fresh session for the prompt check.

Uninstall, then restart OpenClaw to unload the plugin from the running Gateway:

```sh
./bin/theangry-skills v2 gateway uninstall --target openclaw --openclaw-bin "$OPENCLAW_BIN" --gateway-dir "$GATEWAY_DIR" --json &&
"$OPENCLAW_BIN" gateway restart &&
"$OPENCLAW_BIN" gateway status --require-rpc
```

### Hermes (vault only)

```sh
./bin/theangry-skills v2 gateway install --target hermes --hermes-bin "$(command -v hermes)" --gateway-dir "$GATEWAY_DIR" --vault-root "$VAULT_ROOT" --port "$PORT" --json --apply &&
hermes mcp test theangry-skills
```

This registers an HTTP MCP connection and adds the router skill, without a prompt hook. Open a new Hermes session or use `/reload-mcp` in an existing one, then verify a load as described below.

Uninstall:

```sh
./bin/theangry-skills v2 gateway uninstall --target hermes --hermes-bin "$(command -v hermes)" --gateway-dir "$GATEWAY_DIR" --json
```

### Verify a vault load

In a fresh session, ask the agent to find and load `meeting-checklist` from TheAngrySkills, or name a known skill in your own vault. Look for a successful MCP `load` (Claude Code, Codex or Hermes) or `vault_load` (OpenClaw) returning the named skill. This works without hints and verifies access, not automatic selection.

### Check the prompt path

This check is for Claude Code, Codex, or OpenClaw with the **TypeSafe gateway hint** enabled. Verify these four states separately:

1. **Host connected.** Verify the Claude Code, Codex or OpenClaw connection as described above. An installer’s `"status":"ok"` alone proves registration, not that a prompt reached the gateway.
2. **Prompt hook reached the gateway.** Before prompting, choose the host you’re about to test (`claude`, `codex` or `openclaw`) and record its current prompt decisions:

   ```sh
   HINT_HOST=codex
   ./bin/theangry-skills v2 gateway hint --gateway-dir "$GATEWAY_DIR" --json --action stats --host "$HINT_HOST" --trigger user --days 1
   ```

   In a fresh host session, with no other prompts running on that host, send:

   > Use the action-checklist format: capture each owner and due date from these notes. Alex will book the room by Tuesday. Jo will send the agenda by Thursday.

   Run the same stats command again. An increase in `decisions` shows the prompt hook reached the gateway and it recorded a decision. No increase is inconclusive: a hook can run without recording a decision, for example if the gateway cannot get a model answer. If Claude Code or Codex shows hook execution for the turn, check for the installed `UserPromptSubmit` hook there; that shows local execution, not a server decision. In Codex, check hook trust first.
3. **Server chose a skill.** Compare `actions` before and after (an absent counter is zero). An increase in `hint` means the server recommended a skill; `search` means it suggested a search, sometimes with a shortlist; `quiet` means it gave no hint. These counters do not identify which skill the server recommended or prove that the agent used it.
4. **Agent loaded the skill.** In the turn’s tool activity, look for a successful `load` from the `theangry-skills` MCP server (Claude Code or Codex) or `vault_load` (OpenClaw) returning `meeting-checklist`. The hint may not appear in the chat reply, and a checklist alone is not evidence that the vault was used. For your own vault, use a prompt that fits one of its skills and look for the matching load.

## Troubleshooting

- **Only the generic vault reminder:** In Claude Code and Codex, the hook falls back to this reminder when it cannot get a hint. The key may be missing or invalid, or the local service may be down. In OpenClaw, a failed hint can leave only the plugin’s usual vault guidance. Check the key setup without printing the key:

  ```sh
  ./bin/theangry-skills v2 gateway hint --gateway-dir "$GATEWAY_DIR" --json --action show
  ```

  If it says `hint_not_configured` and you want gateway hints, run the key helper from step 3. That result is normal for a fresh vault-only setup. You can also rerun the helper to replace an invalid key and test the new one. A quiet turn is normal when the prompt does not fit a skill.

- **MCP server shows as failed:** Rerun the `autostart` command from step 2. Check for `"listening":true`, then start a new host session. If the service still fails, read `gateway.log` in the gateway folder. If the service is listening but Claude Code still reports a failure, check it with `claude mcp list`. Use the same gateway folder for setup, install, and uninstall. Don’t share host config files: they can contain credentials.

- **Codex asks to trust the hook, or no hint appears:** If you only want vault access, leave the hook untrusted. If you enabled gateway hints, Codex will not run an untrusted hook. Open `/hooks`, review the TheAngrySkills `UserPromptSubmit` command, and trust that entry if it matches the install above. Open a fresh session and try the sample prompt again. If there is still no hint, check the key and gateway as described above.

## Stop the local service

Uninstall the hosts you connected, then run:

```sh
./bin/theangry-skills v2 gateway autostart-remove --gateway-dir "$GATEWAY_DIR" --json
```

This removes the login service. It does not delete your vault, gateway data, or TypeSafe key file.
