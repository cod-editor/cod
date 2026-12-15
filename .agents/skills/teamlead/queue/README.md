# Optional Teamlead reminders

Use this only for a local Cod-managed Codex conversation. Nothing starts on checkout. The scheduler reads the Cod board and sends a `teamlead_scheduler` tool result to the bound conversation only when action is due. Keep any older job that posts as the user disabled.

## First-time setup

Use the primary checkout with Node 24, development dependencies installed by `npm ci`, a running Cod desktop, `codctl`, and `gh` authenticated for the repository and project. The native Codex daemon must expose its control socket under `~/.codex/app-server-control/app-server-control.sock`. Run `node --test .agents/skills/teamlead/queue/*.test.cjs` for synthetic checks without dispatch.

From the intended Teamlead conversation run `codctl context` privately. Verify `location` is `local` and `conversation.provider` is `codex`. Use the two UUIDs from that same response. Keep them off GitHub.

From the primary root set `queue="$PWD/.agents/skills/teamlead/queue"` and `state="$PWD/artifacts/teamlead-queue"`. Create the private directory with `mkdir -p -m 700 "$state"`. Create **only missing files** there, with owner-only permissions.

| File                  | Initial contents                    |
| --------------------- | ----------------------------------- |
| `target-conversation` | Plain `conversation.id`             |
| `target-thread`       | Plain `conversation.nativeId`       |
| `continuation.json`   | `{"paused":false,"checkpoints":[]}` |

If any binding differs, stop and resolve it before enabling reminders. Keep existing checkpoints. See [checkpoint updates](../SKILL.md#optional-queue-reminders). For **new state only**, run `node "$queue/run-silent.cjs" --seed-only "$state"` once. Expect `quiet`. Seeding takes a board snapshot without sending and clears pending board events. Never reseed a running job.

## Enable locally

In the ignored project `.codex/hooks.json`, append the following entry once to each of the `hooks.Stop` and `hooks.Interrupt` arrays. Create missing keys, preserve existing entries and substitute the absolute paths from `command -v node`, `$queue` and `$state`.

```json
{
  "hooks": [
    {
      "type": "command",
      "command": "'/absolute/node' '/absolute/queue/stop-attention.cjs' '/absolute/state'",
      "timeout": 3
    }
  ]
}
```

Review both commands in Codex's `/hooks` before enabling them. Without a state argument the hook uses the checkout containing the script, under `artifacts/teamlead-queue`. Stop records ready and future work for the bound native thread. Interrupt clears its marker.

Use a single local timer, for example a user LaunchAgent with `StartInterval` 900. Set its argument list to the absolute Node executable, the absolute `$queue/run-silent.cjs` path, `--run`, and the absolute state directory. Expand paths before registration. Give the job a PATH containing `gh` and `codctl`. Child commands inherit Node's executable directory first.

Each tick checks due checkpoints. Full board scans occur every four hours. The job defers dispatch while the target is busy, mismatched or recently active. Inspect `silent-scan-state.json` locally. An `unconfirmed` delivery requires verification before any retry. Set top-level `paused` to `true` to pause. To disable, unload the timer and remove only these two hook entries.
