import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { WorkspaceApp } from "./helpers/workspace-app";

test("Segmented switches share an outline and keep equal targets through mouse and keyboard changes", async ({}, info) => {
  const shell = new WorkspaceApp();
  await shell.prepare();
  try {
    await shell.start();
    const gallery = execFileSync(
      process.execPath,
      ["scripts/build-ui-preview.mjs", "gallery"],
      { encoding: "utf8" },
    ).trim();
    const opened = shell.app!.waitForEvent("window");
    await shell.app!.evaluate(async ({ BrowserWindow }, file) => {
      const preview = new BrowserWindow({
        width: 980,
        height: 850,
        webPreferences: { sandbox: true },
      });
      await preview.loadFile(file);
    }, gallery);
    const page = await opened;
    const nav = page.getByRole("navigation");
    await expect(
      page.getByRole("heading", { name: "How Cod works" }),
    ).toBeVisible();
    await expect(nav.locator(".index .group")).toHaveText([
      "Foundations",
      "Components",
      "Patterns",
    ]);
    const search = nav.getByRole("searchbox");
    await search.fill("Save and send");
    await search.press("Enter");
    await expect(
      page.getByRole("main").getByText("Save and send", { exact: true }),
    ).toBeFocused();
    await nav.getByRole("link", { name: "File tree" }).click();
    const separator = page.getByRole("separator", { name: "Resize files" });
    const guides = () =>
      page
        .locator("#tree-panel .file-children")
        .evaluateAll((nodes) =>
          nodes.map((node) => getComputedStyle(node, "::before").left),
        );
    await expect(
      page.getByRole("treeitem", { name: "client.ts" }),
    ).toBeVisible();
    await search.fill("File tree");
    await search.press("Enter");
    await expect(search).toHaveValue("");
    const original = await guides();
    expect(original.slice(0, 3)).toEqual(["16px", "32px", "48px"]);
    await separator.press("Home");
    await expect(separator).toHaveAttribute("aria-valuenow", "160");
    expect(await guides()).toEqual(original);
    await separator.press("ArrowRight");
    expect(await guides()).toEqual(original);
    await nav.getByRole("link", { name: "Dialog", exact: true }).click();
    const preferences = page.getByRole("button", {
      name: "Preferences",
      exact: true,
    });
    await preferences.click();
    await page.keyboard.press("Escape");
    await expect(preferences).toBeFocused();
    await nav.getByRole("link", { name: "Segmented control" }).click();
    const files = page.getByRole("radiogroup", { name: "Review files" });
    const layout = page.getByRole("radiogroup", { name: "Review layout" });
    await expect(files).toBeVisible();
    for (const width of [160, 260, 480]) {
      await page
        .getByLabel("Interface font size")
        .selectOption(width === 160 ? "18" : "14");
      const slider = page.getByRole("slider", { name: "Group width" });
      if (width === 160) {
        await slider.press("Home");
        await expect(slider).toHaveValue("160");
        await page.keyboard.press("Tab");
        await expect(
          files.getByRole("radio", { name: "Changed" }),
        ).toBeFocused();
      } else await slider.fill(String(width));
      const compact = await layout.boundingBox();
      for (const group of [files, layout]) {
        const [first, second] = await group.getByRole("radio").all();
        const bounds = () =>
          Promise.all([
            first.boundingBox(),
            second.boundingBox(),
            layout.boundingBox(),
          ]);
        const before = await bounds();
        expect(before[0]!.width).toBeCloseTo(before[1]!.width, 0);
        if (group === files) expect(before[0]!.width).toBe((width - 2) / 2);
        expect(
          await group
            .locator("label")
            .evaluateAll((items) =>
              items.every((item) => item.scrollWidth <= item.clientWidth),
            ),
        ).toBe(true);
        await first.click();
        await expect(first).toBeChecked();
        await second.hover();
        await expect(group).toHaveCSS("border-top-style", "solid");
        await second.click();
        await expect(second).toBeChecked();
        expect(await bounds()).toEqual(before);
        await second.press("ArrowLeft");
        await expect(first).toBeChecked();
        await expect(first).toBeFocused();
        await expect(group.locator("label").first()).toHaveCSS(
          "outline-style",
          "solid",
        );
        await first.press("ArrowRight");
        await expect(second).toBeChecked();
        await expect(second).toBeFocused();
        expect(await bounds()).toEqual(before);
      }
      expect(await layout.boundingBox()).toEqual(compact);

      await page.screenshot({ path: info.outputPath(`segments-${width}.png`) });
    }
    await page
      .getByRole("link", { name: "Choosing a component", exact: true })
      .press("Enter");
    await page
      .getByRole("main")
      .getByRole("link", { name: /Recover from a failure/ })
      .press("Enter");
    await page.getByLabel("Preview width").selectOption("narrow");
    await page.getByLabel("Interface font size").selectOption("18");
    const recovery = page.locator("#warnings-and-errors");
    const review = recovery.getByLabel("Review comment");
    await review.fill("My private comment");
    await page.keyboard.press("Tab");
    const open = page.getByRole("button", { name: "Open File" });
    await expect(open).toBeFocused();
    await expect(recovery.locator(".ui-notice")).toHaveCount(3);
    for (const notice of await recovery.locator(".ui-notice").all()) {
      await expect(notice.getByRole("status")).toHaveCount(1);
      expect(
        await notice.evaluate((el) => el.scrollWidth <= el.clientWidth),
      ).toBe(true);
    }
    await page.screenshot({
      path: info.outputPath("notices-narrow.png"),
      fullPage: true,
    });
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Working file")).toBeFocused();
    await expect(review).toHaveValue("My private comment");
    const draft = page.getByLabel("Message", { exact: true });
    await draft.fill("Still editing");
    await page.getByRole("button", { name: "Retry save" }).press("Enter");
    await expect(draft).toBeFocused();
    await expect(draft).toHaveValue("Still editing");
    await expect(page.getByLabel("Saved draft")).toContainText("Still editing");
    const query = page.getByRole("searchbox", { name: "Search workspaces" });
    await query.fill("unchanged");
    await page
      .getByRole("button", { name: "Reconnect to sample-linux" })
      .click();
    await expect(query).toBeFocused();
    await expect(query).toHaveValue("unchanged");
    await expect(page.getByText("Connected to sample-linux.")).toBeVisible();
    await page.screenshot({
      path: info.outputPath("notices-recovered.png"),
      fullPage: true,
    });
    await page.getByRole("button", { name: "Reset examples" }).click();
    await expect(
      page.getByRole("button", { name: "Retry save" }),
    ).toBeVisible();
    await page
      .getByRole("navigation")
      .getByRole("link", { name: "Color roles" })
      .click();
    await expect(
      page.getByText("--text-warning", { exact: true }),
    ).toBeVisible();
    await page.close();
  } finally {
    await shell.cleanup();
  }
});
