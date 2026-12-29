import { test, expect } from "@playwright/test";
import { ChatApp, interactiveProviders } from "./helpers/chat-fixture/harness";
import { modifier, tabTo } from "./helpers/workspace-app";
import { readFile, access, writeFile } from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:http";
import type { AppState } from "../../src/types";
test.setTimeout(90_000);

let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.start();
});
test.afterEach(async () => {
  await shell?.cleanup();
});

test("New task stays a compact bottom-composer chat at normal and wide window sizes", async ({}, info) => {
  await expect(
    shell.page.getByRole("textbox", { name: "Message", exact: true }),
  ).toBeVisible();
  expect(
    (await shell.state()).workspaces.some(
      (workspace) => workspace.name === "Untitled",
    ),
  ).toBe(true);
  const name = "A workspace with a thirty-two-plus character title";
  const workspace = await shell.create(name);
  const view = shell.pane((await shell.workspace(workspace)).activePaneId);
  const composer = view.getByRole("textbox", { name: "Message", exact: true });
  await expect(composer).toBeVisible();
  await expect(
    view.getByRole("button", { name: "Provider", exact: true }),
  ).toBeVisible();
  await expect(
    view.getByRole("button", { name: "Send", exact: true }),
  ).toHaveCount(0);
  for (const width of [1280, 1920]) {
    await shell.app!.evaluate(({ BrowserWindow }, width) => {
      BrowserWindow.getAllWindows()[0].setSize(width, 900);
    }, width);
    await expect
      .poll(async () => (await composer.boundingBox())?.y ?? 0)
      .toBeGreaterThan(600);
    await expect(shell.page.locator(".app-notices")).toBeHidden();
    const header = shell.page.locator(".app-header");
    const selector = header.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    const selectorBox = (await selector.boundingBox())!;
    const headerBox = (await header.boundingBox())!;
    expect(
      Math.abs(selectorBox.x + selectorBox.width / 2 - headerBox.width / 2),
    ).toBeLessThan(2);
    const leftControls = (await header
      .locator("#visibility-controls")
      .boundingBox())!;
    const rightControls = (await header
      .locator("#pane-visibility")
      .boundingBox())!;
    expect(leftControls.x + leftControls.width).toBeLessThanOrEqual(
      selectorBox.x,
    );
    expect(rightControls.x).toBeGreaterThanOrEqual(
      selectorBox.x + selectorBox.width,
    );
    const box = await composer.boundingBox();
    expect(box!.width).toBeLessThanOrEqual(1120);
    expect(box!.width).toBeGreaterThan(450);
    await shell.page.screenshot({
      path: info.outputPath(`empty-chat-${width}.png`),
    });
  }
  await shell.cli("settings", "update", "--values", '{"ui.fontSize":32}');
  const header = shell.page.locator(".app-header");
  const selector = header.getByRole("button", {
    name: "Overview",
    exact: true,
  });
  const title = selector.locator("#workspace-name");
  await expect(title).toHaveCSS("font-size", "32px");
  await expect(selector).toHaveAccessibleDescription(name);
  for (const width of [1280, 800]) {
    await shell.app!.evaluate(({ BrowserWindow }, width) => {
      BrowserWindow.getAllWindows()[0].setSize(width, 700);
    }, width);
    await expect
      .poll(() =>
        title.evaluate((element) => {
          const title = element.getBoundingClientRect();
          const button = element.closest("button")!.getBoundingClientRect();
          const header = element.closest("header")!.getBoundingClientRect();
          return (
            title.top >= button.top &&
            title.bottom <= button.bottom &&
            button.top >= header.top &&
            button.bottom <= header.bottom
          );
        }),
      )
      .toBe(true);
    await shell.page.screenshot({
      path: info.outputPath(`workspace-title-32px-${width}.png`),
    });
  }
  await composer.fill("Keep this unsent task description");
  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue("Keep this unsent task description\n");
  expect(
    (await shell.cli<{ conversations: unknown[] }>("state")).conversations,
  ).toHaveLength(0);
  await shell.create("Another task");
  await shell.cli("workspace", "focus", "--id", workspace);
  await expect(composer).toHaveValue("Keep this unsent task description\n");
  await shell.stop();
  await shell.start();
  await expect(
    shell
      .pane((await shell.workspace(workspace)).activePaneId)
      .getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Keep this unsent task description\n");
});

test("Background workspace creation preserves chat, keyboard focus and unsent draft", async ({}, info) => {
  const workspace = await shell.create("Foreground task");
  const paneId = (await shell.workspace(workspace)).activePaneId;
  const composer = shell
    .pane(paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Do not move my caret");
  await composer.press("ArrowLeft");
  const selection = await composer.evaluate(
    (node) => (node as HTMLTextAreaElement).selectionStart,
  );
  const background = await shell.cli<{ id: string }>(
    "workspace",
    "create",
    "--name",
    "Agent-created background task",
  );
  expect(background.id).not.toBe(workspace);
  expect((await shell.state()).activeWorkspaceId).toBe(workspace);
  await expect(composer).toBeFocused();
  expect(
    await composer.evaluate(
      (node) => (node as HTMLTextAreaElement).selectionStart,
    ),
  ).toBe(selection);
  await shell.page.keyboard.press(`${modifier}+Shift+P`);
  await expect(shell.page.getByRole("dialog")).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(composer).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("background-context-preserved.png"),
  });
});

