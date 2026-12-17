import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppState } from "../../src/types.ts";
import {
  restoreSnapshot,
  WatchSnapshots,
  type StateDelta,
} from "../../src/remote-workspace/watch.ts";

const limit = 1024 * 1024;
function fixture() {
  const value = {
    workspaces: [{ name: "Task", panes: [{ id: "chat", drafts: ["draft"] }] }],
    history: "🪴".repeat(8192),
  };
  const encoder = new WatchSnapshots();
  const encode = (periodic = true) =>
    encoder.encode(
      {
        type: "state",
        value: value as unknown as AppState,
        ...(!periodic && { focusBrowser: "browser" }),
      },
      periodic,
      limit,
    );
  return { value, encode, encoder };
}

test("Periodic watch changes keep exact wire state without mutating earlier frames or replaying focus", () => {
  const { value, encode, encoder } = fixture();
  const first = encode(false);
  assert.equal(first.patch, undefined);
  let snapshot = JSON.parse(first.full.toString());
  assert.equal(snapshot.focusBrowser, "browser");
  const check = () => {
    const earlier = JSON.stringify(snapshot);
    const next = encode();
    assert.ok(next.patch);
    assert.ok(next.patch.length < next.full.length / 50);
    const restored = restoreSnapshot(
      snapshot,
      JSON.parse(next.patch.toString()),
      limit,
    );
    assert.equal(JSON.stringify(snapshot), earlier);
    assert.deepEqual(restored, JSON.parse(next.full.toString()));
    snapshot = restored;
  };
  check();
  value.workspaces[0].name = "Edited 😀";
  check();
  value.workspaces[0].panes[0].drafts.push("again");
  check();
  value.workspaces[0].panes.pop();
  check();
  Object.assign(value.workspaces[0], { optional: null, absent: undefined });
  check();
  value.history = "smaller";
  value.workspaces.length = 0;
  assert.equal(encode().patch, undefined);
  encoder.reset();
  assert.equal(encode().patch, undefined);
});

test("Missing revisions, invented fields and oversized watch results require a fresh state", () => {
  const { encode } = fixture();
  const snapshot = JSON.parse(encode().full.toString());
  const delta: StateDelta = JSON.parse(encode().patch!.toString());
  assert.throws(() => restoreSnapshot(undefined, delta, limit));
  assert.throws(() => restoreSnapshot(snapshot, { ...delta, base: 0 }, limit));
  assert.throws(() =>
    restoreSnapshot(snapshot, { ...delta, revision: delta.base }, limit),
  );
  assert.throws(() => restoreSnapshot(snapshot, delta, 128));
  for (const changes of [
    { workspaces: { length: [1] } },
    { workspaces: { 9: [null] } },
    JSON.parse('{"__proto__":[{}]}'),
    [1, 2],
    null,
  ]) {
    assert.throws(() =>
      restoreSnapshot(snapshot, { ...delta, changes }, limit),
    );
  }
});
