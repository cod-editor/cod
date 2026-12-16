import { test, expect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { modifier } from "./helpers/workspace-app";
import type { AppState } from "../../src/types";

async function pasteFixtureImage(app: ChatApp) {
  await app.app!.evaluate(async ({ clipboard, nativeImage, ClipboardItem }) => {
    const image = nativeImage.createFromBitmap(Buffer.alloc(8 * 8 * 4, 180), {
      width: 8,
      height: 8,
    });
    await clipboard.write([
      new ClipboardItem({
        "image/png": new Blob([new Uint8Array(image.toPNG())], {
          type: "image/png",
        }),
      }),
    ]);
  });
  await app.page.keyboard.press(`${modifier}+V`);
}

test("Fresh Codex drafts show configured model and effort before the first send", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const draft = "[messenger-media-fixture] Check the configured defaults";
  const reply = "The configured defaults were applied.";
  try {
    await app.startManagedCodex({
      options: true,
      multipleModels: true,
      reasoningOptions: true,
      alternateReasoning: true,
      configuredDraftModel: "fixture-alternate",
      configuredDraftReasoning: "xhigh",
      messengerMedia: { [draft]: { text: reply, final: true } },
    });
    const workspace = await app.create("Configured draft defaults");
    await app.command("New chat");
    const draftWorkspace = (await app.cli<AppState>("state")).workspaces.find(
      (item) => item.id === workspace,
    )!;
    const paneId = draftWorkspace.activePaneId;
    const pane = app.pane(paneId);
    const model = pane.getByRole("button", { name: "Model", exact: true });
    const effort = pane.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeFocused();
    await expect(model).toHaveText("Alternate fixture");
    await expect(effort).toHaveText("Extra high");
    await expect(model).toHaveAccessibleDescription("Alternate fixture");
    const reads = async () =>
      (await app.records()).filter(
        ({ message }) => message?.method === "model/list",
      );
    const requests = await reads();
    expect(requests.length).toBeGreaterThan(0);
    const providerSessions = async () =>
      (await app.records()).filter(({ message }) =>
        ["thread/start", "thread/resume"].includes(message?.method ?? ""),
      );
    expect(await providerSessions()).toHaveLength(0);
    expect(await app.prompts()).toHaveLength(0);

    await input.fill(draft);
    await input.press("Home");
    await input.press("ArrowRight");
    await app.cli(
      "file",
      "open",
      "--workspace",
      workspace,
      "--path",
      app.file,
      "--group",
      draftWorkspace.activeGroupId,
      "--source-pane",
      paneId,
      "--focus",
      "true",
    );
    await expect(input).toBeHidden();
    await app.cli("pane", "focus", "--workspace", workspace, "--id", paneId);
    await expect(model).toHaveText("Alternate fixture");
    await expect(effort).toHaveText("Extra high");
    await expect(input).toHaveValue(draft);
    expect(await reads()).toEqual(requests);
    expect(
      (await app.cli<AppState>("state")).workspaces.find(
        (item) => item.id === workspace,
      )?.chatDrafts?.[paneId]?.initialSelection,
    ).toBeUndefined();
    expect(await providerSessions()).toHaveLength(0);

    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    await expect
      .poll(async () =>
        (await app.records()).some(
          ({ message }) =>
            message?.method === "config/read" &&
            message.params?.cwd === app.folders[0],
        ),
      )
      .toBe(true);
    await expect(model).toHaveText("Alternate fixture");
    await model.press("Enter");
    const configuredChoice = app.page
      .getByRole("dialog", { name: "Actions", exact: true })
      .getByRole("button", { name: "Use provider default", exact: true });
    await expect(configuredChoice).toHaveAttribute("aria-pressed", "true");
    await configuredChoice.press("Escape");
    await expect(model).toBeFocused();

    for (const [width, height] of [
      [1280, 800],
      [760, 680],
    ]) {
      await app.app!.evaluate(
        ({ BrowserWindow }, [width, height]) =>
          BrowserWindow.getAllWindows()[0].setContentSize(width, height),
        [width, height],
      );
      await expect.poll(() => app.page.evaluate(() => innerWidth)).toBe(width);
      expect(
        await pane.locator(".model-choices").evaluate((choices) => {
          const composer = choices
            .closest(".composer")!
            .getBoundingClientRect();
          return [...choices.querySelectorAll("button")].every(
            (button) => button.getBoundingClientRect().right <= composer.right,
          );
        }),
      ).toBe(true);
      await app.page.screenshot({
        path: info.outputPath(`draft-configured-${width}.png`),
      });
    }
    await input.press(`${modifier}+Enter`);
    await expect(app.page.getByText(reply, { exact: true })).toBeVisible();
    expect(await providerSessions()).toHaveLength(1);
    const params = (await app.prompts()).at(-1)?.message?.params;
    expect(params?.model).toBeUndefined();
    expect(params?.effort).toBeUndefined();
  } finally {
    await app.cleanup();
  }
});

