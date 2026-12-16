import { test } from "node:test";
import assert from "node:assert/strict";
import {
  foregroundCommand,
  kimiToolRequestsAnswer,
} from "../../src/providers/tool-activity.ts";
import {
  emptyHistory,
  stageClaudeHistory,
  stageCodexSnapshot,
  stageKimiEvent,
} from "../../src/conversation-history.ts";

test("Codex command facts survive deferred output and preserve native status", () => {
  const item = {
    id: "call",
    type: "commandExecution",
    command: "npm test",
    durationMs: 1570,
    exitCode: 1,
    status: "completed",
  };
  const history = emptyHistory();
  stageCodexSnapshot(
    history,
    { turns: [{ id: "turn", items: [{ ...item, outputDeferred: true }] }] },
    {},
    "session",
  );
  const [tool] = history.tools;
  assert.equal(tool.turnId, "codex/session/turn");
  assert.deepEqual(
    foregroundCommand("codex", tool.details),
    foregroundCommand("codex", item),
  );
  assert.equal(foregroundCommand("codex", tool.details)?.outcome, "failed");
  for (const status of ["declined", "interrupted"]) {
    assert.equal(
      foregroundCommand("codex", { ...item, exitCode: null, status })?.outcome,
      status,
    );
  }
  assert.equal(
    foregroundCommand("codex", { ...item, type: "mcpToolCall" }),
    undefined,
  );
});

test("Claude command history keeps failures with the right Bash call and excludes background work", () => {
  const input = { command: "git status" };
  const history = emptyHistory();
  const row = (uuid: string, role: string, content: unknown[]) => ({
    session_id: "session",
    uuid,
    message: { role, content },
  });
  stageClaudeHistory(
    history,
    [
      row("prompt", "user", [{ type: "text", text: "Check status" }]),
      row("calls", "assistant", [
        { type: "tool_use", id: "a", name: "Bash", input },
        {
          type: "tool_use",
          id: "b",
          name: "Bash",
          input: { ...input, run_in_background: true },
        },
      ]),
      row("results", "user", [
        { type: "tool_result", tool_use_id: "b", is_error: false },
        { type: "tool_result", tool_use_id: "a", is_error: true },
      ]),
    ],
    "session",
  );
  const [first, second] = history.tools;
  assert.equal(first.turnId, "claude/session/prompt");
  const facts = foregroundCommand("claude", first.details);
  assert.equal(facts?.command, input.command);
  assert.equal(facts?.outcome, "failed");
  assert.equal(foregroundCommand("claude", second.details), undefined);
  assert.equal(foregroundCommand("codex", first.details), undefined);
});

test("Kimi question calls stay recognizable across an ACP history update", () => {
  const history = emptyHistory();
  const question = { toolCallId: "ask", toolName: "request_user_input" };
  assert.equal(kimiToolRequestsAnswer(question), true);
  for (const details of [question, { toolCallId: "ask", status: "pending" }]) {
    stageKimiEvent(history, {
      type: "tool",
      provider: "kimi",
      nativeId: "session",
      phase: details === question ? "started" : "updated",
      replay: true,
      details,
    });
  }
  assert.equal(history.tools.length, 1);
  assert.equal(kimiToolRequestsAnswer(history.tools[0].details), true);
  assert.equal(kimiToolRequestsAnswer({ name: "askUser" }), true);
  assert.equal(
    kimiToolRequestsAnswer({ name: "read", title: "Question" }),
    false,
  );
});
