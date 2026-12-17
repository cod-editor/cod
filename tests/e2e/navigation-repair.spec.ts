import { test, expect } from "@playwright/test";
import type { AppState } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { modifier } from "./helpers/workspace-app";
let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.start();
});
test.afterEach(async () => {
  await shell?.cleanup();
});

const overviewRow = (kind: string, id: string) =>
  shell.page.locator(
    `.workspace-overview .overview-item[data-navigation-key="${kind}:${id}"]`,
  );

async function overviewAction(kind: string, id: string, label: string) {
  const overview = await shell.overview();
  await overviewRow(kind, id).click({ button: "right" });
  await shell.page.getByRole("button", { name: label, exact: true }).click();
  return overview;
}

async function reopenPicker() {
  await shell.command("Reopen closed workspace");
  const picker = shell.page.getByRole("dialog", {
    name: "Overview",
    exact: true,
  });
  await expect(picker).toBeVisible();
  await expect(
    picker.getByRole("button", {
      name: "Show closed workspaces and cancelled reviews",
    }),
  ).toHaveAttribute("aria-pressed", "true");
  return picker;
}

test("Rename from a chat tab edits its title inline without changing the selected chat", async ({}, info) => {
  const workspace = await shell.create("Rename navigation");
  const chat = await shell.newChat(workspace, "codex");
  const foreground = await shell.newChat(workspace, "codex");
  await shell.cli(
    "conversation",
    "rename",
    "--id",
    chat.id,
    "--name",
    "The transport update",
  );
  await shell.cli(
    "conversation",
    "rename",
    "--id",
    foreground.id,
    "--name",
    "Atlas release notes",
  );
  const tab = shell.page.locator(`[role=tab][data-tab-id="${chat.paneId}"]`);
  const item = shell.page.locator(".tab").filter({ has: tab });
  const primary = shell.page.locator(
    `[role=tab][data-tab-id="${foreground.paneId}"]`,
  );
  const composer = shell.pane(foreground.paneId).locator(".composer textarea");
  await composer.fill("Draft on the selected chat");
  const rename = () =>
    shell.page.getByRole("button", { name: "Rename", exact: true }).click();
  const input = item.getByRole("textbox", {
    name: "Conversation name",
    exact: true,
  });
  const overview = shell.page.getByRole("dialog", {
    name: "Overview",
    exact: true,
  });
  const before = (await item.boundingBox())!;
  await tab.click({ button: "right" });
  await rename();
  await expect(input).toBeFocused();
  expect(await item.boundingBox()).toEqual(before);
  expect(before.width).toBe(200);
  await expect(input).toHaveValue("The transport update");
  expect(
    await input.evaluate((field: HTMLInputElement) => [
      field.selectionStart,
      field.selectionEnd,
    ]),
  ).toEqual([0, "The transport update".length]);
  await expect(primary).toHaveAttribute("aria-selected", "true");
  await expect(tab).toHaveAttribute("aria-selected", "false");
  await expect(overview).toHaveCount(0);
  await shell.page.screenshot({
    path: info.outputPath("chat-tab-inline-rename.png"),
  });

  const refresh = async (name: string) => {
    await shell.cli(
      "conversation",
      "rename",
      "--id",
      foreground.id,
      "--name",
      name,
    );
    await expect(primary).toHaveAccessibleName(name);
    await expect(input).toBeFocused();
  };
  await input.evaluate((field: HTMLInputElement) =>
    field.setSelectionRange(4, 13, "backward"),
  );
  await refresh("Updated release notes");
  await input.press(`${modifier}+c`);
  expect(
    await shell.app!.evaluate(({ clipboard }) => clipboard.readText()),
  ).toBe("transport");
  await input.press("ArrowRight");
  await refresh("Atlas release notes");
  await input.pressSequentially("ation");
  await expect(input).toHaveValue("The transportation update");

  await input.fill("Cancelled inline name");
  await input.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(tab).toHaveAccessibleName("The transport update");
  await expect(tab).toBeFocused();
  await expect(composer).toHaveValue("Draft on the selected chat");

  await tab.press("Shift+F10");
  await rename();
  await expect(input).toBeFocused();
  await input.fill("Updated transport");
  await input.press("Enter");
  await expect(input).toHaveCount(0);
  await expect(tab).toBeFocused();
  await expect(tab).toHaveAccessibleName("Updated transport");
  await expect(primary).toHaveAttribute("aria-selected", "true");
  expect((await shell.workspace(workspace)).activePaneId).toBe(
    foreground.paneId,
  );

  await tab.click({ button: "right" });
  await rename();
  await input.fill("Cancelled by leaving");
  await composer.click();
  await expect(input).toHaveCount(0);
  await expect(composer).toBeFocused();
  await expect(tab).toHaveAccessibleName("Updated transport");

  await shell.stop();
  await shell.start();
  const reopened = shell.page.locator(
    `[role=tab][data-tab-id="${chat.paneId}"]`,
  );
  await expect(reopened).toHaveAccessibleName("Updated transport");
  await overviewAction("conversation", chat.id, "Rename");
  const reopenedOverview = shell.page.getByRole("dialog", { name: "Overview" });
  const overviewInput = reopenedOverview.getByRole("textbox", {
    name: "Conversation name",
    exact: true,
  });
  await expect(overviewInput).toBeFocused();
  await expect(overviewInput).toHaveValue("Updated transport");
  await overviewInput.fill("Renamed from Overview");
  await overviewInput.press("Enter");
  await expect(overviewRow("conversation", chat.id)).toContainText(
    "Renamed from Overview",
  );
  await expect(reopenedOverview.getByRole("combobox")).toBeFocused();
  await shell.page.keyboard.press("Escape");
  await expect(reopened).toHaveAccessibleName("Renamed from Overview");
  expect(await shell.prompts()).toHaveLength(0);
});

