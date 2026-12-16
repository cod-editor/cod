import { test, expect, type Page } from "@playwright/test";
import { execFile } from "node:child_process";
import { rename, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import type { AppState } from "../../src/types";
import path from "node:path";
import { ChatApp } from "./helpers/chat-fixture/harness";
let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.start();
});
test.afterEach(async () => {
  await shell?.cleanup();
});

test("Local HTML uses browser controls with chat binding only for explicit forms", async ({}, info) => {
  const workspace = await shell.create("Invented report workspace");
  const origin = await shell.newChat(workspace, "codex");
  const folder = shell.folders[0];
  const file = path.join(folder, "example report.html");
  const next = path.join(folder, "details.html");
  await writeFile(
    file,
    `<!doctype html><title>Invented report</title><h1>Invented report</h1>
     <label>Comment <input></label>
     <button onclick="document.querySelector('output').textContent='Ready'">Preview</button>
     <output></output><p><a href="details.html">Details</a></p>`,
  );
  await writeFile(
    next,
    "<!doctype html><title>Details</title><h1>Details</h1>",
  );
  const url = pathToFileURL(file).href;
  const args = ["--workspace", workspace];
  const plain = await shell.cli<{ paneId: string }>(
    "browser",
    "open",
    ...args,
    "--beside-conversation",
    origin.id,
    "--url",
    url,
  );
  const plainPane = shell.pane(plain.paneId);
  const plainAddress = plainPane.getByLabel("Address", { exact: true });
  await expect(plainAddress).toBeVisible();
  await expect(plainAddress).toBeEditable();
  await expect(plainAddress).toHaveValue(url);
  await expect(plainPane.getByRole("button", { name: "Reload" })).toBeVisible();
  const nativePage = (location: string) =>
    shell
      .app!.context()
      .pages()
      .find((page) => page.url() === location);
  await expect.poll(() => !!nativePage(url)).toBe(true);
  await nativePage(url)!.getByRole("button", { name: "Preview" }).click();
  await expect(nativePage(url)!.locator("output")).toHaveText("Ready");
  expect(
    await nativePage(url)!.evaluate(() => [
      typeof (window as any).codPage,
      typeof window.cod,
    ]),
  ).toEqual(["undefined", "undefined"]);
  await shell.page.screenshot({ path: info.outputPath("ordinary-html.png") });

  const openBound = () =>
    shell.cli<{ id: string; paneId: string }>(
      "page",
      "open",
      ...args,
      "--conversation",
      origin.id,
      "--path",
      file,
    );
  const bound = await openBound();
  const boundPane = shell.pane(bound.paneId);
  const address = boundPane.getByLabel("Address", { exact: true });
  const reload = boundPane.getByRole("button", { name: "Reload" });
  const back = boundPane.getByRole("button", { name: "Back" });
  await expect(address).toBeVisible();
  await expect(address).toHaveValue(url);
  await expect(address).toHaveJSProperty("readOnly", true);
  await expect(back).toBeDisabled();
  await expect(reload).toBeVisible();
  await expect(
    boundPane.getByRole("button", { name: "Downloads" }),
  ).toBeHidden();
  const { url: boundUrl } = await shell.cli<{ url: string }>(
    "browser",
    "inspect",
    "--id",
    bound.id,
  );
  await expect.poll(() => !!nativePage(boundUrl)).toBe(true);
  const form = nativePage(boundUrl)!;
  const comment = form.getByLabel("Comment");
  await comment.fill("Unsaved feedback");
  expect(await openBound()).toEqual(bound);
  await expect(comment).toHaveValue("Unsaved feedback");
  expect(
    await form.evaluate(() => typeof (window as any).codPage?.submit),
  ).toBe("function");
  await comment.click();
  await shell.app!.evaluate(({ webContents }, location) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL() === location)!;
    const modifiers: ("meta" | "control")[] = [
      process.platform === "darwin" ? "meta" : "control",
    ];
    contents.sendInputEvent({ type: "keyDown", keyCode: "L", modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode: "L", modifiers });
  }, boundUrl);
  await expect(address).toBeFocused();
  await address.press("Enter");
  await expect(comment).toHaveValue("Unsaved feedback");
  await expect(address).toHaveValue(url);
  await shell.page.screenshot({ path: info.outputPath("bound-html.png") });
  await form.getByText("Details", { exact: true }).click();
  await expect(form.getByRole("heading", { name: "Details" })).toBeVisible();
  await expect(address).toHaveValue(pathToFileURL(next).href);
  expect(await form.evaluate(() => typeof (window as any).codPage)).toBe(
    "undefined",
  );
  await back.click();
  await expect(
    form.getByRole("heading", { name: "Invented report" }),
  ).toBeVisible();
  await expect(address).toHaveValue(url);
  await comment.fill("Reload this page");
  await reload.click();
  await expect(comment).toHaveValue("");
  expect(
    await form.evaluate(() => typeof (window as any).codPage?.submit),
  ).toBe("function");
  expect(await shell.prompts()).toHaveLength(0);
});

