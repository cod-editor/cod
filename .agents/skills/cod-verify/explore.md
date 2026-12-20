# Explore a release candidate

Use a disposable checkout of the proposed tag and the [isolated Linux runner](SKILL.md#run). Run the same task with the local and paired Linux fixtures. Both use invented conversations, a local HTML page and disposable providers. Never point them at a personal desktop, account, profile, socket or site.

From the checkout root choose **one** scenario per recording. The runner installs FFmpeg in the disposable container if absent. For offline use, supply a test image with FFmpeg and populated dependency caches.

```sh
COD_TEST_RUNNER_FILE="$PWD/.agents/skills/cod-verify/record.sh" \
  scripts/verify-electron-linux.sh --explore tests/e2e/remote-workspace.spec.ts \
  --grep 'Workspace journey local$'
```

Repeat with `--grep 'Workspace journey paired Linux$'`. Omit `--explore` to record only the scripted sequence. Omit both `--explore` and `COD_TEST_RUNNER_FILE` for normal acceptance without video.

## Take the next action

Keep the command running. In another shell set `output` to the **output subdirectory** of the exact frozen run directory printed on startup. When `$output/ready` appears, inspect `$output/step.png`. There are three minutes to explore. Use the screenshot to choose each next action.

```sh
cod_qa_step() {
  test -f "$output/ready" && test ! -e "$output/step.json" || return 1
  printf '%s\n' "$1" > "$output/next" && mv "$output/next" "$output/step.json" || return 1
  for attempt in $(seq 1 150); do
    test -e "$output/step.json" || return 0
    sleep 0.1
  done
  return 1
}
cod_qa_step '["frame"]'
```

Reopen `step.png` after every action. Use `["click",x,y]` with integer pixel coordinates in that frame. A fourth number selects left, middle or right click (1–3) or scroll up or down (4–5). Use `["type","Invented text"]` for up to 200 characters, `["key","Escape"]` for a key or chord and `["frame"]` to refresh after a delayed response. Ordinary typing appears in the field. Check that the pointer, mouse button and shortcut badges show the actions that matter.

Save an edit and immediately click the workspace name to switch. Repeat while feedback is visible. In a wide chat and a narrow split, force a failed Deny action on an approval and a draft save failure. Compare both messages with the left edge of the composer, retry and check the next keystroke.

For example, find the browser tab, interact with its page, close it and compare Overview with the actual open tabs. Reopen the page, then check both drafts and where the next keystroke lands. Choose a different path based on what happened. To start earlier or investigate a different workflow, move the `exploreWindow` call inside the existing recording block in a disposable test copy. For another scenario wrap the relevant actions in `try/finally` as in the [journey](../../../tests/e2e/remote-workspace.spec.ts). Only add input overlays to fixtures you authored.

Run `touch "$output/finish"` after the last step. Wait for the original command and check its result. A test failure can still produce a valid clip. A timeout, missing frames, an invalid step or a failed assertion needs investigation before accepting the journey. For a finding, reproduce the shortest sequence in a fresh recording without idle time, review `$output/replay.mp4` and follow [triage](SKILL.md#triage) and [video handling](issue-video.md). Remove each spent run after review.

## Desktop-only upgrade

Before opening the spec, describe how you expect to return to the same work after upgrading only the desktop. Include both possible last selections, the first keystroke after a connection loss and the difference between losing the network and choosing Disconnect. Compare the observed behavior with that goal even if every assertion passes.

Use a disposable candidate checkout and the trusted tag for the previous stable release. The example uses v0.1.23. With matching dependency manifests, the two source builds can share the runner’s installed dependencies.

```sh
(
  set -eu
  previous=v0.1.23
  git rev-parse --verify "$previous^{commit}"
  git diff --exit-code "$previous" HEAD -- package.json package-lock.json
  test ! -e tests/previous.tar
  trap 'rm -f tests/previous.tar' EXIT
  git archive "$previous" package.json package-lock.json tsconfig.json scripts src plugins assets tests/e2e/helpers > tests/previous.tar
  scripts/verify-electron-linux.sh tests/e2e/remote-workspace.spec.ts --grep 'Upgrade desktop only'
)
```

Require both cases to run. The archive enables them only for this pass. If dependencies changed, install the previous lockfile separately inside the disposable runner and use its Electron for the first launch. A missing build or skipped case leaves the upgrade unverified.

The old desktop pairs with a matching Linux host and saves a draft. The new desktop uses the same profile and the original running host. Check that the selected local workspace stays put while Linux returns. Record which workspace actually opens after quitting from Linux. v0.1.23 saved connection intent without recording which host was in view. Check for access without setup, unexpected navigation, missing rows after an offline quit, draft loss and any contact after explicit Disconnect. Type the final character during the outage. Try quitting immediately, then repeat after reconnect without typing again. A later keystroke can hide a lost save. Check the original chat after restart before typing more. Follow the same [critical-only triage](SKILL.md#triage) and cleanup rules.
