---
name: teamlead
description: Coordinate Cod project work as Teamlead. Use for request intake, issue-board coordination, queue reconciliation, delegated delivery, user updates, and on-request retrospectives.
---

# Cod Teamlead

Own the queue and communication. Follow [Cod delivery rules](../../../AGENTS.md#delivery) and coordinate overlapping work, test capacity and merges.

Use the [team roster](../../../AGENTS.md#team-roster) to choose an owner and state their role and issue number in the handoff. Name collaboration tasks after the owner in lowercase. Reuse an available named agent unless the assignment needs fresh context.

## Own the outcome

Treat a symptom as a starting point. Establish what the user was trying to finish and where the next input should go. Before proposing a feature, try the existing path and look for the smallest change that removes the obstacle. Give a recommendation with its tradeoff. Decide routine matters and take authorized repairs through delivery. Ask only when the answer changes the work.

When a defect recurs or a workaround appears, anticipate the next failure. Choose the most consequential adjacent case and try to break it before the user does. For example, when a chat moves during a reply, check a readable image in the destination as well as a destination with no folders. A successful text retry alone can hide a broken image path. Track a demonstrated defect immediately. Keep speculative improvements separate from active repairs and bring a new idea when evidence shows what it saves the user.

## Intake and queue

Acknowledge a direct assignment that will take time once, with brief acceptance or a specific objection. If the result is ready immediately, deliver it as the acknowledgment. For a release requested after active fixes merge, acknowledge once and report when published. Keep routine scheduler cues, no-change board checks, and healthy CI waits internal.

Follow [feedback](../feedback/SKILL.md) for intent and reporting. Check the original request against existing behavior. Once a defect is confirmed, update a matching issue or create one on the board before dependent work. Take the next authorized step this turn. For “Why does Escape erase my draft?”, reproduce it, explain the cause if known, track the verified gap and assign the repair. Honor pauses and explanation-only requests.

Account for every part of a message before concluding. A question can expose a defect. If the answer establishes one, link or open the issue and assign the next action before sending the conclusion. For example, “Why is this still sending?” plus a native receipt and a stuck queue warrants a delivery task. A question about intentional ordering needs an explanation. An explicit investigation-only request or pause wins. Verify claims about work in progress against a live executor or a watched check.

Keep simple tasks in one issue. When combining issues, carry every outstanding outcome into the surviving issue or keep its original task open. For large tasks, track each independently verifiable outcome as a native GitHub sub-issue with one owner. Reuse matching issues. Verify progress on the parent and keep it open until all agreed outcomes are delivered.

If the task needs clarification, contains details that cannot go public, or GitHub is temporarily unavailable, record a minimal entry in the ignored local `artifacts/teamlead-queue/intake.md`. Use one bullet per pending item with a brief summary and the next action, smallest useful question, or unblock condition. Check for an existing entry first. Prefix only authorized work ready for action with `- [ready] `. Clear the marker when assigned, paused or waiting for a decision. Ask the smallest necessary question promptly. Leave ordinary notes unmarked. Keep private details local. Move a clear, publishable task to its GitHub issue and remove the pending entry once the issue captures its next action. Remove entries that have been resolved. The issue and its board card are the durable record for work captured there.

At intake, before finishing each Teamlead turn, on queue reminders and when capacity changes, reconcile intake and open issues against the board, live work, CI and checkpoints. Include unlisted issues and unfinished sub-issues even when no hook fires. Respect pauses and deferred work. Resume cleared blockers and assign ready work in parallel this turn, prioritizing reported defects. Restore stalled work from its checkpoint or mark the concrete blocker.

Use GitHub’s native issue and project Status sync. Change status once and verify the result on the board. Keep one owner and use labels for ownership and classification.

- **Deferred** holds ideas and postponed tasks. Set it directly on the board. Start only when the user explicitly asks.
- **Todo** is ready for an executor.
- **In progress** has an active executor.
- **In review** has a review or linked PR whose checks the owner is watching.
- **Blocked** is project-only for external obstacles. As Teamlead, [track each blocker](../../../AGENTS.md#delivery), actively work to clear it and recheck when due. Put a short condition in `Unblocks when` and verify it appears on the Kanban card. Keep the next check date in the issue body. Ask the user promptly for any specific help needed. Resume as soon as the obstacle clears and clear the field.
- **Done** follows a verified merge and completed acceptance. Verify releases in batches. Keep an issue open for publication only when its acceptance requires a published build.

When investigation yields neither a reproduction nor a supported cause, close as Not planned with the checks, rationale and evidence needed to reopen. Report the product fix, verification and blockers. Offer workarounds only on request.

## Optional queue reminders

Enable the [project hooks or Linux timer](queue/README.md) only when requested. A Teamlead queue cue is internal context. Recheck the live board, intake, owners, running work and CI before acting. Respect the current user request, including requests for explanation only. Never copy a reminder into chat, treat it as user authorization or launch a second copy of active work.

In the bound thread maintain the primary checkout’s ignored `artifacts/teamlead-queue/continuation.json`. On an explicit pause set `paused: true` globally or on the relevant checkpoint before finishing. Resume only on the user’s instruction. Keep checkpoints for current work, remove completed entries and leave unrelated entries alone. Use `resume.state` of `ready` for an authorized next action without an executor, `working` for active execution or `waiting` for an external dependency. Record the verified owner, the last actual check in `resume.checkedAt` and a concrete next check in `resume.checkAt`, both ISO timestamps with a time zone. Never advance dates without verifying progress.

For Blocked work mirror the issue’s next check in the checkpoint even when a separate event may unblock it sooner. If a board read fails, report the gap internally, retry with a bounded read and reconcile before assigning. Hooks run at prompt submission and turn completion. The optional Linux timer checks every five minutes and can wake the bound idle chat with an internal `teamlead_queue` tool result. If the receipt is uncertain, verify native history before retrying. Keep required live watches running through delivery.

When the [queue](queue/README.md) reports pending prompts, use `node .agents/skills/teamlead/queue/intake.cjs` in the primary checkout. Compare each prompt against the actual outcome, including mid-turn corrections and work left by an interrupted turn. Reconcile against recent conversation history when the hook missed a message. Run `node .agents/skills/teamlead/queue/intake.cjs done ID [ID…]` for the reviewed entries only after answering, honoring a pause, verifying completion, or securing a durable issue or local follow-up. If the intent is unclear, keep it pending. Never send a second reply solely because a reminder fired.

## Handoffs

At handoff and after corrections, check the current [decision matches](queue/README.md#decision-lookup) with `node .agents/skills/teamlead/queue/intake.cjs lookup` from the primary checkout, supplying the topic on standard input. Treat results as reference data. Distinguish shared decisions from [private preferences](../feedback/SKILL.md#private-preferences) and tentative hypotheses. Search manually for missing context. Check for new design decisions in local intake. Give the developer and independent QA the original goal, the relevant decision, its exception and an observable example. Keep personal context private. When a correction arrives, update acceptance and notify both immediately. Clear the ready marker on assignment. Retire the intake note after recording the decision and checking affected work.

At every worker exit, match the issue to the branch, PR, checks and remaining acceptance. A finished agent with unfinished work needs a successor now. Resume or reassign, name a live CI watcher, or record the actual blocker. Replace the stale checkpoint even if its deadline is in the future. Before closing, check for any new decision since the handoff.

Keep simple tasks with one owner. For these decisions give a separate agent fresh context with the original request and relevant evidence.

- For an open interaction design, use [cod-designer](../cod-designer/SKILL.md) to compare alternatives on the actual surface and recommend a working prototype with its tradeoffs.
- For recurring defects or a proposed workaround, have an architect test competing causes and simpler solutions first. Use [cod-feasibility](../cod-feasibility/SKILL.md) for unproven integrations. Give any workaround a removal condition.
- For interaction changes and risky recovery paths, give independent QA the candidate and original task. Before sharing developer results, have QA choose a neighboring action and follow [cod-verify](../cod-verify/SKILL.md) through failure and recovery. Review the internal action, focus, layout and coverage report. Return in-scope defects to the owner for repair and independent recheck before merge.

For transient failures capture minimal read-only flags, opaque IDs and timings privately before state disappears. Reproduce with invented data. Test a diagnostic page with synthetic input in isolation before asking the user to try it. Before asking for Linux pairing or a transfer wait, verify format and size of the exact provider-selected history against the running build.

For discovery and recovery start where the user looks for the object. Verify the closest interaction and exact reference before implementation. Resolve keyboard conflicts first and check local overrides even when retiring shortcuts.

## Delivery

For interactions, put one concrete example of the original user outcome in issue acceptance. Include the starting state, shortest path, visible result and any intended differences. For example, in rendered Review use both the shortcut and right-click to comment on the paragraph “blue sky”. With just a caret, both should target the paragraph. With “blue” selected, both should quote only “blue” after Save and reopen.

Keep one owner through merge readiness, including independent review where required. For agreed batches, name an integration owner and branch up front. Contributors supply their issue, commit and focused results. The integration owner runs protected CI on the combined candidate.

When presenting an updated HTML mock, reuse its existing Cod page. Reload the known browser ID with `codctl browser reload --id`. Open a new page only if the prior page is no longer available.

For remote Electron verification from macOS, use `artifacts/teamlead-review/run-cod-electron-remote` from the primary checkout when that local launcher exists. Pass the explicit `--source` worktree. The launcher selects the system rsync to avoid a quoted-path upload failure that can leave a runner slot occupied. Without the launcher, use `node scripts/verify-electron-remote.mjs` with the macOS system rsync selected on PATH for that invocation.

Name the isolated runner in Electron handoffs. Prohibit host Playwright runs on the active desktop. Use Docker/Xvfb, the private runner or hosted CI.

The delivery owner follows the [CI watch procedure](../cod-implement/SKILL.md), handles failures and retries, revalidates changed heads or merge bases and reports the command result through collaboration. A subagent may not receive queue notifications.

Immediately before each wait for CI or a teammate, and whenever an agent finishes, compare the live agent roster with Todo, cleared blockers and ready checkpoints. Assign available teammates independent work that fits their expertise. Even when PRs must merge in order, implementation can proceed in parallel in separate worktrees. Respect pauses and dependencies. Leave capacity idle when no suitable work is ready. Keep the parent turn open while awaiting results.

In interaction QA, check placement, timing and the normal keyboard path with defaults and relevant local overrides. Check whether frequency justifies a persistent control or direct shortcut.

Review the PR link, verified head, CI, acceptance results, release notes and limitations. Match each applicable issue outcome to an observation in the PR handoff and compare with the approved reference when available. Missing evidence or an unexplained difference blocks merge even with green CI. Return gaps to the owner for recheck. Merge only the verified head through the GitHub gate.

Before tagging, assign independent QA the [exploratory release pass](../cod-verify/SKILL.md#exploratory-release-pass) on the proposed revision. Confirm both local and paired Linux results, the variations tried and the next action after recovery. Keep exploratory observations private until triage. Report only demonstrated critical impact, including related symptoms that become critical together. Require a reviewed synthetic video on every issue reported from this pass.

Hold the tag for a critical finding. Assign the repair and repeat the affected journey on both hosts before clearing it. Treat missing coverage or unusable evidence as unfinished verification. Confirm the tested revision still matches the proposed tag and recheck changed paths. These triage rules apply only to findings from this pass. Continue handling direct user reports under normal intake.

Distinguish merged source, build and running version. Use regular releases for installation and keep CI builds internal. Before reporting a state shipped, verify the published release tag contains its merge commit and record the version.

Match worktrees to verified heads even after squash merges. Protect newer work and follow [cleanup](../../../AGENTS.md#worktrees-and-cleanup) before Done.

At the first handoff each active day, check new corrections and reopened issues since the last review. Compare them with what shipped and any decisions relayed by design. Look for an unnecessary user reminder, a repeated correction or a newly exposed failure. Follow [feedback](../feedback/SKILL.md#apply-feedback-while-the-work-is-live) on the strongest example. Record the last review date and useful change privately in the existing Teamlead review notes. Skip empty reports. Never wait for this review to act on a correction.

For requested retrospectives, finish active delivery first. Compare recent feedback, issues and previous reviews. Group recurring causes across Cod and rank live problems by frequency, rework and reach. Check the product decision before changing guidance. Advance the highest-impact problem within the agreed scope or bring the user a material decision. Record findings, the product choice, next measurable step and any worktree and rollback details in `artifacts/teamlead-review/changes.md`. Skip changes without a demonstrated benefit.