test("Closing workspace results selects a surviving neighbor and supports reopen", async () => {
  const first = await shell.create("First navigation workspace");
  const middle = await shell.create("Middle navigation workspace");
  const last = await shell.create("Last navigation workspace");
  const overview = await overviewAction("workspace", middle, "Close workspace");
  await expect(overviewRow("workspace", middle)).toHaveCount(0);
  await expect(overviewRow("workspace", last)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await expect(overview.getByRole("combobox")).toBeFocused();
  await overviewAction("workspace", last, "Close workspace");
  await expect(overviewRow("workspace", first)).toHaveAttribute(
    "aria-current",
    "true",
  );
  await overview.getByRole("combobox").press("Enter");
  await expect
    .poll(async () => (await shell.state()).activeWorkspaceId)
    .toBe(first);
  for (const workspace of (await shell.state()).workspaces) {
    await overviewAction("workspace", workspace.id, "Close workspace");
    await expect(overviewRow("workspace", workspace.id)).toHaveCount(0);
  }
  await expect(overview).toContainText("No workspaces");
  expect((await shell.state()).workspaces).toHaveLength(0);
  await overview.getByRole("combobox").press("Escape");
  const picker = await reopenPicker();
  expect((await shell.state()).workspaces).toHaveLength(0);
  await picker.getByRole("combobox").press("Enter");
  await expect
    .poll(async () => (await shell.state()).workspaces)
    .toHaveLength(1);
});

test("Overview closes the selected workspace through the existing guard and routes native removal to a saved chat", async () => {
  await shell.startManagedCodex();
  const target = await shell.create("Workshop rehearsal");
  const busy = await shell.newChat(target, "codex");
  await shell.send(busy.id, "Hold workshop fixture [hold]");
  await expect
    .poll(async () => (await shell.inspect(busy.id)).status)
    .toBe("working");

  const current = await shell.create("Separate work");
  const saved = await shell.newChat(current, "codex");
  await shell.send(saved.id, "Make a short checklist");
  await expect
    .poll(async () => (await shell.inspect(saved.id)).status)
    .toBe("ready");
  await shell.cli(
    "conversation",
    "rename",
    "--id",
    saved.id,
    "--name",
    "Saved checklist",
  );
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    current,
    "--id",
    saved.paneId,
  );
  const picker = await shell.overview();
  const search = picker.getByRole("combobox");
  const nativeClose = (command = "tab.close") =>
    shell.app!.evaluate(
      ({ BrowserWindow }, command) =>
        BrowserWindow.getAllWindows()[0].webContents.send("cod:command", {
          command,
        }),
      command,
    );
  const guard = shell.page.getByRole("dialog", {
    name: "Close workspace",
    exact: true,
  });
  const cancel = guard.getByRole("button", { name: "Cancel", exact: true });
  await search.fill("Workshop rehearsal");
  const targetRow = overviewRow("workspace", target);
  await targetRow.hover();
  await expect(targetRow).toHaveAttribute("aria-current", "true");
  const footer = picker.locator(".picker-footer");
  await expect(footer).toContainText(
    process.platform === "darwin"
      ? /Close workspace\s*⌘W/
      : /Close workspace\s*Ctrl\+W/,
  );
  await search.press(`${modifier}+w`);
  await expect(cancel).toBeFocused();
  await nativeClose();
  await expect(cancel).toBeFocused();
  await cancel.press("Escape");
  await expect(search).toHaveValue("Workshop rehearsal");
  await expect(search).toBeFocused();
  expect(
    (await shell.state()).workspaces.some(
      (workspace) => workspace.id === target,
    ),
  ).toBe(true);

  await nativeClose();
  await expect(guard).toBeVisible();
  await guard
    .getByRole("button", { name: "Stop and close", exact: true })
    .click();
  await expect(targetRow).toHaveCount(0);
  await expect(search).toHaveValue("Workshop rehearsal");
  await expect(search).toBeFocused();
  expect((await shell.state()).activeWorkspaceId).toBe(current);

  await search.fill("Saved checklist");
  const savedRow = overviewRow("conversation", saved.id);
  await savedRow.hover();
  await expect(savedRow).toHaveAttribute("aria-current", "true");
  await expect(footer).toContainText("Remove from workspace");
  const filter = picker.getByRole("button", {
    name: "Show closed workspaces and cancelled reviews",
  });
  const addHost = picker.getByRole("button", {
    name: "Add Linux host",
    exact: true,
  });
  await search.press("Tab");
  await expect(addHost).toBeFocused();
  await addHost.press("Tab");
  await expect(filter).toBeFocused();
  await nativeClose();
  await expect(savedRow).toBeVisible();
  await expect(filter).toBeFocused();
  await filter.press("Shift+Tab");
  await expect(addHost).toBeFocused();
  await addHost.press("Shift+Tab");
  await expect(search).toBeFocused();
  await search.press(`${modifier}+Enter`);
  const rename = picker.getByRole("textbox", {
    name: "Conversation name",
    exact: true,
  });
  await expect(rename).toBeFocused();
  await nativeClose();
  await expect(rename).toBeFocused();
  await rename.press("Escape");
  await expect(search).toBeFocused();
  await nativeClose();
  await expect(savedRow).toBeVisible();
  await nativeClose("conversation.remove");
  await expect(savedRow).toHaveCount(0);
  await expect(search).toHaveValue("Saved checklist");
  expect((await shell.state()).activeWorkspaceId).toBe(current);
});

