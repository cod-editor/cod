import { test as base, expect, type Locator } from "@playwright/test";
import { execFileSync } from "node:child_process";
import {
  writeFile,
  readFile,
  realpath,
  rm,
  mkdir,
  rename,
  chmod,
} from "node:fs/promises";
import path from "node:path";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { WorkspaceApp, tabTo, modifier } from "./helpers/workspace-app";
import { orderedGroups } from "../../src/workspace-layout";

const test = base.extend<{ managedCodex: boolean }>({
  managedCodex: [false, { option: true }],
});
// File-reference cases use the approved managed integration in a disposable profile.
const it = test.extend({ managedCodex: true });

let app: WorkspaceApp;
let workspace: string;
const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const marker = "INVENTED_PROJECT_SEARCH";
const source = (index: number) =>
  `export const greeting = "${marker}_${index}";\nexport const count = 1;\n`;
async function open(file: string) {
  const result = await app.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    file,
  );
  return app.pane(result.paneId);
}
function editor(pane: Locator) {
  return pane.getByRole("textbox", { name: "File contents", exact: true });
}
async function focusTreeItem(target: Locator) {
  const alreadyInTree = await app.page.evaluate(() =>
    Boolean(
      document.activeElement?.closest('[role="tree"][aria-label="File tree"]'),
    ),
  );
  if (!alreadyInTree) {
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    await expect(
      app.page.getByRole("textbox", { name: "Filter commands" }),
    ).toBeFocused();
    await app.page.keyboard.type("Focus files / return");
    await expect(
      app.page.getByRole("button", {
        name: "Focus files / return",
        exact: true,
      }),
    ).toHaveAttribute("aria-current", "true");
    await app.page.keyboard.press("Enter");
  }
  await app.page.keyboard.press("Home");
  for (let index = 0; index < 100; index++) {
    if (await target.evaluate((node) => node === document.activeElement))
      return;
    await app.page.keyboard.press("ArrowDown");
  }
  await expect(target).toBeFocused();
}
async function activate(target: Locator) {
  if (
    await target.evaluate((node) => Boolean(node.closest(".searchable-list")))
  ) {
    const query = app.page.getByRole("dialog").getByRole("textbox");
    await expect(query).toBeFocused();
    const id = await target.getAttribute("id");
    for (let attempts = 0; attempts < 100; attempts++) {
      if ((await query.getAttribute("aria-activedescendant")) === id) break;
      await query.press("ArrowDown");
    }
    await expect(query).toHaveAttribute("aria-activedescendant", id!);
    await query.press("Enter");
    return;
  }
  if ((await target.getAttribute("role")) === "treeitem")
    await focusTreeItem(target);
  else await tabTo(app.page, target);
  await app.page.keyboard.press("Enter");
}

test.beforeEach(async ({ managedCodex }) => {
  app = managedCodex ? new ChatApp() : new WorkspaceApp();
  await app.prepare();
  app.folders = await Promise.all(
    app.folders.map((folder) => realpath(folder)),
  );
  for (const [index, folder] of app.folders.entries()) {
    git(folder, "checkout", "-B", "main");
    await writeFile(path.join(folder, "same.ts"), source(index));
    await writeFile(
      path.join(folder, "spec.md"),
      `# Repository ${index}\n\n${marker}\n`,
    );
    git(folder, "add", "--all");
    git(folder, "commit", "-m", "Invented baseline");
  }
  if (app instanceof ChatApp) await app.startManagedCodex();
  else await app.start();
  workspace = await app.create("Files fixture");
  for (const folder of app.folders)
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      folder,
    );
  await app.page
    .getByRole("button", { name: "Toggle files", exact: true })
    .click();
});
test.afterEach(async () => {
  await app?.cleanup();
});

test("Hidden Files stops disk polling and reopening refreshes visible Git badges", async () => {
  const panel = app.page.locator("#project-panel");
  const toggle = app.page.getByRole("button", {
    name: "Toggle files",
    exact: true,
  });
  const folder = app.folders[0];
  const nested = path.join(folder, "nested");
  await toggle.click();
  await expect(panel).toBeHidden();
  await app.app!.evaluate(({ ipcMain }) => {
    const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    const calls: string[] = ((globalThis as any).filePolls = []);
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", (event, request) => {
      if (request.op === "project.list") calls.push(request.path);
      if (request.op === "git.repositories")
        calls.push(JSON.stringify(request.folders) ?? "unbounded");
      if (request.op === "git.changes") calls.push(request.repoRoot);
      return original(event, request);
    });
  });
  const polls = () =>
    app.app!.evaluate(
      () => (globalThis as any).filePolls.splice(0) as string[],
    );
  await mkdir(nested);
  await writeFile(path.join(folder, "same.ts"), "updated");
  // Observe a full interval with the tree closed.
  await app.page.waitForTimeout(3300);
  expect(await polls()).toEqual([]);
  await toggle.click();
  const root = panel.getByRole("treeitem", {
    name: path.basename(folder),
    exact: true,
  });
  await expect(
    root
      .locator("..")
      .getByRole("treeitem", { name: "same.ts" })
      .locator(".file-status"),
  ).toHaveText("M");
  const row = panel.getByRole("treeitem", { name: "nested", exact: true });
  await row.click();
  git(nested, "init", "-b", "main");
  await writeFile(path.join(nested, "new.txt"), "new");
  await expect(
    panel.getByRole("treeitem", { name: "new.txt" }).locator(".file-status"),
  ).toHaveText("?", { timeout: 8000 });
  expect(await polls()).not.toContain("unbounded");
  await root.click();
  await expect(row).toBeHidden();
  await polls();
  await app.page.waitForTimeout(3300);
  const calls = await polls();
  expect(calls).toContain(app.folders[1]);
  expect(calls).not.toContain(nested);
  expect(calls).not.toContain(folder);
  const desktop = app.app!.process();
  await app.stop();
  await expect.poll(() => desktop.exitCode).toBe(0);
});

