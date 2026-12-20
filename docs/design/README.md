# The Zen of Cod

**Do less. Keep the work in front of you.** A reviewer opening a file should land on the relevant text and still have their review when they return. Start with that sequence, including the next keystroke. A screenshot of the first step can hide a broken workflow.

## Try it

From the repository root with Node.js 24+ and npm, install dependencies once with `npm ci --ignore-scripts`. Run `node scripts/build-ui-preview.mjs gallery` and open `artifacts/ui-preview/gallery.html` in a browser. Rebuild and reload after edits. The [gallery source](../../tests/support/ui-preview/gallery.ts) imports production controls. The [pilot](pilot.md) explains the choice of tools.

Start at **Overview** with a failed save. **Foundations** explains how color and language signal failure. **Components → Notices** lets you compare states. **Patterns → Warnings and errors** shows how to retry and keep typing. Search for a task such as “Save and send” to open the corresponding **In Cod** example. Expand **Source and verification** for the relevant application tests. All actions use sample data.

**Do less** means fewer steps to use Cod and fewer implementations to maintain. Check whether an existing interaction solves the problem. Refactor callers to share behavior, remove the old paths and keep feature-specific decisions with the feature.

In **Choosing a component**, compare a switch and a segmented control. In **Segmented control**, try Tab, arrows and a click at 160 px with larger text. Check that you can tell which option is selected after Tab moves away. In **Warnings and errors**, open the changed file, retry a failed save and reconnect a workspace. Check where typing goes and what survived.

## Find the closest task

| Start here                                              | Maintainer |
| ------------------------------------------------------- | ---------- |
| [Files, editors, Git and Review](files.md)              | Mira       |
| [Chat, providers, questions and setup](chat.md)         | Ada        |
| [Workspaces, tabs, browser and terminal](workspaces.md) | Leo        |
| [Search, dialogs, settings and focus](interactions.md)  | Nora       |

Trace the everyday path, a cancellation and a failure. First remove any unnecessary step after checking who depends on it. Then try the existing interaction or a native control. Where two features do the same work, share just that part. Editor supplies live files and Review supplies a snapshot. Both need the same tree navigation, indentation and room for names.

## Choose a control

Use the [primitives](../../src/ui-kit/primitives.ts) with [shared styles](../../src/ui-kit/components.css). Callers supply labels, data, actions and available space. Keep keyboard behavior, hit targets, focus rings and state styling in the shared control.

- **Run a command.** Use `uiButton` with a verb such as “Save as”. Use `iconButton` for familiar, repeated actions in tight toolbars. Pick an [existing icon](../../src/ui-kit/icons.ts), give the button an accessible name and check the tooltip. Enter, Space and click must reach the same action. Group commands on the content with `toolbar` and concluding actions with `actionRow`.
- **Choose a value.** A `uiSwitch` toggles a single preference with Space or a click on its label. Use `segmentedControl` for short, mutually exclusive views people compare frequently. Give the radio group a name, one Tab stop and arrow navigation. Use `selectField` around a native select for longer lists. When a compact trigger needs rich choices, pair `choiceTrigger` with the [menu](../../src/ui-kit/menu.ts). Escape dismisses it and returns to the trigger.
- **Enter or find something.** Label a `textField`. A placeholder may give an example. Use the [search list](../../src/ui/search-list.ts) when typing filters results. Keep input focus while arrows move the active result. Enter opens it. Escape cancels the search.
- **Ask for a decision.** Use an inline action when the user can keep working. For a required decision use `dialogSurface` and `dialogRegions`. Give the dialog a title and a safe initial focus. Name the consequence (“Discard draft”). Keep Cancel reachable with Escape. When dismissal should restore the caller’s focus or selection, use [bindDialogDismissal](../../src/ui/dialogs.ts) for Escape and wire Cancel to the function it returns. On success close the dialog and focus the destination. Leave delayed close events to cleanup.

## Make the hierarchy visible

Use the [theme](../../src/ui-kit/theme.css) by role. Two roles with the same color today can diverge. Check **Color roles** in the gallery.

- Put content on `--surface-base`, popups on `--surface-raised` and inputs on `--surface-control`. Use space to group related items before adding a divider. Use a subtle border between regions and a default border where the control boundary matters.
- Keep an icon and label close (`--space-1`, 4 px). Leave 8 px between related actions, 12–16 px between groups and 24 px between distinct sections. Reuse the theme’s control and toolbar heights. Give long content flexible space. Wrap actions or truncate a path with access to the full name before shrinking its targets.
- Use the UI font for controls, `--font-small` for secondary details and muted text for context. Leave editor and chat text under their own settings. Check larger UI text separately from larger content.
- Selection tells you what is active. Focus tells you where keys go. Keep the selected fill when focus moves and the focus outline visible on a selected item. Hover and press are temporary. Keep the meaning of a colored icon on hover. Pair status colors with words or accessible names.

## Keep recovery close

Use `notice(text, tone, ...actions)` at the affected work. Update its status message in place. Say what happened, what is safe and what the user can do. Use info for progress, warning for a decision or risk, and error for a failed action. Keep retry and persistence decisions in the feature.

- **“Files changed since this round began.”** Explain that approval covers the displayed revision. Open File shows the working copy. Preserve the review comments and newer edits on disk.
- **“Couldn’t save draft.”** Keep the text available and offer Retry. If delivery is uncertain, check the receipt before sending again.
- **“Workspace disconnected.”** Keep the workspace identifiable and preserve drafts. Reconnect in place without moving focus out of another task.

While an action runs, prevent repeat activation, show progress and keep unrelated work usable. Use [action feedback](../../src/ui/action-feedback.ts) for asynchronous buttons. When a control is unavailable, explain how to enable it where the user needs that information.

## Change a pattern

For example, to add retry to a failed save, find a recovery action in the gallery, follow it to its feature and reuse the notice with a named button. Exercise a second failure, then success. Type into the recovered draft. Confirm the original text and caret survived and exactly one retry ran per activation.

Mira maintains shared controls and layout, Iris reviews interaction decisions and the task owners above maintain their consumers. Ilya maintains the preview build. Extend a shared pattern when real callers need the same change. Record the failing task and why existing behavior falls short for any local exception. Migrate affected callers and remove obsolete variants, overrides, handlers and dependencies. Review the example, guidance and implementation together.

Use [isolated Electron](../../.agents/skills/cod-verify/SKILL.md) for the corresponding task and a neighboring consumer. For example, run `scripts/verify-electron-linux.sh tests/e2e/ui-segments.spec.ts` with the documented Linux test image. Check narrow and wide layouts, pointer, keyboard, accessible names, visible focus, failure and the next action. Repeat workspace tasks locally and paired. Nora checks acceptance independently. Alex tracks remaining migrations on [#993](https://github.com/cod-editor/cod/issues/993).

The [guide builder](../../scripts/gallery-data.mjs) reads the workflow tables above and embeds source examples in the offline HTML. When adding or renaming a task, update its [page mapping](../../tests/support/ui-preview/workflows.ts). Build the separate workspace preview with `node scripts/build-ui-preview.mjs workspace`.
