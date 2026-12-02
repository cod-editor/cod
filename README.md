# Cod

An overbloated mix of code editor, terminal, browser and coding agents. So, a tiny subset of VS Code, essentially.

## Install on macOS

Download the Apple Silicon disk image from [Releases](https://github.com/cod-editor/cod/releases). To verify it, compare the downloaded file’s SHA-256 checksum with the one GitHub displays beside the DMG. Open the disk image and drag Cod to Applications.

Cod uses an ad-hoc signature and has no Apple notarization. If macOS blocks the first launch after you verify the download, follow [Apple's instructions for opening a trusted app](https://support.apple.com/en-us/102445#openanyway).

When Cod offers **Install & restart**, it verifies the disk image, quits normally and replaces the app in Applications. If macOS blocks the updated app, use the Privacy & Security approval described above. Cod keeps the previous app until the new version reaches its workspace.

If Cod offers **Open installer**, quit Cod and drag the verified update to Applications. Cod removes its managed disk image after the installed version starts. Workspaces and settings are stored separately.

## Run from source

Use Node.js 24+ and npm. Install and authenticate in your chosen provider’s own CLI. Claude Code chats run locally in the foreground.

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
- For Linux workspaces, install dependencies on the Linux host, then run `npm run build` and `node scripts/install-workspace-host.mjs`. Use **Connect to Linux workspace** with an existing SSH alias. The installer needs a persistent systemd user manager. Install and authenticate the provider (Codex or Claude Code) in the Linux account running the host. A Claude API token configured on the desktop stays on the desktop.
- Browser **Home** shows pinned sites. When Google is selected, Cod can send plain search text as you type to fetch suggestions. Inferred HTTPS can offer a one-time **Open over HTTP** choice.
- While Cod runs, use `npm run codctl -- --help` for automation.

[Working on Cod](AGENTS.md) · [GPL-3.0-or-later](LICENSE)
