import {
  exploreWindow,
  recordFixturePointer,
  recordWindow,
} from "./helpers/record-window";
import { messengerAnswerPrompt } from "../../src/messenger";
import { messengerGuidance } from "../../plugins/cod/messenger.ts";
import { LocalProviderOwner } from "../../src/providers/local-owner-client";
import { configureClaudeShell } from "./helpers/chat-fixture/claude-shell";
import { accentIcon } from "./helpers/accent-icon";
import { fixturePdf, rendered, openPdfFromTree } from "./helpers/fixture-pdf";
import { checkAgentReviewClose } from "./helpers/review-close";
import {
  openWorkspaceState,
  readWorkspaceState,
  writeWorkspaceState,
} from "../support/workspace-state";
import { writeWorkspaceHostInstallerShims } from "../support/workspace-host-installer";
import {
  followUp,
  followUpReply,
  imageReply,
  loopbackModel,
} from "./helpers/chat-fixture/claude-model";
import { expect, test, type TestInfo } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import {
  execFile,
  execFileSync,
  spawn,
  type ChildProcess,
} from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { once } from "node:events";
import { connect } from "node:net";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import {
  access,
  mkdtemp,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ChatApp,
  messengerChart,
  type Chat,
} from "./helpers/chat-fixture/harness";
import { modifier } from "./helpers/workspace-app";
import { browserTabCommands } from "../../src/command-catalog";
import type {
  AppState,
  BrowserState,
  ConversationState,
  ReviewSummary,
} from "../../src/types";
import { questionAnswers } from "../../src/codex-questions";
import { invokeCommand } from "../../src/command-client";
import { signWorkspaceReview } from "../../src/remote-workspace/review-signature";

// Let Playwright split independent tests across shards. Each display still uses one worker.
test.describe.configure({ mode: "parallel" });

async function readUnpairedWatch(socketPath: string): Promise<AppState> {
  const peer = connect(socketPath);
  peer.setEncoding("utf8");
  peer.once("connect", () => peer.write('{"op":"workspace.watch"}\n'));
  try {
    let input = "";
    for await (const chunk of peer) {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline !== -1) {
        const frame = JSON.parse(input.slice(0, newline));
        expect(frame.type).toBe("state");
        return frame.value;
      }
    }
    throw new Error("Linux workspace did not send state");
  } finally {
    peer.destroy();
  }
}

async function installWorkspaceRelay(
  desktop: ChatApp,
  dropReply?: string,
  discoverySocket?: string,
  hostUpdate?: {
    launcher: string;
    environment: NodeJS.ProcessEnv;
    statusErrorPath?: string;
  },
) {
  const forwarder = path.resolve("tests/e2e/helpers/unix-socket-forward.mjs");
  const options = {
    fixture: forwarder,
    dropReply,
    discoverySocket,
    hostUpdate,
  };
  // Install the same SSH relay before main starts on subsequent launches.
  async function install(
    relay: (_electron: unknown, params: typeof options) => void,
  ) {
    await desktop.app!.evaluate(relay, options);
    if (hostUpdate) return;
    desktop.mainEntry = path.join(desktop.temporary, "relay-main.cjs");
    await writeFile(
      desktop.mainEntry,
      `(${relay.toString()})(null,${JSON.stringify(options)}); require(${JSON.stringify(path.resolve("dist/main.cjs"))});\n`,
    );
  }
  await install(
    (_electron, { fixture, dropReply, discoverySocket, hostUpdate }) => {
      const childProcess = process.getBuiltinModule(
        "node:child_process",
      ) as typeof import("node:child_process");
      const original = childProcess.spawn;
      if (discoverySocket) {
        const { promisify } = process.getBuiltinModule(
          "node:util",
        ) as typeof import("node:util");
        const exec = promisify(childProcess.execFile);
        const discoveryFailures = new Map([
          [
            "denied-linux",
            "invented-user@fixture.internal: Permission denied (publickey).",
          ],
          [
            "unknown-linux",
            "ssh: Could not resolve hostname fixture.internal: Name or service not known",
          ],
          ["unverified-linux", "Host key verification failed."],
        ]);
        // Bind the callable so the original immutable promisifier stays intact.
        childProcess.execFile = new Proxy(childProcess.execFile.bind(null), {
          get(target, property, receiver) {
            if (property !== promisify.custom)
              return Reflect.get(target, property, receiver);
            return (
              command: string,
              args: string[],
              options: import("node:child_process").ExecFileOptions,
            ) => {
              if (command !== "/usr/bin/ssh")
                return exec(command, args, options);
              const host = args.at(-2);
              const remoteCommand = args.at(-1) ?? "";
              if (hostUpdate && host === "invented-linux") {
                const accepted =
                  /^exec "\$HOME\/\.local\/bin\/cod-workspace-host" (endpoint|status|activate [a-f0-9]{64})$/.exec(
                    remoteCommand,
                  );
                if (!accepted)
                  throw new Error("Unexpected Linux host management command");
                const fs = process.getBuiltinModule(
                  "node:fs",
                ) as typeof import("node:fs");
                if (
                  accepted[1] === "status" &&
                  hostUpdate.statusErrorPath &&
                  fs.existsSync(hostUpdate.statusErrorPath)
                )
                  return Promise.reject({
                    code: 255,
                    stderr:
                      "ssh: connect to host invented-network port 22: Connection refused",
                  });
                return exec(hostUpdate.launcher, accepted[1].split(" "), {
                  ...options,
                  env: hostUpdate.environment,
                });
              }
              const checkedArguments =
                args.at(-1) ===
                  'exec "$HOME/.local/bin/cod-workspace-host" endpoint' &&
                [
                  "BatchMode=yes",
                  "StrictHostKeyChecking=yes",
                  "ForwardAgent=no",
                  "ForwardX11=no",
                  "ClearAllForwardings=yes",
                  "PermitLocalCommand=no",
                ].every((option) => args.includes(option)) &&
                options.maxBuffer === 4_096 &&
                options.timeout === 12_000 &&
                options.signal instanceof AbortSignal;
              const failure = discoveryFailures.get(host ?? "");
              const fixture = !checkedArguments
                ? 'process.stderr.write("Unexpected discovery invocation"); process.exitCode = 2'
                : failure
                  ? `process.stderr.write(${JSON.stringify(failure)}); process.exitCode = 255`
                  : host === "missing-linux"
                    ? "process.exitCode = 127"
                    : host === "invalid-linux"
                      ? 'process.stdout.write(JSON.stringify({ socketPath: "/invalid:forward" }))'
                      : host === "waiting-linux"
                        ? "setTimeout(() => {}, 10_000)"
                        : `process.stdout.write(${JSON.stringify(JSON.stringify({ socketPath: discoverySocket }))})`;
              return exec(process.execPath, ["-e", fixture], {
                ...options,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
              });
            };
          },
        });
      }
      let pid = 0;
      childProcess.spawn = ((
        command: string,
        args: string[],
        options: import("node:child_process").SpawnOptions,
      ) => {
        if (
          command !== "/usr/bin/ssh" ||
          !["invented-linux", "replacement-linux"].includes(args.at(-1) ?? "")
        ) {
          return original(command, args, options);
        }
        const forward = args[args.indexOf("-L") + 1];
        const relay = original(
          process.execPath,
          // A Node warning from the relay's TypeScript import would be
          // classified as an SSH diagnostic when simulating a broken link.
          [
            "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
            fixture,
            forward,
            dropReply || "",
          ],
          {
            ...options,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          },
        );
        pid = relay.pid!;
        return relay;
      }) as typeof original;
      process.removeAllListeners("cod-test-stop-forward");
      process.on(
        "cod-test-stop-forward",
        () => pid && process.kill(pid, "SIGTERM"),
      );
    },
  );
}

const hostDialog = /^(Add|Manage) Linux host$/;
async function openHostDialog(desktop: ChatApp) {
  await desktop.page.keyboard.press(`${modifier}+Shift+P`);
  const palette = desktop.page.getByRole("dialog", { name: "Command palette" });
  await palette.getByRole("textbox").fill("Linux host");
  await palette.getByRole("button", { name: hostDialog }).click();
}

async function openHostedWorkspace(desktop: ChatApp, id: string) {
  const overview = await desktop.overview();
  const row = overview.locator(
    `button.overview-item[data-navigation-key="workspace:${id}"]`,
  );
  // An offline row can already be visible while the connection is in flight.
  await expect(row.locator(".overview-host")).toHaveText(
    /\((?:invented|replacement)-linux\)/,
  );
  const title = (await row.locator(".overview-label").textContent())!;
  await row.click();
  await expect(overview).toBeHidden();
  // Closing Overview starts the asynchronous switch. Let it finish before changing tabs.
  await expect(
    desktop.page.getByRole("button", { name: "Overview", exact: true }),
  ).toHaveText(title);
}

async function connectAndOpenWorkspace(
  desktop: ChatApp,
  socket: string | undefined,
  key?: string,
  workspace?: string,
) {
  const active = () =>
    desktop.page.evaluate(
      async () =>
        ((await window.cod.invoke({ op: "state" })) as AppState)
          .activeWorkspaceId,
    );
  const previous = await active();
  await openHostDialog(desktop);
  const connect = desktop.page.getByRole("dialog", {
    name: hostDialog,
  });
  await expect(
    connect.getByRole("textbox", { name: "SSH host alias" }),
  ).toBeFocused();
  await connect
    .getByRole("textbox", { name: "SSH host alias" })
    .fill("invented-linux");
  if (socket || key)
    await connect.getByText("Connection options", { exact: true }).click();
  if (socket)
    await connect
      .getByRole("textbox", { name: "Linux socket path (optional)" })
      .fill(socket);
  if (key)
    await connect
      .getByRole("textbox", {
        name: "SSH public key for private review (optional)",
      })
      .fill(key);
  await connect.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(connect).not.toBeVisible();
  const overview = desktop.page.getByRole("dialog", {
    name: "Overview",
    exact: true,
  });
  await expect(overview.getByRole("combobox")).toBeFocused();
  expect(await active()).toBe(previous);
  // Only test setup opts into opening the fixture host’s active workspace.
  const id =
    workspace ??
    ((await invokeCommand(socket!, { op: "state" })) as AppState)
      .activeWorkspaceId;
  if (id && id !== previous) await openHostedWorkspace(desktop, id);
  else await desktop.page.keyboard.press("Escape");
}

for (const paired of [false, true]) {
  test(`Interrupted Save checks the open file before retrying (${paired ? "paired Linux" : "local"})`, async () => {
    test.skip(
      paired && process.platform !== "linux",
      "The workspace host requires Linux",
    );
    const desktop = new ChatApp(),
      owner = paired ? new ChatApp() : desktop;
    await desktop.prepare();
    const relay = path.join(desktop.temporary, "drop-save");
    let host: ChildProcess | undefined;
    try {
      await desktop.start();
      if (paired) {
        await owner.prepare();
        owner.socket = path.join(owner.data, "cod.sock");
        owner.environment.COD_SOCKET_PATH = owner.socket;
        host = spawn(
          process.execPath,
          ["dist/workspace-host.cjs", owner.data],
          { env: owner.environment, stdio: "ignore" },
        );
        await expect
          .poll(async () => (await owner.raw("capabilities")).code)
          .toBe(0);
        const key = path.join(desktop.temporary, "invented-save-key");
        execFileSync("/usr/bin/ssh-keygen", [
          "-q",
          "-N",
          "",
          "-t",
          "ed25519",
          "-f",
          key,
        ]);
        await writeFile(
          path.join(owner.data, "desktop-signers"),
          'cod-desktop namespaces="cod-review" ' +
            (await readFile(key + ".pub", "utf8")),
          { mode: 0o600 },
        );
      }
      const { id: workspace } = await owner.cli<{ id: string }>(
        "workspace",
        "create",
        "--name",
        "Save recovery",
        "--focus",
        "true",
      );
      await owner.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        owner.folders[0],
      );
      const { paneId } = await owner.cli<{ paneId: string }>(
        "file",
        "open",
        "--workspace",
        workspace,
        "--path",
        owner.file,
      );
      expect(
        await owner.cli(
          "file",
          "save",
          "--workspace",
          workspace,
          "--pane-id",
          paneId,
          "--expected-content",
          await readFile(owner.file, "utf8"),
          "--content",
          "Saved from CLI",
        ),
      ).toEqual({ saved: true, conflict: false });
      if (paired) {
        await installWorkspaceRelay(desktop, relay);
        await connectAndOpenWorkspace(
          desktop,
          owner.socket,
          path.join(desktop.temporary, "invented-save-key.pub"),
        );
      }
      const pane = desktop.pane(paneId),
        editor = pane.getByRole("textbox", { name: "File contents" });
      const disk = () => readFile(owner.file, "utf8");
      await expect(editor).toHaveValue("Saved from CLI");
      await desktop.app!.evaluate(({ ipcMain }) => {
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        ipcMain.removeHandler("cod:invoke");
        const attempts = ((globalThis as any).saves = [] as string[]);
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (request.op !== "file.save") return original(event, request);
          attempts.push(request.content);
          if (attempts.length === 1 || attempts.length === 5)
            throw new Error("Interrupted before writing");
          if (request.content === "Lost reply") await original(event, request);
          else if (
            request.content !== "Independent" &&
            request.content !== "Removed"
          )
            return original(event, request);
          await new Promise((resolve) => ipcMain.once("release-save", resolve));
          throw new Error("Interrupted Save");
        });
      });
      const saves = () =>
        desktop.app!.evaluate(() => (globalThis as any).saves as string[]);
      const release = () =>
        desktop.app!.evaluate(({ ipcMain }) => ipcMain.emit("release-save"));
      const save = () => editor.press(`${modifier}+s`);
      const tab = desktop.page.locator(`[data-tab-id="${paneId}"]`);
      await editor.fill("Interrupted");
      await save();
      await expect.poll(disk).toBe("Interrupted");
      await expect.poll(saves).toEqual(["Interrupted", "Interrupted"]);
      // The rename can finish before the desktop receives its acknowledgment.
      await expect(tab).toHaveAttribute("data-modified", "false");
      await editor.fill("Lost reply");
      await save();
      await expect.poll(disk).toBe("Lost reply");
      await editor.press("End");
      await editor.press("x");
      await editor.press("Shift+ArrowLeft");
      await release();
      await expect(desktop.page.locator("#status")).toContainText(
        "newer edits remain unsaved",
      );
      await expect(editor).toBeFocused();
      await expect(editor).toHaveValue("Lost replyx");
      await expect(editor).toHaveJSProperty("selectionStart", 10);
      await expect(editor).toHaveJSProperty("selectionEnd", 11);
      await expect(pane).not.toContainText("changed on disk");
      expect(await saves()).toHaveLength(3);
      if (paired) await writeFile(relay, "file.save");
      await save();
      await expect.poll(disk).toBe("Lost replyx");
      await expect(tab).toHaveAttribute("data-modified", "false");
      await expect(desktop.page.locator("#status")).toBeEmpty();
      await desktop.page.keyboard.press("End");
      await desktop.page.keyboard.press("y");
      await save();
      await expect.poll(disk).toBe("Lost replyxy");
      await expect(tab).toHaveAttribute("data-modified", "false");
      await editor.fill("Independent");
      await save();
      await expect.poll(saves).toHaveLength(7);
      await writeFile(owner.file, "Other edit");
      await release();
      await expect(pane).toContainText("changed on disk");
      expect(await disk()).toBe("Other edit");
      await expect(editor).toHaveValue("Independent");
      await editor.fill("Removed");
      await save();
      await expect.poll(saves).toHaveLength(8);
      await unlink(owner.file);
      await release();
      await expect(pane).toContainText("missing or unreadable");
      await expect(editor).toHaveValue("Removed");
      await expect(disk()).rejects.toThrow();
      expect(await saves()).toHaveLength(8);
    } finally {
      if (host && host.exitCode === null && !host.signalCode) {
        const exited = once(host, "exit");
        host.kill("SIGTERM");
        await exited;
      }
      await desktop.cleanup();
      if (paired) await owner.cleanup();
    }
  });
}

test("Paired Linux folder picker and Save As preserve the draft through cancel, conflict and disconnect", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp(),
    linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const home = path.join(linux.temporary, "Invented home");
  await mkdir(home);
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: { ...linux.environment, HOME: home },
      stdio: "ignore",
    },
  );
  const exited = once(host, "exit");
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const { id: workspace } = await linux.cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Invented chooser workspace",
      "--focus",
      "true",
    );
    const key = path.join(desktop.temporary, "invented-chooser-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await desktop.start();
    await installWorkspaceRelay(desktop);
    const page = desktop.page;
    await connectAndOpenWorkspace(desktop, linux.socket);
    await expect(
      page.evaluate(
        (workspace) => window.cod.invoke({ op: "file.browse", workspace }),
        workspace,
      ),
    ).rejects.toThrow("Pair this desktop to browse files");
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect(
      invokeCommand(linux.socket, { op: "file.browse", workspace }),
    ).rejects.toThrow("Use the file picker");
    await expect(
      invokeCommand(desktop.socket, { op: "file.browse", workspace }),
    ).rejects.toThrow("Use the chat or review");
    const add = page.getByRole("dialog", { name: "Add folder to workspace" });
    const folder = add.getByRole("textbox", { name: "Folder" });
    await desktop.command("Add folder");
    await expect(folder).toHaveValue(home);
    await folder.fill(path.join(home, "missing"));
    await folder.press("Enter");
    await expect(add.getByRole("alert")).toContainText("ENOENT");
    await folder.fill(linux.folders[1]);
    await folder.press("Enter");
    await expect(add.getByRole("button", { name: ".git" })).toBeVisible();
    await folder.press("Escape");
    await expect(add).not.toBeVisible();
    expect((await linux.workspace(workspace)).folders).toEqual([]);
    await desktop.command("Add folder");
    await expect(folder).toHaveValue(home);
    await add.getByRole("button", { name: "New folder" }).click();
    const sub = page.getByRole("textbox", { name: "Folder name" });
    await sub.fill("../outside");
    await sub.press("Enter");
    await expect(
      page.getByRole("alert").filter({ hasText: "without a folder path" }),
    ).toBeVisible();
    await sub.fill("Example project");
    await sub.press("Enter");
    const root = path.join(home, "Example project");
    await expect(folder).toHaveValue(root);
    await add.getByRole("button", { name: "Up", exact: true }).click();
    await expect(folder).toHaveValue(home);
    await folder.press("ArrowDown");
    await add.screenshot({ path: info.outputPath("folder-picker.png") });
    await folder.press("Enter");
    await expect(folder).toHaveValue(root);
    await folder.press("Enter");
    await expect(add).not.toBeVisible();
    await expect
      .poll(async () => (await linux.workspace(workspace)).folders)
      .toEqual([root]);
    const file = path.join(root, "example.txt");
    await writeFile(file, "Existing text");
    await desktop.command("New file");
    const editor = page.getByRole("textbox", {
      name: "File contents",
      exact: true,
    });
    await expect(editor).toBeFocused();
    const text = "Invented draft";
    await editor.fill(text);
    const save = page.getByRole("dialog", { name: "Save file" });
    const name = save.getByRole("textbox", { name: "File name" });
    const replace = page.getByRole("dialog", { name: "Replace file?" });
    await editor.press(`${modifier}+s`);
    await expect(name).toHaveValue("Untitled 1");
    await save.screenshot({ path: info.outputPath("save-picker.png") });
    // Escape returns focus before the next frame dispatches the close event.
    const dismissed = await save.elementHandle();
    await dismissed!.evaluate((dialog) =>
      dialog.addEventListener(
        "close",
        (event) => event.stopImmediatePropagation(),
        { capture: true, once: true },
      ),
    );
    await name.press("Escape");
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue(text);
    await editor.press(`${modifier}+s`);
    await expect(name).toBeFocused();
    await dismissed!.evaluate((dialog) =>
      dialog.dispatchEvent(new Event("close")),
    );
    await save.getByRole("button", { name: "example.txt" }).click();
    await name.press("Enter");
    await expect(replace.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(replace).not.toBeVisible();
    expect(await readFile(file, "utf8")).toBe("Existing text");
    await name.press("Enter");
    await expect(replace).toBeVisible();
    await writeFile(file, "External edit");
    await replace.getByRole("button", { name: "Replace", exact: true }).click();
    await expect(replace).toBeHidden();
    expect(await readFile(file, "utf8")).toBe("External edit");
    await expect(editor).toHaveValue(text);
    const conflict = page
      .getByRole("status")
      .filter({ hasText: "The destination changed" });
    await expect(conflict).toBeVisible();
    await expect(page.locator("#status")).not.toContainText(
      /destination changed/i,
    );
    await editor.evaluate((element) => {
      element.addEventListener(
        "cod:file-ready",
        () => element.setAttribute("data-refreshed", "yes"),
        { once: true },
      );
    });
    const revised = "My revised draft";
    await editor.fill(revised);
    await expect(editor).toHaveAttribute("data-refreshed", "yes");
    expect(await readFile(file, "utf8")).toBe("External edit");
    await expect(editor).toHaveValue(revised);
    await expect(conflict).toBeVisible();
    await page.screenshot({ path: info.outputPath("save-conflict.png") });
    await editor.press(`${modifier}+s`);
    await expect(name).toHaveValue("Untitled 1");
    await name.fill("example.txt");
    await name.press("Enter");
    await replace.getByRole("button", { name: "Replace", exact: true }).click();
    await expect.poll(() => readFile(file, "utf8")).toBe(revised);
    await expect(conflict).toBeHidden();
    await expect(editor).toHaveValue(revised);
    await expect
      .poll(async () =>
        (await linux.workspace(workspace)).panes.some(
          (pane) => pane.kind === "document" && pane.filePath === file,
        ),
      )
      .toBe(true);
    await desktop.command("New file");
    const second = page
      .getByRole("tabpanel", { name: "Untitled 2" })
      .getByRole("textbox", { name: "File contents" });
    await expect(second).toBeFocused();
    await second.fill("New text");
    await second.press(`${modifier}+s`);
    await expect(name).toHaveValue("Untitled 2");
    await name.fill("New example.txt");
    await name.press("Enter");
    await expect
      .poll(() =>
        readFile(path.join(root, "New example.txt"), "utf8").catch(() => ""),
      )
      .toBe("New text");
    await expect(
      page.getByRole("tabpanel", { name: "New example.txt" }),
    ).toBeVisible();
    await desktop.command("New file");
    const third = page
      .getByRole("tabpanel", { name: "Untitled 3" })
      .getByRole("textbox", { name: "File contents" });
    await expect(third).toBeFocused();
    await third.fill("Keep me");
    await third.press(`${modifier}+s`);
    await expect(name).toHaveValue("Untitled 3");
    await name.fill("offline.txt");
    host.kill("SIGTERM");
    await exited;
    await name.press("Enter");
    await expect(save.getByRole("alert")).toBeVisible();
    await name.press("Escape");
    await expect(third).toHaveValue("Keep me");
    await expect(access(path.join(root, "offline.txt"))).rejects.toThrow();
  } finally {
    if (host.exitCode === null && !host.signalCode) host.kill("SIGTERM");
    await exited;
    await Promise.all([desktop.cleanup(), linux.cleanup()]);
  }
});

async function beforeNextWorkspaceSnapshot(
  relayControl: string,
  action: () => Promise<void>,
): Promise<void> {
  const marker = relayControl + ".hold-state";
  await writeFile(marker, "");
  try {
    await action();
  } finally {
    await unlink(marker);
  }
}

async function checkWorkspacePreviews(
  desktop: ChatApp,
  owner: ChatApp,
  workspace: string,
  origin: { id: string; paneId: string },
) {
  const visual = path.join(owner.folders[0], "interactive card.html");
  const report = path.join(owner.folders[0], "linked report.htm");
  const pdf = path.join(owner.folders[0], "printed report.pdf");
  for (const file of [visual, report])
    await writeFile(
      file,
      '<button onclick="this.textContent=&quot;Updated&quot;">Update</button>',
    );
  await writeFile(pdf, fixturePdf(9 * 1024 * 1024));
  const prompt = "[messenger-media-fixture] Open previews";
  await owner.configureManagedCodex({
    messengerMedia: {
      [prompt]: {
        text: `Open\n\nvisualize${JSON.stringify({ path: visual })}\n\n[HTML example](<${report}>)\n\n[PDF example](<${pdf}>)`,
        final: true,
      },
    },
  });
  await owner.send(origin.id, prompt);
  await desktop.page.evaluate(
    (id) => window.cod.invoke({ op: "conversation.show", id }),
    origin.id,
  );
  const message = desktop
    .pane(origin.paneId)
    .locator(".chat-message.assistant")
    .last();
  for (const [action, file] of [
    [
      message.getByRole("button", { name: "Open visualization", exact: true }),
      visual,
    ],
    [message.getByRole("link", { name: "HTML example" }), report],
  ] as const) {
    await action.focus();
    await desktop.page.keyboard.press("Enter");
    const content = () =>
      desktop
        .app!.context()
        .pages()
        .find((page) =>
          page.url().endsWith("/" + encodeURIComponent(path.basename(file))),
        );
    await expect.poll(() => !!content()).toBe(true);
    await content()!.getByRole("button", { name: "Update" }).click();
    await expect(
      content()!.getByRole("button", { name: "Updated" }),
    ).toBeVisible();
    await expect(desktop.pane(origin.paneId)).toBeVisible();
  }
  await message.getByRole("link", { name: "PDF example" }).click();
  const address = desktop.page.locator('input[aria-label="Address"]:visible');
  await expect(address).toHaveValue(/printed%20report\.pdf$/);
  await expect(desktop.pane(origin.paneId)).toBeVisible();
  const pdfTab = desktop.page.getByRole("tab", {
    name: "printed report.pdf",
    exact: true,
  });
  const state = async () =>
    (await desktop.page.evaluate(() =>
      window.cod.invoke({ op: "state" }),
    )) as AppState;
  const checkAndClose = async () => {
    await expect(pdfTab).toHaveAttribute("aria-selected", "true");
    const tab = (await state()).browsers.find((b) =>
      b.url.endsWith("/printed%20report.pdf"),
    )!;
    await rendered(desktop, tab.id);
    await desktop.page
      .getByRole("button", { name: "Close printed report.pdf", exact: true })
      .click();
    await expect(pdfTab).toHaveCount(0);
  };
  await checkAndClose();
  await openPdfFromTree(desktop, pdf);
  await checkAndClose();
  const opened = await owner.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    pdf,
  );
  await pdfTab.click();
  await expect(desktop.pane(opened.paneId)).toBeVisible();
  const tab = (await state()).browsers.find((b) => b.paneId === opened.paneId)!;
  await rendered(desktop, tab.id);
  return tab;
}

test("Local workspace opens interactive chat previews and PDF files", async () => {
  const desktop = new ChatApp();
  try {
    await desktop.prepare();
    await desktop.startManagedCodex();
    const workspace = await desktop.create("Local previews");
    await desktop.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      desktop.folders[0],
    );
    const origin = await desktop.newChat(workspace, "codex");
    await checkWorkspacePreviews(desktop, desktop, workspace, origin);
  } finally {
    await desktop.cleanup();
  }
});

test("Paired installed host opens an ordinary confined HTML artifact", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  const shim = await writeWorkspaceHostInstallerShims(linux.temporary);
  const pidFile = path.join(linux.temporary, "pid");
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: shim + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    CODEX_HOME: path.join(linux.temporary, "invented-codex-profile"),
    CLAUDE_CONFIG_DIR: path.join(linux.temporary, "invented-claude-profile"),
    COD_CLAUDE_EXECUTABLE: path.join(linux.temporary, "invented-no-claude"),
  });
  try {
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      env: linux.environment,
      timeout: 15_000,
      stdio: "pipe",
    });
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const report = path.join(linux.folders[0], "reports/index.html");
    const asset = path.join(linux.folders[0], "reports/assets/theme.css");
    const outside = path.join(linux.temporary, "invented-outside.html");
    const redirected = path.join(
      linux.folders[0],
      "reports/assets/redirected.html",
    );
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l2cAAAAASUVORK5CYII=",
      "base64",
    );
    const outsideImage = path.join(linux.temporary, "invented-outside.png");
    await mkdir(path.dirname(asset), { recursive: true });
    await writeFile(
      report,
      '<!doctype html><link rel="stylesheet" href="assets/theme.css"><h1>Invented host report</h1><img alt="Fixture pixel" src="assets/figure.png"><output></output><script src="assets/report.js"></script>',
    );
    await writeFile(asset, "h1 {color: rgb(20, 40, 60)}");
    await writeFile(
      path.join(path.dirname(asset), "report.js"),
      "document.querySelector('output').textContent = 'Invented script loaded';",
    );
    await writeFile(outside, "<h1>Invented sibling, outside workspace</h1>");
    await symlink(outside, redirected);
    await writeFile(path.join(path.dirname(asset), "figure.png"), png);
    await writeFile(outsideImage, png);
    await symlink(
      outsideImage,
      path.join(path.dirname(asset), "redirected.png"),
    );
    const { id: workspace } = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented artifact host",
      "--focus",
      "true",
      "--folders",
      JSON.stringify(linux.folders),
    );
    await prepareHostedCodex(linux);
    await installHostedCodex(linux);
    const origin = await linux.newChat(workspace, "codex");
    await desktop.start();
    const local = await desktop.create("Invented local workspace");
    await installWorkspaceRelay(desktop);
    const resolve = (reference: string) =>
      desktop.page.evaluate(
        ({ workspace, report, reference }) =>
          window.cod.invoke({
            op: "file.resolve",
            workspace,
            document: report,
            path: reference,
            workspaceOnly: true,
          }),
        { workspace, report, reference },
      );
    const browserOpen = (file = report) =>
      linux.raw(
        "browser",
        "open",
        "--workspace",
        workspace,
        "--url",
        pathToFileURL(file).href,
      );
    const readImage = (reference: string) =>
      desktop.page.evaluate(
        ({ workspace, report, reference }) =>
          window.cod.invoke({
            op: "file.image",
            workspace,
            document: report,
            path: reference,
          }),
        { workspace, report, reference },
      );
    const openForm = (file = report) =>
      linux.raw(
        "page",
        "open",
        "--workspace",
        workspace,
        "--conversation",
        origin.id,
        "--path",
        file,
      );
    await connectAndOpenWorkspace(desktop, linux.socket);
    expect(await resolve("assets/theme.css")).toEqual({
      candidates: [{ path: asset }],
    });
    expect(await resolve(path.relative(path.dirname(report), outside))).toEqual(
      { candidates: [] },
    );
    expect(await resolve("assets/redirected.html")).toEqual({ candidates: [] });
    expect(await readImage("assets/figure.png")).toMatchObject({
      mimeType: "image/png",
      data: png.toString("base64"),
    });
    await expect(
      readImage(path.relative(path.dirname(report), outsideImage)),
    ).rejects.toThrow("limited to workspace folders");
    await expect(readImage("assets/redirected.png")).rejects.toThrow(
      "limited to workspace folders",
    );
    expect((await browserOpen()).stderr).toContain("Pair this Linux workspace");
    await expect(
      invokeCommand(linux.socket, {
        op: "workspace-host.artifact-read",
        workspace,
        entry: report,
        reference: "assets/theme.css",
      }),
    ).rejects.toThrow();
    expect((await openForm()).stderr).toContain("Pair this Linux workspace");
    const key = path.join(desktop.temporary, "invented-artifact-pairing");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect
      .poll(
        async () =>
          (
            (await desktop.page.evaluate(() =>
              window.cod.invoke({ op: "state" }),
            )) as AppState
          ).remoteWorkspace?.reviewAccess,
      )
      .toBe(true);
    const pdf = path.join(linux.folders[0], "ordinary.pdf");
    await writeFile(pdf, fixturePdf());
    expect((await openForm(pdf)).stderr).toContain("HTML artifact");
    const outsidePdf = path.join(linux.temporary, "outside.pdf");
    await writeFile(outsidePdf, fixturePdf());
    expect((await browserOpen(outsidePdf)).stderr).toContain(
      "inside the workspace folders",
    );
    expect((await browserOpen(outside)).stderr).toContain(
      "inside the workspace folders",
    );
    expect((await browserOpen(redirected)).stderr).toContain(
      "inside the workspace folders",
    );
    await desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      local,
    );
    const opened = await browserOpen();
    expect(opened.code, opened.stderr).toBe(0);
    const tab = JSON.parse(opened.stdout) as { id: string; paneId: string };
    const state = () =>
      desktop.page.evaluate(() =>
        window.cod.invoke({ op: "state" }),
      ) as Promise<AppState>;
    expect((await state()).activeWorkspaceId).toBe(local);
    const reused = JSON.parse((await browserOpen()).stdout);
    expect(reused).toEqual({ ...tab, reused: true });
    await desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      workspace,
    );
    await desktop.page
      .getByRole("tab", { name: "index.html", exact: true })
      .click();
    await expect(desktop.pane(tab.paneId)).toBeVisible();
    const artifact = () =>
      desktop
        .app!.context()
        .pages()
        .find((page) => page.url().startsWith("cod-artifact://"));
    await expect.poll(() => !!artifact()).toBe(true);
    const page = artifact()!;
    await expect(
      page.getByRole("heading", { name: "Invented host report" }),
    ).toHaveCSS("color", "rgb(20, 40, 60)");
    await expect(page.locator("output")).toHaveText("Invented script loaded");
    await expect
      .poll(() =>
        page
          .getByRole("img", { name: "Fixture pixel" })
          .evaluate((image: HTMLImageElement) => image.naturalWidth),
      )
      .toBe(1);
    expect(
      await page.evaluate(() => ({
        bridge: typeof (window as any).codPage,
        native: typeof (window as any).require,
        application: typeof window.cod,
      })),
    ).toEqual({
      bridge: "undefined",
      native: "undefined",
      application: "undefined",
    });
    for (const reference of [
      "assets/redirected.png",
      "../../invented-outside.png",
      "assets/%252e%252e/invented-outside.png",
    ])
      expect(
        await page.evaluate(
          async (reference) => (await fetch(reference)).status,
          reference,
        ),
      ).toBe(404);
    await desktop.page.evaluate(
      ({ workspace, id }) =>
        window.cod.invoke({ op: "pane.close", workspace, id }),
      { workspace, id: tab.paneId },
    );
    await expect(desktop.pane(tab.paneId)).not.toBeVisible();
    await expect.poll(() => !!artifact()).toBe(false);
    await desktop.page.evaluate(
      (workspace) => window.cod.invoke({ op: "pane.reopen", workspace }),
      workspace,
    );
    await expect(desktop.pane(tab.paneId)).toBeVisible();
    await expect.poll(() => !!artifact()).toBe(true);
    await expect(artifact()!.locator("output")).toHaveText(
      "Invented script loaded",
    );
    await desktop.stop();
    await desktop.start();
    const dropReply = path.join(desktop.temporary, "interrupt-pdf");
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect(desktop.pane(tab.paneId)).toBeVisible();
    await expect.poll(() => !!artifact()).toBe(true);
    await expect(artifact()!.locator("output")).toHaveText(
      "Invented script loaded",
    );
    expect(
      await artifact()!.evaluate(() => typeof (window as any).codPage),
    ).toBe("undefined");
    await desktop.page.screenshot({
      path: info.outputPath("host-artifact-browser.png"),
    });
    await artifact()!.screenshot({
      path: info.outputPath("host-artifact-content.png"),
    });
    expect(await linux.prompts()).toHaveLength(0);
    const largePdf = await checkWorkspacePreviews(
      desktop,
      linux,
      workspace,
      origin,
    );
    // Drop a reply after the first chunk, then retry in the same tab.
    await writeFile(dropReply, "workspace-host.artifact-read:continue");
    const reload = desktop
      .pane(largePdf.paneId)
      .getByRole("button", { name: "Reload", exact: true });
    await reload.click();
    await expect
      .poll(async () => (await state()).remoteWorkspace?.connected)
      .toBe(false);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect
      .poll(async () => (await state()).remoteWorkspace?.reviewAccess)
      .toBe(true);
    await reload.click();
    await rendered(desktop, largePdf.id);
  } finally {
    await desktop.cleanup();
    const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
    if (pid > 1) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await expect
        .poll(async () => !!(await stat(linux.socket).catch(() => undefined)))
        .toBe(false);
    }
    await linux.cleanup();
  }
});

test("An installed Linux workspace starts and resumes Claude Code from the desktop", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(110_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  const recovery = "Continue with the repaired host login";
  const marker = "invented-approval-marker";
  const stoppedMarker = "invented-stopped-marker";
  const first = "Write the approved fixture marker";
  const stopped = "Offer the stopped fixture marker";
  const model = await loopbackModel(
    "Bearer invented-host-token",
    new Map([[stopped, stoppedMarker]]),
    undefined,
    {
      trigger: first,
      tools: [
        {
          name: "Bash",
          input: {
            command: `test -z "$ANTHROPIC_AUTH_TOKEN" && printf invented > ${marker}`,
            description:
              "Check credential isolation and write an invented marker",
          },
        },
      ],
    },
    new Map([
      [
        "Send the conclusion for the latest user message with send_message(final=true).",
        { text: imageReply, final: true },
      ],
      [recovery, { text: "The host recovered.", final: true }],
      [followUp, { text: followUpReply, final: true }],
    ]),
  );
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  const installerShim = await writeWorkspaceHostInstallerShims(linux.temporary);
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  const executable = path.resolve(
    "node_modules",
    "@anthropic-ai",
    `claude-agent-sdk-linux-${process.arch}`,
    "claude",
  );
  await access(executable);
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: installerShim + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    COD_CLAUDE_EXECUTABLE: path.join(
      linux.temporary,
      "invented-missing-claude",
    ),
    CLAUDE_CONFIG_DIR: path.join(linux.temporary, "fixture-native-history"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_RETRIES: "0",
  });
  for (const name of [
    "CLAUDECODE",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_API_KEY",
    "COD_CLAUDE_ARGS",
  ])
    delete linux.environment[name];
  await configureClaudeShell(linux, model.endpoint, "invented-host-token");
  desktop.environment.COD_CLAUDE_EXECUTABLE = path.join(
    desktop.temporary,
    "invented-missing-desktop-claude",
  );
  const launcher = path.join(linux.temporary, ".local/bin/cod-workspace-host");
  const pidFile = path.join(linux.temporary, "pid");
  let host: ChildProcess | undefined;
  const stop = async () => {
    const installedPid = Number(
      await readFile(pidFile, "utf8").catch(() => ""),
    );
    if (installedPid > 1) {
      try {
        process.kill(installedPid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await expect
        .poll(async () => !!(await stat(linux.socket).catch(() => undefined)))
        .toBe(false);
      await unlink(pidFile);
    }
    const owned = host;
    if (owned && owned.exitCode === null && owned.signalCode === null) {
      const exited = once(owned, "exit");
      owned.kill("SIGTERM");
      await exited;
    }
  };
  const button = (name: string) =>
    desktop.page.getByRole("button", { name, exact: true });
  const composer = () =>
    desktop.page.getByRole("textbox", { name: "Message", exact: true });
  const transcript = () => desktop.page.locator(".transcript");
  const ready = () =>
    expect.poll(async () => (await linux.raw("capabilities")).code).toBe(0);
  const send = async (text: string) => {
    await composer().fill(text);
    await composer().press(`${modifier}+Enter`);
  };
  const hostStatus = () =>
    desktop.page.getByRole("status", { name: "Conversation status" });
  const waitForClaudeHost = async () => {
    await expect
      .poll(() =>
        desktop.page.evaluate(
          async () =>
            ((await window.cod.invoke({ op: "state" })) as AppState)
              .remoteWorkspace?.providers.claude,
        ),
      )
      .toBe("ready");
    await expect(button("Overview")).toHaveText(
      "Invented Claude workspace (invented-linux)",
    );
  };

  try {
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      env: linux.environment,
      timeout: 15_000,
      stdio: "pipe",
    });
    const destination = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented Claude workspace",
      "--focus",
      "true",
      "--folders",
      JSON.stringify(linux.folders),
    );
    await desktop.start();
    const relayControl = path.join(desktop.temporary, "claude-relay-control");
    await installWorkspaceRelay(desktop, relayControl);
    await connectAndOpenWorkspace(desktop, linux.socket);
    await desktop.command("New chat");
    await button("Provider").click();
    await expect(button("Claude Code")).toBeDisabled();
    await expect(button("Claude Code")).toHaveAttribute(
      "title",
      /invented-linux.*needs an executable/,
    );
    await desktop.page.screenshot({
      path: info.outputPath("claude-linux-missing.png"),
    });
    await desktop.page.keyboard.press("Escape");

    await stop();
    linux.environment.COD_CLAUDE_EXECUTABLE = executable;
    const startInstalled = () => {
      host = spawn(launcher, ["serve"], {
        env: linux.environment,
        stdio: "ignore",
      });
    };
    startInstalled();
    await ready();
    await desktop.command("Reconnect to Linux host");
    await waitForClaudeHost();
    await button("Provider").click();
    await expect(button("Claude Code")).toBeEnabled();
    await desktop.page.screenshot({
      path: info.outputPath("claude-linux-provider-picker.png"),
    });
    await button("Claude Code").click();
    await expect(composer()).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    expect(model.requests).toBe(0);

    await beforeNextWorkspaceSnapshot(relayControl, async () => {
      await send(first);
      await expect.poll(() => model.requests).toBeGreaterThan(0);
    });
    await expect(
      desktop.page.getByText("Pair this desktop to respond to the approval."),
    ).toBeVisible();
    await expect(button("Allow once")).toHaveCount(0);
    const chat = (await linux.cli<AppState>("state")).conversations.find(
      ({ provider }) => provider === "claude",
    )!;
    expect(chat.workspaceId).toBe(destination.id);
    expect(chat.nativeId).toBeTruthy();
    const [permission] = chat.pendingPermissions;
    expect(permission!.id).toBeTruthy();
    const rejected = await desktop.page.evaluate(
      async ({ id, requestId, optionId }) => {
        try {
          await window.cod.invoke({
            op: "conversation.permission",
            id,
            requestId,
            optionId,
          });
          return "unexpectedly approved";
        } catch (error) {
          return String(error);
        }
      },
      {
        id: chat.id,
        requestId: permission!.id,
        optionId: permission!.options[0]!.id,
      },
    );
    expect(rejected).toContain("Pair this desktop");
    const approvedFile = path.join(linux.folders[0], marker);
    await expect(access(approvedFile)).rejects.toMatchObject({
      code: "ENOENT",
    });

    const key = path.join(desktop.temporary, "invented-claude-approval-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await button("Allow once").click();
    await expect
      .poll(() => readFile(approvedFile, "utf8").catch(() => undefined))
      .toBe("invented");
    await expect(transcript()).toContainText(imageReply);
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");

    await send(stopped);
    await expect(button("Allow once")).toBeVisible();
    await desktop.command("Stop response");
    await expect(button("Allow once")).toHaveCount(0);
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");
    await expect(
      access(path.join(linux.folders[0], stoppedMarker)),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await desktop.stop();
    await stop();
    startInstalled();
    await ready();
    await desktop.start();
    await openHostedWorkspace(
      desktop,
      (await linux.state()).activeWorkspaceId!,
    );
    await waitForClaudeHost();
    const calls = model.requests;
    await desktop.command("Open existing native session");
    const picker = desktop.page.getByRole("dialog", {
      name: "Open existing session",
      exact: true,
    });
    await picker
      .getByRole("combobox", { name: "Provider" })
      .selectOption("claude");
    await picker
      .getByRole("textbox", { name: "Filter sessions" })
      .fill(chat.nativeId);
    const listed = picker.getByTitle(new RegExp(chat.nativeId));
    await expect(listed).toBeVisible();
    await listed.click();
    await expect(composer()).toBeFocused();
    expect(model.requests).toBe(calls);
    await send(followUp);
    await expect(transcript()).toContainText(followUpReply);
    const current = () =>
      linux.cli<AppState["conversations"][number]>(
        "conversation",
        "inspect",
        "--id",
        chat.id,
      );
    await expect.poll(async () => (await current()).status).toBe("ready");
    expect((await current()).nativeId).toBe(chat.nativeId);
    expect(model.turns.filter(({ text }) => text === followUp)).toHaveLength(1);
    expect(await desktop.prompts()).toHaveLength(0);

    model.requireAuthorization("Bearer invented-rotated-token");
    await send("Invented authentication rejection");
    await expect.poll(() => model.rejectedRequests).toBeGreaterThan(0);
    await expect(hostStatus()).toContainText(
      /invented-linux.*authentication failed/i,
    );
    const count = model.requests;
    await desktop.stop();
    await stop();
    await configureClaudeShell(linux, model.endpoint, "invented-rotated-token");
    startInstalled();
    await ready();
    await desktop.start();
    await openHostedWorkspace(
      desktop,
      (await linux.state()).activeWorkspaceId!,
    );
    await waitForClaudeHost();
    await expect(composer()).toBeVisible();
    expect(model.requests).toBe(count);
    expect(
      JSON.stringify(
        await desktop.page.evaluate(() => window.cod.invoke({ op: "state" })),
      ),
    ).not.toContain("invented-rotated-token");
    await send(recovery);
    await expect(transcript()).toContainText("The host recovered.");
    await expect.poll(async () => (await current()).status).toBe("ready");
    expect((await current()).nativeId).toBe(chat.nativeId);
    expect(
      model.turns.slice(count).filter(({ text }) => text.includes(recovery)),
    ).toHaveLength(1);
    expect(model.turns[count]?.text).toContain(recovery);
  } finally {
    await desktop.cleanup();
    await stop();
    await linux.cleanup();
    await model.close();
  }
});

test("An installed Linux workspace opens saved Kimi history with in-app messages paused", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(90_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  const shim = await writeWorkspaceHostInstallerShims(linux.temporary);
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  const executable = path.join(linux.temporary, "invented-kimi-executable");
  const launcher = path.join(linux.temporary, ".local/bin/cod-workspace-host");
  const pidFile = path.join(linux.temporary, "pid");
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: shim + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    COD_KIMI_EXECUTABLE: executable,
    COD_CLAUDE_EXECUTABLE: path.join(linux.temporary, "invented-no-claude"),
  });
  let host: ChildProcess | undefined;
  const stop = async () => {
    if (host) {
      if (host.exitCode === null && host.signalCode === null) {
        const exited = once(host, "exit");
        host.kill("SIGTERM");
        await exited;
      }
      host = undefined;
    } else {
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid > 1) {
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
        await unlink(pidFile);
      }
    }
    await expect
      .poll(async () => !!(await stat(linux.socket).catch(() => undefined)))
      .toBe(false);
  };
  const button = (name: string) =>
    desktop.page.getByRole("button", { name, exact: true });
  const composer = () =>
    desktop.page.getByRole("textbox", { name: "Message", exact: true });
  const picker = () =>
    desktop.page.getByRole("dialog", {
      name: "Open existing session",
      exact: true,
    });
  const send = async (value: string) => {
    await composer().fill(value);
    await composer().press(`${modifier}+Enter`);
  };
  const waitForReadiness = async (readiness: "ready" | "missing-cli") => {
    await expect
      .poll(() =>
        desktop.page.evaluate(
          async () =>
            ((await window.cod.invoke({ op: "state" })) as AppState)
              .remoteWorkspace?.providers.kimi,
        ),
      )
      .toBe(readiness);
    await expect(button("Overview")).toHaveText(
      "Invented Kimi workspace (invented-linux)",
    );
  };
  const restart = async (ready: "ready" | "missing-cli") => {
    await stop();
    if (ready === "ready") {
      await access(executable).catch(() =>
        symlink(process.execPath, executable),
      );
    } else {
      await unlink(executable);
    }
    host = spawn(launcher, ["serve"], {
      env: linux.environment,
      stdio: "ignore",
    });
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await desktop.command("Reconnect to Linux host");
    await waitForReadiness(ready);
  };

  try {
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      env: linux.environment,
      timeout: 15_000,
      stdio: "pipe",
    });
    const { id: workspace } = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented Kimi workspace",
      "--focus",
      "true",
      "--folders",
      JSON.stringify(linux.folders),
    );
    await desktop.start();
    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket);
    await waitForReadiness("missing-cli");
    await desktop.command("New chat");
    await button("Provider").click();
    await expect(button("Kimi")).toBeDisabled();
    const missing =
      /Kimi on "invented-linux" needs an executable available to the workspace host service/;
    await expect(button("Kimi")).toHaveAttribute(
      "title",
      /^New messages to Kimi are paused in Cod/,
    );
    await desktop.page.screenshot({
      path: info.outputPath("kimi-linux-missing.png"),
    });
    await desktop.page.keyboard.press("Escape");
    await desktop.command("Open existing native session");
    await expect(picker().locator("option[value=kimi]")).toBeDisabled();
    await expect(
      picker().getByRole("combobox", { name: "Provider" }),
    ).toHaveAttribute("aria-description", missing);
    await desktop.page.keyboard.press("Escape");
    await expect(
      desktop.page.evaluate(
        (workspace) =>
          window.cod.invoke({
            op: "conversation.discover",
            workspace,
            provider: "kimi",
            scope: "all",
          }),
        workspace,
      ),
    ).rejects.toThrow(missing);
    expect(
      (await linux.records()).filter(({ provider }) => provider === "kimi"),
    ).toHaveLength(0);

    await restart("ready");
    await button("Provider").click();
    await expect(button("Kimi")).toBeDisabled();
    await expect(button("Kimi")).toHaveAttribute(
      "title",
      /^New messages to Kimi are paused in Cod/,
    );
    await desktop.page.screenshot({
      path: info.outputPath("kimi-linux-ready.png"),
    });
    await desktop.page.keyboard.press("Escape");
    const first = "An invented saved Kimi question";
    const chat = await linux.reopenRecordedKimi(workspace, [first]);
    expect(chat.nativeId).toBeTruthy();
    await linux.configure({
      kimi: {
        sessions: [
          {
            nativeId: chat.nativeId,
            cwd: linux.folders[0],
            name: "Invented saved Kimi chat",
          },
        ],
      },
    });

    const openSaved = async () => {
      await desktop.command("Open existing native session");
      await picker()
        .getByRole("combobox", { name: "Provider" })
        .selectOption("kimi");
      await picker()
        .getByRole("textbox", { name: "Filter sessions" })
        .fill(chat.nativeId);
      await picker()
        .getByRole("button", { name: /Invented saved Kimi chat/ })
        .click();
      await expect(composer()).toBeFocused();
    };
    await openSaved();
    await expect(desktop.page.locator(".transcript")).toContainText(
      "DONE " + first,
    );
    await expect(
      desktop.page.getByRole("status", { name: "Conversation status" }),
    ).toContainText("Use Kimi on the Linux host to continue.");
    expect(await linux.prompts()).toHaveLength(1);
    const second = "Retain the next invented Kimi draft";
    await restart("missing-cli");
    await send(second);
    await expect(composer()).toHaveValue(second);
    expect(await linux.prompts()).toHaveLength(1);
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).workspaces.find(
            ({ id }) => id === workspace,
          )?.chatDrafts?.[chat.paneId]?.text,
      )
      .toBe(second);
    await desktop.command("Open existing native session");
    await expect(picker().locator("option[value=kimi]")).toBeDisabled();
    await desktop.page.keyboard.press("Escape");
    await restart("ready");
    await openSaved();
    await expect(desktop.page.locator(".transcript")).toContainText(
      "DONE " + first,
    );
    await expect(composer()).toHaveValue(second);
    await composer().press(`${modifier}+Enter`);
    await expect(composer()).toHaveValue(second);
    const rejection = await linux.raw(
      "conversation",
      "send",
      "--id",
      chat.id,
      "--text",
      second,
    );
    expect(rejection.code).not.toBe(0);
    expect(rejection.stderr).toContain(
      "New messages to Kimi are paused in Cod.",
    );
    expect((await linux.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    expect(await linux.prompts()).toHaveLength(1);
    expect(await desktop.prompts()).toHaveLength(0);
  } finally {
    await desktop.cleanup();
    await stop();
    await linux.cleanup();
  }
});

test("Browser tabs use the same chooser and address workflow in Linux workspaces", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  const fixture = createServer((_request, reply) => {
    reply.writeHead(200, { "content-type": "text/html" });
    reply.end("<title>Invented browser page</title>Desktop-rendered content");
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const binding = fixture.address();
  if (!binding || typeof binding === "string")
    throw new Error("Missing fixture address");
  const url = `http://127.0.0.1:${binding.port}/invented`;
  const state = () =>
    desktop.page.evaluate(() =>
      window.cod.invoke({ op: "state" }),
    ) as Promise<AppState>;
  const address = () =>
    desktop.page.getByRole("combobox", { name: "Address", exact: true });
  const focus = (id: string) =>
    desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      id,
    );
  async function fromChooser(group: string) {
    await desktop.page
      .locator(`[data-group-id="${group}"]`)
      .getByRole("button", { name: "Choose new tab type", exact: true })
      .click();
    await desktop.page
      .getByRole("dialog", { name: "Actions", exact: true })
      .getByRole("button", { name: "Browser", exact: true })
      .click();
    await expect(address()).toBeFocused();
    await expect(address()).toHaveValue("");
  }
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const remote = (
      await linux.cli<{ id: string }>(
        "workspace",
        "create",
        "--name",
        "Invented Linux browser workspace",
        "--focus",
        "true",
      )
    ).id;
    await desktop.start();
    const local = await desktop.create("Invented local browser workspace");
    const localGroup = (await desktop.workspace(local)).activeGroupId!;
    await fromChooser(localGroup);

    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket);
    await expect
      .poll(async () => (await state()).activeWorkspaceId)
      .toBe(remote);
    const { groupId } = await desktop.cli<{ groupId: string }>(
      "group",
      "ensure",
      "--workspace",
      remote,
      "--side",
      "right",
    );
    await fromChooser(groupId);
    const first = (await linux.workspace(remote)).activePaneId;
    await desktop.page.screenshot({
      path: info.outputPath("linux-browser-home.png"),
    });
    await desktop.page.keyboard.press(`${modifier}+t`);
    await expect
      .poll(async () => (await linux.workspace(remote)).activePaneId)
      .not.toBe(first);
    const after = await linux.workspace(remote);
    const second = after.activePaneId;
    expect(second).not.toBe(first);
    expect(after.groups!.find(({ id }) => id === groupId)?.paneIds).toEqual(
      expect.arrayContaining([first, second]),
    );
    const secondAddress = desktop.pane(second).getByRole("combobox", {
      name: "Address",
      exact: true,
    });
    await expect(secondAddress).toBeFocused();
    await expect(secondAddress).toHaveValue("");
    await secondAddress.fill(url);
    await secondAddress.press("Enter");
    await expect
      .poll(() =>
        desktop
          .app!.context()
          .pages()
          .some((page) => page.url() === url),
      )
      .toBe(true);
    const record = async () =>
      (await state()).browsers.find(({ paneId }) => paneId === second);
    await expect
      .poll(async () => (await record())?.lastSuccessfulUrl)
      .toBe(url);
    await focus(local);
    await expect
      .poll(async () => (await state()).activeWorkspaceId)
      .toBe(local);
    await expect(desktop.pane(second)).not.toBeVisible();
    await focus(remote);
    await expect
      .poll(async () => (await state()).activeWorkspaceId)
      .toBe(remote);
    await expect(desktop.pane(second)).toBeVisible();
    await expect.poll(async () => (await record())?.url).toBe(url);
    await expect(secondAddress).toHaveValue(url);

    // Command-socket creation uses the same ownership route as the chooser.
    const fromSocket = await desktop.cli<BrowserState>(
      "browser",
      "open",
      "--workspace",
      remote,
      "--url",
      "about:blank",
      "--group",
      groupId,
      "--focus",
      "true",
    );
    expect(fromSocket.paneId).not.toBe(first);
    await expect(desktop.pane(fromSocket.paneId)).toBeVisible();
    expect(
      await desktop.cli("browser", "close", "--id", fromSocket.id),
    ).toEqual({ id: fromSocket.id, closed: true });
    await expect(desktop.pane(fromSocket.paneId)).not.toBeVisible();
    const invalid = await desktop.raw(
      "browser",
      "open",
      "--workspace",
      remote,
      "--url",
      "data:text/html,invented",
    );
    expect(invalid.code).not.toBe(0);
    // A host agent needs pairing even for a blank tab.
    const hostBlank = await linux.raw(
      "browser",
      "open",
      "--workspace",
      remote,
      "--url",
      "about:blank",
    );
    expect(hostBlank.stderr).toContain("Pair this Linux workspace");

    const launcher = await desktop.cli<{ paneId: string }>(
      "pane",
      "new",
      "--workspace",
      remote,
      "--group",
      groupId,
      "--focus",
      "true",
    );
    await desktop
      .pane(launcher.paneId)
      .getByRole("button", { name: "Browser", exact: true })
      .click();
    await expect(
      desktop
        .pane(launcher.paneId)
        .getByRole("combobox", { name: "Address", exact: true }),
    ).toBeFocused();
    await expect
      .poll(
        async () =>
          (await linux.workspace(remote)).panes.find(
            ({ id }) => id === launcher.paneId,
          )?.kind,
      )
      .toBe("browser");
  } finally {
    await new Promise<void>((done) => fixture.close(() => done()));
    host.kill("SIGTERM");
    await Promise.all([desktop.cleanup(), linux.cleanup()]);
  }
});

test("A browser in a connected Linux workspace passes focus to a new chat after the host snapshot", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  await prepareHostedCodex(linux, {
    options: true,
    multipleModels: true,
    reasoningOptions: true,
    alternateReasoning: true,
    configuredDraftModel: "fixture-alternate",
    configuredDraftReasoning: "xhigh",
  });
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  const exited = once(host, "exit");
  const fixture = createServer((_request, reply) => {
    reply.writeHead(200, { "content-type": "text/html" });
    reply.end("<title>Invented preview</title>Native browser fixture");
  });
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    const workspace = (await linux.state()).activeWorkspaceId!;
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      linux.folders[0],
    );
    await desktop.start();
    const relay = path.join(desktop.temporary, "relay");
    await installWorkspaceRelay(desktop, relay);
    await connectAndOpenWorkspace(desktop, linux.socket);
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const binding = fixture.address();
    if (!binding || typeof binding === "string")
      throw new Error("Missing fixture address");
    const url = `http://127.0.0.1:${binding.port}/invented`;
    const { groupId } = await desktop.cli<{ groupId: string }>(
      "group",
      "ensure",
      "--workspace",
      workspace,
      "--side",
      "right",
    );
    const { paneId: browser } = await desktop.cli<{ paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--group",
      groupId,
      "--url",
      url,
      "--focus",
      "true",
    );
    const address = desktop
      .pane(browser)
      .getByRole("combobox", { name: "Address", exact: true });
    await expect(address).toHaveValue(url);
    await expect
      .poll(() =>
        desktop
          .app!.context()
          .pages()
          .some((page) => page.url() === url),
      )
      .toBe(true);
    const hostedPane = async () =>
      (await linux.workspace(workspace)).activePaneId!;
    const composer = (pane: string) =>
      desktop.pane(pane).getByRole("textbox", { name: "Message", exact: true });
    const delayedChat = async (whileHeld?: () => Promise<void>) => {
      await address.click();
      const previous = await hostedPane();
      let pane = previous;
      await beforeNextWorkspaceSnapshot(relay, async () => {
        await desktop.page.keyboard.press(`${modifier}+Shift+P`);
        const filter = desktop.page.getByRole("textbox", {
          name: "Filter commands",
        });
        await filter.fill("New chat");
        await expect(
          desktop.page.getByRole("button", { name: "New chat", exact: true }),
        ).toBeVisible();
        await filter.press("Enter");
        await expect.poll(hostedPane).not.toBe(previous);
        pane = await hostedPane();
        await desktop.page.evaluate(
          () =>
            new Promise<void>((ready) =>
              requestAnimationFrame(() => requestAnimationFrame(() => ready())),
            ),
        );
        await expect(composer(pane)).toHaveCount(0);
        await whileHeld?.();
      });
      await expect(composer(pane)).toBeVisible();
      return pane;
    };
    const first = await delayedChat();
    await expect(composer(first)).toBeFocused();
    await desktop.page.keyboard.type("Invented first keystroke");
    await expect(composer(first)).toHaveValue("Invented first keystroke");
    await expect(
      desktop.pane(first).getByRole("button", { name: "Model", exact: true }),
    ).toHaveText("Alternate fixture");
    await expect(
      desktop
        .pane(first)
        .getByRole("button", { name: "Reasoning effort", exact: true }),
    ).toHaveText("Extra high");
    await desktop.page.screenshot({
      path: info.outputPath("connected-new-chat-focused.png"),
    });

    const second = await delayedChat(async () => {
      await address.click();
      await address.press("End");
      await desktop.page.keyboard.type("#kept");
    });
    await expect(address).toBeFocused();
    await expect(address).toHaveValue(`${url}#kept`);
    await expect(composer(second)).toHaveValue("");
    expect(await linux.prompts()).toHaveLength(0);
  } finally {
    await desktop.cleanup();
    if (fixture.listening)
      await new Promise<void>((done) => fixture.close(() => done()));
    if (host.exitCode === null) host.kill("SIGTERM");
    await exited;
    await linux.cleanup();
  }
});

test("An unavailable saved Linux chat opens a focused contextual draft on its paired host", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  await mkdir(linux.data, { mode: 0o700 });
  await prepareHostedCodex(linux, { options: true });
  const workspace = randomUUID(),
    group = randomUUID(),
    pane = randomUUID();
  const source: ConversationState = {
    id: randomUUID(),
    paneId: pane,
    workspaceId: workspace,
    nativeId: "invented-saved-codex-thread",
    provider: "codex",
    cwd: linux.folders[1],
    status: "failed",
    messages: [],
    tools: [],
    pendingPermissions: [],
  };
  writeWorkspaceState(linux.data, {
    activeWorkspaceId: workspace,
    workspaces: [
      {
        id: workspace,
        name: "Invented contextual workspace",
        folders: linux.folders,
        panes: [{ id: pane, kind: "conversation", conversationId: source.id }],
        activePaneId: pane,
        groups: [{ id: group, paneIds: [pane], activePaneId: pane }],
        groupLayout: { type: "leaf", paneId: group },
        activeGroupId: group,
      },
    ],
    conversations: [source],
    terminals: [],
    browsers: [],
    drafts: {},
  });
  const key = path.join(desktop.temporary, "invented-contextual-key");
  execFileSync("/usr/bin/ssh-keygen", [
    "-q",
    "-N",
    "",
    "-t",
    "ed25519",
    "-f",
    key,
  ]);
  await writeFile(
    path.join(linux.data, "desktop-signers"),
    'cod-desktop namespaces="cod-review" ' +
      (await readFile(key + ".pub", "utf8")),
    { mode: 0o600 },
  );
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  const exited = once(host, "exit");
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    await desktop.start();
    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect
      .poll(
        async () =>
          (
            (await desktop.page.evaluate(() =>
              window.cod.invoke({ op: "state" }),
            )) as AppState
          ).remoteWorkspace?.reviewAccess,
      )
      .toBe(true);
    await expect(desktop.pane(pane)).toBeVisible();
    const tabs = desktop.page.locator(`[data-group-id="${group}"] .tabs`);
    const bounds = (await tabs.boundingBox())!;
    await tabs.dblclick({
      position: { x: bounds.width - 3, y: bounds.height / 2 },
    });
    const hostState = async () =>
      (await linux.cli<AppState>("state")).workspaces.find(
        ({ id }) => id === workspace,
      )!;
    await expect
      .poll(async () => (await hostState()).activePaneId)
      .not.toBe(pane);
    const child = (await hostState()).activePaneId;
    const composer = desktop
      .pane(child)
      .getByRole("textbox", { name: "Message", exact: true });
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("");
    const draft = { text: "", provider: "codex", cwd: source.cwd };
    expect((await hostState()).chatDrafts?.[child]).toEqual(draft);
    const fromCli = await desktop.cli<{ paneId: string }>(
      "pane",
      "new",
      "--workspace",
      workspace,
      "--same-as",
      pane,
    );
    const actual = await hostState();
    expect(actual.groups.find(({ id }) => id === group)?.paneIds).toEqual([
      pane,
      child,
      fromCli.paneId,
    ]);
    expect(actual.chatDrafts?.[fromCli.paneId]).toEqual(draft);
    await expect(composer).toBeFocused();
    expect(
      (await linux.cli<AppState>("state")).conversations.map(
        ({ nativeId }) => nativeId,
      ),
    ).toEqual([source.nativeId]);
    expect(
      (await linux.records()).filter(({ message }) =>
        ["thread/start", "thread/resume", "turn/start"].includes(
          message?.method ?? "",
        ),
      ),
    ).toHaveLength(0);
    expect(await desktop.prompts()).toHaveLength(0);
    await desktop.page.screenshot({
      path: info.outputPath("paired-contextual-default-draft.png"),
    });
  } finally {
    host.kill("SIGTERM");
    await exited;
    await Promise.all([desktop.cleanup(), linux.cleanup()]);
  }
});

test("Linux workspace chat actions keep the session on its owning host", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const create = async (name: string) =>
      (await linux.cli<{ id: string }>("workspace", "create", "--name", name))
        .id;
    const source = await create("Invented Linux chat source");
    const destination = await create("Invented Linux chat destination");
    const chat = await linux.newChat(source, "codex");
    await linux.cli("conversation", "show", "--id", chat.id);
    await desktop.start();
    const local = await desktop.create("Invented other host");
    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const title = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    await expect(title).toHaveText(
      "Invented Linux chat source (invented-linux)",
    );
    await expect(desktop.pane(chat.paneId)).toBeVisible();
    await desktop.command("Session info...");
    const details = desktop.page.getByRole("dialog", {
      name: "Session status",
    });
    await expect(details).toContainText(linux.folders[0]);
    await desktop.page.screenshot({
      path: info.outputPath("linux-chat-session-info.png"),
    });
    await details.getByRole("button", { name: "Done", exact: true }).click();
    const cliInfo = await desktop.cli<{ fields: Array<{ value: string }> }>(
      "conversation",
      "native-inspect",
      "--id",
      chat.id,
      "--section",
      "status",
    );
    expect(cliInfo.fields.some(({ value }) => value === linux.folders[0])).toBe(
      true,
    );

    const crossHost = await desktop.raw(
      "conversation",
      "move",
      "--id",
      chat.id,
      "--workspace",
      local,
    );
    expect(crossHost.stderr).toContain("same host");
    await expect(
      invokeCommand(desktop.socket, {
        op: "conversation.permission",
        id: chat.id,
        permissionId: "invented",
        optionId: "invented",
      }),
    ).rejects.toThrow("Use the chat or review in Cod");
    await expect(
      desktop.page.evaluate(
        (id) =>
          window.cod.invoke({
            op: "conversation.permission",
            id,
            permissionId: "invented",
            optionId: "invented",
          }),
        chat.id,
      ),
    ).rejects.toThrow("Pair");
    await desktop.command("Move conversation to workspace...");
    await desktop.page
      .getByRole("dialog", {
        name: "Move conversation to workspace",
        exact: true,
      })
      .getByRole("button", {
        name: "Invented Linux chat destination",
        exact: true,
      })
      .click();
    await expect(title).toHaveText(
      "Invented Linux chat destination (invented-linux)",
    );
    await expect(desktop.pane(chat.paneId)).toBeVisible();
    expect(await linux.inspect(chat.id)).toMatchObject({
      nativeId: chat.nativeId,
    });

    await desktop.command("Continue in CLI");
    const handedOff = async () =>
      (await linux.cli<AppState>("state")).conversations.find(
        ({ id }) => id === chat.id,
      )?.handoffTerminalId;
    await expect.poll(handedOff).toBeTruthy();
    const terminalId = await handedOff();
    const terminal = (await linux.cli<AppState>("state")).terminals.find(
      ({ id }) => id === terminalId,
    );
    expect(terminal?.nativeConversationId).toBe(chat.id);
    // End the invented CLI owner before returning control to the existing session.
    await linux.cli("terminal", "close", "--id", terminal!.id);
    const chatTab = desktop.page.locator(
      `[role="tab"][data-tab-id="${chat.paneId}"]`,
    );
    await chatTab.click();
    await expect(chatTab).toHaveAttribute("aria-selected", "true");
    await expect(desktop.pane(chat.paneId)).toBeVisible();
    await desktop.command("Return to chat");
    await expect.poll(handedOff).toBeFalsy();
    expect(await linux.inspect(chat.id)).toMatchObject({
      nativeId: chat.nativeId,
    });

    await desktop.command("Close and remove from workspace");
    await expect
      .poll(async () =>
        (await linux.cli<AppState>("state")).conversations.some(
          ({ id }) => id === chat.id,
        ),
      )
      .toBe(false);
    await desktop.command("Reopen closed tab");
    await expect(desktop.pane(chat.paneId)).toBeVisible();
    expect(await linux.inspect(chat.id)).toMatchObject({
      nativeId: chat.nativeId,
    });
    expect(await linux.prompts()).toHaveLength(0);
  } finally {
    host.kill("SIGTERM");
    await Promise.all([desktop.cleanup(), linux.cleanup()]);
  }
});

test("Paired Linux agent presents a desktop browser tab in its own workspace", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(100_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  let visits = 0;
  const fixture = createServer((request, response) => {
    if (request.url === "/invented-board") visits++;
    if (request.url === "/redirect") {
      response.writeHead(302, { location: "/assigned" });
      response.end();
      return;
    }
    if (request.url === "/failed") {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      request.url === "/assigned"
        ? "<title>Assigned</title><h1>Assigned</h1><input autofocus>"
        : '<!doctype html><title>Invented board</title><p>Invented desktop page</p><a href="/invented-details" target="_blank">Open details</a>',
    );
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const address = fixture.address();
  if (!address || typeof address === "string")
    throw new Error("Missing browser fixture address");
  const url = `http://127.0.0.1:${address.port}/invented-board`;
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const create = async (name: string) =>
      (await linux.cli<{ id: string }>("workspace", "create", "--name", name))
        .id;
    const workspace = await create("Invented Linux workspace");
    const other = await create("Invented separate workspace");
    const chat = await linux.newChat(workspace, "codex");
    linux.environment.COD_CONVERSATION_ID = chat.id;
    const browserOpen = (id = workspace, address = url) => [
      "browser",
      "open",
      "--workspace",
      id,
      "--url",
      address,
    ];
    expect((await linux.raw(...browserOpen())).stderr).toContain(
      "Connect a Cod desktop",
    );
    await desktop.start();
    const local = await desktop.create("Invented desktop workspace");
    const focus = (id: string) =>
      desktop.page.evaluate(
        (id) => window.cod.invoke({ op: "workspace.focus", id }),
        id,
      );
    const state = () =>
      desktop.page.evaluate(() =>
        window.cod.invoke({ op: "state" }),
      ) as Promise<AppState>;
    const key = path.join(desktop.temporary, "invented-desktop-browser");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    const dropReply = path.join(desktop.temporary, "drop-browser-receipt");
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket);
    expect((await linux.raw(...browserOpen())).stderr).toContain(
      "Pair this Linux workspace",
    );
    expect(visits).toBe(0);
    // A user on the desktop can navigate the same workspace before pairing.
    const otherTab = await desktop.cli<BrowserState>(
      "browser",
      "open",
      "--workspace",
      other,
      "--url",
      new URL("/invented-user-page", url).href,
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect
      .poll(async () => (await state()).remoteWorkspace?.reviewAccess)
      .toBe(true);
    await expect(
      invokeCommand(desktop.socket, {
        op: "conversation.permission",
        id: chat.id,
        permissionId: "invented",
        optionId: "invented",
      }),
    ).rejects.toThrow("Use the chat or review in Cod");
    const secondDesktop = connect(linux.socket);
    secondDesktop.setEncoding("utf8");
    try {
      await once(secondDesktop, "connect");
      secondDesktop.write(
        '{"op":"workspace.watch","review":true,"browserPresentation":true}\n',
      );
      let input = "";
      for await (const chunk of secondDesktop.iterator({
        destroyOnReturn: false,
      })) {
        input += chunk;
        const parts = input.split("\n");
        input = parts.pop()!;
        let paired = false;
        for (const part of parts) {
          const frame = JSON.parse(part);
          if (frame.type === "review-challenge") {
            const signature = await signWorkspaceReview(
              key + ".pub",
              frame.value,
            );
            secondDesktop.write(
              JSON.stringify({ type: "review-proof", signature }) + "\n",
            );
          } else if (frame.type === "review-access") {
            expect(frame.value).toBe(true);
            paired = true;
          }
        }
        if (paired) break;
      }
      expect((await linux.raw(...browserOpen())).stderr).toContain(
        "More than one paired desktop",
      );
      expect(visits).toBe(0);
    } finally {
      secondDesktop.destroy();
    }
    expect((await linux.raw(...browserOpen(other))).stderr).toContain(
      "conversation’s Linux workspace",
    );
    expect(
      (await linux.raw(...browserOpen(workspace, "data:text/html,invented")))
        .stderr,
    ).toContain("HTTP or HTTPS");
    const checkOverview = async (...ids: string[]) => {
      const overview = await desktop.overview();
      await expect(
        overview.locator('.overview-row[data-kind="browser"]'),
      ).toHaveCount(ids.length + 1);
      for (const id of [otherTab.id, ...ids])
        await expect(
          overview.locator(
            `.overview-item[data-navigation-key="browser:${id}"]`,
          ),
        ).toBeVisible();
      await overview.getByRole("combobox").press("Escape");
    };
    const exerciseBrowser = async (
      target: ChatApp,
      workspaceId: string,
      source: Pick<Chat, "id" | "paneId">,
    ) => {
      const conversation = source.id;
      await focus(workspaceId);
      const { operations } = await target.cli<{ operations: string[] }>(
        "capabilities",
      );
      expect(operations).toEqual(
        expect.arrayContaining([
          "browser.open",
          ...Object.keys(browserTabCommands),
        ]),
      );
      const composer = desktop.pane(source.paneId).getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      await expect(composer).toBeVisible();
      const bounds = await desktop.app!.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].getContentBounds(),
      );
      const box = (await composer.boundingBox())!;
      execFileSync("xdotool", [
        "mousemove",
        String(Math.round(bounds.x + box.x + 10)),
        String(Math.round(bounds.y + box.y + 10)),
        "click",
        "1",
      ]);
      await expect(composer).toBeFocused();
      execFileSync("xdotool", ["type", "a"]);
      await expect(composer).toHaveValue("a");
      const passive = await target.cli<BrowserState>(
        ...browserOpen(workspaceId, new URL("/passive", url).href),
        "--beside-conversation",
        conversation,
      );
      await expect(desktop.pane(passive.paneId)).toBeVisible();
      execFileSync("xdotool", ["type", "p"]);
      await expect(composer).toHaveValue("ap");
      const resize = (ratio: string) => [
        "pane",
        "resize",
        "--workspace",
        workspaceId,
        "--id",
        passive.paneId,
        "--ratio",
        ratio,
      ];
      expect(await desktop.cli(...resize("0.6"))).toEqual({
        paneId: passive.paneId,
        ratio: 0.6,
      });
      expect((await desktop.raw(...resize("1"))).stderr).toContain(
        "Invalid ratio",
      );
      expect((await target.workspace(workspaceId)).groupLayout).toMatchObject({
        type: "split",
        ratio: 0.6,
      });
      const close = () => desktop.cli("browser", "close", "--id", passive.id);
      const pinPassive = (value: string) =>
        target.cli(
          "pane",
          "pin",
          "--workspace",
          workspaceId,
          "--id",
          passive.paneId,
          "--pinned",
          value,
        );
      const native = desktop
        .app!.context()
        .pages()
        .find((page) => page.url() === passive.url)!;
      await beforeNextWorkspaceSnapshot(dropReply, async () => {
        await pinPassive("true");
        expect(await close()).toEqual({ id: passive.id, closed: false });
        await expect(desktop.pane(passive.paneId)).toBeVisible();
        expect(native.isClosed()).toBe(false);
      });
      const currentPane = async () =>
        (await state()).workspaces
          .find((item) => item.id === workspaceId)
          ?.panes.find((item) => item.id === passive.paneId);
      await expect.poll(async () => (await currentPane())?.pinned).toBe(true);
      await beforeNextWorkspaceSnapshot(dropReply, async () => {
        await pinPassive("false");
        expect(
          await desktop.cli(
            "pane",
            "close",
            "--workspace",
            workspaceId,
            "--id",
            passive.paneId,
          ),
        ).toMatchObject({ paneId: passive.paneId });
        await desktop.app!.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          const [width, height] = win.getSize();
          win.setSize(width - 72, height - 32);
        });
        await desktop.page.evaluate(
          () =>
            new Promise<void>((resolve) =>
              requestAnimationFrame(() =>
                requestAnimationFrame(() => resolve()),
              ),
            ),
        );
        expect(
          (await desktop.raw("browser", "inspect", "--id", passive.id)).stderr,
        ).toContain("Unknown browser");
      });
      await expect.poll(() => native.isClosed()).toBe(true);
      await expect.poll(currentPane).toBeUndefined();
      expect(
        await desktop.app!.evaluate(
          ({ webContents }, address) =>
            webContents
              .getAllWebContents()
              .some((item) => item.getURL() === address),
          passive.url,
        ),
      ).toBe(false);
      expect(
        (await target.workspace(workspaceId)).panes.some(
          (p) => p.id === passive.paneId,
        ),
      ).toBe(false);
      const requested = new URL("/redirect", url).href;
      const assigned = new URL("/assigned", url).href;
      const opened = await target.cli<BrowserState>(
        ...browserOpen(workspaceId, requested),
        "--beside-conversation",
        conversation,
        "--focus",
        "true",
      );
      expect(opened).toMatchObject({
        workspaceId,
        paneId: expect.any(String),
        id: expect.any(String),
        url: assigned,
      });
      const command = (name: string, ...args: string[]) => [
        "browser",
        name,
        "--id",
        opened.id,
        ...args,
      ];
      const inspect = () => target.cli<BrowserState>(...command("inspect"));
      const actual = () =>
        desktop
          .app!.context()
          .pages()
          .find((page) => page.url() === assigned);
      await expect.poll(() => !!actual()).toBe(true);
      const page = actual()!;
      await expect(
        page.getByRole("heading", { name: "Assigned" }),
      ).toBeVisible();
      await expect(desktop.pane(opened.paneId)).toBeVisible();
      await expect.poll(inspect).toMatchObject({
        id: opened.id,
        url: page.url(),
        loading: false,
        visible: true,
        title: "Assigned",
      });
      await expect(
        desktop.pane(opened.paneId).getByLabel("Address", { exact: true }),
      ).toHaveValue(assigned);
      await expect
        .poll(() =>
          desktop.app!.evaluate(({ webContents }) =>
            webContents.getFocusedWebContents()?.getURL(),
          ),
        )
        .toBe(assigned);
      execFileSync("xdotool", ["type", "z"]);
      await expect(page.getByRole("textbox")).toHaveValue("z");
      const zoom = (action: string) =>
        target.cli<{ zoomPercent: number }>(
          ...command("zoom", "--action", action),
        );
      expect((await zoom("in")).zoomPercent).toBeGreaterThan(100);
      expect((await zoom("reset")).zoomPercent).toBe(100);
      expect(
        (await target.raw(...command("diagnostics", "--action", "start")))
          .stderr,
      ).toContain("Diagnostics require a public Tracker authorization route");
      const linkedUrl = new URL("/linked-details", url).href;
      const linked = await target.cli<BrowserState>(
        ...command("open-link", "--url", linkedUrl),
      );
      expect(linked).toMatchObject({ workspaceId, url: linkedUrl });
      expect(linked.id).not.toBe(opened.id);
      await expect
        .poll(() =>
          desktop
            .app!.context()
            .pages()
            .some((p) => p.url() === linkedUrl),
        )
        .toBe(true);
      const pin = (value: string) =>
        target.cli(
          "pane",
          "pin",
          "--workspace",
          workspaceId,
          "--id",
          linked.paneId,
          "--pinned",
          value,
        );
      await checkOverview(opened.id, linked.id);
      await pin("true");
      expect(
        await target.cli("browser", "close", "--id", linked.id),
      ).toMatchObject({ id: linked.id, closed: false });
      expect(
        await target.cli("browser", "inspect", "--id", linked.id),
      ).toMatchObject({ url: linkedUrl });
      await pin("false");
      expect(
        await target.cli("browser", "close", "--id", linked.id),
      ).toMatchObject({ closed: true });
      await checkOverview(opened.id);
      await target.cli(...command("navigate", "--url", url));
      await expect(page.getByText("Invented desktop page")).toBeVisible();
      await expect
        .poll(inspect)
        .toMatchObject({ url, loading: false, canGoBack: true });
      await target.cli(...command("back"));
      await expect(page).toHaveURL(assigned);
      await expect
        .poll(inspect)
        .toMatchObject({ url: assigned, canGoForward: true });
      await target.cli(...command("forward"));
      await expect(page).toHaveURL(url);
      await target.cli(...command("reload"));
      await expect.poll(inspect).toMatchObject({ url, loading: false });
      const home = await target.cli<BrowserState>(
        ...browserOpen(workspaceId, "about:blank"),
      );
      expect(home).toMatchObject({ workspaceId, url: "about:blank" });
      await target.cli("browser", "close", "--id", home.id);
      const blank = await target.cli<BrowserState>(
        "pane",
        "new",
        "--workspace",
        workspaceId,
        "--same-as",
        opened.paneId,
      );
      expect(blank).toMatchObject({ workspaceId, url: "about:blank" });
      await target.cli("browser", "close", "--id", blank.id);
      await target.raw(
        ...command("navigate", "--url", new URL("/failed", url).href),
      );
      await expect
        .poll(inspect)
        .toMatchObject({ loading: false, error: expect.any(String) });
      expect(await target.cli(...command("close"))).toEqual({
        id: opened.id,
        closed: true,
      });
      expect((await target.raw(...command("inspect"))).stderr).toContain(
        "Unknown browser",
      );
      expect((await desktop.raw(...command("inspect"))).stderr).toContain(
        "Unknown browser",
      );
    };
    const localChat = await desktop.newChat(local, "codex");
    await exerciseBrowser(desktop, local, localChat);
    await exerciseBrowser(linux, workspace, chat);
    expect(
      (await linux.raw("browser", "inspect", "--id", otherTab.id)).stderr,
    ).toContain("conversation’s Linux workspace");
    await focus(local);
    await writeFile(dropReply, "workspace-host.browser-reply");
    const background = await linux.cli<{
      id: string;
      paneId: string;
      reused: boolean;
    }>(...browserOpen());
    expect(background).toMatchObject({
      reused: false,
      visible: false,
      url,
      workspaceId: workspace,
    });
    await expect
      .poll(async () => (await state()).activeWorkspaceId)
      .toBe(local);
    await expect
      .poll(async () => (await state()).remoteWorkspace?.connected)
      .toBe(false);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect
      .poll(async () =>
        (await state()).workspaces
          .find((item) => item.id === workspace)
          ?.panes.some((pane) => pane.id === background.paneId),
      )
      .toBe(true);
    expect((await readUnpairedWatch(linux.socket)).browsers).toEqual([]);
    await focus(workspace);
    const reused = await linux.cli<{
      id: string;
      paneId: string;
      reused: boolean;
    }>(...browserOpen());
    expect(reused).toMatchObject({
      url,
      workspaceId: workspace,
      id: background.id,
      paneId: background.paneId,
      reused: true,
    });
    const nativePage = () =>
      desktop
        .app!.context()
        .pages()
        .find((page) => page.url() === url);
    await expect.poll(() => !!nativePage()).toBe(true);
    await expect(
      nativePage()!.getByText("Invented desktop page"),
    ).toBeVisible();
    await expect(desktop.pane(reused.paneId)).toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("remote-browser-tab.png"),
    });
    await nativePage()!.screenshot({
      path: info.outputPath("remote-browser-page.png"),
    });
    const close = (id: string) =>
      desktop.page.evaluate(
        ({ workspace, id }) =>
          window.cod.invoke({ op: "pane.close", workspace, id }),
        { workspace, id },
      );
    await close(reused.paneId);
    await checkOverview();
    await expect(desktop.pane(reused.paneId)).not.toBeVisible();
    await desktop.page.evaluate(
      (workspace) => window.cod.invoke({ op: "pane.reopen", workspace }),
      workspace,
    );
    await expect(desktop.pane(reused.paneId)).toBeVisible();
    await expect.poll(() => !!nativePage()).toBe(true);
    await expect(
      nativePage()!.getByText("Invented desktop page"),
    ).toBeVisible();
    await checkOverview(reused.id);
    await desktop.stop();
    await desktop.start();
    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await focus(workspace);
    expect(await linux.cli(...browserOpen())).toMatchObject({
      id: reused.id,
      paneId: reused.paneId,
      url,
      reused: true,
    });
    await expect.poll(() => !!nativePage()).toBe(true);
    await checkOverview(reused.id);
    await nativePage()!.getByRole("link", { name: "Open details" }).click();
    const detailsUrl = new URL("/invented-details", url).href;
    await expect
      .poll(async () => {
        const current = await state();
        const child = current.browsers.find(
          (browser) => browser.url === detailsUrl,
        );
        const owner = current.workspaces.find((item) => item.id === workspace);
        return (
          !!child &&
          owner?.activePaneId === child.paneId &&
          owner.groups.some(
            (group) =>
              group.paneIds.includes(reused.paneId) &&
              group.paneIds.includes(child.paneId),
          )
        );
      })
      .toBe(true);
    expect(await linux.cli(...browserOpen())).toMatchObject({
      id: reused.id,
      paneId: reused.paneId,
      url,
      reused: true,
    });
    await expect(desktop.pane(reused.paneId)).toBeVisible();
    const workspaceAction = (op: "workspace.close" | "workspace.reopen") =>
      desktop.page.evaluate(({ op, id }) => window.cod.invoke({ op, id }), {
        op,
        id: workspace,
      });
    await workspaceAction("workspace.close");
    await expect
      .poll(async () => {
        const current = await state();
        return (
          current.activeWorkspaceId !== workspace &&
          current.closedWorkspaces?.some(
            ({ workspace: item }) => item.id === workspace,
          )
        );
      })
      .toBe(true);
    await expect(desktop.pane(reused.paneId)).not.toBeVisible();
    await expect
      .poll(
        async () =>
          (await state()).browsers.find((browser) => browser.id === reused.id)
            ?.visible,
      )
      .toBe(false);
    await workspaceAction("workspace.reopen");
    await expect
      .poll(async () => (await state()).activeWorkspaceId)
      .toBe(workspace);
    expect(await linux.cli(...browserOpen())).toMatchObject({
      id: reused.id,
      paneId: reused.paneId,
      url,
      reused: true,
    });
    await expect(desktop.pane(reused.paneId)).toBeVisible();
    await expect.poll(() => !!nativePage()).toBe(true);
  } finally {
    if (host.exitCode === null && host.signalCode === null) {
      const exited = once(host, "exit");
      host.kill("SIGTERM");
      await exited;
    }
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
    await Promise.all([desktop.cleanup(), linux.cleanup()]);
  }
});

for (const paired of [false, true]) {
  test(`Workflow selection stays on the trusted owner (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    test.skip(
      paired && process.platform !== "linux",
      "The workspace host requires Linux",
    );
    const desktop = new ChatApp(),
      owner = paired ? new ChatApp() : desktop;
    await desktop.prepare();

    let host: ChildProcess | undefined;
    try {
      if (paired) await owner.prepare();
      const claude = path.join(owner.temporary, "reviewed-claude-profile");
      owner.environment.CLAUDE_CONFIG_DIR = claude;
      await mkdir(claude);
      const target = path.join(owner.temporary, "linked-settings.json");
      const privateSettings = JSON.stringify({
        env: { SAMPLE_SECRET: "invented-private" },
      });
      await writeFile(target, privateSettings);
      await symlink(target, path.join(claude, "settings.json"));
      if (paired) {
        owner.socket = path.join(owner.data, "cod.sock");
        owner.environment.COD_SOCKET_PATH = owner.socket;
        await prepareHostedCodex(owner, { options: true });
        host = spawn(
          process.execPath,
          ["dist/workspace-host.cjs", owner.data],
          { env: owner.environment, stdio: "ignore" },
        );
        await expect
          .poll(async () => (await owner.raw("capabilities")).code)
          .toBe(0);
        await installHostedCodex(owner);
      } else await desktop.startManagedCodex({ options: true });
      const { id: workspace } = await owner.cli<{ id: string }>(
        "workspace",
        "create",
        "--name",
        "Workflow check",
        "--focus",
        "true",
      );
      await owner.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        owner.folders[0],
      );
      const first = await owner.newChat(workspace, "codex");
      if (paired) {
        const key = path.join(desktop.temporary, "invented-composer-key");
        execFileSync("/usr/bin/ssh-keygen", [
          "-q",
          "-N",
          "",
          "-t",
          "ed25519",
          "-f",
          key,
        ]);
        await writeFile(
          path.join(owner.data, "desktop-signers"),
          'cod-desktop namespaces="cod-review" ' +
            (await readFile(key + ".pub", "utf8")),
          { mode: 0o600 },
        );
        await desktop.start();
        await installWorkspaceRelay(desktop);
        await connectAndOpenWorkspace(desktop, owner.socket);
        await expect(
          desktop.page.evaluate(() =>
            window.cod.invoke({
              op: "agent-integration.workflow",
              location: "linux",
              provider: "codex",
              workflow: "native",
            }),
          ),
        ).rejects.toThrow(/pair/i);
        await connectAndOpenWorkspace(desktop, owner.socket, key + ".pub");
      }
      const request = {
        op: "agent-integration.workflow",
        location: paired ? "linux" : "local",
        provider: "codex",
        workflow: "native",
      };
      const select = (workflow: string, expectedPreviewHash?: string) =>
        desktop.page.evaluate(
          async (request) =>
            (await window.cod.invoke(request)) as {
              previewHash: string;
              workflow: string;
              installed: boolean;
              hooks: { remove: Record<string, unknown[]> };
            },
          { ...request, workflow, expectedPreviewHash },
        );
      const preview = await select("native");
      expect(preview.workflow).toBe("bundled");
      expect(Object.keys(preview.hooks.remove)).toHaveLength(5);
      const forged = {
        ...request,
        expectedPreviewHash: preview.previewHash,
        trustedUi: true,
      };
      await expect(invokeCommand(owner.socket, forged)).rejects.toThrow(
        /owning machine/,
      );
      if (paired)
        await expect(invokeCommand(desktop.socket, forged)).rejects.toThrow(
          /in Cod/,
        );
      await expect(
        desktop.page.evaluate(
          (request) =>
            window.cod.invoke({ ...request, profilePath: "/invented/foreign" }),
          forged,
        ),
      ).rejects.toThrow(/owner's profile/);
      const profile = owner.environment.CODEX_HOME!;
      const marker = path.join(profile, "cod-integration", "codex-native");
      const config = path.join(profile, "hooks.json");
      const original = JSON.parse(await readFile(config, "utf8"));
      await expect(access(marker)).rejects.toThrow();
      const page = desktop.page;
      const dialog = page.getByRole("dialog", {
        name: "Agent integration",
        exact: true,
      });
      const combo = (name: string) =>
        dialog.getByRole("combobox", { name, exact: true });
      const action = (name: string) =>
        dialog.getByRole("button", { name, exact: true });
      const profileField = dialog.getByRole("textbox", {
        name: "Agent profile directory",
      });
      const open = async (paneId: string) => {
        const input = desktop
          .pane(paneId)
          .getByRole("textbox", { name: "Message", exact: true });
        await input.focus();
        await desktop.command("Manage agent integration...");
        await expect(combo("Provider")).toHaveValue("codex");
        if (paired)
          await expect(combo("Machine")).toHaveValue(request.location);
        await expect(profileField).toHaveValue(profile);
        return input;
      };
      const firstInput = await open(first.paneId);
      await combo("Workflow").selectOption("native");
      await action("Preview changes").press("Enter");
      await expect(action("Use provider only")).toBeEnabled();
      await page.screenshot({
        path: info.outputPath("review-owner-hooks.png"),
      });
      await combo("Provider").selectOption("claude");
      await expect(action("Use provider only")).toHaveCount(0);
      await expect(profileField).toHaveValue(claude);
      await expect(dialog).toContainText("Workflow · Review linked settings");
      await combo("Workflow").selectOption("native");
      await action("Preview changes").press("Enter");
      await expect(dialog).toContainText(target);
      await action("Review linked settings").press("Enter");
      await expect(action("Use provider only")).toBeEnabled();
      await expect(dialog).not.toContainText("invented-private");
      await page.keyboard.press("Escape");
      await expect(firstInput).toBeFocused();
      expect(await readFile(target, "utf8")).toBe(privateSettings);
      await expect(access(marker)).rejects.toThrow();
      await open(first.paneId);
      await combo("Workflow").selectOption("native");
      await action("Preview changes").press("Enter");
      await action("Use provider only").press("Enter");
      await action("Done").press("Enter");
      await expect(firstInput).toBeFocused();
      expect(await readFile(marker, "utf8")).toBe("native\n");
      expect(JSON.parse(await readFile(config, "utf8")).hooks.Stop).toEqual([]);
      const chat = await owner.newChat(workspace, "codex");
      expect(await owner.prompts()).toHaveLength(0);
      await owner.send(chat.id, "Synthetic approval [approve]");
      await expect
        .poll(
          async () => (await owner.inspect(chat.id)).pendingPermissions.length,
        )
        .toBe(1);
      expect(await owner.cli("conversation", "icon", "--id", chat.id)).toEqual({
        id: chat.id,
        color: null,
      });
      await expect(
        desktop.page.locator(
          `[data-tab-id="${chat.paneId}"] .navigation-item-icon`,
        ),
      ).not.toHaveCSS("color", "rgb(217, 189, 133)");
      const restore = await select("bundled");
      await expect(select("bundled", restore.previewHash)).rejects.toThrow(
        /Finish active work/,
      );
      expect(await readFile(marker, "utf8")).toBe("native\n");
      await desktop
        .pane(chat.paneId)
        .getByRole("button", { name: "Deny", exact: true })
        .click();
      await expect
        .poll(async () => (await owner.inspect(chat.id)).status)
        .toBe("ready");
      await expect(desktop.pane(chat.paneId)).toContainText(
        "DENIED Synthetic approval",
      );
      const nextInput = await open(chat.paneId);
      await expect(combo("Workflow")).toHaveValue("native");
      await combo("Workflow").selectOption("bundled");
      await action("Preview changes").press("Enter");
      await expect(action("Restore Cod workflow")).toBeEnabled();
      await page.screenshot({
        path: info.outputPath("restore-owner-hooks.png"),
      });
      await action("Restore Cod workflow").press("Enter");
      await action("Done").press("Enter");
      await expect(nextInput).toBeFocused();
      expect(JSON.parse(await readFile(config, "utf8"))).toEqual(original);
      await expect(access(marker)).rejects.toThrow();
      expect(await owner.prompts()).toHaveLength(1);
      if (paired) {
        const next = await select("native");
        await rm(path.join(owner.data, "desktop-signers"));
        await expect(select("native", next.previewHash)).rejects.toThrow(
          /revoked|pair|reconnect/i,
        );
        await expect(access(marker)).rejects.toThrow();
      }
    } finally {
      await desktop.cleanup();
      if (host && host.exitCode === null) {
        const exited = once(host, "exit");
        host.kill("SIGTERM");
        await exited;
      }
      if (paired) await owner.cleanup();
    }
  });
}

async function withChat(
  paired: boolean,
  run: (
    desktop: ChatApp,
    owner: ChatApp,
    workspace: string,
    dropReply: string,
    restartOwner: () => Promise<void>,
  ) => Promise<void>,
  configureOwner?: (owner: ChatApp) => Promise<void>,
  previousRoot?: string,
) {
  test.skip(
    paired && process.platform !== "linux",
    "The workspace host requires Linux",
  );
  const desktop = new ChatApp(),
    owner = paired ? new ChatApp() : desktop;
  if (previousRoot) desktop.root = owner.root = previousRoot;
  await desktop.prepare();
  const dropReply = path.join(desktop.temporary, "drop-composer-reply");
  let host: ChildProcess | undefined;
  async function startHost() {
    host = spawn(
      process.execPath,
      [path.join(owner.root, "dist/workspace-host.cjs"), owner.data],
      {
        env: owner.environment,
        stdio: "ignore",
      },
    );
    await expect
      .poll(async () => (await owner.raw("capabilities")).code)
      .toBe(0);
  }
  async function stopHost() {
    if (host && host.exitCode === null && !host.signalCode) {
      const exited = once(host, "exit");
      host.kill("SIGTERM");
      await exited;
    }
  }
  async function restartOwner() {
    if (paired) {
      await stopHost();
      await startHost();
      await desktop.command("Reconnect to Linux host");
    } else {
      await desktop.stop();
      await desktop.start();
    }
  }
  try {
    if (paired) await owner.prepare();
    await configureOwner?.(owner);
    if (paired) {
      owner.socket = path.join(owner.data, "cod.sock");
      owner.environment.COD_SOCKET_PATH = owner.socket;
      await prepareHostedCodex(owner, { options: true });
      await startHost();
      await installHostedCodex(owner);
      if (previousRoot)
        await owner.cli("workspace", "create", "--name", "Other project");
    } else await desktop.startManagedCodex({ options: true });
    const { id: workspace } = await owner.cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Draft recovery",
      "--focus",
      "true",
    );
    await owner.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      owner.folders[0],
    );
    if (paired) {
      const key = path.join(desktop.temporary, "invented-composer-key");
      execFileSync("/usr/bin/ssh-keygen", [
        "-q",
        "-N",
        "",
        "-t",
        "ed25519",
        "-f",
        key,
      ]);
      await writeFile(
        path.join(owner.data, "desktop-signers"),
        'cod-desktop namespaces="cod-review" ' +
          (await readFile(key + ".pub", "utf8")),
        { mode: 0o600 },
      );
      await desktop.start();
      if (previousRoot) await desktop.create("Local task");
      await installWorkspaceRelay(desktop, dropReply);
      if (previousRoot)
        await desktop.page.evaluate(
          async ({ socketPath, publicKey }) =>
            window.cod.invoke({
              op: "workspace.connect",
              alias: "invented-linux",
              socketPath,
              publicKey,
            }),
          { socketPath: owner.socket, publicKey: key + ".pub" },
        );
      else await connectAndOpenWorkspace(desktop, owner.socket, key + ".pub");
    }
    await run(desktop, owner, workspace, dropReply, restartOwner);
  } finally {
    await desktop.cleanup();
    await stopHost();
    if (paired) await owner.cleanup();
  }
}

for (const paired of [false, true])
  test(`A Codex call started before a follow-up cannot answer it (${paired ? "paired" : "local"})`, async () => {
    await withChat(
      paired,
      async (desktop, owner, workspace, _drop, restart) => {
        await owner.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":false}',
        );
        const chat = await owner.newChat(workspace, "codex");
        const inspect = () =>
          owner.cli<ConversationState>(
            "conversation",
            "inspect",
            "--id",
            chat.id,
          );
        const pane = () => desktop.pane(chat.paneId);
        const input = () =>
          pane().getByRole("textbox", { name: "Message", exact: true });
        await owner.send(chat.id, "Seed the invented task");
        await expect.poll(async () => (await inspect()).status).toBe("ready");
        await owner.configureManagedCodex({ startEarlierMessengerCall: true });
        const file = path.join(
          owner.recording + ".sessions",
          chat.nativeId + ".queue.json",
        );
        await writeFile(
          file + ".tmp",
          JSON.stringify({ id: "external", text: "[detached-ordinary-post]" }),
        );
        await rename(file + ".tmp", file);
        await expect(
          pane().getByRole("button", { name: "Stop", exact: true }),
        ).toBeVisible();
        await expect(
          pane().getByText("[detached-ordinary-post]", { exact: true }),
        ).toBeVisible();
        await expect
          .poll(async () =>
            (await owner.records()).some(
              (r) => r.event === "detached-ordinary-post-waiting",
            ),
          )
          .toBe(true);
        await input().fill("Show the invented status.");
        await input().press("Enter");
        const accepted = async () =>
          (await inspect()).turns!.at(-1)?.acceptedInputId;
        await expect.poll(accepted).toBeTruthy();
        const inputId = await accepted();
        await owner.configureManagedCodex({
          releaseDetachedOrdinaryPost: true,
          detachedMixedReplies: true,
        });
        await expect.poll(async () => (await inspect()).status).toBe("ready");
        expect(
          (await owner.records()).find(
            (r) => r.event === "earlier-messenger-call",
          ),
        ).toMatchObject({ rejected: true });
        const verify = async () => {
          const saved = (await inspect()).messengerMessages;
          expect(saved).toHaveLength(2);
          expect(saved?.[1]?.coveredInputId).toBe(inputId);
          for (const label of ["first", "second"])
            await expect(
              pane().getByText(
                "Invented " + label + " checkpoint from the detached owner.",
                { exact: true },
              ),
            ).toHaveCount(1);
        };
        await verify();
        await restart();
        await verify();
        await input().press("z");
        await expect(input()).toHaveValue("z");
      },
    );
  });

for (const paired of [false, true])
  test(`Background chat draft keeps the active composer and selection (${paired ? "paired" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const { paneId } = await owner.newChat(workspace, "codex");
      const pane = desktop.pane(paneId);
      await expect(pane).toHaveAttribute("data-view-kind", "conversation");
      const input = pane.getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Keep old text");
      await input.evaluate((e: HTMLTextAreaElement) =>
        e.setSelectionRange(5, 8, "backward"),
      );
      const selection = () =>
        input.evaluate((e: HTMLTextAreaElement) => [
          e.selectionStart,
          e.selectionEnd,
        ]);
      expect(await selection()).toEqual([5, 8]);
      const draft = async (...flags: string[]) =>
        owner.cli<{ paneId: string }>(
          "conversation",
          "draft",
          "--workspace",
          workspace,
          ...flags,
        );
      for (const flags of [[], ["--source-pane", paneId]]) {
        const background = await draft(...flags, "--focus", "false");
        await expect(
          desktop.page.locator(`[data-tab-id="${background.paneId}"]`),
        ).toBeVisible();
        expect((await owner.workspace(workspace)).activePaneId).toBe(paneId);
        await expect(input).toBeFocused();
        expect(await selection()).toEqual([5, 8]);
      }
      if (process.platform === "linux")
        await promisify(execFile)("xdotool", ["type", "new"]);
      else await desktop.page.keyboard.type("new");
      await expect(input).toHaveValue("Keep new text");
      await expect
        .poll(
          async () =>
            (await owner.cli<AppState>("state")).workspaces.find(
              (w) => w.id === workspace,
            )?.chatDrafts?.[paneId]?.text,
        )
        .toBe("Keep new text");
      const foreground = await draft();
      await expect(
        desktop.pane(foreground.paneId).locator(".composer textarea"),
      ).toBeVisible();
      expect((await owner.workspace(workspace)).activePaneId).toBe(
        foreground.paneId,
      );
      expect(await owner.prompts()).toHaveLength(0);
    });
  });

for (const paired of [false, true])
  test(`Background file open keeps the chat selected (${paired ? "paired Linux" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const current = await owner.newChat(workspace, "codex");
      const input = desktop
        .pane(current.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
      const open = (file: string, ...options: string[]) =>
        owner.cli<{ paneId: string }>(
          "file",
          "open",
          "--workspace",
          workspace,
          "--path",
          file,
          ...options,
        );
      const chart = path.join(owner.folders[0], "chart.png");
      const report = path.join(owner.folders[0], "report.pdf");
      await writeFile(owner.file, "File content");
      await writeFile(chart, messengerChart);
      await writeFile(report, fixturePdf());
      await input.fill("Keep editing");
      await input.press("Home");
      await input.press("Shift+ArrowRight");
      const background = async (file: string) => {
        const { paneId } = await open(file, "--focus", "false");
        await expect(
          desktop.page.locator(`[role="tab"][data-tab-id="${paneId}"]`),
        ).toHaveAttribute("aria-selected", "false");
        expect((await owner.workspace(workspace)).activePaneId).toBe(
          current.paneId,
        );
        await expect(input).toBeFocused();
        expect(
          await input.evaluate((e: HTMLTextAreaElement) => [
            e.selectionStart,
            e.selectionEnd,
          ]),
        ).toEqual([0, 1]);
        return paneId;
      };
      for (const file of [owner.file, chart]) {
        const paneId = await background(file);
        expect(await background(file)).toBe(paneId);
      }
      await background(report);
      if (process.platform === "linux")
        await promisify(execFile)("xdotool", ["type", "x"]);
      else await desktop.page.keyboard.type("x");
      await expect(input).toHaveValue("xeep editing");

      const launcher = await owner.cli<{ paneId: string }>(
        "pane",
        "new",
        "--workspace",
        workspace,
      );
      await open(owner.file, "--focus", "false");
      await open(chart, "--focus", "false");
      expect((await owner.workspace(workspace)).activePaneId).toBe(
        launcher.paneId,
      );
      const { paneId } = await open(owner.file, "--focus", "true");
      expect((await owner.workspace(workspace)).activePaneId).toBe(paneId);
      await expect(desktop.pane(paneId).locator(".file-editor")).toHaveValue(
        "File content",
      );
    });
  });

for (const paired of [false, true])
  test(`Markdown switches in place with a live side view (${paired ? "paired" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const page = desktop.page;
      await writeFile(
        path.join(desktop.data, "keymap.json"),
        JSON.stringify({ "files.preview": ["Ctrl+Alt+9"] }),
      );
      for (const [index, file] of ["Notes.md", "Plan.markdown"].entries()) {
        const filePath = path.join(owner.folders[0], file);
        const original = "# Saved";
        await writeFile(filePath, original);
        const { paneId } = await owner.cli<{ paneId: string }>(
          "file",
          "open",
          "--workspace",
          workspace,
          "--path",
          filePath,
          "--source-pane",
          (await owner.workspace(workspace)).activePaneId,
          "--focus",
          "true",
        );
        const host = desktop.pane(paneId);
        const editor = host.locator(".file-editor");
        await expect(editor).toHaveValue(original);
        const draft =
          "# Draft " +
          file +
          "\n\n" +
          "| Station | Platform | Stops |\n| :--- | :---: | ---: |\n| Harbor | A | 12 |\n| Lake | B | 4 |\n\n" +
          Array.from({ length: 120 }, (_, i) => "Line " + i + "\n").join("\n");
        await editor.fill(draft);
        await editor.evaluate((e: HTMLTextAreaElement) => {
          const start = e.value.indexOf("Line 60");
          e.setSelectionRange(start, start + 7, "backward");
          e.scrollTop = 2820;
        });
        const selection = () =>
          editor.evaluate((e: HTMLTextAreaElement) => [
            e.selectionStart,
            e.selectionEnd,
            e.selectionDirection,
            e.scrollTop,
          ]);
        const before = await selection();
        const layout = async () => (await owner.workspace(workspace)).groups;
        const groups = await layout();
        expect(groups[index].activePaneId).toBe(paneId);
        const eye = page.locator(
          `.tab-group[data-group-id="${groups[index].id}"] [data-action="preview"]`,
        );
        await eye.click();
        await expect(
          host.frameLocator("iframe").getByRole("heading"),
        ).toHaveText("Draft " + file);
        await expect(eye).toHaveAttribute("aria-pressed", "true");
        expect(await layout()).toEqual(groups);
        await page.screenshot({
          path: info.outputPath("reading-" + index + ".png"),
        });
        const table = host.frameLocator("iframe").getByRole("table");
        await expect(table).toHaveCSS("border-collapse", "collapse");
        await expect(table.getByRole("cell", { name: "12" })).toHaveCSS(
          "text-align",
          /right$/,
        );
        const cells = table.locator("th, td");
        await expect(cells).toHaveCount(9);
        expect(
          await cells.evaluateAll((nodes) =>
            nodes.every((cell) => {
              const style = getComputedStyle(cell);
              return (
                style.border === "1px solid rgb(69, 75, 87)" &&
                parseFloat(style.paddingLeft) > 0
              );
            }),
          ),
        ).toBe(true);
        await eye.click();
        await expect(editor).toBeFocused();
        expect(await selection()).toEqual(before);
        await page.keyboard.press("Control+Alt+9");
        await expect(
          host.frameLocator("iframe").getByRole("heading"),
        ).toHaveText("Draft " + file);
        await desktop.command("Toggle Markdown preview");
        await expect(editor).toBeFocused();
        expect(await selection()).toEqual(before);
        await page.screenshot({
          path: info.outputPath("selection-" + index + ".png"),
        });
        await page.keyboard.type("edited");
        await expect(editor).toHaveValue(draft.replace("Line 60", "edited"));
        await page
          .locator(`[data-tab-id="${paneId}"]`)
          .click({ button: "right" });
        const side = page.getByText("Open Preview to the Side", {
          exact: true,
        });
        await expect(side).toBeVisible();
        await page.screenshot({
          path: info.outputPath("menu-" + index + ".png"),
        });
        await side.click();
        const preview = page.frameLocator(".markdown-preview iframe");
        await expect(
          preview.getByText("edited", { exact: true }),
        ).toBeVisible();
        await expect(editor).toBeFocused();
        const split = await layout();
        const opposite = split[1 - index].activePaneId;
        expect(split[index].activePaneId).toBe(paneId);
        await desktop.command("Open Preview to the Side");
        await expect(editor).toBeFocused();
        await preview.locator("body").evaluate(() => window.scrollTo(0, 525));
        await page.keyboard.type("x");
        await expect(
          preview.getByText("editedx", { exact: true }),
        ).toBeVisible();
        expect(
          await preview.locator("body").evaluate(() => window.scrollY),
        ).toBe(525);
        expect(
          await desktop.cli(
            "preview",
            "open",
            "--workspace",
            workspace,
            "--path",
            filePath,
            "--source-pane",
            paneId,
            "--beside-source",
            "true",
          ),
        ).toEqual({ paneId: opposite, besideSource: true });
        expect(await layout()).toEqual(split);
        expect(await readFile(filePath, "utf8")).toBe(original);
        await page.screenshot({
          path: info.outputPath("split-" + index + ".png"),
        });
        if (!index)
          await owner.cli(
            "pane",
            "focus",
            "--workspace",
            workspace,
            "--id",
            opposite,
          );
      }
    });
  });

for (const paired of [false, true])
  test(`Overview stays clickable after Save (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const page = desktop.page;
      await owner.cli(
        "workspace",
        "create",
        "--name",
        "Next task",
        "--focus",
        "false",
      );
      const { paneId } = await owner.cli<{ paneId: string }>(
        "file",
        "open",
        "--workspace",
        workspace,
        "--path",
        owner.file,
      );
      const editor = desktop.pane(paneId).locator(".file-editor");
      await editor.fill("Saved text");
      const tab = page.locator(`[data-tab-id="${paneId}"]`);
      await expect(tab).toHaveAccessibleDescription("Unsaved changes");
      const selector = page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      const box = (await selector.boundingBox())!;
      const click = () =>
        page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      const bounds = await editor.boundingBox();
      await desktop.app!.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].webContents.send(
          "cod:release-update",
          {
            version: "0.1.1",
            status: "available",
            restarts: true,
          },
        ),
      );
      const update = page.locator("#pane-visibility .release-update");
      await expect(update).toHaveText("Install 0.1.1 & restart");
      await expect(editor).toBeFocused();
      await editor.press(modifier + "+s");
      await expect(tab).toHaveAttribute("data-modified", "false");
      await click();
      const search = page
        .getByRole("dialog", { name: "Overview", exact: true })
        .getByRole("combobox");
      await expect(search).toBeFocused();
      expect(await readFile(owner.file, "utf8")).toBe("Saved text");
      await desktop.row("Next task").click();
      await expect(selector).toContainText("Next task");
      await page.keyboard.press(modifier + "+Shift+O");
      await desktop.row("Draft recovery").click();
      await expect(editor).toBeFocused();
      expect(await editor.boundingBox()).toEqual(bounds);
      await page.keyboard.press("End");
      await page.keyboard.press("x");
      await expect(editor).toHaveValue("Saved textx");
      await page.keyboard.press(modifier + "+s");
      await expect(tab).toHaveAttribute("data-modified", "false");
      await expect(page.locator(".app-notices")).toBeHidden();
      await page.screenshot({ path: info.outputPath("quiet-save.png") });
      await desktop.command("Reopen closed workspace");
      await search.press("Escape");
      const notice = page.locator(".app-notices #status");
      await expect(notice).toContainText("No closed workspace");
      await expect(update).toBeVisible();
      expect(await selector.boundingBox()).toEqual(box);
      await page.screenshot({ path: info.outputPath("overview-notice.png") });
      await click();
      await expect(search).toBeFocused();
      await desktop.row("Next task").click();
      await expect(selector).toContainText("Next task");
    });
  });

// The release pass supplies a trusted previous tag. Regular CI runs only the current build.
if (existsSync("tests/previous.tar"))
  test.describe("Desktop upgrade", () => {
    // Both journeys share the previous release built in beforeAll.
    test.describe.configure({ mode: "default" });
    let root: string;
    test.beforeAll(async () => {
      root = await mkdtemp(path.resolve("previous-release-"));
      execFileSync("tar", ["-xf", "tests/previous.tar", "-C", root]);
      await symlink(
        path.resolve("node_modules"),
        path.join(root, "node_modules"),
      );
      execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root });
    });
    test.afterAll(async () => {
      if (root) await rm(root, { recursive: true, force: true });
    });

    for (const prior of ["local", "remote"])
      test("Upgrade desktop only " + prior, async () => {
        test.setTimeout(110000);
        await withChat(
          true,
          async (desktop, owner, workspace, relay) => {
            const ui = () =>
              desktop.page.evaluate(
                async () =>
                  (await window.cod.invoke({ op: "state" })) as AppState,
              );
            const title = () =>
              desktop.page.getByRole("button", {
                name: "Overview",
                exact: true,
              });
            const connected = () =>
              expect
                .poll(
                  async () => {
                    const link = (await ui()).remoteWorkspace;
                    return link?.connected && link.reviewAccess;
                  },
                  {
                    timeout: 22000,
                  },
                )
                .toBe(true);
            await connected();

            if ((await ui()).activeWorkspaceId !== workspace)
              await openHostedWorkspace(desktop, workspace);
            const chat = await owner.newChat(workspace, "codex");
            const message = () =>
              desktop
                .pane(chat.paneId)
                .getByRole("textbox", { name: "Message", exact: true });
            const draft = async () =>
              (await owner.cli<AppState>("state")).workspaces.find(
                (w) => w.id === workspace,
              )?.chatDrafts?.[chat.paneId]?.text;
            await message().fill("Unsent");
            await expect.poll(draft).toBe("Unsent");
            if (prior === "local") {
              await desktop.overview();
              await desktop.row("Local task").click();
            }
            await expect(title()).toContainText(
              prior === "local" ? "Local task" : "Draft recovery",
            );
            await desktop.stop();
            // The relay bootstrap loads the candidate desktop on every subsequent launch.
            desktop.root = process.cwd();
            await desktop.start();
            await expect(title()).toHaveText("Local task");
            await connected();
            await expect(title()).toHaveText("Local task");
            await openHostedWorkspace(desktop, workspace);
            await expect(message()).toHaveValue("Unsent");
            await message().press("End");
            await desktop.page.keyboard.type("x");
            await expect.poll(draft).toBe("Unsentx");
            const drop = async () => {
              await writeFile(relay + ".offline", "");
              await desktop.app!.evaluate(() =>
                process.emit("cod-test-stop-forward"),
              );
              await expect
                .poll(async () => (await ui()).remoteWorkspace?.connected)
                .toBe(false);
            };
            await drop();
            // Vary the last edit across the outage. A later keystroke can mask a lost save.
            if (prior === "remote") {
              await desktop.page.keyboard.type("y");
              await expect(message()).toHaveValue("Unsentxy");
              await expect
                .poll(() => existsSync(relay + ".failures"))
                .toBe(true);
            }
            await unlink(relay + ".offline");
            await connected();
            await expect(message()).toBeFocused();
            if (prior === "local") {
              await expect(message()).toHaveValue("Unsentx");
              await desktop.page.keyboard.type("y");
            }
            await expect.poll(draft).toBe("Unsentxy");
            await drop();
            await desktop.stop();
            await desktop.start();
            await desktop.overview();
            await expect(desktop.row("Draft recovery")).toBeVisible();
            await expect(desktop.row("Other project")).toBeVisible();
            await desktop.page.keyboard.press("Escape");
            await unlink(relay + ".offline");
            await connected();
            await expect(title()).toHaveText("Local task");
            await openHostedWorkspace(desktop, workspace);
            await expect(message()).toHaveValue("Unsentxy");
            await desktop.command("Disconnect Linux host");
            await expect(title()).toHaveText("Local task");
            await desktop.stop();
            await writeFile(relay + ".offline", "");
            await rm(relay + ".failures", { force: true });
            await desktop.start();
            await desktop.overview();
            await expect(desktop.row("Draft recovery")).toBeVisible();
            expect((await ui()).remoteWorkspace).toBeUndefined();
            // Observe a full first retry interval while every relay attempt leaves a marker.
            await desktop.page.waitForTimeout(3300);
            await expect(access(relay + ".failures")).rejects.toThrow();
            await unlink(relay + ".offline");
            const connect = desktop.page.getByRole("button", {
              name: "Connect to invented-linux",
              exact: true,
            });
            await connect.press("Enter");
            await connected();
            await expect(title()).toHaveText("Local task");
            await openHostedWorkspace(desktop, workspace);
            await expect(message()).toHaveValue("Unsentxy");
            await message().press("End");
            await desktop.page.keyboard.type("z");
            await expect.poll(draft).toBe("Unsentxyz");
            expect(await owner.prompts()).toHaveLength(0);
          },
          undefined,
          root,
        );
      });
  });

async function cancelUnsavedQuit(desktop: ChatApp) {
  await desktop.app!.evaluate(({ app }) => {
    (globalThis as any).quitChoice = "Cancel";
    app.quit();
  });
  await expect
    .poll(() => desktop.app!.evaluate(() => (globalThis as any).quitDialog))
    .toMatchObject({
      message: "A chat draft may not be saved",
      buttons: ["Quit Anyway", "Cancel"],
      defaultButton: "Cancel",
    });
  await desktop.app!.evaluate(() => {
    delete (globalThis as any).quitChoice;
  });
}

for (const phase of ["online", "offline", "external edit", "submitted"])
  test(`New conversation retains same-pane edits through a delayed chat snapshot (${phase})`, async () => {
    await withChat(true, async (desktop, owner, workspace, relay) => {
      await writeFile(relay + ".hold-state", "");
      const { id, paneId } = await owner.newChat(workspace, "codex");
      const pane = desktop.pane(paneId);
      const input = pane.getByRole("textbox", { name: "Message", exact: true });
      const saved = async () =>
        (await owner.cli<AppState>("state")).workspaces.find(
          (w) => w.id === workspace,
        )?.chatDrafts?.[paneId]?.text;
      await expect(pane).toHaveAttribute("data-view-kind", "draft-chat");
      await input.fill("Unsent");
      await expect.poll(saved).toBe("Unsent");
      await input.press("End");
      const offline = phase === "offline";
      if (phase === "external edit")
        await owner.cli(
          "conversation",
          "composer",
          "--workspace",
          workspace,
          "--pane-id",
          paneId,
          "--text",
          "Other writer",
        );
      if (phase === "submitted") {
        await owner.send(id, "Unsent");
        await expect.poll(() => owner.prompts()).toHaveLength(1);
      }
      if (offline) {
        await writeFile(relay + ".offline", "");
        await desktop.app!.evaluate(() =>
          process.emit("cod-test-stop-forward"),
        );
        await expect(
          desktop.page.getByRole("button", { name: "Overview", exact: true }),
        ).toContainText("disconnected");
        await desktop.page.keyboard.type("x");
        await expect(input).toHaveValue("Unsentx");
        await unlink(relay + ".offline");
      }
      await unlink(relay + ".hold-state");
      await expect(pane).toHaveAttribute("data-view-kind", "conversation");
      await expect(input).toBeFocused();
      if (phase === "submitted") {
        await expect(input).toHaveValue("");
        await desktop.page.keyboard.type("y");
        await expect.poll(saved).toBe("y");
        expect(await owner.prompts()).toHaveLength(1);
        return;
      }
      if (phase === "external edit") {
        await expect(input).toHaveValue("Other writer");
        await input.press("End");
        await desktop.page.keyboard.type("y");
        await expect.poll(saved).toBe("Other writery");
        expect(await owner.prompts()).toHaveLength(0);
        return;
      }
      await expect(input).toHaveValue(offline ? "Unsentx" : "Unsent");
      if (!offline) await desktop.page.keyboard.type("x");
      await expect.poll(saved).toBe("Unsentx");
      await desktop.page.keyboard.type("y");
      await expect.poll(saved).toBe("Unsentxy");
      expect(await owner.prompts()).toHaveLength(0);
    });
  });

test("A missing Linux state delta restores pairing, workspace and draft focus", async () => {
  await withChat(true, async (desktop, owner, workspace, relay) => {
    const { paneId } = await owner.newChat(workspace, "codex");
    await expect(desktop.pane(paneId)).toHaveAttribute(
      "data-view-kind",
      "conversation",
    );
    const message = () =>
      desktop
        .pane(paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    const saved = async () =>
      (await owner.cli<AppState>("state")).workspaces.find(
        (w) => w.id === workspace,
      )?.chatDrafts?.[paneId]?.text;
    const link = () =>
      desktop.page.evaluate(
        async () =>
          (await window.cod.invoke<AppState>({ op: "state" })).remoteWorkspace,
      );
    await message().fill("Unsent");
    await expect.poll(saved).toBe("Unsent");
    const first = (await link())!.connection!.serial;
    const skip = relay + ".skip-delta";
    await writeFile(skip, "");
    const setName = (name: string) =>
      owner.cli("workspace", "rename", "--id", workspace, "--name", name);
    await setName("First");
    await expect
      .poll(() =>
        access(skip).then(
          () => false,
          () => true,
        ),
      )
      .toBe(true);
    await setName("Second");
    await expect
      .poll(async () => (await link())?.connection?.serial)
      .toBeGreaterThan(first);
    await expect
      .poll(link)
      .toMatchObject({ connected: true, reviewAccess: true });
    await expect(
      desktop.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText("Second (invented-linux)");
    await expect(message()).toHaveValue("Unsent");
    await expect(message()).toBeFocused();
    await message().press("End");
    await desktop.page.keyboard.type("x");
    await expect.poll(saved).toBe("Unsentx");
    expect(await owner.prompts()).toHaveLength(0);
  });
});

test("Offline chat edit survives reconnect and quit without another key", async () => {
  await withChat(true, async (desktop, owner, workspace, relay) => {
    const { paneId } = await owner.newChat(workspace, "codex");
    await expect(desktop.pane(paneId)).toHaveAttribute(
      "data-view-kind",
      "conversation",
    );
    const message = () =>
      desktop
        .pane(paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    const saved = async () =>
      (await owner.cli<AppState>("state")).workspaces.find(
        (w) => w.id === workspace,
      )?.chatDrafts?.[paneId]?.text;
    const link = () =>
      desktop.page.evaluate(
        async () =>
          (await window.cod.invoke<AppState>({ op: "state" })).remoteWorkspace,
      );
    await message().fill("Unsent");
    await expect.poll(saved).toBe("Unsent");
    await message().press("End");
    await writeFile(relay + ".offline", "");
    await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
    await expect.poll(async () => (await link())?.connected).toBe(false);
    await expect(message()).toBeFocused();
    await desktop.page.keyboard.type("x");
    await cancelUnsavedQuit(desktop);
    await expect(message()).toHaveValue("Unsentx");
    expect(await saved()).toBe("Unsent");
    await unlink(relay + ".offline");
    await expect
      .poll(link)
      .toMatchObject({ connected: true, reviewAccess: true });
    await expect.poll(saved).toBe("Unsentx");
    await expect(message()).toBeFocused();
    await desktop.quitWithChoice("Stop");
    await desktop.start();
    await expect
      .poll(link)
      .toMatchObject({ connected: true, reviewAccess: true });
    await openHostedWorkspace(desktop, workspace);
    await expect(message()).toHaveValue("Unsentx");
    await expect(message()).toBeFocused();
    await message().press("End");
    await desktop.page.keyboard.type("y");
    await expect.poll(saved).toBe("Unsentxy");
    expect(await owner.prompts()).toHaveLength(0);
  });
});

for (const replace of [false, true])
  test(`Initial chat identity on reconnect (${replace ? "changed owner" : "same owner"})`, async () => {
    await withChat(true, async (desktop, owner, workspace, relay) => {
      // Let the host publish the starting pane before it coalesces the ready snapshot.
      await owner.configureManagedCodex({ initializeDelayMs: 600 });
      const starting = relay + ".starting";
      await writeFile(starting, "");
      const chat = await owner.newChat(workspace, "codex");
      expect(chat.nativeId).toBeTruthy();
      await expect
        .poll(() =>
          access(starting).then(
            () => false,
            () => true,
          ),
        )
        .toBe(true);
      const pane = desktop.pane(chat.paneId);
      const input = pane.getByRole("textbox", { name: "Message", exact: true });
      await expect(input).toHaveValue("");
      await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
      const overview = desktop.page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      await expect(overview).toContainText("disconnected");
      if (replace)
        await desktop.app!.evaluate(({ ipcMain }) => {
          const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
          const gate = new Promise<void>((resolve) =>
            ipcMain.once("release-connect", () => resolve()),
          );
          ipcMain.removeHandler("cod:invoke");
          ipcMain.handle("cod:invoke", async (evt, request) => {
            if (request.op === "remote.reconnect-current") await gate;
            return original(evt, request);
          });
        });
      const text = "Keep the first message";
      await input.fill(text);
      await input.press("Enter");
      if (replace) {
        const cancel = pane.getByRole("button", { name: "Cancel send" });
        await expect(cancel).toBeVisible();
        await desktop.page.evaluate(
          async (options) =>
            window.cod.invoke({
              op: "workspace.connect",
              alias: "replacement-linux",
              ...options,
            }),
          {
            socketPath: owner.socket,
            publicKey: path.join(
              desktop.temporary,
              "invented-composer-key.pub",
            ),
          },
        );
        await expect(overview).toHaveText("Untitled");
        await openHostedWorkspace(desktop, workspace);
        await expect(overview).toContainText("replacement-linux");
        await desktop.app!.evaluate(({ ipcMain }) =>
          ipcMain.emit("release-connect"),
        );
        await expect(cancel).toBeHidden();
        await expect(input).toHaveValue(text);
        expect(await owner.prompts()).toHaveLength(0);
      } else {
        await expect.poll(() => owner.prompts()).toHaveLength(1);
        expect((await owner.inspect(chat.id)).nativeId).toBe(chat.nativeId);
        expect(JSON.stringify(await owner.prompts())).toContain(text);
        await expect(input).toBeFocused();
        await desktop.page.keyboard.type("x");
        await expect(input).toHaveValue("x");
      }
    });
  });

for (const paired of [false, true]) {
  test(`Claude replays literal interruption prompts (${paired ? "paired Linux" : "local"})`, async () => {
    test.setTimeout(75_000);
    const model = await loopbackModel();
    const nativeId = randomUUID();
    const literal = "[Request interrupted by user]";
    const tool = "[Request interrupted by user for tool use]";
    try {
      await withChat(
        paired,
        async (desktop, owner, workspace, _relay, restartOwner) => {
          const chat = await owner.cli<Chat>(
            "conversation",
            "resume",
            "--workspace",
            workspace,
            "--provider",
            "claude",
            "--native-id",
            nativeId,
            "--cwd",
            owner.folders[0],
          );
          const pane = () => desktop.pane(chat.paneId);
          const userMessages = async () =>
            (await owner.inspect(chat.id)).messages
              .filter(({ role }) => role === "user")
              .map(({ id, text }) => ({ id, text }));
          await expect(pane()).toContainText(literal);
          expect(model.requests).toBe(2);
          const send = async (text: string) => {
            const input = pane().getByRole("textbox", {
              name: "Message",
              exact: true,
            });
            const before = model.requests;
            await input.fill(text);
            await input.press("Enter");
            await expect(pane()).toContainText(text);
            await expect.poll(() => model.requests).toBe(before + 1);
            await expect
              .poll(async () => (await owner.inspect(chat.id)).status)
              .toBe("ready");
          };
          await send(tool);
          const original = await userMessages();
          expect(original.map(({ text }) => text)).toEqual([
            "Initial question",
            literal,
            tool,
          ]);
          await restartOwner();
          if (paired)
            await expect
              .poll(() =>
                desktop.page.evaluate(
                  async () =>
                    ((await window.cod.invoke({ op: "state" })) as AppState)
                      .remoteWorkspace,
                ),
              )
              .toMatchObject({
                connected: true,
                reviewAccess: true,
                providers: { claude: "ready" },
              });
          await expect(pane()).toContainText(tool);
          expect(model.requests).toBe(3);
          await send(followUp);
          await expect(pane()).toContainText(followUpReply);
          expect((await owner.inspect(chat.id)).nativeId).toBe(nativeId);
          expect((await userMessages()).slice(0, 3)).toEqual(original);
          expect(model.requests).toBe(4);
        },
        async (owner) => {
          const profile = path.join(owner.temporary, "literal-claude");
          const directory = path.join(profile, "cod-integration");
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await writeFile(path.join(directory, "claude-native"), "native\n", {
            mode: 0o600,
          });
          const executable = path.resolve(
            "node_modules",
            "@anthropic-ai",
            `claude-agent-sdk-${process.platform}-${process.arch}`,
            "claude",
          );
          Object.assign(owner.environment, {
            COD_CLAUDE_EXECUTABLE: executable,
            CLAUDE_CONFIG_DIR: profile,
            ANTHROPIC_AUTH_TOKEN: "invented-loopback-token",
            ANTHROPIC_BASE_URL: model.endpoint,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          });
          const options = {
            cwd: owner.folders[0],
            env: owner.environment,
            timeout: 15_000,
          };
          await promisify(execFile)(
            executable,
            ["--print", "--session-id", nativeId, "Initial question"],
            options,
          );
          await promisify(execFile)(
            executable,
            ["--print", "--resume", nativeId, literal],
            options,
          );
        },
      );
    } finally {
      await model.close();
    }
  });

  test(`Inline file comments keep the anchor without repeating the line (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const chat = await owner.newChat(workspace, "codex");
      const file = path.join(owner.folders[0], "notes.md");
      await writeFile(file, "# Scope\r\n\r\nConfirm the next step.\r\n");
      const { paneId } = await owner.cli<{ paneId: string }>(
        "review",
        "open-document",
        "--workspace",
        workspace,
        "--path",
        file,
        "--conversation",
        chat.id,
      );
      const pane = desktop.pane(paneId);
      const line = pane.locator('[data-source-line="3"]');
      await line.hover();
      await pane
        .getByRole("button", { name: "Add comment to line 3", exact: true })
        .click();
      const input = pane.getByRole("textbox", { name: "Comment", exact: true });
      await input.fill("Who owns this?");
      await input.press(modifier + "+Enter");
      const card = pane.getByLabel("Draft comment", { exact: true });
      await expect(line.locator("+ .review-comment")).toHaveText(
        "Who owns this?",
      );
      await expect(card).toHaveAccessibleDescription("Line 3");
      await desktop.page.screenshot({
        path: info.outputPath("compact-source.png"),
      });
      await card.click();
      await expect(input).toBeFocused();
      await input.fill("Please add an owner.");
      await expect(card).toHaveCount(0);
      await input.press(modifier + "+Enter");
      await expect(card).toBeFocused();
      await pane.locator("[data-preview-toggle]").click();
      const preview = pane.getByRole("document", { name: "Review preview" });
      await expect(
        preview.getByLabel("Draft comment", { exact: true }),
      ).toHaveText("Please add an owner.");
      await desktop.page.screenshot({
        path: info.outputPath("compact-preview.png"),
      });
      await card.press("Enter");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Please add an owner.");
      await pane.getByRole("button", { name: "Cancel comment" }).click();
      await expect(card).toBeFocused();
      await card.getByRole("button", { name: "Delete comment" }).press("Enter");
      await expect(card).toHaveCount(0);
      await expect(preview).toBeFocused();
      await expect(input).toBeHidden();

      await preview.getByText("Confirm the next step.").click();
      await preview.press("Home");
      await preview.press("ArrowUp");
      await preview.press(modifier + "+Shift+M");
      await expect(input).toBeFocused();
      await expect(input).toHaveAccessibleDescription("Scope");
      await desktop.page.keyboard.type("Clarify scope");
      await input.press(modifier + "+Enter");
      await expect(preview).toBeFocused();
      await expect(card).toHaveAccessibleDescription("Line 1");
      await expect(card).toContainText("Clarify scope");
      await card.press("Enter");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Clarify scope");
    });
  });
  test(`Busy Review feedback follows normal completion once (${paired ? "paired Linux" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const chat = await owner.newChat(workspace, "codex");
      const file = path.join(owner.folders[0], "plan.txt");
      await writeFile(file, "Approval target");
      const review = await owner.cli<ReviewSummary & { paneId: string }>(
        "review",
        "open-document",
        "--workspace",
        workspace,
        "--path",
        file,
        "--conversation",
        chat.id,
      );
      const pane = desktop.pane(review.paneId);
      await pane
        .getByRole("textbox", { name: "Review source", exact: true })
        .press(`${modifier}+Shift+M`);
      const comment = pane.getByRole("textbox", {
        name: "Comment",
        exact: true,
      });
      await comment.fill("Keep the plan");
      await comment.press(`${modifier}+Enter`);
      await expect(
        pane.getByLabel("Draft comment", { exact: true }),
      ).toContainText("Keep the plan");
      await owner.configureManagedCodex({ finalDelayMs: 2400 });
      await owner.send(chat.id, "Finish an ordinary turn");
      await expect
        .poll(async () => (await owner.inspect(chat.id)).status)
        .toBe("working");
      await pane
        .getByRole("button", { name: "Send feedback", exact: true })
        .click();
      const status = pane.getByRole("region", { name: "Delivery status" });
      await expect(status).toContainText("Feedback queued");
      const submission = async () =>
        (await owner.cli<ReviewSummary>("review", "inspect", "--id", review.id))
          .rounds[0].submission!;
      const frozen = await submission();
      expect(await owner.prompts()).toHaveLength(1);
      await owner.cli("conversation", "show", "--id", chat.id);
      const input = desktop
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Another draft");
      await expect.poll(() => owner.prompts()).toHaveLength(2);
      // A manual delivery overlapping the automatic native turn must join or return.
      await owner.cli(
        "review",
        "deliver",
        "--id",
        review.id,
        "--round",
        review.currentRoundId,
      );
      await expect
        .poll(async () => (await submission()).delivery.status)
        .toBe("acknowledged");
      expect(await submission()).toMatchObject({
        id: frozen.id,
        requestId: frozen.requestId,
        envelope: frozen.envelope,
      });
      expect((await owner.inspect(chat.id)).nativeId).toBe(chat.nativeId);
      const prompts = await owner.prompts();
      expect(prompts).toHaveLength(2);
      expect(JSON.stringify(prompts[1].message?.params)).toContain(
        JSON.stringify(frozen.envelope),
      );
      await expect(input).toBeFocused();
      await desktop.page.keyboard.type("x");
      await expect(input).toHaveValue("Another draftx");
      await owner.cli("review", "show", "--id", review.id);
      await expect(status).toContainText("Feedback sent");
    });
  });
  test(`Chat action errors share the chat column (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const page = desktop.page;
      await desktop.cli(
        "settings",
        "update",
        "--values",
        JSON.stringify({ "chat.maxWidth": 480 }),
      );
      await owner.configureManagedCodex({
        options: true,
        multipleModels: true,
      });
      const chat = await owner.newChat(workspace, "codex");
      const pane = desktop.pane(chat.paneId);
      const composer = pane.locator(".composer");
      const alert = pane.getByRole("alert");
      const model = pane.getByRole("button", { name: "Model", exact: true });
      await desktop.app!.evaluate(({ ipcMain }) => {
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        const failures = new Set([
          "conversation.permission",
          "conversation.option",
        ]);
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (failures.delete(request.op))
            throw new Error(
              "Cannot apply " + request.op + " " + "sample".repeat(16),
            );
          return original(event, request);
        });
      });
      const check = async (name: string) => {
        await expect(alert).toContainText(
          name === "model" ? "conversation.option" : "conversation.permission",
        );
        await page.screenshot({ path: info.outputPath(name + ".png") });
        const box = await composer.boundingBox();
        const text = await alert.evaluate((e) => {
          const range = document.createRange();
          range.selectNodeContents(e);
          return {
            x: range.getClientRects()[0].left,
            right: range.getBoundingClientRect().right,
          };
        });
        expect(text.x).toBeCloseTo(box!.x, 0);
        expect(text.right).toBeLessThanOrEqual(box!.x + box!.width + 1);
      };
      await expect(model).toHaveText("Fixture model");
      await model.click();
      await page
        .getByRole("dialog", { name: "Actions", exact: true })
        .getByRole("button", { name: "Alternate fixture", exact: true })
        .click();
      await check("model");
      await owner.send(chat.id, "Synthetic approval [approve]");
      const allow = pane.getByRole("button", {
        name: "Allow once",
        exact: true,
      });
      await allow.press("Enter");
      await check("permission");
      await page.setViewportSize({ width: 390, height: 700 });
      await check("narrow");
      await allow.press("Enter");
      await expect(allow).toHaveCount(0);
      await expect(alert).toHaveCount(0);
    });
  });
  test(`One Enter recovers failed draft saves beside the composer (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace, dropReply) => {
      const { paneId } = await owner.cli<{ paneId: string }>(
        "conversation",
        "draft",
        "--workspace",
        workspace,
      );
      const page = desktop.page;
      const pane = desktop.pane(paneId);
      const input = pane.getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      const retry = pane.getByRole("button", { name: "Retry save" });
      const overview = page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      const saved = async () =>
        (await owner.cli<AppState>("state")).workspaces.find(
          (w) => w.id === workspace,
        )?.chatDrafts?.[paneId]?.text;
      await expect(input).toBeEnabled();
      await desktop.app!.evaluate(({ ipcMain }, paired) => {
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        const failed = new Set<string>();
        let newDraftWrites = 0;
        const acknowledgement = new Promise<void>((resolve) =>
          ipcMain.once("release-composer-save", () => resolve()),
        );
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (
            request.op === "conversation.composer" &&
            request.text === "Delayed save"
          ) {
            const result = await original(event, request);
            await acknowledgement;
            return result;
          }
          if (
            request.op === "conversation.composer" &&
            (request.text === "Cancel this send" ||
              (request.text === "New draft[Image 1]" &&
                ++newDraftWrites === 1)) &&
            !request.confirmCommittedDraft
          )
            throw new Error("Invented persistent failure");
          if (
            request.op === "conversation.composer" &&
            !request.confirmCommittedDraft &&
            (request.text === "Unsaved first edit" ||
              request.text === "New draft[Image 1]" ||
              (!paired && request.text === "Existing draft[Image 1]")) &&
            !failed.has(request.text)
          ) {
            failed.add(request.text);
            if (request.text === "Existing draft[Image 1]")
              await original(event, request);
            throw new Error("Invented lost write or reply");
          }
          return original(event, request);
        });
      }, paired);
      // The first saved version may belong to another writer, even before
      // this composer has ever received a draft snapshot.
      await input.fill("Unsaved first edit");
      await expect(retry).toBeVisible();
      await cancelUnsavedQuit(desktop);
      await expect(input).toHaveValue("Unsaved first edit");
      await expect(input).toBeFocused();
      await owner.cli(
        "conversation",
        "composer",
        "--workspace",
        workspace,
        "--pane-id",
        paneId,
        "--text",
        "Other writer",
      );
      if (paired) {
        await desktop.cli(
          "settings",
          "update",
          "--values",
          JSON.stringify({ "ui.fontSize": 18 }),
        );
        await page.setViewportSize({ width: 390, height: 650 });
      }
      const conflict = pane.getByRole("region", { name: "Draft conflict" });
      await expect(conflict.getByRole("status")).toContainText(
        "which draft to keep",
      );
      await page.screenshot({ path: info.outputPath("draft-conflict.png") });
      await input.press("Enter");
      await expect(input).toHaveValue("Unsaved first edit");
      expect(await saved()).toBe("Other writer");
      expect(await owner.prompts()).toHaveLength(0);
      await conflict.getByRole("button", { name: "Use saved version" }).click();
      await expect(input).toHaveValue("Other writer");
      await expect(input).toBeFocused();
      await input.fill("Cancel this send");
      await expect(retry).toBeVisible();
      await input.press("Enter");
      const cancel = pane.getByRole("button", { name: "Cancel send" });
      await expect(cancel).toBeVisible();
      await input.press("Enter");
      await input.press("Shift+Tab");
      await expect(cancel).toBeFocused();
      await page.screenshot({ path: info.outputPath("cancel-send.png") });
      await cancel.press("Enter");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Cancel this send");
      // A late successful save must never submit the subsequent edit.
      await input.fill("Delayed save");
      await expect.poll(saved).toBe("Delayed save");
      await input.press("Enter");
      await input.fill("Unsubmitted later text");
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-composer-save"),
      );
      await expect.poll(saved).toBe("Unsubmitted later text");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Unsubmitted later text");
      expect(await owner.prompts()).toHaveLength(0);
      for (const [sent, text] of ["New draft", "Existing draft"].entries()) {
        await input.fill(text);
        await expect.poll(saved).toBe(text);
        if (paired && sent) await writeFile(dropReply, "conversation.composer");
        await input.evaluate((element, image) => {
          const transfer = new DataTransfer();
          transfer.items.add(
            new File(
              [Uint8Array.from(atob(image), (c) => c.charCodeAt(0))],
              "fixture.png",
              { type: "image/png" },
            ),
          );
          element.dispatchEvent(
            new ClipboardEvent("paste", {
              clipboardData: transfer,
              bubbles: true,
            }),
          );
        }, messengerChart.toString("base64"));
        const failure = pane.getByRole("region", {
          name: "Draft save problem",
        });
        await expect(failure.getByRole("status")).toContainText(
          "Couldn’t confirm the save",
        );
        if (paired && sent)
          await expect(pane).toContainText("Sending will reconnect");
        await expect(input).toHaveValue(text + "[Image 1]");
        await expect(overview).toBeVisible();
        await expect(page.locator("#status")).toBeEmpty();
        await page.screenshot({
          path: info.outputPath("draft-retry-" + sent + ".png"),
        });
        expect(await owner.prompts()).toHaveLength(sent);
        await input.press("Enter");
        await expect(input).toHaveValue("");
        await expect
          .poll(async () => (await owner.prompts()).length)
          .toBe(sent + 1);
        await expect
          .poll(
            async () =>
              (await owner.cli<AppState>("state")).conversations.find(
                (c) => c.paneId === paneId,
              )?.status,
          )
          .toBe("ready");
        await expect(input).toBeFocused();
        const posted = (await owner.cli<AppState>("state")).conversations
          .find((c) => c.paneId === paneId)!
          .messages.filter((m) => m.role === "user");
        expect(posted).toHaveLength(sent + 1);
        expect(posted[sent].text).toBe(text + "[Image 1]");
        expect(posted[sent].images).toHaveLength(1);
      }
      await input.press("x");
      await expect.poll(saved).toBe("x");
      expect(await owner.prompts()).toHaveLength(2);

      // Keep submission and the next keystrokes separate even before storage
      // or the provider can acknowledge either operation.
      await desktop.app!.evaluate(({ ipcMain }) => {
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        const saved = new Promise<void>((resolve) =>
          ipcMain.once("release-text-save", () => resolve()),
        );
        const accepted = new Promise<void>((resolve) =>
          ipcMain.once("release-text-send", () => resolve()),
        );
        const followingReply = new Promise<void>((resolve) =>
          ipcMain.once("release-following-reply", () => resolve()),
        );
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (
            request.op === "conversation.composer" &&
            request.text === "Pending writer" &&
            !request.confirmCommittedDraft
          )
            await saved;
          if (
            request.op === "conversation.send" &&
            request.text === "Pending writer"
          )
            await accepted;
          const result = await original(event, request);
          if (request.op === "conversation.composer" && request.following)
            await followingReply;
          return result;
        });
      });
      const submitted = "Pending writer";
      await input.fill(submitted);
      await input.press("Enter");
      const row = pane
        .locator(".chat-message.user")
        .filter({ hasText: submitted });
      await expect(row).toHaveCount(1);
      await expect(input).toHaveValue("");
      await expect(input).toBeFocused();
      await input.press("n");
      await expect(input).toHaveValue("n");
      await page.screenshot({ path: info.outputPath("pending-text.png") });
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-text-save"),
      );
      await expect
        .poll(async () => {
          const draft = (await owner.cli<AppState>("state")).workspaces.find(
            (w) => w.id === workspace,
          )?.chatDrafts?.[paneId];
          return [draft?.text, draft?.localDraft?.text];
        })
        .toEqual([submitted, "n"]);
      expect(await owner.prompts()).toHaveLength(2);
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-text-send"),
      );
      await expect.poll(saved).toBe("n");
      await expect.poll(() => owner.prompts()).toHaveLength(3);
      await expect(row.locator("time")).toHaveCount(1);
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-following-reply"),
      );
      await expect(row).toHaveCount(1);
      await expect(input).toHaveValue("n");
      await expect(input).toBeFocused();
      await input.press("x");
      await expect.poll(saved).toBe("nx");
      await expect
        .poll(
          async () =>
            (await owner.cli<AppState>("state")).conversations.find(
              (c) => c.paneId === paneId,
            )?.status,
        )
        .toBe("ready");
      await desktop.app!.evaluate(({ ipcMain }) => {
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        const refused = new Promise<void>((resolve) =>
          ipcMain.once("refuse-admission", () => resolve()),
        );
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (
            request.op === "conversation.send" &&
            request.text === "Rejected original"
          ) {
            await refused;
            throw new Error("Invented refusal");
          }
          return original(event, request);
        });
      });
      await input.fill("Rejected original");
      await input.press("Enter");
      await expect(input).toHaveValue("");
      await input.fill("Newer draft");
      await expect
        .poll(
          async () =>
            (await owner.cli<AppState>("state")).workspaces.find(
              (w) => w.id === workspace,
            )?.chatDrafts?.[paneId],
        )
        .toMatchObject({
          text: "Rejected original",
          localDraft: { text: "Newer draft" },
        });
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("refuse-admission"),
      );
      await expect(pane).toContainText("Invented refusal");
      await expect(conflict).toBeVisible();
      await expect(input).toHaveValue("Newer draft");
      await conflict.getByRole("button", { name: "Use saved version" }).click();
      await expect(input).toHaveValue("Rejected original");
      await expect(input).toBeFocused();
      expect(await owner.prompts()).toHaveLength(3);

      const queued = pane.getByRole("region", { name: "Queued messages" });
      for (const phase of ["before write", "accepted", "refused"]) {
        const original = "Displaced post " + phase;
        await desktop.app!.evaluate(
          ({ ipcMain }, { phase, original }) => {
            const invoke = (ipcMain as any)._invokeHandlers.get("cod:invoke");
            const gate = new Promise<void>((resolve) =>
              ipcMain.once("release-displaced", () => resolve()),
            );
            const save = new Promise<void>((resolve) =>
              ipcMain.once("release-after-cancel", () => resolve()),
            );
            ipcMain.removeHandler("cod:invoke");
            ipcMain.handle("cod:invoke", async (event, request) => {
              if (
                phase === "accepted" &&
                request.op === "conversation.composer" &&
                request.text === original
              )
                await save;
              if (
                request.op ===
                  (phase === "before write"
                    ? "conversation.composer"
                    : "conversation.send") &&
                request.text === original &&
                !request.confirmCommittedDraft
              ) {
                await gate;
                if (phase === "refused")
                  throw new Error("Invented refusal after external edit");
              }
              return invoke(event, request);
            });
          },
          { phase, original },
        );
        const draft = async () =>
          (await owner.cli<AppState>("state")).workspaces.find(
            (w) => w.id === workspace,
          )?.chatDrafts?.[paneId];
        await input.fill(original);
        await input.press("Enter");
        await expect(input).toHaveValue("");
        await input.press("b");
        if (phase === "accepted") {
          if (paired) await unlink(dropReply + ".hold-state");
          await expect(queued).toHaveCount(0);
          await desktop.app!.evaluate(({ ipcMain }) =>
            ipcMain.emit("release-after-cancel"),
          );
        }
        if (phase !== "before write")
          await expect
            .poll(draft)
            .toMatchObject({ text: original, localDraft: { text: "b" } });
        await owner.cli(
          "conversation",
          "composer",
          "--workspace",
          workspace,
          "--pane-id",
          paneId,
          "--text",
          "Other writer",
        );
        await expect.poll(saved).toBe("Other writer");
        if (phase !== "before write") await expect(conflict).toBeVisible();
        await desktop.app!.evaluate(({ ipcMain }) =>
          ipcMain.emit("release-displaced"),
        );
        if (phase === "accepted") {
          await expect.poll(() => owner.prompts()).toHaveLength(4);
          await expect(queued).toHaveCount(0);
          await expect
            .poll(
              async () =>
                (await owner.cli<AppState>("state")).conversations.find(
                  (c) => c.paneId === paneId,
                )?.status,
            )
            .toBe("ready");
        } else {
          await expect(queued).toContainText(original);
          await expect(queued).toContainText("Queue paused");
          expect(await owner.prompts()).toHaveLength(
            phase === "refused" ? 4 : 3,
          );
        }
        await expect(conflict).toBeVisible();
        await expect(input).toHaveValue("b");
        if (phase === "before write") {
          await page.reload();
          await expect(queued).toContainText(original);
          await expect(input).toHaveValue("b");
        }
        await input.press("End");
        await input.press("x");
        await expect.poll(draft).toMatchObject({
          text: "Other writer",
          localDraft: { text: "bx" },
        });
        if (phase === "refused") {
          await page.reload();
          await expect(queued).toContainText(original);
          await expect(input).toHaveValue("bx");
          await queued.getByRole("button", { name: "Continue queue" }).click();
          await expect.poll(() => owner.prompts()).toHaveLength(5);
          await expect(input).toHaveValue("bx");
          break;
        }
        // The cancellation snapshot can arrive during the next idle save.
        if (paired && phase === "before write")
          await writeFile(dropReply + ".hold-state", "");
        if (phase === "before write")
          await queued
            .getByRole("button", { name: "Cancel queued message" })
            .click();
        await conflict
          .getByRole("button", { name: "Use saved version" })
          .click();
        await expect(input).toHaveValue("Other writer");
      }
      if (paired) {
        await conflict
          .getByRole("button", { name: "Use saved version" })
          .click();
        await expect(input).toHaveValue("Other writer");
        await expect
          .poll(
            async () =>
              (await owner.cli<AppState>("state")).conversations.find(
                (c) => c.paneId === paneId,
              )?.status,
          )
          .toBe("ready");
        // Reload after dispatch while the send is in transit to the host.
        const hold = dropReply + ".hold";
        await writeFile(hold, "conversation.send");
        await input.fill("Already dispatched");
        await input.press("Enter");
        await expect(input).toHaveValue("");
        await input.fill("Next draft");
        await expect
          .poll(() =>
            access(hold + ".seen").then(
              () => true,
              () => false,
            ),
          )
          .toBe(true);
        await expect
          .poll(
            async () =>
              (await owner.cli<AppState>("state")).workspaces.find(
                (w) => w.id === workspace,
              )?.chatDrafts?.[paneId]?.localDraft?.text,
          )
          .toBe("Next draft");
        await page.reload();
        await expect(input).toHaveValue("Next draft");
        await expect(conflict).toBeVisible();
        await input.press("End");
        await input.press("z");
        await expect
          .poll(
            async () =>
              (await owner.cli<AppState>("state")).workspaces.find(
                (w) => w.id === workspace,
              )?.chatDrafts?.[paneId]?.localDraft?.text,
          )
          .toBe("Next draftz");
        await unlink(hold);
        await expect.poll(saved).toBe("Next draftz");
        await expect.poll(() => owner.prompts()).toHaveLength(6);
        await expect(conflict).toHaveCount(0);
        await input.press("End");
        await input.press("x");
        await expect.poll(saved).toBe("Next draftzx");
      }
    });
  });
}

async function prepareHostedCodex(
  linux: ChatApp,
  options: Record<string, unknown> = {},
) {
  const profile = (linux.environment.CODEX_HOME ??= path.join(
    linux.temporary,
    "invented-managed-host-codex",
  ));
  await mkdir(profile, { recursive: true });
  await linux.configureManagedCodex(options);
}

async function installHostedCodex(linux: ChatApp) {
  const profile = [
    "--provider",
    "codex",
    "--profile-path",
    linux.environment.CODEX_HOME,
  ];
  const preview = await linux.cli<{ previewHash: string }>(
    "agent-integration",
    "inspect",
    ...profile,
  );
  await linux.cli(
    "agent-integration",
    "install",
    ...profile,
    "--expected-preview-hash",
    preview.previewHash,
  );
}

test("A saved Codex chat moves to Linux once after a lost reply and restart", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(90_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  for (const runtime of [desktop, linux]) {
    runtime.environment.CODEX_HOME = path.join(
      runtime.temporary,
      "isolated-native",
    );
  }
  await prepareHostedCodex(linux, { portableRollout: true });
  await mkdir(desktop.environment.CODEX_HOME);
  const configureDesktop = (portableReadPath?: string) =>
    desktop.configure({
      codex: {
        portableRollout: true,
        managedMessengerTrust: "trusted",
        portableReadPath,
      },
    });
  await configureDesktop();
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const startHost = () =>
    spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
  let host = startHost();
  const stopHost = async (signal: NodeJS.Signals = "SIGTERM") => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, "exit");
    host.kill(signal);
    await exited;
  };
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    const destination = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented Linux project",
      "--folders",
      JSON.stringify(linux.folders),
    );
    // Keep an attached folder whose directory is no longer available.
    await rm(linux.folders[1], { recursive: true });
    await desktop.start();
    await desktop.installManagedCodex(desktop.environment.CODEX_HOME);
    const source = await desktop.create("Invented desktop project");
    const chat = await desktop.newChat(source, "codex");
    await desktop.send(chat.id, "Invented transfer history");
    await expect
      .poll(async () => (await desktop.inspect(chat.id)).status)
      .toBe("ready");

    const key = path.join(desktop.temporary, "invented-transfer-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    const dropReply = path.join(desktop.temporary, "drop-transfer-reply");
    await installWorkspaceRelay(desktop, dropReply);
    const move = (cwd: string) => [
      "conversation",
      "transfer",
      "--id",
      chat.id,
      "--workspace",
      destination.id,
      "--cwd",
      cwd,
    ];
    await connectAndOpenWorkspace(desktop, linux.socket);
    expect((await desktop.raw(...move(linux.folders[0]))).stderr).toContain(
      "Connect and pair",
    );
    expect(
      (await desktop.cli<AppState>("state")).conversations[0].transfer,
    ).toBeUndefined();
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    const unavailable = await desktop.raw(...move(linux.folders[1]));
    expect(unavailable.code).toBe(1);
    expect(
      (await desktop.cli<AppState>("state")).conversations[0].transfer,
    ).toBeUndefined();
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);
    const rolloutName = path.join(
      "sessions",
      "2026",
      "01",
      "01",
      `rollout-2026-01-01T12-00-00-${chat.nativeId}.jsonl`,
    );
    const localRollout = path.join(desktop.environment.CODEX_HOME, rolloutName);
    const sourceBytes = await readFile(localRollout);
    const sourceWriter = (await desktop.prompts())[0].pid!;
    const localDraft = "Invented draft before preflight";
    await desktop.cli(
      "conversation",
      "composer",
      "--workspace",
      source,
      "--pane-id",
      chat.paneId,
      "--text",
      localDraft,
    );
    const expectPreflightRefusal = async (message: string) => {
      const rejected = await desktop.raw(...move(linux.folders[0]));
      expect(rejected.code).toBe(1);
      expect(rejected.stderr).toContain(message);
      const state = await desktop.cli<AppState>("state");
      expect(state.conversations[0].transfer).toBeUndefined();
      expect(
        state.workspaces.find((workspace) => workspace.id === source)
          ?.chatDrafts?.[chat.paneId]?.text,
      ).toBe(localDraft);
      expect(() => process.kill(sourceWriter, 0)).not.toThrow();
      expect((await linux.cli<AppState>("state")).conversations).toHaveLength(
        0,
      );
    };
    const linkedHeader =
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: chat.nativeId,
          history_mode: "paginated",
          history_base: {
            thread_id: "00000000-0000-4000-8000-000000000001",
            end_ordinal_exclusive: 5,
            end_byte_offset: 128,
          },
        },
      }) + "\n";
    const replacement = localRollout.replace(
      /\.jsonl$/,
      "_00000000-0000-4000-8000-000000000002.jsonl",
    );
    await writeFile(replacement, linkedHeader);
    await configureDesktop(replacement);
    await expectPreflightRefusal("unsupported linked Codex history");
    await configureDesktop();
    await unlink(replacement);
    await writeFile(localRollout, linkedHeader);
    await expectPreflightRefusal("unsupported linked Codex history");
    const outsideRollout = path.join(desktop.temporary, "outside.jsonl");
    await writeFile(outsideRollout, sourceBytes);
    await unlink(localRollout);
    await symlink(outsideRollout, localRollout);
    await expectPreflightRefusal("outside the Codex sessions directory");
    await unlink(localRollout);
    await writeFile(
      localRollout,
      Buffer.concat([sourceBytes, Buffer.alloc(70 * 1024, 0x20)]),
    );
    await expectPreflightRefusal("saved Codex session is incomplete");
    await writeFile(localRollout, sourceBytes);

    await writeFile(dropReply, "conversation.accept-transfer:chunk");
    expect((await desktop.raw(...move(linux.folders[0]))).stderr).toContain(
      "did not confirm",
    );
    const afterUploadInterrupt = await desktop.cli<AppState>("state");
    expect(afterUploadInterrupt.conversations[0].transfer).toBeUndefined();
    expect(
      afterUploadInterrupt.workspaces.find(
        (workspace) => workspace.id === source,
      )?.chatDrafts?.[chat.paneId]?.text,
    ).toBe(localDraft);
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    const destinationCollision = path.join(
      linux.environment.CODEX_HOME,
      rolloutName,
    );
    await mkdir(path.dirname(destinationCollision), { recursive: true });
    await writeFile(destinationCollision, "An independently existing file", {
      mode: 0o600,
    });
    expect((await desktop.raw(...move(linux.folders[0]))).code).toBe(1);
    expect(await readFile(destinationCollision, "utf8")).toBe(
      "An independently existing file",
    );
    expect(
      (await desktop.cli<AppState>("state")).conversations[0].transfer,
    ).toBeUndefined();
    await unlink(destinationCollision);
    await desktop.send(chat.id, "Invented retry kept source usable");
    await expect
      .poll(async () => (await desktop.inspect(chat.id)).status)
      .toBe("ready");
    const originalBytes = await readFile(localRollout);
    const resumedWriter = (await desktop.prompts()).at(-1)!.pid!;

    await desktop.cli(
      "conversation",
      "composer",
      "--workspace",
      source,
      "--pane-id",
      chat.paneId,
      "--text",
      "Invented unsent draft",
    );
    await desktop.app!.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setSize(760, 560);
    });
    const overview = await desktop.overview();
    await overview
      .locator(`button[data-navigation-key="conversation:${chat.id}"]`)
      .hover();
    await overview.getByRole("combobox").press("Shift+F10");
    await desktop.page
      .locator(".context-menu")
      .getByRole("button", { name: "Move to workspace...", exact: true })
      .click();
    const picker = desktop.page.getByRole("dialog", {
      name: "Move conversation to workspace",
    });
    const chosen = picker
      .getByRole("button", { name: /Invented Linux project/ })
      .filter({ hasText: path.basename(linux.folders[0]) });
    await expect(chosen).toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("linux-move-picker.png"),
    });
    await picker.getByRole("textbox").fill(path.basename(linux.folders[0]));
    await picker.getByRole("textbox").press("Enter");
    const confirm = desktop.page.getByRole("dialog", {
      name: "Move conversation to Linux?",
    });
    await expect(confirm.getByRole("button", { name: "Cancel" })).toBeFocused();
    await expect(confirm).toContainText(linux.folders[0]);
    await desktop.page.screenshot({
      path: info.outputPath("linux-move-confirm.png"),
    });
    await truncate(localRollout, 256 * 1024 * 1024 + 1);
    await confirm.getByRole("button", { name: "Move conversation" }).click();
    await expect(confirm.getByRole("alert")).toContainText(
      "exceeds the 256 MiB transfer limit. You can keep using the chat in its current workspace.",
    );
    await expect(
      confirm.getByRole("button", { name: "Move conversation" }),
    ).toBeEnabled();
    const afterRefusal = await desktop.cli<AppState>("state");
    expect(afterRefusal.conversations[0].transfer).toBeUndefined();
    expect(() => process.kill(resumedWriter, 0)).not.toThrow();
    expect(
      afterRefusal.workspaces.find((workspace) => workspace.id === source)
        ?.chatDrafts?.[chat.paneId]?.text,
    ).toBe("Invented unsent draft");
    await desktop.page.screenshot({
      path: info.outputPath("linux-move-size-refusal.png"),
    });
    await writeFile(localRollout, originalBytes);
    // Exercise a rollout above the former 22 MiB limit without inflating
    // the fake provider's transcript response.
    const padding = Buffer.alloc(1024 * 1024, 0x20);
    const sourceFile = await open(localRollout, "a");
    try {
      await sourceFile.write('{"type":"fixture_padding"}');
      for (let index = 0; index < 23; index += 1)
        await sourceFile.write(padding);
      await sourceFile.write("\n");
    } finally {
      await sourceFile.close();
    }
    const uploadedDigest = createHash("sha256")
      .update(await readFile(localRollout))
      .digest("hex");
    await confirm.press("Escape");
    await expect(picker).toBeVisible();
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);
    await linux.configureManagedCodex({
      portableRollout: true,
      holdPortableResume: true,
    });
    await chosen.click();
    await confirm.getByRole("button", { name: "Move conversation" }).click();
    await expect
      .poll(async () =>
        (await linux.records()).some(
          (record) => record.message?.method === "thread/resume",
        ),
      )
      .toBe(true);
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);
    await stopHost("SIGKILL");
    await expect(confirm.getByRole("alert")).toContainText("did not confirm");
    const held = (await desktop.cli<AppState>("state")).conversations[0];
    expect(held.transfer?.cwd).toBe(linux.folders[0]);
    expect(
      (
        await desktop.raw(
          "conversation",
          "send",
          "--id",
          chat.id,
          "--text",
          "Blocked second writer",
        )
      ).stderr,
    ).toContain("pending move");
    await confirm.press("Escape");
    await picker.getByRole("textbox").press("Escape");
    await (
      await desktop.overview()
    )
      .getByRole("combobox")
      .fill("Invented desktop project");
    await desktop.row("Invented desktop project").click();
    const heldPane = desktop.pane(chat.paneId);
    await expect(
      heldPane.getByRole("status", { name: "Conversation status" }),
    ).toContainText("Move to invented-linux pending");
    await expect(
      heldPane.getByRole("textbox", { name: "Message", exact: true }),
    ).not.toBeEditable();
    await desktop.page.screenshot({
      path: info.outputPath("linux-move-pending.png"),
    });

    await desktop.stop();
    await linux.configureManagedCodex({ portableRollout: true });
    host = startHost();
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await desktop.start();
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await writeFile(dropReply, "conversation.accept-transfer:commit");
    expect((await desktop.raw(...move(linux.folders[0]))).stderr).toContain(
      "did not confirm",
    );
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(1);
    expect(
      (await desktop.cli<AppState>("state")).conversations[0].transfer,
    ).toBeDefined();

    await desktop.stop();
    await stopHost();
    host = startHost();
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await desktop.start();
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    // The host receipt is sufficient after a lost commit ACK, even if the
    // source provider cannot currently locate its old rollout.
    const sourceBackup = localRollout + ".backup";
    await rename(localRollout, sourceBackup);
    const receipt = await desktop.cli<Chat>(...move(linux.folders[0]));
    await rename(sourceBackup, localRollout);
    expect(receipt.nativeId).toBe(chat.nativeId);
    expect((await desktop.cli<AppState>("state")).conversations).toHaveLength(
      0,
    );
    const after = await linux.cli<AppState>("state");
    expect(after.conversations).toHaveLength(1);
    expect(after.conversations[0]).toMatchObject({
      id: receipt.id,
      cwd: linux.folders[0],
      nativeId: chat.nativeId,
    });
    expect(JSON.stringify(after.conversations[0].messages)).toContain(
      "Invented transfer history",
    );
    expect(
      after.workspaces.find((workspace) => workspace.id === destination.id)
        ?.chatDrafts?.[receipt.paneId]?.text,
    ).toBe("Invented unsent draft");
    await expect(
      desktop
        .pane(receipt.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Invented unsent draft");
    expect(await linux.prompts()).toHaveLength(0);
    await linux.send(receipt.id, "Invented Linux follow-up");
    await expect
      .poll(async () => (await linux.inspect(receipt.id)).status)
      .toBe("ready");
    expect(await linux.prompts()).toHaveLength(1);
    expect(await desktop.prompts()).toHaveLength(2);
    expect(
      createHash("sha256")
        .update(await readFile(localRollout))
        .digest("hex"),
    ).toBe(uploadedDigest);
    expect(
      (
        await desktop.raw(
          "conversation",
          "resume",
          "--workspace",
          source,
          "--provider",
          "codex",
          "--native-id",
          chat.nativeId,
          "--cwd",
          desktop.folders[0],
        )
      ).stderr,
    ).toContain("moved to Linux");
  } finally {
    await desktop.cleanup();
    await stopHost();
    await linux.cleanup();
  }
});

test("A paired linked Codex transfer recovers only the selected thread and its retained history", async () => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  for (const app of [desktop, linux])
    app.environment.CODEX_HOME = path.join(app.temporary, "invented-native");
  await mkdir(desktop.environment.CODEX_HOME);
  await prepareHostedCodex(linux);
  await desktop.configure({
    codex: { portableRollout: true, managedMessengerTrust: "trusted" },
  });
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const startHost = () =>
    spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
  let host = startHost();
  const stopHost = async () => {
    if (host.exitCode !== null || host.signalCode !== null) return;
    const exited = once(host, "exit");
    host.kill();
    await exited;
  };
  const ready = () =>
    expect.poll(async () => (await linux.raw("capabilities")).code).toBe(0);
  try {
    await ready();
    await installHostedCodex(linux);
    const destination = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented linked destination",
      "--folders",
      JSON.stringify(linux.folders),
    );
    await desktop.start();
    await desktop.installManagedCodex(desktop.environment.CODEX_HOME);
    const source = await desktop.create("Invented linked source");
    const chat = await desktop.newChat(source, "codex");
    await desktop.send(chat.id, "Retained invented turn");
    await expect
      .poll(async () => (await desktop.inspect(chat.id)).status)
      .toBe("ready");

    const stem = `rollout-2026-01-01T12-00-00-${chat.nativeId}`;
    const originalName = stem + ".jsonl";
    const selectedName = stem + "_" + randomUUID() + ".jsonl";
    const relative = path.join("sessions", "2026", "01", "01");
    const original = path.join(
      desktop.environment.CODEX_HOME,
      relative,
      originalName,
    );
    const selected = path.join(
      desktop.environment.CODEX_HOME,
      relative,
      selectedName,
    );
    const target = path.join(
      linux.environment.CODEX_HOME,
      relative,
      selectedName,
    );
    const archive = path.join(
      linux.environment.CODEX_HOME,
      "archived_sessions",
      originalName,
    );
    const history = JSON.parse(
      (await readFile(original, "utf8")).split("\n")[1],
    );
    history[0].id = randomUUID();
    const header = (historyBase?: Record<string, unknown>) =>
      JSON.stringify({
        type: "session_meta",
        ordinal: 1,
        payload: { id: chat.nativeId, history_base: historyBase },
      }) + "\n";
    const retained =
      header() + JSON.stringify({ ordinal: 2, type: "event_msg" }) + "\n";
    const originalBytes =
      retained +
      '{"ordinal":3,"type":"event_msg","text":"Reverted invented content"}\n';
    const selectedBytes =
      header({
        thread_id: chat.nativeId,
        end_ordinal_exclusive: 3,
        end_byte_offset: Buffer.byteLength(retained),
      }) +
      JSON.stringify(history) +
      "\n";
    await writeFile(original, originalBytes);
    await writeFile(selected, selectedBytes);
    await desktop.configure({
      codex: {
        portableRollout: true,
        managedMessengerTrust: "trusted",
        linkedTransfer: {
          version: "0.172.0",
          rolloutPath: selected,
        },
      },
    });
    const ordinary = {
      nativeId: "ordinary-invented-discovery",
      cwd: linux.folders[0],
      name: "Neighbor",
    };
    const destinationProvider = (version: string, failIndex = false) =>
      linux.configureManagedCodex({
        portableRollout: true,
        sessions: [ordinary],
        linkedTransfer: {
          version,
          rolloutPath: target,
          archivePath: archive,
          cwd: linux.folders[0],
          failIndex,
        },
      });

    const key = path.join(desktop.temporary, "invented-linked-transfer-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    const dropReply = path.join(desktop.temporary, "drop-linked-reply");
    const connectPaired = async () => {
      await installWorkspaceRelay(desktop, dropReply);
      await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    };
    const move = [
      "conversation",
      "transfer",
      "--id",
      chat.id,
      "--workspace",
      destination.id,
      "--cwd",
      linux.folders[0],
    ];
    const snapshot = () => desktop.cli<AppState>("state");
    const discoveredIds = async (cwd = linux.folders[0]) =>
      (
        await linux.cli<Array<{ nativeId: string }>>(
          "conversation",
          "discover",
          "--workspace",
          destination.id,
          "--provider",
          "codex",
          "--cwd",
          cwd,
        )
      )
        .map(({ nativeId }) => nativeId)
        .sort();
    await connectPaired();
    await destinationProvider("0.171.0");
    expect((await desktop.raw(...move)).stderr).toContain(
      "does not support linked history",
    );
    expect((await snapshot()).conversations[0].transfer).toBeUndefined();

    await destinationProvider("0.172.0", true);
    expect((await desktop.raw(...move)).stderr).toContain(
      "Invented linked reindex failure",
    );
    expect((await snapshot()).conversations[0].transfer).toBeUndefined();
    expect((await linux.cli<AppState>("state")).conversations).toEqual([]);
    await expect(readFile(target, "utf8")).rejects.toThrow("ENOENT");
    await expect(readFile(archive, "utf8")).rejects.toThrow("ENOENT");
    expect(await discoveredIds()).toEqual([ordinary.nativeId]);
    expect(await linux.prompts()).toEqual([]);

    await destinationProvider("0.172.0");
    await writeFile(dropReply, "conversation.accept-transfer:commit");
    expect((await desktop.raw(...move)).stderr).toContain("did not confirm");
    expect((await snapshot()).conversations[0].transfer?.committing).toBe(true);
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(1);
    await desktop.stop();
    await stopHost();
    host = startHost();
    await ready();
    await desktop.start();
    await connectPaired();
    await rename(selected, selected + ".held");
    const receipt = await desktop.cli<Chat>(...move);
    await rename(selected + ".held", selected);
    expect(receipt.nativeId).toBe(chat.nativeId);
    expect((await snapshot()).conversations).toEqual([]);
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(1);
    expect(
      (await linux.inspect(receipt.id)).messages.some(
        ({ text }) => text === "Retained invented turn",
      ),
    ).toBe(true);
    expect(await readFile(original, "utf8")).toBe(originalBytes);
    expect(await readFile(archive, "utf8")).toBe(retained);
    expect(await readFile(selected, "utf8")).toBe(selectedBytes);
    expect(await discoveredIds()).toEqual(
      [chat.nativeId, ordinary.nativeId].sort(),
    );
    const directoryAlias = path.join(linux.temporary, "invented-folder-alias");
    await symlink(linux.folders[0], directoryAlias, "dir");
    expect(await discoveredIds(directoryAlias)).toContain(chat.nativeId);
    await rename(target, target + ".held");
    expect(await discoveredIds()).toEqual([ordinary.nativeId]);
    await rename(target + ".held", target);
    expect(await linux.prompts()).toEqual([]);
    await linux.send(receipt.id, "One explicit invented follow-up");
    await expect
      .poll(async () => (await linux.inspect(receipt.id)).status)
      .toBe("ready");
    expect(await linux.prompts()).toHaveLength(1);
  } finally {
    await desktop.cleanup();
    await stopHost();
    await linux.cleanup();
  }
});

for (const paired of [false, true])
  test(`Explicit focus follows only the visible agent (${paired ? "paired Linux" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace, relay) => {
      const agent = await owner.newChat(workspace, "codex");
      const current = await owner.newChat(workspace, "codex");
      const input = desktop
        .pane(current.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Keep editing");
      await input.press("Home");
      await input.press("Shift+ArrowRight");
      const header = desktop.page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      const retained = async () => {
        await expect(header).toContainText("Draft recovery");
        await expect(input).toBeFocused();
        expect(
          await input.evaluate((node: HTMLTextAreaElement) => [
            node.selectionStart,
            node.selectionEnd,
          ]),
        ).toEqual([0, 1]);
      };
      const prepare = (name: string, chat?: string) =>
        owner.cli<{ id: string }>(
          "workspace",
          "prepare",
          "--location",
          paired ? "linux" : "local",
          "--name",
          name,
          "--folders",
          JSON.stringify([owner.folders[0]]),
          ...(chat ? ["--conversation", chat] : []),
          "--focus",
          "true",
        );
      owner.environment.COD_CONVERSATION_ID = agent.id;
      await prepare("Sibling task", agent.id);
      await retained();
      const task = await prepare("Agent task", agent.id);
      await retained();
      await owner.cli(
        "browser",
        "open",
        "--workspace",
        task.id,
        "--url",
        "about:blank",
      );
      await retained();
      await prepare("New project");
      await owner.cli(
        "workspace",
        "create",
        "--name",
        "Extra project",
        "--focus",
        "true",
      );
      await retained();
      const move = [
        "conversation",
        "move",
        "--id",
        agent.id,
        "--workspace",
        workspace,
        "--follow",
      ];
      expect((await owner.raw(...move, "invalid")).stderr).toContain(
        "follow must be true or false",
      );
      expect(await owner.cli(...move, "true")).toMatchObject({
        followed: false,
      });
      expect((await owner.workspace(workspace)).activePaneId).toBe(
        current.paneId,
      );
      if (paired) {
        // A host-side tab change can be coalesced with the move. The desktop
        // has never displayed that chat during this operation.
        await beforeNextWorkspaceSnapshot(relay, async () => {
          await owner.cli("conversation", "show", "--id", agent.id);
          await prepare("Coalesced task", agent.id);
          await expect
            .poll(() => existsSync(relay + ".hold-state.seen"))
            .toBe(true);
        });
        await expect
          .poll(() =>
            desktop.page.evaluate(async () =>
              (
                (await window.cod.invoke({ op: "state" })) as AppState
              ).workspaces.some((item) => item.name === "Coalesced task"),
            ),
          )
          .toBe(true);
      }
      await retained();
      await desktop.page.keyboard.press("k");
      await expect(input).toHaveValue("keep editing");
      owner.environment.COD_CONVERSATION_ID = current.id;
      await prepare("Current project", current.id);
      await expect(header).toContainText("Current project");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("keep editing");
      const back = await owner.cli(
        "conversation",
        "move",
        "--id",
        current.id,
        "--workspace",
        workspace,
        "--follow",
        "true",
      );
      // The Linux command leaves selection to the watching desktop.
      expect(back.followed).toBe(!paired);
      await expect(header).toContainText("Draft recovery");
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("keep editing");
    });
  });

for (const paired of [false, true])
  test(`Background task preparation keeps the selected draft (${paired ? "paired Linux" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace, relay) => {
      const other = await owner.newChat(workspace, "codex");
      const current = await owner.newChat(workspace, "codex");
      const input = desktop
        .pane(current.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
      await input.fill("Keep editing");
      await input.press("Home");
      await input.press("Shift+ArrowRight");
      const prepare = [
        "workspace",
        "prepare",
        "--location",
        paired ? "linux" : "local",
        "--name",
        "Another task",
      ];
      const header = desktop.page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      const retained = async () => {
        await expect(header).toContainText("Draft recovery");
        await expect(input).toBeFocused();
        expect(
          await input.evaluate((node: HTMLTextAreaElement) => [
            node.selectionStart,
            node.selectionEnd,
          ]),
        ).toEqual([0, 1]);
      };
      if (paired) {
        const tab = (id: string) =>
          desktop.page.locator(`[role="tab"][data-tab-id="${id}"]`);
        await tab(other.paneId).click();
        const hold = relay + ".hold";
        await writeFile(hold, "workspace.prepare");
        const delayed = desktop.cli(...prepare);
        try {
          await expect.poll(() => existsSync(hold + ".seen")).toBe(true);
          await tab(current.paneId).click();
          await input.click();
          await expect(input).toBeFocused();
          await input.press("End");
          await desktop.page.keyboard.press("!");
          await input.press("Home");
          await input.press("Shift+ArrowRight");
        } finally {
          await unlink(hold);
        }
        await delayed;
        await retained();
      }
      const target = await desktop.cli<{ id: string }>(...prepare);
      await retained();
      expect(await desktop.cli(...prepare)).toMatchObject({ id: target.id });
      await retained();
      await owner.cli(...prepare, "--conversation", other.id);
      await expect
        .poll(async () =>
          (await owner.workspace(target.id)).panes.some(
            (p) => p.id === other.paneId,
          ),
        )
        .toBe(true);
      await retained();
      if (paired) {
        // A host-side selection is independent of the desktop's visible chat.
        await owner.cli("conversation", "show", "--id", other.id);
        expect(
          await desktop.cli(
            "conversation",
            "move",
            "--id",
            other.id,
            "--workspace",
            workspace,
          ),
        ).toMatchObject({ followed: false });
        await retained();
        await owner.cli(...prepare, "--conversation", other.id);
        await owner.cli("conversation", "show", "--id", other.id);
        await owner.cli(
          "workspace",
          "prepare",
          "--name",
          "Draft recovery",
          "--conversation",
          other.id,
        );
        await retained();
        await owner.cli(...prepare, "--conversation", other.id);
        await owner.cli("workspace", "focus", "--id", target.id);
      }
      await desktop.page.keyboard.press("k");
      const draft = paired ? "keep editing!" : "keep editing";
      await expect(input).toHaveValue(draft);
      await owner.cli(...prepare, "--conversation", current.id);
      await expect(header).toContainText("Another task");
      await expect(input).toHaveValue(draft);
      await expect(input).toBeFocused();
      if (paired) {
        await beforeNextWorkspaceSnapshot(relay, async () => {
          await owner.cli(
            "workspace",
            "prepare",
            "--name",
            "Relocated",
            "--conversation",
            current.id,
          );
          await expect
            .poll(() => existsSync(relay + ".hold-state.seen"))
            .toBe(true);
          await desktop.page
            .locator(`[role="tab"][data-tab-id="${other.paneId}"]`)
            .click();
          await expect
            .poll(async () => (await owner.workspace(target.id)).activePaneId)
            .toBe(other.paneId);
        });
        const next = desktop
          .pane(other.paneId)
          .getByRole("textbox", { name: "Message", exact: true });
        await next.click();
        await desktop.page.keyboard.press("x");
        await expect(next).toHaveValue("x");
        await expect(header).toContainText("Another task");
      }
    });
  });

test("agents prepare a task on the explicit host and follow the existing Linux chat", async () => {
  test.skip(
    process.platform !== "linux",
    "The production workspace host runs on Linux",
  );
  test.setTimeout(60_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  await prepareHostedCodex(linux);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;

  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  const exited = once(host, "exit");
  const prepare = (
    location: "local" | "linux",
    name: string,
    folders: string[] = [],
  ) => [
    "workspace",
    "prepare",
    "--location",
    location,
    "--name",
    name,
    "--folders",
    JSON.stringify(folders),
  ];
  const header = () =>
    desktop.page.getByRole("button", { name: "Overview", exact: true });
  const context = (runtime: ChatApp, id: string) =>
    runtime.cli<{
      location: string;
      workspace: { id: string; name: string; folders: string[] };
      conversation: { nativeId: string; cwd: string };
    }>("context", "--conversation", id);
  const move = (id: string, workspace: string) => [
    "conversation",
    "move",
    "--id",
    id,
    "--workspace",
    workspace,
    "--follow",
    "false",
  ];
  const focusWorkspace = async (name: string) => {
    await desktop.overview();
    await desktop.row(name).click();
  };

  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    await desktop.startManagedCodex();

    const local = await desktop.cli<{ id: string }>(
      ...prepare("local", "Desktop intake", [desktop.folders[0]]),
      "--focus",
      "true",
    );
    await expect(header()).toHaveText("Desktop intake");
    const origin = await desktop.newChat(local.id, "codex");
    await desktop.send(origin.id, "Invented desktop task request");
    await expect
      .poll(async () => (await desktop.inspect(origin.id)).status)
      .toBe("ready");
    expect(await context(desktop, origin.id)).toMatchObject({
      location: "local",
      workspace: { id: local.id },
      conversation: { nativeId: origin.nativeId },
    });

    const absent = await desktop.raw(...prepare("linux", "Linux task"));
    expect(absent.code).toBe(1);
    expect(absent.stderr).toContain("Choose Add Linux host in Commands");
    expect(
      (await desktop.state()).workspaces.map(({ name }) => name),
    ).not.toContain("Linux task");

    const dropReply = path.join(desktop.temporary, "drop-reply");
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket);
    // A saved target is usable through the explicit CLI after restarting the
    // desktop. Ordinary startup itself leaves the user in the local workspace.
    await desktop.stop();
    await desktop.start();
    await expect(header()).toHaveText("Desktop intake");
    await installWorkspaceRelay(desktop, dropReply);

    const remoteFolders = [linux.folders[0], linux.folders[1]];
    const request = [
      ...prepare("linux", "Linux task", remoteFolders),
      "--focus",
      "true",
    ];
    const prepared = await desktop.cli<{
      id: string;
      location: string;
      folders: string[];
    }>(...request);
    expect(prepared).toMatchObject({
      location: "linux",
      folders: remoteFolders,
    });
    await expect(header()).toHaveText("Linux task (invented-linux)");
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);
    expect(
      (await desktop.cli<AppState>("state")).conversations.map(({ id }) => id),
    ).toEqual([origin.id]);
    expect((await context(desktop, origin.id)).workspace.id).toBe(local.id);

    // Ctrl+N uses the visible workspace on either side of the connection.
    const previousPane = (await linux.workspace(prepared.id)).activePaneId;
    await desktop.page.keyboard.press(`${modifier}+n`);
    await expect
      .poll(async () => (await linux.workspace(prepared.id)).activePaneId)
      .not.toBe(previousPane);
    await expect(header()).toHaveText("Linux task (invented-linux)");
    expect((await linux.state()).activeWorkspaceId).toBe(prepared.id);
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);

    const rejected = await desktop.raw(...request, "--conversation", origin.id);
    expect(rejected.code).toBe(1);
    expect(rejected.stderr).toContain("cannot move to a Linux workspace");
    const invalid = await desktop.raw(
      ...prepare("linux", "Missing folder task", [
        linux.folders[0],
        path.join(linux.temporary, "missing"),
      ]),
    );
    expect(invalid.code).toBe(1);
    expect(
      (await linux.state()).workspaces.map(({ name }) => name),
    ).not.toContain("Missing folder task");

    await focusWorkspace("Desktop intake");
    await expect(header()).toHaveText("Desktop intake");
    await desktop.cli("workspace", "create", "--name", "Unrelated desktop");
    const hold = dropReply + ".hold";
    await writeFile(hold, "workspace.prepare");
    const delayed = desktop.cli<{ id: string }>(
      ...prepare("linux", "Delayed Linux task"),
      "--focus",
      "true",
    );
    try {
      await expect
        .poll(() =>
          readFile(hold + ".seen").then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      await focusWorkspace("Unrelated desktop");
      await expect(header()).toHaveText("Unrelated desktop");
    } finally {
      await unlink(hold);
    }
    const completed = await delayed;
    expect((await linux.workspace(completed.id)).name).toBe(
      "Delayed Linux task",
    );
    await expect(header()).toHaveText("Unrelated desktop");
    await focusWorkspace("Desktop intake");
    const uncertain = prepare("linux", "Reply lost once", [linux.folders[0]]);
    await writeFile(dropReply, "workspace.prepare");
    const lost = await desktop.raw(...uncertain);
    expect(lost.code).toBe(1);
    expect(lost.stderr).toContain("did not confirm");
    const committed = (await linux.state()).workspaces.filter(
      ({ name }) => name === "Reply lost once",
    );
    expect(committed).toHaveLength(1);
    await expect
      .poll(() =>
        desktop.page.evaluate(async () => {
          const state = await window.cod.invoke<AppState>({ op: "state" });
          return state.remoteWorkspace?.connected;
        }),
      )
      .toBe(false);
    const retry = await desktop.cli<{ id: string }>(
      ...uncertain,
      "--focus",
      "true",
    );
    expect(retry.id).toBe(committed[0]!.id);
    await expect(header()).toHaveText("Reply lost once (invented-linux)");
    expect(
      (await linux.state()).workspaces.filter(
        ({ name }) => name === "Reply lost once",
      ),
    ).toHaveLength(1);

    for (let attempt = 0; attempt < 2; attempt++)
      await linux.cli("workspace", "create", "--name", "Ambiguous task");
    const ambiguous = await desktop.raw(...prepare("linux", "Ambiguous task"));
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stderr).toContain("More than one workspace");
    await expect(header()).toHaveText("Reply lost once (invented-linux)");

    const hosted = await linux.newChat(prepared.id, "codex");
    await linux.send(hosted.id, "[hold] Invented Linux task");
    await expect
      .poll(async () => (await linux.inspect(hosted.id)).status)
      .toBe("working");
    await focusWorkspace("Linux task");
    await expect(header()).toHaveText("Linux task (invented-linux)");
    const destination = await linux.cli<{ id: string }>(
      ...prepare("linux", "Moved Linux chat", [linux.folders[1]]),
      "--conversation",
      hosted.id,
    );
    await expect(header()).toHaveText("Moved Linux chat (invented-linux)");
    await expect(desktop.pane(hosted.paneId)).toBeVisible();
    expect(await context(linux, hosted.id)).toMatchObject({
      location: "linux",
      workspace: { id: destination.id, folders: [linux.folders[1]] },
      conversation: { nativeId: hosted.nativeId, cwd: linux.folders[0] },
    });
    expect(await linux.inspect(hosted.id)).toMatchObject({
      paneId: hosted.paneId,
      nativeId: hosted.nativeId,
      status: "working",
      messages: expect.arrayContaining([
        expect.objectContaining({ text: "[hold] Invented Linux task" }),
      ]),
    });
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(1);

    // A Linux origin can only follow within that host. When the user has
    // already navigated back to the desktop, the remote follow stays there.
    await focusWorkspace("Desktop intake");
    await expect(header()).toHaveText("Desktop intake");
    await linux.cli(
      ...prepare("linux", "Background Linux task"),
      "--conversation",
      hosted.id,
    );
    const movedAgain = await context(linux, hosted.id);
    expect(movedAgain.workspace.id).not.toBe(destination.id);
    await expect(header()).toHaveText("Desktop intake");
    const crossHost = await linux.raw(
      ...prepare("local", "Forbidden desktop task"),
    );
    expect(crossHost.code).toBe(1);
    expect(crossHost.stderr).toContain("runs on the Linux workspace host");
    expect(
      (await desktop.cli<AppState>("state")).conversations.map(({ id }) => id),
    ).toEqual([origin.id]);
    expect(await desktop.inspect(origin.id)).toMatchObject({
      messages: expect.arrayContaining([
        expect.objectContaining({ text: "Invented desktop task request" }),
      ]),
    });

    const help = await desktop.raw("--help");
    expect(help).toMatchObject({ code: 0, stderr: "" });
    expect(help.stdout).toMatch(
      /conversation move --id ID --workspace WORKSPACE \[--follow VALUE\]\n    Move a chat between workspaces on the same host\. Its cwd and native session stay the same\.\n    The receipt includes destination folders\..*\n    to a paired Linux host, see conversation transfer\./,
    );

    const folders = Array.from({ length: 10 }, (_, index) =>
      path.join(desktop.folders[0], `intake-${index}`),
    );
    await Promise.all(folders.map((folder) => mkdir(folder)));
    const localDestination = await desktop.cli<{ id: string }>(
      ...prepare("local", "Local delivery", folders),
    );
    await focusWorkspace("Desktop intake");
    const localMoved = await desktop.cli<
      Record<string, unknown> & { next: string[] }
    >(...move(origin.id, localDestination.id));
    expect(localMoved).toEqual({
      id: origin.id,
      workspaceId: localDestination.id,
      paneId: origin.paneId,
      nativeId: origin.nativeId,
      cwd: desktop.folders[0],
      followed: false,
      workspace: {
        id: localDestination.id,
        name: "Local delivery",
        folders: folders.slice(0, 8),
      },
      omittedFolderCount: 2,
      next: ["codctl", "context", "--conversation", origin.id],
    });
    expect(await desktop.cli(...localMoved.next.slice(1))).toMatchObject({
      location: "local",
      workspace: { id: localDestination.id, name: "Local delivery", folders },
      conversation: { nativeId: origin.nativeId, cwd: desktop.folders[0] },
    });
    expect(await desktop.cli(...move(origin.id, localDestination.id))).toEqual(
      localMoved,
    );
    await expect(header()).toHaveText("Desktop intake");

    const forbidden = await desktop.raw(
      ...move(hosted.id, localDestination.id),
    );
    expect(forbidden).toMatchObject({ code: 1, stdout: "" });
    expect(JSON.parse(forbidden.stderr)).toEqual({
      error: "Choose a destination on the same host as the conversation",
    });
    const hostMoved = await desktop.cli(...move(hosted.id, prepared.id));
    const hostContext = await context(desktop, hosted.id);
    expect(hostContext).toMatchObject({
      location: "linux",
      workspace: {
        id: prepared.id,
        name: "Linux task",
        folders: remoteFolders,
      },
      conversation: { nativeId: hosted.nativeId, cwd: linux.folders[0] },
    });
    expect(hostMoved).toEqual({
      id: hosted.id,
      workspaceId: prepared.id,
      paneId: hosted.paneId,
      nativeId: hosted.nativeId,
      cwd: linux.folders[0],
      followed: false,
      workspace: {
        id: prepared.id,
        name: "Linux task",
        folders: remoteFolders,
      },
    });
    expect(await linux.cli(...move(hosted.id, prepared.id))).toEqual(hostMoved);
    await expect(header()).toHaveText("Desktop intake");
  } finally {
    try {
      await desktop.cleanup();
    } finally {
      host.kill("SIGTERM");
      await exited;
      await linux.cleanup();
    }
  }
});

test("Default task host applies from either selected workspace and fails without local fallback", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "The production workspace host runs on Linux",
  );
  test.setTimeout(60_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;

  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  const startHost = async () => {
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
  };
  const stopHost = async () => {
    host?.kill("SIGTERM");
    await exited;
    host = undefined;
  };
  const prepare = (name: string) => [
    "workspace",
    "prepare",
    "--name",
    name,
    "--focus",
    "true",
  ];
  const header = () =>
    desktop.page.getByRole("button", { name: "Overview", exact: true });
  const desktopState = () =>
    desktop.page.evaluate(() => window.cod.invoke<AppState>({ op: "state" }));
  const openSetting = async () => {
    await desktop.page.keyboard.press(`${modifier}+,`);
    const dialog = desktop.page.getByRole("dialog", {
      name: "Settings",
      exact: true,
    });
    const search = dialog.getByRole("searchbox", {
      name: "Search settings",
      exact: true,
    });
    await search.fill("default task host");
    const group = dialog.getByRole("region", {
      name: "Workspaces settings",
      exact: true,
    });
    const choice = group.getByRole("combobox", {
      name: "Workspaces Default task host",
      exact: true,
    });
    const reset = group.getByRole("button", {
      name: "Reset Workspaces Default task host",
      exact: true,
    });
    await search.press("Tab");
    await expect(choice).toBeFocused();
    return { dialog, choice, reset };
  };
  const expectHost = (value: string) =>
    expect
      .poll(
        async () =>
          (
            await desktop.cli<{ values: Record<string, string> }>(
              "settings",
              "get",
            )
          ).values["workspace.defaultHost"],
      )
      .toBe(value);

  try {
    await desktop.start();
    const intake = await desktop.cli<{ id: string; location: string }>(
      ...prepare("Desktop intake"),
    );
    expect(intake.location).toBe("local");
    await expect(header()).toHaveText("Desktop intake");
    const setting = await openSetting();
    await expect(setting.choice.locator("option:checked")).toHaveText("Local");
    await expect(setting.reset).toBeHidden();
    await desktop.page.setViewportSize({ width: 1280, height: 800 });
    await desktop.page.screenshot({
      path: info.outputPath("default-task-host-local.png"),
    });
    await setting.choice.selectOption("linux");
    await expectHost("linux");
    await expect(setting.choice.locator("option:checked")).toHaveText("Linux");
    await expect(setting.reset).toBeEnabled();
    await desktop.page.setViewportSize({ width: 390, height: 650 });
    const controlBounds = await setting.choice.boundingBox();
    const dialogBounds = await setting.dialog.boundingBox();
    expect(controlBounds!.x + controlBounds!.width).toBeLessThanOrEqual(
      dialogBounds!.x + dialogBounds!.width,
    );
    await desktop.page.screenshot({
      path: info.outputPath("default-task-host-linux-narrow.png"),
    });
    await setting.dialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await desktop.page.setViewportSize({ width: 1280, height: 800 });

    const missing = await desktop.raw(...prepare("Missing host task"));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Choose Add Linux host in Commands");
    const invalid = await desktop.raw(
      ...prepare("Invalid host task"),
      "--location",
      "remote",
    );
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain("location must be local or linux");
    expect(
      (await desktop.state()).workspaces.map(({ name }) => name),
    ).not.toContain("Missing host task");
    const localPane = (await desktop.workspace(intake.id)).activePaneId;
    const composer = desktop
      .pane(localPane)
      .getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Invented unsent local draft");
    await expect
      .poll(
        async () =>
          (await desktopState()).workspaces.find(
            (workspace) => workspace.id === intake.id,
          )?.chatDrafts?.[localPane]?.text,
      )
      .toBe("Invented unsent local draft");
    await composer.press(`${modifier}+n`);
    await expect
      .poll(async () => (await desktop.workspace(intake.id)).activePaneId)
      .not.toBe(localPane);
    await expect(header()).toHaveText("Desktop intake");

    await startHost();
    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket);
    await desktop.stop();
    await desktop.start();
    await expectHost("linux");
    await expect
      .poll(async () => (await desktopState()).remoteWorkspace?.connected)
      .toBe(true);
    await expect(header()).toHaveText("Desktop intake");
    await installWorkspaceRelay(desktop);

    const first = await desktop.cli<{
      id: string;
      location: string;
      folders: string[];
    }>(
      ...prepare("Linux from desktop"),
      "--folders",
      JSON.stringify([linux.folders[0]]),
    );
    expect(first).toMatchObject({
      location: "linux",
      folders: [linux.folders[0]],
    });
    await expect(header()).toHaveText("Linux from desktop (invented-linux)");
    expect((await linux.workspace(first.id)).name).toBe("Linux from desktop");
    const linuxPane = (await linux.workspace(first.id)).activePaneId;
    await desktop.page.keyboard.press(`${modifier}+n`);
    await expect
      .poll(async () => (await linux.workspace(first.id)).activePaneId)
      .not.toBe(linuxPane);
    await expect(header()).toHaveText("Linux from desktop (invented-linux)");

    const second = await desktop.cli<{ id: string; location: string }>(
      ...prepare("Linux from Linux view"),
    );
    expect(second.location).toBe("linux");
    await expect(header()).toHaveText("Linux from Linux view (invented-linux)");
    expect((await linux.workspace(second.id)).name).toBe(
      "Linux from Linux view",
    );
    const direct = await linux.cli<{ id: string; location: string }>(
      ...prepare("Direct Linux"),
    );
    expect(direct.location).toBe("linux");
    expect((await linux.workspace(direct.id)).name).toBe("Direct Linux");

    const local = await desktop.cli<{ id: string; location: string }>(
      ...prepare("Explicit local task"),
      "--location",
      "local",
    );
    expect(local.location).toBe("local");
    await expect(header()).toHaveText("Explicit local task");
    await expectHost("linux");
    await stopHost();
    await expect
      .poll(async () => (await desktopState()).remoteWorkspace?.connected)
      .toBe(false);

    const unavailable = await desktop.raw(...prepare("Recover on Linux"));
    expect(unavailable.code).toBe(1);
    const error = JSON.parse(unavailable.stderr) as { error: string };
    expect(error.error).toContain(
      'Could not connect to the Linux workspace host "invented-linux"',
    );
    await expect(header()).toHaveText("Explicit local task");
    const localNames = (await desktop.state()).workspaces.map(
      ({ name }) => name,
    );
    expect(localNames).not.toContain("Linux from desktop");
    expect(localNames).not.toContain("Linux from Linux view");
    expect(localNames).not.toContain("Recover on Linux");

    await startHost();
    const recovered = await desktop.cli<{ id: string; location: string }>(
      ...prepare("Recover on Linux"),
    );
    expect(recovered.location).toBe("linux");
    await expect(header()).toHaveText("Recover on Linux (invented-linux)");
    expect((await linux.workspace(recovered.id)).name).toBe("Recover on Linux");
    const reopened = await openSetting();
    await expect(reopened.choice).toHaveValue("linux");
    await reopened.reset.click();
    await expectHost("local");
    await expect(reopened.choice).toHaveValue("local");
    await expect(reopened.reset).toBeHidden();
    await expect(header()).toHaveText("Recover on Linux (invented-linux)");
    await reopened.dialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    const reset = await desktop.cli<{ location: string }>(
      ...prepare("Local after reset"),
    );
    expect(reset.location).toBe("local");
    await expect(header()).toHaveText("Local after reset");
  } finally {
    try {
      await desktop.cleanup();
    } finally {
      await stopHost();
      await linux.cleanup();
    }
  }
});

test("Desktop connects by SSH alias from Commands and codctl, then reconnects to the same host", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(70_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    { env: linux.environment, stdio: "ignore" },
  );
  const exited = once(host, "exit");
  const title = () =>
    desktop.page.getByRole("button", { name: "Overview", exact: true });
  const dialog = () => desktop.page.getByRole("dialog", { name: hostDialog });
  const alias = () => dialog().getByRole("textbox", { name: "SSH host alias" });
  const connect = () =>
    dialog().getByRole("button", { name: "Connect", exact: true });
  const openDialog = () => openHostDialog(desktop);
  const focusLocal = async () => {
    await desktop.overview();
    await desktop.row("Desktop source").click();
    await expect(title()).toHaveText("Desktop source");
  };
  const savedTarget = path.join(desktop.data, "workspace-host.json");

  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const remote = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Linux fixture",
    );
    const localCapabilities = await linux.cli<{ operations: string[] }>(
      "capabilities",
    );
    expect(localCapabilities.operations).not.toContain("workspace.connect");
    await desktop.start();
    const desktopCapabilities = await desktop.cli<{ operations: string[] }>(
      "capabilities",
    );
    expect(desktopCapabilities.operations).toContain("workspace.connect");
    await installWorkspaceRelay(desktop, undefined, linux.socket);
    const source = await desktop.create("Desktop source");
    const paneId = (await desktop.workspace(source)).activePaneId;
    const composer = () =>
      desktop
        .pane(paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    await desktop.page.getByRole("button", { name: "Not now" }).click();
    await composer().fill("Invented local draft");

    await desktop.cli(
      "settings",
      "update",
      "--values",
      JSON.stringify({ "ui.fontSize": 13 }),
    );
    await expect(desktop.page.locator("html")).toHaveCSS("font-size", "13px");
    await openDialog();
    await expect(alias()).toBeFocused();
    await expect(
      dialog().getByRole("button", { name: "Cancel", exact: true }),
    ).toHaveText("Cancel");
    await expect(connect()).toHaveText("Connect");
    await expect(dialog()).toHaveAccessibleDescription(
      /Overview.*current workspace stays open/,
    );
    const socket = () =>
      dialog().getByRole("textbox", { name: "Linux socket path (optional)" });
    await expect(socket()).toHaveCount(0);
    await alias().fill("invented-linux");
    await desktop.page.screenshot({
      path: info.outputPath("ssh-alias-connection.png"),
    });
    await alias().press("Tab");
    const options = dialog().getByText("Connection options", { exact: true });
    await expect(options).toBeFocused();
    await options.press("Enter");
    await expect(socket()).toBeVisible();
    await options.press("Enter");
    await expect(socket()).toHaveCount(0);

    await desktop.app!.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setContentSize(760, 650);
    });
    await expect.poll(() => desktop.page.evaluate(() => innerWidth)).toBe(760);
    for (const [host, message, detail] of [
      [
        "denied-linux",
        /rejected SSH authentication/,
        "Permission denied (publickey)",
      ],
      [
        "unknown-linux",
        /could not find this Linux host/,
        "Could not resolve hostname",
      ],
      [
        "unverified-linux",
        /could not verify the Linux host/,
        "Host key verification failed",
      ],
    ] as const) {
      await alias().fill(host);
      await connect().click();
      const alert = dialog().getByRole("alert");
      await expect(alert).toContainText(message);
      await expect(alias()).toHaveValue(host);
      const disclosure = alert.getByText("Technical details", { exact: true });
      const diagnostic = alert.getByText(detail, { exact: false });
      await expect(diagnostic).not.toBeVisible();
      if (host === "denied-linux")
        await desktop.page.screenshot({
          path: info.outputPath("ssh-authentication-error.png"),
        });
      await disclosure.click();
      await expect(diagnostic).toBeVisible();
      if (host === "denied-linux")
        await desktop.page.screenshot({
          path: info.outputPath("ssh-authentication-details.png"),
        });
    }
    await alias().fill("missing-linux");
    await connect().click();
    await expect(
      dialog().getByText(
        'Set up the Cod workspace host on "missing-linux" first.',
        { exact: false },
      ),
    ).toBeVisible();
    await expect(title()).toHaveText("Desktop source");
    await expect(readFile(savedTarget, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    await desktop.page.screenshot({
      path: info.outputPath("ssh-alias-narrow-error.png"),
    });

    await alias().fill("waiting-linux");
    await connect().click();
    await expect(connect()).toBeDisabled();
    await alias().press("Escape");
    await expect(dialog()).toHaveCount(0);
    await expect(composer()).toBeFocused();
    await expect(composer()).toHaveValue("Invented local draft");
    await expect(readFile(savedTarget, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });

    await openDialog();
    await alias().fill("invented-linux");
    await alias().press("Enter");
    await expect(dialog()).toHaveCount(0);
    await expect(title()).toHaveText("Desktop source");
    const connected = desktop.page.getByRole("dialog", {
      name: "Overview",
      exact: true,
    });
    await expect(connected.getByRole("combobox")).toBeFocused();
    await expect(desktop.row("Linux fixture").first()).toContainText(
      "Linux fixture (invented-linux)",
    );
    await desktop.page.keyboard.press("Escape");
    await expect(composer()).toBeFocused();
    await desktop.page.keyboard.press("End");
    await desktop.page.keyboard.type(".");
    await expect(composer()).toHaveValue("Invented local draft.");
    await openHostedWorkspace(desktop, remote.id);
    await expect(title()).toHaveText("Linux fixture (invented-linux)");
    await expect
      .poll(() =>
        title().evaluate(
          (node) =>
            node.clientWidth > 0 && node.scrollWidth <= node.clientWidth,
        ),
      )
      .toBe(true);
    await desktop.page.screenshot({
      path: info.outputPath("ssh-alias-connected.png"),
    });
    await title().click();
    await expect(desktop.row("Linux fixture").first()).toContainText(
      "Linux fixture (invented-linux)",
    );
    await desktop.page.keyboard.press("Escape");
    expect(JSON.parse(await readFile(savedTarget, "utf8"))).toEqual({
      alias: "invented-linux",
    });

    const invalid = await desktop.raw(
      "workspace",
      "connect",
      "--alias",
      "invalid-linux",
    );
    expect(invalid.code).toBe(1);
    expect(invalid.stderr).toContain(
      "The Linux workspace host returned an invalid endpoint",
    );
    await expect(title()).toHaveText("Linux fixture (invented-linux)");
    expect(JSON.parse(await readFile(savedTarget, "utf8"))).toEqual({
      alias: "invented-linux",
    });

    // Pause after the new alias has been written to a private staging file,
    // then cancel before it can replace the remembered and displayed host.
    await desktop.app!.evaluate(() => {
      const files = process.getBuiltinModule(
        "node:fs/promises",
      ) as typeof import("node:fs/promises");
      const write = files.writeFile;
      files.writeFile = async (...args) => {
        await write(...args);
        if (!/workspace-host\.json\..+\.tmp$/.test(String(args[0]))) return;
        files.writeFile = write;
        await new Promise<void>((done) =>
          process.once("cod-test-release-staged-workspace-target", done),
        );
      };
    });
    const pendingSelections = async () =>
      (await readdir(desktop.data)).filter((name) =>
        /^workspace-host\.json\..+\.tmp$/.test(name),
      );
    await openDialog();
    await alias().fill("replacement-linux");
    await connect().click();
    await expect.poll(pendingSelections).toHaveLength(1);
    await alias().press("Escape");
    await expect(dialog()).toHaveCount(0);
    await desktop.app!.evaluate(() =>
      process.emit("cod-test-release-staged-workspace-target"),
    );
    await expect.poll(pendingSelections).toHaveLength(0);
    await expect(title()).toHaveText("Linux fixture (invented-linux)");
    expect(JSON.parse(await readFile(savedTarget, "utf8"))).toEqual({
      alias: "invented-linux",
    });

    await desktop.command("Disconnect Linux host");
    await focusLocal();
    const connectResult = await desktop.cli(
      "workspace",
      "connect",
      "--alias",
      "invented-linux",
    );
    expect(connectResult).toEqual({
      alias: "invented-linux",
      workspaceId: remote.id,
      reviewAccess: false,
    });
    await expect(title()).toHaveText("Desktop source");
    await expect(composer()).toHaveValue("Invented local draft.");
    // Use the raw ordinary socket to exercise the main-process trust boundary
    // directly, independently of the CLI grammar rejecting the reserved flag.
    expect(
      await invokeCommand(desktop.socket, {
        op: "workspace.connect",
        alias: "invented-linux",
        publicKey: "/invented/explicit-pairing-key.pub",
      }),
    ).toMatchObject({ reviewAccess: false });
    expect(JSON.parse(await readFile(savedTarget, "utf8"))).toEqual({
      alias: "invented-linux",
    });
    await expect(title()).toHaveText("Desktop source");
    const prepared = await desktop.cli<{ id: string; location: string }>(
      "workspace",
      "prepare",
      "--name",
      "Remote task from non-General",
      "--focus",
      "true",
      "--location",
      "linux",
    );
    expect(prepared.location).toBe("linux");
    expect((await linux.workspace(prepared.id)).name).toBe(
      "Remote task from non-General",
    );
    await expect(title()).toHaveText(
      "Remote task from non-General (invented-linux)",
    );

    await desktop.stop();
    // A previous release saved the destination but no connection state.
    await unlink(path.join(desktop.data, "workspace-host-recovery.json"));
    await desktop.start();
    await expect(title()).toHaveText("Desktop source");
    const overview = await desktop.overview();
    await expect(
      overview.getByRole("button", {
        name: "Connect to invented-linux",
        exact: true,
      }),
    ).toBeVisible();
    await expect(desktop.row("Linux fixture")).toHaveCount(0);
    await overview.getByRole("combobox").press("Escape");
    await desktop.command("Reconnect to Linux host");
    await expect(title()).toHaveText("Desktop source");
    await openHostedWorkspace(desktop, remote.id);
    await expect(title()).toHaveText("Linux fixture (invented-linux)");
    await focusLocal();
    await desktop.command("Disconnect Linux host");
    expect(await desktop.cli("workspace", "reconnect")).toEqual({
      alias: "invented-linux",
      workspaceId: remote.id,
      reviewAccess: false,
    });
    await expect(title()).toHaveText("Desktop source");
    await expect(composer()).toHaveValue("Invented local draft.");
    await openHostedWorkspace(desktop, prepared.id);
    await expect(title()).toHaveText(
      "Remote task from non-General (invented-linux)",
    );
  } catch (error) {
    await desktop.page.screenshot({
      path: info.outputPath("ssh-alias-failure.png"),
    });
    throw error;
  } finally {
    await desktop.cleanup();
    host.kill("SIGTERM");
    await exited;
    await linux.cleanup();
  }
});

for (const paired of [false, true]) {
  test(`Connected material follows the workspace host (${paired ? "paired" : "unpaired"})`, async ({}, info) => {
    test.skip(
      process.platform !== "linux",
      "The workspace host requires Linux",
    );
    const desktop = new ChatApp();
    const linux = new ChatApp();
    let host: ChildProcess | undefined;
    let exited: Promise<unknown> | undefined;
    await desktop.prepare();
    await linux.prepare();
    try {
      const repo = linux.folders[0];
      const image = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAHgAAAAqCAIAAAD3QAh5AAAAjElEQVR4nO3QwQ1AUBQAQb24iw6IMhShCvXoxEVFzq6C//4zyRawmaYfZ31QU/zgJ4EGnasLdNsNejDQoHMFGnSuQAeDnta9VMWNQNcUaNCgQYOOG2jQoKNBL8cWMNCgQYMGDRo0aNA3oasINGjQoEHHDXQwaIGuI9CgcwUadK5Al4bWe4EGnSvQH3UCk5Zwu0tDTP0AAAAASUVORK5CYII=",
        "base64",
      );
      for (const [fixture, title] of [
        [desktop, "Local material"],
        [linux, "Host material"],
      ] as const) {
        await writeFile(fixture.file, `# ${title}\n`);
        execFileSync("git", ["add", "spec.md"], { cwd: fixture.folders[0] });
        execFileSync(
          "git",
          [
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-qm",
            "Synthetic material baseline",
          ],
          { cwd: fixture.folders[0] },
        );
        await writeFile(
          fixture.file,
          `# ${title} updated\n\nA reading column for this material should keep the rest of the pane clear even when a code block or table is wider than the text.\n\n![In root](./figure.png)\n\n![Outside](../outside.png)\n\n[Companion](./companion.md)\n\n` +
            "~~~\n" +
            "sample ".repeat(45) +
            "\n~~~\n\n" +
            [
              "| Field ".repeat(20) + "|",
              "| --- ".repeat(20) + "|",
              "| Value ".repeat(20) + "|",
            ].join("\n"),
        );
        await writeFile(path.join(fixture.folders[0], "figure.png"), image);
        await writeFile(path.join(fixture.temporary, "outside.png"), image);
        await writeFile(
          path.join(fixture.folders[0], "companion.md"),
          `# ${title} companion\n`,
        );
      }

      linux.socket = path.join(linux.data, "cod.sock");
      linux.environment.COD_SOCKET_PATH = linux.socket;
      host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
        env: linux.environment,
        stdio: "ignore",
      });
      exited = once(host, "exit");
      await expect
        .poll(async () => (await linux.raw("capabilities")).code)
        .toBe(0);
      const workspace = (await linux.state()).activeWorkspaceId!;
      await linux.cli(
        "workspace",
        "rename",
        "--id",
        workspace,
        "--name",
        "Remote material",
      );
      await linux.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        repo,
      );
      const { paneId: sourcePane } = await linux.cli<{ paneId: string }>(
        "file",
        "open",
        "--workspace",
        workspace,
        "--path",
        linux.file,
      );

      await desktop.start();
      const local = await desktop.create("Local material");
      await desktop.cli(
        "workspace",
        "add-folder",
        "--id",
        local,
        "--path",
        desktop.folders[0],
      );
      await desktop.cli(
        "file",
        "open",
        "--workspace",
        local,
        "--path",
        desktop.file,
      );
      const preview = desktop.page.getByRole("region", {
        name: "Markdown preview",
      });
      const frame = preview.locator("iframe");
      const body = frame.contentFrame().locator("body");
      let previewNumber = 0;
      const openPreview = async () => {
        const button = desktop.page.getByRole("button", {
          name: "Preview Markdown",
          exact: true,
        });
        await button.focus();
        await expect(button).toBeFocused();
        await button.press("Enter");
        await accentIcon(
          desktop.page.getByRole("button", {
            name: "Show source",
            exact: true,
          }),
          info,
          `preview-hover-${++previewNumber}`,
        );
      };
      await openPreview();
      await expect(
        body.getByRole("heading", { name: "Local material updated" }),
      ).toBeVisible();
      await expect(body.getByRole("img", { name: "In root" })).toHaveJSProperty(
        "naturalWidth",
        120,
      );
      const checkWidth = async (location: string) => {
        const main = body.locator("main");
        const split = desktop.page.getByRole("button", {
          name: "Toggle split view",
        });
        const geometry = () =>
          main.evaluate((node) => {
            const rect = node.getBoundingClientRect();
            const viewport = document.documentElement.clientWidth;
            return {
              width: rect.width,
              centered: Math.abs(rect.x + rect.width / 2 - viewport / 2) < 1,
              inset: rect.x,
              overflow: document.documentElement.scrollWidth > viewport,
            };
          });
        if ((await split.getAttribute("aria-pressed")) !== "true")
          await split.click();
        await expect
          .poll(geometry)
          .toMatchObject({ centered: true, inset: 20, overflow: false });
        await desktop.page.screenshot({
          path: info.outputPath(location + "-narrow.png"),
        });
        await split.click();
        await expect
          .poll(geometry)
          .toMatchObject({ width: 800, centered: true, overflow: false });
        await desktop.page.screenshot({
          path: info.outputPath(location + "-wide.png"),
        });
        await main.locator("h1").selectText();
        const selected = () => main.evaluate(() => getSelection()?.toString());
        const heading = await selected();
        expect(heading).toContain("material");
        await desktop.cli(
          "settings",
          "update",
          "--values",
          JSON.stringify({ "markdownPreview.maxWidth": 520 }),
        );
        await expect
          .poll(geometry)
          .toMatchObject({ width: 520, centered: true, overflow: false });
        expect(await selected()).toBe(heading);
        for (const selector of ["pre", ".markdown-block:has(> table)"])
          expect(
            await main
              .locator(selector)
              .evaluate((node) => node.scrollWidth > node.clientWidth),
          ).toBe(true);
        await desktop.page.keyboard.press(`${modifier}+,`);
        const dialog = desktop.page.getByRole("dialog", { name: "Settings" });
        const search = dialog.getByRole("searchbox", {
          name: "Search settings",
        });
        await search.fill("Markdown preview");
        const width = dialog.getByRole("spinbutton", {
          name: "Markdown Preview Maximum width (px)",
        });
        await expect(width).toHaveValue("520");
        const limit = dialog.getByRole("switch", {
          name: "Markdown Preview Limit content width",
        });
        await limit.press("Space");
        await expect
          .poll(geometry)
          .toMatchObject({ inset: 20, centered: true, overflow: false });
        await expect(width).toHaveValue("520");
        await limit.press("Space");
        await expect.poll(geometry).toMatchObject({ width: 520 });
        await desktop.page.screenshot({
          path: info.outputPath(location + "-settings.png"),
        });
        await dialog
          .getByRole("button", {
            name: "Reset Markdown Preview Maximum width (px)",
          })
          .click();
        await expect.poll(geometry).toMatchObject({ width: 800 });
        await search.press("Escape");
      };
      const checkPreviewFind = async (location: string) => {
        const input = desktop.page.getByRole("textbox", {
          name: "Find in current content",
        });
        const status = desktop.page.getByRole("status", {
          name: "Find results",
        });
        const showSource = desktop.page.getByRole("button", {
          name: "Show source",
          exact: true,
        });
        await showSource.focus();
        await desktop.page.keyboard.press(`${modifier}+f`);
        await expect(input).toBeFocused();
        await desktop.page.keyboard.type("Material");
        await expect(status).toHaveText("1 of 2");
        const highlighted = () =>
          body.evaluate(() => {
            const highlight = CSS.highlights.get("cod-find-match");
            const range = highlight?.values().next().value;
            return range?.startContainer.parentElement?.tagName;
          });
        expect(await highlighted()).toBe("H1");
        await desktop.page.keyboard.press("Enter");
        await expect(status).toHaveText("2 of 2");
        expect(await highlighted()).toBe("P");
        await desktop.page.screenshot({
          path: info.outputPath(location + "-find.png"),
        });
        await desktop.page.keyboard.press("Shift+Enter");
        await expect(status).toHaveText("1 of 2");
        await expect(input).toBeFocused();
        await desktop.page.keyboard.press("Escape");
        await expect(showSource).toBeFocused();
        const companion = body.getByRole("link", { name: "Companion" });
        await companion.focus();
        await body.locator("h1").selectText();
        await expect(companion).toBeFocused();
        await desktop.page.keyboard.press(`${modifier}+f`);
        await expect(input).toBeFocused();
        await input.fill("not present here");
        await expect(status).toHaveText("No matches");
        await input.fill("reading column");
        await expect(status).toHaveText("1 of 1");
        await desktop.page.keyboard.press("Escape");
        await expect(companion).toBeFocused();
        await expect.poll(highlighted).toBeUndefined();
        expect(await body.evaluate(() => getSelection()?.toString())).toContain(
          "material",
        );
      };
      if (paired) {
        await checkWidth("local");
        await checkPreviewFind("local");
      }
      const localDiff = await desktop.cli<{ paneId: string }>(
        "diff",
        "open",
        "--workspace",
        local,
        "--repo-root",
        desktop.folders[0],
      );
      await expect(desktop.pane(localDiff.paneId).locator("pre")).toContainText(
        "+# Local material updated",
      );

      let publicKey: string | undefined;
      if (paired) {
        const key = path.join(desktop.temporary, "invented-material-key");
        execFileSync("/usr/bin/ssh-keygen", [
          "-q",
          "-N",
          "",
          "-t",
          "ed25519",
          "-f",
          key,
        ]);
        publicKey = key + ".pub";
        const signer =
          'cod-desktop namespaces="cod-review" ' +
          (await readFile(publicKey, "utf8"));
        await writeFile(path.join(linux.data, "desktop-signers"), signer, {
          mode: 0o600,
        });
      }
      const relayControl = path.join(desktop.temporary, "test-relay");
      await installWorkspaceRelay(desktop, relayControl);
      await connectAndOpenWorkspace(desktop, linux.socket, publicKey);
      const overview = desktop.page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      await expect(overview).toHaveText("Remote material (invented-linux)");
      await expect
        .poll(() =>
          desktop.page.evaluate(async () => {
            const state = (await window.cod.invoke({
              op: "state",
            })) as AppState;
            return state.remoteWorkspace?.reviewAccess;
          }),
        )
        .toBe(paired);
      const source = desktop.page.getByRole("textbox", {
        name: "File contents",
        exact: true,
      });
      await expect(source).toHaveValue(/^# Host material updated\b/);
      await source.fill(
        (await source.inputValue()).replace(
          "Host material updated",
          "Host material draft",
        ),
      );
      await expect
        .poll(async () => {
          const file = await linux.cli<{ draft?: { content: string } }>(
            "file",
            "read",
            "--workspace",
            workspace,
            "--pane-id",
            sourcePane,
          );
          return file.draft?.content;
        })
        .toContain("# Host material draft");
      await openPreview();
      await expect(
        body.getByRole("heading", { name: "Host material draft" }),
      ).toBeVisible();
      await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
      await expect(body.getByRole("img", { name: "In root" })).toHaveJSProperty(
        "naturalWidth",
        120,
      );
      await expect(body.getByRole("img", { name: "Outside" })).toHaveClass(
        "markdown-image-unavailable",
      );
      await desktop.page.screenshot({
        path: info.outputPath("host-preview.png"),
      });
      if (paired) {
        await checkWidth("paired");
        await checkPreviewFind("paired");
      }
      expect(
        (await linux.workspace(workspace)).panes.some(
          (p) => p.kind === "preview",
        ),
      ).toBe(false);
      const hostPreview = await desktop.cli<{ paneId: string }>(
        "preview",
        "open",
        "--workspace",
        workspace,
        "--path",
        linux.file,
      );
      await expect(
        desktop.pane(hostPreview.paneId).locator("iframe"),
      ).toBeVisible();
      expect(
        await desktop.cli(
          "preview",
          "open",
          "--workspace",
          workspace,
          "--path",
          linux.file,
        ),
      ).toEqual({ paneId: hostPreview.paneId });
      const companion = body.getByRole("link", { name: "Companion" });
      await companion.focus();
      await companion.press("Enter");
      await expect(
        desktop.page.getByRole("textbox", {
          name: "File contents",
          exact: true,
        }),
      ).toHaveValue("# Host material companion\n");

      const tree = desktop.page.getByRole("tree", {
        name: "File tree",
        exact: true,
      });
      if (!(await tree.isVisible()))
        await desktop.page
          .getByRole("button", { name: "Toggle files", exact: true })
          .click();
      await expect(
        tree
          .getByRole("treeitem", { name: "spec.md", exact: true })
          .locator(".file-status"),
      ).toHaveText("M");
      await tree
        .getByRole("treeitem", { name: "alpha repo", exact: true })
        .click({ button: "right" });
      const showChanges = desktop.page.getByRole("button", {
        name: "Show changes",
        exact: true,
      });
      await showChanges.focus();
      await showChanges.press("Enter");
      const diff = desktop.page.getByRole("region", {
        name: "Repository diff",
        exact: true,
      });
      await expect(diff.locator("pre")).toContainText(
        "+# Host material updated",
      );
      await expect(diff.locator("pre")).not.toContainText("Local material");
      await desktop.page.screenshot({ path: info.outputPath("host-diff.png") });

      await writeFile(relayControl + ".offline", "");
      await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
      await expect(overview).toHaveText(
        "Remote material (invented-linux, disconnected)",
      );
      const result = await desktop.raw(
        "preview",
        "open",
        "--workspace",
        workspace,
        "--path",
        linux.file,
      );
      expect(result.code).not.toBe(0);
      expect(result.stdout + result.stderr).toContain(
        "Reconnect to the Linux workspace first",
      );
      expect(
        (await desktop.workspace(local)).panes.filter(
          (pane) => pane.kind === "preview",
        ),
      ).toHaveLength(0);
      await unlink(relayControl + ".offline");
      await desktop.command("Reconnect to Linux host");
      await expect(overview).toHaveText("Remote material (invented-linux)");
      await expect(diff.locator("pre")).toContainText(
        "+# Host material updated",
      );
      if (paired) {
        await desktop.cli(
          "settings",
          "update",
          "--values",
          JSON.stringify({ "markdownPreview.maxWidth": 560 }),
        );
        await desktop.stop();
        await desktop.start();
        for (const [id, file] of [
          [local, desktop.file],
          [workspace, linux.file],
        ]) {
          if (id === workspace) await openHostedWorkspace(desktop, id);
          const opened = await desktop.cli<{ paneId: string }>(
            "preview",
            "open",
            "--workspace",
            id,
            "--path",
            file,
          );
          await expect(
            desktop
              .pane(opened.paneId)
              .frameLocator('iframe[title="Markdown preview"]')
              .locator("main"),
          ).toHaveCSS("max-width", "560px");
        }
      }
    } finally {
      await desktop.cleanup();
      if (host?.exitCode === null) host.kill("SIGTERM");
      await exited;
      await linux.cleanup();
    }
  });
}

test("Connect reports an empty Linux host and keeps the local composer in place", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(60_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    { env: linux.environment, stdio: "ignore" },
  );
  const exited = once(host, "exit");
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    for (const workspace of (await linux.state()).workspaces)
      await linux.cli("workspace", "close", "--id", workspace.id);
    expect((await linux.state()).activeWorkspaceId).toBeNull();

    await desktop.start();
    await installWorkspaceRelay(desktop, undefined, linux.socket);
    const workspace = await desktop.create("Desktop source");
    const pane = desktop.pane(
      (await desktop.workspace(workspace)).activePaneId,
    );
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const title = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    await desktop.page.getByRole("button", { name: "Not now" }).click();
    await composer.fill("Invented local draft");
    await desktop.command("Add Linux host");
    const dialog = desktop.page.getByRole("dialog", {
      name: "Add Linux host",
    });
    const alias = dialog.getByRole("textbox", { name: "SSH host alias" });
    await expect(alias).toBeFocused();
    await alias.fill("invented-linux");
    await alias.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(title).toHaveText("Desktop source");
    await expect(title).toBeVisible();
    const overview = desktop.page.getByRole("dialog", {
      name: "Overview",
      exact: true,
    });
    await expect(overview.getByRole("combobox")).toBeFocused();
    await expect(overview).toContainText("No open Linux workspaces.");
    await desktop.page.keyboard.press("Escape");
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("Invented local draft");
    await desktop.page.keyboard.press("End");
    await desktop.page.keyboard.type(".");
    await expect(composer).toHaveValue("Invented local draft.");
    await desktop.page.screenshot({
      path: info.outputPath("ssh-alias-connected-empty.png"),
    });
    await title.click();
    await expect(
      desktop.page.getByRole("dialog", { name: "Overview" }),
    ).toContainText("Connected to invented-linux. No open Linux workspaces.");
    await desktop.page.screenshot({
      path: info.outputPath("ssh-alias-overview-empty.png"),
    });
  } finally {
    try {
      await desktop.cleanup();
    } finally {
      host.kill("SIGTERM");
      await exited;
      await linux.cleanup();
    }
  }
});

for (const paired of [false, true])
  test(`Registered form links open normal browser tabs (${paired ? "paired" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const server = createServer((_, response) =>
        response.end("<title>Reference</title>"),
      );
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("Missing fixture address");
        const url = `http://127.0.0.1:${address.port}/reference`;
        const chat = await owner.newChat(workspace, "codex");
        const file = path.join(owner.folders[0], "survey.html");
        await writeFile(
          file,
          `<input aria-label="Answer">
    <a target="_blank" href="${url}"><strong>Reference</strong></a>
    <a href="${url}">Plain</a>
    <a href="${url}/cancel" onclick="event.preventDefault()">Cancel</a>
    <button onclick="codPage.submit({answer:document.querySelector('input').value}).then(r=>document.querySelector('output').textContent=r.ok)">Submit</button><output></output>
    <script>window.open('${url}/automatic');document.querySelector('a').click()</script>`,
        );
        const form = await owner.cli<{ paneId: string }>(
          "page",
          "open",
          "--workspace",
          workspace,
          "--conversation",
          chat.id,
          "--path",
          file,
        );
        const expectFormVisible = async () => {
          await expect(desktop.pane(form.paneId)).toBeVisible();
          // The shell tab can return before the native form receives its layout.
          await expect
            .poll(() =>
              desktop.app!.evaluate(({ BrowserWindow, WebContentsView }) =>
                BrowserWindow.getAllWindows()[0].contentView.children.some(
                  (view) =>
                    view instanceof WebContentsView &&
                    view.webContents.getURL().startsWith("cod-artifact:") &&
                    view.getVisible() &&
                    view.getBounds().width > 1 &&
                    view.getBounds().height > 1,
                ),
              ),
            )
            .toBe(true);
        };
        await expectFormVisible();
        const pages = () => desktop.app!.context().pages();
        const page = pages().find((p) => p.url().startsWith("cod-artifact:"))!;
        const input = page.getByLabel("Answer");
        await input.fill("Keep my answer");
        await page.getByText("Cancel").click();
        const references = () => pages().filter((p) => p.url().startsWith(url));
        expect(references()).toHaveLength(0);
        const link = page.getByText("Reference", { exact: true });
        const gestures = [
          () => link.click(),
          () => link.press("Enter"),
          () => page.getByText("Plain").click(),
          () => link.click({ button: "middle" }),
          () => link.click({ modifiers: ["ControlOrMeta"] }),
        ];
        for (const [index, activate] of gestures.entries()) {
          await activate();
          await expect.poll(() => references().length).toBe(index + 1);
          const target = references()[index];
          expect(target.url()).toBe(url);
          expect(
            await target.evaluate(() => typeof (window as any).codPage),
          ).toBe("undefined");
          if (index < 3) {
            await expect(desktop.pane(form.paneId)).toBeHidden();
            await desktop.page
              .getByRole("tab", { name: "survey.html", exact: true })
              .click();
          }
          await expectFormVisible();
          await expect(input).toHaveValue("Keep my answer");
        }
        await page.getByRole("button", { name: "Submit" }).click();
        await expect(page.locator("output")).toHaveText("true");
        await expect.poll(() => owner.prompts()).toHaveLength(1);
        expect(JSON.stringify(await owner.prompts())).toContain(
          "Keep my answer",
        );
      } finally {
        server.close();
      }
    });
  });

test("A paired Linux form restores one origin-bound receipt after a lost reply and restart", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  await prepareHostedCodex(linux);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const dropReply = path.join(desktop.temporary, "invented-form-drop");
  const key = path.join(desktop.temporary, "invented-form-key");
  const file = path.join(linux.folders[0], "report.html");
  const secondary = path.join(linux.folders[0], "secondary.html");
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  async function startHost() {
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
  }
  async function stopHost() {
    if (host?.exitCode === null) host.kill("SIGTERM");
    await exited;
  }

  try {
    await startHost();
    await installHostedCodex(linux);
    await writeFile(
      file,
      `<!doctype html><h1>Invented report</h1>
      <a href="secondary.html">Open appendix</a>
      <form><label>Comment <input name="comment"></label><button>Send comments</button></form>
      <output aria-label="Result"></output><script>
      const output = document.querySelector('output');
      window.addEventListener('load', async () => {
        output.textContent = !window.codPage
          ? 'No form controls for this page'
          : JSON.stringify(await codPage.submit({comment: 'An automatic response must not be sent'}));
      });
      document.querySelector('form').onsubmit = async event => {
        event.preventDefault();
        output.textContent = JSON.stringify(await codPage.submit({comment: document.querySelector('input').value}));
      };
      </script>`,
    );
    await writeFile(
      secondary,
      '<h1>Invented appendix</h1><a href="report.html">Back to report</a>',
    );
    const { id: workspace } = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented form workspace",
      "--folders",
      JSON.stringify(linux.folders),
    );
    const conversation = await linux.newChat(workspace, "codex");
    const another = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented other workspace",
    );
    const foreign = await linux.newChat(another.id, "codex");
    const openForm = (origin = conversation.id, ...flags: string[]) =>
      linux.raw(
        "page",
        "open",
        "--workspace",
        workspace,
        "--conversation",
        origin,
        "--path",
        file,
        ...flags,
      );
    await desktop.start();
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket);
    expect((await openForm()).stderr).toContain("Pair this Linux workspace");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    expect((await openForm(foreign.id)).stderr).toContain(
      "conversation’s Linux workspace",
    );
    await desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      workspace,
    );
    const ordinary = await linux.cli<{ id: string; paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      pathToFileURL(file).href,
    );
    const artifact = () =>
      desktop
        .app!.context()
        .pages()
        .find((page) => page.url().startsWith("cod-artifact://"));
    await expect.poll(() => !!artifact()).toBe(true);
    await expect(artifact()!.locator("output")).toHaveText(
      "No form controls for this page",
    );
    await desktop.page
      .getByRole("tab", { name: "report.html", exact: true })
      .click();
    await expect(desktop.pane(ordinary.paneId)).toBeVisible();
    const closeReport = () =>
      desktop.page.evaluate(
        ({ workspace, id }) =>
          window.cod.invoke({ op: "pane.close", workspace, id }),
        { workspace, id: ordinary.paneId },
      );
    const pinReport = (pinned: boolean) =>
      desktop.page.evaluate(
        ({ workspace, id, pinned }) =>
          window.cod.invoke({ op: "pane.pin", workspace, id, pinned }),
        { workspace, id: ordinary.paneId, pinned },
      );
    const original = artifact()!;
    await pinReport(true);
    await expect(closeReport()).resolves.toMatchObject({ closed: false });
    expect(artifact()).toBe(original);
    await pinReport(false);
    await desktop.page
      .getByRole("tab", { name: "report.html", exact: true })
      .click();
    // A real resize can report the old pane's bounds while a host frame is in flight.
    await beforeNextWorkspaceSnapshot(dropReply, async () => {
      await closeReport();
      await desktop.app!.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        const [width, height] = window.getSize();
        window.setSize(width - 72, height - 32);
      });
      await desktop.page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expect(artifact()).toBe(original);
    });
    await expect(desktop.pane(ordinary.paneId)).not.toBeVisible();
    await expect.poll(() => !!artifact()).toBe(false);
    const opened = await openForm();
    expect(opened.code, opened.stderr).toBe(0);
    const tab = JSON.parse(opened.stdout) as { id: string; paneId: string };
    expect(tab.id).not.toBe(ordinary.id);
    await linux.cli(
      "pane",
      "focus",
      "--workspace",
      workspace,
      "--id",
      conversation.paneId,
    );
    expect(
      JSON.parse((await openForm(conversation.id, "--refresh", "true")).stdout),
    ).toEqual({ ...tab, reused: true });
    expect((await linux.workspace(workspace)).activePaneId).toBe(
      conversation.paneId,
    );
    expect(JSON.parse((await openForm()).stdout)).toEqual({
      ...tab,
      reused: true,
    });
    const identity = {
      workspace,
      pageId: tab.id,
      conversationId: conversation.id,
    };
    for (const op of [
      "workspace-host.artifact-submit",
      "workspace-host.artifact-status",
    ])
      await expect(
        invokeCommand(linux.socket, { op, ...identity }),
      ).rejects.toThrow();
    expect(
      (await readUnpairedWatch(linux.socket)).workspaces.find(
        ({ id }) => id === workspace,
      )?.artifactForms,
    ).toBeUndefined();
    await expect(desktop.pane(tab.paneId)).toBeVisible();
    await expect.poll(() => !!artifact()).toBe(true);
    let form = artifact()!;
    await expect(form.locator("output")).toContainText(
      "Submit the form using its controls",
    );
    await desktop.page.evaluate(
      (workspace) => window.cod.invoke({ op: "pane.reopen", workspace }),
      workspace,
    );
    await expect(desktop.pane(ordinary.paneId)).toBeVisible();
    const reopened = () =>
      desktop
        .app!.context()
        .pages()
        .find(
          (page) => page !== form && page.url().startsWith("cod-artifact://"),
        );
    await expect.poll(() => !!reopened()).toBe(true);
    await expect(reopened()!.locator("output")).toHaveText(
      "No form controls for this page",
    );
    // The host can close the ordinary tab while the desktop is offline.
    await desktop.command("Disconnect Linux host");
    await linux.cli(
      "pane",
      "close",
      "--workspace",
      workspace,
      "--id",
      ordinary.paneId,
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect.poll(() => !!reopened()).toBe(false);
    expect(artifact()).toBe(form);
    await desktop.page
      .getByRole("tab", { name: "report.html", exact: true })
      .click();
    await expect(desktop.pane(tab.paneId)).toBeVisible();
    await form.getByRole("link", { name: "Open appendix" }).click();
    await expect(form.getByRole("heading")).toHaveText("Invented appendix");
    expect(await form.evaluate(() => typeof (window as any).codPage)).toBe(
      "undefined",
    );
    await form.getByRole("link", { name: "Back to report" }).click();
    await expect(form.getByRole("heading")).toHaveText("Invented report");
    expect(await linux.prompts()).toHaveLength(0);
    await form
      .getByRole("textbox", { name: "Comment" })
      .fill("Keep the invented filters");
    await form.screenshot({ path: info.outputPath("bound-linux-form.png") });
    await writeFile(dropReply, "workspace-host.artifact-submit");
    await form.getByRole("button", { name: "Send comments" }).click();
    await expect
      .poll(
        async () =>
          (
            (await desktop.page.evaluate(() =>
              window.cod.invoke({ op: "state" }),
            )) as AppState
          ).remoteWorkspace?.connected,
      )
      .toBe(false);
    await expect(form.locator("html")).toHaveAttribute(
      "data-cod-submission",
      "uncertain",
    );
    await expect.poll(async () => (await linux.prompts()).length).toBe(1);
    await expect
      .poll(async () => (await linux.inspect(conversation.id)).status)
      .toBe("ready");
    expect(JSON.stringify(await linux.prompts())).toContain(
      "Keep the invented filters",
    );
    expect((await linux.inspect(foreign.id)).messages).toHaveLength(0);
    await desktop.stop();
    await stopHost();
    await startHost();
    await desktop.start();
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      workspace,
    );
    await expect(desktop.pane(tab.paneId)).toBeVisible();
    await expect.poll(() => !!artifact()).toBe(true);
    form = artifact()!;
    await expect(form.locator("html")).toHaveAttribute(
      "data-cod-submission",
      "completed",
    );
    await expect(
      form.getByRole("button", { name: "Send comments" }),
    ).toBeDisabled();
    await desktop.page.evaluate(
      ({ workspace, id }) =>
        window.cod.invoke({ op: "pane.close", workspace, id }),
      { workspace, id: tab.paneId },
    );
    await expect.poll(() => !!artifact()).toBe(false);
    await desktop.page.evaluate(
      (workspace) => window.cod.invoke({ op: "pane.reopen", workspace }),
      workspace,
    );
    await expect.poll(() => !!artifact()).toBe(true);
    form = artifact()!;
    await expect(form.locator("html")).toHaveAttribute(
      "data-cod-submission",
      "completed",
    );
    expect(
      await form.evaluate(() =>
        (window as any).codPage.submit({ comment: "duplicate" }),
      ),
    ).toMatchObject({ ok: false });
    const hostWorkspace = readWorkspaceState(linux.data).workspaces.find(
      ({ id }) => id === workspace,
    );
    const receipt = hostWorkspace?.artifactForms?.[tab.id]?.submission;
    expect(receipt?.status).toBe("completed");
    const peer = connect(linux.socket);
    const lines = createInterface({ input: peer });
    try {
      await once(peer, "connect");
      const send = (frame: unknown) => peer.write(JSON.stringify(frame) + "\n");
      const frames = lines[Symbol.asyncIterator]();
      const receive = async (type: string) => {
        while (true) {
          const line = await frames.next();
          if (line.done) throw new Error("Linux form verifier disconnected");
          const frame = JSON.parse(line.value);
          if (frame.type === type) return frame;
        }
      };
      send({ op: "workspace.watch", review: true });
      const { value: challenge } = await receive("review-challenge");
      send({
        type: "review-proof",
        signature: await signWorkspaceReview(key + ".pub", challenge),
      });
      expect((await receive("review-access")).value).toBe(true);
      const submit = (submissionId: string) => ({
        type: "review-command",
        id: 1,
        request: {
          op: "workspace-host.artifact-submit",
          ...identity,
          submissionId,
          payload: {
            comment: "This additional response must never reach the chat",
          },
        },
      });
      send(submit(receipt!.id));
      expect((await receive("review-reply")).result).toEqual(receipt);
      send(submit(randomUUID()));
      expect((await receive("review-reply")).error).toContain(
        "already submitted",
      );
    } finally {
      lines.close();
      peer.destroy();
    }
    expect(await linux.prompts()).toHaveLength(1);
  } finally {
    await desktop.cleanup();
    await stopHost();
    await linux.cleanup();
  }
});

test("Opening a local registered page keeps the Linux composer focused and the local form intact", async () => {
  test.skip(process.platform !== "linux", "The workspace host runs on Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  const exited = once(host, "exit");
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const remote = await linux.cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Invented Linux work",
      "--focus",
      "true",
    );
    const remoteChat = await linux.newChat(remote.id, "codex");
    await desktop.start();
    const local = await desktop.create("Invented local artifact work");
    const chat = await desktop.newChat(local, "codex");
    const file = path.join(desktop.folders[0], "local-artifact.html");
    await writeFile(
      file,
      "<h1>Local artifact</h1><label>Answer<input></label>",
    );
    const openPage = (workspace: string, conversation: string, page = file) => [
      "page",
      "open",
      "--workspace",
      workspace,
      "--conversation",
      conversation,
      "--path",
      page,
    ];
    const opened = await desktop.cli<{ id: string; paneId: string }>(
      ...openPage(local, chat.id),
    );
    const { url } = await desktop.cli<{ url: string }>(
      "browser",
      "inspect",
      "--id",
      opened.id,
    );
    await expect
      .poll(() =>
        desktop
          .app!.context()
          .pages()
          .some((page) => page.url() === url),
      )
      .toBe(true);
    const page = desktop
      .app!.context()
      .pages()
      .find((page) => page.url() === url)!;
    const answer = page.getByLabel("Answer");
    await answer.fill("Unsent local form input");

    await installWorkspaceRelay(desktop);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const header = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    await expect(header).toHaveText("Invented Linux work (invented-linux)");
    const remoteRequest = await desktop.raw(
      ...openPage(remote.id, remoteChat.id),
    );
    expect(remoteRequest.code).toBe(1);
    expect(remoteRequest.stderr).toContain("unavailable in a Linux workspace");
    expect(
      (await desktop.raw(...openPage(local, chat.id, file + ".missing"))).code,
    ).toBe(1);
    await expect(header).toHaveText("Invented Linux work (invented-linux)");

    const remoteComposer = desktop
      .pane(remoteChat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await remoteComposer.click();
    await desktop.page.keyboard.type("Keep the Linux draft");
    expect(await desktop.cli(...openPage(local, chat.id))).toEqual(opened);
    await expect(header).toHaveText("Invented Linux work (invented-linux)");
    await expect(remoteComposer).toBeFocused();
    await desktop.page.keyboard.type(" here");
    await expect(remoteComposer).toHaveValue("Keep the Linux draft here");

    await desktop.overview();
    await desktop.row("Invented local artifact work").click();
    await expect(header).toHaveText("Invented local artifact work");
    await expect(desktop.pane(opened.paneId)).toBeVisible();
    await expect(answer).toHaveValue("Unsent local form input");
    const desktopState = await desktop.page.evaluate(() =>
      window.cod.invoke<AppState>({ op: "state" }),
    );
    expect(desktopState.remoteWorkspace?.connected).toBe(true);
    expect(
      desktopState.browsers.filter((browser) => browser.agentPage),
    ).toHaveLength(1);
    expect(await desktop.prompts()).toHaveLength(0);
  } finally {
    try {
      await desktop.cleanup();
    } finally {
      host.kill("SIGTERM");
      await exited;
      await linux.cleanup();
    }
  }
});

test("Linux connection keeps the native browser context and aligns dialog actions", async ({}, info) => {
  const desktop = new ChatApp();
  await desktop.prepare();
  try {
    await desktop.start();
    await writeFile(
      path.join(desktop.data, "workspace-host.json"),
      JSON.stringify({ alias: "saved-linux", socketPath: "/tmp/saved.sock" }),
    );
    await desktop.app!.evaluate(({ ipcMain }) => {
      const channel = "cod:invoke";
      const handlers = (
        ipcMain as unknown as {
          _invokeHandlers: Map<
            string,
            (
              event: Electron.IpcMainInvokeEvent,
              request: { op: string },
            ) => unknown
          >;
        }
      )._invokeHandlers;
      const original = handlers.get(channel)!;
      ipcMain.removeHandler(channel);
      const gate = new Promise<void>((resolve) => {
        process.once("cod-test-release-remote-target", resolve);
      });
      ipcMain.handle(channel, async (event, request) => {
        const result = await original(event, request);
        if (request.op === "remote.target") await gate;
        return result;
      });
    });
    const workspace = await desktop.create("Invented browser workspace");
    const fixture = path.join(desktop.folders[0], "connection-context.html");
    await writeFile(
      fixture,
      `<!doctype html><title>Invented connection page</title>
       <style>body {background:#147dc1;height:250vh}
       input {position:fixed;left:12px;top:12px}</style>
       <input value="Invented native draft">
       <script>
         window.clicks = 0;
         addEventListener("click", () => window.clicks++);
       </script>`,
    );
    const url = pathToFileURL(fixture).href;
    const browser = await desktop.cli<{ id: string; paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      url,
    );
    const nativePage = () =>
      desktop
        .app!.context()
        .pages()
        .find((page) => page.url() === url);
    await expect.poll(() => !!nativePage()).toBe(true);
    const site = nativePage()!;
    await site.evaluate(() => window.scrollTo(0, 240));
    await site.locator("input").focus();
    await site.locator("input").evaluate((input: HTMLInputElement) => {
      input.setSelectionRange(3, 11);
    });

    const palette = desktop.page.getByRole("dialog", {
      name: "Command palette",
    });
    const dialog = desktop.page.getByRole("dialog", {
      name: "Add Linux host",
    });
    const backdrop = desktop
      .pane(browser.paneId)
      .locator(".browser-overview-backdrop");
    const openNativeCommands = () =>
      desktop.app!.evaluate(({ webContents }, fixtureUrl) => {
        const contents = webContents
          .getAllWebContents()
          .find((wc) => wc.getURL() === fixtureUrl)!;
        contents.focus();
        const modifiers: ("meta" | "control" | "shift")[] = [
          process.platform === "darwin" ? "meta" : "control",
          "shift",
        ];
        contents.sendInputEvent({ type: "keyDown", keyCode: "P", modifiers });
        contents.sendInputEvent({ type: "keyUp", keyCode: "P", modifiers });
      }, url);
    const filter = palette.getByRole("textbox", { name: "Filter commands" });
    const openConnection = palette.getByRole("button", {
      name: "Add Linux host",
      exact: true,
    });
    for (const width of [1280, 760]) {
      await desktop.app!.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0].setContentSize(size, 700);
      }, width);
      await expect
        .poll(() => desktop.page.evaluate(() => innerWidth))
        .toBe(width);
      if (width === 760) {
        await desktop.cli(
          "settings",
          "update",
          "--values",
          JSON.stringify({ "ui.fontSize": 20 }),
        );
        await expect(desktop.page.locator("html")).toHaveCSS(
          "font-size",
          "20px",
        );
      }
      await openNativeCommands();
      await expect(filter).toBeFocused();
      await expect(backdrop).toBeVisible();
      const paletteFrame = await backdrop.evaluate(
        (image: HTMLImageElement) => image.src,
      );
      await filter.fill("Add Linux host");
      if (width === 1280) await filter.press("Enter");
      else await openConnection.click();
      const alias = dialog.getByRole("textbox", { name: "SSH host alias" });
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      const connect = dialog.getByRole("button", {
        name: "Connect",
        exact: true,
      });
      await expect(alias).toBeFocused();
      const socket = dialog.getByRole("textbox", {
        name: "Linux socket path (optional)",
        includeHidden: true,
      });
      if (width === 1280) {
        await expect(backdrop).toBeVisible();
        await expect(socket).toHaveValue("");
        await alias.fill("typed-linux");
        await desktop.app!.evaluate(() =>
          process.emit("cod-test-release-remote-target"),
        );
        await expect(socket).toHaveValue("");
        await expect(alias).toHaveValue("typed-linux");
        await alias.fill("saved-linux");
        await expect(socket).toHaveValue("/tmp/saved.sock");
      } else {
        await expect(alias).toHaveValue("saved-linux");
        await expect(socket).toHaveValue("/tmp/saved.sock");
      }
      await expect(cancel).toHaveText("Cancel");
      await expect(connect).toHaveText("Connect");
      const geometry = await dialog.evaluate((element) => ({
        fits: element.scrollWidth === element.clientWidth,
        actions: [...element.querySelectorAll(".ui-dialog-actions button")].map(
          (button) => {
            const label = document.createRange();
            label.selectNode(button.firstChild!);
            const buttonRect = button.getBoundingClientRect();
            const labelRect = label.getBoundingClientRect();
            return {
              top: buttonRect.top,
              height: buttonRect.height,
              labelCenter:
                labelRect.top - buttonRect.top + labelRect.height / 2,
              outlined:
                getComputedStyle(button).borderTopColor !== "rgba(0, 0, 0, 0)",
            };
          },
        ),
      }));
      await info.attach(`dialog-geometry-${width}.json`, {
        body: JSON.stringify(geometry),
        contentType: "application/json",
      });
      expect(geometry.fits).toBe(true);
      const [cancelBox, connectBox] = geometry.actions;
      expect(cancelBox.top).toBe(connectBox.top);
      expect(cancelBox.height).toBe(connectBox.height);
      expect(cancelBox.outlined).toBe(false);
      for (const button of geometry.actions) {
        expect(Math.abs(button.labelCenter - button.height / 2)).toBeLessThan(
          2,
        );
      }
      await expect(backdrop).toBeVisible();
      const imageUrl = await backdrop.evaluate(
        (image: HTMLImageElement) => image.src,
      );
      expect(imageUrl).toBe(paletteFrame);
      await expect
        .poll(() =>
          backdrop.evaluate((image: HTMLImageElement) => image.naturalWidth),
        )
        .toBeGreaterThan(0);
      const box = (await backdrop.boundingBox())!;
      const sample = {
        x: Math.floor(box.x + 20),
        y: Math.floor(box.y + box.height - 20),
      };
      await expect
        .poll(() =>
          desktop.app!.evaluate(
            async (
              { BrowserWindow, WebContentsView },
              { point, fixtureUrl },
            ) => {
              const window = BrowserWindow.getAllWindows()[0];
              const view = window.contentView.children.find(
                (child) =>
                  child instanceof WebContentsView &&
                  child.webContents.getURL() === fixtureUrl,
              );
              const image = await window.webContents.capturePage({
                ...point,
                width: 1,
                height: 1,
              });
              const [blue, green, red] = image.toBitmap();
              return {
                nativeVisible: view?.getVisible(),
                bluePage: blue > green + 20 && green > red + 40,
              };
            },
            { point: sample, fixtureUrl: url },
          ),
        )
        .toEqual({ nativeVisible: false, bluePage: true });
      await desktop.page.screenshot({
        path: info.outputPath(`linux-connect-${width}.png`),
      });
      await desktop.page.mouse.click(sample.x, sample.y);
      await expect(dialog).toBeVisible();
      expect(
        await site.evaluate(
          () => (window as Window & { clicks?: number }).clicks,
        ),
      ).toBe(0);
      if (width === 1280) await alias.press("Escape");
      else await cancel.click();
      await expect(dialog).toHaveCount(0);
      await expect(backdrop).toHaveCount(0);
      expect(
        await desktop.page.evaluate(
          async (objectUrl) =>
            fetch(objectUrl).then(
              () => false,
              () => true,
            ),
          imageUrl,
        ),
      ).toBe(true);
      await expect
        .poll(() =>
          desktop.app!.evaluate(({ webContents }) =>
            webContents.getFocusedWebContents()?.getURL(),
          ),
        )
        .toBe(url);
      expect(
        await site.locator("input").evaluate((input: HTMLInputElement) => ({
          scroll: window.scrollY,
          start: input.selectionStart,
          end: input.selectionEnd,
        })),
      ).toEqual({ scroll: 240, start: 3, end: 11 });
    }

    // Delay a real native frame past cancellation and the next dialog opening.
    // A retired Commands session must never paint its frame in that dialog.
    await desktop.app!.evaluate(({ webContents }, fixtureUrl) => {
      const contents = webContents
        .getAllWebContents()
        .find((wc) => wc.getURL() === fixtureUrl)!;
      const capture = contents.capturePage.bind(contents);
      let release: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const control = { captured: false, release: release! };
      Object.assign(globalThis, { connectionBackdropTest: control });
      contents.capturePage = async (...args) => {
        contents.capturePage = capture;
        const frame = await capture(...args);
        control.captured = true;
        await gate;
        return frame;
      };
    }, url);
    await openNativeCommands();
    await expect(filter).toBeFocused();
    await expect
      .poll(() =>
        desktop.app!.evaluate(
          () =>
            (
              globalThis as unknown as {
                connectionBackdropTest: { captured: boolean };
              }
            ).connectionBackdropTest.captured,
        ),
      )
      .toBe(true);
    await filter.press("Escape");
    await expect(palette).toHaveCount(0);
    await desktop.command("Add Linux host");
    await expect(dialog).toBeVisible();
    await desktop.app!.evaluate(() =>
      (
        globalThis as unknown as {
          connectionBackdropTest: { release: () => void };
        }
      ).connectionBackdropTest.release(),
    );
    await desktop.page.evaluate(
      () =>
        new Promise<void>((done) =>
          requestAnimationFrame(() => requestAnimationFrame(() => done())),
        ),
    );
    await expect(backdrop).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();

    // A new connection may capture again, but navigation invalidates the old page.
    await openNativeCommands();
    await expect(filter).toBeFocused();
    await filter.fill("Add Linux host");
    await filter.press("Enter");
    await expect(backdrop).toBeVisible();
    const nextPage = path.join(desktop.folders[0], "connection-next.html");
    await writeFile(nextPage, "<title>Another invented page</title>");
    const nextUrl = pathToFileURL(nextPage).href;
    await desktop.cli(
      "browser",
      "navigate",
      "--id",
      browser.id,
      "--url",
      nextUrl,
    );
    await expect(backdrop).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Cancel" }).click();

    const emptyWorkspace = await desktop.create("Invented empty workspace");
    await desktop.cli(
      "browser",
      "open",
      "--workspace",
      emptyWorkspace,
      "--url",
      "about:blank",
    );
    const address = desktop.page.getByRole("combobox", { name: "Address" });
    await address.focus();
    await desktop.command("Add Linux host");
    await expect(dialog).toBeVisible();
    await expect(
      desktop.page.locator(".browser-overview-backdrop"),
    ).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(address).toBeFocused();
  } finally {
    await desktop.cleanup();
  }
});

test("Linux workspace reconnect preserves host files, Codex chat and a running terminal", async ({}) => {
  test.skip(
    process.platform !== "linux",
    "The production workspace host runs on Linux",
  );
  const desktop = new ChatApp();
  const linux = new ChatApp();
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  await desktop.prepare();
  await linux.prepare();
  const message = "Invented remote chat input";
  const options = {
    options: true,
    multipleModels: true,
    reasoningOptions: true,
    alternateReasoning: true,
    configuredDraftModel: "fixture-alternate",
    configuredDraftReasoning: "xhigh",
    draftOptionsCwd: linux.folders[0],
  };
  await prepareHostedCodex(linux, {
    ...options,
    messengerActivityFinal: `DONE ${message}`,
  });
  try {
    linux.socket = path.join(linux.data, "cod.sock");
    linux.environment.COD_SOCKET_PATH = linux.socket;
    linux.environment.COD_TERMINAL_SHELL = "/bin/sh";
    linux.environment.COD_TERMINAL_ARGS = '["-i"]';
    linux.environment.HISTFILE = "/dev/null";
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    const workspace = (await linux.state()).activeWorkspaceId!;
    await linux.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Remote fixture",
    );
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      linux.folders[0],
    );
    const { paneId: filePane } = await linux.cli<{ paneId: string }>(
      "file",
      "open",
      "--workspace",
      workspace,
      "--path",
      linux.file,
    );
    const terminal = await linux.cli<{
      id: string;
      paneId: string;
      pid: number;
    }>("terminal", "open", "--workspace", workspace, "--cwd", linux.folders[0]);
    const inspectTerminal = () =>
      linux.cli<{ pid: number; output: string }>(
        "terminal",
        "inspect",
        "--id",
        terminal.id,
      );
    const terminalPid = (await inspectTerminal()).pid;
    expect(terminalPid).toBeGreaterThan(0);

    await desktop.start();
    const local = await desktop.create("Local fixture");
    await desktop.command("New chat");
    const draft = desktop.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await draft.fill("Unsaved desktop draft");
    const desktopCatalogs = async () =>
      (await desktop.records()).filter(
        ({ message }) => message?.method === "model/list",
      );
    await expect
      .poll(async () => (await desktopCatalogs()).length)
      .toBeGreaterThan(0);
    const localCatalogs = await desktopCatalogs();

    const dropReply = path.join(desktop.temporary, "drop-reply");
    await installWorkspaceRelay(desktop, dropReply);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const header = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    await expect(header).toHaveText("Remote fixture (invented-linux)");

    await desktop.overview();
    await expect(desktop.row("Remote fixture")).toContainText("invented-linux");
    await desktop.page.keyboard.press("Escape");
    await desktop.page
      .getByRole("tab", { name: "spec.md", exact: true })
      .click();
    const editor = desktop.page.getByRole("textbox", {
      name: "File contents",
      exact: true,
    });
    await expect(editor).toHaveValue(
      "# Invented specification\n\nInitial text.\n",
    );
    await editor.fill("# Edited on the host\n");
    await editor.press(`${modifier}+s`);
    await expect
      .poll(() => readFile(linux.file, "utf8"))
      .toBe("# Edited on the host\n");
    expect(await readFile(desktop.file, "utf8")).toContain("Initial text.");

    await desktop.command("New chat");
    await expect(draft).toBeVisible();
    const remoteModel = desktop.page.getByRole("button", {
      name: "Model",
      exact: true,
    });
    const remoteEffort = desktop.page.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    const choices = desktop.page.getByRole("dialog", {
      name: "Actions",
      exact: true,
    });
    await expect(remoteModel).toHaveText("Alternate fixture");
    await expect(remoteEffort).toHaveText("Extra high");
    expect(
      (await linux.records()).some(
        ({ message }) =>
          message?.method === "config/read" &&
          message.params?.cwd === linux.folders[0],
      ),
    ).toBe(true);
    await remoteModel.click();
    await choices
      .getByRole("button", { name: "Alternate fixture", exact: true })
      .click();
    await expect(remoteModel).toHaveText("Alternate fixture");
    await expect(remoteEffort).toHaveAttribute("aria-busy", "false");
    await remoteEffort.click();
    await choices
      .getByRole("button", { name: "Extra high", exact: true })
      .click();
    await expect(remoteEffort).toHaveText("Extra high");
    await expect(remoteEffort).toHaveAttribute("aria-busy", "false");
    expect((await linux.cli<AppState>("state")).conversations).toHaveLength(0);
    expect(await linux.prompts()).toHaveLength(0);
    expect(await desktopCatalogs()).toEqual(localCatalogs);
    await beforeNextWorkspaceSnapshot(dropReply, async () => {
      await draft.fill(message);
      await draft.press("Enter");
      await expect.poll(async () => (await linux.prompts()).length).toBe(1);
    });
    await expect(
      desktop.page.getByText("DONE " + message, { exact: true }),
    ).toBeVisible();
    expect((await linux.prompts())[0].message?.params).toMatchObject({
      model: "fixture-alternate",
      effort: "xhigh",
    });
    expect((await desktop.raw("state")).stdout).not.toContain(message);
    expect((await linux.raw("state")).stdout).toContain(message);

    const hosted = (
      await linux.cli<{ conversations: Chat[] }>("state")
    ).conversations.find((conversation) =>
      conversation.messages.some((item) => item.text === message),
    )!;
    await expect
      .poll(async () => (await linux.inspect(hosted.id)).status)
      .toBe("ready");
    await linux.cli("conversation", "show", "--id", hosted.id);
    await desktop.overview();
    const completedRow = desktop.page.locator(
      `.overview-row[data-navigation-key="conversation:${hosted.id}"]`,
    );
    await expect(completedRow).toHaveAttribute("data-status", "ready");
    await completedRow.locator(".overview-item").click();
    await expect(draft).toBeFocused();
    await desktop.overview();
    await expect(completedRow).toHaveAttribute("data-status", "");
    await desktop.page.keyboard.press("Escape");

    const commands = desktop.page.getByRole("button", {
      name: /Codex .*command history/,
    });
    await commands.press("Enter");
    await expect(
      desktop.page.getByRole("list", { name: /Commands for Codex/ }),
    ).toContainText("echo invented-tool");
    await desktop.page.keyboard.press("Escape");
    await expect(commands).toBeFocused();
    await linux.send(hosted.id, "[hold] Another active Linux turn");
    await expect
      .poll(async () => (await linux.inspect(hosted.id)).status)
      .toBe("working");
    const followUp = "Unsent while the host is busy";
    await draft.fill(followUp);
    await draft.press("Enter");
    await expect(
      desktop.page.getByRole("status", { name: "Conversation status" }),
    ).toHaveText("Wait for the active or queued Codex work before sending");
    await expect(draft).toHaveValue(followUp);
    expect(
      (await linux.prompts()).map((record) => JSON.stringify(record)),
    ).not.toContainEqual(expect.stringContaining(followUp));
    await linux.cli("conversation", "interrupt", "--id", hosted.id);

    await expect
      .poll(async () => (await linux.inspect(hosted.id)).status)
      .toBe("ready");
    const admitted = "Accepted by the host before the connection dropped";
    await draft.fill(admitted);
    await writeFile(dropReply + ".offline", "");
    await writeFile(dropReply, "conversation.send");
    await draft.press("Enter");
    await expect(header).toHaveText(
      "Remote fixture (invented-linux, disconnected)",
    );
    await expect(draft).toHaveValue(admitted);
    const unknown = desktop.page.getByRole("status", {
      name: "Conversation status",
    });
    await expect(unknown).toContainText(
      "The Linux host did not confirm this message.",
    );
    await draft.press("Enter");
    await expect(draft).toHaveValue(admitted);
    const nextDraft = "A different draft typed while disconnected";
    await draft.fill(nextDraft);
    await unlink(dropReply + ".offline");
    await desktop.command("Reconnect to Linux host");
    await expect(draft).toHaveValue(nextDraft);
    await expect(unknown).toBeHidden();
    await expect
      .poll(async () => (await linux.raw("state")).stdout)
      .toContain(nextDraft);
    await linux.configureManagedCodex({
      ...options,
      messengerActivityFinal: `DONE ${nextDraft}`,
    });
    await draft.press("Enter");
    await expect(
      desktop.page.getByText("DONE " + nextDraft, { exact: true }),
    ).toBeVisible();
    expect(
      (await linux.inspect(hosted.id)).messages.filter(
        (item) => item.role === "user" && item.text === admitted,
      ),
    ).toHaveLength(1);

    await desktop.overview();
    await desktop.row("Local fixture").click();
    await expect(header).toHaveText("Local fixture");
    await expect(draft).toHaveValue("Unsaved desktop draft");
    expect((await desktop.state()).activeWorkspaceId).toBe(local);

    await desktop.overview();
    await desktop.row("Remote fixture").click();
    await expect(header).toHaveText("Remote fixture (invented-linux)");
    await linux.cli(
      "terminal",
      "write",
      "--id",
      terminal.id,
      "--data",
      "stty -echo; while [ ! -e release-terminal ]; do sleep .05; done; printf '\\nINVENTED_RECONNECTED_PTY\\n'\n",
    );
    await writeFile(dropReply + ".offline", "");
    await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
    await expect(header).toHaveText(
      "Remote fixture (invented-linux, disconnected)",
    );
    await linux.cli(
      "file",
      "save",
      "--workspace",
      workspace,
      "--pane-id",
      filePane,
      "--content",
      "# Changed while disconnected\n",
      "--expected-content",
      "# Edited on the host\n",
    );
    await writeFile(path.join(linux.folders[0], "release-terminal"), "");
    await expect.poll(inspectTerminal).toEqual(
      expect.objectContaining({
        pid: terminalPid,
        output: expect.stringMatching(/\nINVENTED_RECONNECTED_PTY\r?\n/),
      }),
    );

    await unlink(dropReply + ".offline");
    await desktop.command("Reconnect to Linux host");
    await expect(header).toHaveText("Remote fixture (invented-linux)");
    await desktop.overview();
    const remoteTerminal = desktop.page
      .getByRole("dialog", { name: "Overview", exact: true })
      .locator(
        `button.overview-item[data-navigation-key="terminal:${terminal.id}"]`,
      );
    await remoteTerminal.click();
    await expect(
      desktop
        .pane(terminal.paneId)
        .getByRole("region", { name: "Terminal output" }),
    ).toContainText("INVENTED_RECONNECTED_PTY");
    await desktop.page
      .getByRole("tab", { name: "spec.md", exact: true })
      .click();
    await expect(editor).toHaveValue("# Changed while disconnected\n");
  } finally {
    await desktop.cleanup();
    if (host?.exitCode === null) host.kill("SIGTERM");
    await exited;
    await linux.cleanup();
  }
});

test("Overview ranks pinned and recent workspaces across desktop and Linux restarts", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  const startHost = async () => {
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
  };
  const stopHost = async () => {
    host?.kill("SIGTERM");
    await exited;
    host = undefined;
    exited = undefined;
  };
  try {
    await startHost();
    const remoteNames = ["Invented MRU host A", "Invented MRU host B"];
    const remoteTargets = [];
    for (const name of remoteNames) {
      remoteTargets.push({
        name,
        ...(await linux.cli<{ id: string }>(
          "workspace",
          "create",
          "--name",
          name,
        )),
      });
    }
    const [remoteA, remoteB] = remoteTargets;
    await desktop.start();
    const localNameA = "Invented MRU local A";
    const localNameB = "Invented MRU local B";
    const localA = { name: localNameA, id: await desktop.create(localNameA) };
    const localB = { name: localNameB, id: await desktop.create(localNameB) };
    await installWorkspaceRelay(desktop);
    const initial = await desktop.overview();
    await initial.getByRole("button", { name: "Add Linux host" }).click();
    const hostSetup = desktop.page.getByRole("dialog", {
      name: "Add Linux host",
    });
    await expect(
      hostSetup.getByRole("textbox", { name: "SSH host alias" }),
    ).toBeFocused();
    await desktop.page.screenshot({
      path: info.outputPath("overview-add-host.png"),
    });
    await desktop.page.keyboard.press("Escape");
    await expect(
      initial.getByRole("button", { name: "Add Linux host" }),
    ).toBeFocused();
    await desktop.page.keyboard.press("Escape");
    await connectAndOpenWorkspace(desktop, linux.socket);

    type Target = { id: string; name: string };
    const row = ({ id }: Target, closed = false) =>
      desktop.page.locator(
        `button.overview-item[data-navigation-key="${closed ? "closed-" : ""}workspace:${id}"]`,
      );
    const search = async () => (await desktop.overview()).getByRole("combobox");
    const switchTo = async (target: Target, closed = false) => {
      const dialog = await desktop.overview();
      if (closed) {
        const closedToggle = dialog.getByRole("button", {
          name: "Show closed workspaces and cancelled reviews",
        });
        if ((await closedToggle.getAttribute("aria-pressed")) !== "true")
          await closedToggle.click();
      }
      const input = dialog.getByRole("combobox");
      await input.fill(target.name);
      await row(target, closed).hover();
      await expect(row(target, closed)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await input.press("Enter");
      await expect(dialog).toBeHidden();
      const suffix = remoteNames.includes(target.name)
        ? " (invented-linux)"
        : "";
      await expect(
        desktop.page.getByRole("button", { name: "Overview", exact: true }),
      ).toHaveText(target.name + suffix);
    };
    const order = async (...targets: Target[]) => {
      const input = await search();
      await input.fill("Invented MRU");
      await expect
        .poll(() =>
          desktop.page
            .locator('button.overview-item[data-navigation-key^="workspace:"]')
            .evaluateAll((buttons) =>
              buttons.map((button) =>
                button.getAttribute("data-navigation-key"),
              ),
            ),
        )
        .toEqual(targets.map(({ id }) => `workspace:${id}`));
    };
    const action = async (target: Target, label: string) => {
      const input = await search();
      await input.fill("Invented MRU");
      await row(target).hover();
      await input.press("Shift+F10");
      await desktop.page
        .locator(".context-menu")
        .getByRole("button", {
          name: label,
          exact: true,
        })
        .click();
    };

    await order(localA, localB, remoteA, remoteB);
    for (const target of [localA, remoteA, localB, remoteB])
      await switchTo(target);
    await order(remoteB, localB, remoteA, localA);
    await action(localA, "Pin workspace");
    await action(remoteA, "Pin workspace");
    await order(remoteA, localA, remoteB, localB);
    await switchTo(localA);
    await order(localA, remoteA, remoteB, localB);
    await expect(row(localA)).toHaveAccessibleName(/Pinned/);
    await expect(row(remoteA)).toHaveAccessibleName(/Pinned/);
    await linux.cli("workspace", "focus", "--id", remoteB.id);
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      remoteB.id,
      "--path",
      linux.folders[0],
    );
    const unpinned = await linux.workspace(remoteB.id);
    await linux.cli(
      "pane",
      "pin",
      "--workspace",
      remoteB.id,
      "--id",
      unpinned.activePaneId,
      "--pinned",
      "true",
    );
    await order(localA, remoteA, remoteB, localB);
    expect(
      (await linux.workspace(remoteA.id)).panes.some(({ pinned }) => pinned),
    ).toBe(false);
    const hostState = await linux.cli<AppState>("state");
    expect(
      hostState.workspaces.find(({ id }) => id === remoteB.id)?.pinned,
    ).toBeUndefined();
    await desktop.page.screenshot({
      path: info.outputPath("overview-workspace-pins-and-mru.png"),
    });

    await desktop.stop();
    await stopHost();
    await startHost();
    await desktop.start();
    await order(localA, remoteA, remoteB, localB);
    await expect(await search()).toBeFocused();
    await action(remoteA, "Close workspace");
    await expect(row(remoteA)).toHaveCount(0);
    await switchTo(remoteA, true);
    await order(remoteA, localA, remoteB, localB);
    await action(remoteA, "Unpin workspace");
    await order(localA, remoteA, remoteB, localB);
    await expect(row(remoteA)).not.toHaveAccessibleName(/Pinned/);

    await desktop.stop();
    await stopHost();
    await desktop.start();
    const input = await search();
    await input.fill(remoteB.name);
    const retry = desktop.page.getByRole("button", {
      name: "Reconnect to invented-linux",
    });
    await expect(
      desktop.page.locator(
        '.workspace-overview .ui-notice[data-tone="warning"]',
      ),
    ).toContainText("invented-linux is offline.");
    await expect(retry).toBeVisible({ timeout: 20000 });
    await expect(row(remoteB)).toBeVisible();
    await expect(input).toBeFocused();
    await input.press("Tab");
    await desktop.page.keyboard.press("Tab");
    await desktop.page.keyboard.press("Tab");
    await expect(retry).toBeFocused();
    await desktop.page.screenshot({
      path: info.outputPath("overview-reconnect.png"),
    });
    await retry.press("Enter");
    await expect(retry).toBeEnabled();
    await expect(row(remoteB)).toBeVisible();
    await input.click();
    await startHost();
    await expect(retry).toBeHidden({ timeout: 20000 });
    await expect(
      desktop.page.locator(".workspace-overview .action-error"),
    ).toHaveCount(0);
    await expect(row(remoteB)).toBeVisible();
    await expect(
      desktop.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText(localA.name);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(remoteB.name);
    await input.press("Enter");
    await expect(
      desktop.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText(remoteB.name + " (invented-linux)");
    const hostMenu = (await desktop.overview()).getByRole("button", {
      name: "Linux host · invented-linux",
    });
    await hostMenu.press("Enter");
    const disconnect = desktop.page
      .locator(".context-menu")
      .getByRole("button", { name: "Disconnect Linux host" });
    await expect(disconnect).toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("overview-host-menu.png"),
    });
    await desktop.page.keyboard.press("Escape");
    await expect(hostMenu).toBeFocused();
    await hostMenu.press("Space");
    await disconnect.click();
    await expect(row(remoteB)).toContainText("Disconnected");
    await desktop.stop();
    await desktop.start();
    const dialog = await desktop.overview();
    const connect = dialog.getByRole("button", {
      name: "Connect to invented-linux",
      exact: true,
    });
    await expect(connect).toBeVisible();
    await expect(row(remoteB)).toContainText("Disconnected");
    await expect(dialog).toContainText("invented-linux is disconnected.");
    const searchSaved = dialog.getByRole("combobox");
    await searchSaved.fill(remoteB.name);
    await searchSaved.press("Enter");
    await expect(connect).toBeFocused();
    await expect(row(remoteB)).toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("overview-connect.png"),
    });
    await connect.press("Enter");
    await expect(connect).toBeHidden();
    await expect(row(remoteB)).toBeVisible();
    await expect(dialog.getByRole("combobox")).toBeFocused();
  } finally {
    await desktop.cleanup();
    await stopHost();
    await linux.cleanup();
  }
});

for (const changeSearch of [false, true]) {
  test(`Overview reconnects a saved Linux row and ${changeSearch ? "respects a later search" : "opens only that workspace"}`, async () => {
    await withChat(true, async (desktop, owner, workspace, relay) => {
      await desktop.cli(
        "workspace",
        "create",
        "--name",
        "Orchard",
        "--focus",
        "true",
      );
      const other = await owner.cli<{ id: string }>(
        "workspace",
        "create",
        "--name",
        "Lantern",
        "--focus",
        "true",
      );
      const remote = () =>
        desktop.page.evaluate(
          async () =>
            (await window.cod.invoke<AppState>({ op: "state" }))
              .remoteWorkspace,
        );
      await expect
        .poll(async () => (await remote())?.ids)
        .toEqual(expect.arrayContaining([workspace, other.id]));
      await desktop.stop();
      await writeFile(relay + ".offline", "x");
      await desktop.start();
      await expect
        .poll(() => readFile(relay + ".failures", "utf8").catch(() => ""))
        .toContain("x");
      const dialog = await desktop.overview();
      const search = dialog.getByRole("combobox");
      await search.fill("Draft recovery");
      const row = dialog.locator(
        `button.overview-item[data-navigation-key="workspace:${workspace}"]`,
      );
      await expect(row).toContainText("Offline");
      await writeFile(relay + ".hold", "workspace.watch");
      await unlink(relay + ".offline");
      await search.press("Enter");
      await expect
        .poll(() =>
          access(relay + ".hold.seen").then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
      if (changeSearch) await search.fill("Lantern");
      await unlink(relay + ".hold");
      await expect.poll(async () => (await remote())?.connected).toBe(true);
      const title = desktop.page.getByRole("button", {
        name: "Overview",
        exact: true,
      });
      if (changeSearch) {
        await expect(title).toHaveText("Orchard");
        await expect(search).toBeFocused();
        await expect(search).toHaveValue("Lantern");
        await search.press("Enter");
      }
      await expect(dialog).toBeHidden();
      await expect(title).toHaveText(
        (changeSearch ? "Lantern" : "Draft recovery") + " (invented-linux)",
      );
      expect((await remote())?.reviewAccess).toBe(true);
    });
  });
}

test("Overview closes and reopens a connected workspace without losing its session", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  await prepareHostedCodex(linux);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  const host = spawn(
    process.execPath,
    ["dist/workspace-host.cjs", linux.data],
    {
      env: linux.environment,
      stdio: "ignore",
    },
  );
  const exited = once(host, "exit");
  try {
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    const previousName = "Invented prior workspace";
    const targetName = "Invented archived workspace";
    const previous = await linux.cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      previousName,
    );
    const target = await linux.cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      targetName,
    );
    const chat = await linux.newChat(target.id, "codex");
    const prompt = "Invented discussion before archiving";
    await linux.send(chat.id, prompt);
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");
    await linux.cli("workspace", "focus", "--id", previous.id);

    await desktop.start();
    const local = await desktop.create("Invented local workspace");
    const relayControl = path.join(desktop.temporary, "test-relay");
    await installWorkspaceRelay(desktop, relayControl);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const selector = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    const overview = () => desktop.overview();
    const targetRow = (closed = false) =>
      desktop.page.locator(
        `button.overview-item[data-navigation-key="${closed ? "closed-" : ""}workspace:${target.id}"]`,
      );
    const showClosed = async () => {
      const filter = (await overview()).getByRole("button", {
        name: "Show closed workspaces and cancelled reviews",
      });
      if ((await filter.getAttribute("aria-pressed")) !== "true")
        await filter.click();
      await expect(targetRow(true)).toBeVisible();
    };
    await expect(selector).toHaveText(`${previousName} (invented-linux)`);
    await overview();
    await targetRow().click();
    await expect(selector).toHaveText(`${targetName} (invented-linux)`);
    const search = (await overview()).getByRole("combobox");
    await targetRow().hover();
    await search.press(`${modifier}+W`);
    await expect(targetRow()).toHaveCount(0);
    await expect(selector).toHaveText(`${previousName} (invented-linux)`);
    expect((await desktop.workspace(local)).name).toBe(
      "Invented local workspace",
    );

    await showClosed();
    await writeFile(relayControl + ".offline", "");
    await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
    await expect(selector).toHaveText(
      `${previousName} (invented-linux, disconnected)`,
    );
    await targetRow(true).click();
    await expect((await overview()).getByRole("alert")).toHaveText(
      "Reconnect to the Linux workspace first",
    );
    expect(
      (await linux.cli<AppState>("state")).closedWorkspaces?.map(
        ({ workspace }) => workspace.id,
      ),
    ).toContain(target.id);
    await desktop.page.keyboard.press("Escape");
    await unlink(relayControl + ".offline");
    await desktop.command("Reconnect to Linux host");
    await expect(selector).toHaveText(`${previousName} (invented-linux)`);
    await showClosed();
    await targetRow(true).click();
    await expect(selector).toHaveText(`${targetName} (invented-linux)`);
    expect(await linux.inspect(chat.id)).toMatchObject({
      nativeId: chat.nativeId,
      paneId: chat.paneId,
    });
    await expect(
      desktop.pane(chat.paneId).getByText(prompt, { exact: true }),
    ).toBeVisible();

    const terminal = await linux.cli<{ id: string }>(
      "terminal",
      "open",
      "--workspace",
      target.id,
      "--cwd",
      linux.folders[0],
    );
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).terminals.find(
            ({ id }) => id === terminal.id,
          )?.status,
      )
      .toBe("running");
    await linux.send(chat.id, "[hold] Invented active task");
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("working");
    const closeFromMenu = async () => {
      await overview();
      await targetRow().hover();
      await search.press("Shift+F10");
      await desktop.page
        .locator(".context-menu")
        .getByRole("button", { name: "Close workspace", exact: true })
        .click();
    };
    await closeFromMenu();
    const closeGuard = desktop.page.getByRole("dialog", {
      name: "Close workspace",
      exact: true,
    });
    await expect(closeGuard.locator("p")).toHaveText(
      "1 active agent will stop. 1 terminal will close.",
    );
    await desktop.page.screenshot({
      path: info.outputPath("close-connected-agent-and-terminal.png"),
    });
    await closeGuard
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    expect((await linux.workspace(target.id)).name).toBe(targetName);
    await closeFromMenu();
    await closeGuard
      .getByRole("button", { name: "Stop and close", exact: true })
      .click();
    await showClosed();
    await targetRow(true).click();
    const reopenGuard = desktop.page.getByRole("dialog", {
      name: "Reopen workspace?",
      exact: true,
    });
    await expect(reopenGuard.getByText(/with new shells/)).toBeVisible();
    await reopenGuard
      .getByRole("button", { name: "Reopen workspace", exact: true })
      .click();
    await expect(selector).toHaveText(`${targetName} (invented-linux)`);
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).terminals.find(
            ({ workspaceId }) => workspaceId === target.id,
          )?.status,
      )
      .toBe("running");
    expect(
      (await linux.cli<AppState>("state")).terminals.find(
        ({ workspaceId }) => workspaceId === target.id,
      )?.id,
    ).not.toBe(terminal.id);
  } finally {
    await desktop.cleanup();
    if (host.exitCode === null) host.kill("SIGTERM");
    await exited;
    await linux.cleanup();
  }
});

test("Quick Terminal keeps independent Local and Linux PTYs through disconnect and workspace close", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "The production workspace host requires Linux",
  );
  test.setTimeout(45_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  const home = path.join(desktop.temporary, "local-home");
  await mkdir(home);
  for (const app of [desktop, linux]) {
    app.environment.COD_TERMINAL_SHELL = "/bin/sh";
    app.environment.COD_TERMINAL_ARGS = '["-i"]';
    app.environment.HISTFILE = "/dev/null";
  }
  desktop.environment.HOME = home;
  try {
    linux.socket = path.join(linux.data, "cod.sock");
    linux.environment.COD_SOCKET_PATH = linux.socket;
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    const workspace = (await linux.cli<AppState>("state")).activeWorkspaceId!;
    await linux.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Invented Linux workspace",
    );
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      linux.folders[0],
    );
    await desktop.start();
    const local = await desktop.create("Invented Local workspace");
    const relayControl = path.join(desktop.temporary, "test-relay");
    await installWorkspaceRelay(desktop, relayControl);
    await connectAndOpenWorkspace(desktop, linux.socket);
    // Selecting the row records lastUsedAt. Opening Quick Terminal must leave it intact.
    const original = (await linux.cli<AppState>("state")).workspaces.find(
      (item) => item.id === workspace,
    )!;
    const dialog = desktop.page.getByRole("dialog", { name: "Quick Terminal" });
    const input = dialog.getByRole("textbox", { name: "Terminal input" });
    const output = dialog.getByRole("region", { name: "Terminal output" });
    const select = dialog.getByRole("combobox", {
      name: "Quick Terminal host",
    });
    const toggle = () => desktop.page.keyboard.press("Control+Backquote");
    const inspect = (app: ChatApp, id: string) =>
      app.cli<{ id: string; pid: number; cwd: string; output: string }>(
        "terminal",
        "inspect",
        "--id",
        id,
      );
    const enter = async (line: string) => {
      await expect(input).toBeFocused();
      await desktop.page.keyboard.type(line);
      await input.press("Enter");
    };
    await toggle();
    await expect(input).toBeFocused();
    await expect(select).toHaveValue("linux");
    await expect(select.locator("selectedcontent")).toHaveText(
      "invented-linux",
    );
    expect(
      (await linux.cli<AppState>("state")).workspaces.find(
        (item) => item.id === workspace,
      ),
    ).toEqual(original);
    const remoteId = (await linux.cli<AppState>("state")).quickTerminals![0]!
      .id;
    const remote = await inspect(linux, remoteId);
    expect(remote.cwd).toBe(linux.folders[0]);
    await enter("printf 'SSH_QUICK_OUTPUT\\n'");
    await expect(output).toContainText("SSH_QUICK_OUTPUT");
    await desktop.page.screenshot({
      path: info.outputPath("quick-terminal-linux.png"),
    });

    await select.focus();
    await desktop.page.keyboard.press("Space");
    await expect
      .poll(() => select.evaluate((control) => control.matches(":open")))
      .toBe(true);
    await desktop.page.keyboard.press("Escape");
    await expect
      .poll(() => select.evaluate((control) => control.matches(":open")))
      .toBe(false);
    await expect(dialog).toBeVisible();
    await expect(select).toBeFocused();
    await expect(select).toHaveValue("linux");
    await desktop.page.keyboard.press("Space");
    await expect
      .poll(() => select.evaluate((control) => control.matches(":open")))
      .toBe(true);
    await desktop.page.keyboard.press("ArrowUp");
    await desktop.page.keyboard.press("Enter");
    await expect(select).toHaveValue("local");
    await enter("printf 'LOCAL_QUICK_OUTPUT\\n'");
    await expect(output).toContainText("LOCAL_QUICK_OUTPUT");
    await expect(output).not.toContainText("SSH_QUICK_OUTPUT");
    const companionId = (
      await desktop.cli<AppState>("state")
    ).quickTerminals!.find(
      ({ id, workspaceId }) => workspaceId === workspace && id !== remoteId,
    )!.id;
    const companion = await inspect(desktop, companionId);
    expect(companion.cwd).toBe(home);
    await toggle();
    await expect(dialog).toHaveCount(0);
    await desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      local,
    );
    await expect(desktop.page.locator("#workspace-selector")).toHaveText(
      "Invented Local workspace",
    );
    await toggle();
    await expect(dialog.getByText("Local", { exact: true })).toBeVisible();
    await expect(select).toHaveCount(0);
    await toggle();
    await desktop.page.evaluate(
      (id) => window.cod.invoke({ op: "workspace.focus", id }),
      workspace,
    );
    await expect(desktop.page.locator("#workspace-selector")).toHaveText(
      "Invented Linux workspace (invented-linux)",
    );
    await toggle();
    await expect(select).toHaveValue("local");
    await expect(output).toContainText("LOCAL_QUICK_OUTPUT");

    await select.focus();
    await select.selectOption("linux");
    await expect(output).toContainText("SSH_QUICK_OUTPUT");
    // Cached output can appear before quick-open acknowledges the host switch.
    await expect(input).toBeFocused();
    await writeFile(relayControl + ".offline", "");
    await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
    await expect(dialog.getByRole("status")).toContainText(
      "Disconnected from invented-linux",
    );
    await expect(dialog.locator(".ui-notice")).toHaveAttribute(
      "data-tone",
      "warning",
    );
    await expect(desktop.page.locator("#status")).not.toContainText(
      "Connected to invented-linux.",
    );
    await expect(output).toContainText("SSH_QUICK_OUTPUT");
    await desktop.page.screenshot({
      path: info.outputPath("quick-terminal-disconnected.png"),
    });
    await linux.cli(
      "terminal",
      "write",
      "--id",
      remoteId,
      "--data",
      "printf 'MISSED_QUICK_OUTPUT\\n'\n",
    );
    await select.selectOption("local");
    await enter("printf 'LOCAL_OFFLINE_OUTPUT\\n'");
    await expect(output).toContainText("LOCAL_OFFLINE_OUTPUT");
    expect((await inspect(desktop, companion.id)).pid).toBe(companion.pid);
    await select.selectOption("linux");
    await unlink(relayControl + ".offline");
    await dialog
      .getByRole("button", { name: "Reconnect", exact: true })
      .click();
    await expect(
      dialog.getByRole("button", { name: "Reconnect", exact: true }),
    ).toHaveCount(0);
    await expect(output).toContainText("MISSED_QUICK_OUTPUT");
    expect((await inspect(linux, remote.id)).pid).toBe(remote.pid);
    await select.selectOption("local");
    await expect(output).toContainText("LOCAL_OFFLINE_OUTPUT");
    expect((await inspect(desktop, companion.id)).pid).toBe(companion.pid);
    await desktop.stop();
    await expect
      .poll(() => {
        try {
          process.kill(companion.pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);
    expect((await inspect(linux, remote.id)).pid).toBe(remote.pid);
    {
      using db = openWorkspaceState(desktop.data, true);
      const meta = db
        .prepare(
          "SELECT body FROM records WHERE kind = 'meta' AND id = 'state'",
        )
        .get();
      expect(JSON.parse(String(meta?.body))).not.toHaveProperty(
        "quickTerminals",
      );
    }

    await desktop.start();
    await openHostedWorkspace(desktop, workspace);
    await expect(desktop.page.locator("#workspace-selector")).toHaveText(
      "Invented Linux workspace (invented-linux)",
    );
    const restarted = desktop.page.getByRole("dialog", {
      name: "Quick Terminal",
    });
    const newInput = restarted.getByRole("textbox", { name: "Terminal input" });
    const newSelect = restarted.getByRole("combobox", {
      name: "Quick Terminal host",
    });
    await toggle();
    await expect(newInput).toBeFocused();
    await expect(newSelect).toHaveValue("linux");
    await expect(
      restarted.getByRole("region", { name: "Terminal output" }),
    ).toContainText("MISSED_QUICK_OUTPUT");
    await newSelect.selectOption("local");
    await expect(newInput).toBeFocused();
    const restartedId = (
      await desktop.cli<AppState>("state")
    ).quickTerminals!.find(({ workspaceId }) => workspaceId === workspace)!.id;
    const restartedCompanion = await inspect(desktop, restartedId);
    expect(restartedCompanion.id).not.toBe(companion.id);
    await linux.cli("workspace", "close", "--id", workspace, "--force", "true");
    await expect(restarted).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (await desktop.raw("terminal", "inspect", "--id", restartedId)).code,
      )
      .toBe(1);
    await expect
      .poll(
        async () =>
          (await linux.raw("terminal", "inspect", "--id", remote.id)).code,
      )
      .toBe(1);
    for (const pid of [remote.pid, restartedCompanion.pid])
      expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await desktop.cleanup();
    if (host?.exitCode === null) host.kill("SIGTERM");
    await exited;
    await linux.cleanup();
  }
});

test("Paired desktop answers the installed host native Codex question once across reconnect", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await desktop.prepare();
  await linux.prepare();
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  const installerShim = await writeWorkspaceHostInstallerShims(linux.temporary);
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: installerShim + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    CODEX_HOME: path.join(linux.temporary, "native-history"),
  });
  await prepareHostedCodex(linux, { asyncQuestionHold: true });
  const replyFile = path.join(desktop.temporary, "drop-answer-reply");
  const readChat = (id: string) =>
    linux.cli<ConversationState>("conversation", "inspect", "--id", id);
  const nativeAnswers = async () =>
    (await linux.records()).flatMap(({ message }) => {
      if (message?.method !== "turn/steer" && message?.method !== "turn/start")
        return [];
      const input = message.params?.input;
      return Array.isArray(input)
        ? input.flatMap(({ text }) =>
            typeof text === "string" ? questionAnswers(text) : [],
          )
        : [];
    });
  const answerRequest = (id: string, questionId: string) =>
    desktop.page.evaluate(
      async ({ id, questionId }) => {
        try {
          await window.cod.invoke({
            op: "conversation.answer-question",
            id,
            questionId,
            answer: "Invented rejected answer",
          });
          return "unexpectedly accepted";
        } catch (error) {
          return String(error);
        }
      },
      { id, questionId },
    );

  try {
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      env: linux.environment,
      timeout: 15_000,
      stdio: "pipe",
    });
    await installHostedCodex(linux);
    const { id: workspace } = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented question workspace",
      "--focus",
      "true",
      "--folders",
      JSON.stringify(linux.folders),
    );
    const wrongChat = await linux.newChat(workspace, "codex");
    const chat = await linux.newChat(workspace, "codex");
    await linux.send(chat.id, "[async-question] Prepare invented checks");
    const questions = async () =>
      (await readChat(chat.id)).messages.flatMap(
        ({ questions }) => questions ?? [],
      );
    await expect.poll(async () => (await questions()).length).toBe(2);

    await desktop.start();
    await installWorkspaceRelay(desktop, replyFile);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const pane = desktop.pane(chat.paneId);
    const first = pane.getByRole("form", { name: "Which test environment?" });
    const second = pane.getByRole("form", {
      name: "Where should the test report go?",
    });
    const draft = pane.getByRole("textbox", { name: "Message", exact: true });
    const selector = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    const [firstQuestion, secondQuestion] = await questions();
    await expect(first.getByRole("status")).toHaveText(
      "Pair this desktop to answer this question.",
    );
    await expect(first.getByRole("button", { name: "Submit" })).toBeDisabled();
    await desktop.page.screenshot({
      path: info.outputPath("native-codex-question-unpaired.png"),
    });
    expect(await answerRequest(chat.id, firstQuestion!.id)).toContain(
      "Pair this desktop",
    );
    expect(await nativeAnswers()).toHaveLength(0);

    const key = path.join(desktop.temporary, "invented-question-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    expect(await answerRequest(wrongChat.id, firstQuestion!.id)).toContain(
      "This question is no longer pending",
    );
    expect(await answerRequest(chat.id, "invented-stale-question")).toContain(
      "This question is no longer pending",
    );
    expect((await readChat(wrongChat.id)).messages).toHaveLength(0);
    expect(await nativeAnswers()).toHaveLength(0);

    await draft.fill("Keep the unsent Linux composer draft");
    const preview = first.getByRole("radio", { name: "Preview" });
    await preview.check();
    await expect(first.getByRole("button", { name: "Submit" })).toBeEnabled();
    await desktop.page.screenshot({
      path: info.outputPath("native-codex-question-paired.png"),
    });
    await preview.press("Enter");
    await expect(first.getByRole("status")).toHaveText("Answered");
    await expect(draft).toHaveValue("Keep the unsent Linux composer draft");
    await expect
      .poll(nativeAnswers)
      .toMatchObject([
        { questionItemId: firstQuestion!.id, answer: "Preview" },
      ]);

    await second.getByRole("radio", { name: "Other" }).check();
    const answer = second.getByRole("textbox", { name: "Your answer" });
    await answer.fill("Send it to the invented report.");
    await writeFile(replyFile + ".offline", "");
    await writeFile(replyFile, "conversation.answer-question");
    await answer.press("Enter");
    await expect(selector).toHaveText(
      "Invented question workspace (invented-linux, disconnected)",
    );
    await expect(second.getByRole("status")).toHaveText(
      "Reconnect to answer this question.",
    );
    await expect(answer).toHaveValue("Send it to the invented report.");
    await expect(draft).toHaveValue("Keep the unsent Linux composer draft");
    await expect.poll(nativeAnswers).toMatchObject([
      { questionItemId: firstQuestion!.id, answer: "Preview" },
      {
        questionItemId: secondQuestion!.id,
        answer: "Send it to the invented report.",
      },
    ]);

    await unlink(replyFile + ".offline");
    await desktop.command("Reconnect to Linux host");
    await expect(selector).toHaveText(
      "Invented question workspace (invented-linux)",
    );
    await expect(first.getByRole("status")).toHaveText("Answered");
    await expect(second.getByRole("status")).toHaveText("Answered");
    await expect(draft).toHaveValue("Keep the unsent Linux composer draft");
    expect(await answerRequest(chat.id, secondQuestion!.id)).toContain(
      "An answer was already submitted",
    );
    expect(await nativeAnswers()).toHaveLength(2);
    expect((await readChat(chat.id)).nativeId).toBe(chat.nativeId);
    expect(await desktop.prompts()).toHaveLength(0);
  } finally {
    try {
      await desktop.cleanup();
    } finally {
      const pidFile = path.join(linux.temporary, "pid");
      const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (pid > 1) {
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
        await expect
          .poll(async () => !!(await stat(linux.socket).catch(() => undefined)))
          .toBe(false);
      }
      await linux.cleanup();
    }
  }
});

for (const receipt of ["found", "absent", "inconclusive"] as const)
  test(`Paired Linux owner reads back a Codex follow-up after reconnect and Stop when ${receipt}`, async () => {
    test.skip(
      process.platform !== "linux",
      "The workspace host requires Linux",
    );
    const desktop = new ChatApp();
    const linux = new ChatApp();
    let host: ChildProcess | undefined;
    let exited: Promise<unknown> | undefined;
    await Promise.all([desktop.prepare(), linux.prepare()]);
    try {
      linux.socket = path.join(linux.data, "cod.sock");
      Object.assign(linux.environment, {
        HOME: linux.temporary,
        CODEX_HOME: path.join(linux.temporary, "invented-codex-owner"),
        COD_SOCKET_PATH: linux.socket,
      });
      await prepareHostedCodex(linux, {
        steering: receipt === "found" ? "silent" : "absent",
        inconclusiveSteerReceipt: receipt === "inconclusive",
      });
      host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
        env: linux.environment,
        stdio: "ignore",
      });
      exited = once(host, "exit");
      await expect
        .poll(async () => (await linux.raw("capabilities")).code)
        .toBe(0);
      await installHostedCodex(linux);
      const workspace = (await linux.state()).activeWorkspaceId!;
      await linux.cli(
        "workspace",
        "rename",
        "--id",
        workspace,
        "--name",
        "Invented paired receipt",
      );
      const chat = await linux.newChat(workspace, "codex");
      await linux.cli("conversation", "show", "--id", chat.id);
      await desktop.start();
      const relay = path.join(desktop.temporary, "drop-codex-receipt");
      await installWorkspaceRelay(desktop, relay);
      await connectAndOpenWorkspace(desktop, linux.socket);
      const pane = () => desktop.pane(chat.paneId);
      const composer = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      const status = () =>
        pane().getByRole("status", { name: "Conversation status" });
      const current = () =>
        linux.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const requests = async (method: string) =>
        (await linux.records())
          .filter(
            ({ message }) =>
              message?.method === method &&
              message.params?.threadId === chat.nativeId,
          )
          .map(({ message }) => message?.params);
      const submit = async (text: string) => {
        await composer().fill(text);
        await composer().press("Enter");
      };
      await linux.send(chat.id, "Keep the paired native turn open [hold]");
      await expect(
        pane().getByRole("status", { name: "Turn activity" }),
      ).toHaveText("Working");
      const denied = "Keep the unpaired draft until explicitly sent";
      await submit(denied);
      await expect(status()).toContainText(
        "Wait for the active or queued Codex work before sending",
      );
      await expect(composer()).toHaveValue(denied);
      expect(await requests("turn/steer")).toHaveLength(0);

      const key = path.join(desktop.temporary, "invented-receipt-desktop");
      execFileSync("/usr/bin/ssh-keygen", [
        "-q",
        "-N",
        "",
        "-t",
        "ed25519",
        "-f",
        key,
      ]);
      await writeFile(
        path.join(linux.data, "desktop-signers"),
        'cod-desktop namespaces="cod-review" ' +
          (await readFile(key + ".pub", "utf8")),
        { mode: 0o600 },
      );
      await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
      const followup = "Invented exact paired follow-up";
      await writeFile(relay, "conversation.send");
      await submit(followup);
      await expect
        .poll(async () => (await current()).queuedMessages?.[0]?.status)
        .toBe("sending");
      const pending = (await current()).queuedMessages?.[0];
      expect(pending?.steering).toMatchObject({
        nativeTurnId: expect.any(String),
        draftVersion: expect.any(String),
        receiptOwner: { workspaceId: workspace, nativeId: chat.nativeId },
      });
      expect(await requests("turn/steer")).toMatchObject([
        {
          expectedTurnId: pending?.steering?.nativeTurnId,
          clientUserMessageId: pending?.id,
        },
      ]);
      await expect(composer()).toHaveValue("");
      await expect(status()).toHaveCount(0);
      expect((await current()).queuedMessages?.[0]?.status).toBe("sending");
      const bubble = pane()
        .locator(".chat-message.user")
        .filter({ hasText: followup });
      await expect(bubble).toHaveCount(1);
      await expect(bubble).toHaveAttribute("data-message-id", pending!.id);
      await expect(bubble.locator("time")).toHaveAttribute(
        "datetime",
        pending!.post!.postedAt,
      );
      const successor = "Separately submitted paused Linux prompt";
      if (receipt === "found") await linux.send(chat.id, successor);
      const next = "Keep the independent paired draft";
      await composer().fill(next);
      await expect
        .poll(
          async () =>
            (await linux.cli<AppState>("state")).workspaces.find(
              ({ id }) => id === workspace,
            )?.chatDrafts?.[chat.paneId]?.text,
        )
        .toBe(next);
      await pane().getByRole("button", { name: "Stop", exact: true }).click();
      await expect
        .poll(() => requests("turn/interrupt"))
        .toMatchObject([{ turnId: pending?.steering?.nativeTurnId }]);
      await expect
        .poll(() => requests("thread/items/list"))
        .toContainEqual(
          expect.objectContaining({
            threadId: chat.nativeId,
            turnId: pending?.steering?.nativeTurnId,
          }),
        );
      await expect(
        pane().getByRole("button", { name: "Stop", exact: true }),
      ).toHaveCount(0);
      await expect(composer()).toHaveValue(next);
      if (receipt === "found") {
        await expect.poll(current).toMatchObject({
          queuePaused: true,
          queuedMessages: [{ text: successor, status: "queued" }],
        });
        const admitted = (await current()).messages.filter(
          ({ role, text }) => role === "user" && text === followup,
        );
        expect(admitted).toHaveLength(1);
        expect(admitted[0]!.id).toContain(
          `codex/${chat.nativeId}/${pending!.steering!.nativeTurnId}/`,
        );
        expect(admitted[0]!.post).toEqual(pending!.post);
      } else {
        await expect.poll(current).toMatchObject({
          queuePaused: true,
          queuedMessages: [
            {
              id: pending?.id,
              status: receipt === "absent" ? "queued" : "uncertain",
              text: followup,
            },
          ],
        });
        expect(
          (await current()).messages.some(
            ({ role, text }) => role === "user" && text === followup,
          ),
        ).toBe(false);
      }
      await expect(bubble).toHaveCount(1);
      await expect(bubble).toHaveAttribute("data-message-id", pending!.id);
      await expect(bubble.locator("time")).toHaveAttribute(
        "datetime",
        pending!.post!.postedAt,
      );
      expect(await requests("turn/steer")).toHaveLength(1);
      expect(await requests("turn/start")).toHaveLength(1);
    } finally {
      try {
        await desktop.cleanup();
      } finally {
        host?.kill("SIGTERM");
        await exited;
        await linux.cleanup();
      }
    }
  });

test("Installed Linux Claude preserves one paired Messenger answer and native Stop final", async ({}, info) => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const observer = new ChatApp();
  const linux = new ChatApp();
  const prompt = "Ask about the invented hosted Claude chart";
  const questionTitle = "Where should the hosted chart go?";
  const answer = "Keep the invented hosted report here.";
  const separateDraft = "Keep my unrelated unsent Claude message";
  const dropReply = path.join(
    desktop.temporary,
    "drop-claude-messenger-answer",
  );
  const final = "Hosted Claude saved the chart choice.";
  const permissionPrompt = "Request an invented hosted marker";
  const marker = "invented-hosted-claude-marker";
  const reason =
    "Send the conclusion for the latest user message with send_message(final=true).";
  const model = await loopbackModel(
    "Bearer invented-host-messenger-token",
    new Map([[permissionPrompt, marker]]),
    undefined,
    undefined,
    new Map<string, string | { text: string; final: true }>([
      [prompt, questionTitle],
      [
        reason,
        {
          text:
            final +
            "\n2. Река\n3. Гора\n\n![Hosted Claude chart](claude-chart.png)",
          final: true,
        },
      ],
    ]),
  );
  await Promise.all([desktop.prepare(), observer.prepare(), linux.prepare()]);
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  const shims = await writeWorkspaceHostInstallerShims(linux.temporary);
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  const executable = path.resolve(
    "node_modules",
    "@anthropic-ai",
    `claude-agent-sdk-linux-${process.arch}`,
    "claude",
  );
  await access(executable);
  for (const name of [
    "CLAUDECODE",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_API_KEY",
    "COD_CLAUDE_ARGS",
  ])
    delete linux.environment[name];
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: shims + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    COD_CLAUDE_EXECUTABLE: executable,
    CLAUDE_CONFIG_DIR: path.join(linux.temporary, "invented-claude-profile"),
    ANTHROPIC_AUTH_TOKEN: "invented-host-messenger-token",
    ANTHROPIC_BASE_URL: model.endpoint,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_MAX_RETRIES: "0",
  });
  desktop.environment.COD_CLAUDE_EXECUTABLE = path.join(
    desktop.temporary,
    "invented-desktop-no-claude",
  );
  let scenarioFailed = false;
  try {
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      env: linux.environment,
      timeout: 15_000,
      stdio: "pipe",
    });
    const key = path.join(desktop.temporary, "invented-claude-messenger-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(linux.folders[0], "claude-chart.png"),
      messengerChart,
    );
    const workspace = await linux.cli<{ id: string }>(
      "workspace",
      "prepare",
      "--name",
      "Invented Claude message workspace",
      "--focus",
      "true",
      "--folders",
      JSON.stringify(linux.folders),
    );
    const chat = await linux.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "create",
      "--workspace",
      workspace.id,
      "--provider",
      "claude",
      "--cwd",
      linux.folders[0],
    );
    const inspect = () =>
      linux.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const open = async (publicKey?: string) => {
      await desktop.start();
      await installWorkspaceRelay(desktop, dropReply);
      await connectAndOpenWorkspace(desktop, linux.socket, publicKey);
    };
    const pane = () => desktop.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const question = () => pane().getByRole("form", { name: questionTitle });
    expect(model.requests).toBe(0);
    await open(key + ".pub");
    await expect(composer()).toBeFocused();
    await composer().fill(prompt);
    await composer().press(`${modifier}+Enter`);
    await expect(question()).toBeVisible();
    expect(model.receivedMessengerGuidance).toBe(true);
    expect(model.toolOffers[0]).toEqual(
      expect.arrayContaining(["Bash", "mcp__cod_messenger__send_message"]),
    );
    expect(model.toolOffers[0]).not.toContain("AskUserQuestion");
    const waiting = await inspect();
    const record = waiting.messengerMessages![0];
    const acceptedInputId = waiting.turns?.at(-1)?.acceptedInputId;
    expect(acceptedInputId).toEqual(expect.any(String));
    expect(record.nativeId).toBe(chat.nativeId);
    await composer().fill(separateDraft);
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).workspaces.find(
            ({ id }) => id === workspace.id,
          )?.chatDrafts?.[chat.paneId]?.text,
      )
      .toBe(separateDraft);

    await desktop.stop();
    await observer.start();
    await installWorkspaceRelay(observer);
    await connectAndOpenWorkspace(observer, linux.socket);
    await expect
      .poll(() =>
        observer.page.evaluate(async () => {
          const state = (await window.cod.invoke({ op: "state" })) as AppState;
          return {
            connected: state.remoteWorkspace?.connected,
            paired: state.remoteWorkspace?.reviewAccess,
          };
        }),
      )
      .toEqual({ connected: true, paired: false });
    const observerQuestion = observer
      .pane(chat.paneId)
      .getByRole("form", { name: questionTitle });
    await expect(
      observerQuestion.getByRole("button", { name: "Submit" }),
    ).toBeDisabled();
    await expect(
      observer.page.evaluate((operation) => window.cod.invoke(operation), {
        op: "conversation.messenger-answer",
        id: chat.id,
        messageId: record.id,
        answer: { kind: "text", text: answer },
      }),
    ).rejects.toThrow(/Pair this desktop/);
    await observer.stop();
    // Give the focus gate a real completion to acknowledge.
    await linux.cli(
      "conversation",
      "report-status",
      "--id",
      chat.id,
      "--status",
      "ready",
    );
    await desktop.start();
    await installWorkspaceRelay(desktop, dropReply);
    await desktop.app!.evaluate(({ ipcMain }, chatId) => {
      const channel = "cod:invoke";
      const handlers = (
        ipcMain as unknown as {
          _invokeHandlers: Map<
            string,
            (
              event: Electron.IpcMainInvokeEvent,
              request: { op: string; id?: string },
            ) => unknown
          >;
        }
      )._invokeHandlers;
      const original = handlers.get(channel)!;
      ipcMain.removeHandler(channel);
      const gate = { held: false, release: () => {} };
      Object.assign(globalThis, { answerFocusGate: gate });
      const wait = new Promise<void>((resolve) => {
        gate.release = resolve;
      });
      ipcMain.handle(channel, async (event, request) => {
        const result = await original(event, request);
        if (
          request.op === "conversation.acknowledge" &&
          request.id === chatId &&
          !gate.held
        ) {
          gate.held = true;
          await wait;
        }
        return result;
      });
    }, chat.id);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    const releaseFocus = () =>
      desktop.app!.evaluate(() => {
        (
          globalThis as typeof globalThis & {
            answerFocusGate: { release(): void };
          }
        ).answerFocusGate.release();
      });
    try {
      await expect
        .poll(() =>
          desktop.app!.evaluate(
            () =>
              (
                globalThis as typeof globalThis & {
                  answerFocusGate: { held: boolean };
                }
              ).answerFocusGate.held,
          ),
        )
        .toBe(true);
      await expect(composer()).toHaveValue(separateDraft);
      const input = question().getByRole("textbox", { name: "Your answer" });
      await input.focus();
      const prefix = "Keep the";
      await desktop.page.keyboard.type(prefix);
      await expect(input).toHaveValue(prefix);
      await releaseFocus();
      await desktop.page.evaluate(async () => {
        await window.cod.invoke({ op: "state" });
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        );
      });
      await expect(input).toBeFocused();
      await desktop.page.keyboard.type(answer.slice(prefix.length));
      await expect(input).toHaveValue(answer);
      await expect(composer()).toHaveValue(separateDraft);
      await desktop.page.screenshot({
        path: info.outputPath("paired-claude-answer-focus.png"),
      });
      await writeFile(dropReply, "conversation.messenger-answer");
      await desktop.page.keyboard.press("Enter");
    } finally {
      await releaseFocus();
    }
    await expect
      .poll(() =>
        desktop.page.evaluate(
          async () =>
            ((await window.cod.invoke({ op: "state" })) as AppState)
              .remoteWorkspace?.connected,
        ),
      )
      .toBe(false);
    await expect
      .poll(
        async () => (await inspect()).messengerMessages?.[0]?.answer?.delivery,
      )
      .toBe("delivered");
    await desktop.stop();
    await open(key + ".pub");
    await expect(question()).toContainText(answer);
    await expect(pane()).toContainText(final);
    await expect(
      pane().locator('.markdown-message ol[start="2"] li'),
    ).toHaveText(["Река", "Гора"]);
    await expect(
      pane().getByRole("img", { name: "Hosted Claude chart" }),
    ).toHaveAttribute(
      "src",
      `data:image/png;base64,${messengerChart.toString("base64")}`,
    );
    await expect(composer()).toHaveValue(separateDraft);
    await expect.poll(async () => (await inspect()).status).toBe("ready");
    const completed = await inspect();
    expect(completed.nativeId).toBe(chat.nativeId);
    expect(completed.turns?.map((turn) => turn.acceptedInputId)).toEqual([
      acceptedInputId,
    ]);
    expect(completed.turns?.at(-1)?.messengerCompletion).toEqual({
      inputId: acceptedInputId,
      state: "covered",
    });
    expect(completed.messengerMessages).toHaveLength(2);
    expect(completed.messengerMessages?.[0]?.answer?.delivery).toBe(
      "delivered",
    );
    expect(completed.messengerMessages?.[1]?.coveredInputId).toBe(
      acceptedInputId,
    );
    expect(model.messengerAnswers.some((item) => item.includes(reason))).toBe(
      true,
    );
    expect(model.messengerAnswers.some((item) => item.includes(answer))).toBe(
      true,
    );
    expect(model.rejectedRequests).toBe(0);
    await composer().fill(permissionPrompt);
    await composer().press(`${modifier}+Enter`);
    await expect(
      pane().getByRole("button", { name: "Allow once" }),
    ).toBeVisible();
    await expect(
      access(path.join(linux.folders[0], marker)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await desktop.command("Stop response");
    await expect.poll(async () => (await inspect()).status).toBe("ready");
    await expect(
      access(path.join(linux.folders[0], marker)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  } catch (error) {
    scenarioFailed = true;
    throw error;
  } finally {
    try {
      try {
        const desktopCleanup = await Promise.allSettled([
          desktop.cleanup(),
          observer.cleanup(),
        ]);
        for (const result of desktopCleanup)
          if (result.status === "rejected") throw result.reason;
      } finally {
        const pid = Number(
          await readFile(path.join(linux.temporary, "pid"), "utf8").catch(
            () => "",
          ),
        );
        if (pid > 1) {
          try {
            process.kill(pid, "SIGTERM");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
          // The socket closes before the provider and SQLite checkpoint finish.
          await expect
            .poll(() => {
              try {
                process.kill(pid, 0);
                return true;
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ESRCH")
                  return false;
                throw error;
              }
            })
            .toBe(false);
        }
        await linux.cleanup();
      }
    } catch (error) {
      // Keep the original assertion visible when teardown also fails.
      if (!scenarioFailed) throw error;
      console.error("Paired Claude fixture cleanup also failed", error);
    } finally {
      try {
        await model.close();
      } catch (error) {
        if (!scenarioFailed) throw error;
        console.error("Paired Claude model cleanup also failed", error);
      }
    }
  }
});

test("Installed Linux managed Codex checks native Stop trust before a paired ordinary draft", async () => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  const shims = await writeWorkspaceHostInstallerShims(linux.temporary);
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  const profile = path.join(linux.temporary, "invented-managed-host-codex");
  await mkdir(profile);
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: shims + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    CODEX_HOME: profile,
  });
  const image = messengerChart.toString("base64");
  const title = "Keep the invented hosted chart?";
  const prompt = "[messenger-media-fixture] Send the hosted managed report";
  const answer = "Keep the hosted chart.";
  const final = "The invented chart choice is saved.";
  const configure = (trust: "untrusted" | "trusted") =>
    linux.configure({
      codex: {
        managedMessengerTrust: trust,
        messengerExplicitOnly: true,
        installedMessengerStop: true,
        messengerMedia: {
          [prompt]: {
            text: "Hosted synthetic report. ![Hosted chart](host-chart.png)",
            question: { kind: "text", prompt: title },
          },
        },
      },
    });
  const inspect = (id: string) =>
    linux.cli<ConversationState>("conversation", "inspect", "--id", id);

  try {
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      env: linux.environment,
      timeout: 15_000,
      stdio: "pipe",
    });
    const workspace = (await linux.state()).activeWorkspaceId!;
    const folder = linux.folders[0];
    await writeFile(path.join(folder, "host-chart.png"), messengerChart);
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      folder,
    );
    const chat = await linux.newChat(workspace, "codex");
    const missing = await linux.raw(
      "conversation",
      "send",
      "--id",
      chat.id,
      "--text",
      prompt,
    );
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("Review the managed Codex integration");
    expect((await inspect(chat.id)).turns ?? []).toHaveLength(0);
    expect(await linux.prompts()).toHaveLength(0);

    const integration = ["--provider", "codex", "--profile-path", profile];
    const preview = await linux.cli<{ previewHash: string }>(
      "agent-integration",
      "inspect",
      ...integration,
    );
    await linux.cli(
      "agent-integration",
      "install",
      ...integration,
      "--expected-preview-hash",
      preview.previewHash,
    );
    const runner = path.join(profile, "cod-integration/status-hook.mjs");
    const bytes = await readFile(runner);
    await configure("untrusted");
    const key = path.join(desktop.temporary, "invented-host-messenger-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    const connect = async (publicKey?: string) => {
      await desktop.start();
      await installWorkspaceRelay(desktop);
      await connectAndOpenWorkspace(desktop, linux.socket, publicKey);
    };
    await connect();
    const invoke = (request: Parameters<typeof window.cod.invoke>[0]) =>
      desktop.page.evaluate(
        (operation) => window.cod.invoke(operation),
        request,
      );
    await expect(
      invoke({
        op: "conversation.messenger-answer",
        id: chat.id,
        messageId: "invented-missing-question",
        answer: { kind: "text", text: answer },
      }),
    ).rejects.toThrow(/Pair this desktop/);
    await expect(
      invoke({
        op: "conversation.messenger-image",
        id: chat.id,
        message: "invented-missing-message",
        image: "invented-missing-image",
      }),
    ).rejects.toThrow(/Pair this desktop/);
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    const pane = () => desktop.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const submit = () => composer().press(`${modifier}+Enter`);
    await composer().fill(prompt);
    await submit();
    await expect(pane()).toContainText(
      "Review and trust the Cod messaging Stop hook in Codex.",
    );
    await expect(composer()).toHaveValue(prompt);
    expect(await linux.prompts()).toHaveLength(0);
    expect((await inspect(chat.id)).turns ?? []).toHaveLength(0);

    await writeFile(
      runner,
      Buffer.concat([bytes, Buffer.from("\n// Invented changed runner\n")]),
    );
    await submit();
    await expect(pane()).toContainText(
      "Review the managed Codex integration to make the messaging Stop hook available.",
    );
    await expect(composer()).toHaveValue(prompt);
    expect(await linux.prompts()).toHaveLength(0);
    await writeFile(runner, bytes);

    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).workspaces.find(
            ({ id }) => id === workspace,
          )?.chatDrafts?.[chat.paneId]?.text,
      )
      .toBe(prompt);
    await desktop.stop();
    await configure("trusted");
    await connect(key + ".pub");
    await expect(composer()).toHaveValue(prompt);
    await submit();
    const question = pane().getByRole("form", { name: title });
    await expect(
      pane().getByRole("img", { name: "Hosted chart" }),
    ).toHaveAttribute("src", `data:image/png;base64,${image}`);
    const field = question.getByRole("textbox", { name: "Your answer" });
    await field.fill(answer);
    await field.press("Enter");
    await expect(question).toContainText(answer);
    await expect(pane()).toContainText(final);
    await expect(pane()).not.toContainText(
      "Ordinary provider narration after answering",
    );
    await expect(composer()).toHaveValue("");
    await expect
      .poll(async () => (await inspect(chat.id)).status)
      .toBe("ready");
    const saved = await inspect(chat.id);
    expect(saved.nativeId).toBe(chat.nativeId);
    expect(saved.turns).toHaveLength(1);
    const turn = saved.turns![0];
    expect(turn.acceptedInputId).toEqual(expect.any(String));
    expect(turn.messengerCompletion).toEqual({
      inputId: turn.acceptedInputId,
      state: "covered",
    });
    expect(saved.messengerMessages).toHaveLength(2);
    expect(saved.messengerMessages![0].answer?.delivery).toBe("delivered");
    expect(saved.messengerMessages![1].coveredInputId).toBe(
      turn.acceptedInputId,
    );
    expect(
      (await linux.records()).filter(
        ({ event }) => event === "messenger-stop-decision",
      ),
    ).toMatchObject([{ decision: "block" }, { decision: "allow" }]);
    const prompts = await linux.prompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].message?.params?.additionalContext).toMatchObject({
      "cod-messenger": { kind: "application", value: messengerGuidance },
    });
    expect(await desktop.prompts()).toHaveLength(0);
  } finally {
    await desktop.cleanup();
    const pid = Number(
      await readFile(path.join(linux.temporary, "pid"), "utf8").catch(() => ""),
    );
    if (pid > 1) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
      await expect
        .poll(async () => !!(await stat(linux.socket).catch(() => undefined)))
        .toBe(false);
    }
    await linux.cleanup();
  }
});

test("Paired host Messenger retains one scoped chart and one exact answer through lost reply and restart", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "The production workspace host runs on Linux",
  );
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  linux.socket = path.join(linux.data, "cod.sock");
  linux.environment.COD_SOCKET_PATH = linux.socket;
  await prepareHostedCodex(linux);
  const replyFile = path.join(desktop.temporary, "drop-messenger-answer");
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  const start = async () => {
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
  };
  const stop = async () => {
    if (host?.exitCode === null) host.kill("SIGTERM");
    await exited;
  };
  const invoke = (request: Parameters<typeof window.cod.invoke>[0]) =>
    desktop.page.evaluate((operation) => window.cod.invoke(operation), request);
  const inspect = (id: string) =>
    linux.cli<ConversationState>("conversation", "inspect", "--id", id);

  try {
    await start();
    await installHostedCodex(linux);
    const workspace = (await linux.state()).activeWorkspaceId!;
    const folder = linux.folders[0];
    const chart = path.join(folder, "paired-chart.png");
    await writeFile(chart, messengerChart);
    const imageBytes = messengerChart.toString("base64");
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      folder,
    );
    const sibling = await linux.newChat(workspace, "codex");
    const chat = await linux.newChat(workspace, "codex");
    const prompt = "[messenger-media-fixture] Send the paired report";
    const title = "Keep the invented report?";
    await linux.configureManagedCodex({
      messengerExplicitOnly: true,
      installedMessengerStop: true,
      messengerMedia: {
        [prompt]: {
          text: "Invented paired report. ![Paired chart](paired-chart.png)",
          question: { kind: "text", prompt: title },
        },
      },
    });
    await linux.send(chat.id, prompt);
    await expect
      .poll(async () => (await inspect(chat.id)).messengerMessages?.length)
      .toBe(1);
    const admitted = await inspect(chat.id);
    const acceptedInputId = admitted.turns?.at(-1)?.acceptedInputId;
    expect(acceptedInputId).toEqual(expect.any(String));
    const record = admitted.messengerMessages![0];
    expect(record.nativeId).toBe(chat.nativeId);
    expect(record.question?.prompt).toBe(title);
    const unpairedWatch = await readUnpairedWatch(linux.socket);
    expect(
      unpairedWatch.conversations.find(({ id }) => id === chat.id)
        ?.messengerMessages?.[0],
    ).toEqual(record);
    expect(JSON.stringify(unpairedWatch)).not.toContain(imageBytes);

    await desktop.start();
    await installWorkspaceRelay(desktop, replyFile);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const pane = desktop.pane(chat.paneId);
    const form = pane.getByRole("form", { name: title });
    const answerText = "Keep the invented result.";
    const answer = {
      op: "conversation.messenger-answer",
      id: chat.id,
      messageId: record.id,
      answer: { kind: "text", text: answerText },
    };
    await expect(form.getByRole("button", { name: "Submit" })).toBeDisabled();
    await expect(form.getByRole("status")).toHaveText(
      "Pair this desktop to answer this question.",
    );
    await expect(invoke(answer)).rejects.toThrow(/Pair this desktop/);
    expect(
      (await inspect(chat.id)).messengerMessages![0].answer,
    ).toBeUndefined();

    const images = record.images ?? [];
    expect(images.map(({ reference }) => reference)).toEqual([
      "paired-chart.png",
    ]);
    const image = {
      op: "conversation.messenger-image",
      id: chat.id,
      message: record.id,
      image: images[0]!.id,
    };
    await expect(invoke(image)).rejects.toThrow(/Pair this desktop/);
    await expect(pane.getByRole("img", { name: "Paired chart" })).toHaveCount(
      0,
    );

    await desktop.page.screenshot({
      path: info.outputPath("paired-messenger-unpaired.png"),
    });
    const key = path.join(desktop.temporary, "invented-messenger-key");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    const signers = path.join(linux.data, "desktop-signers");
    await writeFile(
      signers,
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await expect(invoke({ ...answer, id: sibling.id })).rejects.toThrow(
      /Message not found/,
    );
    await expect(
      invoke({ ...answer, messageId: "invented-stale" }),
    ).rejects.toThrow(/Message not found/);
    await expect(invoke({ ...image, id: sibling.id })).rejects.toThrow(
      /image is unavailable/,
    );
    await expect(invoke({ ...image, image: "invented-stale" })).rejects.toThrow(
      /image is unavailable/,
    );
    expect((await inspect(sibling.id)).messengerMessages).toBeUndefined();
    expect(await invoke(image)).toMatchObject({
      mimeType: "image/png",
      data: imageBytes,
    });
    const thumbnail = pane.getByRole("img", { name: "Paired chart" });
    await expect(thumbnail).toHaveAttribute(
      "src",
      `data:image/png;base64,${imageBytes}`,
    );

    const draft = pane.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Keep the unrelated Linux composer draft.");
    const input = form.getByRole("textbox", { name: "Your answer" });
    await input.fill(answerText);
    await expect(input).toBeFocused();
    await expect(form.getByRole("button", { name: "Submit" })).toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("paired-messenger-question.png"),
    });
    await writeFile(replyFile + ".offline", "");
    await writeFile(replyFile, "conversation.messenger-answer");
    await input.press("Enter");
    await expect
      .poll(
        async () =>
          ((await invoke({ op: "state" })) as AppState).remoteWorkspace
            ?.connected,
      )
      .toBe(false);
    await expect
      .poll(
        async () =>
          (await inspect(chat.id)).messengerMessages![0].answer?.delivery,
      )
      .toBe("delivered");
    await unlink(replyFile + ".offline");
    await desktop.command("Reconnect to Linux host");
    await expect(form).toContainText(`Your answer — ${answerText}`);
    await expect(draft).toHaveValue("Keep the unrelated Linux composer draft.");
    expect(await invoke(answer)).toMatchObject({
      id: record.id,
      answer: { value: answer.answer, delivery: "delivered" },
    });
    await expect(
      invoke({ ...answer, answer: { kind: "text", text: "Different answer" } }),
    ).rejects.toThrow(/An answer was already saved/);

    const finalText = "The invented chart choice is saved.";
    await expect(pane.getByText(finalText, { exact: true })).toBeVisible();
    const final = (await inspect(chat.id)).messengerMessages?.find(
      ({ final }) => final,
    );
    expect(final).toMatchObject({
      text: finalText,
      coveredInputId: acceptedInputId,
    });
    await unlink(chart);
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).workspaces.find(
            ({ id }) => id === workspace,
          )?.chatDrafts?.[chat.paneId]?.text,
      )
      .toBe("Keep the unrelated Linux composer draft.");
    await desktop.stop();
    await stop();
    await start();
    expect(JSON.stringify(await readUnpairedWatch(linux.socket))).not.toContain(
      imageBytes,
    );
    await desktop.start();
    const overview = await desktop.overview();
    const restored = overview.locator(
      `button[data-navigation-key="workspace:${workspace}"]`,
    );
    await expect(restored).toBeVisible();
    await expect(overview.getByRole("combobox")).toBeFocused();
    await restored.click();
    const reopened = desktop.pane(chat.paneId);
    await expect(reopened.getByRole("form", { name: title })).toContainText(
      `Your answer — ${answerText}`,
    );
    await expect(
      reopened.getByRole("img", { name: "Paired chart" }),
    ).toHaveAttribute("src", `data:image/png;base64,${imageBytes}`);
    await expect(
      reopened.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Keep the unrelated Linux composer draft.");
    const recovered = await inspect(chat.id);
    expect(recovered.nativeId).toBe(chat.nativeId);
    expect(recovered.turns?.map((turn) => turn.acceptedInputId)).toEqual([
      acceptedInputId,
    ]);
    expect(recovered.messengerMessages).toEqual([
      {
        ...record,
        answer: expect.objectContaining({
          value: answer.answer,
          delivery: "delivered",
        }),
      },
      final,
    ]);
    expect(await linux.prompts()).toHaveLength(1);
    expect(await desktop.prompts()).toHaveLength(0);
    await desktop.page.screenshot({
      path: info.outputPath("paired-messenger-recovered.png"),
    });

    await unlink(signers);
    await expect(invoke(image)).rejects.toThrow(/access was revoked/);
    await expect(
      reopened.getByRole("img", { name: "Paired chart" }),
    ).toHaveCount(0);
  } finally {
    await desktop.cleanup();
    await stop();
    await linux.cleanup();
  }
});

test("Linux post receipt belongs to the host through a lost paired send reply", async () => {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  const desktop = new ChatApp();
  const linux = new ChatApp();
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  await Promise.all([desktop.prepare(), linux.prepare()]);
  try {
    linux.socket = path.join(linux.data, "cod.sock");
    Object.assign(linux.environment, {
      HOME: linux.temporary,
      CODEX_HOME: path.join(linux.temporary, "invented-codex-profile"),
      COD_SOCKET_PATH: linux.socket,
    });
    await prepareHostedCodex(linux);
    const startHost = async () => {
      const child = spawn(
        process.execPath,
        ["dist/workspace-host.cjs", linux.data],
        { env: linux.environment, stdio: "ignore" },
      );
      host = child;
      exited = once(child, "exit");
      await expect
        .poll(async () => (await linux.raw("capabilities")).code)
        .toBe(0);
      return child;
    };
    const firstHost = await startHost();
    await installHostedCodex(linux);
    const workspace = (await linux.state()).activeWorkspaceId!;
    await linux.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Invented delivery",
    );
    const chat = await linux.newChat(workspace, "codex");
    await linux.cli("conversation", "show", "--id", chat.id);
    await desktop.start();
    const reply = path.join(desktop.temporary, "drop-next-post");
    await installWorkspaceRelay(desktop, reply);
    await connectAndOpenWorkspace(desktop, linux.socket);
    const pane = () => desktop.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const bubble = (prompt: string) =>
      pane().locator(".chat-message.user").filter({ hasText: prompt });
    const status = () =>
      pane().getByRole("status", { name: "Conversation status" });
    const current = () =>
      linux.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const enter = async (prompt: string) => {
      await composer().fill(prompt);
      await composer().press("Enter");
    };
    const ready = () =>
      expect.poll(async () => (await current()).status).toBe("ready");
    const nativePrompts = async (method: string) =>
      (await linux.records()).filter(
        ({ message }) =>
          message?.method === method &&
          message.params?.threadId === chat.nativeId,
      );

    const idle = "Invented unpaired idle send";
    await enter(idle);
    await expect(bubble(idle)).toHaveCount(1);
    await expect(composer()).toHaveValue("");
    await ready();
    const unpairedPosts = (await current()).messages.filter(
      ({ role, text }) => role === "user" && text === idle,
    );
    expect(unpairedPosts).toHaveLength(1);
    expect(unpairedPosts[0].post?.id).toBe(unpairedPosts[0].id);
    await expect(bubble(idle).locator("time")).toHaveAttribute(
      "datetime",
      unpairedPosts[0].post!.postedAt,
    );
    const cliPrompt = "Keep the invented turn open [hold]";
    await linux.send(chat.id, cliPrompt);
    const cliPost = (await current()).messages.find(
      ({ role, text }) => role === "user" && text === cliPrompt,
    );
    expect(cliPost?.post).toMatchObject({ id: cliPost?.id });
    await expect(
      pane().getByRole("status", { name: "Turn activity" }),
    ).toHaveText("Working");
    const rejected = "Keep this unpaired busy draft";
    await enter(rejected);
    await expect(status()).toContainText(
      "Wait for the active or queued Codex work before sending",
    );
    await expect(composer()).toHaveValue(rejected);
    await expect(bubble(rejected)).toHaveCount(0);
    const waiting = await current();
    expect(waiting.queuedMessages ?? []).toHaveLength(0);
    expect(waiting.messages.some(({ text }) => text === rejected)).toBe(false);
    expect(await nativePrompts("turn/steer")).toHaveLength(0);

    const key = path.join(desktop.temporary, "invented-desktop");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    await writeFile(
      path.join(linux.data, "desktop-signers"),
      'cod-desktop namespaces="cod-review" ' +
        (await readFile(key + ".pub", "utf8")),
      { mode: 0o600 },
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    // Keep the connection down until the desktop has attempted recovery.
    await desktop.app!.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      const resume = new Promise<void>((resolve) =>
        ipcMain.once("resume-receipt", () => resolve()),
      );
      let attempts = 0;
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "remote.reconnect-current") {
          await resume;
          if (!attempts++) throw new Error("Invented temporary outage");
        }
        return original(event, request);
      });
    });
    const late = "Invented paired follow-up after the reply drops";
    await writeFile(reply, "conversation.send");
    await enter(late);
    await expect(status()).toContainText(
      "The Linux host did not confirm this message.",
    );
    await expect(composer()).toHaveValue(late);
    await composer().press("Enter");
    await expect
      .poll(async () => (await nativePrompts("turn/steer")).length)
      .toBe(1);
    const hostPost = (await current()).messages.find(
      ({ role, text }) => role === "user" && text === late,
    )?.post;
    expect(hostPost).toBeTruthy();
    expect(
      (await nativePrompts("turn/steer"))[0].message?.params
        ?.clientUserMessageId,
    ).toBe(hostPost!.id);
    // A separate offline edit is still a new draft when its text matches
    // the accepted post. Receipt reconciliation must keep it editable.
    await composer().fill("Unsent next message");
    await composer().fill(late);
    await desktop.app!.evaluate(({ ipcMain }) =>
      ipcMain.emit("resume-receipt"),
    );
    await expect(composer()).toHaveValue(late);
    await expect(composer()).toBeFocused();
    await expect(status()).toHaveCount(0);
    await expect(bubble(late)).toHaveCount(1);
    await composer().press("x");
    const nextDraft = late + "x";
    await expect(composer()).toHaveValue(nextDraft);
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).workspaces.find(
            ({ id }) => id === workspace,
          )?.chatDrafts?.[chat.paneId]?.text,
      )
      .toBe(nextDraft);
    await expect(bubble(late)).toHaveAttribute("data-message-id", hostPost!.id);
    await expect(bubble(late).locator("time")).toHaveAttribute(
      "datetime",
      hostPost!.postedAt,
    );
    expect(await nativePrompts("turn/steer")).toHaveLength(1);

    for (const same of [true, false]) {
      const submitted = "Held paired post " + same;
      const next = same ? submitted : "Unsent following draft";
      await desktop.app!.evaluate(({ ipcMain }) => {
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        const gate = new Promise<void>((resolve) =>
          ipcMain.once("release-send", () => resolve()),
        );
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (request.op === "conversation.send") await gate;
          return original(event, request);
        });
      });
      const draft = async () =>
        (await linux.cli<AppState>("state")).workspaces.find(
          (w) => w.id === workspace,
        )?.chatDrafts?.[chat.paneId];
      await writeFile(reply, "conversation.send");
      await enter(submitted);
      await expect(composer()).toHaveValue("");
      await composer().fill(next);
      await expect
        .poll(draft)
        .toMatchObject({ text: submitted, localDraft: { text: next } });
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-send"),
      );
      await expect(bubble(submitted).locator("time")).toHaveCount(1);
      await expect(status()).toHaveCount(0);
      await expect(composer()).toHaveValue(next);
      await expect(
        pane().getByRole("region", { name: "Draft conflict" }),
      ).toHaveCount(0);
      await composer().press("x");
      await expect.poll(async () => (await draft())?.text).toBe(next + "x");
      expect(await nativePrompts("turn/steer")).toHaveLength(same ? 2 : 3);
    }

    await linux.cli("conversation", "interrupt", "--id", chat.id);
    await ready();
    await expect(
      pane().getByRole("status", { name: "Turn activity" }),
    ).toHaveCount(0);
    const pairedIdle = "Invented paired idle send";
    await enter(pairedIdle);
    await expect(bubble(pairedIdle).locator("time")).toHaveCount(1);
    await expect(composer()).toHaveValue("");
    await ready();
    const settled = await current();
    expect(
      settled.messages.filter(
        ({ role, text }) => role === "user" && text === late,
      ),
    ).toHaveLength(1);
    const idlePost = settled.messages.find(
      ({ role, text }) => role === "user" && text === pairedIdle,
    )?.post;
    expect(idlePost).toBeTruthy();
    await expect(bubble(pairedIdle).locator("time")).toHaveAttribute(
      "datetime",
      idlePost!.postedAt,
    );
    await expect(
      pane().getByRole("status", { name: "Turn activity" }),
    ).toHaveCount(0);

    const concurrent = "Same text in a newer host draft";
    const hold = reply + ".hold";
    const hostDraft = async () =>
      (await linux.cli<AppState>("state")).workspaces.find(
        ({ id }) => id === workspace,
      )?.chatDrafts?.[chat.paneId];
    await writeFile(hold, "conversation.send");
    await enter(concurrent);
    await expect
      .poll(() =>
        access(hold + ".seen").then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
    const original = await hostDraft();
    expect(original?.text).toBe(concurrent);
    const otherWriter = "invented-second-writer";
    const newer = (await invokeCommand(linux.socket, {
      op: "conversation.composer",
      workspace,
      paneId: chat.paneId,
      text: concurrent,
      expectedVersion: original?.version,
      writer: otherWriter,
    })) as { version: string };
    expect(newer.version).not.toBe(original?.version);
    await unlink(hold);
    await expect(bubble(concurrent).locator("time")).toHaveCount(1);
    await ready();
    expect(await hostDraft()).toMatchObject({
      text: concurrent,
      writer: otherWriter,
      version: newer.version,
    });
    await expect(composer()).toHaveValue(concurrent);
    await expect(
      pane().getByRole("status", { name: "Turn activity" }),
    ).toHaveCount(0);
    const durable = (await current()).messages.find(
      ({ role, text }) => role === "user" && text === concurrent,
    )?.post;
    expect(durable).toBeTruthy();
    firstHost.kill("SIGTERM");
    await exited;
    const selector = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    await expect(selector).toHaveText(
      "Invented delivery (invented-linux, disconnected)",
    );
    const reopenedHost = await startHost();
    await desktop.command("Reconnect to Linux host");
    await expect(selector).toHaveText("Invented delivery (invented-linux)");
    await expect(composer()).toHaveValue(concurrent);
    await expect(bubble(concurrent)).toHaveAttribute(
      "data-message-id",
      durable!.id,
    );
    await expect(bubble(concurrent).locator("time")).toHaveAttribute(
      "datetime",
      durable!.postedAt,
    );
    await expect.poll(hostDraft).toMatchObject({
      text: concurrent,
      writer: otherWriter,
      version: newer.version,
    });
    await composer().press("Enter");
    await expect(bubble(concurrent)).toHaveCount(2);
    await expect(composer()).toHaveValue("");
    await expect.poll(hostDraft).toMatchObject({
      text: "",
      clearedFromVersion: newer.version,
    });
    await ready();
    const matchingPosts = async () =>
      (await current()).messages
        .filter(({ role, text }) => role === "user" && text === concurrent)
        .map(({ post }) => post);
    const savedPosts = await matchingPosts();
    expect(savedPosts).toHaveLength(2);
    expect(savedPosts.map((post) => post?.id)).not.toContain(undefined);
    expect(savedPosts[0]?.id).not.toBe(savedPosts[1]?.id);
    reopenedHost.kill("SIGTERM");
    await exited;
    await expect(selector).toContainText("disconnected");
    await startHost();
    await desktop.command("Reconnect to Linux host");
    await expect(selector).toHaveText("Invented delivery (invented-linux)");
    await enter("Invented new turn after repeated posts");
    await expect(bubble("Invented new turn after repeated posts")).toHaveCount(
      1,
    );
    await ready();
    expect(await matchingPosts()).toEqual(savedPosts);
    await expect(bubble(concurrent)).toHaveCount(2);
  } finally {
    try {
      await desktop.cleanup();
    } finally {
      host?.kill("SIGTERM");
      await exited;
      await linux.cleanup();
    }
  }
});

test("Paired Linux review and approval preserve privacy, draft and exactly-once native feedback", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "The production workspace host runs on Linux",
  );
  const desktop = new ChatApp();
  const linux = new ChatApp();
  let host: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  await desktop.prepare();
  await linux.prepare();
  await prepareHostedCodex(linux);
  try {
    linux.socket = path.join(linux.data, "cod.sock");
    linux.environment.COD_SOCKET_PATH = linux.socket;
    host = spawn(process.execPath, ["dist/workspace-host.cjs", linux.data], {
      env: linux.environment,
      stdio: "ignore",
    });
    exited = once(host, "exit");
    await expect
      .poll(async () => (await linux.raw("capabilities")).code)
      .toBe(0);
    await installHostedCodex(linux);
    expect(await linux.cli("capabilities")).toMatchObject({
      operations: expect.arrayContaining(["review.close"]),
    });
    const workspace = (await linux.state()).activeWorkspaceId!;
    await linux.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Remote review fixture",
    );
    const repo = linux.folders[0];
    const source = path.join(repo, "unified.txt");
    await writeFile(source, "header\nold anchor\nend\n");
    execFileSync("git", ["add", "unified.txt"], { cwd: repo });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "Invented baseline",
      ],
      { cwd: repo },
    );
    await writeFile(source, "header\nnew anchor\nend\n");
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      repo,
    );
    const chat = await linux.newChat(workspace, "codex");
    const other = await linux.newChat(workspace, "codex");
    await linux.cli("conversation", "show", "--id", chat.id);
    const prompt = "Invented permission [approve]";
    await linux.send(chat.id, prompt);
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("waiting");

    const openReview = () =>
      linux.cli<ReviewSummary & { paneId: string }>(
        "review",
        "open-diff",
        "--workspace",
        workspace,
        "--repo-root",
        repo,
        "--conversation",
        chat.id,
      );
    const target = await openReview();
    const close = ["review", "close", "--id", target.id];
    expect((await linux.raw(...close)).stderr).toContain(
      "Connect a Cod desktop",
    );
    await linux.cli("conversation", "show", "--id", chat.id);
    await desktop.start();
    const key = path.join(desktop.temporary, "invented-desktop");
    execFileSync("/usr/bin/ssh-keygen", [
      "-q",
      "-N",
      "",
      "-t",
      "ed25519",
      "-f",
      key,
    ]);
    const signer = path.join(linux.data, "desktop-signers");
    const pairedSigner =
      'cod-desktop namespaces="cod-review" ' +
      (await readFile(key + ".pub", "utf8"));
    await writeFile(signer, pairedSigner, { mode: 0o600 });
    const dropReply = path.join(desktop.temporary, "drop-next-submit");
    await installWorkspaceRelay(desktop, dropReply);
    const chatPane = desktop.pane(chat.paneId);
    await connectAndOpenWorkspace(desktop, linux.socket);
    await expect(
      chatPane.getByText("Pair this desktop to respond to the approval."),
    ).toBeVisible();
    await expect(
      chatPane.getByRole("button", { name: "Deny", exact: true }),
    ).toHaveCount(0);

    expect((await linux.raw(...close)).stderr).toContain(
      "Pair this Linux workspace",
    );
    await connectAndOpenWorkspace(desktop, linux.socket, key + ".pub");
    await chatPane.getByRole("button", { name: "Deny", exact: true }).click();
    await expect
      .poll(async () => (await linux.inspect(chat.id)).messages)
      .toContainEqual(
        expect.objectContaining({
          role: "assistant",
          text: "DENIED " + prompt,
        }),
      );
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");
    await linux.send(chat.id, "[hold] Continue the same native turn");
    await expect(
      chatPane.getByRole("status", { name: "Turn activity", exact: true }),
    ).toContainText("Working");
    const liveFollowUp = "Changed direction from the paired desktop";
    const composer = chatPane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill(liveFollowUp);
    await writeFile(dropReply, "conversation.send");
    await composer.press("Enter");
    const overview = desktop.page.getByRole("button", {
      name: "Overview",
      exact: true,
    });
    await expect(composer).toHaveValue("");
    await expect
      .poll(
        async () =>
          (await linux.records()).filter(
            (entry) => entry.message?.method === "turn/steer",
          ).length,
      )
      .toBe(1);
    expect(
      (await linux.inspect(chat.id)).messages.filter(
        (item) => item.role === "user" && item.text === liveFollowUp,
      ),
    ).toHaveLength(1);
    await linux.cli("conversation", "interrupt", "--id", chat.id);
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");

    const review = await openReview();
    const reviewPane = desktop.pane(review.paneId);
    const oldLine = reviewPane.getByRole("button", {
      name: `Old line 2 ${source}`,
      exact: true,
    });
    await oldLine.press("Alt+Enter");
    const editor = desktop.page.locator(".file-editor:visible");
    await expect(editor).toBeFocused();
    await expect(editor).toHaveJSProperty("selectionStart", "header\n".length);
    await editor.press(`${modifier}+w`);
    await expect(editor).toHaveCount(0);
    // Two snapshots share the same title. Return to this Review explicitly.
    await desktop.page
      .locator(`[role=tab][data-tab-id="${review.paneId}"]`)
      .click();
    await expect(oldLine).toBeVisible();
    const addComment = async () => {
      await reviewPane
        .getByRole("button", { name: `Old line 2 ${source}`, exact: true })
        .focus();
      await desktop.page.keyboard.press(`${modifier}+Shift+M`);
      const input = reviewPane.getByRole("textbox", {
        name: "Comment",
        exact: true,
      });
      await expect(input).toBeFocused();
      return input;
    };
    const message = "Keep the invented old anchor in the design";
    const input = await addComment();
    await input.fill(message);
    await writeFile(signer, "");
    await input.press(`${modifier}+Enter`);
    await expect(
      reviewPane.getByText("Pair this desktop to open private review."),
    ).toBeVisible();
    expect((await linux.raw("state")).stdout).not.toContain(message);
    expect(await linux.prompts()).toHaveLength(2);

    expect((await linux.raw(...close)).stderr).toContain(
      "Pair this Linux workspace",
    );
    await writeFile(signer, pairedSigner);
    await desktop.command("Reconnect to Linux host");
    await expect(input).toHaveValue(message);
    await input.press(`${modifier}+Enter`);
    await expect(
      reviewPane.getByLabel("Draft comment", { exact: true }),
    ).toContainText(message);
    expect(await linux.prompts()).toHaveLength(2);
    const beforeSubmit = await readUnpairedWatch(linux.socket);
    expect(JSON.stringify(beforeSubmit)).not.toContain(message);
    expect(
      beforeSubmit.reviews?.find((item) => item.id === review.id)?.rounds.at(-1)
        ?.commentCount,
    ).toBe(1);
    expect(
      (await linux.raw("review", "inspect", "--id", review.id)).stdout,
    ).not.toContain(message);
    await expect(
      desktop.page.evaluate(
        (id) => window.cod.invoke({ op: "workspace.close", id, force: true }),
        workspace,
      ),
    ).rejects.toThrow(/private review drafts or undelivered feedback/);
    await expect(
      reviewPane.getByLabel("Draft comment", { exact: true }),
    ).toContainText(message);

    const external = "header\nlater unreviewed edit\nend\n";
    await writeFile(source, external);
    const warning = reviewPane.getByRole("status", {
      name: "Revision warning",
    });
    await expect(warning).toContainText(
      "Approval applies only to the revision shown here.",
    );
    await expect(
      reviewPane.getByRole("region", { name: "Review content", exact: true }),
    ).toContainText("new anchor");
    await desktop.app!.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      const attempts: string[] = [];
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "review.submit") attempts.push(request.requestId);
        const result = await original(event, request);
        if (request.op === "review.submit")
          (globalThis as any).reviewReceipt = {
            requested: attempts,
            received: result.requestId,
            submission: result.id,
          };
        return result;
      });
    });
    const sendFeedback = reviewPane.getByRole("button", {
      name: "Send feedback",
      exact: true,
    });
    // Lose the request before admission. Recovery must keep the draft and
    // require a deliberate retry with the same request ID.
    const holdSubmit = dropReply + ".hold";
    await writeFile(holdSubmit, "review.submit");
    await sendFeedback.press("Enter");
    await expect
      .poll(() =>
        access(holdSubmit + ".seen").then(
          () => true,
          () => false,
        ),
      )
      .toBe(true);
    await desktop.app!.evaluate(() => process.emit("cod-test-stop-forward"));
    await expect(reviewPane).toContainText(
      "The host did not confirm this operation",
    );
    await expect(overview).toHaveText("Remote review fixture (invented-linux)");
    await unlink(holdSubmit);
    await unlink(holdSubmit + ".seen");
    await expect(
      reviewPane.getByLabel("Draft comment", { exact: true }),
    ).toContainText(message);
    expect(
      (
        await linux.cli<ReviewSummary>("review", "inspect", "--id", review.id)
      ).rounds.at(-1)?.submission,
    ).toBeUndefined();
    expect(await linux.prompts()).toHaveLength(2);
    // The explicit retry reaches the host but its receipt is lost.
    await writeFile(dropReply + ".offline", "");
    await writeFile(dropReply, "review.submit");
    await sendFeedback.press("Enter");
    await expect(overview).toContainText("disconnected");
    await expect
      .poll(() =>
        readFile(dropReply + ".failures", "utf8").then(
          (data) => data.length,
          () => 0,
        ),
      )
      .toBeGreaterThanOrEqual(4);
    expect(
      (
        await linux.cli<ReviewSummary>("review", "inspect", "--id", review.id)
      ).rounds.at(-1)?.submission?.id,
    ).toBeTruthy();
    await unlink(dropReply + ".offline");
    await expect(
      reviewPane.getByLabel("Sent comment", { exact: true }),
    ).toContainText(message);
    await expect(overview).toHaveText("Remote review fixture (invented-linux)");
    const submitted = (
      await linux.cli<ReviewSummary>("review", "inspect", "--id", review.id)
    ).rounds.find((r) => r.id === review.currentRoundId)?.submission;
    expect(submitted?.id).toBeTruthy();
    await expect
      .poll(() =>
        desktop.app!.evaluate(() => (globalThis as any).reviewReceipt),
      )
      .toEqual({
        requested: [submitted!.requestId, submitted!.requestId],
        received: submitted!.requestId,
        submission: submitted!.id,
      });
    await expect(
      reviewPane.getByRole("button", { name: "Send feedback", exact: true }),
    ).toHaveCount(0);
    await expect(warning).toBeHidden();
    expect(await readFile(source, "utf8")).toBe(external);
    await expect.poll(async () => (await linux.prompts()).length).toBe(3);
    expect(
      (await linux.inspect(chat.id)).messages.filter(
        (item) => item.role === "user" && item.text.includes(message),
      ),
    ).toHaveLength(1);
    const state = await readUnpairedWatch(linux.socket);
    expect(JSON.stringify(state.reviews)).not.toContain(message);
    expect(
      state.reviews?.find((item) => item.id === review.id)?.rounds.at(-1)
        ?.submission?.envelope,
    ).toBe("");
    expect((await linux.inspect(other.id)).messages).toHaveLength(0);
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");
    await linux.cli("conversation", "show", "--id", chat.id);
    const feedback = desktop
      .pane(chat.paneId)
      .locator("details.structured-message");
    await feedback.locator("summary").press("Enter");
    await expect(feedback.getByRole("listitem")).toContainText(
      "unified.txt:2 · Old",
    );
    await expect(feedback.locator("blockquote")).toHaveText("old anchor");
    await expect(feedback).toContainText(message);
    await expect(feedback).not.toContainText(review.id);
    await desktop.page.screenshot({
      path: info.outputPath("feedback-paired.png"),
    });
    await feedback.locator("summary").press("Space");
    await checkAgentReviewClose(
      linux,
      desktop,
      target,
      await openReview(),
      async () => {
        await desktop.command("Disconnect Linux host");
        await desktop.command("Reconnect to Linux host");
        await openHostedWorkspace(desktop, workspace);
        await expect(overview).toHaveText(
          "Remote review fixture (invented-linux)",
        );
      },
      async (command) => {
        const hold = dropReply + ".hold";
        await writeFile(hold, "workspace-host.review-editor-ready");
        const attempt = linux.raw(...command);
        await expect
          .poll(() =>
            access(hold + ".seen").then(
              () => true,
              () => false,
            ),
          )
          .toBe(true);
        await desktop.command("Disconnect Linux host");
        expect((await attempt).stderr).toContain("desktop disconnected");
        await unlink(hold);
        expect(
          await linux.cli("review", "inspect", "--id", target.id),
        ).toMatchObject({ status: "draft" });
        await desktop.command("Reconnect to Linux host");
        await openHostedWorkspace(desktop, workspace);
        await expect(overview).toHaveText(
          "Remote review fixture (invented-linux)",
        );
      },
    );
  } finally {
    await desktop.cleanup();
    if (host?.exitCode === null) host.kill("SIGTERM");
    await exited;
    await linux.cleanup();
  }
});

test("A Linux host update stages, preserves a draft, and enables one desktop send after restart", ({}, info) =>
  checkInstalledHostUpdate("from the dialog", info));

test("An already updated Linux host reconnects in place after a failed status check", ({}, info) =>
  checkInstalledHostUpdate("before checking again", info));

async function checkInstalledHostUpdate(
  activation: "from the dialog" | "before checking again",
  info: TestInfo,
) {
  test.skip(process.platform !== "linux", "The workspace host requires Linux");
  test.setTimeout(75_000);
  const desktop = new ChatApp();
  const linux = new ChatApp();
  await Promise.all([desktop.prepare(), linux.prepare()]);
  const shim = await writeWorkspaceHostInstallerShims(linux.temporary);
  const activePid = path.join(linux.temporary, "pid");
  const launcher = path.join(linux.temporary, ".local/bin/cod-workspace-host");
  await writeFile(path.join(linux.temporary, "linger"), "yes\n");
  linux.data = path.join(linux.temporary, ".local/state/cod-host");
  linux.socket = path.join(linux.data, "cod.sock");
  Object.assign(linux.environment, {
    HOME: linux.temporary,
    PATH: shim + path.delimiter + linux.environment.PATH,
    COD_DATA_DIR: linux.data,
    COD_SOCKET_PATH: linux.socket,
    CODEX_HOME: path.join(linux.temporary, "invented-upgrade-codex"),
  });
  await mkdir(linux.environment.CODEX_HOME);
  await linux.configure({ codex: { managedMessengerTrust: "untrusted" } });
  const oldRelease = process.env.COD_TEST_OLDER_WORKSPACE_INSTALL;
  if (!oldRelease) {
    // CI uses the checked runtime with the previous wire generation. For the
    // exact release smoke, pass the frozen and built v0.1.6 checkout above.
    const fixture = path.join(linux.temporary, "previous-wire-runtime");
    const olderBundle = path.join(fixture, "workspace-host.cjs");
    await mkdir(fixture);
    await Promise.all([
      symlink(path.resolve("node_modules"), path.join(fixture, "node_modules")),
      symlink(
        path.resolve("dist/sqlite-state-worker.cjs"),
        path.join(fixture, "sqlite-state-worker.cjs"),
      ),
    ]);
    const checkedBundle = await readFile("dist/workspace-host.cjs", "utf8");
    expect(checkedBundle).toContain("explicitChatTurns: true");
    const identity = JSON.parse(await readFile("dist/build-info.json", "utf8"))
      .build.sourceHash as string;
    await writeFile(
      olderBundle,
      checkedBundle
        .replace("explicitChatTurns: true", "explicitChatTurns: false")
        .replaceAll(identity, "0".repeat(64)),
    );
    linux.environment.COD_TEST_OLDER_WORKSPACE_BUNDLE = olderBundle;
  }
  const install = (cwd?: string) =>
    execFileSync(process.execPath, ["scripts/install-workspace-host.mjs"], {
      cwd,
      env: linux.environment,
      timeout: 15_000,
      encoding: "utf8",
    });
  const prompt =
    "[messenger-final-then-steer] One invented message after updating the host";
  try {
    install(oldRelease);
    delete linux.environment.COD_TEST_OLDER_WORKSPACE_BUNDLE;
    const oldPid = await readFile(activePid, "utf8");
    const workspace = (await linux.state()).activeWorkspaceId!;
    await linux.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      linux.folders[0],
    );
    const chat = await linux.newChat(workspace, "codex");
    const terminal = await linux.cli<{ id: string }>(
      "terminal",
      "open",
      "--workspace",
      workspace,
    );
    const previousTerminal = await linux.cli<{ pid: number }>(
      "terminal",
      "inspect",
      "--id",
      terminal.id,
    );
    await linux.cli("conversation", "show", "--id", chat.id);
    await desktop.start();
    const statusErrorPath = path.join(
      linux.temporary,
      "invented-status-failure",
    );
    await installWorkspaceRelay(desktop, undefined, linux.socket, {
      launcher,
      environment: linux.environment,
      statusErrorPath,
    });
    await connectAndOpenWorkspace(desktop, undefined, undefined, workspace);
    const pane = desktop.pane(chat.paneId);
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const review = pane.getByRole("button", { name: "Review host update" });
    await expect(review).toBeVisible();
    await composer.fill(prompt);
    await composer.press(`${modifier}+Enter`);
    expect(await linux.prompts()).toHaveLength(0);
    await expect(composer).toHaveValue(prompt);
    await expect
      .poll(
        async () =>
          (await linux.cli<AppState>("state")).workspaces[0]?.chatDrafts?.[
            chat.paneId
          ]?.text,
      )
      .toBe(prompt);
    await desktop.page.screenshot({
      path: info.outputPath("linux-host-incompatible.png"),
    });
    if (activation === "before checking again") {
      await writeFile(statusErrorPath, "connection refused");
      await review.click();
      const recovery = desktop.page.getByRole("dialog", {
        name: "Linux host update",
      });
      await expect(recovery.getByRole("alert")).toContainText(
        "OpenSSH could not reach the Linux host",
      );
      await expect(recovery.getByText(/Checking invented-linux/)).toHaveCount(
        0,
      );
      await expect(
        recovery.getByText("Technical details", { exact: true }),
      ).toBeVisible();
      expect(await readFile(activePid, "utf8")).toBe(oldPid);
      await desktop.page.screenshot({
        path: info.outputPath("linux-host-update-status-error.png"),
      });
      await rm(statusErrorPath);
      await recovery
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await expect(composer).toHaveValue(prompt);
    }
    if (oldRelease) {
      await review.click();
      const recovery = desktop.page.getByRole("dialog", {
        name: "Linux host update",
      });
      await expect(recovery).toContainText("Stage the workspace host update");
      await recovery
        .getByRole("button", { name: "Close", exact: true })
        .click();
    }
    expect(install()).toContain("update staged");
    expect(await readFile(activePid, "utf8")).toBe(oldPid);
    expect(
      (
        await linux.cli<{ pid: number }>(
          "terminal",
          "inspect",
          "--id",
          terminal.id,
        )
      ).pid,
    ).toBe(previousTerminal.pid);
    await review.click();
    const recovery = desktop.page.getByRole("dialog", {
      name: "Linux host update",
    });
    const activate = recovery.getByRole("button", {
      name: "Restart host and reconnect",
    });
    await expect(recovery).toContainText("1 running terminal");
    await expect(activate).not.toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("linux-host-update-busy.png"),
    });
    await recovery.getByRole("button", { name: "Close", exact: true }).click();
    await expect(composer).toBeFocused();
    expect(await readFile(activePid, "utf8")).toBe(oldPid);
    await linux.cli("terminal", "close", "--id", terminal.id);
    await review.click();
    await expect(activate).toBeVisible();
    await desktop.page.screenshot({
      path: info.outputPath("linux-host-update-ready.png"),
    });
    await recovery.getByRole("button", { name: "Close", exact: true }).click();
    expect(await readFile(activePid, "utf8")).toBe(oldPid);
    await expect(composer).toHaveValue(prompt);
    await review.click();
    await expect(activate).toBeVisible();
    // Work started in another client after review must be caught at activation.
    const late = await linux.cli<{ id: string }>(
      "terminal",
      "open",
      "--workspace",
      workspace,
    );
    await activate.click();
    await expect(recovery).toContainText("1 running terminal");
    expect(await readFile(activePid, "utf8")).toBe(oldPid);
    await linux.cli("terminal", "close", "--id", late.id);
    await recovery.getByRole("button", { name: "Check again" }).click();
    await expect(activate).toBeVisible();
    if (activation === "from the dialog") {
      await activate.click();
    } else {
      const current = JSON.parse(
        execFileSync(launcher, ["status"], {
          env: linux.environment,
          encoding: "utf8",
        }),
      );
      execFileSync(launcher, ["activate", current.build], {
        env: linux.environment,
        timeout: 15_000,
      });
      const newPid = await readFile(activePid, "utf8");
      expect(newPid).not.toBe(oldPid);
      await recovery.getByRole("button", { name: "Check again" }).click();
      await expect(recovery).not.toBeVisible();
      expect(await readFile(activePid, "utf8")).toBe(newPid);
    }
    await expect(recovery).not.toBeVisible();
    await expect(review).not.toBeVisible();
    expect(await readFile(activePid, "utf8")).not.toBe(oldPid);
    await expect(composer).toHaveValue(prompt);
    await expect(composer).toBeFocused();
    expect((await linux.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    await installHostedCodex(linux);
    await composer.press(`${modifier}+Enter`);
    await expect(pane).toContainText(
      "Review and trust the Cod messaging Stop hook in Codex.",
    );
    await expect(composer).toHaveValue(prompt);
    expect(await linux.prompts()).toHaveLength(0);
    await linux.configure({
      codex: {
        managedMessengerTrust: "trusted",
        portableRollout: true,
        completeMessengerAfterSteer: true,
      },
    });
    await composer.press(`${modifier}+Enter`);
    await expect
      .poll(
        async () =>
          (
            await linux.cli<ConversationState>(
              "conversation",
              "inspect",
              "--id",
              chat.id,
            )
          ).turns?.length,
      )
      .toBe(1);
    await expect(composer).toHaveValue("");
    expect(await linux.prompts()).toHaveLength(1);
    await expect(pane).toContainText("Initial result");
    await expect
      .poll(async () => (await linux.inspect(chat.id)).status)
      .toBe("ready");
    await desktop.page.screenshot({
      path: info.outputPath("linux-host-update-reconnected.png"),
    });
  } finally {
    const pid = Number(await readFile(activePid, "utf8").catch(() => 0));
    if (pid > 1) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    await expect
      .poll(async () => !!(await stat(linux.socket).catch(() => undefined)))
      .toBe(false);
    await Promise.all([desktop.cleanup(), linux.cleanup()]);
  }
}

for (const paired of [false, true])
  for (const delivered of [true, false]) {
    test(`Recheck stopped Claude follow-up (${paired ? "paired Linux" : "local"}, ${delivered ? "found" : "absent"})`, async ({}, info) => {
      test.skip(process.platform !== "linux", "Uses isolated native Claude");
      const owner = new ChatApp(),
        desktop = paired ? new ChatApp() : owner;
      let host: ChildProcess | undefined;
      await owner.prepare();
      if (paired) await desktop.prepare();
      try {
        const profile = path.join(owner.temporary, "native-follow-up");
        await mkdir(profile);
        Object.assign(owner.environment, {
          COD_CLAUDE_EXECUTABLE: path.resolve(
            "tests/e2e/helpers/claude-follow-up.mjs",
          ),
          CLAUDE_CONFIG_DIR: profile,
        });
        await owner.start();
        const workspace = await owner.create("Invented receipt recovery");
        const chat = await owner.newChat(workspace, "claude");
        const current = () =>
          owner.cli<ConversationState>(
            "conversation",
            "inspect",
            "--id",
            chat.id,
          );
        const text = "Invented interrupted late follow-up";
        const received = async () =>
          (await readFile(path.join(profile, "follow-ups.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((row) => row.text === text);
        await owner.send(chat.id, "Invented foreground request");
        await owner.send(chat.id, text);
        await expect.poll(received).toHaveLength(1);
        await owner.page
          .getByRole("button", { name: "Stop", exact: true })
          .click();
        await expect(owner.page.getByText("Turn interrupted.")).toBeVisible();
        await expect(
          owner.page.getByRole("button", { name: "Check delivery" }),
        ).toHaveCount(0);
        await owner.quitWithChoice("Stop");
        const file = path.join(
          profile,
          "projects",
          owner.folders[0].replace(/[^a-zA-Z0-9-]/g, "-"),
          chat.nativeId + ".jsonl",
        );
        const history = await readFile(file, "utf8");
        await unlink(file);
        if (paired) {
          owner.socket = path.join(owner.data, "cod.sock");
          owner.environment.COD_SOCKET_PATH = owner.socket;
          const key = path.join(desktop.temporary, "invented-key");
          execFileSync("/usr/bin/ssh-keygen", [
            "-q",
            "-N",
            "",
            "-t",
            "ed25519",
            "-f",
            key,
          ]);
          await writeFile(
            path.join(owner.data, "desktop-signers"),
            'cod-desktop namespaces="cod-review" ' +
              (await readFile(key + ".pub", "utf8")),
            { mode: 0o600 },
          );
          host = spawn(
            process.execPath,
            ["dist/workspace-host.cjs", owner.data],
            { env: owner.environment, stdio: "ignore" },
          );
          await expect
            .poll(async () => (await owner.raw("capabilities")).code)
            .toBe(0);
          await desktop.start();
          await installWorkspaceRelay(desktop);
          await connectAndOpenWorkspace(desktop, owner.socket);
          await expect(
            desktop.page.getByText(
              "Delivery hasn’t been confirmed. Your message is saved.",
            ),
          ).toBeVisible();
          await expect(
            desktop.page.getByRole("button", { name: "Check delivery" }),
          ).toHaveCount(0);
          await connectAndOpenWorkspace(desktop, owner.socket, key + ".pub");
        } else await desktop.start();
        const button = (name: string) =>
          desktop.page.getByRole("button", { name, exact: true });
        const check = button("Check delivery");
        const resume = button("Continue queue");
        if (paired)
          await desktop.page.setViewportSize({ width: 390, height: 650 });
        await expect(check).toBeVisible();
        await check.press("Enter");
        await expect(check).toBeFocused();
        await expect(resume).toHaveCount(0);
        expect((await current()).queuedMessages?.[0]?.status).toBe("uncertain");
        await desktop.page.screenshot({
          path: info.outputPath("check-delivery.png"),
        });
        const first = JSON.parse(history.trim().split("\n").at(-1)!);
        const restored = {
          ...first,
          parentUuid: first.uuid,
          uuid: (await received())[0].id,
          message: { role: "user", content: [{ type: "text", text }] },
        };
        await writeFile(
          file,
          history + (delivered ? JSON.stringify(restored) + "\n" : ""),
        );
        await check.press("Enter");
        await expect(check).toHaveCount(0);
        expect(await received()).toHaveLength(1);
        if (delivered) {
          const composer = desktop.page.getByRole("textbox", {
            name: "Message",
            exact: true,
          });
          await expect(composer).toBeFocused();
          await desktop.page.keyboard.type("Keep my next draft");
          await expect(composer).toHaveValue("Keep my next draft");
        } else {
          await expect(resume).toBeVisible();
          await resume.press("Enter");
          await expect.poll(received).toHaveLength(2);
        }
        await expect
          .poll(async () =>
            (await current()).messages.filter((m) => m.text === text),
          )
          .toHaveLength(1);
        expect((await current()).nativeId).toBe(chat.nativeId);
        expect(await received()).toHaveLength(delivered ? 1 : 2);
      } finally {
        if (paired) await desktop.cleanup();
        if (host?.exitCode === null) {
          const exited = once(host, "exit");
          host.kill("SIGTERM");
          await exited;
        }
        await owner.cleanup();
      }
    });
  }

for (const mode of ["direct", "detached", "paired Linux"] as const)
  test(`Explicit native Codex shows replies and preserves approvals (${mode})`, async () => {
    const paired = mode === "paired Linux";
    test.skip(
      paired && process.platform !== "linux",
      "The workspace host requires Linux",
    );
    const desktop = new ChatApp(),
      owner = paired ? new ChatApp() : desktop;
    await desktop.prepare();
    if (paired) await owner.prepare();
    const detached =
      mode === "detached" ? new LocalProviderOwner(owner.data) : undefined;
    let host: ChildProcess | undefined;
    try {
      const profile = path.join(owner.temporary, "native-codex");
      owner.environment.CODEX_HOME = profile;
      const directory = path.join(profile, "cod-integration");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const marker = path.join(directory, "codex-native");
      const selectNative = () => writeFile(marker, "native\n", { mode: 0o600 });
      await selectNative();
      if (paired) {
        owner.socket = path.join(owner.data, "cod.sock");
        owner.environment.COD_SOCKET_PATH = owner.socket;
        host = spawn(
          process.execPath,
          ["dist/workspace-host.cjs", owner.data],
          {
            env: owner.environment,
            stdio: "ignore",
          },
        );
        await expect
          .poll(async () => (await owner.raw("capabilities")).code)
          .toBe(0);
      } else await desktop.start();
      if (detached)
        await owner.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":true}',
        );
      const { id: workspace } = await owner.cli<{ id: string }>(
        "workspace",
        "create",
        "--name",
        "Native owner",
        "--focus",
        "true",
      );
      await owner.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        owner.folders[0],
      );
      const chat = await owner.newChat(workspace, "codex");
      if (paired) {
        const key = path.join(desktop.temporary, "invented-key");
        execFileSync("/usr/bin/ssh-keygen", [
          "-q",
          "-N",
          "",
          "-t",
          "ed25519",
          "-f",
          key,
        ]);
        await writeFile(
          path.join(owner.data, "desktop-signers"),
          'cod-desktop namespaces="cod-review" ' +
            (await readFile(key + ".pub", "utf8")),
          { mode: 0o600 },
        );
        await desktop.start();
        await installWorkspaceRelay(desktop);
        await connectAndOpenWorkspace(desktop, owner.socket, key + ".pub");
      }
      const inspect = () =>
        owner.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const original = await inspect();
      expect(!!original.detachedOwner).toBe(!!detached);
      const pane = () => desktop.pane(chat.paneId);
      const send = async (text: string) => {
        const input = pane().getByRole("textbox", {
          name: "Message",
          exact: true,
        });
        await input.fill(text);
        await input.press("Enter");
      };
      await send("Check sample [approve]");
      await pane()
        .getByRole("button", { name: "Allow once", exact: true })
        .click();
      await expect(pane()).toContainText("ALLOWED Check sample");
      await expect.poll(async () => (await inspect()).status).toBe("ready");
      // Changing the profile cannot replace the running controller.
      await unlink(marker);
      await send("Pause sample [hold]");
      await expect.poll(async () => (await owner.prompts()).length).toBe(2);
      await pane().getByRole("button", { name: "Stop", exact: true }).click();
      await expect
        .poll(async () => (await inspect()).turns?.at(-1)?.outcome)
        .toBe("cancelled");
      const composer = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      await composer().fill("Resume sampl");
      await expect
        .poll(
          async () =>
            (await owner.cli<AppState>("state")).workspaces.find(
              (item) => item.id === workspace,
            )?.chatDrafts?.[chat.paneId]?.text,
        )
        .toBe("Resume sampl");
      await selectNative();
      if (paired) {
        await desktop.command("Disconnect Linux host");
        await desktop.command("Reconnect to Linux host");
        await openHostedWorkspace(desktop, workspace);
      } else {
        await desktop.stop();
        await desktop.start();
      }
      await expect(pane()).toContainText("ALLOWED Check sample");
      expect(await owner.prompts()).toHaveLength(2);
      await expect(composer()).toHaveValue("Resume sampl");
      await composer().press("End");
      await composer().press("e");
      await composer().press("Enter");
      await expect(pane()).toContainText("DONE Resume sample");
      const resumed = await inspect();
      expect(resumed.nativeId).toBe(original.nativeId);
      expect(resumed.turns?.some((turn) => turn.messengerOutput)).toBe(false);
      expect(await owner.prompts()).toHaveLength(3);
      await expect.poll(async () => (await inspect()).status).toBe("ready");
      const { terminalId } = await owner.cli<{ terminalId: string }>(
        "conversation",
        "handoff",
        "--id",
        chat.id,
      );
      await owner.cli("terminal", "close", "--id", terminalId);
      // The desktop sees CLI changes through a separate state stream.
      // Wait until it displays the handoff and then the reclaimed chat.
      await desktop.page
        .locator(`[role="tab"][data-tab-id="${chat.paneId}"]`)
        .click();
      await expect(pane()).toContainText("Open in the CLI terminal");
      await owner.cli("conversation", "reclaim", "--id", chat.id);
      await expect(pane()).not.toContainText("Open in the CLI terminal");
      expect((await inspect()).nativeId).toBe(original.nativeId);
      expect(await owner.prompts()).toHaveLength(3);
      await send("After handoff");
      await expect(pane()).toContainText("DONE After handoff");
      expect(await owner.cli("conversation", "icon", "--id", chat.id)).toEqual({
        id: chat.id,
        color: null,
      });
      expect(await owner.prompts()).toHaveLength(4);
      await expect.poll(async () => (await inspect()).status).toBe("ready");
      const reply = await owner.cli(
        "conversation",
        "send-tool-result",
        "--id",
        chat.id,
        "--name",
        "file_check",
        "--output",
        "Invented report",
      );
      expect(reply).toMatchObject({
        id: chat.id,
        status: "accepted",
        nativeTurnId: expect.any(String),
      });
      await expect(pane()).toContainText("Tool result received.");
      expect((await inspect()).turns?.at(-1)?.messengerOutput).toBeUndefined();
      const records = JSON.stringify(await owner.records());
      expect(records).not.toContain("cod_messenger");
      expect(records).not.toContain("cod-messenger");
      expect(records).not.toContain(messengerGuidance);
    } finally {
      await desktop.stop();
      await detached?.stop();
      if (host?.exitCode === null) {
        const exited = once(host, "exit");
        host.kill("SIGTERM");
        await exited;
      }
      if (paired) await owner.cleanup();
      await desktop.cleanup();
    }
  });

for (const outcome of [
  "cancel lost reply",
  "before write",
  "lost reply",
  "cancel",
  "disconnect",
])
  test(`Paired Linux delayed reconnect before Save settles (${outcome})`, async ({}, info) => {
    await withChat(true, async (desktop, owner, workspace, relay) => {
      const { paneId } = await owner.cli<{ paneId: string }>(
        "file",
        "open",
        "--workspace",
        workspace,
        "--path",
        owner.file,
      );
      const pane = desktop.pane(paneId);
      const input = pane.getByRole("textbox", { name: "File contents" });
      const disk = () => readFile(owner.file, "utf8");
      const original = await disk();
      await expect(input).toHaveValue(original);
      const committed = outcome.endsWith("lost reply");
      if (committed) {
        await writeFile(relay + ".offline", "");
        await writeFile(relay, "file.save");
      } else await writeFile(relay + ".interrupt", "file.save");
      const text = "Invented pending save";
      await input.fill(text);
      await input.press(modifier + "+s");
      const cancel = pane.getByRole("button", { name: "Cancel save" });
      await expect(cancel).toBeVisible();
      if (outcome === "disconnect")
        await desktop.command("Disconnect Linux host");
      else {
        await input.press("End");
        await input.press("x");
        await input.press("Shift+ArrowLeft");
        await expect(input).toBeFocused();
        await desktop.page.screenshot({
          path: info.outputPath("pending-save.png"),
        });
        if (outcome.startsWith("cancel")) await cancel.press("Enter");
        else await desktop.page.waitForTimeout(3600);
      }
      expect(await disk()).toBe(committed ? text : original);
      const inode = (await stat(owner.file)).ino;
      await unlink(relay + ".offline");
      if (outcome.startsWith("cancel") || outcome === "disconnect") {
        await expect(cancel).toHaveCount(0);
        await desktop.page.waitForTimeout(1800);
        expect(await disk()).toBe(committed ? text : original);
        if (outcome === "disconnect") await expect(input).toHaveCount(0);
        else {
          await expect(input).toBeFocused();
          await expect(input).toHaveValue(text + "x");
          if (committed) await desktop.command("Reconnect to Linux host");
          await desktop.page.keyboard.type("y");
          await input.press(modifier + "+s");
          await expect.poll(disk).toBe(text + "y");
        }
        return;
      }
      await expect(cancel).toHaveCount(0, { timeout: 11000 });
      await expect.poll(disk).toBe(text);
      if (committed) expect((await stat(owner.file)).ino).toBe(inode);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue(text + "x");
      await expect(input).toHaveJSProperty("selectionStart", text.length);
      await expect(input).toHaveJSProperty("selectionEnd", text.length + 1);
      await expect(desktop.page.locator("#status")).toContainText(
        "newer edits remain unsaved",
      );
      await input.press(modifier + "+s");
      await expect.poll(disk).toBe(text + "x");
    });
  });

for (const paired of [false, true])
  test(`Direct Codex clears Sending after a stopped queue resumes (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace) => {
      await owner.configureManagedCodex({ steering: "unsupported" });
      const chat = await owner.newChat(workspace, "codex");
      const pane = desktop.pane(chat.paneId);
      const composer = pane.getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      const stop = pane.getByRole("button", { name: "Stop", exact: true });
      const read = () =>
        owner.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const starts = async () =>
        (await owner.prompts()).map(
          ({ message }) =>
            (message?.params?.input as { text?: string }[])?.[0]?.text,
        );
      const send = async (text: string) => {
        await composer.fill(text);
        await composer.press("Enter");
        await expect(composer).toHaveValue("");
      };
      const first = "Initial task [hold]";
      const head = "Resumed task [hold]";
      const later = "Next task";
      await owner.send(chat.id, first);
      await expect(stop).toBeVisible();
      await send(head);
      await expect
        .poll(async () => (await read()).queuedMessages?.[0]?.status)
        .toBe("queued");
      const post = (await read()).queuedMessages![0]!;
      await stop.click();
      await expect
        .poll(read)
        .toMatchObject({ status: "ready", queueStopped: true });
      await owner.configureManagedCodex({
        steering: "unsupported",
        holdInitialReceipt: true,
      });
      await send(later);
      await expect.poll(starts).toEqual([first, head]);
      const row = pane.locator(`[data-message-id="${post.id}"]`);
      await expect(row.getByRole("status")).toHaveText("Sending…");
      await composer.fill("Independent draft");
      await owner.configureManagedCodex({ steering: "unsupported" });
      const accepted = async () =>
        (await read()).messages.find((m) => m.post?.id === post.id);
      await expect
        .poll(async () => (await accepted())?.nativeMessageId)
        .toBe(`codex/${chat.nativeId}/turn-2/user-turn-2`);
      await expect(row.getByRole("status")).toHaveCount(0);
      await expect(row).toHaveCount(1);
      const active = await read();
      expect(active.status).toBe("working");
      expect(active.turns?.at(-1)?.acceptedInputId).toBe(
        (await accepted())?.id,
      );
      expect(active.queuedMessages?.map((m) => m.text)).toEqual([later]);
      await expect(composer).toBeFocused();
      await desktop.page.keyboard.press("End");
      await desktop.page.keyboard.press("x");
      await desktop.page.screenshot({ path: info.outputPath("accepted.png") });
      await stop.click();
      await pane.getByRole("button", { name: "Retry", exact: true }).click();
      await expect.poll(starts).toEqual([first, head, later]);
      await expect.poll(async () => (await read()).status).toBe("ready");
      expect((await read()).queuedMessages ?? []).toEqual([]);
      await expect(composer).toHaveValue("Independent draftx");
    });
  });

for (const paired of [false, true])
  test(`Follow-up admission precedes the promoted draft snapshot (${paired ? "paired Linux" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      await owner.configureManagedCodex({ steering: "unsupported" });
      const chat = await owner.newChat(workspace, "codex");
      await owner.send(chat.id, "Invented foreground [hold]");
      const pane = desktop.pane(chat.paneId);
      await expect(
        pane.getByRole("button", { name: "Stop", exact: true }),
      ).toBeVisible();
      const composer = pane.getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      const draft = async () =>
        (await owner.cli<AppState>("state")).workspaces.find(
          (w) => w.id === workspace,
        )?.chatDrafts?.[chat.paneId];
      const queuedMessages = async () =>
        (
          await owner.cli<ConversationState>(
            "conversation",
            "inspect",
            "--id",
            chat.id,
          )
        ).queuedMessages ?? [];
      const backlog = async () => (await queuedMessages()).map((m) => m.text);
      const first = "Invented follow-up A",
        second = "Invented follow-up B";
      await desktop.app!.evaluate(({ BrowserWindow, ipcMain }, first) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents;
        const send = wc.send.bind(wc);
        const snapshots: AppState[] = [];
        wc.send = (name, ...args) => {
          if (name === "cod:state") snapshots.push(structuredClone(args[0]));
          else send(name, ...args);
        };
        ipcMain.once("release-state", () => {
          wc.send = send;
          for (const state of snapshots) send("cod:state", state);
        });
        const gate = new Promise<void>((resolve) =>
          ipcMain.once("release-first", () => resolve()),
        );
        const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", async (event, request) => {
          if (request.op === "conversation.send" && request.text === first)
            await gate;
          return original(event, request);
        });
      }, first);
      await composer.fill(first);
      await composer.press("Enter");
      await expect(composer).toHaveValue("");
      await composer.fill(second);
      await composer.press("Enter");
      await expect
        .poll(async () => (await draft())?.localDraft?.text)
        .toBe(second);
      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-first"),
      );
      await expect.poll(backlog).toEqual([first, second]);
      // Both replies reached the renderer before any display snapshot.
      const posts = pane
        .locator(".chat-user-bubble")
        .filter({ hasText: "Invented follow-up" });
      await expect(pane.locator(".chat-send-status")).toHaveCount(0);
      await expect(posts).toHaveText([first, second]);
      await expect(composer).toBeFocused();

      await desktop.app!.evaluate(({ ipcMain }) =>
        ipcMain.emit("release-state"),
      );
      await expect
        .poll(async () => (await draft())?.text, { timeout: 2000 })
        .toBe("");
      await expect(composer).toHaveValue("");
      const expected = await queuedMessages();
      for (const [index, { id }] of expected.entries())
        await expect(posts.nth(index).locator("..")).toHaveAttribute(
          "data-message-id",
          id,
        );
      await expect(posts).toHaveText([first, second]);
      await composer.fill(second);
      await expect.poll(async () => (await draft())?.text).toBe(second);
      await expect(composer).toHaveValue(second);
      expect(await backlog()).toEqual([first, second]);
      await pane.getByRole("button", { name: "Stop", exact: true }).click();
    });
  });

for (const paired of [false, true]) {
  test(`Automatic chat colors survive guidance updates (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(
      paired,
      async (desktop, owner, workspace, _relay, restartOwner) => {
        const directory = path.join(
          owner.environment.CODEX_HOME!,
          "cod-integration",
        );
        const manifest = path.join(directory, "manifest.json");
        const receipt = JSON.parse(await readFile(manifest, "utf8"));
        const prior = "Previous Cod skill instructions\n";
        receipt.hashes["SKILL.md"] = createHash("sha256")
          .update(prior)
          .digest("hex");
        await writeFile(path.join(directory, "SKILL.md"), prior);
        await writeFile(manifest, JSON.stringify(receipt, null, 2) + "\n");
        await owner.configureManagedCodex({
          options: true,
          finalDelayMs: 3000,
        });
        await restartOwner();
        const { id, paneId } = await owner.newChat(workspace, "codex");
        const page = desktop.page;
        const tab = page.locator(`[data-tab-id="${paneId}"]`);
        const icon = tab.locator(".navigation-item-icon");
        const overview = async (color: string) => {
          await expect(icon).toHaveCSS("color", color);
          await desktop.overview();
          await expect(
            page.locator(
              `button[data-navigation-key="conversation:${id}"] .navigation-item-icon`,
            ),
          ).toHaveCSS("color", color);
          await page.screenshot({
            path: info.outputPath("icon-" + color + ".png"),
          });
          await page.keyboard.press("Escape");
        };
        await owner.send(id, "Check the budget");
        await overview("rgb(133, 183, 255)");
        await overview("rgb(152, 195, 121)");
        await tab.click();
        await expect(icon).not.toHaveCSS("color", "rgb(152, 195, 121)");
        expect(await readFile(path.join(directory, "SKILL.md"), "utf8")).toBe(
          prior,
        );
        expect(await owner.prompts()).toHaveLength(1);
      },
    );
  });
  test(`Conversation icon public approval script (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(
      paired,
      async (desktop, owner, workspace, _relay, restartOwner) => {
        const chat = await owner.newChat(workspace, "codex");
        await owner.send(chat.id, "Synthetic text [approve]");
        await expect
          .poll(
            async () =>
              (await owner.inspect(chat.id)).pendingPermissions.length,
          )
          .toBe(1);
        const page = desktop.page;
        const events = () =>
          owner.cli<{ id: string; revision: string; pendingApprovals: number }>(
            "conversation",
            "events",
            "--id",
            chat.id,
          );
        const sync = async () => {
          const { id, revision, pendingApprovals } = await events();
          return owner.cli(
            "conversation",
            "icon",
            "--id",
            id,
            "--if-revision",
            revision,
            ...(pendingApprovals
              ? ["--color", "#ff8800"]
              : ["--clear", "true"]),
          );
        };
        const pending = await events();
        expect(pending).toEqual({
          id: chat.id,
          revision: expect.any(String),
          pendingApprovals: 1,
          state: "waiting",
          failed: false,
          reviewRequested: false,
          backgroundRunning: false,
          completionUnseen: false,
          report: null,
        });
        expect(
          await owner.cli("conversation", "icon", "--id", chat.id),
        ).toEqual({
          id: chat.id,
          color: "#d9bd85",
        });
        expect(await sync()).toEqual({ id: chat.id, color: "#ff8800" });
        const icon = page.locator(
          `[data-tab-id="${chat.paneId}"] .navigation-item-icon`,
        );
        await expect(icon).toHaveCSS("color", "rgb(255, 136, 0)");
        expect(
          await desktop.cli("conversation", "icon", "--id", chat.id),
        ).toEqual({ id: chat.id, color: "#ff8800" });
        await page
          .getByRole("button", { name: "Overview", exact: true })
          .click();
        const overviewIcon = page.locator(
          `button[data-navigation-key="conversation:${chat.id}"] .navigation-item-icon`,
        );
        await expect(overviewIcon).toHaveCSS("color", "rgb(255, 136, 0)");
        await page.screenshot({ path: info.outputPath("approval-icon.png") });
        await page.keyboard.press("Escape");
        const held = await events();
        const resolved = owner.cli<{ pendingApprovals: number }>(
          "conversation",
          "events",
          "--id",
          chat.id,
          "--after",
          held.revision,
          "--timeout-ms",
          "5000",
        );
        await desktop
          .pane(chat.paneId)
          .getByRole("button", { name: "Deny", exact: true })
          .click();
        expect((await resolved).pendingApprovals).toBe(0);
        await expect
          .poll(async () => (await owner.inspect(chat.id)).status)
          .toBe("ready");
        await expect(icon).toHaveCSS("color", "rgb(255, 136, 0)");
        expect(
          (
            await owner.raw(
              "conversation",
              "icon",
              "--id",
              chat.id,
              "--if-revision",
              held.revision,
              "--color",
              "#ff8800",
            )
          ).code,
        ).toBe(1);
        expect(await sync()).toEqual({ id: chat.id, color: null });
        await expect(icon).not.toHaveCSS("color", "rgb(255, 136, 0)");
        const stable = await events();
        expect(
          (
            await owner.raw(
              "conversation",
              "events",
              "--id",
              chat.id,
              "--after",
              stable.revision,
              "--timeout-ms",
              "120",
            )
          ).code,
        ).toBe(2);
        await owner.send(chat.id, "Next [overlap] [approve]");
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(2);
        await expect(icon).not.toHaveCSS("color", "rgb(217, 189, 133)");
        expect(await sync()).toEqual({ id: chat.id, color: "#ff8800" });
        const denies = desktop
          .pane(chat.paneId)
          .getByRole("button", { name: "Deny", exact: true });
        await expect(denies).toHaveCount(2);
        await denies.first().press("Enter");
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(1);
        expect(await sync()).toEqual({ id: chat.id, color: "#ff8800" });
        await expect(icon).toHaveCSS("color", "rgb(255, 136, 0)");
        await expect(denies).toHaveCount(1);
        await desktop
          .pane(chat.paneId)
          .getByRole("button", { name: "Allow once", exact: true })
          .click();
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(0);
        await expect
          .poll(async () => (await owner.inspect(chat.id)).status)
          .toBe("ready");
        expect(await sync()).toEqual({ id: chat.id, color: null });
        await owner.send(chat.id, "Cancellation [approve]");
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(1);
        expect(await sync()).toEqual({ id: chat.id, color: "#ff8800" });
        if (paired) {
          await desktop.app!.evaluate(() =>
            process.emit("cod-test-stop-forward"),
          );
          await expect(
            page.getByRole("button", { name: "Overview", exact: true }),
          ).toContainText("disconnected");
        }
        await owner.cli("conversation", "interrupt", "--id", chat.id);
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(0);
        if (paired) await desktop.command("Reconnect to Linux host");
        await expect(icon).toHaveCSS("color", "rgb(255, 136, 0)");
        expect(await sync()).toEqual({ id: chat.id, color: null });
        await expect(icon).not.toHaveCSS("color", "rgb(255, 136, 0)");
        const prior = await events();
        await restartOwner();
        expect((await events()).revision).not.toBe(prior.revision);
        await owner.send(chat.id, "Recompute [approve]");
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(1);
        expect(
          await owner.cli("conversation", "icon", "--id", chat.id),
        ).toEqual({
          id: chat.id,
          color: "#d9bd85",
        });
        expect(await sync()).toEqual({ id: chat.id, color: "#ff8800" });
        const deny = desktop
          .pane(chat.paneId)
          .getByRole("button", { name: "Deny", exact: true });
        await deny.press("Enter");
        await expect
          .poll(async () => (await events()).pendingApprovals)
          .toBe(0);
        expect(await sync()).toEqual({ id: chat.id, color: null });
      },
    );
  });
}

for (const paired of [false, true])
  test(`Codex approval attention follows the last native request (${paired ? "paired Linux" : "local"})`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace) => {
      await owner.configureManagedCodex({ permissionHook: true });
      const chat = await owner.newChat(workspace, "codex");
      const events = () =>
        owner.cli<{
          report: string | null;
          pendingApprovals: number;
          state: string;
        }>("conversation", "events", "--id", chat.id);
      const attention = async (waiting: boolean, label: string) => {
        const overview = await desktop.overview();
        for (const key of [
          "workspace:" + workspace,
          "conversation:" + chat.id,
        ]) {
          const icon = overview.locator(
            `[data-navigation-key="${key}"] .navigation-item-icon`,
          );
          await expect(icon).toBeVisible();
          if (waiting)
            await expect(icon).toHaveCSS("color", "rgb(217, 189, 133)");
          else await expect(icon).not.toHaveCSS("color", "rgb(217, 189, 133)");
        }
        await desktop.page.screenshot({
          path: info.outputPath(label + ".png"),
        });
        await desktop.page.keyboard.press("Escape");
      };
      await owner.send(chat.id, "Synthetic [overlap] [approve]");
      const pane = desktop.pane(chat.paneId);
      const deny = pane.getByRole("button", { name: "Deny", exact: true });
      await expect(deny).toHaveCount(2);
      await attention(true, "pending");
      await deny.first().press("Enter");
      await expect(deny).toHaveCount(1);
      await attention(true, "remaining");
      await pane
        .getByRole("button", { name: "Allow once", exact: true })
        .press("Enter");
      await expect
        .poll(events)
        .toMatchObject({ pendingApprovals: 0, state: "ready" });
      await attention(false, "resolved");
      const report = (hook: boolean) =>
        owner.cli(
          "conversation",
          "report-status",
          "--id",
          chat.id,
          "--status",
          "waiting",
          "--context",
          "Approval requested",
          ...(hook ? ["--source", "hook"] : []),
        );
      await report(true);
      expect((await events()).report).not.toBe("waiting");
      await attention(false, "late");
      await report(false);
      await report(true);
      expect((await events()).report).toBe("waiting");
      await attention(true, "explicit");
      const input = pane.getByRole("textbox", { name: "Message", exact: true });
      await input.press("x");
      await expect(input).toHaveValue("x");
      expect(await owner.prompts()).toHaveLength(1);
    });
  });

for (const paired of [false, true])
  test(`Workspace journey ${paired ? "paired Linux" : "local"}`, async ({}, info) => {
    await withChat(paired, async (desktop, owner, workspace, relay) => {
      const { page } = desktop;
      const board = path.join(owner.folders[0], "deliveries.html");
      await writeFile(
        board,
        `<!doctype html><title>Deliveries</title>
        <style>body{margin:2em;font:18px system-ui;color:#243456}button{padding:.75em}p{padding:1em;background:#e1f3ea}</style>
        <h1>Deliveries</h1><p>West route · 4 parcels</p>
        <button onclick="this.textContent='Driver assigned'">Assign driver</button>
        ${recordFixturePointer()}`,
      );
      const other = await owner.newChat(workspace, "codex");
      await owner.send(other.id, "Check the delivery schedule");
      const chat = await owner.newChat(workspace, "codex");
      const prompt = "Show the dispatch board";
      await owner.configureManagedCodex({
        messengerMedia: {
          [prompt]: {
            text: `Check the [dispatch board](<${board}>) before assigning a driver.`,
            final: true,
          },
        },
      });
      await owner.send(chat.id, prompt);
      const pane = desktop.pane(chat.paneId);
      const input = pane.getByRole("textbox", { name: "Message", exact: true });
      const link = pane.getByRole("link", { name: "dispatch board" });
      await expect(link).toBeVisible();
      const tab = (id: string) =>
        page.locator(`[role="tab"][data-tab-id="${id}"]`);
      const { keyboard } = page;
      // Pace recorded actions for viewers. State assertions drive readiness.
      const recording = process.env.COD_QA_RECORD === "1";
      const click = { delay: recording ? 250 : 0 };
      const type = (text: string) =>
        keyboard.type(text, { delay: recording ? 70 : 0 });

      const stopRecording = await recordWindow(page, desktop.app!);
      try {
        await input.click(click);
        const question = "Can drivers undo an assignment?";
        await type(question);
        await link.click(click);
        const preview = () =>
          desktop
            .app!.context()
            .pages()
            .find((p) => p.url().endsWith("/deliveries.html"));
        await expect.poll(() => !!preview()).toBe(true);
        const content = preview()!;
        if (recording) await page.waitForTimeout(800);
        await content
          .getByRole("button", { name: "Assign driver" })
          .click(click);
        await expect(
          content.getByRole("button", { name: "Driver assigned" }),
        ).toBeVisible();
        await expect(input).toHaveValue(question);
        if (recording) await page.waitForTimeout(800);
        const image = await content.screenshot();
        await desktop.app!.evaluate(
          async ({ clipboard, ClipboardItem }, png) => {
            await clipboard.write([
              new ClipboardItem({
                "image/png": new Blob(
                  [Uint8Array.from(Buffer.from(png, "base64"))],
                  { type: "image/png" },
                ),
              }),
            ]);
          },
          image.toString("base64"),
        );
        await input.click(click);
        await keyboard.press(`${modifier}+v`);
        await expect(
          pane.getByRole("button", { name: "Remove image" }),
        ).toBeVisible();
        await tab(other.paneId).click(click);
        const notes = desktop
          .pane(other.paneId)
          .getByRole("textbox", { name: "Message", exact: true });
        await notes.click(click);
        await type("Keep Friday free");
        await tab(chat.paneId).click(click);
        await input.click(click);
        await expect(input).toHaveValue(question + "[Image 1]");
        await expect(
          pane.getByRole("button", { name: "Remove image" }),
        ).toBeVisible();
        if (paired) await writeFile(relay, "conversation.send");
        await keyboard.press("Enter");
        await expect(input).toHaveValue("");
        await expect(input).toBeFocused();
        await expect(pane.locator(".transcript img")).toHaveCount(1);
        const draft = "Keep the west route first";
        await type(draft);
        await expect(input).toHaveValue(draft);
        const browser = page.getByRole("tab", { name: /Deliveries/i });
        await browser.hover();
        await page
          .getByRole("button", { name: /^Close Deliveries/i })
          .click(click);
        await expect(browser).toHaveCount(0);
        await keyboard.press(`${modifier}+Shift+t`);
        await expect(browser).toBeVisible();
        await expect.poll(() => !!preview()).toBe(true);
        await expect(
          preview()!.getByRole("heading", { name: "Deliveries" }),
        ).toBeVisible();
        await expect(input).toHaveValue(draft);
        await tab(other.paneId).click(click);
        await expect(notes).toHaveValue("Keep Friday free");
        await tab(chat.paneId).click(click);
        await input.click(click);
        await expect(input).toBeFocused();
        await keyboard.press("End");
        await keyboard.press(".");
        await expect(input).toHaveValue(draft + ".");
        const sent = (await owner.prompts()).filter((p) =>
          JSON.stringify(p.message?.params).includes(question),
        );
        expect(sent).toHaveLength(1);
        expect(JSON.stringify(sent[0].message?.params)).toContain(
          "data:image/png;base64,",
        );
        if (paired)
          await expect(access(relay)).rejects.toMatchObject({ code: "ENOENT" });
        await exploreWindow(page, info);
      } finally {
        await stopRecording();
      }
    });
  });

for (const paired of [false, true])
  test(`Recent Markdown preview keeps its frame and scroll across browser switches (${paired ? "paired" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const page = desktop.page;
      const browser = await desktop.cli<{ paneId: string }>(
        "browser",
        "open",
        "--workspace",
        workspace,
        "--url",
        "about:blank",
        "--focus",
        "true",
      );
      const address = page.getByRole("combobox", {
        name: "Address",
        exact: true,
      });
      await expect(address).toBeVisible();
      const file = path.join(owner.folders[0], "notes.md");
      const content = "# Questions\n\n" + "Confirm dates.\n\n".repeat(80);
      await writeFile(file, content);
      const open = (path: string) =>
        owner.cli<{ paneId: string }>(
          "file",
          "open",
          "--workspace",
          workspace,
          "--path",
          path,
          "--source-pane",
          browser.paneId,
          "--focus",
          "true",
        );
      const { paneId } = await open(file);
      const tab = (id: string) =>
        page.locator(`[role="tab"][data-tab-id="${id}"]`);
      const pane = desktop.pane(paneId);
      const editor = pane.locator(".file-editor");
      await expect(editor).toHaveValue(content);
      await page
        .getByRole("button", { name: "Preview Markdown", exact: true })
        .click();
      const frame = pane.locator("iframe");
      const heading = frame.contentFrame().getByRole("heading");
      await expect(heading).toHaveText("Questions");
      await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
      const origin = await heading.evaluate(() => {
        window.scrollTo(0, 600);
        return performance.timeOrigin;
      });
      for (const keyboard of [false, true]) {
        await tab(browser.paneId).click();
        await expect(address).toBeVisible();
        await expect(pane).toBeHidden();
        await expect(pane).toHaveJSProperty("inert", true);
        await address.click();
        await page.keyboard.type("query");
        await expect(address).toHaveValue(/query/);
        if (keyboard) await tab(paneId).press("Enter");
        else await tab(paneId).click();
        await expect(heading).toBeVisible();
        expect(
          await heading.evaluate(() => [
            performance.timeOrigin,
            window.scrollY,
          ]),
        ).toEqual([origin, 600]);
      }
      await tab(browser.paneId).click();
      await expect(address).toBeVisible();
      await writeFile(file, content.replace("Questions", "Answers"));
      await tab(paneId).click();
      await expect(heading).toHaveText("Answers");
      const other = path.join(owner.folders[0], "plan.md");
      await writeFile(other, "# Plan");
      const next = await open(other);
      await expect(
        desktop.pane(next.paneId).locator(".file-editor"),
      ).toHaveValue("# Plan");
      await page
        .getByRole("button", { name: "Preview Markdown", exact: true })
        .click();
      await expect(
        desktop.pane(next.paneId).frameLocator("iframe").getByRole("heading"),
      ).toHaveText("Plan");
      await expect(frame).toHaveCount(0);
      await tab(paneId).click();
      await expect(heading).toHaveText("Answers");
      await expect(page.locator(".markdown-preview iframe")).toHaveCount(1);
      await page.getByRole("button", { name: "Show source" }).click();
      await expect(frame).toHaveCount(0);
      await expect(editor).toBeFocused();
      await page.keyboard.type("!");
      await expect(editor).toHaveValue(/!/);
    });
  });

for (const paired of [false, true])
  for (const early of [false, true])
    test(`Attached Codex Messenger answer ${early ? "before" : "after"} tool failure (${paired ? "paired" : "local"})`, async ({}, info) => {
      await withChat(
        paired,
        async (desktop, owner, workspace, _drop, restartOwner) => {
          const restart = async () => {
            await restartOwner();
            if (paired)
              await expect
                .poll(() =>
                  desktop.page.evaluate(
                    async () =>
                      ((await window.cod.invoke({ op: "state" })) as AppState)
                        .remoteWorkspace,
                  ),
                )
                .toMatchObject({ connected: true, reviewAccess: true });
          };
          const chat = await owner.newChat(workspace, "codex");
          const config = {
            offerDetachedQuestion: true,
            holdDetachedQuestionConfirmation: early,
            detachedFixtureChoice: {
              kind: "single",
              prompt: "Which route?",
              options: [
                { id: "north", label: "North" },
                { id: "south", label: "South" },
              ],
            },
          };
          await owner.configureManagedCodex(config);
          await owner.send(chat.id, "[detached-question-fixture]");
          const pane = () => desktop.pane(chat.paneId);
          const card = () => pane().getByRole("form", { name: "Which route?" });
          const send = () =>
            card().getByRole("button", { name: "Send saved answer" });
          const inspect = () =>
            owner.cli<ConversationState>(
              "conversation",
              "inspect",
              "--id",
              chat.id,
            );
          const message = async () => (await inspect()).messengerMessages![0];
          await expect(card()).toBeVisible();
          const original = await message();
          expect(original.detachedOwnerGeneration).toBeUndefined();
          const submit = async () => {
            await card().getByRole("radio", { name: "North" }).check();
            await card().getByRole("button", { name: "Submit" }).press("Enter");
          };
          if (early) {
            await submit();
            await expect
              .poll(async () =>
                (await owner.records()).some(
                  ({ event }) => event === "detached-question-fixture-answer",
                ),
              )
              .toBe(true);
          }
          await owner.configureManagedCodex({
            ...config,
            expireDetachedQuestion: true,
            holdDetachedQuestionAfterDeadline: true,
          });
          await expect
            .poll(async () =>
              (await inspect()).tools.some(
                (t) =>
                  t.turnId === original.turnId &&
                  t.phase === "completed" &&
                  (t.details as { id?: string }).id === original.callId,
              ),
            )
            .toBe(true);
          if (early) {
            await expect(card()).toContainText("Answer delivery unconfirmed.");
            await expect(send()).toHaveCount(0);
            await owner.configureManagedCodex({});
            await expect
              .poll(async () => (await inspect()).status)
              .toBe("ready");
            await restart();
            await expect(card()).toContainText("Answer delivery unconfirmed.");
            await expect(send()).toHaveCount(0);
            expect(await owner.prompts()).toHaveLength(1);
            return;
          }
          await submit();
          await expect(card()).toContainText(
            "Answer saved. The original request ended.",
          );
          await expect(send()).toBeDisabled();
          await expect(card()).toContainText("North");
          await owner.configureManagedCodex({});
          await expect(send()).toBeEnabled();
          await pane().screenshot({
            path: info.outputPath("saved-choice.png"),
          });
          await restart();
          await expect(send()).toBeEnabled();
          expect(await owner.prompts()).toHaveLength(1);
          await send().press("Enter");
          await expect
            .poll(async () => (await message()).answer?.delivery)
            .toBe("delivered");
          await expect(send()).toBeHidden();
          const prompts = await owner.prompts();
          expect(prompts).toHaveLength(2);
          expect(prompts[1].message?.params).toMatchObject({
            threadId: chat.nativeId,
            input: [
              {
                type: "text",
                text: messengerAnswerPrompt(original.id, original.question!, {
                  kind: "single",
                  selected: ["north"],
                }),
              },
            ],
          });
          expect((await message()).answer?.value).toEqual({
            kind: "single",
            selected: ["north"],
          });
        },
      );
    });

for (const paired of [false, true])
  test(`Wrapped source stays laid out across browser switches (${paired ? "paired" : "local"})`, async () => {
    await withChat(paired, async (desktop, owner, workspace) => {
      const page = desktop.page;
      await desktop.cli(
        "settings",
        "update",
        "--values",
        JSON.stringify({ "editor.wordWrap": true }),
      );
      const browser = await desktop.cli<{ paneId: string }>(
        "browser",
        "open",
        "--workspace",
        workspace,
        "--url",
        "about:blank",
        "--focus",
        "true",
      );
      const address = page.getByRole("combobox", {
        name: "Address",
        exact: true,
      });
      await expect(address).toBeVisible();
      const file = path.join(owner.folders[0], "Tracker.md");
      const content =
        "# Questions\n\n" +
        (
          "- [Follow up](https://example.test/) " +
          "Check progress. ".repeat(9) +
          "\n"
        ).repeat(500);
      await writeFile(file, content);
      const open = (path: string) =>
        owner.cli<{ paneId: string }>(
          "file",
          "open",
          "--workspace",
          workspace,
          "--path",
          path,
          "--source-pane",
          browser.paneId,
          "--focus",
          "true",
        );
      const { paneId } = await open(file);
      const tab = (id: string) =>
        page.locator(`[role="tab"][data-tab-id="${id}"]`);
      const editor = desktop.pane(paneId).locator(".file-editor");
      await expect(editor).toHaveValue(content);
      await expect(editor).toHaveCSS("white-space", "pre-wrap");
      await editor.press("ControlOrMeta+End");
      await page.keyboard.type("Draft");
      await editor.evaluate((e: HTMLTextAreaElement) =>
        e.setSelectionRange(e.value.length - 5, e.value.length, "backward"),
      );
      const selection = () =>
        editor.evaluate((e: HTMLTextAreaElement) => [
          e.selectionStart,
          e.selectionEnd,
          e.selectionDirection,
          e.scrollTop,
        ]);
      const before = await selection();
      expect(before[3]).toBeGreaterThan(0);
      for (const keyboard of [false, true]) {
        await tab(browser.paneId).click();
        await expect(address).toBeVisible();
        await expect(editor).toBeHidden();
        expect(
          await editor.evaluate((e: HTMLTextAreaElement) => {
            e.focus();
            return e.clientHeight > 0 && document.activeElement !== e;
          }),
        ).toBe(true);
        await address.click();
        await page.keyboard.type("query");
        await expect(address).toHaveValue(/query/);
        if (keyboard) await tab(paneId).press("Enter");
        else await tab(paneId).click();
        await expect(editor).toBeVisible();
        expect(await selection()).toEqual(before);
      }
      await editor.focus();
      await page.keyboard.type("Ready");
      await expect(editor).toHaveValue(content + "Ready");
      await tab(browser.paneId).click();
      const second = path.join(owner.folders[0], "Other.md");
      await writeFile(second, "Second");
      const other = await open(second);
      await expect(
        desktop.pane(other.paneId).locator(".file-editor"),
      ).toHaveValue("Second");
      await expect(editor).toHaveCount(0);
      await tab(paneId).click();
      await expect(editor).toHaveValue(content + "Ready");
    });
  });