test("Filter closed workspaces in Overview and reopen the selected older workspace", async ({}, info) => {
  const earlier = await shell.create("Northstar Planning");
  const earlierPane = (await shell.workspace(earlier)).activePaneId;
  const draft = (paneId: string) =>
    shell.pane(paneId).getByRole("textbox", { name: "Message", exact: true });
  await draft(earlierPane).fill("Saved planning draft");
  await shell.cli("group", "toggle-split", "--workspace", earlier);
  const savedLayout = (await shell.workspace(earlier)).groupLayout;
  const release = await shell.create("Release 2042");
  const latest = await shell.create("Northstar Follow-up");
  const current = await shell.create("Current work");
  for (const id of [earlier, release, latest])
    await shell.cli("workspace", "close", "--id", id);
  const currentDraft = draft((await shell.workspace(current)).activePaneId);
  await currentDraft.fill("Keep editing here");
  await currentDraft.evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(5, 12),
  );
  const picker = await shell.overview();
  const search = picker.getByRole("combobox");
  const filter = picker.getByRole("button", {
    name: "Show closed workspaces and cancelled reviews",
  });
  const results = picker.locator("[data-closed] button.overview-item");
  await expect(search).toBeFocused();
  await expect(filter).toHaveAttribute("aria-pressed", "false");
  await search.fill("NORTHSTAR");
  await expect(results).toHaveCount(0);
  const addHost = picker.getByRole("button", {
    name: "Add Linux host",
    exact: true,
  });
  await search.press("Tab");
  await expect(addHost).toBeFocused();
  await addHost.press("Tab");
  await expect(filter).toBeFocused();
  await filter.press("Space");
  await expect(filter).toHaveAttribute("aria-pressed", "true");
  await expect(filter).toHaveCSS("outline-style", "solid");
  await expect(search).toHaveValue("NORTHSTAR");
  await expect(results).toHaveText([
    "Northstar Follow-up",
    "Northstar Planning",
  ]);
  await filter.click();
  await expect(filter).toHaveAttribute("aria-pressed", "false");
  await expect(search).toHaveValue("NORTHSTAR");
  await expect(results).toHaveCount(0);
  await filter.press("Space");
  await filter.press("Shift+Tab");
  await expect(addHost).toBeFocused();
  await addHost.press("Shift+Tab");
  await expect(search).toBeFocused();
  await search.fill("");
  await expect(results).toHaveText([
    "Northstar Follow-up",
    "Release 2042",
    "Northstar Planning",
  ]);
  for (const narrow of [false, true]) {
    if (narrow) {
      await shell.app!.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setContentSize(660, 530),
      );
    }
    const fits = await picker.evaluate((node) => {
      const header = node.querySelector(".picker-search")!;
      const input = header.querySelector("input")!.getBoundingClientRect();
      const [host, toggle] = [
        ...header.querySelectorAll("button:not([hidden])"),
      ].map((button) => button.getBoundingClientRect());
      return (
        input.width > 0 &&
        toggle.width > 0 &&
        host.width > 0 &&
        input.right <= host.left &&
        host.right <= toggle.left &&
        toggle.right <= header.getBoundingClientRect().right
      );
    });
    expect(fits).toBe(true);
    await shell.page.screenshot({
      path: info.outputPath(
        narrow ? "overview-closed-narrow.png" : "overview-closed-normal.png",
      ),
    });
  }
  await search.fill("missing");
  await expect(picker.getByRole("status")).toHaveText("No matching items");
  await search.press("Enter");
  expect((await shell.state()).activeWorkspaceId).toBe(current);
  await search.press("Escape");
  await expect(picker).toBeHidden();
  await expect(currentDraft).toBeFocused();
  expect(
    await currentDraft.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([5, 12]);

  await reopenPicker();
  await search.fill("NORTHSTAR");
  await expect(results).toHaveText([
    "Northstar Follow-up",
    "Northstar Planning",
  ]);
  await search.press("ArrowDown");
  const olderRow = overviewRow("closed-workspace", earlier);
  await expect(olderRow).toHaveAttribute("aria-current", "true");
  await expect(olderRow).toHaveAccessibleDescription("Closed workspace");
  await expect(olderRow.locator(".navigation-item-icon")).toHaveCSS(
    "opacity",
    "0.7",
  );
  await expect(picker.locator(".picker-footer")).toContainText(
    /Reopen\s*Enter/,
  );
  expect(await search.getAttribute("aria-activedescendant")).toBe(
    await olderRow.getAttribute("id"),
  );
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(760, 700),
  );
  await shell.page.screenshot({
    path: info.outputPath("overview-closed-workspaces.png"),
  });
  await search.press("Enter");
  await expect(picker).toBeHidden();
  await expect(draft(earlierPane)).toHaveValue("Saved planning draft");
  expect((await shell.workspace(earlier)).groupLayout).toEqual(savedLayout);
  expect((await shell.state()).activeWorkspaceId).toBe(earlier);

  await reopenPicker();
  await expect(results).toHaveText(["Northstar Follow-up", "Release 2042"]);
  const staleRow = await overviewRow(
    "closed-workspace",
    latest,
  ).elementHandle();
  await shell.cli("workspace", "reopen", "--id", latest);
  await shell.cli("workspace", "focus", "--id", earlier);
  await expect(overviewRow("closed-workspace", latest)).toHaveCount(0);
  await staleRow!.evaluate((row) => {
    if (!(row instanceof HTMLButtonElement)) throw new Error("Missing result");
    row.click();
  });
  await expect(picker.getByRole("alert")).toContainText(/no longer closed/i);
  await expect(search).toBeFocused();
  expect((await shell.state()).activeWorkspaceId).toBe(earlier);
  expect(
    (await shell.state()).workspaces.some(({ id }) => id === release),
  ).toBe(false);
  await search.fill("release");
  await overviewRow("closed-workspace", release).click();
  await expect
    .poll(async () => (await shell.state()).activeWorkspaceId)
    .toBe(release);
});

