#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 2 || ( "$1" != baseline && "$1" != candidate ) || "$2" != /* ]]; then
  printf '%s\n' "Usage: run-797-installed-ui.sh baseline|candidate /absolute/evidence-directory" >&2
  exit 2
fi
arguments=(--workers=1)
if [[ "${COD797_LIST_ONLY:-0}" == 1 ]]; then
  arguments+=(--list)
else
  : "${COD797_BUNDLE:?verified copied Mac bundle required}"
  : "${COD797_REVISION:?exact bundle revision required}"
  : "${COD797_VERSION:?exact bundle version required}"
fi
mode="$1"
evidence="$2"
mkdir -p "$evidence"

cases=(
  'Review keyboard ranges and comment edits'
  'Review unfinished comment editor survives immediate restart'
  'Narrow review toolbar keeps Approve visible'
  'Review AC4 codex origin-bound submission'
  'Review reconciliation replaces the previous uncertainty warning'
  'S3 keyboard tree, highlighted editing, save and reopening'
  'S3 deleted file still restores its editable unsaved draft'
  'Open source refreshes external changes and protects dirty text'
  'T1 AC1 creates UI and CLI terminals'
  'T1 AC6 restart restores terminal resources with fresh processes'
  'local terminals, Quick Terminal and restored tabs use the login PATH'
  'Browser AC1 UI and CLI navigation'
  'Browser failed page-driven navigation stays inspectable and reload recovers'
  'Site media permissions require a page-bound decision'
  'Interrupted downloads retry explicitly'
  'Searchable command palette keeps typing focus'
  'Settings adjust the actual interface, editor and chat text'
  'Global reset reports a partial failure'
)
if [[ "$mode" == candidate ]]; then
  cases+=('Rendered Review guides diagram selections to Source')
fi
if [[ "${COD797_CASE:-}" == settings-geometry ]]; then
  cases=('Settings adjust the actual interface, editor and chat text')
fi
regex="$(IFS='|'; printf '%s' "${cases[*]}")"
export PLAYWRIGHT_JSON_OUTPUT_FILE="$evidence/report.json"
node node_modules/@playwright/test/cli.js test   tests/e2e/reviews.spec.ts tests/e2e/files.spec.ts   tests/e2e/terminals.spec.ts tests/e2e/browser.spec.ts   tests/e2e/navigation-settings.spec.ts   "${arguments[@]}" --grep "$regex" --output "$evidence/test-results" --reporter=list,json   2>&1 | tee "$evidence/run.log"
if [[ "${COD797_LIST_ONLY:-0}" != 1 ]]; then
  node -e '
    const { stats } = require(process.argv[1]);
    const expected = Number(process.argv[2]);
    if (stats.expected !== expected || stats.skipped || stats.unexpected || stats.flaky)
      throw new Error("Installed UI pack did not pass every expected scenario");
  ' "$evidence/report.json" "${#cases[@]}"
fi
