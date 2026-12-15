const assert = require("node:assert/strict");
const { writeFileSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { execute, signals } = require("./run-silent.cjs");

const interval = 4 * 60 * 60 * 1000;
const origin = Date.parse("2031-01-01T10:00:00Z");
const head = "a".repeat(40);
const labels = [{ name: "agent: Ada" }];
const repository = { name: "cod", owner: { login: "cod-editor" } };
function fixture(context) {
  const dir = mkdtempSync(path.join(tmpdir(), "invented-teamlead-scan-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = { paused: false, checkpoints: [{ issue: 10 }] };
  const issue = {
    number: 10,
    updatedAt: new Date(origin).toISOString(),
    labels,
  };
  const board = [
    {
      content: { type: "Issue", repository: "cod-editor/cod", number: 10 },
      status: "In Progress",
    },
  ];
  const checks = [
    "Fast checks",
    "Service tests",
    "Electron shard 1/3",
    "Electron shard 2/3",
    "Electron shard 3/3",
    "e2e",
  ].map((name) => ({
    name,
    workflowName: "Check",
    status: "COMPLETED",
    conclusion: "SUCCESS",
  }));
  const pulls = [
    {
      number: 11,
      headRefOid: head,
      closingIssuesReferences: [{ number: 10, repository }],
      statusCheckRollup: checks,
      isDraft: false,
    },
  ];
  checks.at(-1).status = "IN_PROGRESS";
  const savePlan = () =>
    writeFileSync(path.join(dir, "continuation.json"), JSON.stringify(plan));
  savePlan();
  const readBoard = (now, local) => signals(now, local, board, [issue], pulls);
  let scans = 0,
    ready = true;
  const sent = [];
  const run = (now, overrides) =>
    execute({
      dir,
      now,
      readBoard: (...args) => {
        scans++;
        return readBoard(...args);
      },
      ready: async () => ready,
      send: async (event) => (sent.push(event), true),
      ...overrides,
    });
  return {
    dir,
    plan,
    board,
    pulls,
    checks,
    savePlan,
    sent,
    run,
    scans: () => scans,
    busy: (value) => {
      ready = !value;
    },
    state: () =>
      JSON.parse(
        readFileSync(path.join(dir, "silent-scan-state.json"), "utf8"),
      ),
  };
}

test("seed, idle cadence, real Check transition, busy deferral and exact once", async (context) => {
  const f = fixture(context);
  assert.equal(await f.run(origin, { seedOnly: true }), "quiet");
  assert.equal(await f.run(origin + 1000), "quiet");
  assert.equal(f.scans(), 1);
  assert.equal(await f.run(origin + interval), "quiet");
  assert.deepEqual(f.sent, []);
  f.checks.at(-1).status = "COMPLETED";
  f.busy(true);
  assert.equal(await f.run(origin + interval * 2), "target-unavailable");
  assert.equal(f.state().pending.length, 1);
  assert.deepEqual(f.sent, []);
  f.busy(false);
  assert.equal(await f.run(origin + interval * 2 + 1000), "accepted");
  assert.deepEqual(f.sent[0].signals, [
    {
      type: "check-finished",
      pull: 11,
      head,
      status: "passed",
      failed: [],
      issues: [10],
    },
  ]);
  assert.equal(f.sent[0].type, "teamlead.scheduler.v1");
  assert.match(f.sent[0].id, /^[0-9a-f]{64}$/);
  assert.equal(await f.run(origin + interval * 2 + 2000), "quiet");
  assert.equal(await f.run(origin + interval * 3), "quiet");
  assert.equal(f.sent.length, 1);
});

test("explicit pause prevents wake and unknown handoff never replays", async (context) => {
  const f = fixture(context);
  assert.equal(await f.run(origin), "quiet");
  f.checks.at(-1).status = "COMPLETED";
  f.plan.checkpoints[0].paused = true;
  f.savePlan();
  assert.equal(await f.run(origin + interval), "quiet");
  f.plan.checkpoints[0].paused = false;
  f.savePlan();
  assert.equal(
    await f.run(origin + interval * 2, { send: async () => false }),
    "unconfirmed",
  );
  assert.equal(f.state().attempted.length, 1);
  assert.equal(await f.run(origin + interval * 2 + 1500), "quiet");
  f.checks.at(-1).status = "IN_PROGRESS";
  assert.equal(await f.run(origin + interval * 3), "quiet");
  f.checks.at(-1).status = "COMPLETED";
  assert.equal(await f.run(origin + interval * 4), "quiet");
  assert.deepEqual(f.sent, []);
});

test("stale active issue with no linked PR is a one-shot signal after the initial scan", async (context) => {
  const f = fixture(context);
  f.pulls.pop();
  assert.equal(await f.run(origin), "quiet");
  assert.equal(await f.run(origin + interval), "accepted");
  assert.equal(f.sent[0].signals[0].type, "stale-active-issue");
  assert.equal(f.sent[0].signals[0].issue, 10);
  assert.equal(await f.run(origin + interval * 2), "quiet");
});

test("an initial fully actionable snapshot seeds without any message", async (context) => {
  const f = fixture(context);
  f.checks.at(-1).status = "COMPLETED";
  assert.equal(await f.run(origin), "quiet");
  assert.equal(await f.run(origin + interval), "quiet");
  assert.deepEqual(f.sent, []);
});
