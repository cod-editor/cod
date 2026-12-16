import { expect, type Locator, type TestInfo } from "@playwright/test";
export async function accentIcon(
  button: Locator,
  info: TestInfo,
  name: string,
  color = "rgb(97, 175, 239)",
) {
  const page = button.page();
  await page.mouse.move(350, 410);
  await expect(button).toHaveCSS("color", color);
  await button.hover();
  await expect(button).toHaveCSS("color", color);
  await expect(button).toHaveCSS("background-color", "rgb(54, 60, 70)");
  await page.screenshot({ path: info.outputPath(name + ".png") });
  await page.mouse.down();
  await expect(button).toHaveCSS("color", color);
  await expect(button).toHaveCSS("background-color", "rgb(69, 74, 86)");
  await page.mouse.move(350, 410);
  await page.mouse.up();
}