test("S3 keyboard tree, highlighted editing, save and reopening preserve the intended repository", async ({}, info) => {
  const tree = app.page.getByRole("tree", { name: "File tree", exact: true });
  const root = tree.getByRole("treeitem", {
    name: path.basename(app.folders[1]),
    exact: true,
  });
  await focusTreeItem(root);
  await app.page.keyboard.press("ArrowRight");
  const file = root
    .locator("..")
    .getByRole("treeitem", { name: "same.ts", exact: true });
  await focusTreeItem(file);
  await app.overview();
  await expect(file).not.toBeFocused();
  await app.page.keyboard.press("Escape");
  await expect(file).toBeFocused();
  await activate(file);
  const pane = app.page
    .getByTestId("pane")
    .filter({
      has: app.page.getByRole("textbox", {
        name: "File contents",
        exact: true,
      }),
    })
    .last();
  await expect(editor(pane)).toHaveValue(source(1));
  await expect(pane.locator('[data-language="typescript"]')).toBeVisible();
  await expect(pane.locator("[data-syntax-token]").first()).toBeVisible();
  const changed = source(1) + "// keyboard edit\n";
  await editor(pane).fill(changed);
  await editor(pane).press(`${modifier}+s`);
  await expect
    .poll(() => readFile(path.join(app.folders[1], "same.ts"), "utf8"))
    .toBe(changed);
  expect(await readFile(path.join(app.folders[0], "same.ts"), "utf8")).toBe(
    source(0),
  );
  await expect(
    editor(await open(path.join(app.folders[1], "same.ts"))),
  ).toHaveValue(changed);
  // Nested folders exercise the same tree after edits, rather than a separate static mock.
  const docsPath = path.join(app.folders[1], "docs");
  for (const directory of ["nested", "z-final"])
    await mkdir(path.join(docsPath, directory), { recursive: true });
  await writeFile(
    path.join(docsPath, "nested", "first.md"),
    "# First fixture\n",
  );
  await writeFile(path.join(docsPath, "nested", "last.md"), "# Last fixture\n");
  await writeFile(path.join(docsPath, "z-final", "leaf.md"), "# Guide leaf\n");
  await writeFile(path.join(docsPath, "notes.md"), "# Notes fixture\n");
  const docs = tree.getByRole("treeitem", { name: "docs", exact: true });
  await expect(docs).toBeVisible();
  await docs.locator("svg").click();
  await expect(docs).toHaveAttribute("aria-expanded", "true");
  await docs.locator("svg").click();
  await expect(docs).toHaveAttribute("aria-expanded", "false");
  await focusTreeItem(docs);
  await app.page.keyboard.press("ArrowRight");
  await expect(docs).toHaveAttribute("aria-expanded", "true");
  await app.page.keyboard.press("ArrowRight");
  const nested = tree.getByRole("treeitem", { name: "nested", exact: true });
  await expect(nested).toBeFocused();
  // Queue entering an unloaded folder, then leave and return before its real
  // directory request completes. The earlier request must not steal focus.
  await nested.evaluate((row) => {
    for (let i = 0; i < 2; i++)
      row.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowRight",
          bubbles: true,
          cancelable: true,
        }),
      );
    (row as HTMLElement).blur();
    (row as HTMLElement).focus();
  });
  await expect(
    tree.getByRole("treeitem", { name: "first.md", exact: true }),
  ).toBeVisible();
  await expect(nested).toBeFocused();
  await app.page.keyboard.press("ArrowLeft");
  await app.page.keyboard.press("ArrowRight");
  await app.page.keyboard.press("ArrowRight");
  await expect(
    tree.getByRole("treeitem", { name: "first.md", exact: true }),
  ).toBeFocused();
  await app.page.keyboard.press("ArrowDown");
  await expect(
    tree.getByRole("treeitem", { name: "last.md", exact: true }),
  ).toBeFocused();
  await app.page.keyboard.press("ArrowLeft");
  await expect(nested).toBeFocused();
  const finalFolder = tree.getByRole("treeitem", {
    name: "z-final",
    exact: true,
  });
  await finalFolder.click();
  await expect(finalFolder).toHaveAttribute("aria-expanded", "true");
  const leaf = tree.getByRole("treeitem", { name: "leaf.md", exact: true });
  await leaf.click();
  await expect(
    app.page.getByRole("textbox", { name: "File contents", exact: true }),
  ).toHaveValue("# Guide leaf\n");
  await expect(
    app.page.getByRole("textbox", { name: "File contents", exact: true }),
  ).toBeFocused();
  await focusTreeItem(leaf);
  await app.page.keyboard.press("Shift+F10");
  await expect(
    app.page.getByRole("button", { name: "Markdown preview", exact: true }),
  ).toBeVisible();
  await app.page.keyboard.press("Escape");
  await expect(leaf).toBeFocused();
  await app.page.screenshot({ path: info.outputPath("nested-file-tree.png") });
  await tree.screenshot({
    path: info.outputPath("nested-file-tree-detail.png"),
  });
  await root.click({ button: "right" });
  await expect(
    app.page.getByRole("button", { name: "Add folder...", exact: true }),
  ).toBeVisible();
  await expect(
    app.page.getByRole("button", {
      name: "Remove from workspace",
      exact: true,
    }),
  ).toBeVisible();
  await app.page.keyboard.press("Escape");
  await docs.click();
  await expect(docs).toHaveAttribute("aria-expanded", "false");
  await expect(leaf).toBeHidden();
  await app.page.screenshot({
    path: info.outputPath("collapsed-file-tree.png"),
  });
});

test("Editor copy and cut use the logical line when the selection is empty", async () => {
  const longLine = "A logical line that wraps. ".repeat(80).trimEnd();
  const content = `first\n${longLine}\n\nfinal`;
  const file = path.join(app.folders[0], "clipboard.md");
  await writeFile(file, content);
  const view = editor(await open(file));
  await expect(view).toHaveValue(content);
  await view.focus();
  const select = (start: number, end = start) =>
    view.evaluate(
      (element: HTMLTextAreaElement, range) =>
        element.setSelectionRange(range.start, range.end),
      { start, end },
    );
  const clipboard = () =>
    app.app!.evaluate(({ clipboard }) => clipboard.readText());
  const press = (key: string) => app.page.keyboard.press(`${modifier}+${key}`);

  await select("first\n".length + 150);
  await press("C");
  await expect.poll(clipboard).toBe(longLine + "\n");
  await expect(view).toHaveValue(content);
  expect(
    await view.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([156, 156]);

  await select(0, 3);
  await press("C");
  await expect.poll(clipboard).toBe("fir");
  await press("X");
  await expect.poll(clipboard).toBe("fir");
  await expect(view).toHaveValue(content.slice(3));
  await press("Z");
  await expect(view).toHaveValue(content);

  await select(content.lastIndexOf("\n"));
  await press("X");
  await expect.poll(clipboard).toBe("\n");
  await expect(view).toHaveValue(`first\n${longLine}\nfinal`);
  await press("Z");
  await expect(view).toHaveValue(content);

  await select(content.length);
  await press("C");
  await expect.poll(clipboard).toBe("final\n");
  await press("X");
  await expect.poll(clipboard).toBe("final\n");
  await expect(view).toHaveValue(`first\n${longLine}\n`);
  await press("Z");
  await expect(view).toHaveValue(content);

  await select(1);
  await press("X");
  await expect.poll(clipboard).toBe("first\n");
  await expect(view).toHaveValue(content.slice("first\n".length));
  await press("Z");
  await expect(view).toHaveValue(content);
});

test("S3 workspace search uses both explicit roots, shows truncation and opens keyboard-selected result", async () => {
  await app.page.keyboard.press(`${modifier}+Shift+f`);
  const query = app.page.getByRole("textbox", {
    name: "Workspace search",
    exact: true,
  });
  await tabTo(app.page, query);
  await query.fill(marker);

  const results = app.page.getByRole("region", {
    name: "Search results",
    exact: true,
  });
  await expect(results).toContainText(
    `${path.basename(app.folders[0])}/same.ts`,
  );
  await expect(results).toContainText(
    `${path.basename(app.folders[1])}/same.ts`,
  );
  const target = results
    .getByRole("button")
    .filter({ hasText: `${path.basename(app.folders[1])}/same.ts` })
    .first();
  await activate(target);
  await expect(
    app.page
      .getByRole("textbox", { name: "File contents", exact: true })
      .last(),
  ).toHaveValue(source(1));
  const limited = await app.cli<{ matches: unknown[]; truncated: boolean }>(
    "project",
    "search",
    "--workspace",
    workspace,
    "--query",
    marker,
    "--max-results",
    "1",
  );
  expect(limited.matches).toHaveLength(1);
  expect(limited.truncated).toBe(true);
  await writeFile(
    path.join(app.folders[0], "many.txt"),
    `${marker}\n`.repeat(110),
  );
  await app.page.keyboard.press(`${modifier}+Shift+f`);
  await app.page
    .getByRole("textbox", { name: "Workspace search", exact: true })
    .fill(marker);
  await expect(results).toContainText(/truncat|limit/i);
});

test("S3 file pickers keep keyboard results when a registered folder and child are unavailable", async ({}, info) => {
  const [missing, healthy] = app.folders;
  const moved = missing + "-temporarily-moved";
  const child = path.join(healthy, "temporarily-unreadable");
  await mkdir(child);
  await writeFile(path.join(child, "same-hidden.ts"), source(2));
  await rename(missing, moved);
  await chmod(child, 0o000);
  try {
    const open = app.page.getByRole("dialog", {
      name: "Open file",
      exact: true,
    });
    const search = app.page.getByRole("dialog", {
      name: "Search workspace",
      exact: true,
    });
    const partial =
      "Some locations couldn’t be read. Results may be incomplete.";
    await app.page.keyboard.press(`${modifier}+p`);
    const input = open.getByRole("textbox", { name: "Open file", exact: true });
    await expect(input).toBeFocused();
    await input.fill("same");
    await expect(open.getByRole("status")).toHaveText(partial);
    const file = open.getByRole("button", {
      name: `${path.basename(healthy)}/same.ts`,
      exact: true,
    });
    await expect(file).toHaveAttribute("aria-current", "true");
    await expect(
      open.getByRole("button", { name: /same-hidden|temporarily-moved/ }),
    ).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("open-file-partial.png"),
    });
    await input.press("Enter");
    await expect(open).toHaveCount(0);
    const contents = app.page
      .getByRole("textbox", { name: "File contents", exact: true })
      .last();
    await expect(contents).toBeFocused();
    await expect(contents).toHaveValue(source(1));

    await app.page.keyboard.press(`${modifier}+Shift+f`);
    const query = search.getByRole("textbox", {
      name: "Workspace search",
      exact: true,
    });
    await expect(query).toBeFocused();
    await query.fill(marker);
    await expect(search.getByRole("status")).toHaveText(partial);
    await expect(app.page.locator("#status")).not.toContainText(
      /ENOENT|EACCES|realpath|opendir/,
    );
    await expect(
      search.getByRole("button", { name: /same-hidden|temporarily-moved/ }),
    ).toHaveCount(0);
    const result = search
      .getByRole("button")
      .filter({ hasText: `${path.basename(healthy)}/same.ts:1` });
    await expect(result).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("search-workspace-partial.png"),
    });
    await activate(result);
    await expect(search).toHaveCount(0);
    await expect(contents).toBeFocused();
    expect((await app.workspace(workspace)).folders).toEqual(app.folders);

    await rename(moved, missing);
    await app.page.keyboard.press(`${modifier}+Shift+f`);
    await query.fill(marker);
    await expect(search.getByRole("status")).toHaveText(partial);
    await expect(
      search
        .getByRole("button")
        .filter({ hasText: `${path.basename(missing)}/same.ts:1` }),
    ).toBeVisible();
    await expect(
      search.getByRole("button", { name: /same-hidden/ }),
    ).toHaveCount(0);
    await query.press("Escape");
    await expect(contents).toBeFocused();

    await chmod(child, 0o700);
    await app.page.keyboard.press(`${modifier}+Shift+f`);
    await query.fill(marker);
    await expect(
      search.getByRole("button", { name: /same-hidden/ }),
    ).toBeVisible();
    await expect(search.getByRole("status")).toBeHidden();
  } finally {
    await chmod(child, 0o700).catch(() => undefined);
    await rename(moved, missing).catch(() => undefined);
  }
});

