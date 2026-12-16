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
- Use **Connect to Linux workspace** with an existing SSH alias. See [Linux workspace host](#linux-workspace-host) for installation and updates.
- Browser **Home** shows pinned sites. When Google is selected, Cod can send plain search text as you type to fetch suggestions. Inferred HTTPS can offer a one-time **Open over HTTP** choice.
- While Cod runs, use `npm run codctl -- --help` for automation.

[Working on Cod](AGENTS.md) · [GPL-3.0-or-later](LICENSE)

### Choose an agent workflow

Open **Commands → Manage agent integration...** from a Codex or Claude Code chat. Check the machine, provider and profile before you preview changes. For a Linux chat, pair the desktop with the host that runs the session. A change to that profile applies to all its chats on that machine.

- **Cod workflow** uses the bundled hooks and Messenger. Review the installation and any trust prompts in the provider. Dismissing a setup offer with **Not now** leaves this choice unchanged.
- **Provider only** uses native replies. You can use your provider’s own approved hooks and plugins or run without them. Preview the Cod registrations that will be removed, then confirm **Use provider only**. Cod keeps unrelated hooks, settings, trust entries and native history.

Finish active work and resolve pending deliveries before switching. If Claude settings are linked, review the destination first. Cod backs up files it changes and rejects a stale preview. If a change was interrupted, reopen the dialog and review the current profile before applying it again.

New chats use your selection. Existing chats keep their native ID and pick it up the next time their idle controller starts. Earlier instructions can remain in native history. Start a new chat for a clean context. To switch back, choose **Cod workflow**, preview the proposed changes and confirm **Restore Cod workflow**.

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

To update, build and run the same installer from the updated source. If a service is already running, the installer stages the build. In the connected Cod chat, select **Review host update**, then **Restart host and reconnect** when the host is idle. Avoid starting work from another client during restart. If the chat is already compatible and an update was staged, run `~/.local/bin/cod-workspace-host status`, then `~/.local/bin/cod-workspace-host activate BUILD` with the staged build reported by status. Reconnect in Cod after activation.

Profiles that still use legacy JSON need a backed-up one-time conversion before staging a new host build. Installation stops before switching the running service for these profiles.