test("Closing views preserves conversation ownership and file drafts; busy workspace closure is rejected atomically", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Lifecycle task");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "[hold] keep ownership through view changes");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  const rejected = await shell.raw("workspace", "close", "--id", workspace);
  expect(rejected.code).not.toBe(0);
  expect(
    (await shell.state()).workspaces.some((item) => item.id === workspace),
  ).toBe(true);
  expect((await shell.inspect(chat.id)).status).toBe("working");
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    chat.paneId,
  );
  expect((await shell.inspect(chat.id)).status).toBe("working");
  const reopened = await shell.cli<{ paneId: string }>(
    "pane",
    "reopen",
    "--workspace",
    workspace,
  );
  expect(reopened.paneId).toBe(chat.paneId);
  await expect(
    shell
      .pane(chat.paneId)
      .getByRole("region", { name: "Conversation transcript", exact: true }),
  ).toContainText("keep ownership");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const file = await shell.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    shell.file,
  );
  const editor = shell
    .pane(file.paneId)
    .getByRole("textbox", { name: "File contents", exact: true });
  await editor.fill("# Unsaved lifecycle draft\n");
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    file.paneId,
  );
  const restoredFile = await shell.cli<{ paneId: string }>(
    "pane",
    "reopen",
    "--workspace",
    workspace,
  );
  expect(restoredFile.paneId).toBe(file.paneId);
  await expect(editor).toHaveValue("# Unsaved lifecycle draft\n");
  expect(await shell.contents()).not.toContain("Unsaved lifecycle draft");
  await shell.page.screenshot({
    path: info.outputPath("restored-draft-and-conversation.png"),
  });
  await shell.cli("workspace", "close", "--id", workspace);
  expect(
    (await shell.state()).workspaces.some((item) => item.id === workspace),
  ).toBe(false);
  await shell.stop();
  await shell.start();
  await shell.cli("workspace", "reopen", "--id", workspace);
  await expect(
    shell
      .pane(file.paneId)
      .getByRole("textbox", { name: "File contents", exact: true }),
  ).toHaveValue("# Unsaved lifecycle draft\n");
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  const records = await shell.records();
  expect(
    records.filter((record) => record.message?.method === "turn/start"),
  ).toHaveLength(1);
});

