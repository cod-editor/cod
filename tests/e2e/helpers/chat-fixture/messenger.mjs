import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export function messengerStop(sessionId, turnId, active, installed = false) {
  const node = process.env.COD_NODE_PATH;
  let command;
  if (installed) {
    const directory = path.join(process.env.CODEX_HOME, "cod-integration");
    const manifest = JSON.parse(
      readFileSync(path.join(directory, "manifest.json"), "utf8"),
    );
    const quote = (part) => "'" + part.replaceAll("'", "'\\''") + "'";
    const runner = quote(path.join(directory, "status-hook.mjs"));
    command = `ELECTRON_RUN_AS_NODE=1 ${quote(node)} ${runner} 'codex' messenger-stop-v1`;
    if (manifest.stopCommand !== command)
      throw new Error("Installed fixture Stop command does not match");
  }
  return JSON.parse(
    execFileSync(
      installed ? "/bin/sh" : node,
      installed
        ? ["-c", command]
        : [process.env.COD_CLI_PATH, "--cod-messenger-stop"],
      {
        timeout: 5000,
        encoding: "utf8",
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        input: JSON.stringify({
          hook_event_name: "Stop",
          session_id: sessionId,
          turn_id: turnId,
          stop_hook_active: active,
        }),
      },
    ),
  );
}

export async function messengerCall(
  threadId,
  callId,
  args,
  environment,
  signal,
) {
  const values = new Map(
    process.argv.flatMap((argument, index) => {
      if (argument !== "-c") return [];
      const config = process.argv[index + 1];
      const prefix = "mcp_servers.cod_messenger.";
      if (!config?.startsWith(prefix)) return [];
      const equals = config.indexOf("=");
      return [
        [
          config.slice(prefix.length, equals),
          JSON.parse(config.slice(equals + 1)),
        ],
      ];
    }),
  );
  for (const key of ["command", "args", "env.COD_SOCKET_PATH"]) {
    if (!values.has(key))
      throw new Error("Missing messenger configuration " + key);
  }
  if (values.get("tools.send_message.approval_mode") !== "approve")
    throw new Error("Missing exact messenger tool approval");
  const child = spawn(values.get("command"), values.get("args"), {
    env: {
      ...process.env,
      COD_SOCKET_PATH: values.get("env.COD_SOCKET_PATH"),
      ELECTRON_RUN_AS_NODE: values.get("env.ELECTRON_RUN_AS_NODE"),
      ...environment,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const reader = createInterface({ input: child.stdout });
  const iterator = reader[Symbol.asyncIterator]();
  const send = async (id, method, params) => {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
    );
    const { value, done } = await iterator.next();
    if (done) throw new Error("Messenger subprocess exited");
    return JSON.parse(value);
  };
  try {
    const initialization = await send(1, "initialize", {
      protocolVersion: "2025-03-26",
    });
    const listing = await send(2, "tools/list", {});
    if (
      listing.result.tools.length !== 1 ||
      listing.result.tools[0].name !== "send_message"
    )
      throw new Error("Unexpected messenger tool listing");
    const { description, inputSchema } = listing.result.tools[0];
    if (args.questions) {
      const group = inputSchema?.properties?.questions;
      if (group?.minItems !== 2 || group.maxItems !== 4)
        throw new Error("Missing bounded Messenger question groups");
    }
    if (
      description !== initialization.result.instructions ||
      !description.includes("asynchronous work chat with a person") ||
      !description.includes("send_message before implementation") ||
      !description.includes("without waiting for routine confirmation") ||
      !description.includes("send just the answer") ||
      !description.includes("Skip routine progress") ||
      !description.includes("final=true") ||
      !description.includes(
        "const reply = await tools.mcp__cod_messenger__send_message(input); text(reply.structuredContent ?? reply.content)",
      ) ||
      !description.includes("functions.wait") ||
      !description.includes("A message with a question must omit final")
    )
      throw new Error("Unexpected messenger guidance");
    signal?.addEventListener(
      "abort",
      () => {
        child.stdin.write(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: 3, reason: "Invented native tool deadline" },
          }) + "\n",
        );
        child.stdin.end();
      },
      { once: true },
    );
    const response = await send(3, "tools/call", {
      name: "send_message",
      arguments: args,
      _meta: { threadId, callId },
    });
    if (response.error || response.result.isError)
      throw new Error(
        response.error?.message ?? response.result.content[0]?.text,
      );
    return response.result;
  } finally {
    child.stdin.end();
    reader.close();
  }
}
