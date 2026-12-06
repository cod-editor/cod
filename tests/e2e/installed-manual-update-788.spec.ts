import { execFile, type ChildProcess } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { _electron as electron, expect, test } from "@playwright/test";
import type { AppState } from "../../src/types";
import { readProtocolRecords } from "./helpers/chat-fixture/protocol-records";

const run = promisify(execFile);
const filename = "Cod-0.1.12-macOS-arm64.dmg";

test("Open installer directly hands off the verified image and Quit still asks about active work", async ({}, info) => {
  test.setTimeout(300_000);
  expect(process.platform).toBe("darwin");
  expect(process.env.RUNNER_ENVIRONMENT).toBe("github-hosted");
  const scratch = process.env.COD797_UPDATE_SCRATCH;
  const feedFixture = process.env.COD797_FEED_FIXTURE;
  const expectedRevision = process.env.COD788_BUNDLE_REVISION;
  if (!scratch || !feedFixture || !expectedRevision)
    throw new Error("Missing isolated installed-package audit settings");
  const home = path.join(scratch, "home");
  const executable = path.join(home, "Applications/Cod.app/Contents/MacOS/Cod");
  const resources = path.join(
    home,
    "Applications/Cod.app/Contents/Resources/app",
  );
  const profile = path.join(home, "Library/Application Support/Cod/chromium");
  const { build } = JSON.parse(
    await readFile(path.join(resources, "dist/build-info.json"), "utf8"),
  );
  expect(build).toMatchObject({ revision: expectedRevision, dirty: false });
  await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
  const providerProfile = path.join(scratch, "invented-provider");
  await mkdir(providerProfile, { mode: 0o700 });
  const recording = path.join(scratch, "invented-native-protocol.jsonl");
  await writeFile(recording, "", { mode: 0o600 });
  await writeFile(
    recording + ".config.json",
    JSON.stringify({ codex: { managedMessengerTrust: "trusted" } }),
  );
  const env = {
    HOME: home,
    PATH: process.env.PATH!,
    CODEX_HOME: providerProfile,
    COD_CODEX_EXECUTABLE: process.execPath,
    COD_CODEX_ARGS: JSON.stringify([
      path.join(process.cwd(), "tests/e2e/helpers/chat-fixture/provider.mjs"),
      "codex",
      recording,
    ]),
  };
  const cli = async <T>(...args: string[]) =>
    JSON.parse(
      (
        await run(executable, [path.join(resources, "dist/cli.cjs"), ...args], {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          timeout: 8_000,
        })
      ).stdout,
    ) as T;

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
  const phases: unknown[] = [{ phase: "exact signed snapshot", build }];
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
  let app: Awaited<ReturnType<typeof launch>> | undefined;
  let desktop: ChildProcess | undefined;
  const dialogRecord = path.join(scratch, "dialogs.jsonl");
  const dialogs = async (): Promise<
    Array<{ title: string; selected: string }>
  > =>
    (await readFile(dialogRecord, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((entry) => JSON.parse(entry));
  try {
    app = await launch();
    desktop = app.process();
    const page = await app.firstWindow();
    await page.locator('body[data-ready="true"]').waitFor();
    expect(
      await app.evaluate(({ app }) => ({
        executable: process.execPath,
        profile: app.getPath("userData"),
        packaged: app.isPackaged,
      })),
    ).toEqual({ executable, profile, packaged: true });
    await app.evaluate(({ dialog }, record) => {
      const current = dialog.showMessageBox.bind(dialog);
      let quitAttempts = 0;
      dialog.showMessageBox = ((
        ...args: Parameters<typeof dialog.showMessageBox>
      ) => {
        const options = args.at(-1) as import("electron").MessageBoxOptions;
        const title = options.title ?? "";
        if (title !== "Install Cod manually" && title !== "Quit Cod")
          return current(...args);
        const selected =
          title === "Install Cod manually"
            ? "Open installer"
            : quitAttempts++ === 0
              ? "Cancel"
              : "Stop";
        const buttons = options.buttons ?? [];
        const fs = process.getBuiltinModule(
          "node:fs",
        ) as typeof import("node:fs");
        fs.appendFileSync(
          record,
          JSON.stringify({ title, selected, buttons }) + "\n",
        );
        return Promise.resolve({
          response: buttons.indexOf(selected),
          checkboxChecked: false,
        });
      }) as typeof dialog.showMessageBox;
    }, dialogRecord);
    await page.evaluate(async (profilePath) => {
      const preview = (await window.cod.invoke({
        op: "agent-integration.inspect",
        provider: "codex",
        profilePath,
      })) as { previewHash: string };
      await window.cod.invoke({
        op: "agent-integration.install",
        provider: "codex",
        profilePath,
        expectedPreviewHash: preview.previewHash,
      });
    }, providerProfile);
    const folder = path.join(scratch, "invented-workspace");
    await mkdir(folder);
    const { id: workspace } = await cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Invented manual update",
    );
    await cli("workspace", "add-folder", "--id", workspace, "--path", folder);
    await cli("workspace", "focus", "--id", workspace);
    const chat = await cli<{ id: string; paneId: string; nativeId: string }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      "codex",
      "--cwd",
      folder,
    );
    const inspect = async () =>
      (await cli<AppState>("state")).conversations.find(
        ({ id }) => id === chat.id,
      );
    const composer = page
      .locator(`[data-pane-id="${chat.paneId}"]`)
      .getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Invented manual update active request [hold]");
    await composer.press("Enter");
    await expect.poll(async () => (await inspect())?.status).toBe("working");
    const promptCount = async () =>
      (await readProtocolRecords(recording)).filter(
        ({ message }) => message?.method === "turn/start",
      ).length;
    await expect.poll(promptCount).toBe(1);
    const independentDraft = "Keep the separate invented draft";
    await composer.fill(independentDraft);
    const draft = async () =>
      (await cli<AppState>("state")).workspaces.find(
        ({ id }) => id === workspace,
      )?.chatDrafts?.[chat.paneId]?.text;
    await expect.poll(draft).toBe(independentDraft);
    const attachedImage = async () =>
      (await run("/usr/bin/hdiutil", ["info"])).stdout.includes(filename);
    const install = page.getByRole("button", {
      name: "Install and restart Cod 0.1.12",
      exact: true,
    });
    await expect(install).toBeVisible({ timeout: 35_000 });
    expect(feedRequests).toBeGreaterThan(0);
    expect(await attachedImage()).toBe(false);
    await install.press("Enter");
    const open = page.getByRole("button", {
      name: "Open installer for Cod 0.1.12",
      exact: true,
    });
    await expect(open).toBeVisible({ timeout: 100_000 });
    await expect(open).toBeFocused();
    expect(await attachedImage()).toBe(false);
    expect(await dialogs()).toEqual([]);
    const status = page.locator("#status");
    phases.push({
      phase: "real native helper forced fallback before image mount",
      status: await status.textContent(),
    });
    await page.screenshot({
      path: info.outputPath("open-installer-ready.png"),
    });
    await open.press("Enter");
    await expect.poll(attachedImage, { timeout: 65_000 }).toBe(true);
    const installerDialogs = await dialogs();
    phases.push({
      phase: "one explicit action opened official installer",
      installerDialogs,
    });
    expect(await draft()).toBe(independentDraft);
    expect(await inspect()).toMatchObject({
      status: "working",
      nativeId: chat.nativeId,
    });
    expect(await promptCount()).toBe(1);
    const quit = async () =>
      app!
        .evaluate(({ app }) => setTimeout(() => app.quit(), 0))
        .catch(() => {});
    await quit();
    await expect
      .poll(async () =>
        (await dialogs())
          .filter(({ title }) => title === "Quit Cod")
          .map(({ selected }) => selected),
      )
      .toEqual(["Cancel"]);
    expect(await inspect()).toMatchObject({
      status: "working",
      nativeId: chat.nativeId,
    });
    expect(await draft()).toBe(independentDraft);
    const exited = new Promise((resolve) => desktop!.once("exit", resolve));
    await quit();
    await expect
      .poll(async () =>
        (await dialogs())
          .filter(({ title }) => title === "Quit Cod")
          .map(({ selected }) => selected),
      )
      .toEqual(["Cancel", "Stop"]);
    await Promise.race([
      exited,
      delay(8_000).then(() => {
        throw new Error("Desktop did not exit after explicit Stop");
      }),
    ]);
    phases.push({
      phase: "Quit separately preserved Cancel and Stop",
      nativeIdPreserved: true,
      draftPreserved: true,
    });
    expect(installerDialogs).toEqual([]);
    expect(phases[1]).toMatchObject({
      status: "Quit Cod before replacing it.",
    });
  } finally {
    const receipt = info.outputPath("manual-update-phases.json");
    await mkdir(path.dirname(receipt), { recursive: true });
    await writeFile(receipt, JSON.stringify(phases, null, 2));
    console.log(JSON.stringify({ audit788: phases }));
    if (app && desktop?.exitCode === null && desktop.signalCode === null) {
      await Promise.race([
        app.close().catch(() => {}),
        delay(5_000, undefined, { ref: false }),
      ]);
      if (desktop.exitCode === null && desktop.signalCode === null)
        desktop.kill("SIGKILL");
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
