import { execFile } from "node:child_process";
import { access, mkdir, readFile, rename } from "node:fs/promises";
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
  const launch = () =>
    electron.launch({ executablePath: executable, env, chromiumSandbox: true });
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
    await expect(update).toBeVisible({ timeout: 35_000 });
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
    await info.attach("installed-mac-update-phases", {
      body: JSON.stringify(events, null, 2),
      contentType: "application/json",
    });
    if (reopened) await reopened.close().catch(() => {});
    if (alive(originalPid)) await app.close().catch(() => {});
  }
});
