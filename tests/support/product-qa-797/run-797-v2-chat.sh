#!/usr/bin/env bash
set -euo pipefail

evidence="${1:?absolute evidence directory required}"
cases=(
  'Managed detached Messenger question keeps the original card and answer across desktop reopen'
  'A detached Messenger answer is retained after the turn ends'
  'A detached Messenger answer is retained when native confirmation is lost'
  'Messenger stores a native tool question and delivers its answer once across restart'
  'Queued Codex reconciles lost turn/start with native receipt not-saved'
)
regex="$(IFS='|'; printf '%s' "${cases[*]}")"
if [[ "${COD797_LIST_ONLY:-0}" == 1 ]]; then
  exec node node_modules/@playwright/test/cli.js test \
    tests/e2e/native-chat.spec.ts --grep "$regex" --list
fi

: "${COD797_BUNDLE:?verified copied Mac bundle required}"
: "${COD797_REVISION:?exact bundle revision required}"
: "${COD797_VERSION:?exact bundle version required}"
mkdir -p "$evidence"
export PLAYWRIGHT_JSON_OUTPUT_FILE="$evidence/report.json"
node node_modules/@playwright/test/cli.js test \
  tests/e2e/native-chat.spec.ts --workers=1 --grep "$regex" \
  --output "$evidence/test-results" --reporter=list,json | tee "$evidence/run.log"
node -e '
  const { stats } = require(process.argv[1]);
  const expected = Number(process.argv[2]);
  if (stats.expected !== expected || stats.skipped || stats.unexpected || stats.flaky)
    throw new Error("Installed Mac chat did not pass every expected scenario");
' "$evidence/report.json" "${#cases[@]}"
