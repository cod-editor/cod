import { test, expect, type Locator } from "@playwright/test";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { WorkspaceApp, modifier } from "./helpers/workspace-app";
import type { AppState } from "../../src/types";
import { orderedGroups } from "../../src/workspace-layout";

let app: WorkspaceApp;
let workspace: string;
test.beforeEach(async () => {
  app = new WorkspaceApp();
  await app.prepare();
  await app.start();
  workspace = await app.create("Tab navigation");
  await app.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    app.folders[0],
  );
});
test.afterEach(async () => app.cleanup());
const state = async () =>
  (await app.cli<AppState>("state")).workspaces.find(
    (w) => w.id === workspace,
  )!;
const chooser = () =>
  app.page.getByRole("region", { name: "New tab", exact: true });
async function blank(group?: string) {
  const result = await app.cli<{ paneId: string; groupId: string }>(
    "pane",
    "new",
    "--workspace",
    workspace,
    ...(group ? ["--group", group] : []),
  );
  await expect(
    app.page.locator(`[role=tab][data-tab-id="${result.paneId}"]`),
  ).toBeVisible();
  return result;
}

test("Tab selection and tab actions are separate and return keyboard focus on close", async () => {
  const initial = await state();
  const second = await blank(initial.activeGroupId);
  const firstTab = app.page.locator(
    `[role=tab][data-tab-id="${initial.activePaneId}"]`,
  );
  const secondTab = app.page.locator(
    `[role=tab][data-tab-id="${second.paneId}"]`,
  );
  const bar = secondTab.locator("..").locator("..").locator("..");
  const tablist = bar.getByRole("tablist", { name: "Pane tabs" });
  await expect(secondTab).toHaveAttribute("aria-selected", "true");
  const close = secondTab.locator("..").getByRole("button", {
    name: "Close New tab",
    exact: true,
  });
  const panel = app.page.getByRole("tabpanel", {
    name: "New tab",
    exact: true,
  });
  const panelId = await panel.getAttribute("id");
  await expect(secondTab).toHaveAttribute("aria-controls", panelId!);
  await expect(panel).toContainText("New file");
  await expect(tablist).toMatchAriaSnapshot(`
    - tablist "Pane tabs":
      - tab "New tab" [selected]
  `);
  expect(await tablist.ariaSnapshot()).not.toContain("Close New tab");
  expect(await bar.ariaSnapshot()).toContain('button "Close New tab"');
  await secondTab.focus();
  await secondTab.press("Tab");
  await expect(close).toBeFocused();
  await close.press("Enter");
  await expect(secondTab).toHaveCount(0);
  await expect(firstTab).toHaveAttribute("aria-selected", "true");
  await expect(firstTab).toBeFocused();
});

