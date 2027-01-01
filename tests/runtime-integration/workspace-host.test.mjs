import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  readlink,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import { restoreSnapshot } from "../../src/remote-workspace/watch.ts";
import { readWorkspaceState } from "../support/workspace-state.ts";
import { writeWorkspaceHostInstallerShims } from "../support/workspace-host-installer.ts";

const execute = promisify(execFile);
const hostEntry = path.resolve("dist/workspace-host.cjs");
const cliEntry = path.resolve("dist/cli.cjs");

test(
  "Linux installer creates a discoverable service and retains sessions on reinstall",
  { skip: process.platform !== "linux", timeout: 20000 },
  async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "cod-installed-"));
    const shim = path.join(home, "shim");
    const launcher = path.join(home, ".local/bin/cod-workspace-host");
    const service = path.join(
      home,
      ".config/systemd/user/cod-workspace-host.service",
    );
    const activePid = path.join(home, "pid");
    const commands = path.join(home, "systemctl.log");
    const socketPath = path.join(home, ".local/state/cod-host/cod.sock");
    const env = {
      ...process.env,
      HOME: home,
      PATH: shim + path.delimiter + process.env.PATH,
      COD_SOCKET_PATH: socketPath,
      COD_TERMINAL_SHELL: "/bin/sh",
      COD_TERMINAL_ARGS: '["-i"]',
    };
    const install = () =>
      execute(process.execPath, ["scripts/install-workspace-host.mjs"], {
        env,
        timeout: 10000,
      });
    await writeWorkspaceHostInstallerShims(home);
    try {
      await writeFile(path.join(home, "linger"), "no\n");
      await assert.rejects(install(), /needs systemd lingering/);
      await assert.rejects(stat(launcher), { code: "ENOENT" });
      await writeFile(path.join(home, "linger"), "yes\n");
      const legacy = path.join(path.dirname(socketPath), "state.json");
      await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      const legacyContents = JSON.stringify({
        workspaces: [{ id: "invented" }],
      });
      await writeFile(legacy, legacyContents, { mode: 0o600 });
      await assert.rejects(install(), /still uses JSON state/);
      assert.equal(await readFile(legacy, "utf8"), legacyContents);
      await assert.rejects(stat(launcher), { code: "ENOENT" });
      await assert.rejects(stat(activePid), { code: "ENOENT" });
      await unlink(legacy);
      const unrelated = "[Service]\nExecStart=/bin/false\n";
      await mkdir(path.dirname(service), { recursive: true });
      await writeFile(service, unrelated);
      await assert.rejects(
        install(),
        /An unrelated cod-workspace-host.service/,
      );
      assert.equal(await readFile(service, "utf8"), unrelated);
      await assert.rejects(stat(launcher), { code: "ENOENT" });
      await assert.rejects(stat(activePid), { code: "ENOENT" });
      await unlink(service);
      assert.match((await install()).stdout, /workspace host is ready/);
      assert.match(
        await readFile(service, "utf8"),
        /cod-workspace-host" serve/,
      );
      const build = JSON.parse(await readFile("dist/build-info.json", "utf8"));
      assert.deepEqual(
        JSON.parse((await execute(launcher, ["endpoint"], { env })).stdout),
        { socketPath, build: build.build.sourceHash },
      );
      assert.deepEqual(
        JSON.parse((await execute(launcher, ["status"], { env })).stdout),
        { state: "current", build: build.build.sourceHash },
      );
      const revision = path.join(home, ".local/lib/cod-workspace-host/current");
      const firstRelease = await readlink(revision);
      assert.equal(firstRelease, path.join("versions", build.build.sourceHash));
      const sdk = JSON.parse(
        await readFile(
          path.join(
            revision,
            "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
          ),
          "utf8",
        ),
      );
      const lock = JSON.parse(await readFile("package-lock.json", "utf8"));
      assert.equal(
        sdk.version,
        lock.packages["node_modules/@anthropic-ai/claude-agent-sdk"].version,
      );
      const firstPid = await readFile(activePid, "utf8");
      const cli = async (...args) =>
        JSON.parse(
          (
            await execute(process.execPath, [cliEntry, ...args], {
              env,
              timeout: 3000,
            })
          ).stdout,
        );
      const workspace = (await cli("state")).workspaces[0].id;
      const terminal = await cli("terminal", "open", "--workspace", workspace);
      const shellPid = (await cli("terminal", "inspect", "--id", terminal.id))
        .pid;
      assert(shellPid > 0);
      const customized = (await readFile(service, "utf8")).replace(
        "Restart=on-failure",
        "Restart=on-failure\nRestartSec=3",
      );
      await writeFile(service, customized);
      await install();
      assert.equal(await readFile(service, "utf8"), customized);
      assert.equal(await readFile(activePid, "utf8"), firstPid);
      assert.equal(await readlink(revision), firstRelease);
      const reopened = await cli("terminal", "inspect", "--id", terminal.id);
      assert.equal(reopened.pid, shellPid);
      assert.equal(reopened.status, "running");
      const codexProfile = path.join(home, "invented-codex");
      await mkdir(codexProfile);
      const preview = await cli(
        "agent-integration",
        "inspect",
        "--provider",
        "codex",
        "--profile-path",
        codexProfile,
      );
      const changed = new Map(
        preview.changes.map(({ path: file, after }) => [
          path.basename(file),
          after,
        ]),
      );
      const manifest = JSON.parse(changed.get("manifest.json"));
      for (const [file, source] of [
        ["status-hook.mjs", "plugins/cod/hooks/status-hook.mjs"],
        ["SKILL.md", "plugins/cod/skills/cod/SKILL.md"],
      ]) {
        const bytes = await readFile(source, "utf8");
        assert.equal(changed.get(file), bytes);
        assert.equal(
          manifest.hashes[file],
          createHash("sha256").update(bytes).digest("hex"),
        );
      }
      assert.match(manifest.stopCommand, / messenger-stop-v1$/);
      assert.match(changed.get("hooks.json"), / messenger-stop-v1/);
      assert.deepEqual(await readdir(codexProfile), []);
      assert.deepEqual((await readFile(commands, "utf8")).trim().split("\n"), [
        "--user show --property=Version --value",
        "--user show --property=Version --value",
        "--user show --property=FragmentPath --value cod-workspace-host.service",
        "--user show --property=Version --value",
        "--user show --property=FragmentPath --value cod-workspace-host.service",
        "--user daemon-reload",
        "--user show --property=FragmentPath --value cod-workspace-host.service",
        "--user enable --now cod-workspace-host.service",
        "--user show --property=Version --value",
        "--user show --property=FragmentPath --value cod-workspace-host.service",
        "--user daemon-reload",
        "--user show --property=FragmentPath --value cod-workspace-host.service",
        "--user enable --now cod-workspace-host.service",
      ]);
    } finally {
      const pid = Number(await readFile(activePid, "utf8").catch(() => ""));
      if (pid > 1) {
        try {
          process.kill(pid, "SIGTERM");
        } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
        for (let attempt = 0; attempt < 40; attempt++) {
          if (!(await stat(socketPath).catch(() => undefined))) break;
          await delay(25);
        }
      }
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "Host activation waits for a slow exact endpoint and rejects a different running build",
  { skip: process.platform !== "linux", timeout: 25000 },
  async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "cod-activate-"));
    const profile = path.join(home, ".local/state/cod-host");
    const socketPath = path.join(profile, "cod.sock");
    const unit = path.join(
      home,
      ".config/systemd/user/cod-workspace-host.service",
    );
    const restart = path.join(home, "restart");
    const shim = path.join(home, "shim");
    const { build } = JSON.parse(
      await readFile("dist/build-info.json", "utf8"),
    );
    const prior = "0".repeat(64);
    let firstProbe;
    let reportExactBuild = true;
    const server = createServer((connection) => {
      createInterface({ input: connection }).once("line", async (line) => {
        const { op } = JSON.parse(line);
        const restarted = await stat(restart).catch(() => undefined);
        if (restarted) firstProbe ??= performance.now();
        const ready =
          restarted &&
          reportExactBuild &&
          performance.now() - firstProbe > 3_000;
        const result =
          op === "state"
            ? { conversations: [], terminals: [] }
            : { socketPath, build: ready ? build.sourceHash : prior };
        connection.end(JSON.stringify({ ok: true, result }) + "\n");
      });
    });
    try {
      await mkdir(profile, { recursive: true, mode: 0o700 });
      await mkdir(path.dirname(unit), { recursive: true });
      await mkdir(shim);
      await writeFile(
        unit,
        '[Service]\nExecStart="%h/.local/bin/cod-workspace-host" serve\n',
      );
      await writeFile(
        path.join(shim, "systemctl"),
        `#!/bin/sh
set -eu
case "$*" in
"--user show --property=FragmentPath --value cod-workspace-host.service")
  printf '%s\\n' "$HOME/.config/systemd/user/cod-workspace-host.service" ;;
"--user restart cod-workspace-host.service") printf 'restart\\n' >> "$HOME/restart" ;;
*) exit 2 ;;
esac
`,
        { mode: 0o700 },
      );
      server.listen(socketPath);
      await once(server, "listening");
      await chmod(socketPath, 0o600);
      const activate = (expected = build.sourceHash) =>
        execute(
          process.execPath,
          [hostEntry, "--activate", profile, expected],
          {
            env: {
              ...process.env,
              HOME: home,
              PATH: shim + path.delimiter + process.env.PATH,
            },
            timeout: 16_000,
          },
        );

      await assert.rejects(activate(prior), /staged host build changed/);
      await assert.rejects(stat(restart), { code: "ENOENT" });
      assert.deepEqual(JSON.parse((await activate()).stdout), {
        state: "current",
        build: build.sourceHash,
      });
      assert.equal(await readFile(restart, "utf8"), "restart\n");

      reportExactBuild = false;
      await assert.rejects(
        activate(),
        /staged host build did not become active/,
      );
      assert.equal(await readFile(restart, "utf8"), "restart\nrestart\n");
    } finally {
      if (server.listening)
        await new Promise((resolve) => server.close(resolve));
      await rm(home, { recursive: true, force: true });
    }
  },
);