test("Reopening a closed terminal requires explicit fresh-shell intent and never replays commands", async () => {
  const workspace = await shell.create("Terminal lifecycle");
  const terminal = await shell.cli<{ id: string; paneId: string }>(
    "terminal",
    "open",
    "--workspace",
    workspace,
    "--cwd",
    shell.folders[0],
  );
  await shell.cli(
    "terminal",
    "write",
    "--id",
    terminal.id,
    "--data",
    "echo INVENTED_TERMINAL_MARKER\n",
  );
  await expect
    .poll(async () =>
      JSON.stringify(
        await shell.cli("terminal", "inspect", "--id", terminal.id),
      ),
    )
    .toContain("INVENTED_TERMINAL_MARKER");
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    terminal.paneId,
  );
  expect(
    (await shell.raw("pane", "reopen", "--workspace", workspace)).code,
  ).not.toBe(0);
  const reopened = await shell.cli<{ paneId: string }>(
    "pane",
    "reopen",
    "--workspace",
    workspace,
    "--new-shell",
    "true",
  );
  expect(reopened.paneId).not.toBe(terminal.paneId);
  const state = await shell.cli<{
    terminals: Array<{ id: string; paneId: string; output: string }>;
  }>("state");
  const fresh = state.terminals.find(
    (item) => item.paneId === reopened.paneId,
  )!;
  expect(fresh.id).not.toBe(terminal.id);
  expect(
    JSON.stringify(await shell.cli("terminal", "inspect", "--id", fresh.id)),
  ).not.toContain("INVENTED_TERMINAL_MARKER");
});

for (const provider of ["codex", "kimi"] as const) {
  test(`${provider} native CLI handoff has one controller and explicit reclaim without inference`, async () => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`${provider} handoff task`);
    const chat =
      provider === "kimi"
        ? await shell.reopenRecordedKimi(workspace, ["handoff baseline"])
        : await shell.newChat(workspace, provider);
    if (provider === "codex") await shell.send(chat.id, "handoff baseline");
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("ready");
    const beforePrompts = await shell.prompts();
    const handoff = await shell.cli<{ terminalId: string; paneId: string }>(
      "conversation",
      "handoff",
      "--id",
      chat.id,
    );
    expect(handoff.terminalId).toBeTruthy();
    expect(
      (
        await shell.raw(
          "conversation",
          "send",
          "--id",
          chat.id,
          "--text",
          "must not run under two controllers",
        )
      ).code,
    ).not.toBe(0);
    expect(
      (await shell.raw("conversation", "reclaim", "--id", chat.id)).code,
    ).not.toBe(0);
    await shell.cli("terminal", "close", "--id", handoff.terminalId);
    await shell.cli("conversation", "reclaim", "--id", chat.id);
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    expect(
      (await shell.inspect(chat.id)).messages
        .map((message) => message.text)
        .join("\n"),
    ).toContain("handoff baseline");
    expect(await shell.prompts()).toHaveLength(beforePrompts.length);
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("region", { name: "Conversation transcript", exact: true }),
    ).toContainText("handoff baseline");
  });
}
for (const provider of interactiveProviders) {
  test(`${provider} image-only first message: native clipboard preview, restart and provider delivery`, async ({}, info) => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`${provider} image task`);
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const paneId = (await shell.workspace(workspace)).activePaneId;
    let pane = shell.pane(paneId);
    await pane.getByRole("button", { name: "Provider", exact: true }).click();
    await shell.page
      .getByRole("button", {
        name: provider === "codex" ? "Codex" : "Kimi",
        exact: true,
      })
      .click();
    await shell.app!.evaluate(
      async ({ clipboard, nativeImage, ClipboardItem }) => {
        const bitmap = Buffer.alloc(32 * 32 * 4, 255);
        for (let offset = 0; offset < bitmap.length; offset += 4) {
          bitmap[offset] = 100;
          bitmap[offset + 1] = 160;
          bitmap[offset + 2] = 220;
        }
        const image = nativeImage.createFromBitmap(bitmap, {
          width: 32,
          height: 32,
        });
        await clipboard.write([
          new ClipboardItem({
            "image/png": new Blob([new Uint8Array(image.toPNG())], {
              type: "image/png",
            }),
          }),
        ]);
      },
    );
    let composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.click();
    await composer.press(`${modifier}+V`);
    await expect(
      pane.getByRole("button", { name: "Remove image", exact: true }),
    ).toBeVisible();
    await shell.page.screenshot({
      path: info.outputPath(`${provider}-pasted-image.png`),
    });
    await shell.stop();
    await shell.start();
    pane = shell.pane(paneId);
    composer = pane.getByRole("textbox", { name: "Message", exact: true });
    await expect(
      pane.getByRole("button", { name: "Remove image", exact: true }),
    ).toBeVisible();
    await shell.app!.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      (globalThis as any).releaseImageAdmission = release;
      (globalThis as any).imageAdmissionStarted = false;
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "conversation.send") {
          (globalThis as any).imageAdmissionStarted = true;
          await gate;
        }
        return original(event, request);
      });
    });
    await composer.press(`${modifier}+Enter`);
    await expect
      .poll(() =>
        shell.app!.evaluate(() => (globalThis as any).imageAdmissionStarted),
      )
      .toBe(true);
    await expect
      .poll(
        async () =>
          (
            await shell.cli<{
              conversations: Array<{ id: string; provider: string }>;
            }>("state")
          ).conversations.length,
      )
      .toBe(1);
    const chat = (
      await shell.cli<{
        conversations: Array<{
          id: string;
          provider: string;
          messages: Array<{ images?: unknown[] }>;
        }>;
      }>("state")
    ).conversations[0];
    expect(chat.provider).toBe(provider);
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("ready");
    // Session initialization is ready before the separate first send is admitted.
    // Reproduce that boundary so an idle controller cannot masquerade as delivery.
    expect(await shell.prompts()).toHaveLength(0);
    await writeFile(
      info.outputPath(`${provider}-image-admission.json`),
      JSON.stringify({
        status: (await shell.inspect(chat.id)).status,
        prompts: 0,
      }),
    );
    await shell.app!.evaluate(() =>
      (globalThis as any).releaseImageAdmission(),
    );
    await expect.poll(async () => (await shell.prompts()).length).toBe(1);
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("ready");
    const prompts = await shell.prompts();
    expect(prompts).toHaveLength(1);
    const params = prompts[0].message!.params!;
    if (provider === "codex")
      expect(JSON.stringify(params)).toContain("data:image/png;base64,");
    else {
      expect(JSON.stringify(params)).toContain('"type":"image"');
      expect(JSON.stringify(params)).toContain('"mimeType":"image/png"');
    }
    await expect(pane.locator(".transcript img")).toHaveCount(1);
    await shell.stop();
    await shell.start();
    pane = shell.pane(paneId);
    await expect(pane.locator(".transcript img")).toHaveCount(1);
    expect(await shell.prompts()).toHaveLength(1);
    await shell.page.screenshot({
      path: info.outputPath(`${provider}-image-transcript-restored.png`),
    });
  });
}

