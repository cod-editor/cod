import { test, expect } from "@playwright/test";
import { ChatApp } from "./helpers/chat-fixture/harness";
import type { AppState } from "../../src/types";

let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.configure({ codex: { options: true }, kimi: { options: true } });
  await shell.start();
});
test.afterEach(async () => shell?.cleanup());

test("Chat tab icons match Overview and keyboard acknowledgement clears the completion color", async ({}, info) => {
  await shell.startManagedCodex({ options: true });
  const workspace = await shell.create("Inventory workspace");
  const cases = [
    { name: "Import", status: "working", description: "Working" },
    { name: "Verify", status: "ready", description: "Completed" },
    { name: "Review", status: "review", description: "Review requested" },
    { name: "Export", status: "failed", description: "Error" },
  ];
  const chats: (Awaited<ReturnType<ChatApp["newChat"]>> &
    (typeof cases)[number])[] = [];
  for (const scenario of cases) {
    const chat = await shell.newChat(workspace, "codex");
    await shell.cli(
      "conversation",
      "rename",
      "--id",
      chat.id,
      "--name",
      scenario.name,
    );
    await shell.cli(
      "conversation",
      "report-status",
      "--id",
      chat.id,
      "--status",
      scenario.status,
    );
    chats.push({ ...chat, ...scenario });
  }
  const state = await shell.cli<AppState>("state");
  const group = state.workspaces
    .find(({ id }) => id === workspace)!
    .groups!.find(({ paneIds }) => paneIds.includes(chats[0].paneId))!.id;
  for (const [index, chat] of chats.entries())
    await shell.cli(
      "pane",
      "move",
      "--workspace",
      workspace,
      "--id",
      chat.paneId,
      "--group",
      group,
      "--index",
      String(index),
    );
  const file = await shell.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    shell.file,
    "--group",
    group,
  );
  const browser = await shell.cli<{ paneId: string }>(
    "browser",
    "open",
    "--workspace",
    workspace,
    "--url",
    "about:blank",
    "--group",
    group,
  );
  for (const pane of [file, browser])
    await shell.cli(
      "pane",
      "move",
      "--workspace",
      workspace,
      "--id",
      pane.paneId,
      "--group",
      group,
    );
  await shell.cli(
    "pane",
    "focus",
    "--workspace",
    workspace,
    "--id",
    chats[0].paneId,
  );
  await shell.cli("group", "toggle-split", "--workspace", workspace);

  const tab = (paneId: string) =>
    shell.page.locator(`[role="tab"][data-tab-id="${paneId}"]`);
  const row = (id: string) =>
    shell.page.locator(
      `.overview-row[data-navigation-key="conversation:${id}"]`,
    );
  const color = (locator: ReturnType<typeof tab>) =>
    locator.evaluate((node) => getComputedStyle(node).color);
  await expect(tab(chats[0].paneId)).toHaveAttribute("aria-selected", "true");
  await expect(tab(chats[1].paneId)).toHaveAttribute("aria-selected", "false");
  await shell.page.screenshot({
    path: info.outputPath("chat-tab-attention.png"),
  });
  const overview = await shell.overview();
  for (const chat of chats) {
    const paneTab = tab(chat.paneId);
    await expect(row(chat.id)).toHaveAttribute("data-status", chat.status);
    await expect(paneTab).toHaveAccessibleDescription(chat.description);
    await expect(paneTab.locator(".icon")).toHaveCSS(
      "color",
      await color(row(chat.id).locator(".navigation-item-icon")),
    );
    await expect(paneTab.locator(".tab-label")).toHaveCSS(
      "color",
      await color(paneTab),
    );
  }
  for (const pane of [file, browser]) {
    const neighbor = tab(pane.paneId);
    await expect(neighbor.locator(".icon")).toHaveCSS(
      "color",
      await color(neighbor),
    );
  }
  await shell.page.screenshot({
    path: info.outputPath("chat-overview-attention.png"),
  });
  await overview
    .getByRole("combobox", { name: "Search Overview" })
    .press("Escape");
  await tab(chats[0].paneId).press("ArrowRight");
  const acknowledged = tab(chats[1].paneId);
  await expect(acknowledged).toBeFocused();
  await expect(acknowledged).toHaveAttribute("aria-selected", "true");
  await expect(acknowledged).not.toHaveAttribute("data-status", "ready");
  await expect(acknowledged.locator(".icon")).toHaveCSS(
    "color",
    await color(acknowledged),
  );
  await shell.overview();
  await expect(row(chats[1].id)).toHaveAttribute("data-status", "");
});