test("Fixed-width pane tabs retain their controls and reveal keyboard selection in both groups", async ({}, info) => {
  const left = (await state()).activeGroupId;
  await app.cli(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    app.file,
    "--group",
    left,
  );
  const { groupId: right } = await app.cli<{ groupId: string }>(
    "group",
    "ensure",
    "--workspace",
    workspace,
    "--side",
    "right",
  );
  const short = path.join(app.folders[0], "short-tab.html");
  const long = path.join(app.folders[0], "long-tab.html");
  const title =
    "Complete instructions for preparing the invented workspace before launch";
  await writeFile(
    short,
    "<!doctype html><title>Docs</title><p>Invented docs</p>",
  );
  await writeFile(
    long,
    `<!doctype html><title>${title}</title><p>Invented docs</p>`,
  );
  const launcher = await blank(right);
  const browser = await app.cli<{ id: string; paneId: string }>(
    "browser",
    "open",
    "--workspace",
    workspace,
    "--group",
    right,
    "--replace-pane",
    launcher.paneId,
    "--url",
    pathToFileURL(short).href,
  );
  const next = await blank(right);
  const tab = (pane: string) =>
    app.page.locator(`[role="tab"][data-tab-id="${pane}"]`);
  const browserTab = tab(browser.paneId);
  const close = browserTab.locator("..").locator(".tab-close");
  const group = (id: string) => app.page.locator(`[data-group-id="${id}"]`);
  const plus = (id: string) =>
    group(id).getByRole("button", { name: "Choose new tab type" });
  const geometry = () =>
    app.page.locator(".tab-group:visible .tab").evaluateAll((tabs) =>
      tabs.map((item) => {
        const strip = item.parentElement!;
        const { x, width } = item.getBoundingClientRect();
        const action = item
          .querySelector(".tab-close")!
          .getBoundingClientRect();
        return {
          x: x - strip.getBoundingClientRect().x + strip.scrollLeft,
          width,
          endX: action.x - x,
          endY: action.y,
          endWidth: action.width,
        };
      }),
    );
  await app.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1280, 800),
  );
  await expect(browserTab).toHaveAccessibleName("Docs");
  await expect(plus(left)).toBeVisible();
  await expect(plus(right)).toBeVisible();
  await expect(group(right).getByRole("tab", { name: "Docs" })).toBeVisible();
  const before = await geometry();
  await browserTab.click();
  await expect(browserTab).toHaveAttribute("aria-selected", "true");
  expect(await geometry()).toEqual(before);
  await app.page.screenshot({ path: info.outputPath("tabs-short-title.png") });

  await app.cli(
    "browser",
    "navigate",
    "--id",
    browser.id,
    "--url",
    pathToFileURL(long).href,
  );
  await expect(browserTab).toHaveAttribute("title", title);
  await browserTab.hover();
  await expect(close).toHaveCSS("opacity", "1");
  const cropped = browserTab.locator(".tab-label");
  await app.page.screenshot({ path: info.outputPath("tabs-long-title.png") });
  expect(await geometry()).toEqual(before);
  expect(before.length).toBeGreaterThanOrEqual(3);
  expect(before.every(({ width }) => width === 200)).toBe(true);
  expect(
    await cropped.evaluate((label) => label.scrollWidth > label.clientWidth),
  ).toBe(true);

  await app.cli(
    "pane",
    "pin",
    "--workspace",
    workspace,
    "--id",
    browser.paneId,
    "--pinned",
    "true",
  );
  await expect(close).toHaveAccessibleName(`Unpin ${title}`);
  expect(await geometry()).toEqual(before);

  await app.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(800, 700),
  );
  await expect.poll(() => app.page.evaluate(() => innerWidth)).toBe(800);
  await browserTab.focus();
  await expect(browserTab).toBeFocused();
  expect(
    (await state()).groups.find(({ id }) => id === right)?.paneIds.at(-1),
  ).toBe(next.paneId);
  await browserTab.press("ArrowLeft");
  await expect(tab(next.paneId)).toHaveAttribute("aria-selected", "true");
  await expect(tab(next.paneId)).toBeFocused();
  await expect
    .poll(() =>
      tab(next.paneId).evaluate((target) => {
        const item = target.parentElement!;
        const container = item.parentElement!;
        const bounds = item.getBoundingClientRect();
        const viewport = container.getBoundingClientRect();
        return (
          container.scrollLeft > 0 &&
          bounds.left >= viewport.left - 1 &&
          bounds.right <= viewport.right + 1
        );
      }),
    )
    .toBe(true);
  await app.page.screenshot({ path: info.outputPath("tabs-narrow-focus.png") });
  await plus(right).click();
  await expect(app.page.getByRole("dialog", { name: "Actions" })).toBeVisible();
  await app.page.keyboard.press("Escape");
  await expect(plus(right)).toBeFocused();
});

