import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { _electron as electron } from "playwright";

const [bundle, output] = process.argv.slice(2);
assert(process.platform === "darwin" && bundle && output && process.env.CI);
const root = await mkdtemp("/tmp/cod603-");
const executablePath = path.join(bundle, "Contents", "MacOS", "Cod");
const fixture = path.resolve("tests/e2e/helpers/chat-fixture/provider.mjs");
const forwarder = path.resolve("tests/e2e/helpers/unix-socket-forward.mjs");
const results = [];
const children = new Set();
const providerChildren = new Set();

async function until(load, timeout, failure) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await load();
    if (value) return value;
    await delay(50);
  }
  throw new Error(failure);
}
async function runCase(label, decision, connected) {
  const folder = path.join(root, label);
  const receipts = path.join(folder, "recording.jsonl");
  await mkdir(folder);
  await writeFile(receipts, "");
  const env = {
    ...process.env,
    COD_DATA_DIR: folder,
    COD_SOCKET_PATH: path.join(folder, "cod.sock"),
    CODEX_HOME: path.join(folder, "codex"),
    COD_CODEX_EXECUTABLE: process.execPath,
    COD_CODEX_ARGS: JSON.stringify([fixture, "codex", receipts]),
    COD_ADBLOCK_FILTER_LIST_URLS: '["http://127.0.0.1:9/filter"]',
    COD_ADBLOCK_RESOURCE_URL: "http://127.0.0.1:9/resource",
    COD_BITWARDEN_EXTENSION_PATH: path.join(folder, "unused-extension"),
  };
  const cli = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [path.resolve("dist/cli.cjs"), ...args], {
        env,
        timeout: 8000,
        encoding: "utf8",
      }),
    );
  const start = async () => {
    const app = await electron.launch({
      executablePath,
      chromiumSandbox: true,
      env,
      timeout: 20000,
    });
    const child = app.process();
    children.add(child);
    child.once("exit", () => children.delete(child));
    const page = await app.firstWindow({ timeout: 10000 });
    await page.locator('body[data-ready="true"]').waitFor({ timeout: 10000 });
    assert(await app.evaluate(({ app }) => app.isPackaged));
    return { app, child, page };
  };
  async function quit(instance, choice) {
    const requested = performance.now();
    const settings = { choice, enforceDialog: Boolean(choice) };
    const accepted = instance.app
      .evaluate(({ app, dialog }, settings) => {
        const original = dialog.showMessageBox.bind(dialog);
        dialog.showMessageBox = (...args) => {
          const options = args.at(-1);
          if (!settings.enforceDialog || options.title !== "Quit Cod")
            return original(...args);
          const decision = options.buttons.indexOf(settings.choice);
          if (decision < 0) throw new Error("Missing quit choice");
          const fs = process.getBuiltinModule("node:fs");
          fs.writeFileSync(
            process.env.COD_DATA_DIR + "/quit-choice",
            settings.choice,
          );
          return Promise.resolve({
            response: decision,
            checkboxChecked: false,
          });
        };
        app.quit();
      }, settings)
      .catch(() => undefined);
    const child = instance.child;
    let genuinelyExited = false;
    try {
      await until(
        () => child.exitCode !== null || child.signalCode !== null,
        8000,
        "Original desktop PID did not exit in eight seconds",
      );
      assert.equal(child.exitCode, 0);
      genuinelyExited = true;
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        const sample = path.join(output, label + ".sample.txt");
        spawnSync(
          "/usr/bin/sample",
          [String(child.pid), "2", "10", "-file", sample],
          { timeout: 4800, stdio: "ignore" },
        );
      }
      throw error;
    } finally {
      const marker = await readFile(
        path.join(folder, "diagnostics/session.json"),
        "utf8",
      )
        .then(JSON.parse)
        .catch(() => null);
      const event = {
        label,
        decision: choice ?? "Idle",
        connected,
        processExited: genuinelyExited,
        cleanMarker: marker?.clean === true && marker.pid === child.pid,
        exitMilliseconds: Math.round(performance.now() - requested),
      };
      results.push(event);
      console.log(JSON.stringify(event));
    }
    await accepted;
    if (choice)
      assert.equal(
        await readFile(path.join(folder, "quit-choice"), "utf8"),
        choice,
      );
  }
  let server;
  try {
    const initial = await start();
    const local = cli(
      "workspace",
      "create",
      "--name",
      "Invented verification",
      "--focus",
      "true",
    );
    cli("workspace", "add-folder", "--id", local.id, "--path", folder);
    if (decision)
      cli("settings", "update", "--values", '{"chat.detachedSessions":true}');
    const chat = cli(
      "conversation",
      "create",
      "--workspace",
      local.id,
      "--provider",
      "codex",
      "--cwd",
      folder,
    );
    const draft = "Unsent invented follow-up";
    const inspect = () => cli("conversation", "inspect", "--id", chat.id);
    if (decision) {
      cli(
        "conversation",
        "send",
        "--id",
        chat.id,
        "--text",
        "[hold] Invented task",
      );
      await until(
        () => {
          const chat = inspect();
          return chat.status === "working" && chat.detachedOwner;
        },
        12000,
        "Invented detached turn did not start",
      );
      for (const line of (await readFile(receipts, "utf8"))
        .trim()
        .split("\n")) {
        const pid = JSON.parse(line).pid;
        if (Number.isSafeInteger(pid)) providerChildren.add(pid);
      }
    }
    await initial.page
      .locator(`[data-pane-id="${chat.paneId}"] .composer textarea`)
      .fill(draft);
    if (connected) {
      const hostSocket = path.join(folder, "host.sock");
      const remote = cli("state").workspaces.find(({ id }) => id === local.id);
      const remoteId = randomUUID();
      const frame = {
        type: "state",
        value: {
          activeWorkspaceId: remoteId,
          workspaces: [{ ...remote, id: remoteId }],
          conversations: [],
          terminals: [],
          browsers: [],
          quickTerminals: [],
          reviews: [],
        },
      };
      server = createServer((socket) => {
        socket.once("data", () => socket.write(JSON.stringify(frame) + "\n"));
      });
      await new Promise((resolve) => server.listen(hostSocket, resolve));
      await initial.app.evaluate(
        (_electron, { forwarder }) => {
          const processes = process.getBuiltinModule("node:child_process");
          const original = processes.spawn;
          processes.spawn = (executable, args, options) => {
            if (
              executable !== "/usr/bin/ssh" ||
              args.at(-1) !== "invented-linux"
            )
              return original(executable, args, options);
            return original(
              process.execPath,
              [forwarder, args[args.indexOf("-L") + 1]],
              {
                ...options,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
              },
            );
          };
        },
        { forwarder },
      );
      // The fixture host is on this event loop and must be able to answer.
      const reply = await promisify(execFile)(
        process.execPath,
        [
          path.resolve("dist/cli.cjs"),
          "workspace",
          "connect",
          "--alias",
          "invented-linux",
          "--socket-path",
          hostSocket,
        ],
        { env, timeout: 16000, encoding: "utf8" },
      );
      assert.equal(JSON.parse(reply.stdout).workspaceId, remoteId);
    }
    await quit(initial, decision);
    const reopened = await start();
    cli("conversation", "show", "--id", chat.id);
    await until(
      async () =>
        (await reopened.page
          .locator(`[data-pane-id="${chat.paneId}"] .composer textarea`)
          .inputValue()) === draft,
      10000,
      "Saved composer draft did not return",
    );
    assert.equal(inspect().nativeId, chat.nativeId);
    if (decision === "Leave Running") {
      assert.equal(inspect().status, "working");
      assert(inspect().detachedOwner);
      await quit(reopened, "Stop");
    } else {
      if (decision === "Stop") assert.equal(inspect().status, "failed");
      await quit(reopened);
    }
  } finally {
    server?.close();
  }
}

try {
  for (const connected of [false, true]) {
    for (const decision of [null, "Stop", "Leave Running"]) {
      const label =
        (decision ?? "Idle").toLowerCase().replaceAll(" ", "-") +
        (connected ? "-connected" : "-local");
      try {
        await runCase(label, decision, connected);
      } catch (error) {
        const event = { label, failed: error.message };
        results.push(event);
        console.log(JSON.stringify(event));
        process.exitCode = 1;
        break;
      }
    }
  }
} finally {
  for (const child of children) child.kill("SIGKILL");
  for (const pid of providerChildren) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
  await writeFile(
    path.join(output, "observations.json"),
    JSON.stringify(results, null, 2),
  );
  await rm(root, { force: true, recursive: true });
}