test("Agent integration installation previews explicit temporary profile before writing", async ({}, info) => {
  const profile = path.join(shell.temporary, "invented-codex-profile");
  await shell.command("Manage agent integration...");
  const dialog = shell.page.getByRole("dialog", {
    name: "Agent integration",
    exact: true,
  });
  await dialog.getByRole("button", { name: "Other profile…" }).click();
  await dialog
    .getByRole("textbox", { name: "Agent profile directory" })
    .fill(profile);
  await dialog
    .getByRole("button", { name: "Preview changes", exact: true })
    .click();
  await expect(
    dialog.getByRole("button", { name: "Install integration", exact: true }),
  ).toBeVisible();
  await expect(access(path.join(profile, "hooks.json"))).rejects.toThrow();
  await expect(dialog).toContainText("/hooks");
  await shell.page.screenshot({
    path: info.outputPath("integration-explicit-preview.png"),
  });
  await dialog
    .getByRole("button", { name: "Install integration", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toHaveText("Integration installed.");
  const hooks = JSON.parse(
    await readFile(path.join(profile, "hooks.json"), "utf8"),
  );
  expect(hooks.hooks.SessionStart).toHaveLength(1);
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await shell.command("Manage agent integration...");
  await dialog.getByRole("button", { name: "Other profile…" }).click();
  await dialog
    .getByRole("textbox", { name: "Agent profile directory" })
    .fill(profile);
  await dialog
    .getByRole("button", { name: "Preview changes", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toHaveText(
    "Integration is installed.",
  );
});

test("Long conversation remains readable beside a multi-repository file tree and document", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Export reports");
  for (const folder of shell.folders)
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      folder,
    );
  const chat = await shell.newChat(workspace, "codex");
  for (const prompt of [
    "Inspect the report API and web repositories before writing the export specification.",
    "Keep the first version small. Explain how permissions apply to exported rows.",
    "Use CSV with the active filters. The export should include only fields the user can view.",
    "What happens if the export exceeds one hundred thousand rows? Include an actionable error.",
    "Update the specification with the agreed limit and cover cancellation in the tests.",
    "Summarize the changes and leave the document open for my review.",
  ]) {
    await shell.send(chat.id, prompt);
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("ready");
  }
  const file = await shell.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    shell.file,
  );
  await shell.page
    .getByRole("button", { name: "Toggle files", exact: true })
    .click();
  await expect(
    shell.page.getByRole("tree", { name: "File tree", exact: true }),
  ).toBeVisible();
  await expect(
    shell
      .pane(file.paneId)
      .getByRole("textbox", { name: "File contents", exact: true }),
  ).toBeVisible();
  const transcript = shell
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript", exact: true });
  await expect(transcript).toBeVisible();
  await expect(transcript).toContainText("Summarize the changes");
  await shell.page.screenshot({
    path: info.outputPath("multi-repo-document-long-chat.png"),
  });
});

test("Opening first material preserves the fresh workspace conversation draft", async () => {
  const workspace = await shell.create("Draft and first document");
  const draft = (await shell.workspace(workspace)).activePaneId;
  const composer = shell
    .pane(draft)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Unsent specification request");
  const file = await shell.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    shell.file,
  );
  expect(file.paneId).not.toBe(draft);
  await expect(composer).toBeVisible();
  await expect(composer).toHaveValue("Unsent specification request");
  await expect(
    shell
      .pane(file.paneId)
      .getByRole("textbox", { name: "File contents", exact: true }),
  ).toBeVisible();
});

