import { test, expect, type Locator, type TestInfo } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { modifier } from "./helpers/workspace-app";

const prose =
  "The dispatch team reads the full update before closing the ledger. "
    .repeat(4)
    .trim();
const token = "inventedTicket".repeat(16) + "LedgerNeedle";
const oldLine = "One short entry";
const before =
  ["Dispatch ledger", oldLine, token, "End of ledger"].join("\n") + "\n";
const after = before.replace(oldLine, prose).replace(token, `${token}Verified`);
const sizes = [
  { name: "wide", width: 1180, height: 800 },
  { name: "narrow", width: 790, height: 800 },
];
let app: ChatApp;
let root: string;
let file: string;
let workspace: string;

test.beforeEach(async () => {
  app = new ChatApp();
  await app.prepare();
  root = app.folders[0];
  file = path.join(root, "ledger.txt");
  await writeFile(file, before);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
  git("add", "ledger.txt");
  git("commit", "-m", "Invented ledger baseline");
  await writeFile(file, after);
  await app.start();
  workspace = await app.create("Ledger review");
  await app.cli("workspace", "add-folder", "--id", workspace, "--path", root);
});
test.afterEach(async () => app.cleanup());

const setting = (wrap: boolean) =>
  app.cli(
    "settings",
    "update",
    "--values",
    JSON.stringify({ "editor.wordWrap": wrap }),
  );
const horizontalOverflow = (target: Locator) =>
  target.evaluate(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth);
const screenshot = (info: TestInfo, file: string) =>
  app.page.screenshot({ path: info.outputPath(`${file}.png`) });

async function showOnly(paneId: string) {
  await app.cli("pane", "focus", "--workspace", workspace, "--id", paneId);
  const split = app.page.getByRole("button", { name: "Toggle split view" });
  if ((await split.getAttribute("aria-pressed")) === "true")
    await split.click();
  await expect(split).toHaveAttribute("aria-pressed", "false");
}

async function find(origin: Locator, text: string) {
  await origin.focus();
  await app.page.keyboard.press(`${modifier}+F`);
  const search = app.page.getByRole("search", {
    name: "Find in current content",
  });
  const input = search.getByRole("textbox");
  await input.fill(text);
  await expect(search.getByRole("status", { name: "Find results" })).toHaveText(
    "1 of 1",
  );
  await input.press("Escape");
  await expect(origin).toBeFocused();
}

const lineGeometry = (text: Locator) =>
  text.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()];
    const { left, top } = rects[0];
    return {
      left,
      top,
      nextLeft: rects.find((rect) => rect.top > top)?.left,
    };
  });