test("The pane separator exposes its live and restored position", async ({}, info) => {
  await app.page.getByRole("button", { name: "Toggle split view" }).click();
  let separator = app.page.getByRole("separator", { name: "Resize panes" });
  await expect(separator).toHaveAttribute("aria-orientation", "vertical");
  await expect(separator).toHaveAttribute("aria-valuemin", "15");
  await expect(separator).toHaveAttribute("aria-valuemax", "85");
  await expect(separator).toHaveAttribute("aria-valuenow", "50");
  await expect(separator).toMatchAriaSnapshot('- separator "Resize panes"');
  const region = await separator.getAttribute("aria-controls");
  await expect(app.page.locator(`[id="${region}"]`)).toBeVisible();
  await separator.focus();
  await separator.press("ArrowRight");
  await expect(separator).toHaveAttribute("aria-valuenow", "55");
  await expect(separator).toBeFocused();
  const rect = (await separator.boundingBox())!;
  await app.page.mouse.move(rect.x + rect.width / 2, rect.y + 30);
  await app.page.mouse.down();
  await app.page.mouse.move(rect.x + rect.width / 2 - 65, rect.y + 30);
  const pending = await separator.getAttribute("aria-valuenow");
  expect(Number(pending)).toBeLessThan(55);
  await app.page.mouse.up();
  await expect(separator).toHaveAttribute("aria-valuenow", pending!);
  await app.page.screenshot({
    path: info.outputPath("accessible-pane-split.png"),
  });
  await app.stop();
  await app.start();
  separator = app.page.getByRole("separator", { name: "Resize panes" });
  await expect(separator).toHaveAttribute("aria-valuenow", pending!);
});

test("Closing the last tab on either side collapses and reopens the saved split", async () => {
  const original = await state();
  await app.page.keyboard.press("Shift+Escape");
  const divider = () =>
    app.page.getByRole("separator", { name: "Resize panes" });
  await expect(divider()).toBeVisible();
  const [left, right] = orderedGroups(await state());
  await expect(app.page.locator(".tab-group")).toHaveCount(2);
  await expect(
    app.page.locator(`[data-tab-id="${right.activePaneId}"]`),
  ).toHaveCount(0);
  const file = await app.cli<{ paneId: string }>(
    "file",
    "new",
    "--workspace",
    workspace,
    "--group",
    right.id,
    "--focus",
    "true",
  );
  const textarea = () =>
    app.pane(file.paneId).getByRole("textbox", { name: "File contents" });
  await textarea().fill("Retained draft");
  await divider().press("ArrowRight");
  await expect(divider()).toHaveAttribute("aria-valuenow", "55");

  await textarea().press(`${modifier}+w`);
  await expect(divider()).toBeHidden();
  const composer = () =>
    app.pane(original.activePaneId).getByRole("textbox", { name: "Message" });
  await expect(composer()).toBeFocused();
  const leftOnly = await state();
  expect(leftOnly.activeGroupId).toBe(left.id);
  expect(orderedGroups(leftOnly).map((group) => Boolean(group.hidden))).toEqual(
    [false, true],
  );

  await app.stop();
  await app.start();
  await app.command("Reopen closed tab");
  await expect(divider()).toBeVisible();
  await expect(divider()).toHaveAttribute("aria-valuenow", "55");
  await expect(textarea()).toHaveValue("Retained draft");
  await expect(textarea()).toBeFocused();

  const leftTab = app.page.locator(
    `[role=tab][data-tab-id="${original.activePaneId}"]`,
  );
  await leftTab.locator("..").locator(".tab-close").click();
  await expect(divider()).toBeHidden();
  const rightOnly = await state();
  expect(rightOnly.activeGroupId).toBe(right.id);
  expect(
    orderedGroups(rightOnly).map((group) => Boolean(group.hidden)),
  ).toEqual([true, false]);
  await expect
    .poll(() =>
      app.page.evaluate(() => {
        const active = document.activeElement?.closest<HTMLElement>(
          "[data-pane-id], [data-tab-id]",
        );
        return (
          active?.dataset.paneId ??
          active?.dataset.tabId ??
          document.activeElement?.outerHTML.slice(0, 150)
        );
      }),
    )
    .toBe(file.paneId);
  await app.command("Reopen closed tab");
  await expect(divider()).toBeVisible();
  await expect(divider()).toHaveAttribute("aria-valuenow", "55");
  await expect(composer()).toBeFocused();

  const restored = await state();
  expect(
    orderedGroups(restored).map((group) => [
      group.id,
      group.activePaneId,
      group.hidden,
    ]),
  ).toEqual([
    [left.id, original.activePaneId, false],
    [right.id, file.paneId, false],
  ]);
});

