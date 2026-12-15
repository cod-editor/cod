const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");

const thread = "10000000-0000-4000-8000-000000000001";

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(tmpdir(), "queue-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const state = path.join(cwd, "artifacts/teamlead-queue");
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(path.join(state, "target-thread"), thread);
  fs.writeFileSync(
    path.join(state, "continuation.json"),
    JSON.stringify({
      paused: false,
      checkpoints: [
        {
          issue: 12,
          owner: "Iris",
          resume: { state: "ready", generation: "draft" },
        },
      ],
    }),
  );
  const run = (script, args, env, input) => {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd,
      env: { HOME: cwd, PATH: cwd, ...env },
      input: JSON.stringify(input),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  return { cwd, state, run };
}

test("seed from a different cwd uses PATH, records no delivery and requires no target", (t) => {
  const { cwd, state, run } = fixture(t);
  fs.unlinkSync(path.join(state, "target-thread"));
  fs.writeFileSync(
    path.join(cwd, "gh"),
    `#!/usr/bin/env node
if (process.env.COD_SOCKET_PATH) process.exit(1);
console.log(process.argv[2] === "project" ? '{"totalCount":0,"items":[]}' : '[]');
`,
    { mode: 0o700 },
  );
  const output = run(
    require.resolve("./run-silent.cjs"),
    ["--seed-only", state],
    { COD_SOCKET_PATH: "unused" },
  );
  assert.equal(JSON.parse(output).status, "quiet");
  const saved = JSON.parse(
    fs.readFileSync(path.join(state, "silent-scan-state.json"), "utf8"),
  );
  assert.deepEqual(saved.attempted, []);
  assert.equal(saved.lastDelivery, undefined);
});

test("the bound hook uses checkout state through a symlink or an explicit path", (t) => {
  const { cwd, state, run } = fixture(t);
  const source = path.join(
    cwd,
    ".agents/skills/teamlead/queue/stop-attention.cjs",
  );
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.copyFileSync(require.resolve("./stop-attention.cjs"), source);
  const hook = path.join(state, "stop-attention.cjs");
  fs.symlinkSync(source, hook);
  const env = { COD_CONVERSATION_ID: "fixture", COD_SOCKET_PATH: "unused" };
  const input = { hook_event_name: "Stop", session_id: thread };
  const marker = path.join(state, "stop-attention.json");
  assert.equal(run(hook, [], {}, input), "");
  assert.equal(fs.existsSync(marker), false);
  assert.deepEqual(JSON.parse(run(hook, [], env, input)), {});
  assert.equal(JSON.parse(fs.readFileSync(marker)).checkpoints[0].issue, 12);
  const other = "20000000-0000-4000-8000-000000000002";
  const interrupt = { ...input, hook_event_name: "Interrupt" };
  const explicit = (event) =>
    run(require.resolve("./stop-attention.cjs"), [state], env, event);
  explicit({ ...interrupt, session_id: other });
  assert.equal(JSON.parse(fs.readFileSync(marker)).checkpoints.length, 1);
  explicit(interrupt);
  assert.deepEqual(JSON.parse(fs.readFileSync(marker)).checkpoints, []);
});
