import { test, expect, type Locator } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { modifier } from "./helpers/workspace-app";
import type { ReviewService } from "../../src/reviews/index";

let app: ChatApp;
test.beforeEach(async () => {
  app = new ChatApp();
  await app.prepare();
  await app.start();
});
test.afterEach(async () => app.cleanup());

async function open(name: string, text: string, baseline?: string) {
  const workspace = await app.create("Comment anchors");
  const folder = app.folders[0],
    file = path.join(folder, name);
  if (baseline) {
    await writeFile(file, baseline);
    execFileSync("git", ["add", name], { cwd: folder });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "Saved source",
      ],
      { cwd: folder },
    );
  }
  await writeFile(file, text);
  await app.cli("workspace", "add-folder", "--id", workspace, "--path", folder);
  const chat = await app.newChat(workspace, "codex");
  const { paneId, reviewId } = await app.cli<{
    paneId: string;
    reviewId: string;
  }>(
    "review",
    baseline ? "open-diff" : "open-document",
    "--workspace",
    workspace,
    baseline ? "--repo-root" : "--path",
    baseline ? folder : file,
    "--conversation",
    chat.id,
  );
  const pane = app.pane(paneId);
  const input = pane.getByRole("textbox", { name: "Comment", exact: true });
  async function save(body: string) {
    await expect(input).toBeFocused();
    await input.fill(body);
    await input.press(modifier + "+Enter");
    await expect(input).toBeHidden();
    const detail = await app.page.evaluate(
      (id) =>
        window.cod.invoke<Awaited<ReturnType<ReviewService["detail"]>>>({
          op: "review.detail",
          id,
        }),
      reviewId,
    );
    return detail.rounds[0].comments.find((c) => c.body === body);
  }
  return { pane, input, save, reviewId };
}
async function contextComment(target: Locator) {
  await target.click({ button: "right" });
  await app.page
    .getByRole("button", { name: "Add comment", exact: true })
    .click();
}

test("Review keeps the clicked JSON line and exact passage in its round", async ({}, info) => {
  const { pane, input, save, reviewId } = await open(
    "settings.json",
    '{\n  "size": 20,\n  "label": "alpha"\n}\n',
  );
  const source = pane.getByRole("textbox", { name: "Review source" });
  const line = source.locator('[data-source-line="2"]');
  await line.hover();
  await pane
    .getByRole("button", { name: "Add comment to line 2", exact: true })
    .click();
  await expect(pane.locator(".review-anchor-context")).toBeHidden();
  await expect(pane.getByRole("button", { name: "Save comment" })).toHaveText(
    "Save",
  );
  await app.page.screenshot({ path: info.outputPath("review-json-line.png") });
  expect(await save("Check the units")).toMatchObject({
    quote: '  "size": 20,',
    anchor: { startLine: 2, endLine: 2 },
  });
  await expect(source).toBeFocused();
  const label = source.locator(".hljs-string").filter({ hasText: "alpha" });
  await label.dblclick();
  await contextComment(label);
  expect(await save("Check the label")).toMatchObject({
    quote: "alpha",
    anchor: { startLine: 3, endLine: 3 },
  });
  await expect(source).toBeFocused();
  await contextComment(line.locator(".hljs-number"));
  await expect(input).toBeFocused();
  await pane.getByRole("button", { name: "Cancel comment" }).click();
  await expect(source).toBeFocused();
  const round = pane.getByRole("combobox", { name: "Round", exact: true });
  const first = await round.inputValue();
  await app.cli(
    "review",
    "refresh",
    "--id",
    reviewId,
    "--expected-round",
    first,
  );
  await expect(round).not.toHaveValue(first);
  await round.selectOption(first);
  const historical = line.locator("+ .review-comment");
  await expect(historical).toHaveText("Check the units");
  await expect(historical.getByRole("button")).toHaveCount(0);
  await historical.press("Enter");
  await expect(input).toBeHidden();
  await expect(
    source.locator('[data-source-line="3"] + .review-comment'),
  ).toContainText("Check the label");
});