const run = promisify(execFile);
async function click(x: number, y: number) {
  const bounds = await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].getContentBounds(),
  );
  await run("xdotool", [
    "mousemove",
    "--sync",
    String(Math.round(bounds.x + x)),
    String(Math.round(bounds.y + y)),
    "click",
    "1",
  ]);
}

test("Agent HTML reloads leave native typing in the neighboring composer", async () => {
  test.skip(process.platform !== "linux", "Requires the isolated X11 desktop");
  const workspace = await shell.create("Writing");
  const chat = await shell.newChat(workspace, "codex");
  const composer = shell.pane(chat.paneId).locator(".composer textarea");
  const file = path.join(shell.folders[0], "report.html");
  await writeFile(file, "<title>Report</title><input autofocus>");
  const type = (text: string) =>
    run("xdotool", ["type", "--delay", "25", text]);
  const open = (...flags: string[]) =>
    shell.cli<{ id: string; paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--beside-conversation",
      chat.id,
      "--url",
      pathToFileURL(file).href,
      ...flags,
    );
  const reload = (id: string) => shell.cli("browser", "reload", "--id", id);
  await composer.click();
  await type("abcd");
  await expect(composer).toHaveValue("abcd");
  await composer.press("ArrowLeft");
  await composer.press("Shift+ArrowLeft");
  const plain = await open();
  await expect(composer).toHaveJSProperty("selectionDirection", "backward");
  await composer.press("Shift+ArrowLeft");
  const reportPage = () =>
    shell
      .app!.context()
      .pages()
      .find((page) => page.url() === pathToFileURL(file).href);
  await expect.poll(() => !!reportPage()).toBe(true);
  const report = reportPage()!;
  await writeFile(file, "<title>Updated</title><input autofocus>");
  await Promise.all([reload(plain.id), type("during")]);
  await expect(report).toHaveTitle("Updated");
  await type("after");
  await expect(composer).toHaveValue("aduringafterd");
  await expect(report.locator("input")).toHaveValue("");
  expect((await shell.workspace(workspace)).activePaneId).toBe(chat.paneId);

  const selected = await open("--focus", "true");
  await expect
    .poll(() =>
      shell.app!.evaluate(({ webContents }) =>
        webContents.getFocusedWebContents()?.getURL(),
      ),
    )
    .toBe(pathToFileURL(file).href);
  expect((await shell.workspace(workspace)).activePaneId).toBe(selected.paneId);
  const form = (...flags: string[]) =>
    shell.cli<{ id: string; paneId: string }>(
      "page",
      "open",
      "--workspace",
      workspace,
      "--conversation",
      chat.id,
      "--path",
      file,
      ...flags,
    );
  const bound = await form();
  await expect(shell.pane(bound.paneId)).toBeVisible();
  await shell.page.getByRole("tab", { name: "Codex", exact: true }).click();
  const box = (await composer.boundingBox())!;
  await click(box.x + 12, box.y + 12);
  await expect
    .poll(async () => (await shell.workspace(workspace)).activePaneId)
    .toBe(chat.paneId);
  await composer.selectText();
  await type("before");
  await expect(composer).toHaveValue("before");
  await composer.press("Shift+Home");
  await shell.app!.evaluate(({ webContents }) => {
    for (const contents of webContents.getAllWebContents())
      if (contents.getURL().endsWith("/report.html"))
        contents.once("focus", () => {
          (globalThis as any).reportFocused = true;
        });
  });
  await reload(plain.id);
  await reload(bound.id);
  expect(await form("--refresh", "true")).toEqual(bound);
  expect((await shell.workspace(workspace)).activePaneId).toBe(chat.paneId);
  await expect(composer).toHaveJSProperty("selectionDirection", "backward");
  await type("replacement");
  await expect(composer).toHaveValue("replacement");
  expect(
    await shell.app!.evaluate(() => !!(globalThis as any).reportFocused),
  ).toBe(false);
});

