#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 || "$1" != /* ]]; then
  printf '%s\n' "Usage: run-797-installed-chat.sh /absolute/evidence-directory" >&2
  exit 2
fi
evidence="$1"
mkdir -p "$evidence"
arguments=(--workers=1)
if [[ "${COD797_LIST_ONLY:-0}" == 1 ]]; then
  arguments+=(--list)
else
  : "${COD797_BUNDLE:?verified copied Mac bundle required}"
  : "${COD797_REVISION:?exact bundle revision required}"
  : "${COD797_VERSION:?exact bundle version required}"
  [[ "$(uname -m)" == arm64 ]]
  external="$PWD/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude"
  test -x "$external"
  sdk="$COD797_BUNDLE/Contents/Resources/app/node_modules/@anthropic-ai/claude-agent-sdk/package.json"
  node -e 'const p=require(process.argv[1]); if(p.version!=="0.3.296") throw new Error("Unexpected packaged Claude SDK"); console.log(p.version)' "$sdk" > "$evidence/claude-sdk-version.txt"
  native_profile="$(mktemp -d "${RUNNER_TEMP:?}/cod797-version.XXXXXX")"
  trap 'rmdir "$native_profile" || true' EXIT
  env -i HOME="$native_profile" CLAUDE_CONFIG_DIR="$native_profile" PATH="/usr/bin:/bin" \
    "$external" --version | tee "$evidence/external-claude-version.txt"
  grep -E '^2\.1\.296([[:space:]]|$)' "$evidence/external-claude-version.txt" >/dev/null
  shasum -a 256 "$external" | awk '{print $1}' > "$evidence/external-claude.sha256"
fi

cases=(
  'Default managed Codex first run recovers the draft after reviewed setup'
  'Managed detached Messenger question keeps the original card and answer across desktop reopen'
  'Send after image acknowledgment keeps the draft after save acknowledgment failure and allows one explicit retry'
  'Ordinary desktop Claude uses Messenger and the native completion hook'
  'Ordinary Claude retains an unavailable Messenger draft for one retry'
  'Claude native messenger keeps a pending question across a full process restart'
  'Claude Code picker and chat reopen the same native conversation without sending'
  'Claude restores slash prompts and the generated tab title after reopening'
)
regex="$(IFS='|'; printf '%s' "${cases[*]}")"
export PLAYWRIGHT_JSON_OUTPUT_FILE="$evidence/report.json"
node node_modules/@playwright/test/cli.js test \
  tests/e2e/native-chat.spec.ts tests/e2e/claude-chat.spec.ts \
  "${arguments[@]}" --grep "$regex" --output "$evidence/test-results" --reporter=list,json \
  2>&1 | tee "$evidence/run.log"
if [[ "${COD797_LIST_ONLY:-0}" != 1 ]]; then
  node -e '
    const { stats } = require(process.argv[1]);
    const expected = Number(process.argv[2]);
    if (stats.expected !== expected || stats.skipped || stats.unexpected || stats.flaky)
      throw new Error("Installed Mac chat did not pass every expected scenario");
  ' "$evidence/report.json" "${#cases[@]}"
fi
