import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { _electron as electron, expect, test } from "@playwright/test";
import { readProtocolRecords } from "./helpers/chat-fixture/protocol-records";
import type { AppState } from "../../src/types";

const run = promisify(execFile);
const installed = "/Applications/Cod.app";
const executable = path.join(installed, "Contents/MacOS/Cod");
const resources = path.join(installed, "Contents/Resources/app");
const profile = path.join(os.homedir(), "Library/Application Support/Cod");
const marker = path.join(profile, "diagnostics/session.json");
const transaction = path.join(
  profile,
  "chromium/release-updates/install-transaction.json",
);
const draft = "Keep this draft through the installed update";
const targetVersion = "0.1.18";

async function json(file: string) {
  return JSON.parse(await readFile(file, "utf8"));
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

test("installed Mac finishes the committed update when exit stalls after Stop", async ({}, info) => {
  test.setTimeout(360_000);
  expect(process.platform).toBe("darwin");
  expect(process.env.RUNNER_ENVIRONMENT).toBe("github-hosted");
  const scratch = process.env.COD775_AUDIT_SCRATCH;
  const source = process.env.COD775_AUDIT_SOURCE;
  const revision = process.env.COD775_AUDIT_REVISION;
  if (!scratch || !source || !revision)
    throw new Error("Missing isolated audit inputs");
  await expect(access(profile)).rejects.toMatchObject({ code: "ENOENT" });
  expect(
    (await json(path.join(resources, "dist/build-info.json"))).build,
  ).toMatchObject({
    revision,
    dirty: false,
  });
  const providerProfile = path.join(scratch, "provider");
  const recording = path.join(scratch, "protocol.jsonl");
  const stalled = path.join(scratch, "post-quit.json");
  const choiceReceipt = path.join(scratch, "quit-choice.json");
  await mkdir(providerProfile, { mode: 0o700 });
  await writeFile(recording, "", { mode: 0o600 });
  await writeFile(
    recording + ".config.json",
    JSON.stringify({ codex: { managedMessengerTrust: "trusted" } }),
    { mode: 0o600 },
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === "string" &&
        !entry[0].startsWith("COD_") &&
        !["ELECTRON_RUN_AS_NODE", "GH_TOKEN", "GITHUB_TOKEN"].includes(
          entry[0],
        ),
    ),
  );
  env.CODEX_HOME = providerProfile;
  env.COD_CODEX_EXECUTABLE = process.execPath;
  env.COD_CODEX_ARGS = JSON.stringify([
    path.join(source, "tests/e2e/helpers/chat-fixture/provider.mjs"),
    "codex",
    recording,
  ]);
  const [certificate, key, feed] = await Promise.all([
    readFile(path.join(scratch, "feed-cert.pem")),
    readFile(path.join(scratch, "feed-key.pem")),
    readFile(path.join(scratch, "feed.json")),
  ]);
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
      response.writeHead(200, { "content-type": "application/json" }).end(feed);
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing loopback feed");
  const spki = createHash("sha256")
    .update(
      new X509Certificate(certificate).publicKey.export({
        type: "spki",
        format: "der",
      }),
    )
    .digest("base64");
  const cli = async <T>(...args: string[]) =>
    JSON.parse(
      (
        await run(executable, [path.join(resources, "dist/cli.cjs"), ...args], {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          timeout: 8_000,
        })
      ).stdout,
    ) as T;
  const turnStarts = async () =>
    (await readProtocolRecords(recording)).filter(
      (entry) => entry.message?.method === "turn/start",
    );
  const events: Array<Record<string, unknown>> = [];
  let outgoing: Awaited<ReturnType<typeof electron.launch>> | undefined;
  try {
    outgoing = await electron.launch({
      executablePath: executable,
      env,
      chromiumSandbox: true,
      args: [
        `--host-resolver-rules=MAP api.github.com 127.0.0.1:${address.port}`,
        `--ignore-certificate-errors-spki-list=${spki}`,
      ],
    });
    const outgoingProcess = outgoing.process();
    const oldPid = outgoingProcess.pid!;

    const exited = new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve) =>
      outgoingProcess.once("exit", (exitCode, signal) =>
        resolve({ exitCode, signal }),
      ),
    );
    const page = await outgoing.firstWindow();
    await page.locator('body[data-ready="true"]').waitFor();
    expect(
      await outgoing.evaluate(({ app }) => ({
        version: app.getVersion(),
        packaged: app.isPackaged,
        executable: process.execPath,
      })),
    ).toEqual({ version: "0.0.0", packaged: true, executable });
    const project = path.join(scratch, "project");
    await mkdir(project);
    const { id: workspace } = await cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Invented update workspace",
    );
    await cli("workspace", "add-folder", "--id", workspace, "--path", project);
    await cli("workspace", "focus", "--id", workspace);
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
    const chat = await cli<{ id: string; paneId: string; nativeId: string }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      "codex",
      "--cwd",
      project,
    );
    expect(chat.nativeId).toBeTruthy();
    const composer = page
      .locator(`[data-pane-id="${chat.paneId}"]`)
      .getByRole("textbox", {
        name: /Message/,
      });
    const readState = () => cli<AppState>("state");
    const conversation = async () =>
      (await readState()).conversations.find(({ id }) => id === chat.id);
    const readDraft = async () =>
      (await readState()).workspaces.find(({ id }) => id === workspace)
        ?.chatDrafts?.[chat.paneId]?.text;
    await composer.fill("Invented active update [hold]");
    await composer.press("Enter");
    await expect
      .poll(async () => (await conversation())?.status)
      .toBe("working");
    await expect.poll(async () => (await turnStarts()).length).toBe(1);
    const [{ pid: providerPid }] = await turnStarts();
    expect(typeof providerPid).toBe("number");
    expect(alive(providerPid!)).toBe(true);
    await composer.fill(draft);
    await expect.poll(readDraft).toBe(draft);
    events.push({ phase: "active provider and separate draft persisted" });

    await outgoing.evaluate(
      ({ app, dialog, BrowserWindow }, files) => {
        const fs = process.getBuiltinModule(
          "node:fs",
        ) as typeof import("node:fs");
        const show = dialog.showMessageBox.bind(dialog);
        dialog.showMessageBox = ((
          ...args: Parameters<typeof dialog.showMessageBox>
        ) => {
          const options = args.at(-1) as import("electron").MessageBoxOptions;
          if (options.title !== "Quit Cod") return show(...args);
          const response = options.buttons!.indexOf("Stop");
          fs.writeFileSync(
            files.choiceReceipt,
            JSON.stringify({
              response,
              buttons: options.buttons,
              message: options.message,
            }),
          );
          return Promise.resolve({ response, checkboxChecked: false });
        }) as typeof dialog.showMessageBox;
        app.once("quit", () => {
          // Registered after startup, so the existing will-quit journal writer has
          // run and the actual before-quit handler already committed the helper.
          const marker = JSON.parse(fs.readFileSync(files.marker, "utf8"));
          fs.writeFileSync(
            files.stalled,
            JSON.stringify({
              clean: marker.clean,
              samePid: marker.pid === process.pid,
              windowCount: BrowserWindow.getAllWindows().length,
              started: Date.now(),
            }),
          );
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 90_000);
        });
      },
      { choiceReceipt, marker, stalled },
    );

    const update = page.getByRole("button", {
      name: `Install and restart Cod ${targetVersion}`,
      exact: true,
    });
    await expect(update).toBeVisible({ timeout: 40_000 });
    await update.click().catch((error) => {
      if (!/closed/.test(String(error))) throw error;
    });
    await expect
      .poll(() => json(choiceReceipt).catch(() => undefined), {
        timeout: 150_000,
      })
      .toMatchObject({
        buttons: expect.arrayContaining(["Stop", "Cancel"]),
        response: expect.any(Number),
        message: "One local agent is active",
      });
    const choice = await json(choiceReceipt);
    expect(choice.buttons[choice.response]).toBe("Stop");
    await expect
      .poll(() => json(stalled).catch(() => undefined), { timeout: 25_000 })
      .toMatchObject({ clean: true, samePid: true, windowCount: 0 });
    const { started } = await json(stalled);
    expect(alive(oldPid)).toBe(true);
    await expect
      .poll(() => alive(providerPid!), { timeout: 5_000 })
      .toBe(false);
    events.push({
      phase: "Stop ended the synthetic provider before outgoing process exit",
    });
    await expect.poll(() => alive(oldPid), { timeout: 48_000 }).toBe(false);
    expect(await exited).toMatchObject({ signal: "SIGKILL" });
    events.push({
      phase: "original process stopped during deterministic post-quit stall",
      elapsedMs: Date.now() - started,
    });

    await expect
      .poll(() => json(path.join(resources, "package.json")), {
        timeout: 55_000,
      })
      .toMatchObject({ version: targetVersion });
    await expect
      .poll(() => json(marker).catch(() => undefined), { timeout: 45_000 })
      .toMatchObject({ clean: false, pid: expect.any(Number) });
    const incoming = await json(marker);
    expect(incoming.pid).not.toBe(oldPid);
    expect(alive(incoming.pid)).toBe(true);
    await expect.poll(() => readDraft().catch(() => undefined)).toBe(draft);
    await expect
      .poll(() => conversation().catch(() => undefined))
      .toMatchObject({
        nativeId: chat.nativeId,
        paneId: chat.paneId,
        provider: "codex",
        status: "failed",
        error: "Turn interrupted by app shutdown; send explicitly to resume.",
      });
    expect(await turnStarts()).toHaveLength(1);
    await expect
      .poll(
        () =>
          access(transaction).then(
            () => true,
            () => false,
          ),
        { timeout: 30_000 },
      )
      .toBe(false);
    events.push({
      phase:
        "incoming release relaunched and restored workspace, native session and draft",
      version: targetVersion,
    });
  } finally {
    const evidence = info.outputPath("installed-update-phases.json");
    await mkdir(path.dirname(evidence), { recursive: true });
    await writeFile(evidence, JSON.stringify({ revision, events }, null, 2));
    if (outgoing?.process().pid && alive(outgoing.process().pid!)) {
      outgoing.process().kill("SIGKILL");
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
