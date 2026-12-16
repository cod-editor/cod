import { test } from "node:test";
import assert from "node:assert/strict";
import { queuedDelivery } from "../../src/conversation-actions.ts";
import type { ConversationState, QueuedMessage } from "../../src/types";

function fixture(provider: ConversationState["provider"]) {
  const message: QueuedMessage = {
    id: "post",
    text: "Follow up",
    status: "uncertain",
  };
  const chat: ConversationState = {
    id: "chat",
    nativeId: "session",
    paneId: "tab",
    workspaceId: "workspace",
    provider,
    cwd: "directory",
    status: "ready",
    messages: [],
    tools: [],
    pendingPermissions: [],
    queuedMessages: [message],
  };
  return {
    chat,
    message,
    action: (paired = true) => queuedDelivery(chat, message, paired).action,
  };
}

test("A follow-up check needs the original owner, and Claude must have stopped", () => {
  const { chat, message, action } = fixture("claude");
  message.steering = { localTurnId: "local", nativeTurnId: "native" };
  assert.equal(action(), undefined);
  message.steering.ownerStopped = true;
  assert.equal(action(), "conversation.check-steer");
  assert.equal(action(false), undefined);
  chat.provider = "codex";
  message.steering.ownerStopped = false;
  assert.equal(action(), "conversation.check-steer");
  message.steering.receiptOwner = {
    workspaceId: chat.workspaceId,
    nativeId: "other",
  };
  assert.equal(action(), undefined);
});

test("An uncertain post can only be retried after proof of absence at the queue head", () => {
  const { chat, message, action } = fixture("codex");
  message.codexSubmission = {
    workspaceId: chat.workspaceId,
    nativeId: chat.nativeId,
    localMessageId: "input",
  };
  assert.equal(action(), "conversation.check-delivery");
  assert.equal(action(false), undefined);
  message.presentPost = true;
  message.post = { id: message.id, order: 1, postedAt: "2026-01-01T00:00:00Z" };
  // Ordinary posts rely on the owner's automatic readback and first retry.
  assert.equal(action(), undefined);
  message.codexSubmission.absent = true;
  assert.equal(action(), undefined);
  message.autoRetried = true;
  assert.equal(action(), "conversation.retry-post");
  assert.equal(action(false), undefined);
  chat.queuedMessages!.unshift({
    id: "earlier",
    status: "queued",
    text: "First",
  });
  assert.equal(action(), undefined);
  chat.queuedMessages!.shift();
  chat.workspaceId = "replacement";
  assert.equal(action(), undefined);
});