test("Agent opens in another workspace keep the foreground composer focused", async () => {
  const beta = await shell.create("Beta agent workspace");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    beta,
    "--path",
    shell.folders[0],
  );
  const agent = await shell.newChat(beta, "codex");
  const alpha = await shell.create("Alpha writing workspace");
  const chat = await shell.newChat(alpha, "codex");
  const composer = shell.pane(chat.paneId).locator(".composer textarea");
  await composer.click();
  await shell.page.keyboard.type("Keep this draft");

  const assertForeground = async (value: string) => {
    expect((await shell.state()).activeWorkspaceId).toBe(alpha);
    expect((await shell.workspace(alpha)).activePaneId).toBe(chat.paneId);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(value);
  };
  const pathArgs = ["--workspace", beta, "--path", shell.file];
  const file = await shell.cli<{ paneId: string }>("file", "open", ...pathArgs);
  await assertForeground("Keep this draft");
  const browser = await shell.cli<{ paneId: string }>(
    "browser",
    "open",
    "--workspace",
    beta,
    "--url",
    "about:blank",
  );
  await assertForeground("Keep this draft");
  const review = await shell.cli<{ paneId: string }>(
    "review",
    "open-document",
    ...pathArgs,
    "--conversation",
    agent.id,
  );
  await assertForeground("Keep this draft");

  const report = path.join(shell.folders[0], "background-report.html");
  await writeFile(
    report,
    "<title>Background report</title><p>Invented report</p>",
  );
  const open = (...flags: string[]) =>
    shell.cli<{ id: string; paneId: string }>(
      "page",
      "open",
      "--workspace",
      beta,
      "--conversation",
      agent.id,
      "--path",
      report,
      ...flags,
    );
  const registered = await open();
  await assertForeground("Keep this draft");
  await shell.page.keyboard.type(" while the report opens");
  await assertForeground("Keep this draft while the report opens");

  const betaWorkspace = await shell.workspace(beta);
  expect(betaWorkspace.panes.map((pane) => pane.id)).toEqual(
    expect.arrayContaining([
      file.paneId,
      browser.paneId,
      review.paneId,
      registered.paneId,
    ]),
  );
  await shell.cli("workspace", "focus", "--id", beta);
  await expect(shell.pane(registered.paneId)).toBeVisible();

  await shell.cli("workspace", "focus", "--id", alpha);
  await composer.click();
  expect(await open("--refresh", "true")).toEqual(registered);
  await assertForeground("Keep this draft while the report opens");

  await shell.cli("workspace", "focus", "--id", beta);
  await expect(shell.pane(registered.paneId)).toBeVisible();
  expect((await shell.state()).activeWorkspaceId).toBe(beta);
});

test("A slow registered page cannot undo a later workspace switch", async () => {
  const alpha = await shell.create("Alpha writing workspace");
  const writer = await shell.newChat(alpha, "codex");
  const beta = await shell.create("Beta agent workspace");
  const agent = await shell.newChat(beta, "codex");
  const report = path.join(shell.folders[0], "slow-report.html");
  await writeFile(report, "<title>Slow report</title><p>Invented report</p>");

  const app = shell.app!;
  await app.evaluate(({ app }) => {
    app.once("web-contents-created", (_event, contents) => {
      const load = contents.loadURL.bind(contents);
      contents.loadURL = (url, options) => {
        if (!new URL(url).pathname.endsWith("/slow-report.html"))
          return load(url, options);
        return new Promise<void>((resolve, reject) => {
          Object.assign(globalThis, {
            releaseSlowReport: () => {
              delete (globalThis as LoadGate).releaseSlowReport;
              void load(url, options).then(resolve, reject);
            },
          });
        });
      };
    });
  });
  const opening = shell.cli<{ paneId: string }>(
    "page",
    "open",
    "--workspace",
    beta,
    "--conversation",
    agent.id,
    "--path",
    report,
  );
  // Install a rejection handler before waiting for the fixture's load gate.
  void opening.catch(() => {});
  type LoadGate = typeof globalThis & { releaseSlowReport?: () => void };
  const release = () =>
    app.evaluate(() => (globalThis as LoadGate).releaseSlowReport?.());
  const composer = shell.pane(writer.paneId).locator(".composer textarea");
  try {
    await expect
      .poll(() =>
        app.evaluate(() => Boolean((globalThis as LoadGate).releaseSlowReport)),
      )
      .toBe(true);
    await shell.cli("workspace", "focus", "--id", alpha);
    await composer.click();
    await shell.page.keyboard.type("Still writing");
    await release();
    const registered = await opening;
    expect((await shell.state()).activeWorkspaceId).toBe(alpha);
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Still writing");
    await shell.cli("workspace", "focus", "--id", beta);
    await expect(shell.pane(registered.paneId)).toBeVisible();
  } finally {
    await release();
  }
});