test("A closed workspace with a terminal requires confirmation to start fresh shells", async () => {
  await shell.startManagedCodex();
  const state = () => shell.cli<AppState>("state");
  const workspace = await shell.create("Terminal archive");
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
    "echo ARCHIVED_SHELL_MARKER\n",
  );
  await expect
    .poll(
      async () =>
        (await state()).terminals.find((item) => item.id === terminal.id)
          ?.output,
    )
    .toContain("ARCHIVED_SHELL_MARKER");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Saved handoff conversation");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  const handoff = await shell.cli<{ terminalId: string; paneId: string }>(
    "conversation",
    "handoff",
    "--id",
    chat.id,
  );
  await shell.cli("workspace", "close", "--id", workspace, "--force", "true");
  const picker = await reopenPicker();
  const search = picker.getByRole("combobox");
  await search.fill("Terminal archive");
  const terminalRow = overviewRow("closed-workspace", workspace);
  await expect(terminalRow).toBeVisible();
  await expect(picker.getByRole("row")).toHaveCount(1);
  expect((await state()).terminals).toHaveLength(0);
  await search.press("Enter");
  const confirmation = shell.page.getByRole("dialog", {
    name: "Reopen workspace?",
    exact: true,
  });
  await expect(confirmation).toContainText("Terminal archive");
  await expect(
    confirmation.getByRole("button", { name: "Cancel" }),
  ).toBeFocused();
  await confirmation.getByRole("button", { name: "Cancel" }).click();
  await expect(confirmation).toBeHidden();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Terminal archive");
  expect((await state()).terminals).toHaveLength(0);
  await terminalRow.click();
  await confirmation
    .getByRole("button", { name: "Reopen workspace", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await state()).terminals.find(
          (item) => item.paneId === terminal.paneId,
        )?.status,
    )
    .toBe("running");
  const restored = await state();
  const fresh = restored.terminals.find(
    (item) => item.paneId === terminal.paneId,
  )!;
  expect(fresh.id).not.toBe(terminal.id);
  expect(fresh.output).not.toContain("ARCHIVED_SHELL_MARKER");
  const panes = restored.workspaces.find(({ id }) => id === workspace)!.panes;
  expect(panes.find(({ id }) => id === terminal.paneId)).toMatchObject({
    kind: "terminal",
    terminalId: fresh.id,
  });
  expect(panes.find(({ id }) => id === handoff.paneId)).toMatchObject({
    kind: "terminal",
    terminalId: handoff.terminalId,
  });
  expect(
    restored.terminals.find(({ id }) => id === handoff.terminalId),
  ).toMatchObject({
    nativeConversationId: chat.id,
    status: "exited",
    pid: 0,
  });
  expect(
    restored.conversations.find(({ id }) => id === chat.id)?.handoffTerminalId,
  ).toBe(handoff.terminalId);
  await shell.cli("conversation", "reclaim", "--id", chat.id);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
});