test("Closing the last visible tab switches to the populated hidden pane", async () => {
  const original = await state();
  const composer = app.pane(original.activePaneId).getByRole("textbox", {
    name: "Message",
  });
  const split = app.page.getByRole("button", { name: "Toggle split view" });
  const tab = (id: string) =>
    app.page.locator(`[role=tab][data-tab-id="${id}"]`);

  await split.click();
  const [left, right] = orderedGroups(await state());
  const file = await app.cli<{ paneId: string }>(
    "file",
    "new",
    "--workspace",
    workspace,
    "--group",
    right.id,
    "--focus",
    "true",
  );
  const editor = app.pane(file.paneId).getByRole("textbox", {
    name: "File contents",
  });
  await editor.fill("Invented draft notes");
  await editor.press("Shift+Escape");
  await expect(split).toHaveAccessibleDescription(
    "Only right pane visible · Focus right",
  );
  await expect(composer).toBeHidden();

  const other = await blank(right.id);
  await app.page.keyboard.press(`${modifier}+w`);
  await expect(tab(other.paneId)).toHaveCount(0);
  await expect(editor).toBeFocused();
  await expect(split).toHaveAccessibleDescription(
    "Only right pane visible · Focus right",
  );

  await editor.press(`${modifier}+w`);
  await expect(split).toHaveAccessibleDescription(
    "Only left pane visible · Focus left",
  );
  await expect(composer).toBeFocused();
  await app.page.keyboard.type("Focus reached the other pane");
  await expect(composer).toHaveValue("Focus reached the other pane");
  expect((await state()).activeGroupId).toBe(left.id);

  await app.command("Reopen closed tab");
  await expect(editor).toHaveValue("Invented draft notes");
  await expect(editor).toBeFocused();
  await expect(split).toHaveAccessibleDescription(
    "Only right pane visible · Focus right",
  );
});

test("Fallback new tab retains persistent choices and replaces itself with each content type", async ({}, info) => {
  const original = await state();
  await blank();
  await chooser()
    .getByRole("button", { name: "New file", exact: true })
    .focus();
  await expect(chooser()).toBeVisible();
  await expect(app.page.getByRole("dialog")).toHaveCount(0);
  await expect(
    chooser().getByRole("button", { name: "New file", exact: true }),
  ).toBeFocused();
  const id = (await state()).activePaneId;
  expect((await state()).groups).toHaveLength(original.groups!.length);
  await app
    .pane(id)
    .screenshot({ path: info.outputPath("new-tab-choices.png") });
  await app.stop();
  await app.start();
  await expect(chooser()).toBeVisible();
  expect((await state()).activePaneId).toBe(id);
  const folder = app.folders[0];
  const filesBefore = (await readdir(folder)).sort();
  await chooser()
    .getByRole("button", { name: "New file", exact: true })
    .press("Enter");
  const editor = () =>
    app.pane(id).getByRole("textbox", { name: "File contents", exact: true });
  await expect(editor()).toBeFocused();
  await expect(editor()).toHaveValue("");
  expect((await state()).panes.find((p) => p.id === id)?.kind).toBe("untitled");
  const note = "Draft a note from the launcher";
  await editor().fill(note);
  await expect
    .poll(
      async () =>
        (
          await app.cli<{ draft?: { content: string } }>(
            "file",
            "read",
            "--workspace",
            workspace,
            "--pane-id",
            id,
          )
        ).draft?.content,
    )
    .toBe(note);
  expect((await readdir(folder)).sort()).toEqual(filesBefore);
  await app.stop();
  await app.start();
  await expect(editor()).toHaveValue(note);
  const target = path.join(folder, "launcher-note.txt");
  await app.app!.evaluate(({ dialog }, target) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  }, target);
  await editor().press(`${modifier}+s`);
  await expect
    .poll(() => readFile(target, "utf8").catch(() => null))
    .toBe(note);
  await expect(editor()).toHaveValue(note);
  expect((await state()).groups).toHaveLength(original.groups!.length);
  await app.page.keyboard.press(`${modifier}+t`);
  await expect(
    app.page.getByRole("textbox", { name: "File contents", exact: true }),
  ).toHaveValue("");
  await blank(original.groups![0].id);
  const browserId = (await state()).activePaneId;
  await chooser()
    .getByRole("button", { name: "New file", exact: true })
    .press("ArrowDown");
  await expect(
    chooser().getByRole("button", { name: "Browser", exact: true }),
  ).toBeFocused();
  await app.page.keyboard.press("Enter");
  await expect(
    app.pane(browserId).getByRole("combobox", { name: "Address", exact: true }),
  ).toBeFocused();
  const chat = await blank(original.groups![0].id);
  await chooser().getByRole("button", { name: "Chat", exact: true }).click();
  await expect(
    app
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true }),
  ).toBeFocused();
  const terminal = await blank(original.groups![0].id);
  await chooser()
    .getByRole("button", { name: "Terminal", exact: true })
    .click();
  await expect(
    app.pane(terminal.paneId).locator(".xterm-helper-textarea"),
  ).toBeFocused();
  expect((await state()).groups).toHaveLength(original.groups!.length);
  const blankTab = await blank();
  await app.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    blankTab.paneId,
  );
  await expect(app.pane(blankTab.paneId)).toHaveCount(0);
  await app.cli("pane", "reopen", "--workspace", workspace);
  await expect(chooser()).toBeVisible();
  expect((await state()).activePaneId).toBe(blankTab.paneId);
});

