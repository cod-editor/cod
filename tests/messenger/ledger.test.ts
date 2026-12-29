import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MessengerLedger } from "../../src/application/messenger-ledger.ts";
import { ApplicationStateStore } from "../../src/application/state.ts";
import { openWorkspaceState } from "../support/workspace-state.ts";

test("messenger commits approved image bytes with a single native call", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-messenger-image-"),
  );
  const store = new ApplicationStateStore(directory);
  const reopened = new ApplicationStateStore(directory);
  const source = { nativeId: "native-first", callId: "image-call" };
  const input = {
    text: "![First](chart.png) ![Repeat](chart.png) `![Example](relative.png)`",
  };
  const image = {
    mimeType: "image/png" as const,
    data: "aW52ZW50ZWQ=",
    name: "chart.png",
  };
  let reads = 0;
  let sourceExists = true;
  const readImage = async (workspace: string, file: string) => {
    reads++;
    assert.equal(workspace, "workspace");
    if (!sourceExists || file !== "chart.png") throw new Error("Unavailable");
    return image;
  };
  const ledger = new MessengerLedger(store, readImage);
  const owner = () => undefined;
  try {
    await store.load();
    await store.change(() => {
      for (const id of ["first", "second"])
        store.data.conversations.push({
          id,
          nativeId: `native-${id}`,
          paneId: id,
          workspaceId: "workspace",
          provider: "codex",
          status: "working",
          cwd: directory,
          messages: [],
          tools: [],
          turns: [{ id: `${id}-turn`, startedAt: new Date().toISOString() }],
          pendingPermissions: [],
        });
    });

    await assert.rejects(
      ledger.publish(
        "first",
        source,
        {
          text: "![Admitted first](chart.png) ![Unavailable](missing.png)",
        },
        owner,
      ),
      /Message not sent.*missing.png.*Unavailable.*resend the text without images/,
    );
    using db = openWorkspaceState(directory, true);
    const savedImages = () =>
      db
        .prepare(
          "SELECT count(*) AS count FROM records WHERE kind='messenger-image'",
        )
        .get()?.count;
    assert.equal(savedImages(), 0);
    assert.equal(store.conversation("first").messengerMessages, undefined);
    assert.equal(reads, 2);

    const [message, duplicate] = await Promise.all([
      ledger.publish("first", source, input, owner),
      ledger.publish("first", source, input, owner),
    ]);
    assert.deepEqual(duplicate, message);
    assert.equal(reads, 3);
    assert.equal(savedImages(), 1);
    assert.equal(message.images?.length, 1);
    const [asset] = message.images!;
    assert.deepEqual(
      await store.readMessengerImage("first", message.id, asset.id),
      image,
    );
    await assert.rejects(
      store.readMessengerImage("second", message.id, asset.id),
    );
    await assert.rejects(store.readMessengerImage("first", "other", asset.id));
    await assert.rejects(
      store.readMessengerImage("first", message.id, "unknown"),
    );

    sourceExists = false;
    await reopened.load();
    const restored = new MessengerLedger(reopened, readImage);
    assert.deepEqual(
      await restored.publish("first", source, input, owner),
      message,
    );
    assert.deepEqual(
      await reopened.readMessengerImage("first", message.id, asset.id),
      image,
    );
    assert.equal(reads, 3);
    assert.equal(savedImages(), 1);
    assert.ok(!JSON.stringify(reopened.snapshot()).includes(image.data));
  } finally {
    store.beginShutdown();
    reopened.beginShutdown();
    await Promise.all([store.close(), reopened.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("messenger deduplicates native calls and restores the original question and answer", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-messenger-"));
  const store = new ApplicationStateStore(directory);
  const reopened = new ApplicationStateStore(directory);
  try {
    await store.load();
    await store.change(() => {
      for (const id of ["first", "second"])
        store.data.conversations.push({
          id,
          nativeId: `session-${id}`,
          paneId: id,
          workspaceId: "workspace",
          provider: "codex",
          status: "ready",
          cwd: directory,
          messages: [
            {
              id: "ordinary",
              role: "assistant",
              order: 1,
              text: "Ordinary output",
            },
          ],
          tools: [],
          pendingPermissions: [],
        });
    });
    const ledger = new MessengerLedger(store);
    const source = { nativeId: "session-first", callId: "tool_call_1" };
    const input = { question: { kind: "text", prompt: "What changed?" } };
    const assertOwner = () => undefined;
    const [first, duplicate] = await Promise.all([
      ledger.publish("first", source, input, assertOwner),
      ledger.publish("first", source, input, assertOwner),
    ]);
    assert.deepEqual(duplicate, first);
    await assert.rejects(ledger.publish("second", source, input, assertOwner));
    await assert.rejects(
      ledger.publish("first", source, { text: "Different" }, assertOwner),
    );
    await assert.rejects(
      ledger.publish(
        "first",
        { ...source, callId: "stale-call" },
        input,
        () => {
          throw new Error("Owner changed");
        },
      ),
    );
    const value = { kind: "text", text: "A durable answer" };
    await assert.rejects(ledger.answer("second", first.id, value));
    const [answered, repeated] = await Promise.all([
      ledger.answer("first", first.id, value),
      ledger.answer("first", first.id, value),
    ]);
    assert.deepEqual(repeated.saved, answered.saved);
    assert.equal(answered.newlyRecorded, true);
    assert.equal(repeated.newlyRecorded, false);
    await assert.rejects(
      ledger.answer("first", first.id, { ...value, text: "Different" }),
    );
    assert.equal(
      await ledger.delivery("first", first.id, "recorded", "sending"),
      true,
    );
    assert.equal(
      await ledger.delivery("first", first.id, "recorded", "sending"),
      false,
    );

    await reopened.load();
    const conversation = reopened.conversation("first");
    assert.equal(conversation.messages[0]?.text, "Ordinary output");
    assert.equal(conversation.messengerMessages?.length, 1);
    const record = conversation.messengerMessages?.[0];
    assert.equal(record?.postedAt, first.postedAt);
    assert.deepEqual(record?.question, first.question);
    assert.deepEqual(record?.answer, {
      ...answered.saved.answer,
      delivery: "uncertain",
    });
    assert.equal(reopened.conversation("second").messengerMessages, undefined);
  } finally {
    store.beginShutdown();
    reopened.beginShutdown();
    await Promise.all([store.close(), reopened.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("a final covers only its bound user post even when the native turn is reused", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-messenger-final-"),
  );
  const store = new ApplicationStateStore(directory);
  const reopened = new ApplicationStateStore(directory);
  try {
    await store.load();
    await store.change(() => {
      store.data.conversations.push({
        id: "chat",
        nativeId: "native-chat",
        paneId: "chat",
        workspaceId: "workspace",
        provider: "codex",
        status: "working",
        cwd: directory,
        messages: [],
        tools: [],
        pendingPermissions: [],
        turns: [{ id: "turn", startedAt: new Date().toISOString() }],
      });
    });
    const ledger = new MessengerLedger(store);
    const assertOwner = () => undefined;
    const initial = { turnId: "turn", inputId: "first-post" };
    const steer = { ...initial, inputId: "later-steer" };
    const first = {
      nativeId: "native-chat",
      callId: "first-final",
      finalCoverage: initial,
    };
    await ledger.publish(
      "chat",
      first,
      { text: "First result", final: true },
      assertOwner,
    );
    assert.equal(
      ledger.hasFinal("chat", initial.turnId, initial.inputId),
      true,
    );
    assert.equal(ledger.hasFinal("chat", steer.turnId, steer.inputId), false);
    const duplicate = await ledger.publish(
      "chat",
      { ...first, finalCoverage: steer },
      { text: "First result", final: true },
      assertOwner,
    );
    assert.equal(duplicate.coveredInputId, initial.inputId);
    assert.equal(ledger.hasFinal("chat", steer.turnId, steer.inputId), false);
    await ledger.publish(
      "chat",
      { ...first, callId: "progress", finalCoverage: steer },
      { text: "Still working" },
      assertOwner,
    );
    await ledger.publish(
      "chat",
      {
        ...first,
        callId: "unbound",
        finalCoverage: { ...steer, turnId: "older" },
      },
      { text: "Old result", final: true },
      assertOwner,
    );
    assert.equal(ledger.hasFinal("chat", steer.turnId, steer.inputId), false);
    await ledger.publish(
      "chat",
      { ...first, callId: "second-final", finalCoverage: steer },
      { text: "Updated result", final: true },
      assertOwner,
    );
    await reopened.load();
    const restored = new MessengerLedger(reopened);
    assert.equal(restored.hasFinal("chat", steer.turnId, steer.inputId), true);
    assert.equal(restored.hasFinal("chat", "next-turn", steer.inputId), false);
  } finally {
    store.beginShutdown();
    reopened.beginShutdown();
    await Promise.all([store.close(), reopened.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("owner recovery imports a historical final once and cannot cover a newer turn", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-detached-final-"),
  );
  const store = new ApplicationStateStore(directory);
  const reopened = new ApplicationStateStore(directory);
  const at = "2026-01-01T12:00:00.000Z";
  const receipt = {
    conversationId: "chat",
    generation: "owner",
    nativeId: "native-id",
    nativeTurnId: "native-turn",
    turnId: "old-turn",
    inputId: "old-input",
    callId: "call",
    messageId: "message",
    postedAt: at,
    text: "Invented recovered final",
    state: "completed" as const,
  };
  try {
    await store.load();
    await store.change(() => {
      store.data.conversations.push({
        id: "chat",
        nativeId: "native-id",
        paneId: "chat",
        workspaceId: "workspace",
        provider: "codex",
        status: "working",
        cwd: directory,
        messages: [],
        tools: [],
        pendingPermissions: [],
        turns: [
          {
            id: "old-turn",
            acceptedInputId: "old-input",
            startedAt: at,
            finishedAt: at,
            outcome: "completed",
          },
          { id: "new-turn", acceptedInputId: "new-input", startedAt: at },
        ],
      });
      const chat = store.conversation("chat");
      const ledger = new MessengerLedger(store);
      assert.equal(
        ledger.importDetachedFinal(chat, "different-owner", receipt),
        false,
      );
      assert.equal(
        ledger.importDetachedFinal(chat, "owner", {
          ...receipt,
          state: "pending",
        }),
        false,
      );
      assert.equal(
        ledger.importDetachedFinal(chat, "owner", {
          ...receipt,
          inputId: "new-input",
        }),
        false,
      );
      assert.equal(chat.messengerMessages, undefined);
      assert.equal(ledger.importDetachedFinal(chat, "owner", receipt), true);
      assert.equal(ledger.importDetachedFinal(chat, "owner", receipt), true);
      assert.equal(chat.turns?.at(-1)?.messengerCompletion, undefined);
    });

    await reopened.load();
    const ledger = new MessengerLedger(reopened);
    const chat = reopened.conversation("chat");
    assert.equal(ledger.importDetachedFinal(chat, "owner", receipt), true);
    assert.deepEqual(
      chat.messengerMessages?.map(({ id }) => id),
      ["message"],
    );
    assert.equal(ledger.hasFinal("chat", "old-turn", "old-input"), true);
    assert.equal(ledger.hasFinal("chat", "new-turn", "new-input"), false);
  } finally {
    await Promise.all([store.close(), reopened.close()]);
    await rm(directory, { recursive: true, force: true });
  }
});

test("detached plain posts preserve exact admitted inputs and original turn order", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-detached-plain-"),
  );
  const store = new ApplicationStateStore(directory);
  const at = "2026-01-01T12:00:00.000Z";
  const first = {
    conversationId: "chat",
    workspaceId: "workspace",
    generation: "owner",
    nativeId: "native-id",
    nativeTurnId: "native-first-turn",
    turnId: "first-turn",
    inputId: "first-input",
    callId: "first-call",
    messageId: "first-post",
    postedAt: at,
    text: "Invented first checkpoint",
  };
  const second = {
    ...first,
    inputId: "accepted-steer",
    callId: "second-call",
    messageId: "second-post",
    text: "Invented second checkpoint",
  };
  try {
    await store.load();
    const ledger = new MessengerLedger(store);
    await store.change(() => {
      store.data.conversations.push({
        id: "chat",
        nativeId: "native-id",
        paneId: "chat",
        workspaceId: "workspace",
        provider: "codex",
        cwd: directory,
        status: "ready",
        messages: [
          {
            role: "user",
            id: "first-input",
            nativeMessageId:
              "codex/native-id/native-first-turn/exact-user-item",
            turnId: "first-turn",
            order: 1,
            text: "Invented initial input",
          },
          {
            role: "user",
            id: "codex/native-id/native-first-turn/exact-steer-item",
            turnId: "first-turn",
            post: { id: "accepted-steer", order: 2, postedAt: at },
            order: 2,
            text: "Invented exact steer",
          },
          {
            role: "user",
            id: "later-input",
            turnId: "later-turn",
            order: 3,
            text: "Invented later input",
          },
        ],
        turns: [
          {
            id: "first-turn",
            acceptedInputId: "accepted-steer",
            startedAt: at,
            finishedAt: at,
          },
          { id: "later-turn", acceptedInputId: "later-input", startedAt: at },
        ],
        tools: [],
        pendingPermissions: [],
      });
      const chat = store.conversation("chat");
      for (const invalid of [
        { generation: "stale-owner" },
        { workspaceId: "other-workspace" },
        { nativeId: "other-session" },
        { turnId: "later-turn" },
        { inputId: "unaccepted-input" },
        { inputId: "" },
        { nativeTurnId: "other-native-turn" },
        { nativeTurnId: "" },
      ])
        assert.equal(
          ledger.importDetachedPlainPost(chat, "owner", {
            ...first,
            ...invalid,
          }),
          false,
        );
      const moved = { ...first, workspaceId: "previous-workspace" };
      chat.tools.push({
        id: "live/native-id/first-call",
        turnId: first.turnId,
        details: {
          id: first.callId,
          type: "mcpToolCall",
          server: "cod_messenger",
          tool: "send_message",
        },
        phase: "started",
        order: 1.5,
      });
      for (const invalid of [
        { callId: "different-call" },
        { nativeTurnId: "different-turn" },
        { generation: "different-owner" },
        { conversationId: "different-chat" },
        {
          final: true as const,
          media: { workspaceId: moved.workspaceId, images: [] },
        },
      ])
        assert.equal(
          ledger.importDetachedPlainPost(chat, "owner", {
            ...moved,
            ...invalid,
          }),
          false,
        );
      assert.equal(ledger.importDetachedPlainPost(chat, "owner", moved), true);
      assert.equal(ledger.importDetachedPlainPost(chat, "owner", first), true);
      assert.equal(ledger.importDetachedPlainPost(chat, "owner", second), true);
      assert.equal(ledger.importDetachedPlainPost(chat, "owner", first), true);
      assert.equal(
        ledger.importDetachedPlainPost(chat, "owner", {
          ...first,
          text: "Invented conflicting text",
        }),
        false,
      );
      assert.deepEqual(
        chat.messengerMessages?.map(({ id, final }) => ({ id, final })),
        [
          { id: first.messageId, final: false },
          { id: second.messageId, final: false },
        ],
      );
      const [old, recent] = chat.messengerMessages!;
      assert.ok(old!.order < 2 && 2 < recent!.order && recent!.order < 3);
      assert.equal(
        ledger.hasFinal("chat", "first-turn", "accepted-steer"),
        false,
      );
    });
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