test("A pending review opens through Overview by keyboard and mouse after closing its tab", async () => {
  const workspace = await shell.create("Review keyboard navigation");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const chat = await shell.newChat(workspace, "codex");
  const review = await shell.cli<{ reviewId: string; paneId: string }>(
    "review",
    "open-document",
    "--workspace",
    workspace,
    "--path",
    shell.file,
    "--conversation",
    chat.id,
  );
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    review.paneId,
  );
  expect((await shell.workspace(workspace)).activePaneId).toBe(chat.paneId);
  const overview = await shell.overview();
  const search = overview.getByRole("combobox");
  await search.fill("Codex: spec.md");
  await expect(search).toBeFocused();
  const row = overviewRow("review", review.reviewId);
  const resultCount = await overview.locator(".overview-item:visible").count();
  for (let step = 0; step < resultCount; step++) {
    if ((await row.getAttribute("aria-current")) === "true") break;
    await search.press("ArrowDown");
  }
  await expect(row).toHaveAttribute("aria-current", "true");
  await search.press("Enter");
  await expect(shell.page.locator(".review-body")).toBeVisible();
  const active = (await shell.cli<AppState>("state")).workspaces.find(
    (item) => item.id === workspace,
  )!;
  expect(
    active.panes.find((pane) => pane.id === active.activePaneId),
  ).toMatchObject({ kind: "review", reviewId: review.reviewId });
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    active.activePaneId,
  );
  await shell.overview();
  await overviewRow("review", review.reviewId).click();
  await expect(shell.page.locator(".review-body")).toBeVisible();
  expect(await shell.prompts()).toHaveLength(0);
});