test("Overview browser results retain title, selection, keyboard navigation and recovery through restart", async ({}, info) => {
  const file = path.join(app.folders[0], "invented.html");
  await writeFile(
    file,
    "<!doctype html><title>Invented browser page</title><p>Fixture</p>",
  );
  const browser = await app.cli<{ id: string; paneId: string }>(
    "browser",
    "open",
    "--workspace",
    workspace,
    "--url",
    pathToFileURL(file).href,
  );
  const overview = await app.overview();
  const search = overview.getByRole("combobox");
  const row = () =>
    app.page
      .getByRole("dialog", { name: "Overview", exact: true })
      .locator(`.overview-item[data-navigation-key="browser:${browser.id}"]`);
  await expect(row()).toContainText("Invented browser page");
  await expect(row()).toHaveAttribute("aria-selected", "true");
  await search.press("ArrowUp");
  expect((await state()).activePaneId).toBe(browser.paneId);
  await search.press("ArrowDown");
  await expect(row()).toHaveAttribute("aria-current", "true");
  await search.press("Enter");
  await expect(app.pane(browser.paneId)).toBeVisible();
  await expect(
    app.page.getByRole("textbox", { name: "Conversation name", exact: true }),
  ).toHaveCount(0);
  const site = app
    .app!.context()
    .pages()
    .find((page) => page.url() === pathToFileURL(file).href)!;
  await app.overview();
  await site.evaluate(() => {
    document.title = "Updated browser page " + "x".repeat(100000);
  });
  await expect(row()).toContainText("Updated browser page");
  expect((await row().textContent())!.length).toBeLessThanOrEqual(160);
  await expect(search).toBeFocused();
  await app.page.screenshot({
    path: info.outputPath("browser-workspace-row.png"),
  });
  await search.press("Escape");
  const sourceGroup = (await state()).groups!.find((g) =>
    g.paneIds.includes(browser.paneId),
  )!.id;
  await app.app!.evaluate(({ webContents }, url) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL() === url)!;
    contents.focus();
    const modifiers: ("meta" | "control")[] = [
      process.platform === "darwin" ? "meta" : "control",
    ];
    contents.sendInputEvent({ type: "keyDown", keyCode: "T", modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode: "T", modifiers });
  }, pathToFileURL(file).href);
  await expect
    .poll(async () => (await state()).activePaneId)
    .not.toBe(browser.paneId);
  const newPane = (await state()).activePaneId;
  await expect(
    app.pane(newPane).getByRole("combobox", { name: "Address", exact: true }),
  ).toBeFocused();
  expect(
    (await state()).groups!.find((g) => g.paneIds.includes(newPane))!.id,
  ).toBe(sourceGroup);
  await app.cli("pane", "close", "--workspace", workspace, "--id", newPane);
  const other = await app.cli<{ id: string }>(
    "workspace",
    "create",
    "--name",
    "Other task",
  );
  await app.cli("workspace", "focus", "--id", other.id);
  await app.overview();
  await row().hover();
  await search.press("Enter");
  await expect
    .poll(async () => (await app.state()).activeWorkspaceId)
    .toBe(workspace);
  await expect(app.pane(browser.paneId)).toBeVisible();
  await app.overview();
  await row().hover();
  await search.press(`${modifier}+w`);
  await expect(row()).toHaveCount(0);
  await expect(search).toBeFocused();
  await app.cli("pane", "reopen", "--workspace", workspace);
  await expect(row()).toBeVisible();
  await app.stop();
  await app.start();
  await app.overview();
  await expect(row()).toBeVisible();
  await expect(row()).toContainText("Invented browser page");
});