test("A native click gives an inactive registered split keyboard focus", async () => {
  test.skip(process.platform !== "linux", "Requires the isolated X11 desktop");
  const workspace = await shell.create("Example split");
  const chat = await shell.newChat(workspace, "codex");
  await shell.cli(
    "pane",
    "split",
    "--workspace",
    workspace,
    "--id",
    chat.paneId,
    "--direction",
    "right",
  );
  const file = path.join(shell.folders[0], "example-page.html");
  await writeFile(
    file,
    `<!doctype html><title>Example report</title><button>Select phrase</button><p>Quiet lantern</p><script>
    const phrase = document.querySelector('p');
    document.querySelector('button').addEventListener('click', () => {
      const range = document.createRange();
      range.selectNodeContents(phrase);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    document.addEventListener('copy', event => {
      event.preventDefault();
      document.body.dataset.copied = String(getSelection().toString() === phrase.textContent);
    });
  </script>`,
  );
  const registered = await shell.cli<{ id: string; paneId: string }>(
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    chat.id,
    "--path",
    file,
  );
  const inspect = () =>
    shell.cli<{ url: string; visible: boolean }>(
      "browser",
      "inspect",
      "--id",
      registered.id,
    );
  const { url } = await inspect();
  let page: Page | undefined;
  await expect
    .poll(() => {
      page = shell
        .app!.context()
        .pages()
        .find((candidate) => candidate.url() === url);
      return Boolean(page);
    })
    .toBe(true);
  const viewport = shell
    .pane(registered.paneId)
    .getByRole("region", { name: "Browser content" });
  const button = page!.getByRole("button", { name: "Select phrase" });
  const composer = shell.pane(chat.paneId).locator(".composer textarea");
  await expect(composer).toBeVisible();
  const chatBox = (await composer.boundingBox())!;
  await click(chatBox.x + 12, chatBox.y + 12);
  await expect(composer).toBeFocused();
  await expect
    .poll(async () => (await shell.workspace(workspace)).activePaneId)
    .toBe(chat.paneId);

  const slot = (await viewport.boundingBox())!;
  const control = (await button.boundingBox())!;
  await click(
    slot.x + control.x + control.width / 2,
    slot.y + control.y + control.height / 2,
  );
  await expect
    .poll(() => page!.evaluate(() => getSelection()?.toString()))
    .toBe("Quiet lantern");
  await run("xdotool", ["key", "ctrl+c"]);
  await expect(page!.locator("body")).toHaveAttribute("data-copied", "true");
  await expect
    .poll(async () => (await shell.workspace(workspace)).activePaneId)
    .toBe(registered.paneId);
  await expect.poll(async () => (await inspect()).visible).toBe(true);

  const nativeFocus = () =>
    shell.app!.evaluate(
      ({ webContents }, url) =>
        webContents.getFocusedWebContents()?.getURL() === url,
      url,
    );
  await expect.poll(nativeFocus).toBe(true);
  await run("xdotool", ["key", "ctrl+comma"]);
  const settings = shell.page.getByRole("dialog", {
    name: "Settings",
    exact: true,
  });
  await expect(settings).toBeVisible();
  await expect.poll(async () => (await inspect()).visible).toBe(false);
  await expect.poll(nativeFocus).toBe(false);
  await run("xdotool", ["key", "Escape"]);
  await expect(settings).toBeHidden();
  await expect.poll(async () => (await inspect()).visible).toBe(true);
  await expect.poll(nativeFocus).toBe(true);

  await click(chatBox.x + 12, chatBox.y + 12);
  await expect(composer).toBeFocused();
  await shell.create("Other example workspace");
  await expect.poll(async () => (await inspect()).visible).toBe(false);
  await shell.cli("workspace", "focus", "--id", workspace);
  await expect.poll(async () => (await inspect()).visible).toBe(true);
});

