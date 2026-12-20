# Working on Cod

Start with the original request and what Cod already does. Prefer reusing existing behavior or deleting unnecessary code. Add behavior, constraints or tooling only for an explicit requirement, a demonstrated gap or a safety boundary. A proposed fix or test fixture alone does not establish a requirement. Keep development in this repository without global settings or separate infrastructure.

## Product and boundaries

- Cod is a keyboard-first desktop workspace for directing coding agents and reviewing their work. Use compact shared controls from `src/ui-kit/` and existing interaction helpers in `src/ui/`.
- Search [project knowledge](.agents/knowledge.md) with `rg` for relevant decisions and exceptions before changing a workflow.
- Keep existing and new features seamless across local and paired Linux workspaces. Give users and agents the same actions, commands, shortcuts, focus behavior, recovery and results. Route each operation to the desktop or host that owns it. Preserve pairing for private actions.
- Reuse existing mechanisms and keep one application model. UI and CLI share operations. Inspect adjacent behavior and tests before changing persistence, input, focus or recovery.
- Keep native provider identity and a single controller per session. Opening or discovering a session must not send a prompt. Preserve drafts, verify uncertain delivery before retrying and never silently overwrite external edits.
- Keep web content sandboxed and outside the privileged app bridge. Registered response pages bind their origin and recipient. Remote private actions require explicit verified pairing. Product and provider trust stay separate.
- Decide routine design, architecture, QA and delivery within the agreed scope. Ask the user promptly when their intervention is necessary or a product or design tradeoff remains unresolved. Give a recommendation and the consequences of the alternatives.
- Check requests, usage and dependencies before removing a feature. Lack of telemetry alone proves nothing. Remove confirmed unused or unsolicited features with their controls, settings, implementation and tests. Verify the retained workflow end to end.
- Ship one current data format. Before changing it, tell the user which sessions or data may stop working and what can be converted or retired. Back up affected data, convert once locally and verify by reading it back. Keep converters, legacy readers, aliases and parallel formats for backward compatibility out of Cod.

## Delivery