async function palette() {
  await shell.page.keyboard.press(`${modifier}+Shift+P`);
  return shell.page.getByRole("dialog", {
    name: "Command palette",
    exact: true,
  });
}

test("Commands and Overview expose conversation management with exact targets", async () => {
  const first = await shell.create("Source command workspace");
  const chat = await shell.newChat(first, "codex");
  const second = await shell.create("Destination command workspace");
  const other = await shell.newChat(second, "codex");
  await shell.cli("conversation", "show", "--id", chat.id);
  let commands = await palette();
  for (const label of [
    "Rename conversation",
    "Move conversation to workspace...",
    "Close and remove from workspace",
    "Continue in CLI",
    "Session info...",
    "Close workspace",
  ])
    await expect(
      commands.getByRole("button", { name: label, exact: true }),
    ).toBeEnabled();
  await expect(
    commands.getByRole("button", { name: "Return to chat", exact: true }),
  ).toBeDisabled();
  await commands
    .getByRole("button", { name: "Rename conversation", exact: true })
    .click();
  const input = shell.page.getByRole("textbox", {
    name: "Conversation name",
    exact: true,
  });
  await expect(input).toBeFocused();
  await input.fill("Command renamed conversation");
  await input.press("Enter");
  await expect(overviewRow("conversation", chat.id)).toContainText(
    "Command renamed conversation",
  );
  await shell.page.keyboard.press("Escape");
  expect((await shell.state()).activeWorkspaceId).toBe(first);
  commands = await palette();
  await commands
    .getByRole("button", {
      name: "Move conversation to workspace...",
      exact: true,
    })
    .click();
  await shell.page
    .getByRole("dialog", {
      name: "Move conversation to workspace",
      exact: true,
    })
    .getByRole("button", { name: "Destination command workspace", exact: true })
    .click();
  await expect
    .poll(
      async () =>
        (await shell.cli<AppState>("state")).conversations.find(
          (item) => item.id === chat.id,
        )?.workspaceId,
    )
    .toBe(second);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  await overviewAction("conversation", chat.id, "Remove from workspace");
  await expect(overviewRow("conversation", chat.id)).toHaveCount(0);
  expect(
    (await shell.cli<AppState>("state")).conversations.some(
      (item) => item.id === other.id,
    ),
  ).toBe(true);
  await shell.cli("pane", "reopen", "--workspace", second);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  await overviewAction("workspace", first, "Close workspace");
  await expect
    .poll(async () =>
      (await shell.state()).workspaces.some((item) => item.id === first),
    )
    .toBe(false);
  expect((await shell.state()).activeWorkspaceId).toBe(second);
  expect(await shell.prompts()).toHaveLength(0);
});