test("S3 Markdown source keeps identifiers and unfinished emphasis from coloring later blocks", async () => {
  const file = path.join(app.folders[0], "checklist.md");
  const source = [
    "- [x] **First.** item_one",
    "- [x] **Second.** запись_данных",
    "",
    "## Next heading",
    "",
    "Keep _actual emphasis_ and __actual bold__.",
    "",
    "```text",
    "code_name *literal*",
    "",
    "still code",
    "```",
    "",
    "Ordinary text.",
  ].join("\n");
  await writeFile(file, source);
  const pane = await open(file);
  const colors = pane.locator(".editor-colors");
  await expect(editor(pane)).toHaveValue(source);
  await expect(colors.locator(".hljs-section")).toHaveText("## Next heading");
  await expect(colors.locator(".hljs-emphasis")).toHaveText(
    "_actual emphasis_",
  );
  await expect(colors.locator(".hljs-strong")).toHaveText([
    "**First.**",
    "**Second.**",
    "__actual bold__",
  ]);
  await expect(colors.locator(".hljs-code")).toContainText("still code");

  await editor(pane).fill(
    source + "\n\nEditing *something\n\n## Still a heading",
  );
  await expect(colors.locator(".hljs-section").last()).toHaveText(
    "## Still a heading",
  );
  await expect(colors.locator(".hljs-emphasis").last()).toHaveText(
    "*something",
  );
});

test("S3 source highlighting recognizes common file extensions and filenames", async () => {
  for (const [filename, source, language, token, label] of [
    ["query.SQL", "SELECT 42;", "sql", "keyword", "SELECT"],
    ["settings.yaml", "enabled: true", "yaml", "attr", "enabled:"],
    ["settings.toml", "[core]\nenabled = true", "ini", "section", "[core]"],
    ["worker.go", "package worker", "go", "keyword", "package"],
    ["Dockerfile.dev", "FROM alpine:latest", "dockerfile", "keyword", "FROM"],
    ["Makefile", "all:\n\techo ready", "makefile", "section", "all:"],
    ["changes.patch", "+added\n-removed", "diff", "addition", "+added"],
  ]) {
    const file = path.join(app.folders[0], filename);
    await writeFile(file, source);
    const pane = await open(file);
    const colors = pane.locator(`[data-language="${language}"] .editor-colors`);
    await expect(editor(pane)).toHaveValue(source);
    const marked = colors.locator(`.hljs-${token}`).first();
    await expect(marked).toBeVisible();
    await expect(marked).toHaveText(label);
    expect(
      await marked.evaluate((node) => getComputedStyle(node).color),
    ).not.toBe(await colors.evaluate((node) => getComputedStyle(node).color));
  }
  const unknown = path.join(app.folders[0], "notes.custom");
  await writeFile(unknown, "<literal>& text");
  const pane = await open(unknown);
  await expect(editor(pane)).toHaveValue("<literal>& text");
  const colors = pane.locator('[data-language="plaintext"] .editor-colors');
  await expect(colors).toContainText("<literal>& text");
  await expect(colors.locator("[data-syntax-token]")).toHaveCount(0);
});

test("S3 Markdown preview renders highlighted code and Mermaid without executing embedded content", async ({}, testInfo) => {
  const file = path.join(app.folders[0], "preview.md");
  await writeFile(
    file,
    '# Preview fixture\n\n```typescript\nconst answer = 42;\n```\n\n```mermaid\ngraph TD\n A[Start] --> B[Finish]\n```\n\n<script>window.COD_PREVIEW_ATTACK=true</script>\n<img src="missing" onerror="window.COD_PREVIEW_ATTACK=true">\n[Unsafe](javascript:window.COD_PREVIEW_ATTACK=true)\n',
  );
  const pane = await open(file);
  await app.page
    .getByRole("button", { name: "Preview Markdown", exact: true })
    .click();
  const preview = app.page.getByRole("region", {
    name: "Markdown preview",
    exact: true,
  });
  await expect(preview).toBeVisible();
  const frame = preview.locator("iframe");
  const body = (await frame.count())
    ? frame.contentFrame().locator("body")
    : preview;
  await expect(body).toContainText("Preview fixture");
  await expect(body.locator("svg").first()).toBeVisible();
  await expect(
    body
      .locator("svg text")
      .filter({ hasText: /^Start$/ })
      .first(),
  ).toBeVisible();
  await expect(
    body
      .locator("svg text")
      .filter({ hasText: /^Finish$/ })
      .first(),
  ).toBeVisible();
  await app.page.screenshot({
    path: testInfo.outputPath("markdown-mermaid-preview.png"),
  });
  await expect(body.locator("pre code")).toContainText("const answer");
  await expect(body.locator("pre code span").first()).toBeVisible();
  expect(
    await app.page.evaluate(() => Boolean((window as any).COD_PREVIEW_ATTACK)),
  ).toBe(false);
  expect(
    await body.locator('a[href^="javascript:"],script,img[onerror]').count(),
  ).toBe(0);
  if (await frame.count())
    expect(
      await body.evaluate(() => ({
        attack: Boolean((window as any).COD_PREVIEW_ATTACK),
        bridge: typeof (window as any).cod,
      })),
    ).toEqual({ attack: false, bridge: "undefined" });
  await app.page
    .getByRole("button", { name: "Show source", exact: true })
    .click();
  await expect(editor(pane)).toBeVisible();
  await editor(pane).fill("# Unsaved preview update\n");

  await app.page
    .getByRole("button", { name: "Preview Markdown", exact: true })
    .click();
  await expect(
    app.page.getByRole("region", { name: "Markdown preview", exact: true }),
  ).toHaveCount(1);
  await expect(body).toContainText("Unsaved preview update");
  expect(await readFile(file, "utf8")).toContain("# Preview fixture");
});