test("First conversation initialization failure restores the same draft beside open material", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Recover initial connection");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const draftId = (await shell.workspace(workspace)).activePaneId;
  await shell
    .pane(draftId)
    .getByRole("button", { name: "Provider", exact: true })
    .click();
  await shell.page.getByRole("button", { name: "Codex", exact: true }).click();
  const draftText = "Keep my original request after the connection fails";
  const composer = shell
    .pane(draftId)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(draftText);
  const file = await shell.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    shell.file,
  );
  await shell.configureManagedCodex({ initializeError: true });
  await composer.press(`${modifier}+Enter`);
  await expect(
    shell
      .pane(draftId)
      .getByRole("status")
      .filter({ hasText: /Provider process exited \(17\)/ }),
  ).toBeVisible();
  await expect(composer).toHaveValue(draftText);
  expect(
    (await shell.workspace(workspace)).panes.some(
      (pane) => pane.id === draftId,
    ),
  ).toBe(true);
  await expect(
    shell
      .pane(file.paneId)
      .getByRole("textbox", { name: "File contents", exact: true }),
  ).toBeVisible();
  await shell.stop();
  await shell.start();
  await expect(
    shell.pane(draftId).getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue(draftText);
});

test("Workspace status icons match their chats and prioritize actual failures", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Attention fixture");
  const ready = await shell.newChat(workspace, "codex");
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    ready.id,
    "--status",
    "ready",
  );
  const overview = await shell.overview();
  const row = (kind: string, id: string) =>
    overview.locator(`.overview-row[data-navigation-key="${kind}:${id}"]`);
  const workspaceRow = row("workspace", workspace);
  const readyRow = row("conversation", ready.id);
  const color = (row: import("@playwright/test").Locator) =>
    row
      .locator(".navigation-item-icon")
      .evaluate((node) => getComputedStyle(node).color);
  await expect(readyRow).toHaveAttribute("data-status", "ready");
  await expect(workspaceRow).toHaveAttribute("data-status", "ready");
  await expect(workspaceRow.locator(".overview-item")).toHaveAttribute(
    "aria-label",
    /Completed/,
  );
  expect(await color(workspaceRow)).toBe(await color(readyRow));

  const failed = await shell.newChat(workspace, "codex");
  await shell.send(failed.id, "[crash]");
  await expect
    .poll(async () => (await shell.inspect(failed.id)).status)
    .toBe("failed");
  // A stale ready hook must never hide the failed native controller.
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    failed.id,
    "--status",
    "ready",
  );
  const failedRow = row("conversation", failed.id);
  await expect(failedRow).toHaveAttribute("data-status", "failed");
  await expect(readyRow).toHaveAttribute("data-status", "ready");
  await expect(workspaceRow).toHaveAttribute("data-status", "failed");
  await expect(workspaceRow.locator(".overview-item")).toHaveAttribute(
    "aria-label",
    /Error/,
  );
  expect(await color(workspaceRow)).toBe(await color(failedRow));
  expect(await color(readyRow)).not.toBe(await color(failedRow));
  const review = await shell.newChat(workspace, "codex");
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    review.id,
    "--status",
    "review",
  );
  const waiting = await shell.newChat(workspace, "codex");
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    waiting.id,
    "--status",
    "waiting",
  );
  const working = await shell.newChat(workspace, "codex");
  await shell.send(working.id, "[hold] Implement export");
  const workingRow = row("conversation", working.id);
  await expect(workingRow).toHaveAttribute("data-status", "working");
  await expect(workingRow.locator(".overview-item")).toHaveAttribute(
    "aria-label",
    /Working/,
  );
  const reviewRow = row("conversation", review.id);
  await expect(reviewRow).toHaveAttribute("data-status", "review");
  await expect(reviewRow.locator(".overview-item")).toHaveAttribute(
    "aria-label",
    /Review requested/,
  );
  expect(await color(workingRow)).not.toBe(await color(readyRow));
  expect(await color(reviewRow)).not.toBe(await color(workingRow));
  await failedRow.locator(".overview-item").hover();
  await expect(failedRow).toHaveAttribute("aria-selected", "true");
  await expect(workspaceRow).toHaveAttribute("data-status", "failed");
  await shell.page.screenshot({
    path: info.outputPath("overview-attention.png"),
  });
  const search = overview.getByRole("combobox");
  await search.fill("Attention fixture");
  await expect(workspaceRow).toHaveAttribute("data-status", "failed");
  await expect(workingRow).toBeVisible();
});