for (const via of ["keyboard", "pointer"] as const) {
  test(`Ready attention via ${via} acknowledges through UI and CLI, survives restart and returns only for a new completion`, async ({}, info) => {
    await shell.startManagedCodex({ options: true });
    const workspace = await shell.create(`${via} completion attention`);
    const chat = await shell.newChat(workspace, "codex");
    const row = () =>
      shell.page.locator(
        `.overview-row[data-navigation-key="conversation:${chat.id}"]`,
      );
    const workspaceRow = () =>
      shell.page.locator(
        `.overview-row[data-navigation-key="workspace:${workspace}"]`,
      );

    const quiet = async () => {
      await shell.overview();
      await expect(row()).toHaveAttribute("data-status", "");
      await expect(workspaceRow()).toHaveAttribute("data-status", "");
    };
    const ready = async () => {
      await shell.overview();
      await expect
        .poll(async () => (await shell.inspect(chat.id)).status)
        .toBe("ready");
      await expect(row()).toHaveAttribute("data-status", "ready");
      await expect(workspaceRow()).toHaveAttribute("data-status", "ready");
      await expect(row().locator(".overview-item")).toHaveAttribute(
        "aria-label",
        /Completed/,
      );
      await expect(workspaceRow().locator(".overview-item")).toHaveAttribute(
        "aria-label",
        /Completed/,
      );
    };
    await quiet();
    await shell.send(chat.id, "First completed answer");
    await ready();
    // Hold only the completed host operation's reply. Reopening the
    // picker supersedes keyboard focus while the first selection settles.
    await shell.app!.evaluate(({ ipcMain }, conversationId) => {
      const handlers = (
        ipcMain as unknown as {
          _invokeHandlers: Map<string, (...args: any[]) => unknown>;
        }
      )._invokeHandlers;
      const original = handlers.get("cod:invoke")!;
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        const result = await original(event, request);
        if (
          request.op === "conversation.show" &&
          request.id === conversationId
        ) {
          ipcMain.removeHandler("cod:invoke");
          ipcMain.handle("cod:invoke", original);
          await new Promise<void>((resolve) => {
            (globalThis as any).releaseOverviewShow = resolve;
          });
        }
        return result;
      });
    }, chat.id);
    if (via === "pointer") await row().locator(".overview-item").click();
    else {
      const overview = await shell.overview();
      await overview
        .getByRole("combobox", { name: "Search Overview" })
        .fill("First completed answer");
      await expect(row()).toHaveAttribute("aria-selected", "true");
      await overview
        .getByRole("combobox", { name: "Search Overview" })
        .press("Enter");
    }
    await expect
      .poll(() =>
        shell.app!.evaluate(
          () => typeof (globalThis as any).releaseOverviewShow,
        ),
      )
      .toBe("function");
    const nextOverview = await shell.overview();
    try {
      await quiet();
    } finally {
      await shell.app!.evaluate(() =>
        (globalThis as any).releaseOverviewShow(),
      );
    }
    await expect(
      nextOverview.getByRole("combobox", { name: "Search Overview" }),
    ).toBeFocused();
    await shell.cli("conversation", "options", "--id", chat.id);
    await quiet();
    await shell.stop();
    await shell.start();
    await quiet();
    await shell.cli("conversation", "options", "--id", chat.id);
    await quiet();
    await shell.send(chat.id, "Second completed answer");
    await ready();
    await shell.page.screenshot({
      path: info.outputPath(`${via}-new-completion-ready.png`),
    });
    await shell.stop();
    await shell.start();
    await ready();
    await shell.cli("conversation", "acknowledge", "--id", chat.id);
    await quiet();
    const before = await shell.cli<{ completionRevision?: number }>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    );
    await shell.send(chat.id, "[hold] Cancelled work is not a new result");
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("working");
    await shell.page.keyboard.press("Escape");
    await shell
      .pane(chat.paneId)
      .getByRole("button", { name: "Stop", exact: true })
      .click();
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("ready");
    await quiet();
    expect(
      (
        await shell.cli<{ completionRevision?: number }>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        )
      ).completionRevision,
    ).toBe(before.completionRevision);
  });
}