- Use [GitHub Issues](https://github.com/cod-editor/cod/issues) for the queue. Use GitHub’s native issue and project Status sync. Set Deferred for ideas and postponed work and Blocked for external obstacles directly on the project. Use labels for ownership and classification. Search for an existing issue, write observable acceptance, and set In progress before implementation. Prioritize new defects at the next safe checkpoint. Use separate worktrees for independent work. Link the PR and close only after delivery.
- Give every task an owner, observable outcome, next action and plan through delivery. Start ready Todo work in parallel as capacity permits. Honor explicit pauses. Close work with no useful outcome as Not planned and explain why.
- For a concrete external obstacle, mark Blocked on the board immediately and try to remove the blocker. Keep a short, current blocker summary at the top of the issue body. Include the cause, owner, action attempted, exact condition for resuming and next check time or earlier trigger. Label the check as a follow-up to avoid implying a completion date. Remove the summary and resume promptly when the blocker clears.
- Public issues and PRs use invented data. Keep real profiles, raw logs, screenshots, transcripts and paths in ignored local artifacts. Stage specific files. Commit coherent changes and merge through a PR after required checks.
- Include a user-facing entry under **Unreleased** in `CHANGELOG.md` in the same PR as each user-visible change. For internal-only changes, explicitly mark release notes as **N/A** in the PR handoff.
- Before tagging a release, complete the [exploratory release pass](.agents/skills/cod-verify/SKILL.md#exploratory-release-pass) and rename **Unreleased** to the exact version without the `v` prefix. Start with a short summary, group improvements and fixes when helpful, link to the relevant pull requests, and call out any action required from users.
- Keep the Cod project’s **Next release** README section current. The delivery owner runs `node .agents/skills/teamlead/sync-release-notes.mjs` after merging changelog changes, opening, updating or closing a same-repository `release/<version>` PR, and after the GitHub release is published. The command uses the owner's existing project-authorized GitHub CLI login and verifies the saved README.
- Before pushing, follow the [CI path rule](scripts/check-scope.mjs). Run `npm run check`, `npm run build` and `npm run test:unit` for product inputs or an uncertain comparison. Otherwise verify the changed material directly, including focused tests for queue scripts. When app behavior is affected, verify the changed and neighboring paths in [isolated Electron](.agents/skills/cod-verify/SKILL.md). Never open test windows on the user's active desktop or disable Chromium's sandbox. Run long macOS jobs with `caffeinate -dimsu`.
- For workspace changes, run the same acceptance scenario locally and on a paired Linux workspace. Verify the visible result and the next action, including where input goes. Cover recovery when the workflow can resume.
- For visual changes open the candidate screenshot in the reported state and inspect the whole row or column at readable size. Check baselines, icon centers, gaps and focus. Record the visual review separately from geometry assertions.
- Keep local `master` clean. After a checked merge, fast-forward only a clean `master`. Use `npm run --silent delivery:status` to distinguish source, build and running app.

## Worktrees and cleanup

- Create every linked worktree under the primary checkout’s ignored `.agents/worktrees/<issue>-<purpose>/`, including agent, review, baseline and disposable probe checkouts. From any worktree, take the first `worktree` path in `git worktree list --porcelain` as the primary root. Always use an absolute destination there.
- The owner deletes each run’s disposable files immediately after its last check, including failed attempts and superseded candidates. Remove private captures, logs, screenshots, traces, test profiles, fixture copies, downloads, local builds and per-worktree dependencies. Keep a short verification result. Never archive raw artifacts, even if a run cannot be repeated.
- Remove spent worktrees immediately, including probes for open PRs. On interruption, pause, blockage or abandonment, clear disposable output and retire idle worktrees once the source is safe on a branch. Reconcile leftovers on resume. Every closed task, including abandoned work, must have zero worktrees and no historical artifacts. If required work is missing, keep the issue open or reopen it immediately, restore ownership and finish delivery.
- Before removal verify ownership, HEAD, tracked, untracked and ignored contents, and active users of the files. Protect required changes, unrelated edits, original data, shared caches and live processes. Discard spent agent edits including uncommitted instrumentation and untracked probes. Never stash or archive them as patches. From outside the target use `git worktree remove` without force. Verify that both the path and its Git registration are gone. Report any exception with its owner and next cleanup trigger.
- After packaging, keep the newest working output for each platform and architecture plus any running package. Preserve the previous package on failure.

In the Cod repair coordination chat, follow [teamlead](.agents/skills/teamlead/SKILL.md). Delegate investigation, implementation and independent acceptance. Own communication and follow each assignment through delivery.

## Team roster

When the user addresses you by name or a handoff assigns you a role, take that role and follow its linked skill. For example, “Iris, design the picker” calls on the designer. “Review Iris’s proposal” leaves your role unchanged. A passing mention or an unaddressed request does not select a role. These are usual assignments. An explicit handoff can reassign work.

| Name | Role and responsibilities                                                          | Skill                                                      |
| ---- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Alex | Team lead. Prioritize issues, assign owners and coordinate delivery.               | [teamlead](.agents/skills/teamlead/SKILL.md)               |
| Iris | Designer. Compare interactions and prototype the recommended design.               | [cod-designer](.agents/skills/cod-designer/SKILL.md)       |
| Mira | Review and desktop developer. Implement Review workflows and desktop interactions. | [cod-implement](.agents/skills/cod-implement/SKILL.md)     |
| Ada  | Provider and chat developer. Implement provider integrations and chat behavior.    | [cod-implement](.agents/skills/cod-implement/SKILL.md)     |
| Leo  | Releases and macOS developer. Maintain packaging, updates and macOS behavior.      | [cod-implement](.agents/skills/cod-implement/SKILL.md)     |
| Nora | Independent QA. Verify acceptance and neighboring behavior on the candidate.       | [cod-verify](.agents/skills/cod-verify/SKILL.md)           |
| Ilya | Architect. Compare technical approaches and test engineering feasibility.          | [cod-feasibility](.agents/skills/cod-feasibility/SKILL.md) |

## Skills

- All roles run the [feedback check](.agents/skills/feedback/SKILL.md) for every user message, including mid-task replies. Confirm the outcome in the first reply as the skill specifies. If the skill text is missing from the current context, including after compaction, read it before acting.

- Use the [Ponytail skill](.agents/skills/ponytail/SKILL.md) when implementing, fixing, refactoring, or reviewing Cod code. Follow Cod’s existing acceptance and delivery requirements. [Upstream revision](https://github.com/DietrichGebert/ponytail/tree/2f9ecb8af28c4a9382bf2004710a1b1078dc1ffb)

- [cod-designer](.agents/skills/cod-designer/SKILL.md) for all UI design, whether working independently or with the user, including interaction design and prototype review.
- [teamlead](.agents/skills/teamlead/SKILL.md) for issue ownership, delivery coordination and on-request retrospectives.
- [cod-implement](.agents/skills/cod-implement/SKILL.md) for scoped repairs and delivery cleanup.
- [cod-verify](.agents/skills/cod-verify/SKILL.md) for test runners and UI acceptance.
- [cod-feasibility](.agents/skills/cod-feasibility/SKILL.md) for unproven integrations.
- [cod-diagnostics](.agents/skills/cod-diagnostics/SKILL.md) for bounded local evidence about Cod performance and freezes.
- [Cod operating skill](plugins/cod/skills/cod/SKILL.md) for driving a running workspace through `codctl`.
