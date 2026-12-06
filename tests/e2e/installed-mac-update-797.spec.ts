import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { _electron as electron, expect, test } from "@playwright/test";
import { readProtocolRecords } from "./helpers/chat-fixture/protocol-records";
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
const candidateRevision = "0942a6c2a0c6e697bf733fe6e0e511de24cc2110";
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
  if (
    !slot ||
    (route !== "automatic" &&
      route !== "manual" &&
      route !== "stale" &&
      route !== "active")
  )
    throw new Error("Missing disposable Mac audit settings");
  await expect(access(defaultProfile)).rejects.toMatchObject({
    code: "ENOENT",
  });
  const receipt = path.join(
    defaultProfile,
    "chromium/release-updates/install-transaction.json",
  );
  const staleStaging = "/Applications/.cod-update-invented-stale-797";
  if (route === "stale") {
    await mkdir(path.dirname(receipt), { recursive: true, mode: 0o700 });
    await access(staleStaging);
    await writeFile(
      receipt,
      JSON.stringify({
        installedPath: installed,
        stagingPath: staleStaging,
        version: "0.1.12",
        previous: { device: 0, inode: 0 },
        candidate: { device: 1, inode: 1 },
      }),
      { mode: 0o600 },
    );
  }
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
  const active = route === "active";
  const leaveRunning =
    process.env.COD797_UPDATE_QUIT_CHOICE === "Leave Running";
  if (leaveRunning && !active) throw new Error("Missing active detached case");
  const quitChoice = leaveRunning ? "Leave Running" : "Stop";
  const providerProfile = path.join(slot, "invented-provider-profile");
  const recording = path.join(slot, "invented-native-protocol.jsonl");
  const choiceReceipt = path.join(slot, "invented-stop-choice.json");
  if (active) {
    const source = process.env.COD797_PROVIDER_SOURCE;
    if (!source) throw new Error("Missing pinned native fixture");
    const fixture = path.join(
      source,
      "tests/e2e/helpers/chat-fixture/provider.mjs",
    );
    await access(fixture);
    await mkdir(providerProfile, { mode: 0o700 });
    await writeFile(recording, "", { mode: 0o600 });
    await writeFile(
      recording + ".config.json",
      JSON.stringify({ codex: { managedMessengerTrust: "trusted" } }),
      { mode: 0o600 },
    );
    env.CODEX_HOME = providerProfile;
    env.COD_CODEX_EXECUTABLE = process.execPath;
    env.COD_CODEX_ARGS = JSON.stringify([fixture, "codex", recording]);
  }
  const calls = async (method: string) =>
    (await readProtocolRecords(recording)).filter(
      (entry) => entry.message?.method === method,
    );
  const fixtureCalls = async (method: string) => (await calls(method)).length;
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
  const candidate = route === "stale" || active;
  expect(initial).toMatchObject({
    version: candidate ? "0.0.0" : "0.1.9",
    revision: candidate
      ? candidateRevision
      : "b86a81154b7fcaf3ed8752c34c294969576d2a70",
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
    ).toEqual({ version: initial.version, packaged: true, executable });
    if (route === "stale") {
      await expect
        .poll(() =>
          access(receipt).then(
            () => true,
            () => false,
          ),
        )
        .toBe(false);
      await expect
        .poll(() =>
          access(staleStaging).then(
            () => true,
            () => false,
          ),
        )
        .toBe(false);
      events.push({
        phase: "stale receipt and private staging removed before trying update",
      });
    }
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
    if (active) {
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
    }
    if (leaveRunning)
      await cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
    const chat = active
      ? await cli<{ id: string; paneId: string; nativeId: string }>(
          "conversation",
          "create",
          "--workspace",
          workspace,
          "--provider",
          "codex",
          "--cwd",
          folder,
        )
      : undefined;
    const { paneId } =
      chat ??
      (await cli<{ paneId: string }>(
        "conversation",
        "draft",
        "--workspace",
        workspace,
      ));
    const inspect = async () => {
      if (!chat) throw new Error("Missing active test chat");
      return (await cli<AppState>("state")).conversations.find(
        ({ id }) => id === chat.id,
      );
    };
    const composer = page
      .locator(`[data-pane-id="${paneId}"]`)
      .getByRole("textbox", {
        name: chat ? /Message/ : "Message",
        exact: !chat,
      });
    let ownerGeneration: string | undefined;
    let providerPid: number | undefined;
    if (chat) {
      expect(chat.nativeId).toBeTruthy();
      await composer.fill("Invented active update [hold]");
      await composer.press("Enter");
      await expect.poll(async () => (await inspect())?.status).toBe("working");
      await expect.poll(() => fixtureCalls("turn/start")).toBe(1);
      events.push({ phase: "one native Codex turn held during update" });
      if (leaveRunning) {
        ownerGeneration = (await inspect())?.detachedOwner?.generation;
        expect(ownerGeneration).toBeTruthy();
        providerPid = (await calls("turn/start"))[0]?.pid;
        expect(providerPid && alive(providerPid)).toBe(true);
        events.push({
          phase: "native input is held by an independent detached owner",
          providerPid,
        });
      }
    }
    await composer.fill(draft);
    const readDraft = async () =>
      (await cli<AppState>("state")).workspaces.find(
        ({ id }) => id === workspace,
      )?.chatDrafts?.[paneId]?.text;
    await expect.poll(readDraft).toBe(draft);
    events.push({ phase: "draft persisted", workspace: true, pane: true });
    if (chat) {
      await app.evaluate(
        ({ dialog }, { evidence, quitChoice }) => {
          const show = dialog.showMessageBox.bind(dialog);
          dialog.showMessageBox = ((
            ...args: Parameters<typeof dialog.showMessageBox>
          ) => {
            const options = args.at(-1) as import("electron").MessageBoxOptions;
            if (options.title !== "Quit Cod") return show(...args);
            const fs = process.getBuiltinModule(
              "node:fs",
            ) as typeof import("node:fs");
            const response = options.buttons!.indexOf(quitChoice);
            fs.writeFileSync(
              evidence,
              JSON.stringify({
                buttons: options.buttons,
                message: options.message,
                selected: response < 0 ? null : quitChoice,
              }),
            );
            return Promise.resolve({
              response: response < 0 ? options.cancelId! : response,
              checkboxChecked: false,
            });
          }) as typeof dialog.showMessageBox;
        },
        { evidence: choiceReceipt, quitChoice },
      );
    }
    const label =
      route !== "manual"
        ? "Install and restart Cod 0.1.12"
        : "Update to 0.1.12";
    const update = page.getByRole("button", { name: label, exact: true });
    try {
      await expect(update).toBeVisible({ timeout: 35_000 });
      expect(feedRequests).toBeGreaterThan(0);
      events.push({
        phase: "pinned authoritative metadata received",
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
    } else {
      await update.click().catch((error) => {
        if (!/closed/.test(String(error))) throw error;
      });
      events.push({ phase: "clicked actual automatic update control" });
    }
    if (chat) {
      try {
        await expect
          .poll(
            async () =>
              readFile(choiceReceipt, "utf8").then(JSON.parse, () => undefined),
            { timeout: 120_000 },
          )
          .toEqual({
            buttons: leaveRunning
              ? ["Leave Running", "Stop", "Cancel"]
              : ["Stop", "Cancel"],
            message: "One local agent is active",
            selected: quitChoice,
          });
      } catch (error) {
        const updateState = await page
          .locator(".release-update")
          .evaluate((element) => ({
            hidden: (element as HTMLElement).hidden,
            label: element.getAttribute("aria-label"),
            title: element.getAttribute("title"),
          }))
          .catch(() => undefined);
        events.push({
          phase: "active Quit confirmation absent after update click",
          updateState,
          alive: alive(originalPid),
          transactionPresent: await access(receipt).then(
            () => true,
            () => false,
          ),
        });
        throw error;
      }
      events.push({ phase: "normal active-agent dialog choice", quitChoice });
    }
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
    if (chat) {
      await expect
        .poll(() => inspect().catch(() => undefined))
        .toMatchObject({
          nativeId: chat.nativeId,
          paneId,
          provider: "codex",
          ...(leaveRunning
            ? {
                status: "working",
                detachedOwner: { generation: ownerGeneration },
              }
            : {
                status: "failed",
                error:
                  "Turn interrupted by app shutdown; send explicitly to resume.",
              }),
        });
      expect(await fixtureCalls("turn/start")).toBe(1);
      const desktopPids = async () => {
        const { stdout } = await run("/bin/ps", ["-axo", "pid=,command="]);
        return stdout
          .split("\n")
          .map((line) => /^(\d+)\s+(.*)$/.exec(line.trim()))
          .filter(
            (match) =>
              match?.[2].startsWith(executable) &&
              !match[2].includes("provider-owner.cjs") &&
              !match[2].includes("dist/cli.cjs"),
          )
          .map((match) => Number(match![1]));
      };
      await expect.poll(desktopPids).toEqual([expect.any(Number)]);
      events.push({
        phase:
          "single restarted desktop retains native session and separate draft",
        sameNativeId: true,
        submittedOnce: true,
        stillWorking: leaveRunning,
      });
      if (leaveRunning) {
        expect(providerPid && alive(providerPid)).toBe(true);
        expect(await fixtureCalls("turn/interrupt")).toBe(0);
        await cli("conversation", "interrupt", "--id", chat.id);
        await expect
          .poll(async () =>
            (await calls("turn/interrupt")).map(({ pid }) => pid),
          )
          .toEqual([providerPid]);
        expect(await fixtureCalls("turn/start")).toBe(1);
        events.push({
          phase:
            "restarted desktop controls the same live detached native process",
          ownerGenerationPreserved: true,
          sameProviderPid: true,
          oneExplicitInterrupt: true,
        });
      }
    }
    if (route !== "manual") {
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
    if (alive(originalPid)) {
      await Promise.race([
        app.close().catch(() => {}),
        delay(8_000, undefined, { ref: false }),
      ]);
      if (alive(originalPid)) app.process().kill("SIGKILL");
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
