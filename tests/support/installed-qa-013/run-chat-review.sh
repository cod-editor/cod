#!/usr/bin/env bash
set -euo pipefail

evidence="${1:?absolute evidence directory required}"
cases=(
  'Ordinary managed Codex keeps unsupported busy follow-ups in the transcript'
  'The shared work row keeps counters still when Stop disappears'
  'A late Claude follow-up renders its explicit final once without a turn marker'
  'Rendered Review guides diagram selections to Source and keeps ordinary comment anchors'
  'Regular Claude integration keeps unrelated settings out of the preview'
  'Regular Claude integration reports malformed settings without source text'
)
files=(
  tests/e2e/native-chat.spec.ts
  tests/e2e/claude-chat.spec.ts
  tests/e2e/reviews.spec.ts
  tests/e2e/ui-interactions.spec.ts
)
regex="$(IFS='|'; printf '%s' "${cases[*]}")"
if [[ "${COD013_LIST_ONLY:-0}" == 1 ]]; then
  exec node node_modules/@playwright/test/cli.js test "${files[@]}" --grep "$regex" --list
fi

[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ "$(uname -s)" == Darwin && "$(uname -m)" == arm64 ]]
[[ "${COD797_VERSION:-}" == 0.1.13 && "${COD797_REVISION:-}" =~ ^[a-f0-9]{40}$ ]]
: "${COD797_BUNDLE:?verified copied Mac bundle required}"
mkdir -p "$evidence"
export PLAYWRIGHT_JSON_OUTPUT_FILE="$evidence/report.json"
node node_modules/@playwright/test/cli.js test   "${files[@]}" --workers=1 --grep "$regex"   --output "$evidence/test-results" --reporter=list,json | tee "$evidence/run.log"
node -e '
  const { stats } = require(process.argv[1]);
  const expected = Number(process.argv[2]);
  if (stats.expected !== expected || stats.skipped || stats.unexpected || stats.flaky)
    throw new Error("Installed Mac chat and Review did not pass every expected scenario");
' "$evidence/report.json" "${#cases[@]}"