test("An unsent Codex draft selects model and effort for its first actual turn", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const draft = "[messenger-media-fixture] Summarize the invented report";
  const reply = "The invented report summary is ready.";
  const catalog = {
    options: true,
    multipleModels: true,
    reasoningOptions: true,
    alternateReasoning: true,
    messengerMedia: {
      [`${draft}[Image 1][Image 1]`]: { text: reply, final: true },
    },
  };
  const menu = () => app.page.getByRole("dialog", { name: "Actions" });
  const pick = (name: string) =>
    menu().getByRole("button", { name, exact: true });
  const findDraft = (paneId: string) => {
    const pane = app.pane(paneId);
    return {
      model: pane.getByRole("button", { name: "Model", exact: true }),
      effort: pane.getByRole("button", {
        name: "Reasoning effort",
        exact: true,
      }),
      provider: pane.getByRole("button", { name: "Provider", exact: true }),
      input: pane.getByRole("textbox", { name: "Message", exact: true }),
      images: pane.locator(".composer-images img"),
    };
  };
  const requests = async (method: string) =>
    (await app.records()).filter((item) => item.message?.method === method);

  try {
    await app.startManagedCodex();
    const workspace = await app.create("Draft model verification");
    const saved = () => app.cli<AppState>("state");
    const draftSelections = async () =>
      (await saved()).workspaces.find((item) => item.id === workspace)
        ?.chatDrafts;
    const paneId = (await app.workspace(workspace)).activePaneId;
    let first = findDraft(paneId);
    await expect(first.model).toHaveText("Model");
    await expect(first.effort).toHaveText("Effort");
    await expect
      .poll(async () => (await requests("model/list")).length)
      .toBeGreaterThan(0);
    expect(await requests("thread/start")).toHaveLength(0);
    expect(
      (await draftSelections())?.[paneId]?.initialSelection,
    ).toBeUndefined();
    await app.page.screenshot({
      path: info.outputPath("draft-model-unopened.png"),
    });

    await first.input.fill(draft);
    await pasteFixtureImage(app);
    await expect(first.images).toHaveCount(1);
    const text = await first.input.inputValue();
    const original = () => draftSelections().then((drafts) => drafts?.[paneId]);
    await expect.poll(original).toMatchObject({
      text,
      images: [expect.objectContaining({ mimeType: "image/png" })],
    });

    await first.model.click();
    await expect(
      app.page
        .getByRole("status")
        .filter({ hasText: "Could not load Codex choices" }),
    ).toBeVisible();
    await expect(first.model).toBeFocused();
    await expect(first.input).toHaveValue(text);
    await expect(first.images).toHaveCount(1);
    expect(await requests("thread/start")).toHaveLength(0);
    expect(await app.prompts()).toHaveLength(0);

    await app.configureManagedCodex(catalog);
    await first.model.press("Enter");
    await expect(pick("Fixture model")).toBeVisible();
    await expect(pick("Use provider default")).toBeFocused();
    await app.page.screenshot({
      path: info.outputPath("draft-model-picker.png"),
    });
    await pick("Use provider default").press("Escape");
    await expect(first.model).toBeFocused();
    await expect(menu()).toHaveCount(0);
    expect(await requests("thread/start")).toHaveLength(0);
    expect(await app.prompts()).toHaveLength(0);

    await first.model.click();
    await pick("Alternate fixture").click();
    await expect(first.model).toHaveText("Alternate fixture");
    await expect(first.model).toBeFocused();
    await first.effort.click();
    await expect(pick("Extra high")).toBeVisible();
    await expect(pick("Low")).toHaveCount(0);
    await pick("Extra high").click();
    await expect(first.effort).toHaveText("Extra high");
    await expect(first.effort).toBeFocused();

    const child = await app.cli<{ paneId: string }>(
      "pane",
      "new",
      "--workspace",
      workspace,
      "--same-as",
      paneId,
      "--focus",
      "true",
    );
    let second = findDraft(child.paneId);
    await expect(second.input).toHaveValue("");
    await expect(second.images).toHaveCount(0);
    expect((await draftSelections())?.[child.paneId].initialSelection).toEqual({
      model: "fixture-alternate",
      reasoning: "xhigh",
    });
    await second.model.click();
    await expect(pick("Alternate fixture")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await pick("Alternate fixture").press("Escape");
    await second.provider.click();
    await expect(pick("Kimi")).toBeDisabled();
    await pick("Codex").press("Escape");
    await expect(second.provider).toBeFocused();
    await second.effort.click();
    await pick("Use provider default").click();
    await expect
      .poll(
        async () => (await draftSelections())?.[child.paneId]?.initialSelection,
      )
      .toEqual({ model: "fixture-alternate" });
    await second.model.click();
    await pick("Use provider default").click();
    await expect(second.model).toHaveText("Fixture model");
    await expect(second.effort).toHaveText("Medium");
    expect(
      (await draftSelections())?.[child.paneId]?.initialSelection,
    ).toBeUndefined();
    expect((await saved()).conversations).toHaveLength(0);
    expect(await requests("thread/start")).toHaveLength(0);
    expect(await app.prompts()).toHaveLength(0);

    await app.cli("pane", "focus", "--workspace", workspace, "--id", paneId);
    expect(await original()).toMatchObject({ text, images: expect.any(Array) });
    await app.stop();
    await app.start();
    first = findDraft(paneId);
    second = findDraft(child.paneId);
    expect(await original()).toMatchObject({ text, images: expect.any(Array) });
    await expect(first.input).toHaveValue(text);
    await expect(first.images).toHaveCount(1);
    await expect(first.effort).toHaveText("Extra high");
    expect(await requests("thread/start")).toHaveLength(0);

    // Render a full, narrow window with the draft beside another tab group.
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(760, 680),
    );
    await app.cli(
      "group",
      "ensure",
      "--workspace",
      workspace,
      "--side",
      "right",
    );
    await app.cli("pane", "focus", "--workspace", workspace, "--id", paneId);
    await first.effort.click();
    await expect(pick("Extra high")).toBeFocused();
    await app.page.screenshot({
      path: info.outputPath("draft-effort-picker-narrow.png"),
    });
    await pick("Extra high").press("Escape");

    await first.input.press(`${modifier}+Enter`);
    await expect.poll(async () => (await app.prompts()).length).toBe(1);
    const submitted = (await app.prompts())[0].message?.params;
    expect(submitted).toMatchObject({
      model: "fixture-alternate",
      effort: "xhigh",
      input: expect.arrayContaining([
        expect.objectContaining({ type: "image" }),
      ]),
    });
    expect(await requests("thread/start")).toHaveLength(1);
    await expect(app.page.getByText(reply, { exact: true })).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("existing-chat-model-reference.png"),
    });

    await app.cli(
      "pane",
      "focus",
      "--workspace",
      workspace,
      "--id",
      child.paneId,
    );
    await second.model.click();
    await expect(pick("Use provider default")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await pick("Use provider default").press("Escape");
    await second.input.fill("Send with native defaults");
    await second.input.press(`${modifier}+Enter`);
    await expect.poll(async () => (await app.prompts()).length).toBe(2);
    const defaults = (await app.prompts())[1].message?.params;
    expect(defaults).not.toHaveProperty("model");
    expect(defaults).not.toHaveProperty("effort");
  } finally {
    await app.cleanup();
  }
});

