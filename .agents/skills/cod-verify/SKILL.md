---
name: cod-verify
description: Verify a Cod change in isolated Electron or service tests, including rendered UI and keyboard acceptance.
---

# Verify a Cod change

Check the original request against the candidate, including outcomes carried across issues. Challenge old assertions, fixture shortcuts and unnecessary implementation constraints against the requested outcome. Use invented data and record the exact revision, environment and results. Test the relevant neighboring path and distinguish automated behavior from native live-account evidence.

For UI acceptance, independent QA chooses a neighboring action before reading developer results. Identify what must remain familiar on the baseline. Compare the full affected area on both builds at the same size and state. Account for controls that moved, disappeared or changed keyboard order. Return unrelated changes for correction before sign-off. For example, with an update available, save a file and immediately click the workspace selector at its original position. Check that the update action stayed beside the other window controls and feedback left navigation available. Replay the issue example through equivalent entry points on the same target. Check exact values after Save and reopen where applicable. For background work, delay completion across a newer user action, such as switching tabs and typing. Then check focus, selection, draft and where the next key lands.

While feedback is visible, click the original target at its previous position and try the keyboard path. Force a relevant failure, recover and check where the next key goes. Inspect the whole window using the [visual review guidance](../../../AGENTS.md#delivery). Report the action, focus, layout and gaps internally. In the PR handoff, give the observed outcome for each applicable case. For the [comment example](../teamlead/SKILL.md#delivery), “On local and paired Linux, shortcut and right-click both reopened on the ‘blue sky’ paragraph with a caret alone and quoted only ‘blue’ with that word selected.”

Record the result and delete spent evidence after the last required review of each run, including failed and superseded runs. Apply [worktree cleanup](../../../AGENTS.md#worktrees-and-cleanup) to each baseline and candidate.

## Run

```sh
npm run check && npm run build && npm run test:unit
docker build -t cod-test-electron:local tests/support/electron
scripts/verify-electron-linux.sh tests/e2e/FILE.spec.ts --grep 'SCENARIO'
scripts/verify-electron-linux.sh --services
```

Use Docker/Xvfb on an isolated display with Chromium's sandbox on. For the private Linux runner use `node scripts/verify-electron-remote.mjs --config PRIVATE_CONFIG --source WORKTREE -- TEST_ARGS`. Use `--no-wait` to submit without blocking, `--result RUN_ID` to retrieve an existing run, and `--recover-evidence RUN_ID` for a collection failure. Freeze and match test inputs to the candidate. Run `npm run test:preflight` or pass `--ci` to the remote runner for cross-cutting changes beyond scoped coverage. The required `e2e` check runs on every PR and master push. Changes to [product inputs](../../../scripts/check-scope.mjs) or an uncertain comparison require fast checks, services, three Electron shards and Apple Silicon verification. Keep this list current when adding build or test inputs. Other changes skip product jobs. Teamlead queue scripts still run their focused Node tests. The release workflow validates the exact version and nonempty notes when preparing the tagged artifact. Before merging update, packaging, or persistence changes, exercise the affected upgrade or recovery path against the installed candidate. Local preflight runs the Linux groups in full. Set the repository variable `COD_FORCE_FULL_CHECKS` to `true` to restore the full hosted path for every candidate.

## Exploratory release pass

Before tagging, test the proposed revision in isolated Electron with disposable workspaces and invented content. Choose frequent workflows from approved aggregate usage patterns, recent fixes and changes since the last release. Keep usage analysis private. Never collect account content or replay a personal session.

Before reading tests or their expected results, write down the user’s goal, where the next input should go and what must survive interruption. Judge what you see against that account first. Include the [desktop-only upgrade](explore.md#desktop-only-upgrade) from a used profile on the previous stable release. Keep its Linux host running until you have checked access, selection, drafts and explicit Disconnect.

Start from the same user goal locally and on paired Linux. Run the [workspace journey and explore it step by step](explore.md) in each mode. Adapt disposable scenarios to explore how people actually work. Vary timing or order, observe the result and verify the next keystroke or click on the intended host. A green scripted run alone leaves this pass unfinished.

- Use a long Codex conversation beside several browser tabs. Attach an invented screenshot, switch tabs during a reply, close and reopen a tab and check the draft and page identity. Compare Overview with the actual open tab count before and after each change.
- Start a second conversation, including a Claude case. Finish the background turn while typing in another split. Check focus, selection, unread state and which conversation receives Enter.
- Take Git and document Review through multiple rounds. Start from “Review follows the current round” in [reviews.spec.ts](../../../tests/e2e/reviews.spec.ts) and “Paired Linux review and approval” in [remote-workspace.spec.ts](../../../tests/e2e/remote-workspace.spec.ts). Revise the file, submit comments and revisit the previous round. Check the reviewed revision, recipient, private drafts and single delivery.
- Vary recovery where it matters. Reconnect before a receipt arrives, switch to a terminal with a command still running or reload a preview during an edit. Check for duplicate actions, lost work and unexpected focus changes.

Repeat suspicious sequences from a fresh fixture. Distinguish product failures from broken setup and assertions that ran too early. Keep the candidate product unchanged and record which scenario variations you made.

### Triage

Group related symptoms by the user task they affect. Judge the combined outcome by frequency, reach, lost work and whether recovery is practical. A fleeting layout shift alone stays private. Repeated focus jumps across tabs that consistently route a message to the wrong workspace are one critical finding. Other critical outcomes include data loss, unintended disclosure, duplicate side effects or a common task that cannot be completed reliably.

Only report critical findings to the user or GitHub. Prepare a short [issue video](issue-video.md) for each finding showing the setup, pointer, pressed keys and mouse buttons, failure and attempted recovery. Inspect the entire clip for readability and private data. If evidence is unsafe or incomplete, reproduce with safe fixtures before reporting. Reuse a matching issue or open one if none exists. Record the affected revision and hosts, exact steps, expected and actual outcomes, impact and acceptance, and attach the clip to that issue. Avoid separate reports for symptoms of one failure.

Return the revision, environments, journeys and variations checked, recovery result, any coverage gaps and verified critical issue links to Teamlead. Delete temporary observations and spent evidence, including clips for passing and noncritical cases.

## Visual review

Capture base and candidate in real Cod with the reported state, matching viewport, fonts and scale. Open the actual candidate PNG at readable size. Inspect the affected row or column for baselines, icon centers, spacing, focus and clipping. Check open, closed, disabled and narrow states as relevant. Use a crop to check pixel alignment while retaining the full window. Record the independent reviewer's observations before merge and rerender after material changes.

- Settings, composer menus and disabled controls live in `tests/e2e/ui-interactions.spec.ts`, `navigation-settings.spec.ts` and `native-chat.spec.ts`. For the composer include the reported agent and Stop state when relevant.
- Overview and tab action fixtures live in `workspace-overview.spec.ts` and `icon-controls.spec.ts`. Browser picker captures live in `browser.spec.ts`. Keep evidence under ignored `artifacts/`.
- Generate interactive examples with `node scripts/build-ui-preview.mjs gallery` or `workspace`. For packaged macOS checks use `node tests/support/electron/check-package.mjs release/PACKAGE_DIRECTORY`.