test("S3 same-named files keep repo-specific statuses, changed lines and local patches", async () => {
  for (const [index, folder] of app.folders.entries())
    await writeFile(
      path.join(folder, "same.ts"),
      source(index).replace("count = 1", `count = ${index + 20}`),
    );
  await writeFile(
    path.join(app.folders[1], "untracked.txt"),
    "invented untracked\n",
  );
  const repositories = await app.cli<{ repositories: Array<{ root: string }> }>(
    "git",
    "repositories",
    "--workspace",
    workspace,
  );
  expect(repositories.repositories.map((r) => r.root).sort()).toEqual(
    [...app.folders].sort(),
  );
  for (const [index, folder] of app.folders.entries()) {
    const changes = await app.cli<{
      repoRoot: string;
      files: Array<{ path: string }>;
    }>("git", "changes", "--workspace", workspace, "--repo-root", folder);
    expect(changes.repoRoot).toBe(folder);
    expect(
      changes.files.some((f) => f.path === path.join(folder, "same.ts")),
    ).toBe(true);
    const pane = await open(path.join(folder, "same.ts"));
    await expect(pane.locator('[data-changed-line="2"]')).toBeVisible();
    const result = await app.cli<{ paneId: string }>(
      "diff",
      "open",
      "--workspace",
      workspace,
      "--repo-root",
      folder,
    );
    const diff = app
      .pane(result.paneId)
      .getByRole("region", { name: "Repository diff", exact: true });
    await expect(diff).toContainText(folder);
    await expect(diff).toContainText(`+export const count = ${index + 20}`);
    await expect(diff).not.toContainText(
      `+export const count = ${1 - index + 20}`,
    );
  }
  await expect(
    app.page.getByRole("tree", { name: "File tree", exact: true }),
  ).toContainText("untracked.txt");
});

test("S3 branch comparison uses direct trees and background diff does not steal workspace focus", async () => {
  const folder = app.folders[0];
  git(folder, "checkout", "-b", "left");
  await writeFile(path.join(folder, "left.txt"), "LEFT_ONLY\n");
  git(folder, "add", "--all");
  git(folder, "commit", "-m", "Left");
  git(folder, "checkout", "main");
  git(folder, "checkout", "-b", "right");
  await writeFile(path.join(folder, "right.txt"), "RIGHT_ONLY\n");
  git(folder, "add", "--all");
  git(folder, "commit", "-m", "Right");
  const other = await app.create("Keep focused");
  await app.cli("workspace", "focus", "--id", other);
  const result = await app.cli<{ paneId: string }>(
    "diff",
    "open",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--base",
    "left",
    "--head",
    "right",
  );
  expect((await app.state()).activeWorkspaceId).toBe(other);
  await app.cli("workspace", "focus", "--id", workspace);
  const diff = app
    .pane(result.paneId)
    .getByRole("region", { name: "Repository diff", exact: true });
  await expect(diff).toContainText("-LEFT_ONLY");
  await expect(diff).toContainText("+RIGHT_ONLY");
  await expect(diff).toContainText("Direct two-tree comparison");
  await diff.getByRole("textbox", { name: "Base", exact: true }).fill("right");
  await diff.getByRole("textbox", { name: "Head", exact: true }).fill("left");
  await activate(
    diff.getByRole("button", { name: "Compare branches", exact: true }),
  );
  await expect(diff).toContainText("+LEFT_ONLY");
  await expect(diff).toContainText("-RIGHT_ONLY");
});

test("S3 unsaved drafts survive workspace switches and restart, with external-change conflict protection", async () => {
  const file = path.join(app.folders[0], "spec.md"),
    draft = "# Unsaved private fixture\n";
  const pane = await open(file);
  await editor(pane).fill(draft);
  const other = await app.create("Other draft task");
  await app.cli("workspace", "focus", "--id", other);
  await app.cli("workspace", "focus", "--id", workspace);
  await expect(editor(pane)).toHaveValue(draft);
  await app.stop();
  await writeFile(file, "# External replacement\n");
  await app.start();
  const restored = app.page
    .getByRole("textbox", { name: "File contents", exact: true })
    .last();
  await expect(restored).toHaveValue(draft);
  await expect(
    app.page
      .getByRole("status")
      .filter({ hasText: /conflict|changed.*disk|external/i })
      .first(),
  ).toBeVisible();
  await restored.press(`${modifier}+s`);
  expect(await readFile(file, "utf8")).toBe("# External replacement\n");
  await expect(restored).toHaveValue(draft);
});

it("S3 explicit chat file references show both matching roots and open the keyboard-chosen file", async () => {
  if (!(app instanceof ChatApp)) throw new Error("Expected managed Codex");
  const prompt =
    "[messenger-media-fixture] Please inspect `same.ts:2` in the intended repository.";
  await app.configure({
    codex: {
      managedMessengerTrust: "trusted",
      messengerMedia: {
        [prompt]: { text: "Inspect `same.ts:2`.", final: true },
      },
    },
  });
  const resolution = await app.cli<{ candidates: Array<{ path: string }> }>(
    "file",
    "resolve",
    "--workspace",
    workspace,
    "--path",
    "same.ts:2",
  );
  expect(
    resolution.candidates.map((candidate) => candidate.path).sort(),
  ).toEqual(app.folders.map((folder) => path.join(folder, "same.ts")).sort());
  const chat = await app.cli<{ id: string; paneId: string }>(
    "conversation",
    "create",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    app.folders[0],
  );
  await app.cli("conversation", "send", "--id", chat.id, "--text", prompt);
  await app.cli("group", "toggle-split", "--workspace", workspace);
  const [left, right] = orderedGroups(await app.workspace(workspace));
  await app.cli(
    "pane",
    "move",
    "--workspace",
    workspace,
    "--id",
    chat.paneId,
    "--group",
    right.id,
  );
  const existing = await app.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    path.join(app.folders[1], "same.ts"),
    "--group",
    right.id,
    "--source-pane",
    chat.paneId,
  );
  await app.cli("group", "toggle-split", "--workspace", workspace);
  const transcript = app
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript", exact: true });
  const reference = transcript
    .locator("button:visible, a:visible")
    .filter({ hasText: /^same\.ts:2$/ })
    .nth(1);
  await expect(reference).toBeVisible();
  await tabTo(app.page, reference);
  // Same-label user and visible assistant references must retain distinct focus.
  // A real state update makes focus preservation deterministic, without waiting
  // for streaming to finish or mutating renderer/application state directly.
  await app.cli(
    "workspace",
    "rename",
    "--id",
    workspace,
    "--name",
    "Files fixture renamed during reference focus",
  );
  await expect(reference).toBeFocused();
  await app.page.keyboard.press("Enter");
  const chooser = app.page.getByRole("dialog", {
    name: "Choose file",
    exact: true,
  });
  await expect(chooser).toBeVisible();
  for (const folder of app.folders)
    await expect(
      chooser.getByRole("button", {
        name: path.join(folder, "same.ts"),
        exact: true,
      }),
    ).toBeVisible();
  await activate(
    chooser.getByRole("button", {
      name: path.join(app.folders[1], "same.ts"),
      exact: true,
    }),
  );
  await expect(chooser).toHaveCount(0);
  await expect(
    app.page
      .getByRole("textbox", { name: "File contents", exact: true })
      .last(),
  ).toHaveValue(source(1));
  const selected = await app.workspace(workspace);
  expect(selected.activePaneId).toBe(existing.paneId);
  expect(orderedGroups(selected)[1].paneIds).toEqual([chat.paneId]);
  expect(selected.activeGroupId).toBe(left.id);
  expect(orderedGroups(selected).map((group) => group.hidden)).toEqual([
    false,
    false,
  ]);
  await expect(editor(app.pane(selected.activePaneId))).toBeFocused();
  await expect(transcript).toBeVisible();
  expect(await readFile(path.join(app.folders[0], "same.ts"), "utf8")).toBe(
    source(0),
  );
});

