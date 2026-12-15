const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { execute, signals } = require("./run-silent.cjs");

const hour = 60 * 60 * 1000;
const repository = "cod-editor/cod";
const board = [
  { status: "In Progress", content: { type: "Issue", repository, number: 10 } },
  { status: "Todo", content: { type: "Issue", repository, number: 11 } },
];
const issues = (owners) => [
  { number: 10, labels: owners.map((name) => ({ name: `agent: ${name}` })) },
  { number: 11, labels: [] },
];
const conflict = [{ type: "active-owner-conflict", issue: 10 }];
const todo = { type: "idle-with-todo", issue: 11 };
const local = { paused: false, checkpoints: [] };

test("active work requires exactly one recognized owner even with a Todo card", () => {
  assert.deepEqual(signals(0, local, board, issues([]), []), [
    ...conflict,
    todo,
  ]);
  assert.deepEqual(signals(0, local, board, issues(["Mira", "Leo"]), []), [
    ...conflict,
    todo,
  ]);
  assert.deepEqual(signals(0, local, board, issues(["Iris", "Unknown"]), []), [
    todo,
  ]);
  assert.deepEqual(
    signals(
      0,
      {
        ...local,
        checkpoints: [{ issue: 10, paused: true }],
      },
      board,
      issues([]),
      [],
    ),
    [todo],
  );
});

test("one event per continuous conflict, with a board re-read before sending", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "cod-owner-scan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, "continuation.json"), JSON.stringify(local));
  const sent = [];
  let now = 0;
  const scan = async (initial, current = initial) => {
    const readings = [initial, current];
    const result = await execute({
      dir,
      now,
      ready: async () => true,
      readBoard: (stamp, checkpoint) =>
        signals(stamp, checkpoint, board, issues(readings.shift()), []),
      send: async ({ signals }) => {
        sent.push(signals);
        return true;
      },
    });
    now += 4 * hour;
    return result;
  };
  assert.equal(await scan([]), "accepted");
  assert.equal(await scan(["Mira", "Leo"]), "quiet");
  assert.equal(await scan(["Mira"]), "quiet");
  assert.equal(await scan([], ["Mira"]), "quiet");
  assert.equal(await scan([]), "accepted");
  assert.deepEqual(sent, [conflict, conflict]);
});

test("release-note checks can finish with just the protected aggregate", () => {
  const pull = {
    number: 12,
    headRefOid: "a".repeat(40),
    isDraft: false,
    closingIssuesReferences: [
      {
        number: 10,
        repository: { owner: { login: "cod-editor" }, name: "cod" },
      },
    ],
    statusCheckRollup: [
      {
        name: "e2e",
        workflowName: "Check",
        status: "COMPLETED",
        conclusion: "SUCCESS",
      },
    ],
  };
  assert.deepEqual(signals(0, local, board, issues(["Mira"]), [pull]), [
    todo,
    {
      type: "check-finished",
      pull: 12,
      head: pull.headRefOid,
      status: "passed",
      failed: [],
      issues: [10],
    },
  ]);
});
