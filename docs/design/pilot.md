# Choosing the catalog

Keep the existing [Cod gallery](../../tests/support/ui-preview/gallery.ts). Run `node scripts/build-ui-preview.mjs gallery` and open the printed file in a browser. The [design guide](README.md) covers when to use the controls.

## What we tried

We opened the [pinned interactive example](https://gist.github.com/butvinm/f6b1de6e01d79ce8c960d02d838f79cd/70e6a585d81987b892dc6ad43b2727fbe479d1d9) and tried its control guide, color roles and segmented control. We then rendered the same [production controls](../../src/ui-kit/primitives.ts), theme and [sample interactions](../../tests/support/ui-preview/examples.ts) in two builds. The Storybook pilot used [Component Story Format](https://storybook.js.org/docs/writing-stories) with one named story per example and the HTML/Vite renderer. The existing builder bundled the examples alongside the other controls in the gallery.

| Pilot                                                     | Extra setup                                                            | Static output                                    | Build time |
| --------------------------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------ | ---------- |
| Storybook 11.0.6, @storybook/html-vite 11.0.6, Vite 8.4.4 | 125 installed packages, 76 MiB, framework config and two story exports | 66 files, about 5 MiB, served over loopback HTTP | 1.35 s     |
| [Cod builder](../../scripts/build-ui-preview.mjs)         | No new dependencies                                                    | One HTML file, about 49 KiB, opened directly     | 0.11 s     |

These are single Linux development runs with dependencies already installed. They describe the pilot before adding navigation and guidance. The installation was disposable. The repository keeps one catalog.

## What passed

We ran the same keyboard and recovery checks in both builds with Playwright and sandboxed Electron 45.2.2 in Docker/Xvfb. We also exercised the Storybook navigation between examples.

- At 160 px both labels occupied 79 px inside the outline. Tab entered at the selected radio. Arrow keys changed selection and focus in both directions.
- Open File focused the working file and retained the private review comment.
- Retry save kept the edited draft and returned focus to the message.
- Reconnect retained the search and restored focus to it.

The controls and styles are real. Saving, opening a file and reconnecting use temporary example data. Verify actual persistence and remote behavior in Cod as part of each migration.

Storybook provides a component browser, interactive controls, addons and [play functions](https://storybook.js.org/docs/writing-stories/play-function). Those would help if maintaining example-specific tooling became a substantial task. Today the existing builder already supports a portable file, native navigation and [repeatable Electron checks](../../tests/e2e/ui-segments.spec.ts). Extending that check keeps keyboard and focus assertions in the same runner as the app. A second build stack would add configuration and dependency updates without covering another required workflow.

Run `scripts/verify-electron-linux.sh tests/e2e/ui-segments.spec.ts` with the [isolated Linux test image](../../.agents/skills/cod-verify/SKILL.md) to exercise the retained examples.