test("S3 deleted file still restores its editable unsaved draft and refuses silent recreation", async ({}, testInfo) => {
  const file = path.join(app.folders[0], "spec.md"),
    draft = "# Retained deleted-file fixture\n";
  const pane = await open(file);
  await editor(pane).fill(draft);
  await app.stop();
  await rm(file);
  await app.start();
  const restored = app.page
    .getByRole("textbox", { name: "File contents", exact: true })
    .last();
  await expect(restored).toHaveValue(draft);
  await expect(
    app.page
      .getByRole("status")
      .filter({ hasText: /missing.*draft|draft.*missing/i })
      .first(),
  ).toBeVisible();
  await restored.press(`${modifier}+s`);
  await expect(restored).toHaveValue(draft);
  await expect(readFile(file, "utf8")).rejects.toThrow();
  await app.page.screenshot({
    path: testInfo.outputPath("retained-missing-file-draft.png"),
  });
});

test("S3 two panes share one canonical draft and saving either view preserves the latest text through restart", async () => {
  const file = path.join(app.folders[0], "spec.md");
  const first = await open(file);
  const firstId = await first.getAttribute("data-pane-id");
  const second = await open(file);
  const current = (await app.state()).workspaces.find(
    (w) => w.id === workspace,
  ) as any;
  const group = current.groups.find((g: any) => g.paneIds.includes(firstId));
  await app.cli(
    "group",
    "split",
    "--workspace",
    workspace,
    "--id",
    group.id,
    "--direction",
    "right",
    "--pane-id",
    firstId!,
  );
  await editor(first).fill("# First edit\n");
  await editor(second).fill("# Latest shared draft\n");
  await expect(editor(first)).toHaveValue("# Latest shared draft\n");
  await editor(first).press(`${modifier}+s`);
  await expect
    .poll(() => readFile(file, "utf8"))
    .toBe("# Latest shared draft\n");
  await app.stop();
  await app.start();
  for (const view of await app.page
    .getByRole("textbox", { name: "File contents", exact: true })
    .all())
    await expect(view).toHaveValue("# Latest shared draft\n");
});

test("S3 typing during a pending save retains and rebases the newer draft across restart", async () => {
  const file = path.join(app.folders[0], "spec.md"),
    pane = await open(file);
  await editor(pane).fill("# Save this revision\n");
  await app.app!.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as any)._invokeHandlers,
      original = handlers.get("cod:invoke");
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      if (request.op === "file.save")
        await new Promise((resolve) => setTimeout(resolve, 600));
      return original(event, request);
    });
  });
  await editor(pane).press(`${modifier}+s`);
  await editor(pane).fill("# Newer unsaved revision\n");
  await expect
    .poll(() => readFile(file, "utf8"))
    .toBe("# Save this revision\n");
  await expect(editor(pane)).toHaveValue("# Newer unsaved revision\n");
  await app.stop();
  await app.start();
  const restored = app.page
    .getByRole("textbox", { name: "File contents", exact: true })
    .last();
  await expect(restored).toHaveValue("# Newer unsaved revision\n");
  await restored.press(`${modifier}+s`);
  await expect
    .poll(() => readFile(file, "utf8"))
    .toBe("# Newer unsaved revision\n");
});

test("S3 newer search results survive an older delayed response and failure", async () => {
  await writeFile(path.join(app.folders[0], "slow.txt"), "SLOW_TAG\n");
  await writeFile(path.join(app.folders[0], "fast.txt"), "FAST_TAG\n");
  await app.app!.evaluate(({ ipcMain }) => {
    const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      const result = await original(event, request);
      if (
        request.op === "project.search" &&
        ["SLOW_TAG", "ERROR_TAG"].includes(request.query)
      ) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (request.query === "ERROR_TAG")
          throw new Error("Invented delayed search error");
      }
      return result;
    });
  });
  await app.page.keyboard.press(`${modifier}+Shift+f`);
  const query = app.page.getByRole("textbox", {
      name: "Workspace search",
      exact: true,
    }),
    results = app.page.getByRole("region", {
      name: "Search results",
      exact: true,
    });
  for (const older of ["SLOW_TAG", "ERROR_TAG"]) {
    await query.fill(older);
    await app.page.waitForTimeout(220);
    await query.fill("FAST_TAG");
    await expect(results).toContainText("FAST_TAG");
    await app.page.waitForTimeout(800);
    await expect(results).toContainText("FAST_TAG");
    await expect(results).not.toContainText(/SLOW_TAG|delayed search error/);
    await expect(
      app.page
        .getByRole("status")
        .filter({ hasText: "Invented delayed search error" }),
    ).toHaveCount(0);
  }
});

test("S3 newer branch comparison survives an older delayed comparison", async () => {
  const folder = app.folders[0];
  git(folder, "checkout", "-b", "left");
  await writeFile(path.join(folder, "left.txt"), "LEFT_ONLY\n");
  git(folder, "add", "--all");
  git(folder, "commit", "-m", "Left fixture");
  git(folder, "checkout", "main");
  git(folder, "checkout", "-b", "right");
  await writeFile(path.join(folder, "right.txt"), "RIGHT_ONLY\n");
  git(folder, "add", "--all");
  git(folder, "commit", "-m", "Right fixture");
  const result = await app.cli<{ paneId: string }>(
    "diff",
    "open",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
  );
  const diff = app
    .pane(result.paneId)
    .getByRole("region", { name: "Repository diff", exact: true });
  await app.app!.evaluate(({ ipcMain }) => {
    const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      const result = await original(event, request);
      if (request.op === "git.diff" && request.base === "left")
        await new Promise((resolve) => setTimeout(resolve, 600));
      return result;
    });
  });
  const base = diff.getByRole("textbox", { name: "Base", exact: true }),
    head = diff.getByRole("textbox", { name: "Head", exact: true }),
    compare = diff.getByRole("button", {
      name: "Compare branches",
      exact: true,
    });
  await base.fill("left");
  await head.fill("right");
  await compare.click();
  await base.fill("right");
  await head.fill("left");
  await compare.click();
  await expect(diff).toContainText("+LEFT_ONLY");
  await app.page.waitForTimeout(800);
  await expect(diff).toContainText("+LEFT_ONLY");
  await expect(diff).not.toContainText("+RIGHT_ONLY");
});

test("S3 expanded file tree reconciles externally committed files without losing keyboard focus", async () => {
  const tree = app.page.getByRole("tree", { name: "File tree", exact: true });
  const root = tree.getByRole("treeitem", {
    name: path.basename(app.folders[0]),
    exact: true,
  });
  const file = root
    .locator("..")
    .getByRole("treeitem", { name: "same.ts", exact: true });
  await focusTreeItem(file);
  const newPath = path.join(app.folders[0], "committed-after-open.ts");
  await writeFile(newPath, "export const committed = true;\n");
  git(app.folders[0], "add", "committed-after-open.ts");
  git(app.folders[0], "commit", "-m", "Add committed tree fixture");
  expect(git(app.folders[0], "status", "--porcelain")).toBe("");
  await expect(
    root
      .locator("..")
      .getByRole("treeitem", { name: "committed-after-open.ts", exact: true }),
  ).toBeVisible({ timeout: 10000 });
  await expect(file).toBeFocused();
  await app.page.keyboard.press("Enter");
  await expect(
    app.page
      .getByRole("textbox", { name: "File contents", exact: true })
      .last(),
  ).toHaveValue(source(0));
});