async function drag(source: Locator, target: Locator, x: number) {
  await source.scrollIntoViewIfNeeded();
  const from = (await source.boundingBox())!;
  const to = (await target.boundingBox())!;
  await app.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await app.page.mouse.down();
  await app.page.mouse.move(
    from.x + from.width / 2 + 8,
    from.y + from.height / 2,
    { steps: 3 },
  );
  await app.page.mouse.move(to.x + x, to.y + to.height / 2, { steps: 16 });
  // A second move dispatches dragover after entering a different drop target.
  // https://playwright.dev/docs/input#dragging-manually
  await app.page.mouse.move(to.x + x, to.y + to.height / 2);
  await expect(app.page.locator(".tab-insertion-marker")).toBeVisible();
}

test("Drag tabs inserts at the pointer, cancels safely and moves across groups without losing tab identity", async ({}, info) => {
  const one = await blank();
  const two = await blank();
  const three = await blank();
  const group = () =>
    app.page.locator(`.tab-group[data-group-id="${one.groupId}"]`);
  const tab = (id: string) =>
    app.page.locator(`[role=tab][data-tab-id="${id}"]`);
  const order = async (groupId = one.groupId) =>
    (await state()).groups!.find((g) => g.id === groupId)!.paneIds;
  const before = await order();
  await drag(tab(three.paneId), tab(one.paneId), 3);
  await app.page.screenshot({ path: info.outputPath("tab-insertion.png") });
  const dragNode = await tab(three.paneId).elementHandle();
  await app.cli(
    "workspace",
    "rename",
    "--id",
    workspace,
    "--name",
    "Updated while dragging",
  );
  expect(await dragNode!.evaluate((node) => node.isConnected)).toBe(true);
  await app.page.mouse.up();
  await expect
    .poll(order)
    .toEqual([before[0], three.paneId, one.paneId, two.paneId]);
  await drag(
    tab(three.paneId),
    tab(two.paneId),
    (await tab(two.paneId).boundingBox())!.width - 3,
  );
  await app.page.mouse.up();
  await expect.poll(order).toEqual(before);
  await drag(tab(three.paneId), tab(one.paneId), 3);
  await app.page.keyboard.press("Escape");
  await app.page.mouse.up();
  await expect(app.page.locator(".tab-insertion-marker")).toHaveCount(0);
  expect(await order()).toEqual(before);
  const right = await app.cli<{ groupId: string }>(
    "group",
    "ensure",
    "--workspace",
    workspace,
    "--side",
    "right",
  );
  const destination = await blank(right.groupId);
  await drag(tab(two.paneId), tab(destination.paneId), 3);
  await app.page.mouse.up();
  await expect
    .poll(() => order(right.groupId))
    .toEqual([two.paneId, destination.paneId]);
  expect((await state()).panes.filter((p) => p.id === two.paneId)).toHaveLength(
    1,
  );
  expect(await order()).toEqual(before.filter((id) => id !== two.paneId));
  await app.stop();
  await app.start();
  expect(await order(right.groupId)).toEqual([two.paneId, destination.paneId]);
  await expect(tab(two.paneId)).toHaveAttribute("aria-selected", "true");
  await expect(group()).toBeVisible();
});

