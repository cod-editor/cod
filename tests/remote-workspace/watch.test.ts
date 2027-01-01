import assert from "node:assert/strict";
import { test } from "node:test";
import type { AppState } from "../../src/types.ts";
import {
  chatBase,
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

test("Returning to a chat patches its previous visible revision without exposing hidden history", () => {
  const workspace = {
    id: "task",
    activePaneId: "chat",
    panes: [
      { id: "chat", kind: "conversation" },
      { id: "page", kind: "browser" },
    ],
  };
  const messages = ["Invented response ".repeat(150)];
  const posts = [{ text: "Invented post ".repeat(200) }];
  const encoder = new WatchSnapshots();
  function encode(chatDelta = true) {
    return encoder.encode(
      {
        type: "state",
        value: {
          activeWorkspaceId: workspace.id,
          workspaces: [workspace],
          conversations: [
            {
              workspaceId: workspace.id,
              paneId: "chat",
              id: "a",
              tools: [],
              messages: workspace.activePaneId === "chat" ? messages : [],
              messengerMessages:
                workspace.activePaneId === "chat" ? posts : undefined,
              status: "ready",
            },
          ],
        } as unknown as AppState,
      },
      true,
      limit,
      chatDelta,
      true,
    );
  }
  const first = JSON.parse(encode().full.toString());
  workspace.activePaneId = "page";
  const hidden = JSON.parse(encode().full.toString());
  assert.deepEqual(hidden.value.conversations[0].messages, []);
  assert.equal(hidden.value.conversations[0].messengerMessages, undefined);
  const recent = chatBase(hidden, chatBase(first));
  assert.equal(recent?.revision, first.revision);
  const later = JSON.parse(encode().full.toString());
  workspace.activePaneId = "chat";
  workspace.panes[1]!.id = "other";
  const next = encode();
  assert.ok(next.patch && next.patch.length < 1000);
  const delta = JSON.parse(next.patch.toString());
  assert.equal(delta.base, later.revision);
  assert.equal(delta.history.revision, first.revision);
  assert.throws(() => restoreSnapshot(hidden, delta, limit, recent));
  assert.throws(() => restoreSnapshot(later, delta, limit));
  assert.throws(() =>
    restoreSnapshot(
      later,
      { ...delta, history: { ...delta.history, messages: -1 } },
      limit,
      recent,
    ),
  );
  assert.deepEqual(
    restoreSnapshot(later, delta, limit, recent),
    JSON.parse(next.full.toString()),
  );

  workspace.activePaneId = "other";
  const away = JSON.parse(encode().full.toString());
  workspace.activePaneId = "chat";
  messages.push("Changed while hidden");
  posts.push({ text: "Posted while hidden" });
  const changed = encode();
  assert.ok(changed.patch && changed.patch.length < 1000);
  const updated = restoreSnapshot(
    away,
    JSON.parse(changed.patch.toString()),
    limit,
    chatBase(JSON.parse(next.full.toString())),
  );
  assert.deepEqual(updated, JSON.parse(changed.full.toString()));
  workspace.activePaneId = "other";
  encode();
  workspace.activePaneId = "chat";
  const legacy = encode(false);
  if (legacy.patch)
    assert.equal(JSON.parse(legacy.patch.toString()).history, undefined);
  encoder.reset();
  assert.equal(encode().patch, undefined);
});

test("Only opted-in watches reuse Messenger posts alongside long tool and message histories", () => {
  const long = "Invented history ".repeat(10000);
  const chat = {
    workspaceId: "task",
    paneId: "chat",
    id: "a",
    messages: [long],
    tools: [long],
    messengerMessages: [{ text: long }] as
      { text: string; answer?: string }[] | undefined,
  };
  const encoder = new WatchSnapshots();
  const encode = (allowVisibleHistory = false) =>
    encoder.encode(
      {
        type: "state",
        value: {
          activeWorkspaceId: "task",
          workspaces: [{ id: "task", activePaneId: "chat" }],
          conversations: [chat],
        } as unknown as AppState,
      },
      true,
      limit,
      true,
      allowVisibleHistory,
    );
  let previous = JSON.parse(encode().full.toString());
  function check(allowVisibleHistory = true) {
    const next = encode(allowVisibleHistory);
    assert.ok(next.patch);
    if (allowVisibleHistory) assert.ok(next.patch.length < 1000);
    const delta: StateDelta = JSON.parse(next.patch.toString());
    const base = chatBase(previous);
    if (!allowVisibleHistory) assert.equal(delta.history?.messenger, undefined);
    if (delta.history?.messenger)
      for (const messenger of [-1, 0.5, 999])
        assert.throws(() =>
          restoreSnapshot(
            previous,
            { ...delta, history: { ...delta.history!, messenger } },
            limit,
            base,
          ),
        );
    previous = restoreSnapshot(previous, delta, limit, base);
    assert.deepEqual(previous, JSON.parse(next.full.toString()));
  }
  chat.messengerMessages!.push({ text: "Old client" });
  check(false);
  chat.tools.push("New command");
  chat.messages.push("Follow-up");
  chat.messengerMessages!.push({ text: "Question" });
  check();
  chat.messengerMessages!.at(-1)!.answer = "Answer";
  check();
  chat.messengerMessages = [];
  check();
  chat.messengerMessages = undefined;
  check();
  chat.messengerMessages = [];
  check();
});

test("A visible split keeps incremental history when focus moves between chats and a browser", () => {
  const conversations = ["a", "b"].map((id) => ({
    workspaceId: "task",
    paneId: id,
    id,
    messages: [],
    tools: ["command ".repeat(20000)],
    messengerMessages: [{ text: "post ".repeat(10000) }],
  }));
  const workspace = {
    id: "task",
    activePaneId: "a",
    groups: [{ activePaneId: "a" }, { activePaneId: "b" }],
  };
  const encoder = new WatchSnapshots();
  const encode = () =>
    encoder.encode(
      {
        type: "state",
        value: {
          activeWorkspaceId: "task",
          workspaces: [workspace],
          conversations,
        } as unknown as AppState,
      },
      true,
      limit,
      true,
      true,
    );
  let snapshot = JSON.parse(encode().full.toString());
  let chat = chatBase(snapshot);
  for (const focus of ["a", "b", "browser", "a"]) {
    workspace.activePaneId = focus;
    workspace.groups[0].activePaneId = focus === "browser" ? focus : "a";
    if (focus === "browser") {
      conversations[0].tools = [];
      conversations[0].messengerMessages = [];
    }
    conversations[1].tools.push("next");
    conversations[1].messengerMessages.push({ text: "question" });
    const next = encode();
    assert.ok(next.patch && next.patch.length < 1000);
    const delta = JSON.parse(next.patch.toString());
    assert.throws(() =>
      restoreSnapshot(
        snapshot,
        { ...delta, visibleHistory: { unknown: {} } },
        limit,
        chat,
      ),
    );
    snapshot = restoreSnapshot(snapshot, delta, limit, chat);
    assert.deepEqual(snapshot, JSON.parse(next.full.toString()));
    chat = chatBase(snapshot, chat);
  }
});
