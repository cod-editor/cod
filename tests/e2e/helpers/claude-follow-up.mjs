#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { claudeControlResponse } from "./claude-control.mjs";

const sessionId = process.argv
  .find((arg) => arg.startsWith("--session-id=") || arg.startsWith("--resume="))
  ?.split("=")[1];
if (!sessionId) throw new Error("Missing invented native session ID");
const profile = process.env.CLAUDE_CONFIG_DIR;
const cwd = process.cwd();
const nativeDirectory = path.join(
  profile,
  "projects",
  cwd.replace(/[^a-zA-Z0-9-]/g, "-"),
);
mkdirSync(nativeDirectory, { recursive: true });
const historyPath = path.join(nativeDirectory, sessionId + ".jsonl");
let parentUuid = existsSync(historyPath)
  ? JSON.parse(readFileSync(historyPath, "utf8").trim().split("\n").at(-1)).uuid
  : null;
const emit = (frame) =>
  process.stdout.write(
    JSON.stringify({ session_id: sessionId, ...frame }) + "\n",
  );
function receipt(frame, replay = true) {
  appendFileSync(
    historyPath,
    JSON.stringify({
      ...frame,
      cwd,
      sessionId,
      timestamp: new Date().toISOString(),
      parentUuid,
      isSidechain: false,
    }) + "\n",
  );
  parentUuid = frame.uuid;
  if (replay) emit({ ...frame, session_id: sessionId, isReplay: true });
}
function result(ids, failed = false) {
  emit({
    type: "result",
    subtype: failed ? "error_during_execution" : "success",
    is_error: failed,
    user_message_uuid: ids[0],
    user_message_uuids: ids,
    uuid: randomUUID(),
    ...(failed ? { errors: ["Invented provider failure"] } : { result: "" }),
  });
}

const waitForFile = (name) =>
  new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!existsSync(path.join(profile, name))) return;
      clearInterval(timer);
      resolve();
    }, 25);
  });

function assistant(text, inputId) {
  const frame = {
    type: "assistant",
    parent_tool_use_id: null,
    user_message_uuid: inputId,
    uuid: randomUUID(),
    message: {
      id: randomUUID(),
      role: "assistant",
      content: [{ type: "text", text }],
    },
  };
  receipt(frame, false);
  emit(frame);
}

async function postFinal(text) {
  const config = process.argv[process.argv.indexOf("--mcp-config") + 1];
  const { command, args, env } = JSON.parse(config).mcpServers.cod_messenger;
  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "inherit"],
    timeout: 5000,
  });
  const reader = createInterface({ input: child.stdout });
  try {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "send_message",
          arguments: { text, final: true },
          _meta: { "claudecode/toolUseId": randomUUID() },
        },
      }) + "\n",
    );
    const first = await reader[Symbol.asyncIterator]().next();
    const message = first.value && JSON.parse(first.value);
    if (!message?.result?.structuredContent?.messageId)
      throw new Error("Invented Claude Messenger final was not accepted");
  } finally {
    child.stdin.end();
    reader.close();
  }
}

let foreground;
let interruptedFollowup;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === "control_request") {
    appendFileSync(
      path.join(profile, "controls.jsonl"),
      JSON.stringify(frame.request.subtype) + "\n",
    );
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: frame.request_id,
        response: claudeControlResponse(frame.request.subtype),
      },
    });
    if (frame.request.subtype === "interrupt" && interruptedFollowup) {
      const text = interruptedFollowup.message.content[0].text;
      if (text === "Invented interrupted saved follow-up")
        receipt(interruptedFollowup, false);
      result([foreground.uuid], true);
    }
  }
  if (frame.type !== "user") continue;
  const text = frame.message.content[0].text;
  appendFileSync(
    path.join(profile, "follow-ups.jsonl"),
    JSON.stringify({
      id: frame.uuid,
      priority: frame.priority,
      text,
      images: frame.message.content.filter((block) => block.type === "image")
        .length,
    }) + "\n",
  );
  if (!foreground) {
    foreground = frame;
    emit({
      type: "system",
      subtype: "init",
      cwd: process.cwd(),
      model: "invented-claude",
      claude_code_version: "2.1.332",
      permissionMode: "default",
      uuid: randomUUID(),
    });
    if (text !== "Invented delayed composer receipt") {
      receipt(frame);
      if (
        text === "Invented separate unsent draft" ||
        text.startsWith("Invented interrupted ")
      )
        result([frame.uuid]);
      continue;
    }
  }

  if (text === "Invented delayed composer receipt") {
    const control = path.join(profile, "composer-receipt");
    await new Promise((resolve) => {
      const timer = setInterval(() => {
        if (!existsSync(control)) return;
        clearInterval(timer);
        resolve();
      }, 25);
    });
    const outcome = readFileSync(control, "utf8");
    const failed = outcome === "fail";
    if (!failed) receipt(frame, outcome !== "saved without reply");
    if (outcome !== "saved without reply") result([frame.uuid], failed);
    continue;
  }

  if (text === "Invented request after confirmed delivery") {
    receipt(frame);
    result([frame.uuid]);
    continue;
  }
  if (text.startsWith("Invented interrupted ")) {
    interruptedFollowup = frame;
    continue;
  }
  await waitForFile("release-follow-up");
  if (text === "Invented failed follow-up") {
    result([foreground.uuid], true);
  } else if (text === "Invented late Messenger follow-up") {
    result([foreground.uuid]);
    receipt(frame);
    const final = "Invented published outcome";
    assistant(final, frame.uuid);
    await postFinal(final);
    assistant("Invented private second fragment", frame.uuid);
    assistant("Invented private third fragment", frame.uuid);
    await waitForFile("finish-messenger-follow-up");
    result([frame.uuid]);
  } else if (text === "Invented later follow-up") {
    result([foreground.uuid]);
    receipt(frame);
    result([frame.uuid]);
  } else {
    receipt(frame);
    result([foreground.uuid, frame.uuid]);
  }
}
