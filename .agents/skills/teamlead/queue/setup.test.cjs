const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { test } = require("node:test");

test(
  "Linux setup targets only the bound checkout and removes only its own timer",
  { skip: process.platform !== "linux" },
  (t) => {
    const home = fs.mkdtempSync(path.join(tmpdir(), "cod-timer-"));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const root = path.join(home, "checkout $100% ready");
    const state = path.join(root, "artifacts/teamlead-queue");
    const queue = path.join(root, ".agents/skills/teamlead/queue");
    const cli = path.join(
      home,
      ".local/lib/cod-workspace-host/current/cli.cjs",
    );
    const units = path.join(home, ".config/systemd/user");
    const timer = path.join(units, "cod-teamlead-queue.timer");
    const service = path.join(units, "cod-teamlead-queue.service");
    const setup = path.join(queue, "setup.cjs");
    const uuid = "11111111-2222-3333-4444-555555555555";
    for (const dir of [state, queue, path.dirname(cli), units])
      fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(require.resolve("./setup.cjs"), setup);
    fs.writeFileSync(cli, "");
    fs.writeFileSync(path.join(queue, "monitor.cjs"), "");
    fs.writeFileSync(path.join(state, "target-thread"), uuid);
    fs.writeFileSync(
      path.join(state, "continuation.json"),
      '{"paused":false,"checkpoints":[]}',
    );
    const calls = path.join(home, "calls");
    fs.writeFileSync(
      path.join(home, "systemctl"),
      '#!/bin/sh\necho "$@" >> "$HOME/calls"\n',
      { mode: 0o700 },
    );
    const run = (action) =>
      execFileSync(process.execPath, [setup, action], {
        env: { HOME: home, PATH: home, GH_TOKEN: "invented-secret" },
        stdio: "pipe",
      });
    assert.throws(() => run("install"), /target-conversation/);
    assert.deepEqual(fs.readdirSync(units), []);
    fs.writeFileSync(path.join(state, "target-conversation"), uuid);
    run("install");
    run("install");
    const original = fs.readFileSync(service, "utf8");
    assert.ok(original.includes("COD_CLI_PATH=" + cli));
    assert.ok(
      original.includes(
        "COD_SOCKET_PATH=" + path.join(home, ".local/state/cod-host/cod.sock"),
      ),
    );
    assert.ok(original.includes("checkout $100%% ready"));
    assert.doesNotMatch(original, /invented-secret|11111111/);
    const schedule = fs.readFileSync(timer, "utf8");
    assert.match(schedule, /OnCalendar=\*-\*-\* \*:00\/5:00/);
    assert.match(schedule, /Persistent=true/);
    assert.match(schedule, /WantedBy=timers.target/);
    fs.writeFileSync(service, "custom");
    for (const action of ["install", "remove"])
      assert.throws(() => run(action), /modified unit/);
    assert.equal(fs.readFileSync(service, "utf8"), "custom");
    fs.writeFileSync(service, original);
    run("remove");
    run("remove");
    assert.deepEqual(fs.readdirSync(units), []);
    assert.equal(
      fs.readFileSync(path.join(state, "target-thread"), "utf8"),
      uuid,
    );
    const commands = fs
      .readFileSync(calls, "utf8")
      .trim()
      .split("\n")
      .filter((c) => !c.includes(" show "));
    assert.deepEqual(commands, [
      ...Array(2)
        .fill([
          "--user daemon-reload",
          "--user enable --now cod-teamlead-queue.timer",
        ])
        .flat(),
      "--user disable --now cod-teamlead-queue.timer",
      "--user stop cod-teamlead-queue.service",
      "--user daemon-reload",
    ]);
  },
);