test("Commands shares busy and queued-message guards with conversation context actions", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Command availability");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Hold command fixture [hold]");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  let commands = await palette();
  await expect(
    commands.getByRole("button", { name: "Continue in CLI", exact: true }),
  ).toBeDisabled();
  await expect(
    commands.getByRole("button", {
      name: "Close and remove from workspace",
      exact: true,
    }),
  ).toBeDisabled();
  const search = commands.getByRole("textbox", {
    name: "Filter commands",
    exact: true,
  });
  await search.fill("Rename");
  await search.press("ArrowDown");
  const selected = await search.getAttribute("aria-activedescendant");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await expect(search).toBeFocused();
  await expect(search).toHaveAttribute("aria-activedescendant", selected!);
  await search.fill("");
  await expect(
    commands.getByRole("button", { name: "Continue in CLI", exact: true }),
  ).toBeEnabled();
  await shell.page.keyboard.press("Escape");
  await shell.send(chat.id, "Second held command fixture [hold]");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  await shell.send(chat.id, "Queued command fixture");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  commands = await palette();
  await expect(
    commands.getByRole("button", { name: "Continue in CLI", exact: true }),
  ).toBeDisabled();
  await expect(
    commands.getByRole("button", { name: "Continue in CLI", exact: true }),
  ).toHaveAttribute("title", "Send or cancel queued messages first");
  await expect(
    commands.getByRole("button", { name: "Rename conversation", exact: true }),
  ).toBeEnabled();
});

test("Commands never retargets a removed conversation to another active chat", async () => {
  const first = await shell.create("Original command target");
  const chat = await shell.newChat(first, "codex");
  const second = await shell.create("Other active command target");
  const other = await shell.newChat(second, "codex");
  await shell.cli("conversation", "show", "--id", chat.id);
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(780, 650),
  );
  const commands = await palette();
  const search = commands.getByRole("textbox", {
    name: "Filter commands",
    exact: true,
  });
  await search.fill("Rename conversation");
  const rename = commands.getByRole("button", {
    name: "Rename conversation",
    exact: true,
  });
  await expect(rename).toBeEnabled();
  await shell.cli("workspace", "focus", "--id", second);
  await shell.cli("conversation", "remove", "--id", chat.id);
  await expect(rename).toBeDisabled();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Rename conversation");
  await shell.page.screenshot({
    path: test.info().outputPath("disabled-command-target.png"),
  });
  await search.press("Enter");
  await expect(
    shell.page.getByRole("textbox", { name: "Conversation name", exact: true }),
  ).toHaveCount(0);
  expect((await shell.inspect(other.id)).nativeId).toBe(other.nativeId);
  expect((await shell.state()).activeWorkspaceId).toBe(second);
});

test("Review labels prioritize the target and distinguish chats in tabs and Overview", async ({}, info) => {
  const workspace = await shell.create("Review origins");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const reviews = [];
  for (const prefix of ["Transport", "Storage"]) {
    const chat = await shell.newChat(workspace, "codex");
    const name =
      prefix +
      ": review the retry policy across all available modes for this workspace";
    await shell.cli("conversation", "rename", "--id", chat.id, "--name", name);
    const review = await shell.cli<{ reviewId: string; paneId: string }>(
      "review",
      "open-document",
      "--workspace",
      workspace,
      "--path",
      shell.file,
      "--conversation",
      chat.id,
    );
    const tab = shell.page.locator(
      `[role="tab"][data-tab-id="${review.paneId}"]`,
    );
    const title = name + ": spec.md";
    await expect(tab).toHaveAttribute("title", title);
    await expect(tab).toHaveAccessibleName(title);
    const parts = tab.locator(".tab-label span");
    expect(
      await parts.evaluateAll((nodes) =>
        nodes.map((n) => n.scrollWidth > n.clientWidth),
      ),
    ).toEqual([true, false]);
    reviews.push({ id: review.reviewId, title });
  }
  await shell.page.screenshot({ path: info.outputPath("review-tabs.png") });
  await shell.overview();
  for (const { id, title } of reviews) {
    const row = overviewRow("review", id);
    await expect(row).toHaveAttribute("title", title);
    await expect(row.locator(".overview-label")).toHaveText(title);
    await expect(row.locator(".overview-label span").last()).toHaveText(
      ": spec.md",
    );
  }
  await shell.page.screenshot({ path: info.outputPath("review-overview.png") });
});