test("Opening a registered file reuses its native form and refreshes only on request", async ({}, info) => {
  const workspace = await shell.create("Reusable artifact task");
  const origin = await shell.newChat(workspace, "codex");
  const other = await shell.newChat(workspace, "kimi");
  const file = path.join(shell.folders[0], "artifact.html");
  const alias = path.join(shell.folders[0], "artifact-alias.html");
  const document = (title: string) =>
    `<!doctype html><title>Invented artifact</title><h1>${title}</h1><label>Answer<input></label>`;
  await writeFile(file, document("First revision"));
  await symlink(file, alias);
  type Opened = { id: string; paneId: string };
  const args = (filePath = file, conversation = origin.id) => [
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    conversation,
    "--path",
    filePath,
  ];
  const open = (filePath = file, ...flags: string[]) =>
    shell.cli<Opened>(...args(filePath), ...flags);
  const [opened, viaAlias, concurrent] = await Promise.all([
    open(),
    open(alias),
    open(),
  ]);
  expect(viaAlias).toEqual(opened);
  expect(concurrent).toEqual(opened);
  const registered = () =>
    shell
      .cli<AppState>("state")
      .then((state) =>
        state.browsers.filter(
          (record) => record.agentPage?.conversationId === origin.id,
        ),
      );
  expect(await registered()).toHaveLength(1);
  const inspect = (id = opened.id) =>
    shell.cli<{ url: string; error?: string }>(
      "browser",
      "inspect",
      "--id",
      id,
    );
  async function locate(id: string, heading: string) {
    const { url } = await inspect(id);
    let page: Page | undefined;
    await expect
      .poll(() => {
        page = shell
          .app!.context()
          .pages()
          .find((candidate) => candidate.url() === url);
        return Boolean(page);
      })
      .toBe(true);
    await expect(page!.getByRole("heading", { name: heading })).toBeVisible();
    return page!;
  }
  const page = await locate(opened.id, "First revision");
  const entryUrl = page.url();
  const answer = page.getByLabel("Answer");
  await answer.fill("Keep this unsent answer");
  await writeFile(file, document("Second revision"));
  expect(
    (await shell.raw(...args(path.join(shell.folders[0], "missing.html"))))
      .code,
  ).not.toBe(0);
  expect((await shell.raw(...args(), "--refresh", "yes")).code).not.toBe(0);

  const foreground = await shell.create("Another invented workspace");
  expect(await open(alias, "--refresh", "false")).toEqual(opened);
  const state = await shell.state();
  expect(state.activeWorkspaceId).toBe(foreground);
  expect(
    state.workspaces.find(({ id }) => id === workspace)?.activePaneId,
  ).toBe(opened.paneId);
  await shell.cli("workspace", "focus", "--id", workspace);
  await expect(shell.pane(opened.paneId)).toBeVisible();
  await expect(answer).toHaveValue("Keep this unsent answer");
  await expect(
    page.getByRole("heading", { name: "First revision" }),
  ).toBeVisible();
  await page.screenshot({ path: info.outputPath("artifact-reused.png") });

  expect(await open(file, "--refresh", "true")).toEqual(opened);
  expect(page.url()).toBe(entryUrl);
  await expect(
    page.getByRole("heading", { name: "Second revision" }),
  ).toBeVisible();
  await expect(answer).toHaveValue("");
  await page.screenshot({ path: info.outputPath("artifact-refreshed.png") });
  const distinct = await shell.cli<Opened>(...args(file, other.id));
  expect(distinct.id).not.toBe(opened.id);
  expect(distinct.paneId).not.toBe(opened.paneId);
  expect((await inspect(distinct.id)).url).not.toBe(entryUrl);
  expect(await shell.prompts()).toHaveLength(0);

  // Retain the persisted identity even if startup cannot load the file.
  await shell.stop();
  const removed = file + ".saved";
  await rename(file, removed);
  await shell.start();
  await expect.poll(async () => (await inspect()).error).toContain("ENOENT");
  expect((await shell.raw(...args())).code).not.toBe(0);
  expect(await registered()).toHaveLength(1);
  await rename(removed, file);
  const [restored, alongsideRestore] = await Promise.all([open(), open(alias)]);
  expect(restored).toEqual(opened);
  expect(alongsideRestore).toEqual(opened);
  const restoredPage = await locate(opened.id, "Second revision");
  expect(await restoredPage.evaluate(() => typeof window.cod)).toBe(
    "undefined",
  );
  expect(await registered()).toHaveLength(1);
  expect(await shell.prompts()).toHaveLength(0);
});

