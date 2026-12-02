import { createInterface } from "node:readline";
import { invokeCommand } from "./command-client";
import {
  messengerServerName,
  messengerTokenVariable,
  messengerToolDescription,
  messengerToolName,
  messengerToolSchema,
  messengerReviewApprovalSchema,
} from "./messenger";
import { defaultSocketPath } from "./paths";
import { reviewApprovalQuestionEnabled } from "./reviews/commit-intent";

export async function runMessengerStop(): Promise<void> {
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > 1024 * 1024)
      throw new Error("Stop hook input is too large");
  }
  const event = JSON.parse(input);
  const token = process.env[messengerTokenVariable];
  const result =
    token &&
    event?.hook_event_name === "Stop" &&
    !event.agent_id &&
    !event.subagent_id &&
    !event.is_subagent
      ? await invokeCommand(
          defaultSocketPath(),
          {
            op: "conversation.messenger-stop",
            token,
            source: {
              session_id: event.session_id,
              turn_id: event.turn_id,
              stop_hook_active: event.stop_hook_active,
            },
          },
          { timeoutMs: 2000 },
        )
      : {};
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

export async function runMessengerMcp(): Promise<void> {
  const token = process.env[messengerTokenVariable];
  if (!token) throw new Error("A Cod messenger owner is required");
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const pending = new Map<number | string, AbortController>();
  const write = (value: object) =>
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  for await (const line of input) {
    let request: {
      id?: number | string;
      method?: string;
      params?: Record<string, unknown>;
    } | null;
    try {
      request = JSON.parse(line);
    } catch {
      write({ id: null, error: { code: -32700, message: "Invalid JSON" } });
      continue;
    }
    const { id, method, params } = request ?? {};
    if (method === "notifications/cancelled") {
      const cancelled = params?.requestId;
      if (typeof cancelled === "string" || typeof cancelled === "number")
        pending.get(cancelled)?.abort();
      continue;
    }
    if (typeof id !== "string" && typeof id !== "number") continue;
    if (method === "initialize") {
      write({
        id,
        result: {
          protocolVersion: params?.protocolVersion,
          serverInfo: { name: messengerServerName, version: "1.0.0" },
          capabilities: { tools: {} },
          instructions:
            "Use send_message for a message or question addressed to the person using Cod.",
        },
      });
    } else if (method === "ping") {
      write({ id, result: {} });
    } else if (method === "tools/list") {
      write({
        id,
        result: {
          tools: [
            {
              name: messengerToolName,
              description: messengerToolDescription,
              inputSchema: reviewApprovalQuestionEnabled()
                ? {
                    ...messengerToolSchema,
                    properties: {
                      ...messengerToolSchema.properties,
                      reviewApproval: messengerReviewApprovalSchema,
                    },
                  }
                : messengerToolSchema,
              _meta: { "anthropic/alwaysLoad": true },
              annotations: { destructiveHint: false, openWorldHint: false },
            },
          ],
        },
      });
    } else if (method === "tools/call" && params?.name === messengerToolName) {
      if (pending.has(id)) continue;
      const controller = new AbortController();
      pending.set(id, controller);
      void invokeCommand(
        defaultSocketPath(),
        {
          op: "conversation.messenger-call",
          token,
          source: params._meta,
          input: params.arguments,
        },
        { timeoutMs: null, signal: controller.signal },
      )
        .then(
          (result) => {
            if (!controller.signal.aborted)
              write({
                id,
                result: {
                  content: [{ type: "text", text: JSON.stringify(result) }],
                  structuredContent: result,
                },
              });
          },
          (error: unknown) => {
            if (!controller.signal.aborted)
              write({
                id,
                result: {
                  isError: true,
                  content: [
                    {
                      type: "text",
                      text:
                        error instanceof Error
                          ? error.message
                          : "Message was not delivered",
                    },
                  ],
                },
              });
          },
        )
        .finally(() => pending.delete(id));
    } else {
      write({
        id,
        error: { code: -32601, message: "Unknown messenger operation" },
      });
    }
  }
  for (const controller of pending.values()) controller.abort();
}
