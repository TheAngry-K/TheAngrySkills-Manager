#!/bin/sh
set +x
set +a
set -eu
umask 077

repo_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cli="$repo_dir/bin/theangry-skills"
gateway_dir=${GATEWAY_DIR:-"$HOME/.theangryskills/gateway"}
[ -f "$repo_dir/dist/src/gateway/hint.js" ] || {
  printf '%s\n' 'Build TheAngrySkills first: npm run build' >&2
  exit 1
}

node --input-type=module - "$gateway_dir" <<'JS'
import { lstatSync } from 'node:fs';
try {
  const dir = lstatSync(process.argv[2]);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) throw Error();
} catch {
  console.error('Start the gateway first and use its private gateway folder.');
  process.exitCode = 1;
}
JS

gateway_dir=$(CDPATH= cd -- "$gateway_dir" && pwd -P)
key_file="$gateway_dir/typesafe.key"
if [ -L "$key_file" ] || { [ -e "$key_file" ] && [ ! -f "$key_file" ]; }; then
  printf '%s\n' 'Refusing to replace a non-regular TypeSafe key file.' >&2
  exit 1
fi

exec 3<>/dev/tty
saved_tty=$(stty -g <&3)
restore_tty() {
  if [ -n "$saved_tty" ]; then
    stty "$saved_tty" <&3
    printf '\n' >&3
    saved_tty=''
  fi
}
temporary=''
trap 'restore_tty; if [ -n "$temporary" ]; then rm -f -- "$temporary"; fi' 0
trap 'exit 130' INT
trap 'exit 129' HUP
trap 'exit 143' TERM
unset typesafe_key
stty -echo <&3
printf 'TypeSafe key: ' >&3
IFS= read -r typesafe_key <&3
restore_tty
exec 3>&-

case "$typesafe_key" in
  ''|*[[:space:]]*) printf '%s\n' 'Enter one non-empty key with no spaces.' >&2; exit 1 ;;
esac
if [ "${#typesafe_key}" -ge 4096 ]; then
  printf '%s\n' 'The key is too long.' >&2
  exit 1
fi

temporary=$(mktemp "$gateway_dir/.typesafe-key.XXXXXX")
printf '%s\n' "$typesafe_key" > "$temporary"
unset typesafe_key
mv -f -- "$temporary" "$key_file"
temporary=''

"$cli" v2 gateway hint --gateway-dir "$gateway_dir" --json --action set --key-file "$key_file"

node --input-type=module - "$repo_dir/dist/src/gateway/hint.js" "$gateway_dir" <<'JS'
import { pathToFileURL } from 'node:url';
const { answerHint, readHintConfig } = await import(pathToFileURL(process.argv[2]).href);
const result = await answerHint(
  { message: 'Turn this meeting note into a checklist: Alex will book the room.' },
  [
    { name: 'meeting-checklist', description: 'Turn meeting notes into a checklist of action items with owners.' },
    { name: 'unit-converter', description: 'Convert measurements between metric and US units.' },
  ],
  await readHintConfig(process.argv[3]),
  { signal: AbortSignal.timeout(15000) },
);
if (result.status === 'ok' && result.calls > 0) {
  console.log(`TypeSafe test hint: ${result.action}`);
} else {
  const reason = result.status === 'ok' ? 'model was not called' : result.reason;
  const message = result.status === 'unavailable' && result.detail === 'unavailable: credentials_refused'
    ? 'TypeSafe rejected the key.'
    : reason;
  console.error(`TypeSafe test hint failed: ${message}`);
  process.exitCode = 1;
}
JS