test("Dragging through an overflowing tab bar scrolls without committing an abandoned move", async () => {
  const first = await blank();
  for (let i = 0; i < 14; i++) await blank(first.groupId);
  const tabs = app.page.locator(`[data-group-id="${first.groupId}"] .tabs`);
  const before = (await state()).groups!.find(
    (g) => g.id === first.groupId,
  )!.paneIds;
  const source = tabs.locator(`[data-tab-id="${first.paneId}"]`);
  await source.scrollIntoViewIfNeeded();
  const initial = await tabs.evaluate((node) => node.scrollLeft);
  const from = (await source.boundingBox())!;
  const area = (await tabs.boundingBox())!;
  await app.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await app.page.mouse.down();
  await app.page.mouse.move(
    from.x + from.width / 2 + 8,
    from.y + from.height / 2,
    { steps: 3 },
  );
  await app.page.mouse.move(area.x + area.width - 3, area.y + area.height / 2, {
    steps: 14,
  });
  await expect
    .poll(() => tabs.evaluate((node) => node.scrollLeft))
    .toBeGreaterThan(initial);
  await app.page.keyboard.press("Escape");
  await app.page.mouse.up();
  await expect(app.page.locator(".tab-insertion-marker")).toHaveCount(0);
  expect(
    (await state()).groups!.find((g) => g.id === first.groupId)!.paneIds,
  ).toEqual(before);
});

test("Blank tab choices fit a narrow split and use shared controls with enlarged interface text", async ({}, info) => {
  const right = await app.cli<{ groupId: string }>(
    "group",
    "ensure",
    "--workspace",
    workspace,
    "--side",
    "right",
  );
  await blank(right.groupId);
  await app.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(760, 700),
  );
  await app.cli(
    "settings",
    "update",
    "--values",
    JSON.stringify({ "ui.fontSize": 20 }),
  );
  await expect.poll(() => app.page.evaluate(() => innerWidth)).toBe(760);
  const region = chooser();
  const bounds = (await region.boundingBox())!;
  const buttons = region.getByRole("button");
  await expect(buttons).toHaveCount(4);
  for (const button of await buttons.all()) {
    const rect = (await button.boundingBox())!;
    expect(rect.x).toBeGreaterThanOrEqual(bounds.x);
    expect(rect.x + rect.width).toBeLessThanOrEqual(bounds.x + bounds.width);
    await expect(button).toHaveClass(/ui-button/);
  }
  expect(
    await region.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await region.getByRole("button", { name: "New file", exact: true }).focus();
  await app.page.keyboard.press("ArrowDown");
  await expect(
    region.getByRole("button", { name: "Browser", exact: true }),
  ).toBeFocused();
  await app
    .pane((await state()).activePaneId)
    .screenshot({ path: info.outputPath("new-tab-narrow-enlarged.png") });
});

