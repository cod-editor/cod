# Cod

An overbloated mix of code editor, terminal, browser and coding agents. So, a tiny subset of VS Code, essentially.

## Install on macOS

Download the Apple Silicon disk image from [Releases](https://github.com/cod-editor/cod/releases). To verify it, compare the downloaded file’s SHA-256 checksum with the one GitHub displays beside the DMG. Open the disk image and drag Cod to Applications.

Cod uses an ad-hoc signature and has no Apple notarization. If macOS blocks the first launch after you verify the download, follow [Apple's instructions for opening a trusted app](https://support.apple.com/en-us/102445#openanyway).

When Cod offers **Install & restart**, it verifies the disk image, quits normally and replaces the app in Applications. If macOS blocks the updated app, use the Privacy & Security approval described above. Cod keeps the previous app until the new version reaches its workspace.

If Cod offers **Open installer**, quit Cod and drag the verified update to Applications. Cod removes its managed disk image after the installed version starts. Workspaces and settings are stored separately.

## Run from source

See the [design guide and interactive gallery](docs/design/README.md) for UI changes.

Use Node.js 24+ and npm. Install and authenticate in your chosen provider’s own CLI.

```sh
npm ci --ignore-scripts
node node_modules/electron/install.js
npm run prepare:bitwarden
npm start
```

Bitwarden setup is optional. Linux needs Electron's system libraries and a graphical session.

## Use

- **Overview** in the title bar finds workspaces and tabs. The pane's **+** opens files, browser tabs, chats or terminals.
- **Commands** finds actions such as Quick Terminal, Settings and Keyboard shortcuts. Enter sends a chat message. Shift+Enter adds a newline.
- Enable **Run new sessions detached** in Settings to keep eligible local agents running when you quit. A connected Linux workspace continues running on its host.
- Choose **Add Linux host** in Commands and enter an existing SSH alias. Pick a workspace in **Overview** when you want to switch. See [Linux workspace host](#linux-workspace-host) for installation and updates.
- Browser **Home** shows pinned sites. When Google is selected, Cod can send plain search text as you type to fetch suggestions. Inferred HTTPS can offer a one-time **Open over HTTP** choice.
- While Cod runs, use `npm run codctl -- --help` for automation.

[Working on Cod](AGENTS.md) · [GPL-3.0-or-later](LICENSE)

### Choose an agent workflow

Open **Commands → Manage agent integration...** from a Codex or Claude Code chat. Check the machine, provider and profile before you preview changes. For a Linux chat, pair the desktop with the host that runs the session. A change to that profile applies to all its chats on that machine.

- **Cod workflow** uses the bundled hooks and Messenger. The [bundled plugin](plugins/cod/messenger.ts) supplies reply guidance and can request one reminder when the latest input has no final reply. Review the installation and any trust prompts in the provider. Dismissing a setup offer with **Not now** leaves this choice unchanged.
- **Provider only** uses native replies. You can use your provider’s own approved hooks and plugins or run without them. Your Stop hook can ask the agent to continue without a competing reminder from Cod. Preview the Cod registrations that will be removed, then confirm **Use provider only**. Cod keeps unrelated hooks, settings, trust entries and native history.

Finish active work and resolve pending deliveries before switching. If Claude settings are linked, review the destination first. Cod backs up files it changes and rejects a stale preview. If a change was interrupted, reopen the dialog and review the current profile before applying it again.

New chats use your selection immediately. An existing chat keeps its native ID and starts using the new workflow when its idle controller restarts. A running controller can still use the previous instructions, even for its first message. Earlier instructions can remain in native history. Start a new chat for a clean context. To switch back, choose **Cod workflow**, preview the proposed changes and confirm **Restore Cod workflow**.

### Chat icon scripts

Run a script yourself or from a hook you trust. Cod does not discover or launch custom scripts. The [bundled plugin](plugins/cod/attention.ts) chooses colors when installed. Switching to **Provider only** immediately makes unassigned chat icons neutral, even while an existing controller finishes using the previous workflow. A script can set a six-digit RGB color or clear it in either workflow. This affects the chat tab and Overview. Approval controls, error messages and existing `report-status` calls continue to work independently.

Read the current facts on the machine that owns the chat. The commands below use the environment provided to hooks. From a checkout, use `npm run --silent codctl --` and supply the chat ID explicitly.

```sh
cod_chat() { ELECTRON_RUN_AS_NODE=1 "$COD_NODE_PATH" "$COD_CLI_PATH" conversation "$@"; }
id="$COD_CONVERSATION_ID"
cod_chat events --id "$id"
cod_chat icon --id "$id" --color '#ff8800'
cod_chat icon --id "$id"
cod_chat icon --id "$id" --clear true
```

For orange during approval, read `events` and set orange when `pendingApprovals` is positive. Clear when it reaches zero. Pass `--if-revision "$revision"` on each write using the returned revision. If it changed, read again before deciding. The snapshot includes activity and completion facts without messages, permission arguments or authority to answer.

An independent script can wait for one changed snapshot with `cod_chat events --id "$id" --after "$revision" --timeout-ms 30000`. Timeout exits 2. Keep waits outside synchronous provider hooks. After a disconnect, read the current snapshot again. A set or clear takes priority until the owner restarts or the chat is replaced. Colors are held in memory. Reapply custom choices after restart.

### Claude Code authentication

Before sending a message, configure Claude Code on each machine where you use it and verify the intended account there. Sign in with the Claude Code CLI or use the `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN` pair exported by that account’s login shell.

If you previously saved a Claude API URL and token in Cod, the old encrypted files stay untouched. Cod no longer reads or migrates those credentials. The permission mode in Settings remains separate from authentication.

### Linux workspace host

Use the Cod checkout on Linux with Node.js 24 and a persistent systemd user manager. Run these commands from that checkout:

```sh
npm ci
npm run build
node scripts/install-workspace-host.mjs
```

Install and authenticate Codex or Claude Code in the Linux account running the host. Cod does not copy desktop credentials to Linux. See [Claude Code authentication](#claude-code-authentication).

Adding a host leaves the current workspace open. Use **Manage Linux host** to change the saved connection. For private reviews and approvals, expand **Connection options** and choose the public key authorized by the host.

After a temporary outage, Cod keeps known workspace names in Overview and retries the connection in the background. Select a workspace to reconnect and open it. **Disconnect Linux host** stops automatic reconnection across restarts. Use **Reconnect to Linux host** to connect again.

From the desktop CLI, `workspace connect --alias HOST` and `workspace reconnect` leave the current workspace selected. The returned `workspaceId` identifies the host’s active workspace, or is `null` on an empty host. Use `workspace prepare --location linux --name NAME` to prepare a task there in the background. Add `--focus true` to open it on the desktop. Agents can switch workspaces only from the active chat. When moving a chat with `workspace prepare --conversation ID` or `conversation move`, Cod follows it only if you are still viewing it.

To update, build and run the same installer from the updated source. If a service is already running, the installer stages the build. In the connected Cod chat, select **Review host update**, then **Restart host and reconnect** when the host is idle. Avoid starting work from another client during restart. If the chat is already compatible and an update was staged, run `~/.local/bin/cod-workspace-host status`, then `~/.local/bin/cod-workspace-host activate BUILD` with the staged build reported by status. Reconnect in Cod after activation.

Profiles that still use legacy JSON need a backed-up one-time conversion before staging a new host build. Installation stops before switching the running service for these profiles.
