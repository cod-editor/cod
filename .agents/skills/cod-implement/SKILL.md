---
name: cod-implement
description: Implement and deliver a focused Cod repair or product change while preserving UI, CLI, provider and persistence behavior.
---

# Implement a Cod change

For UI work, follow the [design guide and gallery workflow](../../../docs/design/README.md).

- Read `AGENTS.md`. Check the current source, Git status and nearby tests. Use the issue to record the user outcome and acceptance before changes. Check the closest existing surface and relevant reference product for interaction work.
- For new controls check keyboard and mouse use, focus return, accessible name/state and persistence. For changing visual states use a full-window interactive mock with representative content. Extend shared UI primitives before adding feature-specific styles.
- For saved provider payloads verify the same payload survives restart or reconnect and the next user action succeeds. After failed send, preserve the draft and verify a single explicit retry. For latency, time input to visible result with representative histories and background activity.
- Own CI through completion. Start one watcher per run attempt. Use the background-jobs helper when available or run `gh run watch RUN_ID --repo cod-editor/cod --interval 45 --exit-status` directly. Record the candidate SHA, run ID, attempt and job receipt. Check the receipt before replacing a watcher. Wait for the command result and report it to Teamlead through collaboration.
- For assigned batch work, give the integration owner your issue, commit SHA, and focused verification. Verify the combined candidate through protected CI under the integration owner's branch.
- Use [cod-verify](../cod-verify/SKILL.md) on the committed candidate. Inspect the diff and follow [local checks](../../../AGENTS.md#delivery). Publish through the issue's PR, wait for the required checks and verify the merged tree matches the tested candidate.

## Delivery cleanup

Follow [worktree cleanup](../../../AGENTS.md#worktrees-and-cleanup) throughout the task. Use the primary checkout’s `.agents/worktrees/` even for one-off checks. Include worktrees and external outputs still in use in the handoff so the merge owner can remove them immediately after delivery.