test("New file replaces the exact blank tab and rejects a changed or closed target", async () => {
  const first = await blank();
  const second = await blank(first.groupId);
  const before = (await state()).groups!.find(
    (g) => g.id === first.groupId,
  )!.paneIds;
  const options = [
    "file",
    "new",
    "--workspace",
    workspace,
    "--group",
    first.groupId,
    "--replace-pane",
  ];
  await app.cli(...options, first.paneId);
  const background = await state();
  expect(background.activePaneId).toBe(second.paneId);
  expect(background.panes.find((p) => p.id === first.paneId)).toMatchObject({
    kind: "untitled",
  });
  expect(background.panes.find((p) => p.id === second.paneId)).toMatchObject({
    kind: "empty",
    launcher: true,
  });
  expect(
    background.groups!.find((g) => g.id === first.groupId)!.paneIds,
  ).toEqual(before);
  const changed = await app.raw(...options, first.paneId);
  expect(changed.code).toBe(1);
  expect(changed.stderr).toContain("The blank tab was changed");
  await app.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    second.paneId,
  );
  const afterClose = (await state()).panes.map((p) => p.id);
  const closed = await app.raw(...options, second.paneId);
  expect(closed.code).toBe(1);
  expect(closed.stderr).toContain("The blank tab was closed");
  expect((await state()).panes.map((p) => p.id)).toEqual(afterClose);

  const moved = await blank(first.groupId);
  const right = await app.cli<{ groupId: string }>(
    "group",
    "ensure",
    "--workspace",
    workspace,
    "--side",
    "right",
  );
  await app.cli(
    "pane",
    "move",
    "--workspace",
    workspace,
    "--id",
    moved.paneId,
    "--group",
    right.groupId,
  );
  const wrongGroup = await app.raw(...options, moved.paneId);
  expect(wrongGroup.code).toBe(1);
  expect(wrongGroup.stderr).toContain("The blank tab moved");
  expect(
    (await state()).panes.find((p) => p.id === moved.paneId),
  ).toMatchObject({ kind: "empty", launcher: true });
});

test("Close tab menus hint only the keyboard target in one or two groups", async ({}, info) => {
  const initial = await state();
  const first = initial.activePaneId!;
  const second = (await blank(initial.activeGroupId)).paneId;
  const tab = (id: string) =>
    app.page.locator(`[role=tab][data-tab-id="${id}"]`);
  const menu = app.page.getByRole("dialog", { name: "Actions", exact: true });
  const close = menu.getByRole("button", { name: "Close tab", exact: true });
  const hint = close.locator("kbd");
  const keymap = path.join(app.data, "keymap.json");
  const defaultHint = process.platform === "darwin" ? "⌘W" : "Ctrl+W";
  const remappedHint = process.platform === "darwin" ? "⌥F7" : "Alt+F7";
  const open = async (target: string, active: string) => {
    await tab(target).click({ button: "right" });
    await expect(menu).toBeVisible();
    expect((await state()).activePaneId).toBe(active);
  };
  const dismiss = async () => {
    await app.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  };

  await open(first, second);
  await expect(tab(first)).toHaveAttribute("aria-selected", "false");
  await expect(close).toBeEnabled();
  await expect(hint).toHaveCount(0);
  await app.page.screenshot({
    path: info.outputPath("inactive-close-hint.png"),
  });
  await dismiss();

  await open(second, second);
  await expect(hint).toHaveText(defaultHint);
  await app.page.screenshot({ path: info.outputPath("active-close-hint.png") });
  await writeFile(keymap, JSON.stringify({ "tab.close": ["Alt+F7"] }));
  await expect(hint).toHaveText(remappedHint);
  await writeFile(keymap, JSON.stringify({ "tab.close": null }));
  await expect(hint).toBeEmpty();
  await writeFile(keymap, JSON.stringify({ "tab.close": ["Alt+F7"] }));
  await expect(hint).toHaveText(remappedHint);
  await dismiss();
  await app.page.keyboard.press("Alt+F7");
  await expect(tab(second)).toHaveCount(0);
  await expect(tab(first)).toHaveAttribute("aria-selected", "true");

  await app.page.keyboard.press("Shift+Escape");
  const [left, right] = orderedGroups(await state());
  expect(left.activePaneId).toBe(first);
  const split = (await blank(right.id)).paneId;
  await open(first, split);
  // Both group-local tabs are selected. Only the focused group's tab owns
  // the keyboard shortcut.
  await expect(tab(first)).toHaveAttribute("aria-selected", "true");
  await expect(tab(split)).toHaveAttribute("aria-selected", "true");
  await expect(close).toBeEnabled();
  await expect(hint).toHaveCount(0);
  await app.page.screenshot({
    path: info.outputPath("split-inactive-close-hint.png"),
  });
  await close.click();
  await expect(tab(first)).toHaveCount(0);
  await expect(tab(split)).toBeVisible();
  expect((await state()).activePaneId).toBe(split);
});