test("Registered local form binds its real isolated view to one origin conversation", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Artifact response task");
  const origin = await shell.newChat(workspace, "codex");
  const decoy = await shell.newChat(workspace, "kimi");
  const file = path.join(shell.folders[0], "artifact.html");
  await writeFile(
    file,
    `<!doctype html><title>Invented artifact</title><h1>Choose export limits</h1><form><label>Answer<input name="answer"></label><button>Submit response</button></form><output aria-label="Form result"></output><script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();document.querySelector('output').textContent=JSON.stringify(await codPage.submit({answer:document.querySelector('input').value}))}</script>`,
  );
  const opened = await shell.cli<{ id: string; paneId: string }>(
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    origin.id,
    "--path",
    file,
  );
  const record = await shell.cli<{ url: string }>(
    "browser",
    "inspect",
    "--id",
    opened.id,
  );
  let page: Page | undefined;
  await expect
    .poll(() => {
      page = shell
        .app!.context()
        .pages()
        .find((candidate) => candidate.url() === record.url);
      return !!page;
    })
    .toBe(true);
  await expect(
    page!.getByRole("heading", { name: "Choose export limits" }),
  ).toBeVisible();
  expect(
    await page!.evaluate(() => ({
      node: typeof (window as unknown as { require?: unknown }).require,
      cod: typeof window.cod,
    })),
  ).toEqual({ node: "undefined", cod: "undefined" });
  const bad = await page!.evaluate(
    async (id) =>
      (
        window as unknown as {
          codPage: { submit: (value: unknown) => Promise<{ ok: boolean }> };
        }
      ).codPage.submit({
        conversationId: id,
        answer: "must not route elsewhere",
      }),
    decoy.id,
  );
  expect(bad.ok).toBe(false);
  expect(await shell.prompts()).toHaveLength(0);
  await page!.getByLabel("Answer", { exact: true }).fill("100000 rows");
  await page!
    .getByRole("button", { name: "Submit response", exact: true })
    .click();
  await expect(page!.getByLabel("Form result")).toContainText('"ok":true');
  await expect
    .poll(async () =>
      (await shell.inspect(origin.id)).messages
        .map((message) => message.text)
        .join("\n"),
    )
    .toContain("100000 rows");
  expect((await shell.inspect(decoy.id)).messages).toEqual([]);
  await expect
    .poll(async () => (await shell.inspect(origin.id)).status)
    .toBe("ready");
  const repeated = await page!.evaluate(async () =>
    (
      window as unknown as {
        codPage: { submit: (value: unknown) => Promise<{ ok: boolean }> };
      }
    ).codPage.submit({ answer: "duplicate must not send" }),
  );
  expect(repeated.ok).toBe(false);
  expect(await shell.prompts()).toHaveLength(1);
  await shell.page.screenshot({
    path: info.outputPath("registered-artifact-shell.png"),
  });
  await page!.screenshot({
    path: info.outputPath("registered-artifact-content.png"),
  });
  await page!.getByRole("heading", { name: "Choose export limits" }).click();
  // Host accelerators use Electron's native input path, not CDP DOM key dispatch.
  await shell.app!.evaluate(({ webContents }, url) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL() === url)!;
    contents.focus();
    const modifiers: Array<"meta" | "control" | "shift"> = [
      process.platform === "darwin" ? "meta" : "control",
      "shift",
    ];
    contents.sendInputEvent({ type: "keyDown", keyCode: "P", modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode: "P", modifiers });
  }, record.url);
  await expect(
    shell.page.getByRole("dialog", { name: /command/i }),
  ).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await shell.cli("conversation", "show", "--id", origin.id);
  const packet = shell
    .pane(origin.paneId)
    .locator("details.structured-message");
  const summary = packet.locator("summary");
  await expect(summary).toHaveText("Response to artifact.html");
  await summary.click();
  await expect(packet.locator("pre")).toBeVisible();
  await expect(packet.locator("pre")).toContainText("100000 rows");
  await shell.cli(
    "conversation",
    "rename",
    "--id",
    decoy.id,
    "--name",
    "Invented renamed conversation",
  );
  await expect(packet.locator("pre")).toBeVisible();
  await shell.cli(
    "pane",
    "focus",
    "--workspace",
    workspace,
    "--id",
    opened.paneId,
  );
  await shell.stop();
  await shell.start();
  const restored = await shell.cli<{
    url: string;
    agentPage: { submission: { status: string } };
  }>("browser", "inspect", "--id", opened.id);
  expect(restored.agentPage.submission.status).toBe("completed");
  await expect
    .poll(() => {
      page = shell
        .app!.context()
        .pages()
        .find((candidate) => candidate.url() === restored.url);
      return !!page;
    })
    .toBe(true);
  for (const refresh of [false, true]) {
    expect(
      await shell.cli(
        "page",
        "open",
        "--workspace",
        workspace,
        "--conversation",
        origin.id,
        "--path",
        file,
        "--refresh",
        String(refresh),
      ),
    ).toEqual(opened);
    await expect(
      page!.getByLabel("Answer", { exact: true }),
    ).not.toBeEditable();
  }
  const afterRestart = await page!.evaluate(async () =>
    (
      window as unknown as {
        codPage: { submit: (value: unknown) => Promise<{ ok: boolean }> };
      }
    ).codPage.submit({ answer: "restart must not resend" }),
  );
  expect(afterRestart.ok).toBe(false);
  expect(await shell.prompts()).toHaveLength(1);
  await shell.app!.evaluate(({ webContents }, url) => {
    const contents = webContents
      .getAllWebContents()
      .find((item) => item.getURL() === url)!;
    contents.focus();
    const modifiers: Array<"meta" | "control"> = [
      process.platform === "darwin" ? "meta" : "control",
    ];
    contents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers });
    contents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers });
  }, restored.url);
  await expect(shell.pane(opened.paneId)).toHaveCount(0);
  expect((await shell.state()).activeWorkspaceId).toBe(workspace);
  expect((await shell.inspect(origin.id)).nativeId).toBeTruthy();
});

