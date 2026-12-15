"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { recordStop } = require("./stop-attention.cjs");
const { execute, signals } = require("./run-silent.cjs");

const now = Date.parse("2026-01-03T00:00:00Z");
const native = "10000000-0000-4000-8000-000000000001";
const input = { hook_event_name: "Stop", session_id: native };
const candidate = {
  issue: 41,
  owner: "Ada",
  resume: { state: "ready", generation: "next-41" },
};

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "teamlead-stop-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const checkpoint = (entries, paused = false) =>
    fs.writeFileSync(
      path.join(dir, "continuation.json"),
      JSON.stringify({ paused, checkpoints: entries }),
    );
  checkpoint([candidate]);
  fs.writeFileSync(path.join(dir, "target-thread"), native);
  fs.writeFileSync(
    path.join(dir, "silent-scan-state.json"),
    JSON.stringify({
      version: 1,
      scannedAt: now,
      observed: [],
      pending: [],
      attempted: [],
    }),
  );
  const sends = [];
  const checks = [];
  const run = (options = {}) =>
    execute({
      dir,
      now,
      targetThread: native,
      readBoard: () => {
        throw new Error("this fixture must not scan the full board");
      },
      ready: async () => true,
      confirmAttention: (signal) => {
        checks.push(signal.issue);
        return true;
      },
      send: async (event) => {
        sends.push(event);
        return true;
      },
      ...options,
    });
  return { dir, checkpoint, sends, checks, run };
}

test("a stopped bound chat wakes once for a ready issue even between board scans", async (t) => {
  const { dir, sends, checks, run } = fixture(t);
  assert.equal(recordStop(dir, { ...input, session_id: "other" }), false);
  assert.equal(await run(), "quiet");
  assert.equal(recordStop(dir, input), true);
  assert.equal(await run({ ready: async () => false }), "target-unavailable");
  assert.deepEqual(checks, []);
  assert.equal(await run(), "accepted");
  assert.equal(sends.length, 1);
  assert.deepEqual(sends[0].signals, [
    {
      type: "unclaimed-next-step",
      issue: 41,
      owner: "Ada",
      generation: "next-41",
    },
  ]);
  assert.equal(recordStop(dir, input), false);
  assert.equal(await run(), "quiet");
  assert.deepEqual(checks, [41]);
});

test("in-progress work and check waits stay quiet until their recorded check time", async (t) => {
  const { dir, checkpoint, sends, run } = fixture(t);
  const checkAt = new Date(now + 60_000).toISOString();
  checkpoint([
    {
      ...candidate,
      resume: { generation: "agent-41", state: "working", checkAt },
    },
    {
      issue: 42,
      owner: "Mira",
      resume: { generation: "ci-42", state: "waiting", checkAt },
    },
  ]);
  assert.equal(recordStop(dir, input), true);
  assert.equal(await run(), "quiet");
  assert.equal(await run({ now: now + 60_000 }), "accepted");
  assert.deepEqual(
    sends[0].signals.map(({ type }) => type),
    ["work-check-due", "work-check-due"],
  );
});

test("pause, updated handoff, or board status can retire an old signal", async (t) => {
  const { dir, checkpoint, sends, run } = fixture(t);
  recordStop(dir, input);
  checkpoint([candidate], true);
  assert.equal(await run(), "paused");
  checkpoint([{ ...candidate, paused: true }]);
  assert.equal(await run(), "quiet");
  checkpoint([
    { ...candidate, resume: { ...candidate.resume, generation: "new-41" } },
  ]);
  assert.equal(await run(), "quiet");
  checkpoint([candidate]);
  assert.equal(await run({ confirmAttention: () => false }), "quiet");
  assert.equal(await run(), "quiet");
  assert.deepEqual(sends, []);
});