async function expectCopied(text: string) {
  await app.app!.evaluate(({ clipboard }) => clipboard.writeText(""));
  await app.page.keyboard.press(`${modifier}+C`);
  await expect
    .poll(() => app.app!.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe(text);
}

async function copyAcrossWrap(text: Locator) {
  const selected = await text.evaluate((element) => {
    const node = element.firstChild as Text;
    const range = document.createRange();
    const charTop = (offset: number) => {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      return range.getBoundingClientRect().top;
    };
    const first = charTop(0);
    let next = 1;
    while (next < node.length && charTop(next) === first) next++;
    if (next === node.length) throw new Error("Expected a wrapped line");
    const start = next - 5;
    const end = next + 9;
    window.getSelection()!.setBaseAndExtent(node, start, node, end);
    return node.data.slice(start, end);
  });
  await expectCopied(selected);
  return selected;
}

test("Editor wrap covers File and Repository diff without changing source or patch", async ({}, info) => {
  const editorPane = await app.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    file,
  );
  await showOnly(editorPane.paneId);
  const pane = app.pane(editorPane.paneId);
  const editor = pane.getByRole("textbox", {
    name: "File contents",
    exact: true,
  });
  await expect(editor).toHaveValue(after);
  await expect.poll(() => horizontalOverflow(editor)).toBeGreaterThan(0);
  await app.page.setViewportSize({ width: 790, height: 800 });
  await screenshot(info, "file-unwrapped-narrow");
  await setting(true);
  for (const { name, width, height } of sizes) {
    await app.page.setViewportSize({ width, height });
    await expect.poll(() => horizontalOverflow(editor)).toBe(0);
    const rows = pane.locator(".editor-gutter [data-line-number]");
    await expect(rows).toHaveText(["1", "2", "3", "4", "5"]);
    await expect
      .poll(() =>
        rows.evaluateAll((gutter) => {
          if (gutter.length < 3) return false;
          const second = gutter[1].getBoundingClientRect();
          const third = gutter[2].getBoundingClientRect();
          return third.y - second.y > second.height;
        }),
      )
      .toBe(true);
    await screenshot(info, `file-${name}`);
  }
  await find(editor, "LedgerNeedle");
  const edited = after.replace("End of ledger", "End of reviewed ledger");
  await editor.fill(edited);
  await editor.press(`${modifier}+S`);
  await expect.poll(() => readFile(file, "utf8")).toBe(edited);

  const diff = await app.cli<{ paneId: string }>(
    "diff",
    "open",
    "--workspace",
    workspace,
    "--repo-root",
    root,
  );
  await showOnly(diff.paneId);
  const region = app
    .pane(diff.paneId)
    .getByRole("region", { name: "Repository diff" });
  const patch = region.locator("pre");
  await expect(patch).toContainText(`+${token}Verified`);
  const { patch: savedPatch } = await app.cli<{ patch: string }>(
    "git",
    "diff",
    "--workspace",
    workspace,
    "--repo-root",
    root,
  );
  expect(await patch.textContent()).toBe(savedPatch);
  const removed = patch
    .locator(".repository-diff-row")
    .filter({ hasText: `-${token}` });
  const compare = region.getByRole("button", { name: "Compare branches" });
  for (const { name, width, height } of sizes) {
    await app.page.setViewportSize({ width, height });
    await expect.poll(() => horizontalOverflow(patch)).toBe(0);
    expect(await patch.textContent()).toBe(savedPatch);
    const marker = await lineGeometry(removed.locator(":scope > :first-child"));
    const source = await lineGeometry(removed.locator(":scope > :last-child"));
    expect(source.top).toBeCloseTo(marker.top, 0);
    expect(source.nextLeft).toBeCloseTo(source.left, 0);
    await screenshot(info, `repository-diff-${name}`);
  }
  const copyPatch = async () => {
    await patch.evaluate((node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
    });
    await expectCopied(savedPatch);
    await app.page.evaluate(() => window.getSelection()?.removeAllRanges());
  };
  await find(compare, "-inventedTicket");
  await copyPatch();
  await setting(false);
  await expect.poll(() => horizontalOverflow(patch)).toBeGreaterThan(0);
  expect(await patch.textContent()).toBe(savedPatch);
  await find(compare, "-inventedTicket");
  await copyPatch();
  await screenshot(info, "repository-diff-unwrapped-narrow");
});

test("Editor wrap fits Document Review and keeps its continuation in the original range", async ({}, info) => {
  const chat = await app.newChat(workspace, "codex");
  const review = await app.cli<{ paneId: string }>(
    "review",
    "open-document",
    "--conversation",
    chat.id,
    "--workspace",
    workspace,
    "--path",
    file,
  );
  await showOnly(review.paneId);
  const host = app.pane(review.paneId);
  const viewport = host.locator(".review-body");
  const source = host.getByRole("textbox", {
    name: "Review source",
    exact: true,
  });
  const line = source.locator('[data-source-line="3"] .review-source-text');
  await expect(line).toHaveText(`${token}Verified`);
  await expect.poll(() => horizontalOverflow(viewport)).toBeGreaterThan(0);
  await setting(true);
  for (const { name, width, height } of sizes) {
    await app.page.setViewportSize({ width, height });
    await expect.poll(() => horizontalOverflow(viewport)).toBe(0);
    const geometry = await lineGeometry(line);
    expect(geometry.nextLeft).toBeCloseTo(geometry.left, 0);
    await screenshot(info, `document-review-${name}`);
  }
  await find(source, "LedgerNeedle");
  await source.focus();
  const quote = await copyAcrossWrap(line);
  await app.page.keyboard.press(`${modifier}+Shift+M`);
  const form = source.locator(
    '[data-source-line="3"] + .review-comment-editor',
  );
  await expect(form.locator("blockquote")).toHaveText(quote);
  await form
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Preserve this fragment");
  await form.getByRole("button", { name: "Save comment", exact: true }).click();
  const comment = source.locator('[data-source-line="3"] + .review-comment');
  await expect(comment).toHaveAccessibleDescription("Line 3");
  await expect(comment.locator("blockquote")).toHaveText(quote);
  await setting(false);
  await expect.poll(() => horizontalOverflow(viewport)).toBeGreaterThan(0);
  await expect(comment.locator("blockquote")).toHaveText(quote);
  await screenshot(info, "document-review-unwrapped-narrow");
  expect(await readFile(file, "utf8")).toBe(after);
});