async function openResponseForm() {
  await shell.startManagedCodex();
  const workspace = await shell.create("Artifact response boundaries");
  const chat = await shell.newChat(workspace, "codex");
  const file = path.join(shell.folders[0], "response-form.html");
  await writeFile(
    file,
    `<!doctype html><h1>Example report</h1><form><label>Comment <input name="comment"></label><button>Send comments</button></form><output aria-label="Result"></output><script>document.querySelector('form').onsubmit=async e=>{e.preventDefault();document.querySelector('output').textContent=JSON.stringify(await codPage.submit({comment:document.querySelector('input').value}))}</script>`,
  );
  const opened = await shell.cli<{ id: string; paneId: string }>(
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    chat.id,
    "--path",
    file,
  );
  const inspect = () =>
    shell.cli<{
      url: string;
      agentPage: { submission?: { id: string; status: string } };
    }>("browser", "inspect", "--id", opened.id);
  const locate = async () => {
    const { url } = await inspect();
    let page: Page | undefined;
    await expect
      .poll(() => {
        page = shell
          .app!.context()
          .pages()
          .find((candidate) => candidate.url() === url);
        return !!page;
      })
      .toBe(true);
    await expect(
      page!.getByRole("heading", { name: "Example report" }),
    ).toBeVisible();
    return page!;
  };
  return { workspace, chat, opened, inspect, locate };
}

async function sendResponse(page: Page, comment: string) {
  await page.getByLabel("Comment").fill(comment);
  await page.getByRole("button", { name: "Send comments" }).click();
  await expect(page.getByLabel("Result")).toContainText('"ok":true');
}

test("Artifact responses queue while an approval is pending and reach the bound chat once", async ({}, info) => {
  const { chat, opened, inspect, locate } = await openResponseForm();
  const page = await locate();
  await shell.send(chat.id, "[approve] Existing task");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("waiting");
  await sendResponse(page, "Add filters to the example report");
  await expect(page.locator("html")).toHaveAttribute(
    "data-cod-submission",
    "queued",
  );
  await expect(page.getByLabel("Comment")).not.toBeEditable();
  const status = shell.pane(opened.paneId).getByLabel("Agent page status");
  await expect(status).toHaveText("Response queued");
  await shell.page.screenshot({
    path: info.outputPath("registered-page-response-queued.png"),
  });
  await page.screenshot({
    path: info.outputPath("registered-page-response-form-locked.png"),
  });
  expect(
    await page.evaluate(() =>
      (window as any).codPage.submit({ comment: "duplicate" }),
    ),
  ).toMatchObject({ ok: false });
  const submission = (await inspect()).agentPage.submission!;
  expect(submission.status).toBe("queued");
  expect(await shell.prompts()).toHaveLength(1);

  await page.reload();
  await expect(page.locator("html")).toHaveAttribute(
    "data-cod-submission",
    "queued",
  );
  await expect(page.getByLabel("Comment")).not.toBeEditable();
  expect((await inspect()).agentPage.submission).toEqual(submission);

  const approval = (await shell.inspect(chat.id)).pendingPermissions[0];
  await shell.cli(
    "conversation",
    "permission",
    "--id",
    chat.id,
    "--request-id",
    approval.id,
    "--option-id",
    approval.options.find((option) => option.label === "Allow once")!.id,
  );
  await expect
    .poll(async () => (await inspect()).agentPage.submission)
    .toMatchObject({ id: submission.id, status: "completed" });
  await expect(status).toHaveText("Response sent");
  const prompts = await shell.prompts();
  expect(prompts).toHaveLength(2);
  expect(prompts[1].nativeId).toBe(chat.nativeId);
  expect(JSON.stringify(prompts[1].message)).toContain(
    "Add filters to the example report",
  );
});

