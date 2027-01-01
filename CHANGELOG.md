# Cod changelog

## Unreleased

- Connecting to a Linux workspace uses SSH compression when available. Large chats can keep loading while data arrives. With an updated host, hidden chats and new Messenger posts use less bandwidth, including when a slow connection catches up.
- After you move a chat, a background Codex agent can attach images from the new workspace. If an image cannot be read, Cod tells the agent which image failed and how to retry with the text alone.
- Install & Restart is back in the top-right corner beside Quick Terminal and the split view button.
- Queued Codex messages stop showing “Sending…” as soon as Codex confirms receipt, even while the reply is still in progress.
- Returning to a long Codex chat from a browser tab is faster on Linux workspaces with an updated host. Sent messages stay visible while the chat catches up, and you can type the next message right away.

## 0.1.26

You can open links from an agent’s form without losing your answers. Background agents leave you in the chat where you’re typing.

### Updating Linux workspaces

For the same focus protection when agents run commands on Linux, [update the host](https://github.com/cod-editor/cod/blob/v0.1.26/README.md#linux-workspace-host) from the matching 0.1.26 source. If the installer stages the update, wait until the host is idle, then choose **Review host update** and **Restart host and reconnect**. If no prompt appears, follow the guide’s manual activation steps and reconnect.

### Forms and chats

- Click a web link in an agent form or press Enter on it to open a new Cod browser tab. Use Command-click, Ctrl-click or middle-click to keep the form in front. Your answers stay in the original tab. ([#1118](https://github.com/cod-editor/cod/pull/1118))
- When Codex asks a question from JavaScript, Cod now explains how to read your answer, including when the script pauses while you reply. ([#1111](https://github.com/cod-editor/cod/pull/1111))
- A background agent can prepare a workspace or move its chat without interrupting your typing, even if it requests focus. Cod still follows a chat you’re viewing when it moves. ([#1108](https://github.com/cod-editor/cod/pull/1108))

### Saving progress

- Long chats can write less data to disk while replies stream. Cod still saves progress at the same intervals. ([#1114](https://github.com/cod-editor/cod/pull/1114))
- Closing several browser tabs quickly no longer queues duplicate workspace saves. ([#1114](https://github.com/cod-editor/cod/pull/1114))

## 0.1.25

Switch between Markdown source and preview in the same tab, keep typing while agents prepare other workspaces, and pick up Codex replies after moving or reopening a chat.

### Updating Linux workspaces

For the workspace and Codex fixes on Linux, [update the host](https://github.com/cod-editor/cod/blob/v0.1.25/README.md#linux-workspace-host) from the matching 0.1.25 source. If the installer stages the update, wait until the host is idle, then choose **Review host update** and **Restart host and reconnect**. If no prompt appears, follow the guide’s manual activation steps and reconnect.

### Editing and Review

- Toggle Markdown preview in the current tab while keeping unsaved edits, selection and scroll position. Choose **Open Preview to the Side** to keep typing beside the live preview. ([#1060](https://github.com/cod-editor/cod/pull/1060))
- Returning to a recent Markdown preview keeps your place without reloading. Tables now have visible borders and cell dividers. ([#1094](https://github.com/cod-editor/cod/pull/1094), [#1082](https://github.com/cod-editor/cod/pull/1082))
- Switching back from a browser to a long, wrapped file is faster. Your selection and scroll position stay in place, and line numbers stay aligned after scrolling or resizing. ([#1100](https://github.com/cod-editor/cod/pull/1100))
- In rendered Markdown Review, **Add comment** targets the paragraph or table cell at the caret. Select text first to comment on just that passage. ([#1090](https://github.com/cod-editor/cod/pull/1090))
- Click an inline file Review draft or press Enter to edit it. Whole-line comments no longer repeat the line. Selected excerpts still appear with their comments. ([#1082](https://github.com/cod-editor/cod/pull/1082))
- Tree guides in Files and Review stay evenly spaced as you resize the sidebar. Explore the shared controls in the [interactive design guide](https://github.com/cod-editor/cod/blob/v0.1.25/docs/design/README.md). ([#1077](https://github.com/cod-editor/cod/pull/1077))

### Workspaces and focus

- Agents can prepare or reuse workspaces without interrupting your typing. Add `--focus true` to `workspace prepare` to switch explicitly. Moving the current chat still follows it. ([#1088](https://github.com/cod-editor/cod/pull/1088))
- Creating a draft or opening a file with `--focus false` keeps your current tab and text selection, even when the file is already open. ([#1088](https://github.com/cod-editor/cod/pull/1088))
- After saving, the tab’s unsaved marker clears and the workspace name stays clickable. Notices and update actions appear below the workspace. Errors when changing models or answering approvals wrap within the chat column. ([#1078](https://github.com/cod-editor/cod/pull/1078))
- Chat tabs and Overview keep their activity colors when only the bundled instructions change, without a reinstall. Overview clears the last Codex approval after you answer it, even when a hook reports it late. ([#1073](https://github.com/cod-editor/cod/pull/1073))

### Codex replies and recovery

- If a Codex question expires, Cod saves your answer. Choose **Send saved answer** when the chat is free. If delivery is uncertain, Cod prevents a duplicate send. ([#1096](https://github.com/cod-editor/cod/pull/1096))
- Stopping a detached turn keeps replies Cod already accepted, including images, even after you reopen the chat. ([#1100](https://github.com/cod-editor/cod/pull/1100))
- Progress messages follow a running chat when you move it to another workspace. Reopening Cod restores retained messages from the same chat and session. A retry can no longer replace an accepted reply with a different post. ([#1102](https://github.com/cod-editor/cod/pull/1102))
- Detached chats show progress and replies when you send a message during work Codex started on its own. A reply started before your follow-up can no longer count as an answer to it. ([#1102](https://github.com/cod-editor/cod/pull/1102))

## 0.1.24

Cod keeps your Linux workspaces in Overview through connection drops, saves drafts when you reconnect and uses less SSH bandwidth during busy chats.

### Updating Linux workspaces

You can update the desktop first and keep using your existing Linux host. To reduce SSH traffic, [update the host](https://github.com/cod-editor/cod/blob/v0.1.24/README.md#linux-workspace-host) from the matching 0.1.24 source as well. If the installer stages a build, wait until the host is idle, then choose **Review host update** and **Restart host and reconnect**. If no prompt appears, follow the guide’s manual activation steps and reconnect. ([#1056](https://github.com/cod-editor/cod/pull/1056))

### Workspaces and drafts

- Add a Linux host once in **Overview**. Connecting leaves your current workspace selected. Choose the Linux workspace you want to open. ([#1054](https://github.com/cod-editor/cod/pull/1054))
- This desktop remembers workspace names and IDs so you can find them offline, even after restarting Cod. It retries interrupted connections in the background. **Disconnect Linux host** pauses retries across restarts. Choose **Connect** in Overview to resume, or to connect once if an older installation saved the host without recording a connection. ([#1054](https://github.com/cod-editor/cod/pull/1054))
- Cod saves unsent chat edits when the same paired Linux host reconnects, even if you stop typing. If a chat draft may still be unsaved, Cod asks before quitting. ([#1054](https://github.com/cod-editor/cod/pull/1054))

## 0.1.23

You can now choose how each Codex or Claude Code profile replies. You can also comment directly on source or rendered text in Review and start a new draft while your previous message is sending.

### Before you start

- **Claude Code** — Before sending, verify the [account or gateway](https://github.com/cod-editor/cod/blob/v0.1.23/README.md#claude-code-authentication) on each machine that runs Claude. Sign in with the Claude Code CLI or export both `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` from that account’s login shell. Cod removed the API URL and token fields from Settings. Previously saved credentials stay on disk, unused. Cod does not transfer or migrate them. ([#992](https://github.com/cod-editor/cod/pull/992))
- **Linux workspaces** — [Update the host](https://github.com/cod-editor/cod/blob/v0.1.23/README.md#linux-workspace-host) from the matching source and choose **Connect** in Overview once after upgrading. If the installer staged a build, choose **Review host update** and **Restart host and reconnect** when idle. If a compatible host shows no update prompt, follow the manual activation steps in the guide and reconnect. ([#982](https://github.com/cod-editor/cod/pull/982), [#1032](https://github.com/cod-editor/cod/pull/1032))

### Agent workflows

- Open **Commands → Manage agent integration...** to [choose a workflow](https://github.com/cod-editor/cod/blob/v0.1.23/README.md#choose-an-agent-workflow) for a local or paired Linux profile. Finish active work and resolve pending deliveries first. Preview hook changes before switching. Cod keeps your own hooks and chat history. New chats use the selection immediately. Existing chats switch when their idle controller restarts. ([#1032](https://github.com/cod-editor/cod/pull/1032))
- The bundled Cod workflow asks agents to explain their approach before substantial work, raise concerns early and answer quick questions directly. Choose **Provider only** to use your own instructions and Stop hooks without Cod’s reply reminders. ([#990](https://github.com/cod-editor/cod/pull/990), [#1035](https://github.com/cod-editor/cod/pull/1035))
- [Chat icon scripts](https://github.com/cod-editor/cod/blob/v0.1.23/README.md#chat-icon-scripts) can set or clear colors in tabs and Overview and check pending approval counts. **Provider only** leaves icons neutral by default. Reapply custom colors after restarting the Cod app or Linux host that owns the chat. ([#1035](https://github.com/cod-editor/cod/pull/1035))

### Chat and delivery

- Press Enter in an open local or paired Linux chat to see a pending text message and start the next draft immediately. If another writer changes the draft before sending, look for the unsent message in the paused queue. ([#1025](https://github.com/cod-editor/cod/pull/1025))
- When you send two messages quickly, the second message now clears from the composer after it enters the queue. Later typing stays in the draft. ([#1032](https://github.com/cod-editor/cod/pull/1032))
- When you send, Cod retries a failed draft save and reconnects to the same Linux workspace if needed. Cancel send keeps the draft. If two versions conflict, choose which to keep. ([#982](https://github.com/cod-editor/cod/pull/982), [#1025](https://github.com/cod-editor/cod/pull/1025))
- If a paired Linux chat accepts a message but its reply gets lost, Cod reconnects to check delivery without resending. A first message also goes through if Linux reconnects after the provider assigns the chat its session ID. ([#1025](https://github.com/cod-editor/cod/pull/1025), [#1032](https://github.com/cod-editor/cod/pull/1032))
- In Linux workspaces, queued messages hide Retry and delivery checks when this desktop is disconnected or no longer paired. ([#1036](https://github.com/cod-editor/cod/pull/1036))
- If Claude Code stops before confirming a follow-up, use Check delivery after reopening the chat. Cod checks the saved session and keeps the queue paused when the message was not delivered. ([#1028](https://github.com/cod-editor/cod/pull/1028))
- Claude history now keeps literal interruption messages entered through the CLI or sent from Cod when you reopen the chat. ([#1035](https://github.com/cod-editor/cod/pull/1035))

### Review and files

- Review keeps round history, Cancel and Approve or Send feedback in view. Git reviews add an Inline/Split switch, change markers and Open File. Comment directly on source or rendered text. If files change, a warning makes clear that approval covers the displayed revision. The comparison and refresh actions have been removed from the toolbar. ([#998](https://github.com/cod-editor/cod/pull/998))
- Expand Review feedback in chat to read comments in order, with file names, line numbers, quoted text and outdated markers. ([#984](https://github.com/cod-editor/cod/pull/984))
- Feedback submitted during a busy chat now goes to that chat when its turn finishes normally. Stopping the turn leaves the feedback queued. When Linux loses the reply to Send feedback, Cod reconnects and checks the original Review round without submitting again. ([#1032](https://github.com/cod-editor/cod/pull/1032))
- When an idle Claude Code chat is reopening, Review feedback arrives once the chat is ready. Sending or retrying feedback in an idle local Claude Code chat uses your selected permission mode even after restarting Cod. ([#984](https://github.com/cod-editor/cod/pull/984), [#992](https://github.com/cod-editor/cod/pull/992))
- Save recovers from a brief interruption locally or on Linux. Cod checks the original file before retrying and keeps any newer typing in the editor. You can cancel a pending save while Linux reconnects. ([#1032](https://github.com/cod-editor/cod/pull/1032))
- If the Save As destination changes, the warning and retry button stay visible while you edit the untitled draft. You can reopen the Linux picker immediately after pressing Escape. ([#998](https://github.com/cod-editor/cod/pull/998))
- Files and Review show more of long filenames in narrow trees and announce Git changes on files and folders. File errors and Review warnings use the same layout, with recovery actions beside the message. ([#1000](https://github.com/cod-editor/cod/pull/1000))
- Markdown Preview centers text in an 800 px column by default. Change the maximum width or turn off the limit in Settings → Markdown Preview. Find now highlights matching text in Markdown Preview. Use Enter and Shift+Enter to move between matches and Escape to return to the preview. ([#992](https://github.com/cod-editor/cod/pull/992), [#996](https://github.com/cod-editor/cod/pull/996))

### Workspaces and navigation

- Cod reconnects to Linux in the background if you were connected when you quit. Your local workspace stays selected. **Disconnect** keeps the host in Overview without contacting it on startup. ([#982](https://github.com/cod-editor/cod/pull/982))
- Linux workspaces stay connected when updates arrive faster than the desktop can read them. Cod skips intermediate snapshots and shows the latest state as the connection catches up. ([#998](https://github.com/cod-editor/cod/pull/998))
- Overview and Quick Terminal show a reconnect action when Linux disconnects. The title bar no longer repeats a connection message after the workspace opens. ([#1000](https://github.com/cod-editor/cod/pull/1000))
- Overview no longer lists closed browser tabs in Linux workspaces. Reopening a tab brings it back to the list. ([#1018](https://github.com/cod-editor/cod/pull/1018))
- In Bookmarks and History, use the arrows to select a result while you keep typing. Enter opens the selected page. Site protection now shows retry next to a failed filter update. ([#1000](https://github.com/cod-editor/cod/pull/1000))
- Closing Keyboard shortcuts no longer moves your cursor back after you start typing or change focus. ([#1000](https://github.com/cod-editor/cod/pull/1000))

## 0.1.22

Cod 0.1.22 lets agents verify the page you see in a paired Linux workspace. It also brings folder selection and large PDF previews to Linux and keeps your place while you type in chat or review code.

To use the new Linux features, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.22/README.md#linux-workspace-host) and reconnect. If the installer stages the update and Cod doesn’t offer a restart, follow the manual activation steps in the host instructions.

### Paired Linux workspaces

- Agents can check the final address after a redirect, navigate the tab and close it with the same browser commands as on the desktop. Open HTML reports, interactive visualizations and PDFs in Cod’s browser. ([#970](https://github.com/cod-editor/cod/pull/970))
- From the desktop CLI, close a Linux workspace’s browser tab with `codctl browser close` or resize a split with `codctl pane resize`. ([#976](https://github.com/cod-editor/cod/pull/976))
- Add folder and Save let you browse and create folders on Linux. If the connection drops while saving a new file, your draft stays open. ([#974](https://github.com/cod-editor/cod/pull/974))
- Open PDFs larger than 8 MiB. If a transfer is interrupted, reconnect and reload the same tab to see the current file. ([#974](https://github.com/cod-editor/cod/pull/974))
- Closing an HTML preview during a window resize no longer leaves a hidden copy running. ([#976](https://github.com/cod-editor/cod/pull/976))
- Agents can close Reviews while respecting pinned tabs and protecting saved comments, unfinished drafts and pending feedback. ([#970](https://github.com/cod-editor/cod/pull/970))
- To move a saved Codex chat to Linux, start on the desktop. The Linux CLI now explains where to begin. ([#970](https://github.com/cod-editor/cod/pull/970))

### Chat

- Keep typing when an agent opens a page beside your chat or refreshes an HTML tab. ([#962](https://github.com/cod-editor/cod/pull/962))
- Background updates no longer move the cursor or clear your selection while you rename a chat tab. ([#945](https://github.com/cod-editor/cod/pull/945))
- Reopening a Claude Code chat no longer shows background task notices as messages you sent. ([#939](https://github.com/cod-editor/cod/pull/939))
- After restarting Cod, scroll back to an earlier Codex message to see its attached image without reloading. ([#960](https://github.com/cod-editor/cod/pull/960))
- Captions stay readable while small images load. Replies keep • bullets and numbered items on separate lines, including lists that resume after a paragraph. ([#952](https://github.com/cod-editor/cod/pull/952), [#976](https://github.com/cod-editor/cod/pull/976))
- Cod asks agents to include every promised item before marking an answer final and to avoid replacing requested content with ellipses. ([#976](https://github.com/cod-editor/cod/pull/976))

### Review and desktop

- Inline Git Review now has a text cursor like Markdown Review. Click inside a line or use the arrow keys to move it. ([#944](https://github.com/cod-editor/cod/pull/944))
- Review uses the same fixed folder indentation as Files. Scroll horizontally to read long names in narrow panels. ([#958](https://github.com/cod-editor/cod/pull/958))
- Active icons stay blue when you hover over them or press them. ([#976](https://github.com/cod-editor/cod/pull/976))

## 0.1.21

Cod 0.1.21 reduces background disk activity in Files and Review. ([#931](https://github.com/cod-editor/cod/pull/931))

- Files stops polling when hidden. Reopening it refreshes Git badges for expanded folders without scanning the entire workspace.
- Each Review pane checks for changes on disk one request at a time and skips unrelated folders.

The investigation into occasional hangs when quitting on macOS continues in [#603](https://github.com/cod-editor/cod/issues/603).

## 0.1.20

Cod 0.1.20 fixes a hang when quitting on macOS and lets you resize the file list in Review.

- If Cod saves and closes your workspace but the desktop process hangs during exit, Cod now ends that process after five seconds. ([#927](https://github.com/cod-editor/cod/pull/927))
- Drag the divider or use the arrow keys to resize the Review file list. Hover over a truncated filename to see the full name. ([#926](https://github.com/cod-editor/cod/pull/926))

## 0.1.19

Cod 0.1.19 keeps acknowledged Codex replies when you send a follow-up, and keeps browser pages and tabs in place when their titles or permissions change.

### Chat

- An acknowledged Codex reply survives a follow-up in the same turn, including attachments. Codex checks for a conclusion to the follow-up separately. ([#919](https://github.com/cod-editor/cod/pull/919))
- Queuing a text message in a working local chat avoids rewriting other chats' attachments. ([#913](https://github.com/cod-editor/cod/pull/913))
- Keyboard submission moves focus to the grouped answer receipt when it appears. ([#910](https://github.com/cod-editor/cod/pull/910))
- Assistant headers consistently show a dot before the time. ([#916](https://github.com/cod-editor/cod/pull/916))

### Browser and desktop

- Pane tabs stay 200 px wide when titles change. Long titles remain available on hover. ([#915](https://github.com/cod-editor/cod/pull/915))
- Site permission requests open in a dialog without moving the page. Escape dismisses the request without saving a decision. ([#921](https://github.com/cod-editor/cod/pull/921))
- Future macOS updates can finish when the old Cod process hangs after saving and closing the workspace. ([#909](https://github.com/cod-editor/cod/pull/909))

## 0.1.18

Cod 0.1.18 reduces delays when switching workspaces and sending text in existing local chats.

- Browser updates save browser and workspace state without rewriting unrelated chat history. ([#903](https://github.com/cod-editor/cod/pull/903))
- In existing local text chats, Enter can continue sending when a draft has been saved and its autosave reply is delayed. ([#905](https://github.com/cod-editor/cod/pull/905))
- Local `codctl` sends to Claude Code use the permission mode chosen in Cod Settings. Claude tabs return to **Working** after an approval is resolved. ([#901](https://github.com/cod-editor/cod/pull/901))
- **Check again** reloads Codex model and effort choices after a missing CLI is restored. ([#896](https://github.com/cod-editor/cod/pull/896))

## 0.1.17

Cod 0.1.17 keeps chat responsive with large attachments, clears stale sending indicators, and gives standalone and grouped questions the same controls. It also adds a recovery option when a damaged workspace database prevents startup.

For connected Linux workspaces, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.17/README.md#linux-workspace-host) and reconnect to get lower attachment traffic and free-text answers in every choice question.

### Chat

- Standalone and grouped questions use the same fields and **Submit** button. Every choice question accepts a free-text **Other** answer. ([#885](https://github.com/cod-editor/cod/pull/885))
- Sent messages clear **Sending** as soon as detached Codex confirms receipt. Paused messages show retry and cancel actions below the message, and late confirmations no longer keep the next message in the queue. ([#879](https://github.com/cod-editor/cod/pull/879), [#877](https://github.com/cod-editor/cod/pull/877))
- In Claude chats, **Working** and completed replies can show progress text that Claude sent before running a tool. ([#870](https://github.com/cod-editor/cod/pull/870))
- Type skill names directly in chat. Cod forwards `/skills` to the agent without opening a picker. ([#873](https://github.com/cod-editor/cod/pull/873))

### Reliability and performance

- Cod can preserve the files of a damaged workspace database in a recovery folder and start with a fresh workspace. ([#883](https://github.com/cod-editor/cod/pull/883))
- A failed workspace operation preserves live chat updates, including the queue, delivery confirmations, and attention state. ([#880](https://github.com/cod-editor/cod/pull/880))
- Load chat attachments on demand and reduce unnecessary writes when switching chats with large histories. ([#873](https://github.com/cod-editor/cod/pull/873), [#877](https://github.com/cod-editor/cod/pull/877))
- Reduce the macOS download and installed size by removing redundant diagram files and source maps. ([#868](https://github.com/cod-editor/cod/pull/868))

### Keyboard shortcuts

- Quick Terminal shows its current shortcut on hover and keyboard focus. Review file arrows explain their actions, and dialog buttons use plain labels. ([#868](https://github.com/cod-editor/cod/pull/868))

## 0.1.16

Cod 0.1.16 closes tabs more quickly in workspaces with large chat histories, makes agent activity easier to follow, and refreshes model choices when configuration changes.

For connected Linux workspaces, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.16/README.md#linux-workspace-host) and reconnect to get faster tab closing, the contextual model fallback, and Claude background-response tracking.

### Chat and model selection

- Claude shows **Working** while the main agent handles a finished background agent’s result. ([#860](https://github.com/cod-editor/cod/pull/860))
- **Working** shows explicit Codex progress and plan steps alongside commands. In **Shells**, expand a command to read its retained output. ([#860](https://github.com/cod-editor/cod/pull/860))
- Sending status appears beneath messages and question cards without shifting the transcript. A message shows its timestamp when the author changes, even within the same minute. ([#851](https://github.com/cod-editor/cod/pull/851))
- Local Claude Code model choices refresh when native gateway discovery is enabled. Cod shows available models from the saved gateway and preserves trusted project model defaults. ([#857](https://github.com/cod-editor/cod/pull/857))
- The Codex draft model picker refreshes when the account or configuration changes during discovery. Opening a new tab from a chat uses provider defaults when the source chat’s model is unavailable. ([#865](https://github.com/cod-editor/cod/pull/865))

### Workspace and controls

- Tabs close promptly in workspaces with large chat histories. The workspace close confirmation distinguishes open terminals from active agents and lists what will close or stop. ([#865](https://github.com/cod-editor/cod/pull/865))
- In Quick Terminal, Escape goes to the running program. The Quick Terminal shortcut still hides the terminal. ([#856](https://github.com/cod-editor/cod/pull/856))
- Choice menus align labels with regular menu items and mark the selected option on the right. ([#854](https://github.com/cod-editor/cod/pull/854))

## 0.1.15

Cod 0.1.15 adds numbered image galleries in chat, improves model and effort selection, and keeps internal agent replies out of the conversation. ([Image galleries](https://github.com/cod-editor/cod/pull/845), [Chat cleanup](https://github.com/cod-editor/cod/pull/842), [Claude model selection](https://github.com/cod-editor/cod/pull/847))

If you use connected Linux workspaces, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.15/README.md#linux-workspace-host) and reconnect to get the host-side Codex chat cleanup.

- Local Claude Code chats can show models advertised by a saved API gateway, keep an available selection when reopened, and show confirmed choices immediately in another tab opened with the same settings. ([#834](https://github.com/cod-editor/cod/issues/834))
- A new local Codex chat can show confirmed model and effort choices immediately when the same workspace configuration and account still apply. ([#834](https://github.com/cod-editor/cod/issues/834))
- New chat composers show model and effort choices when they are ready, and known choices open without waiting for a refresh. ([#834](https://github.com/cod-editor/cod/issues/834))
- Chat skips empty assistant replies so blank rows and standalone author labels do not interrupt the conversation. ([#838](https://github.com/cod-editor/cod/issues/838))
- Review and approve local Codex hooks from the chat tab. ([#837](https://github.com/cod-editor/cod/issues/837))
- Managed Codex chats keep native agent-to-agent callback narration out of the conversation feed while continuing to show intentional updates. ([#841](https://github.com/cod-editor/cod/issues/841))
- Sent images appear in numbered tiles above the message. Hover or focus an image reference for a preview, or open it to see the full image. ([#843](https://github.com/cod-editor/cod/issues/843))

## 0.1.14

Cod 0.1.14 gives agent chats grouped questions, clearer command history, and more predictable message delivery. ([Messenger](https://github.com/cod-editor/cod/pull/826), [Forms and dates](https://github.com/cod-editor/cod/pull/831), [Delivery](https://github.com/cod-editor/cod/pull/832))

If you use connected Linux workspaces, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.14/README.md#linux-workspace-host) and reconnect to use grouped questions and the new delivery behavior there.

### Chat

- An agent can ask several questions in one card. Switch between questions and submit the answers together from the last question. ([#825](https://github.com/cod-editor/cod/issues/825), [#827](https://github.com/cod-editor/cod/issues/827))
- Codex keeps ordinary chat messages in send order and checks delivery automatically when the native session can confirm it. ([#828](https://github.com/cod-editor/cod/issues/828))
- An answer to a finished Codex Messenger question can reach the same chat. Eligible saved answers can be sent from the original question card. ([#819](https://github.com/cod-editor/cod/issues/819))
- In Codex and Claude chats, click **Working** or a completed reply's author and time to see its command history. ([#821](https://github.com/cod-editor/cod/issues/821))
- Messages use consistent spacing and a divider for each day. Date labels are shorter for recent dates, and consecutive messages within the same minute share one visible timestamp. ([#823](https://github.com/cod-editor/cod/issues/823), [#829](https://github.com/cod-editor/cod/issues/829))
- Text fields use a shared outline style in chat, search, settings, and Review. ([#827](https://github.com/cod-editor/cod/issues/827))

### macOS updates

- Cod opens a fresh instance after an automatic update so the new version is ready to use. ([#817](https://github.com/cod-editor/cod/issues/817))

## 0.1.13

Cod restores chat and Linux workspace sessions more reliably, keeps more of the workspace usable when something goes offline, and opens the verified Mac installer in one step. ([Chat and Review](https://github.com/cod-editor/cod/pull/805), [Linux host readiness](https://github.com/cod-editor/cod/pull/804), [Workspace recovery](https://github.com/cod-editor/cod/pull/810), [Linux connection recovery](https://github.com/cod-editor/cod/pull/812))

If you use connected Linux workspaces, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.13/README.md#linux-workspace-host) and reconnect to get the host-side fixes.

### Chat and Review

- The chat composer clears and stays ready for the next draft when a sent message appears, even while Claude Code is confirming receipt. ([#782](https://github.com/cod-editor/cod/issues/782))
- Cod checks interrupted queued Codex messages against native history. A confirmed delivery keeps one message in the chat. Retry is available once Cod confirms the message was unsent. ([#783](https://github.com/cod-editor/cod/issues/783))
- Cod saves answers to detached Codex questions after the original request ends and shows when delivery could not be confirmed. ([#798](https://github.com/cod-editor/cod/issues/798))
- Cod keeps focus in the answer field when a connected Linux chat finishes opening. ([#815](https://github.com/cod-editor/cod/issues/815))
- Claude chats show the published reply once when the same turn also contains native response text. ([#792](https://github.com/cod-editor/cod/issues/792))
- Claude asks questions through Cod’s chat controls in managed sessions. ([#794](https://github.com/cod-editor/cod/issues/794))
- Codex and Claude chats no longer show background tool cards beneath messages. Current work, questions, approvals and send errors remain available. ([#779](https://github.com/cod-editor/cod/issues/779))
- Chat timestamps follow the Mac’s 12-hour or 24-hour clock setting, including in connected Linux workspaces. ([#777](https://github.com/cod-editor/cod/issues/777))
- Review explains how to comment on a diagram when selected Markdown includes one. ([#795](https://github.com/cod-editor/cod/issues/795))
- Claude Code integration previews show Cod’s hook changes and managed files without exposing unrelated settings or quoting malformed files. ([#787](https://github.com/cod-editor/cod/issues/787))

### Workspaces

- Linux workspace host updates wait for the restarted service to report the new build before reconnecting. ([#803](https://github.com/cod-editor/cod/issues/803))
- Linux workspace recovery explains SSH and host update errors, and reconnects in place when the host is ready. ([#789](https://github.com/cod-editor/cod/issues/789))
- Open file and Search workspace keep showing results from readable folders when part of the workspace is unavailable. ([#790](https://github.com/cod-editor/cod/issues/790))
- Terminal and Quick Terminal recover output after a temporary read failure. Use **Retry output** if automatic recovery cannot restore the display. ([#791](https://github.com/cod-editor/cod/issues/791))
- Tab menus show the **Close tab** shortcut only when it would close that tab. ([#766](https://github.com/cod-editor/cod/issues/766))

### macOS updates

- Mac updates open the verified installer directly when automatic installation is unavailable. ([#788](https://github.com/cod-editor/cod/issues/788))
- A leftover macOS update record no longer blocks later updates or shows the "Install Cod manually" dialog. ([#774](https://github.com/cod-editor/cod/issues/774))
- Quitting Cod during an update no longer leaves a Cod process running without a window. ([#775](https://github.com/cod-editor/cod/issues/775))

## 0.1.12

Claude chats use the settings and skills from your trusted projects, including in connected Linux workspaces. ([#762](https://github.com/cod-editor/cod/pull/762))

For connected Linux workspaces, [update the workspace host](https://github.com/cod-editor/cod/blob/v0.1.12/README.md#linux-workspace-host) and reconnect. Trust the project in Claude Code on the machine where the session runs to use its project settings.

- Claude chats load native project settings, skills, and hooks after you trust the project in Claude Code. ([#760](https://github.com/cod-editor/cod/issues/760))
- Run Claude Code skills from chat with their bare slash commands, such as `/project-check`. ([#763](https://github.com/cod-editor/cod/issues/763))
- Reopened Claude chats show the original skill invocation in the transcript and generated tab title. ([#764](https://github.com/cod-editor/cod/issues/764))

## 0.1.11

Cod keeps menus consistent beside browser tabs, finds login-shell tools in local macOS chats, and puts pinned workspaces first in Overview. ([#756](https://github.com/cod-editor/cod/pull/756), [#751](https://github.com/cod-editor/cod/pull/751))

### Chat

- Cod Messenger asks agents to work independently and send concise, consolidated messages when there is a useful outcome, a material change, or a decision that needs your attention. ([#740](https://github.com/cod-editor/cod/issues/740))
- `codctl conversation move` explains when to move or transfer a chat and reports the verified destination workspace and its folders. ([#753](https://github.com/cod-editor/cod/issues/753))

### Improvements

- Overview puts pinned workspaces first and orders each group by when you last switched to a workspace. Pin and unpin local and connected Linux workspaces from their Overview menu. ([#742](https://github.com/cod-editor/cod/issues/742))

  To pin a connected Linux workspace, update its workspace host and reconnect. [Linux host update instructions](https://github.com/cod-editor/cod/blob/v0.1.11/README.md#linux-workspace-host)

### Bug Fixes

- Cod tab menus keep the same appearance and keyboard shortcuts when a browser is open beside them. ([#755](https://github.com/cod-editor/cod/issues/755))
- Local macOS agent chats find commands installed on the login shell's PATH, including commands run by Claude Code. ([#757](https://github.com/cod-editor/cod/issues/757))
- Clicking outside command, agent, or shell history in a chat closes the popup without blocking the clicked control. ([#733](https://github.com/cod-editor/cod/issues/733))
- Failed shell commands stay out of the Codex message feed. Their output remains available in current call details while the agent is working. ([#734](https://github.com/cod-editor/cod/issues/734))
- Follow-ups accepted by a detached Codex session stay in the chat with their send time while Cod waits for the provider to echo them. ([#735](https://github.com/cod-editor/cod/issues/735))
- When saved Claude API authentication can’t be read on macOS, replace it in Settings. Cod keeps a private backup of the old encrypted record. ([#743](https://github.com/cod-editor/cod/issues/743))
- Local Codex chats show when the CLI is unavailable and let you check again after restoring it. Drafts remain available for retry. ([#747](https://github.com/cod-editor/cod/issues/747))
- **New chat** moves keyboard focus from the browser to the composer when a connected Linux workspace opens the chat. ([#745](https://github.com/cod-editor/cod/issues/745))

## 0.1.10

Cod brings more workspace actions to connected Linux hosts and can recover an unsent chat through a staged host update. The macOS download now includes a verified SHA-256 checksum.

### Linux workspaces

- Open blank browser tabs and use **Session info**, **Continue in CLI**, **Return to chat**, **Remove from workspace**, and same-host chat moves in connected Linux workspaces. ([#728](https://github.com/cod-editor/cod/issues/728), [#727](https://github.com/cod-editor/cod/issues/727))
- When a chat needs a newer host, Cod keeps your draft while you review the staged update, restart the idle host, and reconnect. ([#726](https://github.com/cod-editor/cod/issues/726))

  To stage an update, build the updated source and rerun the installer on Linux. In the connected chat, choose **Review host update**, then **Restart host and reconnect** when the host is idle. Profiles that still use legacy JSON need a backed-up one-time conversion before staging. [Linux workspace host instructions](https://github.com/cod-editor/cod/blob/v0.1.10/README.md#linux-workspace-host)

### macOS downloads

- Stable and preview releases include a verified SHA-256 checksum alongside the disk image. ([#724](https://github.com/cod-editor/cod/issues/724))

## 0.1.9

Cod updates reopen from Applications and keep saved Claude API authentication available without recurring Keychain prompts.

### Bug Fixes

- macOS updates now reopen from the stable Applications path, so Keychain access and managed agent hooks no longer reset across launches. ([#713](https://github.com/cod-editor/cod/issues/713))
- On macOS, Cod now identifies temporary app locations before they cause recurring Keychain prompts or install a managed agent hook that breaks on the next launch. The recovery message directs you to install Cod in Applications first. ([#713](https://github.com/cod-editor/cod/issues/713))
- On macOS, saved Claude API authentication uses a private local key that survives Cod updates without Keychain prompts. Back up `claude-api.key` together with `claude-api.enc`; Cod refuses to replace a missing or changed key. ([#719](https://github.com/cod-editor/cod/issues/719))

## 0.1.8

Codex chats recover managed messaging without losing a saved draft when an open native thread has outdated hook setup.

### Bug Fixes

- Codex chats recover automatically when an already-open native thread has an outdated messaging Stop hook snapshot. The saved draft and attachments stay in the composer, and retry sends the message once without restarting Cod. ([#709](https://github.com/cod-editor/cod/issues/709))

## 0.1.7

Cod exits cleanly after closing its window, while chat and update workflows keep their saved state and provider choices.

### Chat

- New Codex and Claude Code turns show the messages the agent sends through Cod. Existing chat history and drafts remain available. On a connected Linux workspace, update the host and complete the native Codex setup before sending new messages. ([#700](https://github.com/cod-editor/cod/issues/700))
- Kimi chats remain available as saved history. Continue in Kimi's native CLI to send a new message. ([#700](https://github.com/cod-editor/cod/issues/700))

### Bug Fixes

- Quitting Cod on macOS no longer waits on the background release check's Node DNS worker after the window closes. ([#705](https://github.com/cod-editor/cod/pull/705))
- **Install & restart** stages eligible macOS updates. If automatic preparation fails, Cod explains why and shows when to quit before replacing the app manually. ([#689](https://github.com/cod-editor/cod/issues/689))
- Follow-ups sent while a recovered Codex chat is busy appear in the conversation with their original send times. Pending delivery stays with the messages when you reopen Cod. ([#691](https://github.com/cod-editor/cod/issues/691))
- Current commands appear once above the composer. Assistant replies show their recorded time above the message, including after reopening the chat. ([#690](https://github.com/cod-editor/cod/issues/690))
- Codex and Claude chats hide routine call disclosures in the conversation. The row above the composer shows a short command or activity name while the turn is running. ([#695](https://github.com/cod-editor/cod/issues/695))
- Switching between Codex and Claude Code in an unsent chat keeps each provider’s model and effort choices with the draft. ([#697](https://github.com/cod-editor/cod/issues/697))
- Provider, model, and effort pickers use the same Cod menu when a browser is open beside the chat. ([#699](https://github.com/cod-editor/cod/issues/699))

## 0.1.6

Chat with Codex and Claude Code while they work, review changes side by side, and open more of your files and tools in connected Linux workspaces.

### Features

#### Chat

- In supported Codex and Claude Code chats, outgoing messages appear immediately in the conversation with timestamps, even while the agent is working. Agents can send Markdown, images, and questions you can answer in place. The row above the composer shows current work and background activity. ([#223](https://github.com/cod-editor/cod/issues/223))
- Follow-up recovery stays with the outgoing message in the chat. Cod preserves the message and its timestamp while it checks delivery or offers a retry. ([#683](https://github.com/cod-editor/cod/pull/683))

  **Codex setup.** Review the Cod integration and approve its Stop hook in Codex. A fresh Linux Codex profile uses ordinary chat until you set up the integration on the host. Kimi Messenger support is deferred. ([#681](https://github.com/cod-editor/cod/pull/681), [#677](https://github.com/cod-editor/cod/pull/677), [#657](https://github.com/cod-editor/cod/issues/657))

#### Editor and Review

- Switch between Inline and Split in Git Review. The Review tree can show changed files or the full snapshot, highlights folders with changes, and lets you jump between changed files. ([#611](https://github.com/cod-editor/cod/pull/611))
- Comment on an exact selection on either side of a diff and edit drafts in place. Review shows feedback delivery status beside its controls. ([#611](https://github.com/cod-editor/cod/pull/611), [#592](https://github.com/cod-editor/cod/pull/592))
- Agents can close a specific Review with `codctl review close --id ID`. An unfinished comment or pending feedback keeps the Review open. ([#641](https://github.com/cod-editor/cod/pull/641))
- **Editor → Wrap long lines** applies to the file editor, repository diffs, and Review, including Inline and Split. Wrapping fits the pane without changing the file, line numbers, or comment anchors. ([#682](https://github.com/cod-editor/cod/pull/682))
- Copy or cut the current line when there is no selection. ([#587](https://github.com/cod-editor/cod/pull/587))
- Markdown Preview and Review display images referenced relative to the document. ([#584](https://github.com/cod-editor/cod/pull/584))
- Remove a review from Overview with the existing remove shortcut, even when its tab is closed. Review history remains available in **Show closed**. ([#590](https://github.com/cod-editor/cod/pull/590))

#### Workspace

- Rename a chat directly from its tab. Chat tab icons show the same attention states as Overview. ([#607](https://github.com/cod-editor/cod/pull/607), [#576](https://github.com/cod-editor/cod/pull/576))
- Close and reopen connected Linux workspaces in Overview. Cod shows the connection result and keeps the local composer in place when the host has no open workspace. ([#609](https://github.com/cod-editor/cod/pull/609), [#676](https://github.com/cod-editor/cod/pull/676))
- Open Markdown Preview, Git Diff, and agent web pages in connected Linux workspaces. HTML artifacts open in browser tabs, and a paired workspace can return a bound form response to its originating chat. ([#615](https://github.com/cod-editor/cod/pull/615), [#613](https://github.com/cod-editor/cod/pull/613), [#621](https://github.com/cod-editor/cod/pull/621))
- Run Claude Code on a connected Linux host. Paired workspaces support Messenger questions, answers, and images with installed Claude Code or a configured Codex integration. ([#616](https://github.com/cod-editor/cod/pull/616), [#669](https://github.com/cod-editor/cod/pull/669), [#677](https://github.com/cod-editor/cod/pull/677))
- Cod opens the release notes on the first launch of each installed version. They are available offline. ([#594](https://github.com/cod-editor/cod/pull/594))

### Bug Fixes

- Review Find keeps keyboard focus while highlighting matches, and Review shortcuts work as Overview regains focus. ([#662](https://github.com/cod-editor/cod/pull/662), [#596](https://github.com/cod-editor/cod/pull/596))
- Tab and workspace selection can proceed while pending chat drafts save. ([#663](https://github.com/cod-editor/cod/pull/663))
- Local macOS terminals, including Quick Terminal, use the login shell's PATH. ([#605](https://github.com/cod-editor/cod/pull/605))
- When Cod cannot read a saved Claude Code API key, it explains how to recover access to the macOS Keychain. ([#672](https://github.com/cod-editor/cod/pull/672))
- Dismiss Settings by clicking outside the dialog. ([#599](https://github.com/cod-editor/cod/pull/599))
- Follow links from rendered Markdown Preview and Review. Relative links resolve from the document's folder. ([#588](https://github.com/cod-editor/cod/pull/588))
- Opening or refreshing an agent page in another workspace preserves the workspace and keyboard focus you are using. ([#582](https://github.com/cod-editor/cod/pull/582))
- Keyboard focus returns to the editor after reloading a changed file and stays on a registered page when you click it. ([#561](https://github.com/cod-editor/cod/pull/561), [#564](https://github.com/cod-editor/cod/pull/564))
- The new-tab menu stays consistent over live browser pages. Ordinary website copy buttons work without a permission prompt. ([#580](https://github.com/cod-editor/cod/pull/580), [#579](https://github.com/cod-editor/cod/pull/579))
- Agent page responses stay with their originating chat while it is busy. ([#578](https://github.com/cod-editor/cod/pull/578))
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
