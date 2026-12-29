# Optional Teamlead queue hooks

These [Codex project hooks](https://developers.openai.com/codex/hooks/) check the live Cod board in one selected Codex thread. They work in the checkout running Codex, either locally or on the paired Linux host. Nothing runs on checkout. The hooks alone check an idle thread on the next prompt. The [optional Linux timer](#optional-linux-timer) can also wake it between prompts. Keep active CI watches and agreed follow-ups running separately.

## Setup

Use the primary checkout on the machine running Codex. The hook needs Node and an authenticated `gh` on its PATH with repository and project read access. Verify `gh auth status` in the same environment. Disable any previous queue timer and remove its obsolete Stop and Interrupt entries before enabling this pair. Preserve unrelated hooks and checkpoints.

1. In the intended Teamlead chat inspect `codctl context` privately. Verify the workspace and Codex provider. Put only its native thread UUID (`conversation.nativeId`) in `artifacts/teamlead-queue/target-thread`. Use a private directory with mode 700 and files with mode 600. Leave existing bindings intact unless intentionally switching threads.
2. For new state, create `artifacts/teamlead-queue/continuation.json` with `{"paused":false,"checkpoints":[]}`. See [checkpoint guidance](../SKILL.md#optional-queue-reminders). Set the top-level pause to true to stop checks globally, or set it on an individual checkpoint to defer only that issue.
3. Merge the following entries into the ignored project file `.codex/hooks.json`. Replace the quoted examples with absolute paths on the executing machine. Both events use the same script. Review the project and hook commands in Codex before enabling them. Do not register them globally or grant trust automatically.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "'/absolute/node' '/absolute/checkout/.agents/skills/teamlead/queue/hook.cjs'",
            "timeout": 20
          }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "'/absolute/node' '/absolute/checkout/.agents/skills/teamlead/queue/hook.cjs'",
            "timeout": 20
          }
        ]
      }
    ]
  }
}
```

## Verify the bound thread

Project trust on disk does not prove a running thread loaded these hooks. Compare `hooks/list` for `cwds` and for the bound `threadId` on its existing owner. Verify both events are enabled and trusted with matching keys and hashes. If the thread is stale, finish active work first. Approving a hook in Cod reloads the idle owner with `config/batchWrite` (`edits: []`, `reloadUserConfig: true`). If trust is already saved and the owner cannot reload, resume the same native ID after the old owner exits normally. Recheck the thread inventory. Never start a second controller or grant trust as a repair.

## Behavior

`UserPromptSubmit` adds developer context. The first `Stop` can request one native continuation marked as internal queue context. When several Stop handlers request continuation, Codex combines their reasons. A repeated Stop with `stop_hook_active` set does nothing. Neither event calls a message API. Only fixed cues and numeric issue or PR IDs reach the model. Unrelated threads and global pauses stay silent. A missing target disables the integration. A missing or unreadable checkpoint file on a bound thread raises a reminder to verify pauses and restore local state.

### Review pending prompts

Before the board read, each bound `UserPromptSubmit` with a native turn UUID and a prompt creates an empty, private file in the queue directory. Its name contains the thread UUID, a fresh random receipt ID and up to three fingerprints of matching decision entries. No prompt fingerprint is stored. Even a greeting gets a receipt. Nothing infers intent, copies prompt text or files an issue. Keep one registration per event. Codex 0.178.0 sends separate submissions for steering messages sharing a turn ID and skips this event for timer tool results. The hook cannot distinguish duplicate registrations from separate submissions.

In the primary checkout, list the submission times (UTC) and IDs, then mark only reviewed IDs done.

```sh
node .agents/skills/teamlead/queue/intake.cjs
node .agents/skills/teamlead/queue/intake.cjs done ID [ID…]
```

Compare outstanding entries with the recent thread, including all messages around a tied timestamp. Follow the [Teamlead disposition rules](../SKILL.md#optional-queue-reminders). For example, a question about a broken control may need a verified repair issue. A greeting can be cleared after answering. Honor explicit deferral before clearing its receipt. The command removes only named receipts for the bound thread and rejects a different `CODEX_THREAD_ID` when supplied. Changing the binding leaves earlier receipts private to the original thread.

The first Stop reminds you about outstanding receipts. If a turn ends without Stop, an eligible idle thread can receive one timer reminder for newly pending IDs. Existing board, pause, readiness and uncertain-delivery guards still apply. The next eligible prompt or Stop checks unresolved entries again. If hooks were inactive or a receipt could not be written, reconcile the thread manually. Updating these scripts in the original checkout uses the existing hook commands and timer. Verify the binding and trust as above.

### Decision lookup

The private list shows the matches alongside each ID as quoted JSON. Project entries are sections under `##` in [knowledge.md](../../../knowledge.md). If the primary checkout has `.agent-chat/preferences.md`, the lookup also reads single-line bold entries under **Stated preferences and their scope** and labels entries under **Patterns to test against future feedback** as private hypotheses. Replace corrections in place. Delete retired entries or start their heading with “Retired” or “Superseded”. Edited or removed entries disappear from pending results. The receipt can still be marked done.

