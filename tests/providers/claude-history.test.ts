import assert from "node:assert/strict";
import { test } from "node:test";
import {
  getSessionMessages,
  InMemorySessionStore,
} from "@anthropic-ai/claude-agent-sdk";
import {
  commitHistory,
  emptyHistory,
  stageClaudeHistory,
} from "../../src/conversation-history.ts";
import type { ConversationState } from "../../src/types";
import { claudePromptText } from "../../src/message-label.ts";

test("Claude replay restores native prompt identity, image, reply and tool outcome", () => {
  const nativeId = "c18a585d-5f87-4fd8-b084-31242bcb669d";
  const row = (
    uuid: string,
    role: "user" | "assistant",
    content: unknown[],
  ) => ({
    session_id: nativeId,
    uuid,
    message: {
      role,
      content,
      ...(role === "assistant" ? { id: "reply" } : {}),
    },
  });
  const image = { type: "base64", media_type: "image/png", data: "aW1hZ2U=" };
  const staged = emptyHistory();
  stageClaudeHistory(
    staged,
    [
      row("local-prompt", "user", [
        { type: "text", text: "Inspect my file" },
        { type: "image", source: image },
      ]),
      {
        ...row("assistant-text", "assistant", [{ type: "text", text: "One" }]),
        timestamp: "2025-02-04T14:30:15.170Z",
      },
      row("assistant-tool", "assistant", [
        { type: "tool_use", id: "call", name: "Write", input: {} },
      ]),
      row("tool-result", "user", [
        {
          type: "tool_result",
          tool_use_id: "call",
          is_error: true,
          content: "Denied",
        },
      ]),
      row("native-stop", "user", [
        { type: "text", text: "[Request interrupted by user for tool use]" },
      ]),
      {
        ...row("different-session", "user", [{ type: "text", text: "Wrong" }]),
        session_id: "other",
      },
    ],
    nativeId,
  );
  assert.deepEqual(
    staged.messages.map(({ role, text }) => ({ role, text })),
    [
      { role: "user", text: "Inspect my file" },
      { role: "assistant", text: "One" },
    ],
  );
  assert.equal(staged.messages[0]!.images?.[0]?.data, image.data);
  assert.equal(staged.messages[1]!.postedAt, "2025-02-04T14:30:15.170Z");
  assert.equal(staged.tools[0]?.phase, "completed");
  assert.deepEqual(staged.tools[0]?.details, {
    toolCallId: "call",
    kind: "Write",
    title: "Write",
    input: {},
    output: "Denied",
    status: "failed",
  });

  const ids = staged.messages.map((message) => message.id);
  const conversation: ConversationState = {
    id: "chat",
    provider: "claude",
    nativeId,
    workspaceId: "workspace",
    paneId: "pane",
    cwd: "/project",
    status: "ready",
    pendingPermissions: [],
    tools: [],
    messages: [
      {
        id: "unrelated",
        order: 0,
        role: "user",
        text: "Inspect my file",
        turnId: "other-turn",
      },
      {
        id: ids[0]!,
        order: 1,
        role: "user",
        text: "Inspect my file",
        turnId: "local-turn",
        images: [{ mimeType: "image/png", data: image.data, reference: 3 }],
      },
    ],
  };
  commitHistory(conversation, staged);
  assert.deepEqual(
    conversation.messages.map(({ turnId }) => turnId),
    ["local-turn", "local-turn"],
  );
  assert.equal(conversation.messages[0]!.images?.[0]?.reference, 3);
});

test("Claude display omits only trailing attachment labels known to the rendered message", () => {
  assert.equal(
    claudePromptText("See [Image 1] and compare[Image 2]", [{}, {}]),
    "See [Image 1] and compare",
  );
  assert.equal(
    claudePromptText("Compare[Image 2] [Image 4]", [
      { reference: 2 },
      { reference: 4 },
    ]),
    "Compare",
  );
  assert.equal(claudePromptText("Discuss [Image 1]", []), "Discuss [Image 1]");
  assert.equal(
    claudePromptText("Discuss [Image 3]", [{}]),
    "Discuss [Image 3]",
  );
  assert.equal(
    claudePromptText("Reference [Image 1][Image 1]", [{}]),
    "Reference [Image 1]",
  );
});

