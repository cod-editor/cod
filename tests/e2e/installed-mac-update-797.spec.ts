import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createServer } from "node:https";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { _electron as electron, expect, test } from "@playwright/test";
import type { AppState } from "../../src/types";

const run = promisify(execFile);
const installed = "/Applications/Cod.app";
const executable = path.join(installed, "Contents/MacOS/Cod");
const resources = path.join(installed, "Contents/Resources/app");
const defaultProfile = path.join(
  os.homedir(),
  "Library/Application Support/Cod",
);
const targetRevision = "7a468b0be9d8be414011e9ccbdc77e937b4d01ac";
const draft = "Keep the invented draft through this update";

async function bundleIdentity() {
  const { build } = JSON.parse(
    await readFile(path.join(resources, "dist/build-info.json"), "utf8"),
  );
  const { version } = JSON.parse(
    await readFile(path.join(resources, "package.json"), "utf8"),
  );
  return {
    version,
    revision: build.revision,
    dirty: build.dirty,
    buildId: build.id,
    sourceHash: build.sourceHash,
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

test("A genuine installed Mac update quits the old process and restores the draft", async ({}, info) => {
  test.setTimeout(420_000);
  expect(process.platform).toBe("darwin");
  expect(process.env.RUNNER_ENVIRONMENT).toBe("github-hosted");
  const slot = process.env.COD797_UPDATE_SCRATCH;
  const route = process.env.COD797_UPDATE_ROUTE;
  if (!slot || (route !== "automatic" && route !== "manual"))
    throw new Error("Missing disposable Mac audit settings");
  await expect(access(defaultProfile)).rejects.toMatchObject({
    code: "ENOENT",
  });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  for (const key of Object.keys(env))
    if (
      key.startsWith("COD_") ||
      key === "ELECTRON_RUN_AS_NODE" ||
      key === "GH_TOKEN"
    )
      delete env[key];
  if (route === "manual") env.COD_DATA_DIR = path.join(slot, "manual-profile");
  const cli = async <T>(...args: string[]) =>
    JSON.parse(
      (
        await run(executable, [path.join(resources, "dist/cli.cjs"), ...args], {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          timeout: 8_000,
        })
      ).stdout,
    ) as T;
  // This one runner cannot use its exhausted anonymous release-feed quota.
  // Serve authenticated public metadata from a pinned loopback endpoint. The app
  // still downloads the image from the real release URL and verifies its digest.
  const feedFixture = process.env.COD797_FEED_FIXTURE;
  if (!feedFixture) throw new Error("Missing verified release-feed fixture");
  const [certificate, key, feedBody] = await Promise.all([
    readFile(path.join(feedFixture, "feed-cert.pem")),
    readFile(path.join(feedFixture, "feed-key.pem")),
    readFile(path.join(feedFixture, "feed.json")),
  ]);
  let feedRequests = 0;
  const server = createServer(
    { cert: certificate, key },
    (request, response) => {
      if (
        request.method !== "GET" ||
        request.url !== "/repos/cod-editor/cod/releases?per_page=30"
      ) {
        response.writeHead(404).end();
        return;
      }
      feedRequests++;
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(feedBody);
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing release-feed loopback port");
  const spki = createHash("sha256")
    .update(
      new X509Certificate(certificate).publicKey.export({
        type: "spki",
        format: "der",
      }),
    )
    .digest("base64");
  const launch = () =>
    electron.launch({
      executablePath: executable,
      env,
      chromiumSandbox: true,
      args: [
        `--host-resolver-rules=MAP api.github.com 127.0.0.1:${address.port}`,
        `--ignore-certificate-errors-spki-list=${spki}`,
      ],
    });
  const initial = await bundleIdentity();
  expect(initial).toMatchObject({
    version: "0.1.9",
    revision: "b86a81154b7fcaf3ed8752c34c294969576d2a70",
    dirty: false,
  });
  const events: Array<Record<string, unknown>> = [
    { route, phase: "old bundle", ...initial },
  ];
  const app = await launch();
  const originalPid = app.process().pid!;
  let reopened: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    const page = await app.firstWindow();
    await page.locator('body[data-ready="true"]').waitFor();
    expect(
      await app.evaluate(({ app }) => ({
        version: app.getVersion(),
        packaged: app.isPackaged,
        executable: process.execPath,
      })),
    ).toEqual({ version: "0.1.9", packaged: true, executable });
    const folder = path.join(slot, "invented-workspace");
    await mkdir(folder, { recursive: true });
    const { id: workspace } = await cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Invented update workspace",
    );
    await cli("workspace", "add-folder", "--id", workspace, "--path", folder);
    await cli("workspace", "focus", "--id", workspace);
    const { paneId } = await cli<{ paneId: string }>(
      "conversation",
      "draft",
      "--workspace",
      workspace,
    );
    const composer = page
      .locator(`[data-pane-id="${paneId}"]`)
      .getByRole("textbox", { name: "Message", exact: true });
    await composer.fill(draft);
    const readDraft = async () =>
      (await cli<AppState>("state")).workspaces.find(
        ({ id }) => id === workspace,
      )?.chatDrafts?.[paneId]?.text;
    await expect.poll(readDraft).toBe(draft);
    events.push({ phase: "draft persisted", workspace: true, pane: true });
    const label =
      route === "automatic"
        ? "Install and restart Cod 0.1.12"
        : "Update to 0.1.12";
    const update = page.getByRole("button", { name: label, exact: true });
    try {
      await expect(update).toBeVisible({ timeout: 35_000 });
      expect(feedRequests).toBeGreaterThan(0);
      events.push({
        phase: "pinned authoritative release feed read",
        feedRequests,
      });
    } catch (error) {
      const button = page.locator(".release-update");
      const updateState = await button
        .evaluate((element) => ({
          hidden: (element as HTMLElement).hidden,
          label: element.getAttribute("aria-label"),
          title: element.getAttribute("title"),
        }))
        .catch(() => undefined);
      const runtime = await app
        .evaluate(
          async ({ app, net }, expectedProfile) => {
            const fs = process.getBuiltinModule(
              "node:fs",
            ) as typeof import("node:fs");
            let feed;
            try {
              const response = await net.fetch(
                "https://api.github.com/repos/cod-editor/cod/releases?per_page=30",
                {
                  signal: AbortSignal.timeout(8_000),
                },
              );
              const releases = response.ok
                ? JSON.parse(await response.text())
                : [];
              feed = {
                status: response.status,
                available: releases.some(
                  ({ tag_name }: { tag_name: string }) =>
                    tag_name === "v0.1.12",
                ),
                remaining: response.headers.get("x-ratelimit-remaining"),
              };
            } catch (error) {
              feed = {
                failure: error instanceof Error ? error.name : String(error),
              };
            }
            return {
              defaultProfile: app.getPath("userData") === expectedProfile,
              customProfile: !!process.env.COD_DATA_DIR,
              hasPackagedHelper: fs.existsSync(
                "/Applications/Cod.app/Contents/MacOS/cod-update-helper",
              ),
              feed,
            };
          },
          path.join(defaultProfile, "chromium"),
        )
        .catch(() => undefined);
      events.push({
        phase: "expected update control absent",
        updateState,
        runtime,
      });
      throw error;
    }
    if (route === "manual") {
      await app.evaluate(({ dialog }) => {
        const show = dialog.showMessageBox.bind(dialog);
        dialog.showMessageBox = ((
          ...args: Parameters<typeof dialog.showMessageBox>
        ) => {
          const options = args.at(-1) as import("electron").MessageBoxOptions;
          if (options.title !== "Install Cod manually") return show(...args);
          Reflect.set(globalThis, "manualChoice", options.buttons);
          return Promise.resolve({
            response: options.buttons!.indexOf("Open installer"),
            checkboxChecked: false,
          });
        }) as typeof dialog.showMessageBox;
      });
      await update.click();
      await expect
        .poll(() => app.evaluate(() => Reflect.get(globalThis, "manualChoice")))
        .toContain("Open installer");
      await expect
        .poll(async () => (await run("/usr/bin/hdiutil", ["info"])).stdout, {
          timeout: 150_000,
        })
        .toContain("Cod-0.1.12-macOS-arm64.dmg");
      events.push({ phase: "verified manual image opened" });
      await app
        .evaluate(({ app }) => {
          app.quit();
        })
        .catch(() => undefined);
    } else
      await update.click().catch((error) => {
        if (!/closed/.test(String(error))) throw error;
      });
    try {
      await expect
        .poll(() => alive(originalPid), { timeout: 200_000 })
        .toBe(false);
    } catch (error) {
      const windows = await app
        .evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
        .catch(() => null);
      events.push({
        phase: "original exit timed out",
        originalPid,
        alive: alive(originalPid),
        windows,
      });
      throw error;
    }
    events.push({ phase: "original PID exited", originalPid });
    if (route === "manual") {
      await rename(installed, path.join(slot, "previous-manual.app"));
      await run(
        "/usr/bin/ditto",
        [path.join(slot, "verified-release/Cod.app"), installed],
        { timeout: 60_000 },
      );
      reopened = await launch();
      await (
        await reopened.firstWindow()
      )
        .locator('body[data-ready="true"]')
        .waitFor();
    }
    await expect.poll(bundleIdentity, { timeout: 65_000 }).toMatchObject({
      version: "0.1.12",
      revision: targetRevision,
      dirty: false,
    });
    await expect
      .poll(() => readDraft().catch(() => undefined), { timeout: 35_000 })
      .toBe(draft);
    if (route === "automatic") {
      const receipt = path.join(
        defaultProfile,
        "chromium/release-updates/install-transaction.json",
      );
      await expect
        .poll(
          () =>
            access(receipt).then(
              () => true,
              () => false,
            ),
          { timeout: 30_000 },
        )
        .toBe(false);
    }
    events.push({
      phase: "new package resumed the same draft",
      ...(await bundleIdentity()),
      workspace: true,
      pane: true,
    });
  } finally {
    const receiptFile = info.outputPath("installed-mac-update-phases.json");
    await mkdir(path.dirname(receiptFile), { recursive: true });
    await writeFile(receiptFile, JSON.stringify(events, null, 2));
    console.log(JSON.stringify({ audit797: events }));
    if (reopened) await reopened.close().catch(() => {});
    if (alive(originalPid)) await app.close().catch(() => {});
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
