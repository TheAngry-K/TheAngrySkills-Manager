# Contributing to TheAngrySkills

## Before you start

- Open an issue and agree on the approach with a maintainer before starting a nontrivial change. Use the bug or feature form. Report vulnerabilities privately instead; see [SECURITY.md](SECURITY.md).
- Keep each pull request to one behavior change. Explain what changes for users and why, add or update the closest test, and leave unrelated cleanup for another PR. For a bug fix, put the failing regression test in a commit before the fix when practical.
- Do not add comments to shipped JavaScript or TypeScript. Prefer names, types, and tests that explain the behavior. The [comment check](scripts/no-comments.mjs) documents and enforces the narrow exceptions.

## Build and test

Use Node.js 26 (CI uses 26.14.0). Run these commands from the repository root:

```sh
node --version
npm ci --ignore-scripts
npm run build
npm run lint
npm run check
npm run check:comments
```

From the public checkout, run the portable suite in Bash after building. It uses fixture hosts and does not run the real launchd integration test. Leave the real-host tests disabled.

```bash
(
  unset THEANGRY_REAL_OPENCLAW THEANGRY_REAL_HERMES
  scratch="$(mktemp -d)"
  trap 'rm -rf -- "$scratch"' EXIT
  mkdir -m 700 "$scratch/home" "$scratch/tmp"
  export HOME="$scratch/home" TMPDIR="$scratch/tmp" TMP="$scratch/tmp" TEMP="$scratch/tmp"
  umask 022
  shopt -s nullglob
  tests=()
  for file in dist/tests/*.test.js; do
    [[ "$file" == dist/tests/autostart.test.js ]] || tests+=("$file")
  done
  if ((${#tests[@]} == 0)); then
    printf '%s\n' 'No compiled portable tests; run npm run build first.' >&2
    exit 1
  fi
  node --test "${tests[@]}"
)
```

## Review and merge

Include the commands you ran, their relevant output, and a linked issue in the pull request. Never paste credentials or private logs. Submit outside contributions from a fork. Once the repository’s fork approval policy is enabled, GitHub holds those workflow runs from outside contributors until an authorized maintainer approves them. Workflow approval is not code review: a maintainer must also approve the pull request before it can merge, and **Can this merge?** must pass. Maintainer PRs are merged by the maintainer. The maintainer uses the ruleset bypass for their own PRs, not for outside contributions.
