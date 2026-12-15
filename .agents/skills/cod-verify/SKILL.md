---
name: cod-verify
description: Verify a Cod change in isolated Electron or service tests, including rendered UI and keyboard acceptance.
---

# Verify a Cod change

Check the original request against the candidate, including outcomes carried across issues. Challenge acceptance criteria that insist on an implementation or fixture detail when a simpler solution meets the need. Use invented data and record the exact revision, environment and results. Test the relevant neighboring path and distinguish automated behavior from native live-account evidence.

Record the result and delete spent evidence after the last required review of each run, including failed and superseded runs. Apply [worktree cleanup](../../../AGENTS.md#worktrees-and-cleanup) to each baseline and candidate.

## Run

```sh
npm run check && npm run build && npm run test:unit
docker build -t cod-test-electron:local tests/support/electron
scripts/verify-electron-linux.sh tests/e2e/FILE.spec.ts --grep 'SCENARIO'
scripts/verify-electron-linux.sh --services
```

Use Docker/Xvfb on an isolated display with Chromium's sandbox on. For the private Linux runner use `node scripts/verify-electron-remote.mjs --config PRIVATE_CONFIG --source WORKTREE -- TEST_ARGS`. Use `--no-wait` to submit without blocking, `--result RUN_ID` to retrieve an existing run, and `--recover-evidence RUN_ID` for a collection failure. Freeze and match test inputs to the candidate. Run `npm run test:preflight` or pass `--ci` to the remote runner for cross-cutting changes beyond scoped coverage. The required `e2e` check runs on every PR and master push. Changes to [product inputs](../../../scripts/check-scope.mjs) or an uncertain comparison require fast checks, services, three Electron shards and Apple Silicon verification. Keep this list current when adding build or test inputs. Other changes skip product jobs. Teamlead queue scripts still run their focused Node tests. The release workflow validates the exact version and nonempty notes when preparing the tagged artifact. Before merging update, packaging, or persistence changes, exercise the affected upgrade or recovery path against the installed candidate. Local preflight runs the Linux groups in full. Set the repository variable `COD_FORCE_FULL_CHECKS` to `true` to restore the full hosted path for every candidate.

## Visual review

Capture base and candidate in real Cod with the reported state, matching viewport, fonts and scale. Open the actual candidate PNG at readable size. Inspect the affected row or column for baselines, icon centers, spacing, focus and clipping. Check open, closed, disabled and narrow states as relevant. Use a crop to check pixel alignment while retaining the full window. Record the independent reviewer's observations before merge and rerender after material changes.

- Settings, composer menus and disabled controls live in `tests/e2e/ui-interactions.spec.ts`, `navigation-settings.spec.ts` and `native-chat.spec.ts`. For the composer include the reported agent and Stop state when relevant.
- Overview and tab action fixtures live in `workspace-overview.spec.ts` and `icon-controls.spec.ts`. Browser picker captures live in `browser.spec.ts`. Keep evidence under ignored `artifacts/`.
- Generate interactive examples with `node scripts/build-ui-preview.mjs gallery` or `workspace`. For packaged macOS checks use `node tests/support/electron/check-package.mjs release/PACKAGE_DIRECTORY`.
