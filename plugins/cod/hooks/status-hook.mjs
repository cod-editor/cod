// Status policy belongs to this shipped integration, not the application transport.
import { execFile, execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

function checkMessengerStop(event) {
  try {
    const result = JSON.parse(
      execFileSync(
        process.env.COD_NODE_PATH,
        [process.env.COD_CLI_PATH, "--cod-messenger-stop"],
        {
          input: JSON.stringify({
            hook_event_name: "Stop",
            session_id: event.session_id,
            turn_id: event.turn_id,
            stop_hook_active: event.stop_hook_active,
          }),
          encoding: "utf8",
          timeout: 2200,
          maxBuffer: 16384,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        },
      ),
    );
    if (
      result?.decision === "block" &&
      typeof result.reason === "string" &&
      result.reason.trim()
    )
      return { decision: "block", reason: result.reason };
  } catch {
    // An unavailable Messenger leaves ordinary Stop behavior intact.
  }
  return {};
}

const identity = process.env.COD_CONVERSATION_ID;
if (identity && process.env.COD_SOCKET_PATH) {
  let input = "";
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 1024 * 1024) process.exit(0);
  }
  let event;
  try {
    event = JSON.parse(input);
  } catch {
    process.exit(0);
  }
  // A child agent must not overwrite its parent's attention state.
  if (event.agent_id || event.subagent_id || event.is_subagent) process.exit(0);
  const name = event.hook_event_name;
  if (name === "SessionStart") {
    try {
      const skill = await readFile(
        path.join(path.dirname(fileURLToPath(import.meta.url)), "SKILL.md"),
        "utf8",
      );
      process.stdout.write(
        JSON.stringify(
          process.argv[2] === "kimi"
            ? { message: skill }
            : {
                hookSpecificOutput: {
                  hookEventName: "SessionStart",
                  additionalContext: skill,
                },
              },
        ),
      );
    } catch {
      /* Missing context must not block the agent. */
    }
  }
  let status = {
    UserPromptSubmit: "working",
    PermissionRequest: "waiting",
    PostToolUse: "working",
    Stop: "ready",
  }[name];
  if (name === "Stop") {
    // The existing status hook stays status-only. Native Codex reviews the
    // separate, versioned Stop definition before this branch can run.
    const result =
      process.argv[2] === "codex" &&
      process.argv[3] === "messenger-stop-v1" &&
      process.env.COD_MESSENGER_OWNER &&
      process.env.COD_NODE_PATH &&
      process.env.COD_CLI_PATH &&
      typeof event.session_id === "string" &&
      typeof event.turn_id === "string"
        ? checkMessengerStop(event)
        : {};
    process.stdout.write(JSON.stringify(result));
    if (result.decision === "block") status = undefined;
  }
  if (status && process.env.COD_NODE_PATH && process.env.COD_CLI_PATH) {
    await new Promise((resolve) => {
      execFile(
        process.env.COD_NODE_PATH,
        [
          process.env.COD_CLI_PATH,
          "conversation",
          "report-status",
          "--id",
          identity,
          "--status",
          status,
          "--source",
          "hook",
          ...(name === "PermissionRequest"
            ? ["--context", "Approval requested"]
            : []),
        ],
        {
          timeout: 2500,
          maxBuffer: 16384,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        },
        () => resolve(),
      );
    });
  }
}