test("An agent moves its existing conversation during a turn without losing the user's draft or review", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const config = {
    moveFolder: app.folders[0],
    moveFile: app.file,
    moveName: "Report implementation",
    moveNow: false,
  };
  const state = () => app.cli<AppState>("state");
  try {
    await app.startManagedCodex(config);
    const initial = await state();
    expect(initial.workspaces).toHaveLength(1);
    expect(initial.conversations).toHaveLength(0);
    const source = initial.activeWorkspaceId!;
    const firstView = initial.workspaces[0].activePaneId;
    const composer = () => app.pane(firstView).locator(".composer textarea");
    await composer().fill(
      "Prepare a review, then create a workspace and move this same session there. [move-workspace]",
    );
    await composer().press(`${modifier}+Enter`);
    await expect
      .poll(async () =>
        (await app.records()).some((r) => r.event === "move-prepared"),
      )
      .toBe(true);
    const prepared = (await app.records()).find(
      (r) => r.event === "move-prepared",
    ) as unknown as {
      conversation: string;
      review: { paneId: string; reviewId: string };
    };
    const conversation = (await state()).conversations.find(
      (c) => c.id === prepared.conversation,
    )!;
    expect(conversation.paneId).toBe(firstView);
    const nativeId = conversation.nativeId;
    const before = await app.cli<{ workspace: unknown }>(
      "context",
      "--conversation",
      conversation.id,
    );
    expect(before.workspace).toMatchObject({ id: source });
    const review = app.pane(prepared.review.paneId);
    await review
      .getByRole("textbox", { name: "Review source", exact: true })
      .focus();
    await app.page.keyboard.press(`${modifier}+Shift+M`);
    await review
      .getByRole("textbox", { name: "Comment", exact: true })
      .fill("Keep this private note through relocation.");
    await app.app!.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "review.comment-add")
          await new Promise((resolve) => setTimeout(resolve, 600));
        return original(event, request);
      });
    });
    await review
      .getByRole("button", { name: "Save comment", exact: true })
      .click();
    await composer().fill("The next request stays with this session.");
    await expect(
      review.getByLabel("Draft comment", { exact: true }),
    ).toContainText("Keep this private note through relocation.");
    await expect(composer()).toBeFocused();
    await pasteFixtureImage(app);
    await expect(
      app.pane(firstView).locator(".composer-images img"),
    ).toHaveCount(1);
    await expect
      .poll(
        async () =>
          (await state()).workspaces.find((w) => w.id === source)?.activePaneId,
      )
      .toBe(firstView);
    await app.configureManagedCodex({ ...config, moveNow: true });
    await expect
      .poll(async () =>
        (await app.records()).some((r) => r.event === "conversation-moved"),
      )
      .toBe(true);
    const moved = (await app.records()).find(
      (r) => r.event === "conversation-moved",
    ) as unknown as { target: string };
    await expect
      .poll(async () => (await state()).activeWorkspaceId)
      .toBe(moved.target);
    await expect
      .poll(async () => (await app.inspect(conversation.id)).status)
      .toBe("ready");
    const current = await state();
    const target = current.workspaces.find((w) => w.id === moved.target)!;
    expect(current.conversations).toHaveLength(1);
    expect(current.conversations[0]).toMatchObject({
      id: conversation.id,
      nativeId,
      workspaceId: moved.target,
      paneId: firstView,
      cwd: conversation.cwd,
    });
    expect(target.panes.filter((p) => p.kind === "conversation")).toHaveLength(
      1,
    );
    expect(target.panes.some((p) => p.id === prepared.review.paneId)).toBe(
      true,
    );
    expect(target.panes.some((p) => p.kind === "document" && p.draftChat)).toBe(
      false,
    );
    expect(
      (await app.records()).filter((record) =>
        ["thread/start", "thread/resume"].includes(
          record.message?.method ?? "",
        ),
      ),
    ).toHaveLength(1);
    await expect(composer()).toHaveValue(
      "The next request stays with this session.[Image 1]",
    );
    await expect(
      app.pane(firstView).locator(".composer-images img"),
    ).toHaveCount(1);
    const after = await app.cli<{ workspace: unknown; conversation: unknown }>(
      "context",
      "--conversation",
      conversation.id,
    );
    expect(after.workspace).toMatchObject({
      id: moved.target,
      name: config.moveName,
    });
    expect(after.conversation).toMatchObject({
      id: conversation.id,
      nativeId,
      cwd: conversation.cwd,
    });
    await app.cli("review", "show", "--id", prepared.review.reviewId);
    await expect(
      app
        .pane(prepared.review.paneId)
        .getByLabel("Draft comment", { exact: true }),
    ).toContainText("Keep this private note through relocation.");
    await composer().focus();
    await composer().press(`${modifier}+Enter`);
    await expect.poll(async () => (await app.prompts()).length).toBe(2);
    await expect
      .poll(async () => (await app.inspect(conversation.id)).status)
      .toBe("ready");
    expect((await app.prompts()).at(-1)?.nativeId).toBe(nativeId);
    await expect(
      app.pane(firstView).getByRole("status", {
        name: "Conversation status",
        exact: true,
        includeHidden: true,
      }),
    ).toHaveText("");
    await expect(app.page.getByText(/Pane not found:/)).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("same-session-after-move.png"),
    });
    await app.stop();
    await app.start();
    expect((await state()).conversations).toHaveLength(1);
    expect((await state()).conversations[0]).toMatchObject({
      id: conversation.id,
      nativeId,
      workspaceId: moved.target,
    });
    expect(
      (await app.inspect(conversation.id)).messages
        .map(({ text }) => text)
        .join("\n"),
    ).toContain("Turn continued.");
    await expect(app.pane(firstView)).toContainText(
      "The next request stays with this session.",
    );
    await expect(
      app
        .pane(prepared.review.paneId)
        .getByLabel("Draft comment", { exact: true }),
    ).toContainText("Keep this private note through relocation.");
    await app.command("New workspace");
    await expect(app.page.getByRole("dialog")).toHaveCount(0);

    const unrelated = (await state()).activeWorkspaceId;
    const otherComposer = app.page.locator(".composer textarea");
    await otherComposer.fill("Do not disturb this other task.");
    await app.cli(
      "conversation",
      "move",
      "--id",
      conversation.id,
      "--workspace",
      source,
      "--follow",
      "false",
    );
    expect((await state()).activeWorkspaceId).toBe(unrelated);
    await expect(otherComposer).toHaveValue("Do not disturb this other task.");
    await expect(otherComposer).toBeFocused();
    expect((await state()).conversations[0]).toMatchObject({
      id: conversation.id,
      nativeId,
      workspaceId: source,
    });
  } finally {
    await app.cleanup();
  }
});