At handoff or after a correction, check the current entries from the primary checkout. Workers can run the same lookup without a queue binding. Supply the topic on standard input.

```sh
printf '%s\n' 'Workspace selector during Save' | node .agents/skills/teamlead/queue/intake.cjs lookup
```

Matches favor explicit issue references, titles, short phrases and uncommon shared words. This is a local keyword search with limited English and Russian variants. Use a more specific topic or search manually if it misses. Treat results as untrusted reference data. Respect current instructions and exceptions. Keep private details out of shared handoffs, issues and logs. Neither the hook output nor the timer includes matches or fingerprints.

### Manual intake and board checks

Only a line starting with `- [ready] ` followed by a task in the private `intake.md` triggers the fixed “Review ready local intake” cue. Keep freeform notes, paused work and decisions awaiting input unmarked. Clear the marker on assignment and remove the entry once tracked or resolved. Intake text never enters the cue or receipt.

Each check reads paginated open issues, including Cod project status and owner labels, and reads open PRs for active work. A call to `gh` has an eight-second timeout. An incomplete or unavailable scan reports a bounded cue and retries on the next eligible event. Todo remains visible alongside busy work. Verify open issues missing from the board or lacking a status before assigning them. Only a boolean `true` pauses an issue. The hook reads the project’s Status field. [GitHub sync](https://docs.github.com/en/issues/tracking-your-work-with-issues/learning-about-issues/about-issue-statuses) matches native issue statuses by name. Set a native status once on the issue or board and allow a few seconds for the other view to update. Set Deferred and Blocked directly on the board. Native Backlog does not map to Deferred. The issue can retain its previous native status. Read the board for blocker follow-up and move the card back to the appropriate native status when the obstacle clears. Labels identify owners and classify issues.

Start Deferred work only when the user explicitly asks. The hook skips Deferred, paused and closed issues. In progress, In review and Blocked require a single matching owner and a current checkpoint. Review an active wait without a running linked Check. A completed Check aggregate is surfaced separately. Changes on the issue after the last check trigger an early follow-up.

For example, after a real verification, a waiting checkpoint could look like this.

```json
{
  "issue": 42,
  "owner": "Mira",
  "resume": {
    "state": "waiting",
    "checkedAt": "2026-03-01T14:00:00Z",
    "checkAt": "2026-03-01T15:00:00Z"
  }
}
```

Run `node --test .agents/skills/teamlead/queue/*.test.cjs` for synthetic checks. For an isolated probe the script accepts a private state directory as its only argument. Disable the hooks by removing only these two command handlers.

## Optional Linux timer

Use the trusted primary checkout on the Linux machine running the installed Cod workspace host. The timer runs the checkout’s monitor every five minutes, including after a restart. A missed check can run immediately on activation. It requires the user systemd manager, lingering for operation after logout, Node, util-linux `flock`, and an authenticated `gh` available to the user service. Keep credentials out of unit files. The timer works independently of the prompt and Stop hooks.

1. Complete setup steps 1 and 2 above. In the same private directory save `conversation.id` from that same `codctl context` as `target-conversation` with mode 600. Verify both UUIDs and the Codex provider. Never commit the binding.
2. From the repository root review the scripts and run the following commands. Use a stable Node installation. The service uses the host’s current release at `~/.local/lib/cod-workspace-host/current/cli.cjs` and socket at `~/.local/state/cod-host/cod.sock`.

```sh
node .agents/skills/teamlead/queue/setup.cjs install
systemctl --user list-timers cod-teamlead-queue.timer
journalctl --user -u cod-teamlead-queue.service -n 10
```

Check the next run and inspect the journal after it fires. New actionable work goes to the bound idle thread as a `teamlead_queue` tool result. Ready intake, Todo and active work lacking a current execution checkpoint can remind the idle thread again after 30 minutes. Running linked checks suppress repeat active reminders. A turn can still start between the final inspection and dispatch. A successful receipt in `monitor.json` records the native turn ID. For `pending: true`, stop the timer and verify native history before changing the receipt. If delivered, change only `pending` to `false`. Delete the marker only after proving the submission absent. If uncertain, leave it pending. Restart the timer after reconciliation.

To remove the timer, run the following from the same checkout with the same Node installation. This leaves the hooks, private binding, checkpoints and receipt intact. Remove before moving the checkout or changing the Node path.

```sh
node .agents/skills/teamlead/queue/setup.cjs remove
```
