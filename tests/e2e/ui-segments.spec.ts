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
    const files = page.getByRole("radiogroup", { name: "Review files" });
    const layout = page.getByRole("radiogroup", { name: "Review layout" });
    await expect(files).toBeVisible();
    for (const width of [160, 260, 480]) {
      await page
        .getByLabel("Interface font size")
        .selectOption(width === 160 ? "18" : "14");
      await files.evaluate(
        (node, width) => (node.style.flex = `0 0 ${width}px`),
        width,
      );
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
    await page.close();
  } finally {
    await shell.cleanup();
  }
});