test("Claude replay restores native slash commands without changing quoted tags", () => {
  const nativeId = "c18a585d-5f87-4fd8-b084-31242bcb669d";
  const bare =
    "<command-message>invented:skill</command-message>\n<command-name>/invented:skill</command-name>";
  const args = "first  second\n third";
  const command = `${bare}\n<command-args>${args}</command-args>`;
  const unrelated = bare.replace("/invented:skill", "/different");
  const staged = emptyHistory();
  stageClaudeHistory(
    staged,
    [
      ["args", "user", command],
      ["bare", "user", bare],
      ["literal", "user", [{ type: "text", text: command }]],
      ["unrelated", "user", unrelated],
      ["prefix", "user", `Example:\n${command}`],
      ["assistant", "assistant", command],
    ].map(([uuid, role, content]) => ({
      session_id: nativeId,
      uuid,
      message: { role, content },
    })),
    nativeId,
  );
  assert.deepEqual(
    staged.messages.map(({ id, text, order }) => [
      id.split("/").at(-1),
      text,
      order,
    ]),
    [
      ["args", `/invented:skill ${args}`, 0],
      ["bare", "/invented:skill", 1],
      ["literal", command, 2],
      ["unrelated", unrelated, 3],
      ["prefix", `Example:\n${command}`, 4],
      ["assistant", command, 5],
    ],
  );
});

test("Claude replay keeps a quoted timeout but hides direct and queued task notices", async () => {
  const sessionId = "c18a585d-5f87-4fd8-b084-31242bcb669d";
  const sessionStore = new InMemorySessionStore();
  const content =
    "<task-notification>Background command timed out</task-notification>";
  const message = { role: "user", content };
  const origin = { kind: "task-notification" };
  let parentUuid: string | null = null;
  await sessionStore.append(
    { projectKey: "-sample", sessionId },
    [
      { type: "user", message },
      {
        type: "user",
        origin: { ...origin, subkind: "scheduled-trigger" },
        message: { role: "user", content: "Scheduled check" },
      },
      { type: "user", origin, message },
      {
        type: "attachment",
        attachment: { type: "queued_command", origin, prompt: content },
      },
      { type: "assistant", message: { role: "assistant", content: "Stopped" } },
    ].map((row) => {
      const uuid = crypto.randomUUID();
      const entry = {
        ...row,
        sessionId,
        uuid,
        parentUuid,
        timestamp: new Date().toISOString(),
      };
      parentUuid = uuid;
      return entry;
    }),
  );
  const rows = await getSessionMessages(sessionId, {
    dir: "/sample",
    sessionStore,
  });
  const staged = emptyHistory();
  stageClaudeHistory(staged, rows, sessionId);
  assert.deepEqual(
    staged.messages.map(({ text }) => text),
    [content, "Scheduled check", "Stopped"],
  );
  assert.equal(
    staged.messages[0]?.id,
    `claude/live/${sessionId}/${rows[0]!.uuid}`,
  );
  assert.notEqual(staged.messages[1]?.turnId, staged.messages[2]?.turnId);
});

test("Claude keeps explicit interruption quotes with their input and reply identities", () => {
  const nativeId = "fixture";
  const staged = emptyHistory();
  const marker = "[Request interrupted by user]";
  const tool = "[Request interrupted by user for tool use]";
  const block = (text: string) => [{ type: "text", text }];
  const row = (uuid: string, content: unknown, role = "user") => ({
    session_id: nativeId,
    uuid,
    message: { role, content },
  });
  const known = "claude/live/fixture/known";
  stageClaudeHistory(
    staged,
    [
      row("cli", marker),
      row("stop", block(marker)),
      row("reply", "Reply", "assistant"),
      row("cli-tool", tool),
      row("known", block(tool)),
      row("stop-tool", block(tool)),
      row("reply-tool", "Result", "assistant"),
      row("accepted", block(marker)),
    ],
    nativeId,
    {
      messages: [{ role: "user", id: known, text: tool, order: 0 }],
      turns: [
        {
          id: "owner",
          acceptedInputId: "accepted",
          startedAt: "2026-01-01T00:00:00Z",
        },
      ],
    },
  );
  assert.deepEqual(
    staged.messages.map(({ id, turnId, text }) => [id, turnId, text]),
    [
      ["claude/live/fixture/cli", "claude/fixture/cli", marker],
      ["claude/live/fixture/reply", "claude/fixture/cli", "Reply"],
      ["claude/live/fixture/cli-tool", "claude/fixture/cli-tool", tool],
      [known, "claude/fixture/known", tool],
      ["claude/live/fixture/reply-tool", "claude/fixture/known", "Result"],
      ["claude/live/fixture/accepted", "claude/fixture/accepted", marker],
    ],
  );
});