test("Native session commands inspect without inference and saved explicit skills keep their native path", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const skillPath = app.folders[0] + "/first/SKILL.md",
    duplicateSkillPath = app.folders[0] + "/second/SKILL.md";
  const inspection = { nativeInspection: true, skillPath, duplicateSkillPath };
  try {
    await app.startManagedCodex(inspection);
    const composer = () => app.page.locator(".composer textarea");
    await composer().fill("/status");
    await composer().press(`${modifier}+Enter`);
    const status = app.page.getByRole("dialog", {
      name: "Session status",
      exact: true,
    });
    await expect(status).toContainText("12%");
    await expect(status).toContainText("34%");
    await expect(status.getByRole("textbox")).toHaveCount(0);
    expect(await app.prompts()).toHaveLength(0);
    const conversation = (await app.cli<AppState>("state")).conversations[0];
    await expect(status).toContainText(conversation.nativeId!);
    await status.locator("dd").first().click({ clickCount: 3 });
    await app.page.keyboard.press(`${modifier}+C`);
    const copied = await app.app!.evaluate(
      async ({ clipboard }) => await clipboard.readText(),
    );
    expect(copied.trim()).toBe(conversation.nativeId);
    expect(conversation.messages.filter((m) => m.role === "user")).toHaveLength(
      0,
    );
    const rejected = await app.raw(
      "conversation",
      "send",
      "--id",
      conversation.id,
      "--text",
      "/status",
    );
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain("native-inspect");
    expect(await app.prompts()).toHaveLength(0);

    await app.page.screenshot({
      path: info.outputPath("native-status-no-inference.png"),
    });
    await status.getByRole("button", { name: "Done", exact: true }).click();
    await composer().fill("Retain this draft while I inspect the provider.");
    await pasteFixtureImage(app);
    const openSection = async (section: string) => {
      await app.page
        .locator(".composer-actions")
        .click({ button: "right", position: { x: 5, y: 5 } });
      await app.page
        .getByRole("button", { name: "Session commands...", exact: true })
        .click();
      const commands = app.page.getByRole("dialog", {
        name: "Session commands",
      });
      await expect(
        commands.getByRole("button", { name: "/skills", exact: true }),
      ).toHaveCount(0);
      if (section === "config")
        await app.page.screenshot({
          path: info.outputPath("native-session-commands-without-skills.png"),
        });
      await commands
        .getByRole("button", { name: `/${section}`, exact: true })
        .click();
      return app.page.getByRole("dialog", {
        name: `Session ${section}`,
        exact: true,
      });
    };
    const config = await openSection("config");
    await expect(config).toContainText("fixture-model");
    await expect(config).not.toContainText(
      /MUST_NOT_RENDER|model_reasoning_effort|sandbox_mode/,
    );
    await expect(config.getByRole("textbox")).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("native-readonly-settings.png"),
    });
    await config.getByRole("button", { name: "Done", exact: true }).click();
    const plugins = await openSection("plugins");
    await expect(plugins).toContainText("Invented plugin");
    await app.page.screenshot({
      path: info.outputPath("native-readonly-plugins.png"),
    });
    await expect(
      plugins.getByRole("button", { name: /Invented plugin/ }),
    ).toHaveCount(0);
    await plugins.getByRole("button", { name: "Done", exact: true }).click();
    const agents = await openSection("agents");
    await expect(agents).toContainText("Invented reviewer");
    await expect(agents).not.toContainText("MUST_NOT_RENDER_FOREIGN");
    await agents.getByRole("button", { name: "Done", exact: true }).click();
    expect(await app.prompts()).toHaveLength(0);
    await app.configureManagedCodex({ nativeInspection: false });
    const unavailable = await openSection("plugins");
    await expect(unavailable).toContainText("inspection unavailable");
    await app.page.screenshot({
      path: info.outputPath("native-inspection-unavailable.png"),
    });
    await app.page.keyboard.press("Escape");
    await expect(composer()).toHaveValue(
      "Retain this draft while I inspect the provider.[Image 1]",
    );
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    await app.configureManagedCodex(inspection);
    const skill = { name: "fixture-review", path: duplicateSkillPath };
    const inspectionResult = await app.cli<{
      entries: Array<{ skill?: typeof skill }>;
    }>(
      "conversation",
      "native-inspect",
      "--id",
      conversation.id,
      "--section",
      "skills",
    );
    expect(inspectionResult.entries.map((entry) => entry.skill)).toContainEqual(
      skill,
    );
    const savedText =
      "Retain this draft while I inspect the provider.[Image 1] $fixture-review";
    await app.cli(
      "conversation",
      "composer",
      "--workspace",
      conversation.workspaceId,
      "--pane-id",
      conversation.paneId,
      "--text",
      savedText,
      "--skills",
      JSON.stringify([skill]),
    );
    await expect(composer()).toHaveValue(savedText);
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    expect(await app.prompts()).toHaveLength(0);
    await app.stop();
    await app.start();
    await expect(composer()).toHaveValue(savedText);
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    const beforeSend = (await app.records()).length;
    await composer().press(`${modifier}+Enter`);
    await expect.poll(async () => (await app.prompts()).length).toBe(1);
    await expect
      .poll(async () => (await app.inspect(conversation.id)).status)
      .toBe("ready");
    const input = (await app.prompts())[0].message?.params?.input as Array<{
      type: string;
      name?: string;
      path?: string;
    }>;
    expect(input.filter((part) => part.type === "skill")).toEqual([
      { type: "skill", name: "fixture-review", path: duplicateSkillPath },
    ]);
    const records = await app.records();
    const sessionProcesses = new Set(
      records
        .filter(({ message }) =>
          ["thread/start", "thread/resume"].includes(message?.method ?? ""),
        )
        .map(({ pid }) => pid),
    );
    const configRequests = (trace: typeof records) =>
      trace.filter(({ message }) => message?.method?.startsWith("config/"));
    expect(
      configRequests(records).every(
        ({ message }) => message?.method === "config/read",
      ),
    ).toBe(true);
    const sessionConfigReads = (trace: typeof records) =>
      configRequests(trace)
        .filter(({ pid }) => sessionProcesses.has(pid))
        .map(({ message }) => message?.method);
    expect(sessionConfigReads(records.slice(0, beforeSend))).toEqual([
      "config/read",
    ]);
    const admission = records.slice(beforeSend);
    expect(sessionConfigReads(admission)).toEqual(["config/read"]);
    expect(admission.map(({ message }) => message?.method)).toEqual(
      expect.arrayContaining(["mcpServerStatus/list", "hooks/list"]),
    );
  } finally {
    await app.cleanup();
  }
});

