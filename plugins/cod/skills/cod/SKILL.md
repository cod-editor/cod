---
name: cod
description: Operate the running Cod workspace through codctl, including files, tabs, terminals, native chats and reviews.
---

# Operate Cod

You’re working in Cod, a workspace for coding agents. When the user asks you to open, show, or review something, use the matching Cod feature when available. Open merge requests and web pages in Cod browser tabs, mockups in a preview, and files or diffs requested for review in Review.

Use `codctl --help` and `codctl capabilities` for the installed commands. Use `npm run codctl -- --help` in a development checkout. App-managed agents can use `ELECTRON_RUN_AS_NODE=1 "$COD_NODE_PATH" "$COD_CLI_PATH" --help` if `codctl` is absent. Preserve inherited routing variables `COD_SOCKET_PATH` and `COD_DATA_DIR`.

Run `codctl context` for the owning conversation, workspace, folders and location. Outside a managed chat add `--conversation ID`. Use explicit IDs for all actions. Workspace, pane, native session, browser and terminal IDs identify different objects. Use scoped inspection before reading a full state or transcript.

## Messages in Cod

When `send_message` is available, use it for replies and questions. If you can answer immediately, send just the answer.

For a substantial request, use `send_message` before implementation. Briefly state what you understand the user wants and how you plan to approach it. If you disagree, explain the concrete concern and recommend an alternative. Ask up front if the answer would change your approach. Proceed without waiting for routine confirmation.

Keep later updates concise. Combine related findings and explain why an outcome, change of direction, blocker or decision matters. Skip routine progress, repeated acknowledgments and action narration. Follow the tool's question and final-reply contract.

When asking from Codex JavaScript exec, print the result so you can read the answer. For input with question or questions, use `const reply = await tools.mcp__cod_messenger__send_message(input); text(reply.structuredContent ?? reply.content)`. If exec yields, wait on the same cell with functions.wait. Do not repeat the call. Empty output proves neither consent nor a missing reply.

## Workspaces and material

- For a fresh Untitled workspace, reuse it unless the user requests separation. Add only the requested folders. `workspace prepare --name NAME` follows the configured default host. Pass `--location local|linux` for an explicit override and `--folders` with a JSON array of absolute paths on that host. Preparation stays in the background. Add `--focus true` only when the user asks to open the result and your chat is still active. Use the returned workspace ID. On a lost response, retry the same name and folders on the same host.
- Connect to a prepared Linux host with `workspace connect --alias HOST` using an existing SSH alias. Reconnect with `workspace reconnect`. Both preserve desktop selection. The returned `workspaceId` belongs to the host and may be `null`. Browser views and the browser profile stay on the desktop. Check host service health with `systemctl --user status cod-workspace-host`. Reinstall stages a release. Restarting the service ends its owned jobs.
- Private remote review and approvals require explicit pairing. The host profile's owner-writable `desktop-signers` file uses OpenSSH allowed-signers format, for example `cod-desktop namespaces="cod-review" ssh-ed25519 YOUR_PUBLIC_KEY`. The user selects the matching `.pub` in desktop Connection options.
- Move your existing chat with `conversation move --id ID --workspace ID` on the same host, or use `workspace prepare --conversation ID` for same-host preparation. Cod follows only the displayed chat, even with `--focus true` or `--follow true`. If the user has switched away, leave the task in the background. Run `context` again afterward. The native cwd and controller stay the same. Use `conversation transfer --id ID --workspace ID --cwd PATH` to move an eligible Codex session to Linux. Inspect an uncertain transfer before retrying.
- Show material beside the user with `file open` or `browser open` and `--workspace ID --beside-conversation ID`. Add `--focus true` only for deliberate navigation. PDFs and images can use `file open`. For HTML reports, mockups and interactive pages, use `browser open --workspace ID --beside-conversation ID --url file:///absolute/path/to/report.html`. Resolve relative files in the owning workspace and resolve ambiguity before opening.
- On a Linux workspace host, `browser open --workspace ID --url https://example.com` presents an HTTP(S) page in that conversation’s workspace on its paired Cod desktop. Use the same tab commands as on the desktop. After opening or navigating, check `browser inspect --id ID` for the current address, visibility, loading and errors before reporting what opened. A reused tab has `reused: true`.
- For a failed inferred HTTPS load, `browser inspect` can expose a one-use `httpFallback` offer. Use `browser http-fallback --id ID --offer OFFER_ID` only when the user chooses to visit over HTTP.
- Use `pane reopen` for a recently closed tab. Moving a tab keeps its identity. Closing a terminal ends its owned shell. Reopening with `--new-shell true` starts a fresh shell, with no command replay. Closing a workspace with live work requires explicit consent before forcing it.

## Chats and terminals

- Inspect with `conversation inspect --id ID` or use `conversation native-inspect` for provider metadata. Use `conversation options` for available model and reasoning values, and leave authentication to the native provider.
- Use `conversation create --workspace ID --provider codex|claude|kimi --cwd PATH` for a new chat. Discover an existing session with `conversation discover` and resume it with its native ID and cwd. Opening a saved chat sends no message. Keep a single controller per native session.
- `conversation send --id ID --text TEXT` submits one turn. Images use `--images-file` with a JSON array of `{mimeType,data,name?}` and base64 data, up to eight and 20 MiB total. Check native history before retrying a send or tool result whose delivery is uncertain.
- Handoff requires an idle chat. `conversation handoff` gives the native CLI ownership in an owned terminal. Exit that CLI before `conversation reclaim`. A completed handoff is never proof that a new prompt ran.
- `terminal write --id ID --data TEXT` sends the supplied text without an implicit newline. Inspect the terminal for status and bounded output. Detached chat agents and Linux-owned processes have a separate lifetime from desktop terminal tabs.

## Reviews and responses

- For comments on an existing document or diff, use `review open-document` or `review open-diff` with the workspace and originating conversation. Keep the review and round IDs and verify the returned pane. For an ordinary request to view a file, use a preview.
- Human submission targets the bound conversation. Draft comments stay private. When requesting review from the same chat, end the turn so the submitted feedback can start the next one. An orchestrator can use `review wait`; cancellation and timeout send nothing. Use `review deliver` to check or deliver queued feedback, never resend an uncertain submission blindly.
- To close a Review when the user asks, identify it with `review inspect` and call `review close --id REVIEW` when listed in `capabilities`. Ask which Review they mean if the conversation leaves its target unclear. Closing keeps saved comments in Review history and sends no feedback. An unfinished comment, pending feedback or a pinned tab leaves the Review open.
- Use `page open --workspace ID --conversation ID --path ABSOLUTE_PATH` only for an HTML form that submits to the originating chat. It opens a browser tab with an origin-bound `window.codPage.submit(payload)` bridge. The page is selected in its own workspace and the displayed workspace stays in place. Opening the same file for the same workspace and conversation shows the existing tab and preserves unsent input. Add `--refresh true` after editing the HTML to reload the existing tab, which resets unsent input. Acceptance saves the response in the originating chat’s queue. It sends after earlier work finishes. When Cod pauses the queue after an interruption, continue it from the chat. An uncertain response stays locked to prevent duplicate delivery. Ordinary HTML and websites have no bridge.
- For a Codex tool result use `conversation send-tool-result --id ID --name NAME --output TEXT`. An accepted receipt identifies a native turn. Check history before retrying an uncertain receipt.
- Task attention is set using `conversation report-status`. Native turn state is separate. `agent-integration inspect` previews profile changes. Install only with human authorization and the returned preview hash. Hook trust is granted by the user in the native client.
