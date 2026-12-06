import { execFile, type ChildProcess } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { _electron as electron, expect, test } from "@playwright/test";
import type { AppState } from "../../src/types";
import { readProtocolRecords } from "./helpers/chat-fixture/protocol-records";

const execute = promisify(execFile);
const application = "/Applications/Cod.app";
const executable = path.join(application, "Contents/MacOS/Cod");
const resources = path.join(application, "Contents/Resources/app");
const version = "0.1.13";

test("the installed release renders its bundled notes and retains the draft across native Quit and relaunch", async ({}, info) => {
  test.setTimeout(180_000);
  expect(process.platform).toBe("darwin");
  expect(process.arch).toBe("arm64");
  expect(process.env.RUNNER_ENVIRONMENT).toBe("github-hosted");
  const scratch = process.env.COD013_SMOKE_SCRATCH;
  const revision = process.env.COD013_REVISION;
  if (!scratch || !/^[a-f0-9]{40}$/.test(revision ?? ""))
    throw new Error("Missing isolated final release inputs");
  const bundledNotes = await readFile(
    path.join(resources, "release-notes.md"),
    "utf8",
  );
  const { build } = JSON.parse(
    await readFile(path.join(resources, "dist/build-info.json"), "utf8"),
  );
  expect(build).toMatchObject({ revision, dirty: false });
  const home = path.join(scratch, "fixture-home");
  const profile = path.join(scratch, "fixture-profile");
  const providerProfile = path.join(scratch, "invented-provider");
  await Promise.all(
    [home, profile, providerProfile].map((directory) =>
      mkdir(directory, { mode: 0o700 }),
    ),
  );
  const recording = path.join(scratch, "native-protocol.jsonl");
  await writeFile(recording, "", { mode: 0o600 });
  await writeFile(
    recording + ".config.json",
    JSON.stringify({
      codex: { managedMessengerTrust: "trusted" },
    }),
    { mode: 0o600 },
  );
  const env = {
    HOME: home,
    PATH: process.env.PATH!,
    COD_DATA_DIR: profile,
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
        await execute(
          executable,
          [path.join(resources, "dist/cli.cjs"), ...args],
          {
            env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
            timeout: 8_000,
          },
        )
      ).stdout,
    ) as T;
  const launch = () =>
    electron.launch({ executablePath: executable, env, chromiumSandbox: true });
  const pids: ChildProcess[] = [];
  const phases: unknown[] = [{ phase: "exact signed package identity", build }];
  const dialogs = path.join(scratch, "quit-decisions.jsonl");
  const settingChoices = async (app: Awaited<ReturnType<typeof launch>>) => {
    await app.evaluate(({ dialog }, evidence) => {
      const current = dialog.showMessageBox.bind(dialog);
      const fs = process.getBuiltinModule(
        "node:fs",
      ) as typeof import("node:fs");
      let attempts = 0;
      dialog.showMessageBox = ((
        ...args: Parameters<typeof dialog.showMessageBox>
      ) => {
        const options = args.at(-1) as import("electron").MessageBoxOptions;
        if (options.title !== "Quit Cod") return current(...args);
        const selected = attempts++ === 0 ? "Cancel" : "Stop";
        const buttons = options.buttons ?? [];
        fs.appendFileSync(
          evidence,
          JSON.stringify({
            buttons,
            selected,
            message: options.message,
          }) + "\n",
        );
        return Promise.resolve({
          response: buttons.indexOf(selected),
          checkboxChecked: false,
        });
      }) as typeof dialog.showMessageBox;
    }, dialogs);
  };
  const readChoices = async (): Promise<unknown[]> =>
    (await readFile(dialogs, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((entry) => JSON.parse(entry));
  const selectQuit = async (app: Awaited<ReturnType<typeof launch>>) =>
    app.evaluate(({ app }) => setTimeout(() => app.quit(), 0)).catch(() => {});
  const waitForExit = async (
    desktop: ChildProcess,
    app: Awaited<ReturnType<typeof launch>>,
  ) => {
    const exited = new Promise((resolve) => desktop.once("exit", resolve));
    await selectQuit(app);
    await Promise.race([
      exited,
      delay(10_000, undefined, { ref: false }).then(() => {
        throw new Error("The installed desktop did not exit");
      }),
    ]);
    expect(desktop.exitCode).toBe(0);
  };
  try {
    await expect(
      access(path.join(profile, "release-notes")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const first = await launch();
    const original = first.process();
    pids.push(original);
    const page = await first.firstWindow();
    await page.locator('body[data-ready="true"]').waitFor();
    expect(
      await first.evaluate(({ app }) => ({
        executable: process.execPath,
        packaged: app.isPackaged,
        version: app.getVersion(),
      })),
    ).toEqual({ executable, packaged: true, version });
    const renderedNotes = page
      .frameLocator('iframe[title="Markdown preview"]')
      .locator("body");
    const firstPhrase = bundledNotes
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/^\s*[-#*]+\s*/, "")
      .split(/\s+/)
      .slice(0, 3)
      .join(" ");
    expect(firstPhrase).toBeTruthy();
    await expect(renderedNotes).toContainText(firstPhrase);
    expect(
      await readFile(
        path.join(profile, "release-notes", `Release Notes ${version}.md`),
        "utf8",
      ),
    ).toBe(bundledNotes);
    await page.screenshot({
      path: info.outputPath("installed-release-notes.png"),
    });
    phases.push({
      phase: "first launch rendered the exact bundled notes",
      pid: original.pid,
    });

    await settingChoices(first);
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
      "Invented packaged quit",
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
    const composer = (owner: typeof page) =>
      owner
        .locator(`[data-pane-id="${chat.paneId}"]`)
        .getByRole("textbox", { name: "Message", exact: true });
    const countPrompts = async () =>
      (await readProtocolRecords(recording)).filter(
        ({ message }) => message?.method === "turn/start",
      ).length;
    await composer(page).fill("Invented packaged quit request [hold]");
    await composer(page).press("Enter");
    await expect.poll(async () => (await inspect())?.status).toBe("working");
    await expect.poll(countPrompts).toBe(1);
    const text = "Keep this independent invented draft";
    await composer(page).fill(text);
    const draft = async () =>
      (await cli<AppState>("state")).workspaces.find(
        ({ id }) => id === workspace,
      )?.chatDrafts?.[chat.paneId]?.text;
    await expect.poll(draft).toBe(text);
    const choice = (selected: string) => ({
      buttons: ["Stop", "Cancel"],
      selected,
      message: "One local agent is active",
    });
    await selectQuit(first);
    await expect.poll(readChoices).toEqual([choice("Cancel")]);
    expect(await inspect()).toMatchObject({
      status: "working",
      nativeId: chat.nativeId,
    });
    expect(await draft()).toBe(text);
    await waitForExit(original, first);
    expect(await readChoices()).toEqual([choice("Cancel"), choice("Stop")]);
    phases.push({
      phase:
        "normal native Quit kept the live chat on Cancel and exited after Stop",
    });

    const reopened = await launch();
    const replacement = reopened.process();
    pids.push(replacement);
    expect(replacement.pid).not.toBe(original.pid);
    const restored = await reopened.firstWindow();
    await restored.locator('body[data-ready="true"]').waitFor();
    await expect(composer(restored)).toHaveValue(text);
    expect(await inspect()).toMatchObject({
      nativeId: chat.nativeId,
      paneId: chat.paneId,
      status: "failed",
    });
    expect(await countPrompts()).toBe(1);
    await waitForExit(replacement, reopened);
    phases.push({
      phase:
        "installed relaunch preserved native ID and separate draft with one turn",
      pid: replacement.pid,
    });
  } finally {
    const evidence = info.outputPath("installed-macos-smoke.json");
    await mkdir(path.dirname(evidence), { recursive: true });
    await writeFile(evidence, JSON.stringify(phases, null, 2));
    console.log(JSON.stringify({ cod013: phases }));
    for (const desktop of pids)
      if (desktop.exitCode === null && desktop.signalCode === null)
        desktop.kill("SIGKILL");
  }
});