test("Fresh workspace opens an empty right pane without duplicating its existing chat", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    const initial = await app.cli<AppState>("state");
    const workspace = initial.workspaces[0];
    const draft = workspace.activePaneId;
    const split = () =>
      app.page.getByRole("button", { name: "Toggle split view", exact: true });
    const neutral = "rgb(169, 175, 188)";
    const blue = "rgb(97, 175, 239)";
    const expectSplit = async (
      description: string,
      pressed: boolean,
      leftFill: string,
      rightFill: string,
    ) => {
      const button = split();
      await expect(button).toHaveAccessibleDescription(description);
      await expect(button).toHaveAttribute("aria-pressed", String(pressed));
      await expect(button.locator(".split-left")).toHaveCSS("fill", leftFill);
      await expect(button.locator(".split-right")).toHaveCSS("fill", rightFill);
      await expect(button.locator(".split-outline")).toHaveCSS(
        "stroke",
        neutral,
      );
      const divider = button.locator(".split-divider");
      if (pressed) await expect(divider).toHaveCSS("display", "none");
      else await expect(divider).not.toHaveCSS("display", "none");
    };
    await expect(split()).toBeEnabled();
    await expectSplit("No split", false, "none", "none");
    const composer = app.pane(draft).locator(".composer textarea");
    await composer.fill("Keep the only conversation draft.");
    await app.page.screenshot({
      path: info.outputPath("fresh-toggle-split.png"),
    });
    await split().click();
    await expectSplit("Both panes visible · Focus left", true, blue, neutral);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Keep the only conversation draft.");
    const opened = await app.cli<AppState>("state");
    expect(opened.conversations).toHaveLength(0);
    expect(opened.terminals).toHaveLength(0);
    expect(opened.workspaces[0].panes.map((pane) => pane.kind)).toContain(
      "empty",
    );
    await app.page.keyboard.press("Alt+2");
    await expectSplit("Both panes visible · Focus right", true, neutral, blue);
    await expect(split()).toMatchAriaSnapshot(
      '- button "Toggle split view" [pressed]',
    );
    await split().screenshot({
      path: info.outputPath("split-right-focused.png"),
    });
    await composer.click();
    await expectSplit("Both panes visible · Focus left", true, blue, neutral);
    await app.page.keyboard.press("Alt+2");
    await expectSplit("Both panes visible · Focus right", true, neutral, blue);
    await app.page.keyboard.press("Shift+Escape");
    await expectSplit(
      "Only right pane visible · Focus right",
      false,
      "none",
      blue,
    );
    await expect(composer).toBeHidden();
    await app.stop();
    await app.start();
    const restored = app.pane(draft).locator(".composer textarea");
    await expect(restored).toBeHidden();
    await expectSplit(
      "Only right pane visible · Focus right",
      false,
      "none",
      blue,
    );
    await split().press("Enter");
    await expectSplit("Both panes visible · Focus right", true, neutral, blue);
    await app.page.keyboard.press("Shift+Escape");
    await expectSplit(
      "Only right pane visible · Focus right",
      false,
      "none",
      blue,
    );
    await app.page.keyboard.press("Alt+1");
    await expectSplit(
      "Only left pane visible · Focus left",
      false,
      blue,
      "none",
    );
    await expect(restored).toBeFocused();
    await expect(restored).toHaveValue("Keep the only conversation draft.");
    await expect(app.page.locator(".tab-group:visible")).toHaveCount(1);
    await app.page.screenshot({
      path: info.outputPath("empty-material-restored-chat.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("Explicit agent messages keep their own command history through reopen", async ({}, info) => {
  const app = new ChatApp();
  const instruction = "Choose Keep Open to continue.";
  const nativeInstruction = "Read the provider-only scope note.";
  const reply = "The invented files are ready to review.";
  await app.prepare();
  try {
    await app.startManagedCodex({
      extraTools: 3,
      completeForegroundCommand: true,
      commentaryBetweenTools: nativeInstruction,
      messengerBetweenTools: instruction,
      messengerActivityFinal: reply,
      interactiveQuestion: true,
      finalDelayMs: 4000,
      options: true,
      reasoningOptions: true,
      narrative:
        "I checked how report exports are assembled. The API already applies account permissions before selecting rows, so the export should reuse that query rather than create a second filtering path.\n\nThe remaining decision is the size limit. I suggest keeping the first version synchronous for small reports and returning a useful error when the result is too large. The existing browser page can keep its filters while the request runs.\n\nI will add coverage for an empty report, quoted CSV values and a request from an account that cannot access the report. After that I will inspect the diff before asking you to review the document.",
    });
    const composer = app.page.locator(".composer textarea");
    await composer.fill("Search and inspect the invented files.");
    await composer.press(`${modifier}+Enter`);
    const transcript = app.page.locator(".transcript");
    const progressText = transcript.getByText(instruction, { exact: true });
    await expect(progressText).toBeAttached();
    const workRow = app.page.locator(".chat-work-row");
    const working = workRow.getByRole("status", { name: "Turn activity" });
    await expect(working).toHaveText("Working");
    await expect(workRow.locator(".chat-work-clock")).toHaveText(/\d+s/);
    await app.page.screenshot({
      path: info.outputPath("working-in-turn-activity.png"),
    });
    const groups = transcript.locator(":scope > details.turn-activity");
    await expect(groups).toHaveCount(0);
    const command = workRow.getByRole("button", {
      name: "Working",
      exact: true,
    });
    await expect(progressText).toBeVisible();
    await expect(
      transcript
        .locator(":scope > .assistant")
        .filter({ hasText: instruction }),
    ).toHaveCount(1);
    await expect(working).toHaveCount(1);
    expect(await working.evaluate((node) => !!node.closest("summary"))).toBe(
      false,
    );
    await command.press("Enter");
    const calls = workRow.getByRole("list", {
      name: "Current activity",
    });
    await expect(calls.locator("li > strong")).toHaveText([
      "echo invented-tool",
      "echo invented-extra-0",
      "echo invented-extra-1",
      "echo invented-extra-2",
    ]);
    await expect(calls.locator("li > div")).toHaveText(
      Array(4).fill("Completed"),
    );
    await app.page.screenshot({
      path: info.outputPath("working-between-commands.png"),
    });
    await expect(command).toBeFocused();
    await expect(progressText).toBeVisible();
    await expect(workRow.locator(".chat-work-clock")).toHaveText(/[1-9]\d*s/);
    await app.page.keyboard.press("Escape");
    await expect(calls).toHaveCount(0);
    await expect(command).toBeFocused();
    await expect(transcript.locator(":scope > .tool-activity")).toHaveCount(0);
    await expect(
      app.page.locator(".chat-body > .conversation-status"),
    ).toBeHidden();
    const liveState = await app.cli<AppState>("state");
    const conversationId = liveState.conversations[0].id;
    await expect(working).toHaveCount(0);
    await expect(groups).toHaveCount(0);
    const completed = await app.cli<
      import("../../src/types").ConversationState
    >("conversation", "inspect", "--id", conversationId);
    expect(
      completed.tools
        .map(({ details }) => (details as { command?: string }).command)
        .filter(Boolean),
    ).toEqual([
      "echo invented-tool",
      "echo invented-extra-0",
      "echo invented-extra-1",
      "echo invented-extra-2",
    ]);
    await expect(transcript.getByText(reply, { exact: true })).toBeVisible();
    await expect(progressText).toBeVisible();
    const replyHistory = (message: string) =>
      app.page
        .locator(".chat-message.assistant")
        .filter({ hasText: message })
        .getByRole("button", { name: /Codex · .* command history/ });
    const previousCommands = () =>
      app.page.getByRole("list", { name: /^Commands for Codex/ });
    await expect(replyHistory(instruction)).toHaveCount(0);
    await expect(replyHistory(reply)).toBeVisible();
    const question = app.page.getByText(
      "Should the report include archived rows?",
      { exact: true },
    );
    await expect(question).toBeVisible();
    expect(
      await question.evaluate((node) => !!node.closest(".turn-activity")),
    ).toBe(false);
    await app.page.screenshot({
      path: info.outputPath("populated-collapsed-turn.png"),
    });
    const nativeText = (await app.inspect(conversationId)).messages
      .map(({ text }) => text)
      .join("\n");
    expect(nativeText).toContain("I checked how report exports are assembled");
    expect(nativeText).toContain(
      "STREAM Search and inspect the invented files.",
    );
    expect(nativeText).toContain(nativeInstruction);
    await expect(transcript).not.toContainText(
      "I checked how report exports are assembled",
    );
    await expect(transcript).not.toContainText(
      "STREAM Search and inspect the invented files.",
    );
    await expect(transcript).not.toContainText(nativeInstruction);
    const reasoning = app.page.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    await reasoning.click();
    const choices = app.page.getByRole("dialog", { name: "Actions" });
    await expect(
      choices.getByRole("button", { name: "Medium", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await choices.getByRole("button", { name: "Low", exact: true }).click();
    await expect(reasoning).toHaveText("Low");
    await expect(composer).toHaveCSS("resize", "none");
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(900, 800),
    );
    await app.page.screenshot({
      path: info.outputPath("narrow-populated-composer.png"),
    });
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(1280, 800),
    );

    const approval = "The next command is approved.";
    await app.configureManagedCodex({ messengerApprovalFinal: approval });
    await composer.fill("Ask before the next command. [approve]");
    await composer.press(`${modifier}+Enter`);
    await expect(
      app.page.getByRole("button", { name: /Allow once/ }),
    ).toBeVisible();
    await expect(working).toHaveText("Waiting for your response");
    await expect(command).toHaveCount(0);
    await expect(
      app.page.locator(".chat-body > .conversation-status"),
    ).toBeHidden();
    await expect(groups).toHaveCount(0);
    expect(
      await app.page
        .getByRole("button", { name: /Allow once/ })
        .evaluate((node) => Boolean(node.closest(".turn-activity"))),
    ).toBe(false);
    await app.page.screenshot({
      path: info.outputPath("grouped-tools-visible-permission.png"),
    });
    // An actual waiting interval must not become agent working time.
    await new Promise((resolve) => setTimeout(resolve, 250));
    await app.page.getByRole("button", { name: /Allow once/ }).click();
    await expect(transcript.getByText(approval, { exact: true })).toBeVisible();
    await expect
      .poll(async () => (await app.inspect(conversationId)).status)
      .toBe("ready");
    const afterApproval = await app.cli<
      import("../../src/types").ConversationState
    >("conversation", "inspect", "--id", conversationId);
    const approvalTurn = afterApproval.turns!.at(-1)!;
    expect(approvalTurn.outcome).toBe("completed");
    expect(
      approvalTurn.elapsedMs! - approvalTurn.durationMs!,
    ).toBeGreaterThanOrEqual(150);
    const failedCommand = "set -e; false";
    const recovered = "The fixture check recovered.";
    await app.configureManagedCodex({
      extraTools: 1,
      failExtraTool: true,
      toolCommands: [failedCommand],
      messengerActivityFinal: recovered,
      finalDelayMs: 4000,
    });
    await composer.fill("Recover from the invented command failure.");
    await composer.press(`${modifier}+Enter`);
    const failedRows = transcript.getByText("Run set · failed", {
      exact: true,
    });
    await expect(command).toBeVisible();
    await command.click();
    const failedCall = calls.getByRole("listitem").filter({
      hasText: failedCommand,
    });
    await expect(failedCall).toContainText("Failed");
    await expect(failedCall.locator("pre")).toHaveCount(0);
    await expect(failedCall).not.toContainText("Invented tool failed");
    await expect(failedRows).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("active-command-failure-history.png"),
    });
    await replyHistory(reply).click();
    await expect(calls).toHaveCount(0);
    await expect(previousCommands()).toContainText("echo invented-extra-2");
    await expect(previousCommands()).not.toContainText(failedCommand);
    await app.page.keyboard.press("Escape");
    await expect(
      transcript.getByText(recovered, { exact: true }),
    ).toBeVisible();
    await expect
      .poll(async () => (await app.inspect(conversationId)).status)
      .toBe("ready");
    await expect(calls).toHaveCount(0);
    await expect(groups).toHaveCount(0);
    await replyHistory(recovered).press("Enter");
    await expect(previousCommands()).toContainText(failedCommand);
    await expect(previousCommands()).not.toContainText("echo invented-extra-2");
    await app.page.keyboard.press("Escape");
    await app.page.screenshot({
      path: info.outputPath("completed-command-failure-feed.png"),
    });
    await expect(failedRows).toHaveCount(0);
    await app.send(conversationId, "[hold] Cancel this observed turn");
    await expect
      .poll(async () => (await app.inspect(conversationId)).status)
      .toBe("working");
    const running = (
      await app.cli<import("../../src/types").ConversationState>(
        "conversation",
        "inspect",
        "--id",
        conversationId,
      )
    ).turns!.at(-1)!;
    const runningTool = transcript
      .locator(`.tool-activity[data-turn-id="${running.id}"]`)
      .filter({ has: app.page.locator('summary[title="echo invented-tool"]') });
    const currentCommand = workRow.getByRole("button", {
      name: "Working",
      exact: true,
    });
    await expect(currentCommand).toBeVisible();
    await expect(runningTool).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("live-current-action.png"),
    });
    await currentCommand.click();
    await expect(
      workRow.getByRole("list", { name: "Current activity" }),
    ).toContainText("echo invented-tool");
    await app.page.screenshot({
      path: info.outputPath("live-expanded-actions.png"),
    });

    await app.page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect
      .poll(async () => (await app.inspect(conversationId)).status)
      .toBe("ready");
    let observed = await app.cli<import("../../src/types").ConversationState>(
      "conversation",
      "inspect",
      "--id",
      conversationId,
    );
    expect(observed.turns!.at(-1)!.outcome).toBe("cancelled");
    await expect(working).toHaveCount(0);
    await expect(runningTool).toHaveCount(0);
    await expect(groups).toHaveCount(0);
    await expect(transcript).toContainText("Turn interrupted.");
    await expect(transcript).not.toContainText("Stopped after");
    await app.page.screenshot({
      path: info.outputPath("cancelled-turn-with-history.png"),
    });
    await app.send(conversationId, "[crash]");
    await expect
      .poll(async () => (await app.inspect(conversationId)).status)
      .toBe("failed");
    observed = await app.cli<import("../../src/types").ConversationState>(
      "conversation",
      "inspect",
      "--id",
      conversationId,
    );
    expect(observed.turns!.at(-1)!.outcome).toBe("failed");
    const knownTurns = observed.turns;
    const storedFailure = observed.tools.find(
      ({ details }) =>
        (details as { command?: string } | null)?.command === failedCommand,
    );
    expect(storedFailure?.details).toMatchObject({
      status: "failed",
      aggregatedOutput: "Invented tool failed: fixture permission denied",
    });
    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", conversationId);
    const reopened = app
      .pane(liveState.conversations[0].paneId)
      .locator(".transcript");
    const reopenedInstruction = reopened.getByText(instruction, {
      exact: true,
    });
    await expect(reopenedInstruction).toBeVisible();
    await expect(reopened.locator(".turn-activity")).toHaveCount(0);
    await expect(
      reopened.getByText("Run set · failed", { exact: true }),
    ).toHaveCount(0);
    await expect(reopened.getByText(recovered, { exact: true })).toBeVisible();
    await expect(reopened.getByText(reply, { exact: true })).toBeVisible();
    await expect(replyHistory(instruction)).toHaveCount(0);
    await app.page.setViewportSize({ width: 640, height: 800 });
    await replyHistory(recovered).scrollIntoViewIfNeeded();
    const before = await reopened
      .getByText(recovered, { exact: true })
      .boundingBox();
    await replyHistory(recovered).press("Enter");
    await expect(previousCommands()).toContainText(failedCommand);
    await expect(previousCommands()).not.toContainText("echo invented-extra-2");
    expect(
      await reopened.getByText(recovered, { exact: true }).boundingBox(),
    ).toEqual(before);
    const listBounds = (await previousCommands().boundingBox())!;
    expect(listBounds.x).toBeGreaterThanOrEqual(0);
    expect(listBounds.x + listBounds.width).toBeLessThanOrEqual(640);
    await previousCommands().focus();
    await app.page.screenshot({
      path: info.outputPath("reopened-reply-history-narrow.png"),
    });
    await app.page.keyboard.press("Escape");
    await expect(previousCommands()).toHaveCount(0);
    await expect(replyHistory(recovered)).toBeFocused();
    await replyHistory(reply).click();
    await expect(previousCommands()).toContainText("echo invented-extra-2");
    await expect(previousCommands()).not.toContainText(failedCommand);
    await reopened.click({ position: { x: 4, y: 4 } });
    await expect(previousCommands()).toHaveCount(0);
    await reopenedInstruction.scrollIntoViewIfNeeded();
    await app.page.screenshot({
      path: info.outputPath("reopened-in-turn-activity.png"),
    });
    const restored = await app.cli<import("../../src/types").ConversationState>(
      "conversation",
      "inspect",
      "--id",
      conversationId,
    );
    expect(restored.turns).toEqual(knownTurns);
    expect(restored.tools.find(({ id }) => id === storedFailure!.id)).toEqual(
      storedFailure,
    );
  } finally {
    await app.cleanup();
  }
});