test("Rendered Review comments target the clicked block or selected words", async ({}, info) => {
  const { pane, input, save } = await open(
    "Plan.md",
    "# Progress\n\nReview the **latest** result.\n\n| Stage | Owner |\n| --- | --- |\n| Draft | Nico |\n",
  );
  await pane.locator("[data-preview-toggle]").click();
  const preview = pane.getByRole("document", { name: "Review preview" });
  const marks = () =>
    app.page.evaluate(() =>
      Array.from(CSS.highlights.get("cod-review-draft") ?? [], (r) =>
        r.toString(),
      ).join(""),
    );
  await preview.locator("strong").dblclick();
  const action = pane.getByRole("button", { name: "Comment on selection" });
  await expect(action).toBeVisible();
  await app.page.screenshot({
    path: info.outputPath("review-rendered-action.png"),
  });
  await action.click();
  await expect(input).toBeFocused();
  expect(await marks()).toBe("latest");
  await app.page.screenshot({
    path: info.outputPath("review-rendered-selection.png"),
  });
  await pane.getByRole("button", { name: "Cancel comment" }).click();
  await expect(preview).toBeFocused();
  expect(await marks()).toBe("");
  await preview.locator("strong").dblclick();
  await contextComment(preview.locator("td").last());
  expect(await marks()).toBe("Nico");
  expect(await save("Which reviewer?")).toMatchObject({ quote: "Nico" });
  expect(await marks()).toBe("");
  await contextComment(preview.locator("h1"));
  expect(await marks()).toBe("Progress");
  await pane.getByRole("button", { name: "Cancel comment" }).click();
  await contextComment(preview.locator("p").first());
  expect(await marks()).toBe("Review the latest result.");
});

test("Git Review paints whole sides and copies one column without gutter text", async ({}, info) => {
  const source = (value: string) =>
    "/*\nconst " + value + " = 1;\nnext " + value + "\n*/\n";
  const { pane, save } = await open(
    "settings.ts",
    source("fresh"),
    source("prior"),
  );
  const line = (side: string, n: number) =>
    pane.getByRole("button", {
      name: new RegExp("^" + side + " line " + n + " .+settings.ts$"),
    });
  const old = line("Old", 2),
    added = line("New", 2);
  await expect(old.locator(".hljs-comment")).toHaveText("const prior = 1;");
  await expect(added.locator(".hljs-comment")).toHaveText("const fresh = 1;");
  await added.hover();
  await pane.getByRole("button", { name: "Add comment to new line 2" }).click();
  expect(await save("Keep fresh")).toMatchObject({
    anchor: { side: "new", startLine: 2 },
    quote: "const fresh = 1;",
  });
  await expect(added).toBeFocused();
  await pane.getByRole("radio", { name: "Split", exact: true }).click();
  await expect(old.locator(".hljs-comment")).toHaveText("const prior = 1;");
  await old.locator(".hljs-comment").click();
  await expect(old).toBeFocused();
  await expect(old).toHaveAttribute("contenteditable", "true");
  await expect(old).not.toHaveCSS("background-color", "rgb(48, 69, 99)");
  await old.hover();
  await app.page.screenshot({
    path: info.outputPath("review-git-hover.png"),
    caret: "initial",
  });
  await pane.getByRole("button", { name: "Add comment to old line 2" }).click();
  await pane.getByRole("button", { name: "Cancel comment" }).click();
  await expect(old).toBeFocused();
  const start = await old
    .locator(".hljs-comment")
    .evaluate((node) => node.getClientRects()[0].toJSON());
  const end = (await line("Old", 3).locator(".hljs-comment").boundingBox())!;
  await app.page.mouse.move(start.x + 1, start.y + start.height / 2);
  await app.page.mouse.down();
  await app.page.mouse.move(end.x + end.width - 1, end.y + end.height / 2, {
    steps: 10,
  });
  await app.page.mouse.up();
  await app.page.screenshot({ path: info.outputPath("review-git-copy.png") });
  const selected = await app.page.evaluate(() =>
    window.getSelection()?.toString(),
  );
  expect(selected).not.toContain("Keep fresh");
  expect(selected).not.toContain("const fresh");
  await app.page.keyboard.press(modifier + "+C");
  await expect
    .poll(() => app.app!.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe("const prior = 1;\nnext prior");
  await app.page.keyboard.press(modifier + "+Shift+M");
  expect(await save("Keep prior")).toMatchObject({
    anchor: { side: "old", startLine: 2, endLine: 3 },
    quote: "const prior = 1;\nnext prior",
  });
});