test("Open source refreshes external changes and protects dirty text until explicit reload", async ({}, info) => {
  const file = path.join(app.folders[0], "spec.md");
  const host = await open(file);
  const source = editor(host);
  const peer = app.page.getByRole("textbox", { name: "Message", exact: true });
  const reload = host.getByRole("button", {
    name: "Reload from disk",
    exact: true,
  });
  const confirmation = app.page.getByRole("dialog", {
    name: "Discard local changes?",
    exact: true,
  });
  const cancel = confirmation.getByRole("button", {
    name: "Cancel",
    exact: true,
  });
  const discard = confirmation.getByRole("button", {
    name: "Discard and reload",
    exact: true,
  });
  const selection = () =>
    source.evaluate((node: HTMLTextAreaElement) => [
      node.selectionStart,
      node.selectionEnd,
    ]);
  await peer.fill("Invented neighboring draft");
  await expect(editor(host)).toHaveValue(/Repository 0/);
  await writeFile(file, "# Updated by agent\n\nCurrent text\n");
  await expect(editor(host)).toHaveValue(
    "# Updated by agent\n\nCurrent text\n",
  );
  await source.fill("# My unsaved rewrite\n");
  await source.evaluate((node: HTMLTextAreaElement) =>
    node.setSelectionRange(3, 8),
  );
  await writeFile(file, "# Another external revision\n");
  await expect(host.getByRole("status")).toContainText("changed on disk");
  await expect(source).toHaveValue("# My unsaved rewrite\n");
  await tabTo(app.page, reload);
  await app.page.screenshot({
    path: info.outputPath("editor-conflict-focused.png"),
  });
  await app.page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  await app.page.keyboard.press("Escape");
  await expect(reload).toBeFocused();
  await expect(source).toHaveValue("# My unsaved rewrite\n");
  expect(await selection()).toEqual([3, 8]);
  expect(await readFile(file, "utf8")).toBe("# Another external revision\n");

  await app.page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  await rm(file);
  await app.page.keyboard.press("Tab");
  await expect(discard).toBeFocused();
  await app.page.keyboard.press("Enter");
  await expect(confirmation.getByRole("alert")).toContainText(
    "The file is unavailable; local text retained",
  );
  await expect(source).toHaveValue("# My unsaved rewrite\n");
  await app.page.keyboard.press("Escape");
  await writeFile(file, "# Another external revision\n");

  await tabTo(app.page, reload);
  await app.page.keyboard.press("Enter");
  await expect(cancel).toBeFocused();
  await app.page.keyboard.press("Tab");
  await expect(discard).toBeFocused();
  await app.page.keyboard.press("Enter");
  await expect(source).toHaveValue("# Another external revision\n");
  await expect(source).toBeFocused();
  expect(await selection()).toEqual([3, 8]);
  await app.page.screenshot({
    path: info.outputPath("editor-conflict-reloaded-focused.png"),
  });
  await app.page.keyboard.type("x");
  await expect(source).toHaveValue("# Axr external revision\n");
  await expect(peer).toHaveValue("Invented neighboring draft");
  expect(await readFile(file, "utf8")).toBe("# Another external revision\n");
  await source.fill("# Another external revision\n");
  await app.stop();
  await app.start();
  await expect(
    app.page.getByRole("textbox", { name: "File contents", exact: true }),
  ).toHaveValue("# Another external revision\n");
});

test("A delayed conflict reload leaves a newer split-pane focus alone", async () => {
  const file = path.join(app.folders[0], "spec.md");
  const host = await open(file);
  const source = editor(host);
  const peer = app.page.getByRole("textbox", { name: "Message", exact: true });
  const draft = "# Invented local revision\n";
  const external = "# Invented external revision\n";
  await peer.fill("Invented other pane draft");
  await source.fill(draft);
  await writeFile(file, external);
  const reload = host.getByRole("button", {
    name: "Reload from disk",
    exact: true,
  });
  await expect(reload).toBeVisible();
  await app.app!.evaluate(({ ipcMain }) => {
    const channel = "cod:invoke";
    const handlers = (ipcMain as any)._invokeHandlers;
    const original = handlers.get(channel);
    ipcMain.removeHandler(channel);
    ipcMain.handle(channel, async (event, request) => {
      const result = await original(event, request);
      if (request.op === "file.read") {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, original);
        await new Promise<void>((resolve) => {
          (globalThis as any).releaseConflictRead = resolve;
        });
      }
      return result;
    });
  });
  await tabTo(app.page, reload);
  await app.page.keyboard.press("Enter");
  const confirmation = app.page.getByRole("dialog", {
    name: "Discard local changes?",
    exact: true,
  });
  const discard = confirmation.getByRole("button", {
    name: "Discard and reload",
    exact: true,
  });
  await expect(
    confirmation.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await app.page.keyboard.press("Tab");
  await expect(discard).toBeFocused();
  await app.page.keyboard.press("Enter");
  await expect
    .poll(() =>
      app.app!.evaluate(() => typeof (globalThis as any).releaseConflictRead),
    )
    .toBe("function");
  try {
    await app.page.keyboard.press("Escape");
    await expect(reload).toBeFocused();
    await app.page.keyboard.press("Alt+2");
    await expect(peer).toBeFocused();
    await expect(source).toHaveValue(draft);
  } finally {
    await app.app!.evaluate(() => (globalThis as any).releaseConflictRead());
  }
  await expect(source).toHaveValue(external);
  await expect(reload).toHaveCount(0);
  await expect(peer).toBeFocused();
  await expect(peer).toHaveValue("Invented other pane draft");
});

it("HTML chat references open the browser while explicit file opening retains the source", async ({}, info) => {
  const file = path.join(app.folders[0], "report.html");
  const source =
    "<!doctype html><title>Chat report</title><h1>Report from chat</h1><!--" +
    "x".repeat(2_100_000) +
    "-->";
  await writeFile(file, source);
  const chat = await app.cli<{ id: string; paneId: string }>(
    "conversation",
    "create",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    app.folders[0],
  );
  await app.cli(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    "Open `report.html`",
  );
  const sourceBox = app
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await sourceBox.focus();
  app.environment.COD_CONVERSATION_ID = chat.id;
  const current = await app.cli<{
    workspace: { id: string };
    conversation: { id: string };
  }>("context");
  expect(current.workspace.id).toBe(workspace);
  expect(current.conversation.id).toBe(chat.id);
  // An agent explicitly requests placement beside the chat, without moving focus.
  const previous = await app.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    current.workspace.id,
    "--path",
    path.join(app.folders[0], "spec.md"),
    "--beside-conversation",
    current.conversation.id,
  );
  let model = await app.workspace(workspace);
  const [left, right] = orderedGroups(model);
  expect(left.activePaneId).toBe(chat.paneId);
  expect(right.activePaneId).toBe(previous.paneId);
  expect(model.activePaneId).toBe(chat.paneId);
  await expect(sourceBox).toBeFocused();
  await app.cli("group", "toggle-split", "--workspace", workspace);
  await expect(app.pane(previous.paneId)).toBeHidden();
  const transcript = app
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript", exact: true });
  await transcript
    .getByRole("button", { name: "report.html", exact: true })
    .first()
    .click();
  await expect(
    app.page.getByRole("combobox", { name: "Address", exact: true }),
  ).toHaveValue(/file:.*report\.html$/);
  await expect
    .poll(() =>
      app
        .app!.context()
        .pages()
        .some((p) => p.url().endsWith("/report.html")),
    )
    .toBe(true);
  const content = app
    .app!.context()
    .pages()
    .find((p) => p.url().endsWith("/report.html"))!;
  await expect(
    content.getByRole("heading", { name: "Report from chat" }),
  ).toBeVisible();
  await expect
    .poll(async () => (await app.workspace(workspace)).activeGroupId)
    .toBe(right.id);
  model = await app.workspace(workspace);
  const target = orderedGroups(model)[1];
  expect(target.paneIds).toEqual([previous.paneId, model.activePaneId]);
  expect(orderedGroups(model).map((group) => group.hidden)).toEqual([
    false,
    false,
  ]);
  await expect(transcript).toBeVisible();
  const reportUrl = content.url();
  const agentBrowser = await app.cli<{ paneId: string }>(
    "browser",
    "open",
    "--workspace",
    workspace,
    "--url",
    reportUrl,
    "--beside-conversation",
    chat.id,
    "--focus",
    "false",
  );
  model = await app.workspace(workspace);
  expect(model.activePaneId).toBe(target.activePaneId);
  expect(orderedGroups(model)[1].paneIds).toEqual([
    ...target.paneIds,
    agentBrowser.paneId,
  ]);
  const background = await app.cli<{ paneId: string }>(
    "browser",
    "open",
    "--workspace",
    workspace,
    "--url",
    "about:blank",
    "--group",
    left.id,
    "--source-pane",
    chat.paneId,
    "--focus",
    "false",
  );
  model = await app.workspace(workspace);
  expect(model.activePaneId).toBe(target.activePaneId);
  expect(orderedGroups(model)[0].paneIds).toEqual([
    chat.paneId,
    background.paneId,
  ]);
  const document = await open(file);
  await expect(editor(document)).toHaveValue(source);
  await expect(document.locator(".editor-colors")).toBeHidden();
  await expect(editor(document)).toHaveCSS("color", "rgb(172, 178, 190)");
  await document.screenshot({ path: info.outputPath("large-html-source.png") });
  await editor(document).fill("<html><h1>Short source</h1></html>");
  await expect(editor(document)).toBeFocused();
  await expect(document.locator(".editor-colors")).toBeVisible();
  await expect(document.locator("[data-syntax-token]").first()).toBeVisible();
  await editor(document).fill(source);
  await expect(editor(document)).toBeFocused();
  await expect(document.locator(".editor-colors")).toBeHidden();
  await expect(editor(document)).toHaveValue(source);
});

