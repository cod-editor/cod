import { test, expect } from "@playwright/test";
import { createServer } from "node:http";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { WorkspaceApp } from "./helpers/workspace-app";
import { fixturePdf, rendered, openPdfFromTree } from "./helpers/fixture-pdf";

interface PdfTab {
  id: string;
  paneId: string;
  nativeTabId: number;
  url: string;
}
async function screenshot(app: WorkspaceApp, id: string, filename: string) {
  const tab = await app.cli<PdfTab>("browser", "inspect", "--id", id);
  const png = await app.app!.evaluate(
    async ({ webContents }, id) =>
      (await webContents.fromId(id)!.capturePage()).toPNG().toString("base64"),
    tab.nativeTabId,
  );
  await writeFile(filename, Buffer.from(png, "base64"));
}

async function desktopScreenshot(app: WorkspaceApp, filename: string) {
  const png = await app.app!.evaluate(async ({ desktopCapturer }) => {
    const [screen] = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 1280, height: 900 },
    });
    return screen.thumbnail.toPNG().toString("base64");
  });
  await writeFile(filename, Buffer.from(png, "base64"));
}

test("Escape closes Cod PDF find after focus returns to the PDF", async () => {
  const app = new WorkspaceApp();
  try {
    await app.prepare();
    const filename = path.join(app.folders[0], "find-fixture.pdf");
    await writeFile(filename, fixturePdf());
    await app.start();
    const workspace = (await app.state()).workspaces[0].id;
    const tab = await app.cli<PdfTab>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      pathToFileURL(filename).href,
    );
    await rendered(app, tab.id);
    const key = async (keyCode: string, find = false) => {
      await app.app!.evaluate(
        ({ webContents }, args) => {
          const contents = webContents.fromId(args.id)!;
          contents.focus();
          const modifiers = args.find
            ? ([process.platform === "darwin" ? "meta" : "control"] as const)
            : [];
          contents.sendInputEvent({
            type: "keyDown",
            keyCode: args.keyCode,
            modifiers: [...modifiers],
          });
          contents.sendInputEvent({
            type: "keyUp",
            keyCode: args.keyCode,
            modifiers: [...modifiers],
          });
        },
        { id: tab.nativeTabId, keyCode, find },
      );
    };
    await key("F", true);
    const input = app.page.getByRole("textbox", {
      name: "Find in current content",
      exact: true,
    });
    await expect(input).toBeFocused();
    await input.fill("Invented");
    await expect(
      app.page.getByRole("status", { name: "Find results" }),
    ).toHaveText("1 of 1");
    await key("Escape");
    await expect(input).toBeHidden();
    await expect
      .poll(() =>
        app.app!.evaluate(
          ({ webContents }, id) => webContents.fromId(id)?.isFocused(),
          tab.nativeTabId,
        ),
      )
      .toBe(true);
  } finally {
    await app.cleanup();
  }
});

test("PDF pages render over HTTP and local Unicode paths, reload and restart", async ({}, info) => {
  test.setTimeout(90000);
  const app = new WorkspaceApp();
  const pdf = fixturePdf();
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "application/pdf");
    response.end(pdf);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing fixture server");
  try {
    await app.prepare();
    app.launchArguments.push(
      "--host-resolver-rules=MAP pdf.example.test 127.0.0.1",
    );
    const file = path.join(app.folders[0], "Résumé отчет.pdf");
    await writeFile(file, pdf);
    await app.start();
    const workspace = (await app.state()).workspaces[0].id;
    for (const [label, url] of [
      ["localhost", `http://127.0.0.1:${address.port}/fixture.pdf`],
      ["web-host", `http://pdf.example.test:${address.port}/fixture.pdf`],
      ["local", pathToFileURL(file).href],
    ]) {
      const tab = await app.cli<PdfTab>(
        "browser",
        "open",
        "--workspace",
        workspace,
        "--url",
        url,
      );
      await rendered(app, tab.id);
      await screenshot(app, tab.id, info.outputPath(`${label}-pdf.png`));
      await app.cli("browser", "close", "--id", tab.id);
    }
    const tab = await app.cli<PdfTab>(
      "file",
      "open",
      "--workspace",
      workspace,
      "--path",
      file,
    );
    expect(tab.url).toBe(pathToFileURL(file).href);
    await rendered(app, tab.id);
    await expect(
      app
        .pane(tab.paneId)
        .getByRole("textbox", { name: "File contents", exact: true }),
    ).toHaveCount(0);
    await app.cli("browser", "reload", "--id", tab.id);
    await rendered(app, tab.id);
    const line = await app.raw(
      "file",
      "open",
      "--workspace",
      workspace,
      "--path",
      file,
      "--line",
      "1",
    );
    expect(line.code).not.toBe(0);
    expect(line.stderr).toContain(
      "PDF documents do not have editable source lines",
    );
    await app.stop();
    await app.start();
    await rendered(app, tab.id);
    await screenshot(app, tab.id, info.outputPath("restarted-pdf.png"));
    await desktopScreenshot(app, info.outputPath("pdf-in-split.png"));
    for (const url of [
      "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html",
      "chrome-extension://invented-extension/index.html",
    ]) {
      const result = await app.raw(
        "browser",
        "navigate",
        "--id",
        tab.id,
        "--url",
        url,
      );
      expect(result.code).not.toBe(0);
      expect(
        (await app.cli<PdfTab>("browser", "inspect", "--id", tab.id)).url,
      ).toBe(pathToFileURL(file).href);
    }
  } finally {
    await app.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("PDF chat references and file tree use the same native document viewer", async ({}, info) => {
  const app = new ChatApp();
  try {
    await app.prepare();
    const file = path.join(app.folders[0], "report.pdf");
    await writeFile(file, fixturePdf());
    await app.startManagedCodex();
    const workspace = await app.create("PDF fixtures");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    await openPdfFromTree(app, file);
    await expect
      .poll(async () =>
        (await app.cli<{ browsers: PdfTab[] }>("state")).browsers.some(
          (tab) => tab.url === pathToFileURL(file).href,
        ),
      )
      .toBe(true);
    let state = await app.cli<{ browsers: PdfTab[] }>("state");
    const fileTab = state.browsers.find(
      (tab) => tab.url === pathToFileURL(file).href,
    )!;
    expect(fileTab).toBeDefined();
    await rendered(app, fileTab.id);
    await app.cli("browser", "close", "--id", fileTab.id);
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
      "Open `report.pdf`",
    );
    const reference = app
      .pane(chat.paneId)
      .getByRole("region", { name: "Conversation transcript", exact: true })
      .getByRole("button", { name: "report.pdf", exact: true })
      .first();
    await reference.focus();
    await app.page.keyboard.press("Enter");
    await expect
      .poll(
        async () =>
          (await app.cli<{ browsers: PdfTab[] }>("state")).browsers.length,
      )
      .toBe(1);
    state = await app.cli<{ browsers: PdfTab[] }>("state");
    await rendered(app, state.browsers[0].id);
    await screenshot(
      app,
      state.browsers[0].id,
      info.outputPath("chat-pdf-page.png"),
    );
    await desktopScreenshot(app, info.outputPath("chat-pdf-reference.png"));
  } finally {
    await app.cleanup();
  }
});