test("Navigation disclosures and installation forms share compact geometry without a code wall", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const profile = path.join(app.temporary, "isolated-provider-profile");
  await mkdir(profile);
  app.environment.CODEX_HOME = profile;
  try {
    await app.start();
    const workspace = (await app.cli<AppState>("state")).workspaces[0];
    await app.app!.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({
        canceled: false,
        filePaths: [folder],
      })) as typeof dialog.showOpenDialog;
    }, app.folders[0]);
    await app.command("Add folder");
    await app.page
      .getByRole("button", { name: "Toggle files", exact: true })
      .click();
    const fileRoot = app.page
      .getByRole("tree", { name: "File tree", exact: true })
      .getByRole("treeitem", { name: "alpha repo", exact: true });
    const size = async (node: typeof fileRoot) =>
      node.locator(".folder-state").evaluate((el) => ({
        w: el.getBoundingClientRect().width,
        h: el.getBoundingClientRect().height,
      }));
    await expect(fileRoot).toBeVisible();
    expect(await size(fileRoot)).toEqual({ w: 16, h: 16 });
    await fileRoot.focus();
    await fileRoot.press("ArrowLeft");
    await expect(fileRoot).toHaveAttribute("aria-expanded", "false");
    await fileRoot.press("ArrowRight");
    await expect(fileRoot).toHaveAttribute("aria-expanded", "true");
    await app.page.screenshot({
      path: info.outputPath("aligned-navigation-disclosures.png"),
    });
    await app.command("Rename workspace");
    const rename = app.page.getByRole("textbox", {
      name: "Workspace name",
      exact: true,
    });
    await expect(
      app.page.getByRole("dialog", { name: "Overview", exact: true }),
    ).toBeVisible();
    expect(await rename.evaluate((el) => !!el.closest(".overview-row"))).toBe(
      true,
    );
    await app.page.screenshot({
      path: info.outputPath("inline-workspace-rename.png"),
    });
    await app.page.keyboard.press("Escape");
    await app.page.keyboard.press("Escape");
    await app.command("Manage agent integration...");
    const dialog = app.page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Other profile…" }).click();
    const directory = dialog.getByRole("textbox", {
      name: "Agent profile directory",
      exact: true,
    });
    await directory.fill(profile);
    expect(
      await directory.evaluate((el) => el.getBoundingClientRect().height),
    ).toBeLessThan(40);
    await dialog
      .getByRole("button", { name: "Preview changes", exact: true })
      .click();
    await expect(dialog).toContainText(
      "Existing unrelated settings are preserved",
    );
    await expect(dialog.locator("pre:visible")).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "Install integration", exact: true }),
    ).toBeInViewport();
    await app.page.screenshot({
      path: info.outputPath("integration-semantic-preview.png"),
    });
    await dialog.locator(".integration-changes > summary").click();
    await dialog
      .locator(".integration-changes details > summary")
      .first()
      .click();
    await expect(dialog.locator("pre:visible").first()).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Install integration", exact: true }),
    ).toBeInViewport();
    await app.page.screenshot({
      path: info.outputPath("integration-optional-details.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("Typing a skill name and sending /skills use the ordinary composer", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.startManagedCodex();
    const state = () => app.cli<AppState>("state");
    expect((await state()).conversations).toHaveLength(0);
    const composer = app.page.locator(".composer textarea");
    const dialog = app.page.getByRole("dialog");
    await composer.focus();
    await composer.pressSequentially("/");
    await expect(composer).toHaveValue("/");
    await expect(composer).toBeFocused();
    await expect(dialog).toHaveCount(0);
    await composer.pressSequentially("skills");
    await expect(composer).toHaveValue("/skills");
    await expect(composer).toBeFocused();
    await expect(dialog).toHaveCount(0);
    expect(await app.prompts()).toHaveLength(0);
    await composer.press(`${modifier}+Enter`);
    await expect.poll(async () => (await app.prompts()).length).toBe(1);
    await expect(dialog).toHaveCount(0);
    await expect(composer).toHaveValue("");
    const [conversation] = (await state()).conversations;
    await expect
      .poll(async () => (await app.inspect(conversation.id)).status)
      .toBe("ready");
    await expect(composer).toBeFocused();
    const message = "Use fixture-review for the report";
    await composer.pressSequentially(message);
    await expect(composer).toHaveValue(message);
    await expect(composer).toBeFocused();
    await expect(dialog).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("typed-skill-stays-in-composer.png"),
    });
    await composer.press(`${modifier}+Enter`);
    await expect.poll(async () => (await app.prompts()).length).toBe(2);
    expect(
      (await app.prompts()).map(({ message }) => message?.params?.input),
    ).toEqual([
      [expect.objectContaining({ type: "text", text: "/skills" })],
      [expect.objectContaining({ type: "text", text: message })],
    ]);
  } finally {
    await app.cleanup();
  }
});

