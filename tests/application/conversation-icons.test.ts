import { test } from "node:test";
import assert from "node:assert/strict";
import {
  conversationEvents,
  conversationIcon,
} from "../../src/application/conversation-icons.ts";
import type { ConversationState } from "../../src/types";

test("Icon writers reconcile overlapping approvals and cannot target a replacement chat", () => {
  const chat: ConversationState = {
    id: "invented",
    paneId: "tab",
    workspaceId: "workspace",
    provider: "codex",
    nativeId: "private-session",
    cwd: "private-directory",
    status: "working",
    tools: [],
    messages: [],
    pendingPermissions: [],
  };
  const state = { reviews: [] };
  const read = () => conversationEvents(state, chat);
  const icon = (values: Record<string, unknown> = {}) =>
    conversationIcon(state, chat, true, { op: "conversation.icon", ...values });
  const apply = () => {
    const facts = read();
    assert.doesNotMatch(JSON.stringify(facts), /private/);
    const color = icon({
      ifRevision: facts.revision,
      ...(facts.pendingApprovals ? { color: "#FeA123" } : { clear: "true" }),
    });
    assert.equal(read().revision, facts.revision);
    return color;
  };
  assert.equal(conversationIcon(state, chat, false), null);
  // A restored hook report alone cannot hold the icon in the waiting state.
  chat.taskStatus = "waiting";
  chat.taskStatusSource = "hook";
  chat.taskStatusContext = "Approval requested";
  assert.equal(read().report, null);
  assert.equal(icon(), "#85b7ff");
  chat.handoffTerminalId = "terminal";
  assert.equal(icon(), "#d9bd85");
  delete chat.handoffTerminalId;
  chat.taskStatusSource = "explicit";
  assert.equal(icon(), "#d9bd85");
  chat.taskStatusSource = "hook";
  for (const id of ["private-request-a", "private-request-b"]) {
    chat.pendingPermissions.push({
      id,
      options: [],
      details: "private-command",
    });
    assert.equal(apply(), "#FeA123");
  }
  const both = read().revision;
  chat.pendingPermissions.shift();
  assert.throws(
    () => icon({ ifRevision: both, clear: "true" }),
    /Conversation changed/,
  );
  assert.equal(apply(), "#FeA123");
  chat.pendingPermissions.shift();
  chat.error = "private failure";
  assert.equal(icon(), "#FeA123");
  assert.equal(apply(), null);
  assert.equal(icon(), null);
  assert.throws(() => icon({ color: "var(--arbitrary)" }));
  assert.throws(() => icon({ color: "#ffffff", clear: "true" }));
  const replacement = structuredClone(chat);
  assert.equal(conversationIcon(state, replacement, false), null);
  assert.throws(
    () =>
      conversationIcon(state, replacement, false, {
        op: "conversation.icon",
        color: "#ffee00",
        ifRevision: read().revision,
      }),
    /Conversation changed/,
  );
});
