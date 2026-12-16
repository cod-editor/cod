import path from "node:path";
import { expect } from "@playwright/test";
import type { WorkspaceApp } from "./workspace-app";

export function fixturePdf(padding = 0) {
  const stream =
    " ".repeat(padding) +
    "1 0 0 rg 70 400 220 220 re f\n0 0 1 rg 320 160 220 220 re f\nBT /F1 24 Tf 70 720 Td (Invented PDF page content) Tj ET\n";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (const [index, object] of objects.entries()) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1))
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

async function pagePixels(app: WorkspaceApp, id: string) {
  const tab = await app.cli<{ nativeTabId?: number; url: string }>(
    "browser",
    "inspect",
    "--id",
    id,
  );
  return app.app!.evaluate(async ({ webContents }, tab) => {
    const contents = tab.nativeTabId
      ? webContents.fromId(tab.nativeTabId)
      : webContents
          .getAllWebContents()
          .find((item) => item.getURL() === tab.url);
    const frame = await contents?.capturePage().catch((error: unknown) => {
      // A reload can briefly leave the new PDF without a compositor frame.
      if (String(error).includes("UnknownVizError")) return;
      throw error;
    });
    if (!frame) return { red: 0, blue: 0 };
    const bitmap = frame.toBitmap();
    let red = 0,
      blue = 0;
    for (let i = 0; i < bitmap.length; i += 4) {
      if (bitmap[i] < 30 && bitmap[i + 1] < 30 && bitmap[i + 2] > 220) red++;
      if (bitmap[i] > 220 && bitmap[i + 1] < 30 && bitmap[i + 2] < 30) blue++;
    }
    return { red, blue };
  }, tab);
}
export async function rendered(app: WorkspaceApp, id: string) {
  await expect
    .poll(async () => {
      const pixels = await pagePixels(app, id);
      return pixels.red > 1000 && pixels.blue > 1000;
    })
    .toBe(true);
}

export async function openPdfFromTree(app: WorkspaceApp, file: string) {
  await app.page
    .getByRole("button", { name: "Toggle files", exact: true })
    .click();
  const tree = app.page.getByRole("tree", {
    name: "File tree",
    exact: true,
  });
  const root = tree.getByRole("treeitem", {
    name: path.basename(path.dirname(file)),
    exact: true,
  });
  if ((await root.getAttribute("aria-expanded")) !== "true") {
    await root.focus();
    await app.page.keyboard.press("ArrowRight");
  }
  await expect(root).toHaveAttribute("aria-expanded", "true");
  await tree
    .getByRole("treeitem", { name: path.basename(file), exact: true })
    .click();
}
