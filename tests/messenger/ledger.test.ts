import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { MessengerLedger } from "../../src/application/messenger-ledger.ts";
import { ApplicationStateStore } from "../../src/application/state.ts";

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
    assert.deepEqual(repeated, answered);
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
      ...answered.answer,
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
