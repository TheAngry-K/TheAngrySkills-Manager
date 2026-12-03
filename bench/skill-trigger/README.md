# Skill loading in Claude Code

Does Claude Code load the right skill when an ordinary request never mentions skills? This benchmark compares the same skill vault with and without a short hint before the request.

## Claude Code results

On November 25, 2026, Claude Code (Sonnet) ran 102 planning-only requests once per arm against a 227-skill vault. Of those requests, 77 had a labelled target skill and 25 had no matching skill. The test counted actual loads, not a plan that named a skill.

| Outcome | Vault without hint | Vault with hint | Emulated Executor skills tool | Hosted Executor skills tool |
| --- | ---: | ---: | ---: | ---: |
| Loaded the labelled skill | 2/77 (2.6%) | **51/77 (66.2%)** | 0/77 | 1/77 (1.3%) |
| Loaded nothing when no skill matched | 25/25 | 24/25 | 25/25 | 25/25 |

The hint arm loaded a wrong skill on seven of the 77 target requests and loaded a skill on one request where none matched. It loaded or named the labelled skill in its plan on 69 of 77 requests; that broader measure is not the load rate.

## What the benchmark measures

The two vault arms offered the same tools and entry skill. The hinted arm also received a hint computed once per request using the OpenClaw plugin's hint code. This was **not** a benchmark of the separate gateway hint code used by the Claude Code and Codex hooks. The two Executor arms tested only skill discovery and loading, not their broader tool capabilities.

One run per request, one agent model, one vault and a planning-only prompt make this a test of skill loading under those conditions, not of task completion or a general ranking. This page reports aggregate results; it is not a reproduction package. See also the [controlled OpenClaw results](../skill-trigger-openclaw/README.md#controlled-openclaw-results).