test("Editor wrap aligns Git Review Inline and Split and preserves diff anchors", async ({}, info) => {
  const chat = await app.newChat(workspace, "codex");
  const review = await app.cli<{ paneId: string }>(
    "review",
    "open-diff",
    "--conversation",
    chat.id,
    "--workspace",
    workspace,
    "--repo-root",
    root,
  );
  await showOnly(review.paneId);
  const host = app.pane(review.paneId);
  const viewport = host.locator(".review-source-area");
  const afterProse = host.getByRole("button", {
    name: /New line 2 .*ledger\.txt/,
  });
  const oldProse = host.getByRole("button", {
    name: /Old line 2 .*ledger\.txt/,
  });
  const afterToken = host.getByRole("button", {
    name: /New line 3 .*ledger\.txt/,
  });
  const code = (line: Locator) => line.locator(".review-git-text");
  await expect(code(afterToken)).toHaveText(`${token}Verified`);
  await expect.poll(() => horizontalOverflow(viewport)).toBeGreaterThan(0);
  await setting(true);
  const layout = async (name: "Inline" | "Split") => {
    await host.getByRole("radio", { name, exact: true }).click();
  };
  for (const mode of ["inline", "split"]) {
    if (mode === "split") await layout("Split");
    for (const { name, width, height } of sizes) {
      await app.page.setViewportSize({ width, height });
      await expect.poll(() => horizontalOverflow(viewport)).toBe(0);
      for (const line of [afterProse, afterToken]) {
        const geometry = await lineGeometry(code(line));
        expect(geometry.nextLeft).toBeCloseTo(geometry.left, 0);
      }
      if (mode === "split") {
        const before = await lineGeometry(code(oldProse));
        const after = await lineGeometry(code(afterProse));
        expect(before.nextLeft).toBeUndefined();
        expect(after.top).toBeCloseTo(before.top, 0);
        const next = await lineGeometry(code(afterToken));
        expect(next.top).toBeGreaterThan(after.top);
      }
      await screenshot(info, `git-review-${mode}-${name}`);
    }
  }
  await find(afterToken, "LedgerNeedleVerified");
  await oldProse.focus();
  await oldProse.press("ArrowRight");
  await expect(afterProse).toBeFocused();
  await afterProse.press("ArrowDown");
  await expect(afterToken).toBeFocused();
  const quote = await copyAcrossWrap(code(afterToken));
  await app.page.keyboard.press(`${modifier}+Shift+M`);
  const column = afterToken.locator("..");
  await expect(column.locator(".review-comment-editor blockquote")).toHaveText(
    quote,
  );
  await column
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Keep the exact ticket range");
  await column
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  await expect(column.locator(".review-inline-comment blockquote")).toHaveText(
    quote,
  );
  await expect(afterToken).toHaveCount(1);
  await column.locator(".review-inline-comment").scrollIntoViewIfNeeded();
  await screenshot(info, "git-review-split-anchored-comment");
  await layout("Inline");
  await setting(false);
  await expect.poll(() => horizontalOverflow(viewport)).toBeGreaterThan(0);
  await expect(
    afterToken.locator("+ .review-inline-comment blockquote"),
  ).toHaveText(quote);
  await screenshot(info, "git-review-inline-unwrapped-narrow");
  expect(await readFile(file, "utf8")).toBe(after);
});

test("Wrapped line numbers match the native caret at a wrap boundary", async ({}, info) => {
  await setting(true);
  const markdown = path.join(root, "Questions.md");
  const content =
    "# Questions\n" +
    Array.from(
      { length: 1600 },
      (_, i) => `- [${i}] **Should** we ${"use this example ".repeat(6)}?\n`,
    ).join("");
  await writeFile(markdown, content);
  const { paneId } = await app.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    markdown,
  );
  await showOnly(paneId);
  const pane = app.pane(paneId);
  const editor = pane.locator(".file-editor");
  await expect(editor).toHaveValue(content);
  for (const width of [1280, 640]) {
    await app.page.setViewportSize({ width, height: 795 });
    await editor.evaluate((e) => (e.scrollTop = 2650));
    const mirror = pane.locator(".editor-colors");
    await expect(mirror).toHaveJSProperty("scrollTop", 2650);
    await expect
      .poll(() => mirror.evaluate((e) => e.scrollHeight))
      .toBe(await editor.evaluate((e) => e.scrollHeight));
    const row = pane.locator(".editor-gutter [data-line-number]").nth(2);
    await expect(row).toBeInViewport();
    const box = await editor.boundingBox();
    const line = await row.boundingBox();
    await app.page.mouse.click(box!.x + 13, line!.y + line!.height / 2);
    const physical = await editor.evaluate(
      (e: HTMLTextAreaElement) =>
        e.value.slice(0, e.selectionStart).split("\n").length,
    );
    await expect(row).toHaveText(String(physical));
    await screenshot(info, `wrapped-gutter-${width}`);
  }
});