test(
  "Linux workspace host retains files, layout and a native PTY across independent CLI clients and a slow desktop",
  { skip: process.platform !== "linux", timeout: 20000 },
  async () => {
    const fixture = await mkdtemp(path.join(os.tmpdir(), "cod-host-"));
    const profile = path.join(fixture, "profile");
    const socketPath = path.join(profile, "cod.sock");
    const repository = path.join(fixture, "fixture");
    const file = path.join(repository, "spec.md");
    const inputrc = path.join(fixture, "inputrc");
    // The fixture uses a real shell, including systems where /bin/sh is bash.
    await writeFile(inputrc, "set enable-bracketed-paste off\n");
    const endpoint = () =>
      execute(process.execPath, [hostEntry, "--endpoint", profile], {
        timeout: 3000,
      });
    await assert.rejects(endpoint(), /No ready Linux workspace host/);
    await assert.rejects(stat(profile), { code: "ENOENT" });
    await mkdir(repository);
    await writeFile(file, "# Invented document\n");
    const git = (...args) => execute("git", ["-C", repository, ...args]);
    await git("init", "-q");
    await git("add", ".");
    await git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Invented starting document",
    );
    const host = spawn(process.execPath, [hostEntry, profile], {
      env: {
        ...process.env,
        COD_CLAUDE_EXECUTABLE: path.join(fixture, "not-installed"),
        COD_TERMINAL_SHELL: "/bin/sh",
        COD_TERMINAL_ARGS: '["-i"]',
        INPUTRC: inputrc,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(host, "exit");
    let errors = "";
    host.stderr.setEncoding("utf8").on("data", (chunk) => {
      errors += chunk;
    });
    const cli = async (...args) => {
      const result = await execute(process.execPath, [cliEntry, ...args], {
        env: { ...process.env, COD_SOCKET_PATH: socketPath },
        timeout: 3000,
      });
      return JSON.parse(result.stdout);
    };
    try {
      let capability;
      for (let attempt = 0; attempt < 50 && !capability; attempt++) {
        if (host.exitCode !== null) break;
        try {
          capability = await cli("capabilities");
        } catch {
          await delay(30);
        }
      }
      assert(capability, "Host did not start: " + errors);
      assert(capability.operations.includes("file.read"));
      assert(capability.operations.includes("browser.open"));
      assert(capability.operations.includes("browser.inspect"));
      assert(!capability.operations.includes("browser.history"));
      assert(!capability.operations.includes("conversation.transfer"));
      await assert.rejects(
        cli(
          "conversation",
          "transfer",
          "--id",
          "invented",
          "--workspace",
          "other",
          "--cwd",
          "/example",
        ),
        /Run conversation transfer on the desktop/,
      );
      assert.deepEqual(capability.providers.claude, {
        available: true,
        nativeResume: true,
        permissions: true,
        cancel: true,
        images: true,
        modelSelection: true,
        toolResults: false,
      });
      assert.equal(capability.providers.codex.toolResults, true);
      assert.equal(capability.providers.kimi.toolResults, false);
      assert.equal((await stat(profile)).mode & 0o777, 0o700);
      assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
      const build = JSON.parse(await readFile("dist/build-info.json", "utf8"));
      assert.deepEqual(JSON.parse((await endpoint()).stdout), {
        socketPath,
        build: build.build.sourceHash,
      });
      await chmod(socketPath, 0o666);
      await assert.rejects(endpoint(), /workspace host socket is not private/);
      await chmod(socketPath, 0o600);
      const otherProfile = path.join(fixture, "other");
      await mkdir(otherProfile, { mode: 0o700 });
      await symlink(socketPath, path.join(otherProfile, "cod.sock"));
      await assert.rejects(
        execute(process.execPath, [hostEntry, "--endpoint", otherProfile]),
        /workspace host socket is not private/,
      );

      await assert.rejects(
        execute(process.execPath, [hostEntry, profile], { timeout: 2000 }),
        /already controls this socket/,
      );
      const workspace = (await cli("state")).workspaces[0].id;
      await cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        repository,
      );
      const { paneId } = await cli(
        "file",
        "open",
        "--workspace",
        workspace,
        "--path",
        file,
      );
      await cli(
        "file",
        "save",
        "--workspace",
        workspace,
        "--pane-id",
        paneId,
        "--content",
        "# Edited document\n",
        "--expected-content",
        "# Invented document\n",
      );
      assert.equal(await readFile(file, "utf8"), "# Edited document\n");
      assert.match(
        (await git("diff", "--", "spec.md")).stdout,
        /\+# Edited document/,
      );
      await cli(
        "pane",
        "pin",
        "--workspace",
        workspace,
        "--id",
        paneId,
        "--pinned",
        "true",
      );
      const left = (await cli("state")).workspaces[0].activeGroupId;
      const { groupId } = await cli(
        "group",
        "ensure",
        "--workspace",
        workspace,
        "--side",
        "right",
      );
      assert.notEqual(groupId, left);
      const terminal = await cli(
        "terminal",
        "open",
        "--workspace",
        workspace,
        "--group",
        groupId,
        "--cwd",
        repository,
      );
      const processInfo = await cli("terminal", "inspect", "--id", terminal.id);
      assert(processInfo.pid > 0);
      await cli(
        "terminal",
        "write",
        "--id",
        terminal.id,
        "--data",
        "sleep 0.2; printf '%s\\n' INVENTED_HOST_OUTPUT; : > terminal-finished\n",
      );
      // Wait for the Linux terminal to finish while no CLI client is attached.
      const finished = path.join(repository, "terminal-finished");
      for (let attempt = 0; attempt < 50; attempt++) {
        if (await stat(finished).catch(() => false)) break;
        await delay(40);
      }
      await stat(finished);
      const observed = await cli("terminal", "inspect", "--id", terminal.id);
      assert.equal(observed.pid, processInfo.pid);
      assert.match(observed.output, /\nINVENTED_HOST_OUTPUT\r?\n/);

      const watch = connect({
        path: socketPath,
        signal: AbortSignal.timeout(4000),
      });
      const lines = createInterface({ input: watch });
      const frames = lines[Symbol.asyncIterator]();
      const nextFrame = async () => JSON.parse((await frames.next()).value);
      try {
        watch.write(JSON.stringify({ op: "workspace.watch" }) + "\n");
        const initial = await nextFrame();
        assert.equal(initial.type, "state");
        const initialTerminal = initial.value.terminals.find(
          (item) => item.id === terminal.id,
        );
        const initialOutputChars = initialTerminal.output.length;

        await cli(
          "terminal",
          "write",
          "--id",
          terminal.id,
          "--data",
          "printf '%16384s\\n' x; sleep 0.2; printf '%16384s\\n' x; sleep 0.2; printf 'INVENTED_%s\\n' 'WATCH_END'\n",
        );
        const dataTriggeredOutputChars = [];
        let output = "";
        let sequence = initialTerminal.sequence;
        while (!output.includes("INVENTED_WATCH_END")) {
          const frame = await nextFrame();
          if (frame.type === "state") {
            dataTriggeredOutputChars.push(
              frame.value.terminals.find((item) => item.id === terminal.id)
                .output.length,
            );
          } else if (
            frame.type === "terminal" &&
            frame.value.terminalId === terminal.id &&
            frame.value.type === "data"
          ) {
            assert.equal(frame.value.sequence, sequence + 1);
            sequence = frame.value.sequence;
            output += frame.value.data;
          }
        }
        assert.deepEqual(
          { initialOutputChars, dataTriggeredOutputChars },
          { initialOutputChars: 0, dataTriggeredOutputChars: [] },
        );
        assert(output.length > 32768);
        await cli(
          "terminal",
          "resize",
          "--id",
          terminal.id,
          "--cols",
          "117",
          "--rows",
          "24",
        );
        for (;;) {
          const frame = await nextFrame();
          if (frame.type !== "state") continue;
          const resized = frame.value.terminals.find(
            (item) => item.id === terminal.id,
          );
          assert.equal(resized.output, "");
          if (resized.cols === 117) break;
        }
      } finally {
        lines.close();
        watch.destroy();
      }

      const fullState = await cli("state");
      assert.match(
        fullState.terminals.find((item) => item.id === terminal.id).output,
        /INVENTED_WATCH_END/,
      );
      const current = fullState.workspaces[0];
      assert.equal(current.groupLayout.type, "split");
      assert.equal(current.activeGroupId, groupId);
      assert(
        current.groups
          .find((group) => group.id === left)
          .paneIds.includes(paneId),
      );
      assert(
        current.groups
          .find((group) => group.id === groupId)
          .paneIds.includes(terminal.paneId),
      );
      assert.equal(
        current.panes.find((pane) => pane.id === paneId).pinned,
        true,
      );
      const saved = readWorkspaceState(profile);
      assert.deepEqual(saved.workspaces[0].groups, current.groups);

      const request = async (operation) => {
        const socket = connect(socketPath);
        socket.setEncoding("utf8");
        socket.write(JSON.stringify(operation) + "\n");
        let reply = "";
        for await (const chunk of socket) reply += chunk;
        return JSON.parse(reply);
      };
      const response = await request({
        op: "review.detail",
        id: "fixture",
        trustedUi: true,
      });
      assert.equal(response.ok, false);
      assert.match(response.error, /trusted desktop UI/);

      // Make each snapshot >1.3 MB, then exceed the 32 MiB queue limit
      // while one desktop is stopped and the other keeps reading.
      const { paneId: draft } = await cli(
        "conversation",
        "draft",
        "--workspace",
        workspace,
      );
      const save = await request({
        op: "conversation.composer",
        workspace,
        paneId: draft,
        text: "ab\n".repeat(330_000),
      });
      assert(save.ok, save.error);
      const subscribe = (stateDelta = false) => {
        const socket = connect({
          path: socketPath,
          signal: AbortSignal.timeout(10_000),
        });
        socket.write(
          JSON.stringify({ op: "workspace.watch", stateDelta }) + "\n",
        );
        return socket;
      };
      const readWatch = (socket) => {
        const frames = createInterface({ input: socket })[
          Symbol.asyncIterator
        ]();
        const sequences = [];
        let snapshot;
        return {
          sequences,
          async nextName() {
            for (;;) {
              const { value } = await frames.next();
              assert(value, "watch closed before the latest state arrived");
              const frame = JSON.parse(value);
              if (frame.type === "state" || frame.type === "state-delta") {
                if (snapshot?.revision) {
                  assert.equal(frame.type, "state-delta");
                  assert(value.length < 1024);
                }
                snapshot =
                  frame.type === "state"
                    ? frame
                    : restoreSnapshot(snapshot, frame, 32 * 1024 * 1024);
                return snapshot.value.workspaces[0].name;
              }
              if (frame.type === "terminal" && frame.value.type === "data")
                sequences.push(frame.value.sequence);
            }
          },
        };
      };
      const fast = subscribe(),
        slow = subscribe(true);
      try {
        const live = readWatch(fast);
        await Promise.all([once(slow, "readable"), live.nextName()]);
        const rename = async (name) => {
          const result = await request({
            op: "workspace.rename",
            id: workspace,
            name,
          });
          assert(result.ok, result.error);
          while ((await live.nextName()) !== name) {
            // Terminal writes can also trigger a snapshot before the rename.
          }
        };
        for (let i = 0; i < 30; i++) {
          if (i === 5 || i === 15)
            await cli(
              "terminal",
              "write",
              "--id",
              terminal.id,
              "--data",
              "echo STREAM_" + i + "\n",
            );
          await rename("Revision " + i);
        }
        const delayed = readWatch(slow);
        assert.equal(await delayed.nextName(), current.name);
        assert.equal(await delayed.nextName(), "Revision 29");
        assert(live.sequences.length >= 2);
        assert.deepEqual(delayed.sequences, live.sequences);
        await rename("After recovery");
        assert.equal(await delayed.nextName(), "After recovery");
      } finally {
        fast.destroy();
        slow.destroy();
      }
    } finally {
      if (host.exitCode === null) host.kill("SIGTERM");
      await exited;
      await rm(fixture, { recursive: true, force: true });
    }
  },
);