test("Imported native history does not invent duration and final-only live replies need no disclosure", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const nativeId = "codex-invented-import";
  await mkdir(app.recording + ".sessions", { recursive: true });
  await writeFile(
    path.join(app.recording + ".sessions", nativeId + ".json"),
    JSON.stringify([
      {
        id: "old-native-turn",
        status: "completed",
        items: [
          {
            id: "old-user",
            type: "userMessage",
            content: [{ type: "text", text: "Imported task" }],
          },
          {
            id: "old-comment",
            type: "agentMessage",
            phase: "commentary",
            text: "I inspected the old fixture files.",
          },
          {
            id: "old-tool",
            type: "commandExecution",
            command: "echo old-fixture",
            status: "completed",
            aggregatedOutput: "Old fixture output",
          },
          {
            id: "old-reasoning",
            type: "reasoning",
            summary: ["Technical fixture summary"],
          },
          {
            id: "old-final",
            type: "agentMessage",
            phase: "final_answer",
            text: "Imported final answer.",
          },
        ],
      },
    ]),
  );
  try {
    const draft = "[messenger-media-fixture] A brief final-only answer";
    const reply = "Here is the brief final-only answer.";
    await app.startManagedCodex({
      messengerMedia: { [draft]: { text: reply, final: true } },
    });
    const workspace = await app.create("Imported history");
    const chat = await app.cli<{ id: string; paneId: string }>(
      "conversation",
      "resume",
      "--workspace",
      workspace,
      "--provider",
      "codex",
      "--cwd",
      app.folders[0],
      "--native-id",
      nativeId,
    );
    const pane = app.pane(chat.paneId),
      activity = pane.locator("details.turn-activity");
    await expect(activity).toHaveCount(0);
    await expect(
      pane.getByText("Imported final answer.", { exact: true }),
    ).toBeVisible();
    await expect(
      pane.getByText("I inspected the old fixture files.", { exact: true }),
    ).toBeVisible();
    const stored = await app.cli<import("../../src/types").ConversationState>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    );
    expect(stored.turns ?? []).toHaveLength(0);
    expect(stored.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          details: expect.objectContaining({ type: "reasoning" }),
        }),
      ]),
    );
    const imported = pane
      .locator(".chat-message.assistant")
      .filter({ hasText: "Imported final answer." });
    const commentary = pane
      .locator(".chat-message.assistant")
      .filter({ hasText: "I inspected the old fixture files." });
    const oldReply = imported.getByRole("button", {
      name: "Codex command history",
      exact: true,
    });
    await expect(imported.locator("time")).toHaveCount(0);
    await expect(
      commentary.getByRole("button", { name: /command history/ }),
    ).toHaveCount(0);
    await oldReply.press("Enter");
    const oldCommands = imported.getByRole("list", {
      name: "Commands for Codex",
      exact: true,
    });
    await expect(oldCommands.getByRole("listitem")).toHaveText(
      "echo old-fixtureCompleted",
    );
    await app.page.screenshot({
      path: info.outputPath("imported-history-unknown-duration.png"),
    });
    await app.page.keyboard.press("Escape");
    await app.send(chat.id, draft);
    await expect(pane.getByText(reply, { exact: true })).toBeVisible();
    await expect
      .poll(async () => (await app.inspect(chat.id)).status)
      .toBe("ready");
    await expect(pane.locator("div.turn-activity")).toHaveCount(0);
    await expect(pane.locator("details.turn-activity")).toHaveCount(0);
    await expect(
      pane
        .locator(".chat-message.assistant")
        .filter({ hasText: reply })
        .getByRole("button", { name: /command history/ }),
    ).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("final-only-turn-duration.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("Codex replies keep line-leading bullets after restart", async ({}, info) => {
  const app = new ChatApp();
  const draft = "[messenger-media-fixture] List the stations";
  const labels = ["Birch", "Elm", "Fir", "Lime", "Oak", "Pine"];
  const reply = [
    "North • South\nline",
    labels.map((label) => `• **${label}**`).join("\n"),
    "- Local\n- Express",
    "Сначала\n1. Река\n2. Мост",
    "Дальше\n2. **Сосна**\n3. `Клён`",
    "Ещё\r\n4) Озеро\r\n5) Парк",
    "Пример `строки\n2. код\n3. текст`.",
    "Маршрут\n2026. Поезд идёт\nдальше.",
    "```\n• Alpha\n• Beta\n```",
  ].join("\n\n");
  const check = async () => {
    const message = app.page
      .locator(".markdown-message")
      .filter({ hasText: "Birch" });
    await expect(message).toBeVisible();
    await app.page.screenshot({ path: info.outputPath("bullet-lines.png") });
    const lines = await message.locator("p").allInnerTexts();
    expect(lines).toEqual([
      "North • South line",
      labels.map((label) => `• ${label}`).join("\n"),
      "Сначала",
      "Дальше",
      "Ещё",
      "Пример строки 2. код 3. текст.",
      "Маршрут 2026. Поезд идёт дальше.",
    ]);
    await expect(message.locator("ul li")).toHaveText(["Local", "Express"]);
    await expect(message.locator("ol:not([start]) li")).toHaveText([
      "Река",
      "Мост",
    ]);
    await expect(message.locator('ol[start="2"] li')).toHaveText([
      "Сосна",
      "Клён",
    ]);
    await expect(message.locator('ol[start="4"] li')).toHaveText([
      "Озеро",
      "Парк",
    ]);
    expect(await message.locator("pre code").textContent()).toBe(
      "• Alpha\n• Beta\n",
    );
  };
  await app.prepare();
  try {
    await app.startManagedCodex({
      messengerMedia: { [draft]: { text: reply, final: true } },
    });
    const composer = app.page.locator(".composer textarea");
    await composer.fill(draft);
    await composer.press(`${modifier}+Enter`);
    await check();
    await app.stop();
    await app.start();
    await check();
  } finally {
    await app.cleanup();
  }
});