test("A new Codex turn shows Working through an older completed marker", async ({}, info) => {
  await shell.startManagedCodex({ options: true });
  const workspace = await shell.create("Export status fixture");
  const chat = await shell.newChat(workspace, "codex");
  const overview = await shell.overview();
  const rows = [`conversation:${chat.id}`, `workspace:${workspace}`].map(
    (key) => overview.locator(`.overview-row[data-navigation-key="${key}"]`),
  );
  const statuses = async (status: string, label?: RegExp) => {
    for (const row of rows) {
      await expect(row).toHaveAttribute("data-status", status);
      if (label)
        await expect(row.locator(".overview-item")).toHaveAccessibleName(label);
    }
  };
  await shell.send(chat.id, "First export complete");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    chat.id,
    "--status",
    "ready",
    "--source",
    "hook",
    "--context",
    "The first export completed",
  );
  await statuses("ready", /Completed: The first export completed/);

  await shell.configure({
    codex: {
      managedMessengerTrust: "trusted",
      options: true,
      steeringReply: true,
      finishSteeringReply: true,
    },
  });
  await shell.send(chat.id, "[hold] Verify the next export");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  await statuses("working", /Working/);
  await shell.cli("conversation", "acknowledge", "--id", chat.id);
  await statuses("working", /Working/);
  for (const row of rows) {
    await expect(row.locator(".overview-item")).not.toHaveAccessibleName(
      /The first export completed/,
    );
    await expect(row.locator(".navigation-item-icon")).toHaveCSS(
      "color",
      "rgb(133, 183, 255)",
    );
  }
  await shell.page.screenshot({
    path: info.outputPath("overview-working-after-completion.png"),
  });

  await shell.page.keyboard.press("Escape");
  const composer = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Finish verifying the next export");
  await composer.press("Enter");
  await shell.overview();
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await statuses("ready", /Completed/);
  expect(await shell.prompts()).toHaveLength(2);
  await shell.cli("conversation", "acknowledge", "--id", chat.id);
  await statuses("");
});

test("Acknowledgment and native lifecycle preserve explicit plugin review status", async () => {
  await shell.startManagedCodex({ options: true });
  const workspace = await shell.create("Explicit review attention");
  const chat = await shell.newChat(workspace, "codex");
  const row = () =>
    shell.page.locator(
      `.overview-row[data-navigation-key="conversation:${chat.id}"]`,
    );
  const workspaceRow = () =>
    shell.page.locator(
      `.overview-row[data-navigation-key="workspace:${workspace}"]`,
    );
  const reviewVisible = async () => {
    await shell.overview();
    await expect(row()).toHaveAttribute("data-status", "review");
    await expect(row().locator(".overview-item")).toHaveAttribute(
      "aria-label",
      /Review requested/,
    );
    await expect(row().locator(".navigation-item-icon")).toBeVisible();
    await expect(workspaceRow()).toHaveAttribute("data-status", "review");
    await expect(workspaceRow().locator(".overview-item")).toHaveAttribute(
      "aria-label",
      /Review requested/,
    );
    await expect(workspaceRow().locator(".navigation-item-icon")).toBeVisible();
  };
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    chat.id,
    "--status",
    "review",
  );
  await reviewVisible();
  await row().locator(".overview-item").click();
  await reviewVisible();
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    chat.id,
    "--status",
    "ready",
    "--source",
    "hook",
  );
  await shell.cli("conversation", "options", "--id", chat.id);
  await shell.send(
    chat.id,
    "Complete native work while review is still pending",
  );
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await reviewVisible();
  await shell.stop();
  await shell.start();
  await reviewVisible();
  expect(
    (
      await shell.cli<{ taskStatus?: string }>(
        "conversation",
        "inspect",
        "--id",
        chat.id,
      )
    ).taskStatus,
  ).toBe("review");
  await shell.cli(
    "conversation",
    "report-status",
    "--id",
    chat.id,
    "--status",
    "ready",
  );
  await expect(row()).toHaveAttribute("data-status", "ready");
  await shell.cli("conversation", "acknowledge", "--id", chat.id);
  await expect(row()).toHaveAttribute("data-status", "");
});