it("Image files open in Cod preview from CLI, tree and external chat paths without editable binary text", async ({}, info) => {
  const images = await app.app!.evaluate(({ nativeImage }) => {
    const image = nativeImage.createFromBitmap(
      Buffer.alloc(1280 * 800 * 4, 150),
      { width: 1280, height: 800 },
    );
    return {
      png: image.toPNG().toString("base64"),
      jpeg: image.toJPEG(90).toString("base64"),
    };
  });
  const file = path.join(app.folders[0], "fixture #100%.PNG");
  const jpeg = path.join(app.folders[0], "fixture.jpg");
  const bytes = Buffer.from(images.png, "base64");
  await writeFile(file, bytes);
  await writeFile(jpeg, Buffer.from(images.jpeg, "base64"));
  const first = await app.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    file,
  );
  const imageView = async (file: string) => {
    const region = app.page
      .getByRole("region", { name: "Image preview", exact: true })
      .filter({
        has: app.page.getByRole("img", {
          name: path.basename(file),
          exact: true,
        }),
      });
    await expect(region).toBeVisible();
    const image = region.getByRole("img");
    await expect(image).toBeVisible();
    await expect
      .poll(() =>
        image.evaluate((image: HTMLImageElement) => [
          image.naturalWidth,
          image.naturalHeight,
        ]),
      )
      .toEqual([1280, 800]);
    return region;
  };
  await imageView(file);
  expect(
    await app.pane(first.paneId).locator("textarea.file-editor").count(),
  ).toBe(0);
  expect(
    await app
      .pane(first.paneId)
      .getByRole("combobox", { name: "Address", exact: true })
      .count(),
  ).toBe(0);
  expect(
    await app
      .pane(first.paneId)
      .getByRole("button", { name: "Show source", exact: true })
      .count(),
  ).toBe(0);
  expect(
    await app.cli("file", "open", "--workspace", workspace, "--path", file),
  ).toMatchObject({ paneId: first.paneId });
  const save = await app.raw(
    "file",
    "save",
    "--workspace",
    workspace,
    "--pane-id",
    first.paneId,
    "--content",
    "DO_NOT_WRITE",
    "--expected-content",
    "",
  );
  expect(save.code).not.toBe(0);
  expect(save.stderr).toContain("Pane has no open file");
  expect(await readFile(file)).toEqual(bytes);
  const tree = app.page.getByRole("tree", { name: "File tree", exact: true });
  const row = tree.getByRole("treeitem", { name: "fixture.jpg", exact: true });
  await focusTreeItem(row);
  await app.page.keyboard.press("Enter");
  const jpegView = await imageView(jpeg);
  await expect(jpegView).toBeFocused();
  const chat = await app.cli<{ id: string; paneId: string }>(
    "conversation",
    "create",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    app.folders[0],
  );
  await app.cli(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    "Open `fixture #100%.PNG`",
  );
  const transcript = app
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript", exact: true });
  await transcript
    .getByRole("button", { name: "fixture #100%.PNG", exact: true })
    .first()
    .click();
  await expect(app.pane(first.paneId)).toBeVisible();
  const content = await imageView(file);
  await content.focus();
  await content.press("1");
  await expect(content.getByRole("img")).toHaveJSProperty("width", 1280);
  expect(
    await content.evaluate((node) => node.scrollWidth > node.clientWidth),
  ).toBe(true);
  await content.press("0");
  await expect
    .poll(() =>
      content
        .getByRole("img")
        .evaluate((img) => img.getBoundingClientRect().width),
    )
    .toBeLessThan(1280);
  await content.press("Shift+F10");
  await expect(
    app.page.getByRole("button", { name: "Actual size", exact: true }),
  ).toBeVisible();
  await app.page.keyboard.press("Escape");
  await app
    .pane(first.paneId)
    .screenshot({ path: info.outputPath("native-image-preview.png") });
  await app.command("Keyboard shortcuts");
  const shortcuts = app.page.getByRole("dialog", {
    name: "Keyboard shortcuts",
    exact: true,
  });
  await shortcuts
    .getByRole("textbox", { name: "Search shortcuts", exact: true })
    .fill("Fit image to pane");
  await expect(shortcuts.locator(".shortcut-row")).toContainText("0");
  await app.page.keyboard.press("Escape");
  const downloads = path.join(app.temporary, "Downloads");
  await mkdir(downloads);
  const external = path.join(downloads, "copied.png");
  await writeFile(external, bytes);
  expect(
    await app.cli(
      "file",
      "resolve",
      "--workspace",
      workspace,
      "--path",
      external,
    ),
  ).toMatchObject({ candidates: [{ path: external }] });
  const automatic = await app.raw(
    "file",
    "image",
    "--workspace",
    workspace,
    "--path",
    external,
  );
  expect(automatic.code).not.toBe(0);
  expect(automatic.stderr).toContain("Automatic image previews are limited");
  await app.cli("conversation", "show", "--id", chat.id);
  await app.cli(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    `See [Downloads/copied.png](${external})`,
  );
  await transcript
    .getByRole("link", { name: "Downloads/copied.png", exact: true })
    .first()
    .click();
  const externalView = await imageView(external);
  await expect(externalView.getByRole("img")).toHaveAttribute("src", /^blob:/);
  const current = (await app.cli<any>("state")).workspaces.find(
    (w: any) => w.id === workspace,
  ).activePaneId;
  const blob = await externalView.getByRole("img").getAttribute("src");
  await app.page.evaluate(() => {
    (window as any).__revokedImageUrls = [];
    const revoke = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (url) => {
      (window as any).__revokedImageUrls.push(url);
      revoke(url);
    };
  });
  await app.cli("pane", "close", "--workspace", workspace, "--id", current);
  await expect
    .poll(() => app.page.evaluate(() => (window as any).__revokedImageUrls))
    .toContain(blob);
  await app.cli("file", "open", "--workspace", workspace, "--path", external);
  await imageView(external);
  const state = await app.cli<any>("state");
  expect(state.browsers).toEqual([]);
  expect(
    state.workspaces
      .find((w: any) => w.id === workspace)
      .panes.filter((p: any) => p.kind === "preview")
      .every((p: any) => p.format === "image"),
  ).toBe(true);
  expect(await readFile(file)).toEqual(bytes);
  const binary = path.join(app.folders[0], "unknown.bin");
  const original = Buffer.from([0, 255, 1, 2, 3]);
  await writeFile(binary, original);
  const denied = await app.raw(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    binary,
  );
  expect(denied.code).not.toBe(0);
  expect(denied.stderr).toContain("Binary files cannot");
  expect(await readFile(binary)).toEqual(original);
  await app.stop();
  await app.start();
  await imageView(external);
});