for (const recovery of ["app restart", "workspace reopen"] as const) {
  test(`A queued artifact response survives ${recovery} and continues once from the origin chat`, async () => {
    const { workspace, chat, opened, inspect, locate } =
      await openResponseForm();
    let page = await locate();
    await shell.send(chat.id, "[hold] Existing task");
    await sendResponse(page, "Keep keyboard navigation in the example");
    const submission = (await inspect()).agentPage.submission!;
    expect(submission.status).toBe("queued");
    expect(await shell.prompts()).toHaveLength(1);
    const draft = "Keep the independent chat draft";
    await shell.page.evaluate(
      (request) =>
        window.cod.invoke({ op: "conversation.composer", ...request }),
      { workspace, paneId: chat.paneId, text: draft },
    );
    if (recovery === "app restart") {
      await shell.quitWithChoice("Stop");
      await shell.start();
    } else {
      await shell.cli(
        "workspace",
        "close",
        "--id",
        workspace,
        "--force",
        "true",
      );
      await shell.cli("workspace", "reopen", "--id", workspace);
    }
    page = await locate();
    await expect(page.locator("html")).toHaveAttribute(
      "data-cod-submission",
      "queued",
    );
    await expect(page.getByLabel("Comment")).not.toBeEditable();
    await expect(
      shell.pane(opened.paneId).getByLabel("Agent page status"),
    ).toHaveText("Response queued. Continue the queue in the chat.");
    expect((await inspect()).agentPage.submission).toEqual(submission);
    expect(await shell.prompts()).toHaveLength(1);

    await shell.cli(
      "pane",
      "focus",
      "--workspace",
      workspace,
      "--id",
      chat.paneId,
    );
    const pane = shell.pane(chat.paneId);
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await expect(composer).toHaveValue(draft);
    await expect(pane.getByLabel("Queued messages")).toContainText(
      "Response to response-form.html",
    );
    await pane.getByRole("button", { name: "Continue queue" }).click();
    await expect
      .poll(async () => (await inspect()).agentPage.submission)
      .toMatchObject({ id: submission.id, status: "completed" });
    await expect(composer).toHaveValue(draft);
    const prompts = await shell.prompts();
    expect(prompts).toHaveLength(2);
    expect(prompts[1].nativeId).toBe(chat.nativeId);
    expect(JSON.stringify(prompts[1].message)).toContain(
      "Keep keyboard navigation in the example",
    );
  });
}
test("An admitted artifact response with uncertain delivery never replays across restart", async () => {
  const { chat, inspect, locate } = await openResponseForm();
  let page = await locate();
  await sendResponse(page, "[crash] admitted response");
  await expect
    .poll(async () => (await inspect()).agentPage.submission?.status)
    .toBe("uncertain");
  await expect(page.getByLabel("Comment")).not.toBeEditable();
  const submitted = (await inspect()).agentPage.submission;
  expect(submitted?.id).toBeTruthy();
  const original = await shell.prompts();
  expect(original).toHaveLength(1);
  expect(original[0]?.nativeId).toBe(chat.nativeId);
  await shell.stop();
  await shell.start();
  page = await locate();
  expect((await inspect()).agentPage.submission).toEqual(submitted);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  await expect(page.getByLabel("Comment")).not.toBeEditable();
  expect(
    await page.evaluate(() =>
      (window as any).codPage.submit({ comment: "duplicate" }),
    ),
  ).toMatchObject({ ok: false });
  expect(await shell.prompts()).toEqual(original);
});

test("Registered report links and CLI navigation preserve the origin and isolate linked documents", async () => {
  const workspace = await shell.create("Invented report task");
  const origin = await shell.newChat(workspace, "codex");
  const file = path.join(shell.folders[0], "report.html");
  await writeFile(
    file,
    '<h1>Invented report</h1><a href="evidence.html">Evidence</a>',
  );
  await writeFile(
    path.join(shell.folders[0], "evidence.html"),
    '<h1>Invented evidence</h1><script src="evidence.js"></script>',
  );
  await writeFile(
    path.join(shell.folders[0], "evidence.js"),
    'document.body.dataset.loaded="yes"',
  );
  const opened = await shell.cli<{ id: string }>(
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    origin.id,
    "--path",
    file,
  );
  const record = await shell.cli<{ url: string }>(
    "browser",
    "inspect",
    "--id",
    opened.id,
  );
  let page: Page | undefined;
  await expect
    .poll(() => {
      page = shell
        .app!.context()
        .pages()
        .find((p) => p.url() === record.url);
      return !!page;
    })
    .toBe(true);
  await page!.getByRole("link", { name: "Evidence", exact: true }).click();
  await expect(
    page!.getByRole("heading", { name: "Invented evidence" }),
  ).toBeVisible();
  await expect(page!.locator("body")).toHaveAttribute("data-loaded", "yes");
  expect(await page!.evaluate(() => typeof (window as any).codPage)).toBe(
    "undefined",
  );
  await shell.cli("browser", "back", "--id", opened.id);
  await expect(
    page!.getByRole("heading", { name: "Invented report" }),
  ).toBeVisible();
  expect(await page!.evaluate(() => typeof (window as any).codPage)).toBe(
    "object",
  );
  await shell.cli("browser", "forward", "--id", opened.id);
  await expect(
    page!.getByRole("heading", { name: "Invented evidence" }),
  ).toBeVisible();
  await shell.cli("browser", "reload", "--id", opened.id);
  await expect(page!.locator("body")).toHaveAttribute("data-loaded", "yes");
  const reopen = (...flags: string[]) =>
    shell.cli(
      "page",
      "open",
      "--workspace",
      workspace,
      "--conversation",
      origin.id,
      "--path",
      file,
      ...flags,
    );
  expect(await reopen()).toEqual(opened);
  await expect(
    page!.getByRole("heading", { name: "Invented evidence" }),
  ).toBeVisible();
  expect(await reopen("--refresh", "true")).toEqual(opened);
  await expect(
    page!.getByRole("heading", { name: "Invented report" }),
  ).toBeVisible();
  expect(page!.url()).toBe(record.url);
  expect(await shell.prompts()).toHaveLength(0);
});
