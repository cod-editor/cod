# Cod changelog

Use this file for user-facing release notes. Before tagging a release, rename **Unreleased** to the exact version without the `v` prefix. Start with a short summary, group improvements and fixes when helpful, and link to the relevant pull requests. Add a notice when a change requires action.

## Unreleased

This release brings a new chat experience to Codex and Claude Code, improves reviews and Markdown, and keeps background agent activity from interrupting the workspace you are using.

### Features

#### Chat

- In supported Codex and Claude Code chats, messages appear with timestamps as soon as you send them, even while the agent is working. Agents can send Markdown, images, and questions you can answer in the chat. The row above the composer shows current work and background activity. ([#223](https://github.com/cod-editor/cod/issues/223))

  **Codex setup.** Review the Cod integration and approve its Stop hook in Codex. For a Linux workspace, use the reviewed setup on the host. ([#681](https://github.com/cod-editor/cod/pull/681), [#677](https://github.com/cod-editor/cod/pull/677))

#### Editor and Review

- **Editor → Wrap long lines** now applies to the file editor, repository diffs, and Review, including Inline and Split. Wrapping fits the pane without changing the file, line numbers, or comment anchors. ([#682](https://github.com/cod-editor/cod/pull/682))
- Copy or cut the current line when there is no selection. ([#587](https://github.com/cod-editor/cod/pull/587))
- Markdown Preview and Review display images referenced relative to the document. ([#584](https://github.com/cod-editor/cod/pull/584))
- Review comments sit next to the line they refer to, and feedback delivery status appears by the review controls. ([#592](https://github.com/cod-editor/cod/pull/592))
- Remove a review from Overview with the existing remove shortcut, even when its tab is closed. Review history remains available in **Show closed**. ([#590](https://github.com/cod-editor/cod/pull/590))

#### Workspace

- Chat tab icons show the same attention states as Overview. ([#576](https://github.com/cod-editor/cod/pull/576))
- Cod opens the release notes on the first launch of each installed version. They are available offline. ([#591](https://github.com/cod-editor/cod/issues/591))

### Bug Fixes

- Follow links from rendered Markdown Preview and Review. Relative links resolve from the document's folder. ([#588](https://github.com/cod-editor/cod/pull/588))
- Opening or refreshing an agent page in another workspace preserves the workspace and keyboard focus you are using. ([#582](https://github.com/cod-editor/cod/pull/582))
- Keyboard focus returns to the editor after reloading a changed file and stays on a registered page when you click it. ([#561](https://github.com/cod-editor/cod/pull/561), [#564](https://github.com/cod-editor/cod/pull/564))
- The new-tab menu stays consistent over live browser pages. Ordinary website copy buttons work without a permission prompt. ([#580](https://github.com/cod-editor/cod/pull/580), [#579](https://github.com/cod-editor/cod/pull/579))
- An agent page can queue a response while its originating chat is busy. ([#578](https://github.com/cod-editor/cod/pull/578))
- Cod automatically reconciles Claude follow-up delivery after an interruption. New chats honor the configured Claude model. ([#571](https://github.com/cod-editor/cod/pull/571), [#569](https://github.com/cod-editor/cod/pull/569))

## 0.1.5

The macOS updater can install a verified update after Cod quits. Chats load older messages on demand, and Claude model names show their versions.

### Features

- Install verified macOS updates after a graceful quit. ([#532](https://github.com/cod-editor/cod/pull/532))
- Scroll up in chat to load older messages. ([#526](https://github.com/cod-editor/cod/pull/526))
- See readable Claude model names and send follow-ups at supported response boundaries. ([#531](https://github.com/cod-editor/cod/pull/531), [#533](https://github.com/cod-editor/cod/pull/533))
- Command names and shortcuts are easier to scan in the Commands palette. ([#558](https://github.com/cod-editor/cod/pull/558))
- Terminal output streams separately from workspace updates, keeping layout and navigation updates smaller. ([#550](https://github.com/cod-editor/cod/pull/550))

### Bug Fixes

- Keep a restored browser visible when leaving a workspace with a shell. ([#554](https://github.com/cod-editor/cod/pull/554))