test("an ambiguous admission is claimed once", async (t) => {
  const { dir, sends, run } = fixture(t);
  recordStop(dir, input);
  assert.equal(
    await run({
      send: async (event) => {
        sends.push(event);
        return false;
      },
    }),
    "unconfirmed",
  );
  assert.equal(await run(), "quiet");
  assert.equal(sends.length, 1);
});

test("the ordinary board scan does not send a second stale signal for a marked step", async (t) => {
  const { dir, sends, run } = fixture(t);
  recordStop(dir, input);
  assert.equal(await run(), "accepted");
  assert.equal(
    await run({
      now: now + 4 * 60 * 60 * 1000,
      readBoard: () => [
        { type: "stale-active-issue", issue: 41, owner: "Ada" },
      ],
    }),
    "quiet",
  );
  assert.equal(sends.length, 1);
});

test("interrupt retires a previously marked checkpoint for the same thread", async (t) => {
  const { dir, sends, run } = fixture(t);
  recordStop(dir, input);
  assert.equal(
    recordStop(dir, { ...input, hook_event_name: "Interrupt" }),
    true,
  );
  assert.equal(await run(), "quiet");
  assert.deepEqual(sends, []);
});

const interval = 4 * 60 * 60 * 1000;
const item = (number, status) => ({
  content: { number, repository: "cod-editor/cod", type: "Issue" },
  status,
});
const todo = { type: "idle-with-todo", issue: 41 };

test("Todo beside active work waits for a ready target and signals once per stay", async (t) => {
  const { checkpoint, sends, run } = fixture(t);
  checkpoint([{ issue: 42, paused: true }]);
  const board = [
    item(41, "Todo"),
    item(41, "Todo"),
    item(42, "Todo"),
    item(43, "Todo"),
  ];
  const open = [
    { number: 41 },
    { number: 42 },
    { number: 44, labels: [{ name: "agent: Ada" }] },
  ];
  const readBoard = (at, local) => signals(at, local, board, open, []);
  const scan = (n, options) =>
    run({ now: now + n * interval, readBoard, ...options });
  assert.equal(
    await scan(1, { ready: async () => false }),
    "target-unavailable",
  );
  board.push(item(44, "In Progress"));
  assert.equal(await scan(1), "accepted");
  assert.equal(await scan(2), "quiet");
  board.splice(0, 2);
  assert.equal(await scan(3), "quiet");
  board.push(item(41, "Todo"));
  assert.equal(await scan(4), "accepted");
  assert.deepEqual(
    sends.map((event) => event.signals),
    [[todo], [todo]],
  );
});

test("recheck retires stale Todo and an uncertain dispatch never repeats while present", async (t) => {
  const { run, sends } = fixture(t);
  const open = [{ number: 41 }];
  const readBoard = (at, local) =>
    signals(at, local, [item(41, "Todo")], open, []);
  const scan = (n, options) =>
    run({ now: now + n * interval, readBoard, ...options });
  assert.equal(
    await scan(1, {
      ready: async () => {
        open.pop();
        return true;
      },
    }),
    "quiet",
  );
  assert.deepEqual(sends, []);
  open.push({ number: 41 });
  assert.equal(await scan(2, { send: async () => false }), "unconfirmed");
  assert.equal(await scan(3), "quiet");
  assert.deepEqual(sends, []);
});

test("pause after the scan prevents dispatch until the next unpaused scan", async (t) => {
  const { run, sends, checkpoint } = fixture(t);
  const readBoard = (at, local) =>
    signals(at, local, [item(41, "Todo")], [{ number: 41 }], []);
  assert.equal(
    await run({
      now: now + interval,
      readBoard,
      ready: async () => {
        checkpoint([{ issue: 41, paused: true }]);
        return true;
      },
    }),
    "quiet",
  );
  assert.deepEqual(sends, []);
  checkpoint([]);
  assert.equal(await run({ now: now + 2 * interval, readBoard }), "accepted");
  assert.deepEqual(sends[0].signals, [todo]);
});
