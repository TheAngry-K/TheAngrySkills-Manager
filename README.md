# TheAngrySkills

Having a skill installed doesn’t mean your agent will look for it. TheAngrySkills gives Claude Code, Codex, OpenClaw, and Hermes a local skill vault their agents can search and load from on demand. An optional hint can suggest a skill before an agent answers.

In a Claude Code benchmark on requests with a matching skill, the agent loaded the right one on **2 of 77 requests without a hint** and **51 of 77 with one**. [See the benchmark and live results](#why-a-hint).

[Install on macOS](docs/install.md) · [Share a vault with Git](docs/install.md#share-a-vault-with-git) · [What leaves your machine](#privacy-what-leaves-your-machine)

## Install on macOS

You need Git, Node.js 26 with npm, Apple’s Command Line Tools, and a working host from the table below. Follow the [install guide](docs/install.md) to clone the public source, build it, start the local gateway, and connect your host. Keep the checkout in place so the login service can find the built CLI.

**Vault only:** You don’t need a TypeSafe key to search or load skills. Skip key setup. On OpenClaw, disable hints as shown in the guide; a plugin left at its default can ask OpenClaw’s decision model even without a TypeSafe key.

**Optional hints:** Claude Code, Codex, and OpenClaw can use the gateway’s TypeSafe Jev hint. That requires your own [TypeSafe](https://typesafe.ai/) key, may count toward your usage, and can send prompt text and skill metadata to TypeSafe even when no hint appears. OpenClaw can also use its own decision model instead. [Read the privacy details](#privacy-what-leaves-your-machine) before opting in.

| Host | What the install adds |
| --- | --- |
| [Claude Code](docs/install.md#claude-code) | HTTP MCP connection, router skill, and prompt hook |
| [Codex](docs/install.md#codex) | HTTP MCP connection, router skill, and prompt hook that you review and trust separately for hints |
| [OpenClaw](docs/install.md#openclaw) | Local plugin with vault tools and an optional prompt hint |
| [Hermes](docs/install.md#hermes-vault-only) | HTTP MCP connection and router skill, no automatic hint |

## Quick start: watch a skill load

After connecting a host with the guide’s sample vault, start a fresh session. Ask the agent to find and load `meeting-checklist` from TheAngrySkills. Look for a successful MCP `load` or OpenClaw `vault_load` that returns the skill, not just an answer in checklist form.

If you enabled the TypeSafe gateway hint, try the [prompt check](docs/install.md#check-the-prompt-path) next. It shows how to distinguish a working connection, a prompt reaching the gateway, a recommendation, and an actual skill load.

## Why a hint?

In a [Claude Code benchmark](bench/skill-trigger/README.md#claude-code-results), the agent loaded the right skill on **2 of 77 requests without a hint** and **51 of 77 with one**. All 77 had a matching skill, but none mentioned skills. The benchmark used the OpenClaw plugin’s hint code; it did not test the gateway hint code used by the installed Claude Code and Codex hooks.

In [controlled OpenClaw trials](bench/skill-trigger-openclaw/README.md#controlled-openclaw-results), the vault went from **70 to 103 correct loads out of 120**. Separately, **25.4% of single-skill hints** were followed by a load in an [earlier OpenClaw rollout](bench/skill-trigger-openclaw/README.md#live-openclaw-follow-through). That measures follow-through, not whether the skill was right.

## How it works

- **One vault, no copies.** Point the installers at one folder, separate from the hosts’ own skills directories. Each skill lives in a subfolder with a `SKILL.md`. Agents can look up a skill without listing the entire vault in every prompt.
- **Local access.** The gateway listens on loopback. Agents read skill instructions and resources on demand over [MCP](https://modelcontextprotocol.io/) or through the OpenClaw plugin’s vault tools.
- **A hint is not a load.** If enabled, a hint can name one skill, suggest a short list to check, or stay quiet. The agent still decides whether to load and use a skill.

## Privacy: what leaves your machine

**Local vault does not mean local inference.** With the gateway hint configured, the host hook sends up to the first **4,000 characters** of your prompt to the local gateway. On a model call the gateway sends prompt text, skill names and descriptions, and sometimes excerpts from shortlisted skills to TypeSafe’s Jev. OpenClaw can also pass part of the previous assistant reply. If you choose OpenClaw’s own decision model for hints instead, its configured provider handles the hint data.

The vault is not uploaded as a folder. A loaded skill, its resources, or a search result can enter the agent’s context and reach the host’s configured model provider even with hints off. Start with the sample vault and non-sensitive prompts.

## Uninstall

Use the uninstall step for [Claude Code](docs/install.md#claude-code), [Codex](docs/install.md#codex), [OpenClaw](docs/install.md#openclaw), or [Hermes](docs/install.md#hermes-vault-only). Review anything the uninstaller reports as kept. Once your hosts are disconnected, [stop the login service](docs/install.md#stop-the-local-service). Stopping it does not delete your vault, gateway data, or key file.

## Status

Alpha, available from source. The [macOS install guide](docs/install.md) covers setup, checks, and troubleshooting.

## Development and contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for reporting an issue, running the npm checks, or sending a patch. For install problems, include the host, the failed step, and redacted output. Don’t include real prompts, vault content, keys, or host config files.

## License

[MIT](LICENSE)