test("Header navigation and single-group view preserve the Files panel and expose errors below native content", async ({}, info) => {
  const server = createServer((_req, res) =>
    res.end(
      "<!doctype html><title>Invented zoom page</title><h1>Invented native browser</h1><p>Visible page remains usable after restoring the layout.</p>",
    ),
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No fixture origin");
  const url = `http://127.0.0.1:${address.port}/`;
  const workspace = await shell.create("Full working area");
  const chatPane = (await shell.workspace(workspace)).activePaneId;
  const state = async () =>
    (await shell.cli<AppState>("state")).workspaces.find(
      (w) => w.id === workspace,
    )!;
  const nativeBounds = () =>
    shell.app!.evaluate(({ BrowserWindow }, url) => {
      for (const window of BrowserWindow.getAllWindows())
        for (const child of window.contentView.children) {
          const view = child as unknown as {
            webContents?: { getURL(): string };
            getBounds(): {
              x: number;
              y: number;
              width: number;
              height: number;
            };
            getVisible(): boolean;
          };
          if (view.webContents?.getURL() === url)
            return { bounds: view.getBounds(), visible: view.getVisible() };
        }
      return null;
    }, url);
  try {
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    await shell.cli(
      "workspace",
      "settings",
      "--id",
      workspace,
      "--settings",
      JSON.stringify({
        filesVisible: true,
        filesWidth: 248,
      }),
    );
    const browser = await shell.cli<{ id: string; paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      url,
    );
    const browserGroup = (await state()).groups!.find((g) =>
      g.paneIds.includes(browser.paneId),
    )!;
    await shell.cli(
      "group",
      "resize",
      "--workspace",
      workspace,
      "--id",
      browserGroup.id,
      "--ratio",
      "0.38",
    );
    await expect.poll(async () => (await nativeBounds())?.visible).toBe(true);
    await expect
      .poll(() =>
        shell.app!.evaluate(async ({ webContents }, url) => {
          const contents = webContents
            .getAllWebContents()
            .find((w) => w.getURL() === url);
          return contents
            ? contents.executeJavaScript("document.body.innerText")
            : "";
        }, url),
      )
      .toContain("Invented native browser");
    const captureNative = async (name: string) => {
      const image = await shell.app!.evaluate(async ({ desktopCapturer }) => {
        const screens = await desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: 1920, height: 1080 },
        });
        return screens[0].thumbnail.toPNG().toString("base64");
      });
      await writeFile(info.outputPath(name), Buffer.from(image, "base64"));
    };
    const before = await state();
    const header = shell.page.locator(".app-header");
    const filesToggle = header.getByRole("button", {
      name: "Toggle files",
      exact: true,
    });
    await expect(filesToggle).toHaveAttribute("aria-pressed", "true");
    const panelWidths = async () => ({
      files: (await shell.page.locator("#project-panel").boundingBox())?.width,
    });
    const widths = await panelWidths();
    await captureNative("header-normal-split-native.png");
    const splitToggle = header.getByRole("button", {
      name: "Toggle split view",
      exact: true,
    });
    const chat = shell.pane(chatPane);
    const composer = chat.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.focus();
    await splitToggle.click();
    await expect(splitToggle).toHaveAttribute("aria-pressed", "false");
    await expect(composer).toBeFocused();
    await expect(shell.page.locator("#project-panel")).toBeVisible();
    await expect(
      shell.page.getByRole("separator", {
        name: "Resize files",
        exact: true,
      }),
    ).toBeVisible();
    await expect(filesToggle).toHaveAttribute("aria-pressed", "true");
    const viewport = await shell.page.evaluate(() => ({
      width: innerWidth,
      height: innerHeight,
    }));
    const paneBox = (await shell.page.locator("#panes").boundingBox())!;
    const headerBox = (await header.boundingBox())!;
    expect(paneBox.x).toBeGreaterThan(0);
    expect(paneBox.width).toBeLessThan(viewport.width);
    expect(paneBox.y).toBe(headerBox.y + headerBox.height);
    expect(paneBox.y + paneBox.height).toBe(viewport.height);
    expect((await state()).settings).toEqual(before.settings);
    expect((await state()).groupLayout).toEqual(before.groupLayout);
    await shell.page.screenshot({
      path: info.outputPath("chat-single-group.png"),
    });
    await shell.page.keyboard.press(`${modifier}+Shift+E`);
    await expect(
      shell.page
        .getByRole("tree", { name: "File tree", exact: true })
        .getByRole("treeitem")
        .first(),
    ).toBeFocused();
    await expect(splitToggle).toHaveAttribute("aria-pressed", "false");
    await expect.poll(panelWidths).toEqual(widths);
    const overview = await shell.overview();
    await expect(overview.getByRole("combobox")).toBeFocused();
    await shell.page.keyboard.press("Escape");
    await expect.poll(panelWidths).toEqual(widths);
    expect((await state()).groupLayout).toEqual(before.groupLayout);
    await splitToggle.click();
    await expect.poll(async () => (await nativeBounds())?.visible).toBe(true);
    // An enabled global command reports its empty result below the workspace.
    await shell.command("Reopen closed workspace");
    await expect(
      overview.getByRole("button", {
        name: "Show closed workspaces and cancelled reviews",
      }),
    ).toHaveAttribute("aria-pressed", "true");
    await overview.getByRole("combobox").press("Escape");
    const error = shell.page.locator("#status");
    await expect(error).toContainText("No closed workspace");
    await expect(error).toBeVisible();
    const errorBox = (await error.boundingBox())!;
    expect(errorBox.y).toBeGreaterThan(headerBox.y + headerBox.height);
    await expect
      .poll(async () => {
        const native = await nativeBounds();
        return (
          native?.visible &&
          native.bounds.y + native.bounds.height <= errorBox.y
        );
      })
      .toBe(true);
    await captureNative("footer-error-below-native-content.png");
    await splitToggle.click();
    // Header controls are real keyboard buttons; saved hidden state survives zoom.
    await tabTo(shell.page, filesToggle);
    await shell.page.keyboard.press("Space");
    await expect(filesToggle).toHaveAttribute("aria-pressed", "false");
    await expect(shell.page.locator("#project-panel")).toBeHidden();
    await splitToggle.click();
    await splitToggle.click();
    await expect(shell.page.locator("#project-panel")).toBeHidden();
    await filesToggle.click();
    await shell.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(760, 700),
    );
    await expect.poll(() => shell.page.evaluate(() => innerWidth)).toBe(760);
    await expect
      .poll(async () => (await header.boundingBox())?.width)
      .toBe(760);
    await shell.page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    await captureNative("header-narrow-split.png");
    await shell.stop();
    await shell.start();
    expect((await state()).settings).toEqual(before.settings);
    expect((await state()).groupLayout).toEqual(before.groupLayout);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Header participates in keyboard area traversal and its controls remain sequentially reachable", async () => {
  await writeFile(
    path.join(shell.data, "keymap.json"),
    JSON.stringify({
      "pane.nextRegion": ["Ctrl+Alt+F6"],
      "pane.previousRegion": ["Ctrl+Alt+Shift+F6"],
    }),
  );
  await expect
    .poll(() =>
      shell.page.evaluate(
        async () => (await window.cod.getKeymap()).overrides["pane.nextRegion"],
      ),
    )
    .toEqual(["Ctrl+Alt+F6"]);
  const composer = shell.page.getByRole("textbox", {
    name: "Message",
    exact: true,
  });
  await composer.click();
  await shell.page.keyboard.press("Control+Alt+F6");
  const header = shell.page.locator(".app-header");
  const quickTerminal = header.getByRole("button", {
    name: "Quick Terminal",
    exact: true,
  });
  await expect(
    header.getByRole("button", { name: "Toggle files", exact: true }),
  ).toBeFocused();
  await shell.page.keyboard.press("Tab");
  await expect(
    header.getByRole("button", { name: "Overview", exact: true }),
  ).toBeFocused();
  await shell.page.keyboard.press("Tab");
  await expect(quickTerminal).toBeFocused();
  await shell.page.keyboard.press("Tab");
  await expect(
    header.getByRole("button", { name: "Toggle split view", exact: true }),
  ).toBeFocused();
  await shell.page.keyboard.press("Control+Alt+Shift+F6");
  await expect(composer).toBeFocused();
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].webContents.send("cod:release-update", {
      version: "0.1.1",
      status: "available",
    }),
  );
  const update = header.locator(".release-update");
  await expect(update).toBeVisible();
  await expect(composer).toBeFocused();
  await shell.page.keyboard.press("Control+Alt+F6");
  await shell.page.keyboard.press("Tab");
  await shell.page.keyboard.press("Tab");
  await expect(update).toBeFocused();
  await shell.page.keyboard.press("Tab");
  await expect(quickTerminal).toBeFocused();
  await shell.page.keyboard.press("Control+Alt+Shift+F6");
  await expect(composer).toBeFocused();
  const active = (await shell.state()).activeWorkspaceId!;
  await shell.cli("workspace", "close", "--id", active);
  await expect(
    header.getByRole("button", { name: "Toggle files", exact: true }),
  ).toBeDisabled();
  await expect(quickTerminal).toBeDisabled();
  const background = await shell.cli<{ id: string }>(
    "workspace",
    "create",
    "--name",
    "Background task without active workspace",
  );
  expect((await shell.state()).activeWorkspaceId).toBeNull();
  await shell.overview();
  await shell.row("Background task without active workspace").click();
  await expect
    .poll(async () => (await shell.state()).activeWorkspaceId)
    .toBe(background.id);
  await expect(
    header.getByRole("button", { name: "Toggle files", exact: true }),
  ).toBeEnabled();
  await expect(quickTerminal).toBeEnabled();
});