function pythonFixture(wrap: boolean): string {
  return (
    Array.from(
      { length: 170 },
      (_, index) =>
        "field_" +
        (index + 1) +
        " = " +
        (wrap && index % 4 === 1
          ? '"' + "word alpha beta ".repeat(13) + '"'
          : index + 1),
    ).join("\n") + "\n"
  );
}

async function sourceGlyph(pane: Locator, text: string) {
  return pane.locator(".editor-colors").evaluate((node, text) => {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    for (let token = walker.nextNode(); token; token = walker.nextNode()) {
      const offset = token.textContent?.indexOf(text) ?? -1;
      if (offset < 0) continue;
      const range = document.createRange();
      range.setStart(token, offset);
      range.setEnd(token, offset + text.length);
      const { x, y, width, height } = range.getBoundingClientRect();
      return { x, y, width, height };
    }
    throw new Error("Fixture token was not displayed");
  }, text);
}

test("S3 caret and line numbers match source rows after scroll and wrapping", async ({}, info) => {
  const file = path.join(app.folders[0], "sample.py");
  const plain = pythonFixture(false);
  await writeFile(file, plain);
  git(app.folders[0], "add", "sample.py");
  git(app.folders[0], "commit", "-m", "Invented source file");
  const marked = plain.replace("field_143 = 143", "field_143 = 200");
  await writeFile(file, marked);
  const pane = await open(file);
  const source = editor(pane);
  await expect(source).toHaveValue(marked);
  await source.focus();
  await source.evaluate((editor: HTMLTextAreaElement) => {
    const lineHeight = parseFloat(getComputedStyle(editor).lineHeight);
    editor.scrollTop = 135 * lineHeight;
    editor.dispatchEvent(new Event("scroll"));
  });
  const target = await sourceGlyph(pane, "field_143");
  await app.page.mouse.click(target.x + 1, target.y + target.height / 2);
  await source.evaluate((editor) =>
    editor.style.setProperty("caret-animation", "manual"),
  );
  await app.page.screenshot({
    path: info.outputPath("editor-number-caret-default.png"),
    caret: "initial",
  });
  const selectedLine = () =>
    source.evaluate(
      (editor: HTMLTextAreaElement) =>
        editor.value.slice(0, editor.selectionStart).split("\n").length,
    );
  expect(await selectedLine()).toBe(143);
  const markedRow = pane.locator('[data-line-number="143"]');
  await expect(markedRow).toHaveAttribute("data-changed-line", "143");
  const labelTop = await markedRow.evaluate((row) => {
    const range = document.createRange();
    range.selectNodeContents(row);
    return range.getBoundingClientRect().top;
  });
  expect(Math.abs(labelTop - target.y)).toBeLessThanOrEqual(1);

  const wrapped = pythonFixture(true);
  await source.fill(wrapped);
  await app.cli(
    "settings",
    "update",
    "--values",
    '{"editor.fontSize":21,"editor.wordWrap":true}',
  );
  await expect(source).toHaveCSS("font-size", "21px");
  await expect(source).toHaveCSS("white-space", "pre-wrap");
  await expect(pane.locator(".editor-colors")).toContainText("word alpha beta");
  const targetTop = (await sourceGlyph(pane, "field_15 ")).y;
  await source.evaluate((editor: HTMLTextAreaElement, targetTop) => {
    editor.scrollTop += targetTop - editor.getBoundingClientRect().top - 250;
    editor.dispatchEvent(new Event("scroll"));
  }, targetTop);
  const wrappedLine = pane.locator('[data-line-number="15"]');
  const continuation = pane.locator('[data-line-number="14"]');
  await expect(wrappedLine).toHaveText("15");
  await expect(continuation).toHaveText("14");
  const glyph = await sourceGlyph(pane, "field_15 ");
  const before = await continuation.boundingBox();
  const next = await wrappedLine.boundingBox();
  expect(next!.y - before!.y).toBeGreaterThan(next!.height * 1.9);
  await app.page.mouse.click(glyph.x + 1, glyph.y + glyph.height / 2);
  expect(await selectedLine()).toBe(15);
  await source.press("Home");
  await source.press("X");
  await expect(source).toHaveValue(
    wrapped.replace("field_15 = ", "Xfield_15 = "),
  );
  await expect(wrappedLine).toBeVisible();
  await app.page.screenshot({
    path: info.outputPath("editor-number-caret-wrapped.png"),
    caret: "initial",
  });
});

it("S3 chat references reveal a wrapped target every time and preserve the editor draft", async ({}, info) => {
  const file = path.join(app.folders[0], "sample.py");
  const fixture = pythonFixture(true);
  await writeFile(file, fixture);
  await app.cli(
    "settings",
    "update",
    "--values",
    '{"editor.fontSize":21,"editor.wordWrap":true}',
  );
  const chat = await app.cli<{ id: string; paneId: string }>(
    "conversation",
    "create",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    app.folders[0],
  );
  await app.cli(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    "Open `sample.py:142`, `sample.py:73`, or `sample.py`.",
  );
  const transcript = app
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript" });
  const reference = (text: string) =>
    transcript
      .locator(".file-reference:visible")
      .filter({ hasText: text })
      .last();
  await reference("sample.py:142").click();
  const target = app.page.getByRole("textbox", { name: "File contents" });
  const expectLine = async (line: number) => {
    await expect(target).toBeFocused();
    await expect
      .poll(() =>
        target.evaluate((editor: HTMLTextAreaElement) => {
          const selection = editor.selectionStart;
          return {
            line: editor.value.slice(0, selection).split("\n").length,
            column:
              selection - editor.value.lastIndexOf("\n", selection - 1) - 1,
          };
        }),
      )
      .toEqual({ line, column: 0 });
    const sourcePane = target.locator("xpath=ancestor::*[@data-pane-id][1]");
    const glyph = await sourceGlyph(sourcePane, "field_" + line + " ");
    const viewport = await target.boundingBox();
    expect(glyph.y).toBeGreaterThanOrEqual(viewport!.y);
    expect(glyph.y + glyph.height).toBeLessThanOrEqual(
      viewport!.y + viewport!.height,
    );
  };
  await expect(target).toHaveValue(fixture);
  await expectLine(142);
  const draft = fixture.replace("field_50 =", "edited_50 =");
  await target.fill(draft);
  await target.evaluate((editor: HTMLTextAreaElement) => {
    editor.setSelectionRange(0, 0);
    editor.scrollTop = 0;
  });
  await reference("sample.py:142").click();
  await expectLine(142);
  await expect(target).toHaveValue(draft);
  await reference("sample.py:73").click();
  await expectLine(73);
  await target.evaluate((editor) =>
    editor.style.setProperty("caret-animation", "manual"),
  );
  await app.page.screenshot({
    path: info.outputPath("chat-reference-editor-line.png"),
    caret: "initial",
  });
  await transcript
    .locator(".file-reference:visible")
    .filter({ hasText: /^sample\.py$/ })
    .last()
    .click();
  await expectLine(73);
  await expect(target).toHaveValue(draft);
  expect(await readFile(file, "utf8")).toBe(fixture);
});
