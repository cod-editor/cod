# Cod project knowledge

Keep confirmed decisions with their scope, reason, exceptions and a public source. Compare feedback across examples. Keep one-off corrections in the task and hypotheses out of project rules. Revise superseded entries in place. Never copy private messages or captures.

## Workspace file choosers

Keep the same Add folder and Save actions and shortcuts across workspaces. Use native dialogs locally to preserve platform favorites, and browse the paired Linux host through Cod’s picker. See [#968](https://github.com/cod-editor/cod/issues/968#issuecomment-7761849092).

## Chat questions

Share answer fields and Submit between standalone and final grouped questions so presentation and custom answers stay consistent. Only groups need Back and Next. Check equivalent prompts in both modes. See [#885](https://github.com/cod-editor/cod/pull/885) and [the shared controls](../src/ui/async-questions.ts).

## Browser focus

For passive HTML opens and reloads, verify typing with native input. The shell can still report a focused composer while Electron sends keys to a neighboring web view. Check deliberate navigation separately. See [#961](https://github.com/cod-editor/cod/issues/961) and the [native typing test](../tests/e2e/registered-page.spec.ts).

## Linux workspace parity

Local and paired Linux workspaces share the same command outcomes. Ownership determines where a command runs. For example, the desktop owns the browser, so verify that the requested page is displayed and that the agent can inspect the resulting address and navigate the same tab. A tab ID alone only confirms placement. See [#602](https://github.com/cod-editor/cod/issues/602) and [#965](https://github.com/cod-editor/cod/issues/965).

## Workspace selector and title bar during Install & Restart

Keep the workspace selector usable during saves and errors. Temporary messages stay below the workspace. Install & Restart is an action beside Quick Terminal and Split. Check both at once, including at the narrow window width. See [#1075](https://github.com/cod-editor/cod/issues/1075) and [#1122](https://github.com/cod-editor/cod/pull/1122).

## Messenger image attachments after a move

Verify that a detached image workspace scope error is resolved by checking access against the current workspace folders when posting and committing a reply. Never use the original workspace or working directory as a fallback. Confirm that a failed attachment sends nothing. Fix the file or explicitly retry with text alone. See [#1123](https://github.com/cod-editor/cod/issues/1123).

## Sending and Waiting to send after Stop

Verify that an exact native input receipt clears Sending even while Codex is still responding. Completion is separate. Confirm a queued follow-up stays waiting until its own admission. Check both direct and detached sessions after interruption. See [#1124](https://github.com/cod-editor/cod/issues/1124).
