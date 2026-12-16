import { messengerGuidance } from "../../../../plugins/cod/messenger.ts";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { type MessengerQuestionItem } from "../../../../src/messenger";

export const firstPrompt = "Name the invented image";
export const imageReply = "The invented pixel is green.";
export const followUp = "What did the previous prompt contain?";
export const followUpReply = "The previous prompt included an image.";

type AgentFixture = {
  trigger: string;
  children: Array<{
    description: string;
    prompt: string;
    run_in_background: boolean;
    release: Promise<void>;
  }>;
};

type BackgroundFixture = {
  trigger: string;
  progress?: string;
  tools: Array<{
    name: "Bash" | "Monitor";
    input: {
      command: string;
      description: string;
      run_in_background?: boolean;
      timeout?: number;
      timeout_ms?: number;
    };
  }>;
};

export async function loopbackModel(
  expectedAuthorization?: string,
  fixtureTools: ReadonlyMap<string, string> = new Map(),
  fixtureAgents?: AgentFixture,
  fixtureBackground?: BackgroundFixture,
  fixtureMessenger?: ReadonlyMap<
    string,
    | string
    | {
        text: string;
        final: true;
        progress?: string;
        afterBackgroundTool?: boolean;
      }
    | { questions: MessengerQuestionItem[] }
  >,
  responseGate?: {
    prompt: string | RegExp;
    release: Promise<void>;
    beforeStart?: boolean;
  },
  requestLimit = 12,
) {
  let requests = 0;
  let rejectedRequests = 0;
  let receivedMessengerGuidance = false;
  const messengerInstructions: boolean[] = [];
  const turns: Array<{ text: string; model: string; effort?: string }> = [];
  const offeredTools = new Set<string>();
  const toolOffers: string[][] = [];
  const messengerAnswers: string[] = [];
  let imageSent = false;
  let previousImageSent = false;
  let agentsOffered = false;
  let backgroundOffered = false;
  const server = createServer(async (request, response) => {
    const reply = (body: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (route.endsWith("/count_tokens")) return reply({ input_tokens: 30 });
    if (route.endsWith("/models")) return reply({ data: [], has_more: false });
    if (request.method !== "POST" || route !== "/v1/messages")
      return reply({}, 404);
    if (
      expectedAuthorization &&
      request.headers.authorization !== expectedAuthorization
    ) {
      rejectedRequests++;
      return reply(
        {
          type: "error",
          error: {
            type: "authentication_error",
            message: "Invented credentials rejected",
          },
        },
        401,
      );
    }
    if (++requests > requestLimit) return reply({}, 429);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const instructed = JSON.stringify(body.system ?? "").includes(
      messengerGuidance,
    );
    messengerInstructions.push(instructed);
    receivedMessengerGuidance ||=
      instructed &&
      (body.tools ?? []).some(
        (tool: { name: string; description?: string }) =>
          tool.name === "mcp__cod_messenger__send_message" &&
          tool.description?.includes(messengerGuidance),
      );
    const users = body.messages.filter(
      (item: { role: string }) => item.role === "user",
    );
    type Block = { type: string; text?: string };
    const blocks = (message: { content: string | Block[] }) =>
      Array.isArray(message.content)
        ? message.content
        : [{ type: "text", text: message.content }];
    const content = blocks(users.at(-1));
    const text = content.map((block) => block.text ?? "").join("");
    turns.push({ text, model: body.model, effort: body.output_config?.effort });
    toolOffers.push(
      (body.tools ?? []).map(({ name }: { name: string }) => name),
    );
    const earlierImage = users
      .slice(0, -1)
      .some((message: Parameters<typeof blocks>[0]) =>
        blocks(message).some((block) => block.type === "image"),
      );
    const answer = text.includes(followUp) ? followUpReply : imageReply;
    if (
      text.includes(firstPrompt) &&
      content.some((block) => block.type === "image")
    )
      imageSent = true;
    if (text.includes(followUp) && earlierImage) previousImageSent = true;
    const usage = { input_tokens: 30, output_tokens: 8 };
    const message = {
      id: "msg_" + randomUUID().replaceAll("-", ""),
      type: "message",
      role: "assistant",
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    };
    const fixturePrompt = users
      .flatMap((item: Parameters<typeof blocks>[0]) => blocks(item))
      .map((block: Block) => block.text ?? "")
      .filter((value: string) => fixtureTools.has(value))
      .at(-1);
    const toolFile =
      fixturePrompt && !offeredTools.has(fixturePrompt)
        ? fixtureTools.get(fixturePrompt)
        : undefined;
    if (toolFile) offeredTools.add(fixturePrompt);
    const tool = toolFile
      ? {
          type: "tool_use",
          id: "toolu_" + randomUUID().replaceAll("-", ""),
          name: "Bash",
          input: {
            command: `printf invented > ${toolFile}`,
            description: "Write an invented fixture marker",
          },
        }
      : undefined;
    const child = fixtureAgents?.children.find(({ prompt }) =>
      text.includes(prompt),
    );
    if (child) await child.release;
    const agentTools =
      !agentsOffered && fixtureAgents && text.includes(fixtureAgents.trigger)
        ? fixtureAgents.children.map(({ release: _release, ...input }) => ({
            type: "tool_use",
            id: "toolu_" + randomUUID().replaceAll("-", ""),
            name: "Agent",
            input: { ...input, subagent_type: "general-purpose" },
          }))
        : [];
    if (agentTools.length) agentsOffered = true;
    const backgroundTools =
      !backgroundOffered &&
      fixtureBackground &&
      text.includes(fixtureBackground.trigger)
        ? fixtureBackground.tools.map(({ name, input }) => ({
            type: "tool_use",
            id: "toolu_" + randomUUID().replaceAll("-", ""),
            name,
            input,
          }))
        : [];
    if (backgroundTools.length) backgroundOffered = true;
    const messengerPrompt =
      fixtureMessenger &&
      [...fixtureMessenger.entries()].find(([trigger, fixture]) => {
        if (offeredTools.has(trigger)) return false;
        if (typeof fixture === "object" && "afterBackgroundTool" in fixture) {
          return (
            !backgroundTools.length && JSON.stringify(users).includes(trigger)
          );
        }
        return text.includes(trigger);
      })?.[0];
    const messengerInput =
      messengerPrompt && fixtureMessenger?.get(messengerPrompt);
    const messengerProgress =
      typeof messengerInput === "object" && "progress" in messengerInput
        ? messengerInput.progress
        : undefined;
    const messenger = messengerInput && {
      type: "tool_use",
      id: "toolu_" + randomUUID().replaceAll("-", ""),
      name: "mcp__cod_messenger__send_message",
      input:
        typeof messengerInput === "string"
          ? {
              text: "An explicit provider message",
              question: {
                kind: "text",
                prompt: messengerInput,
              },
            }
          : "final" in messengerInput
            ? { text: messengerInput.text, final: messengerInput.final }
            : messengerInput,
    };
    if (messengerPrompt) offeredTools.add(messengerPrompt);
    if (fixtureMessenger) messengerAnswers.push(JSON.stringify(body.messages));
    const output = [
      ...(tool ? [tool] : []),
      ...agentTools,
      ...backgroundTools,
      ...(messenger ? [messenger] : []),
    ];
    const stopReason = output.length ? "tool_use" : "end_turn";
    const progress =
      messengerProgress ??
      (backgroundTools.length && fixtureBackground?.progress);
    const contentBlocks = output.length
      ? [...(progress ? [{ type: "text", text: progress }] : []), ...output]
      : [{ type: "text", text: answer }];
    if (!body.stream)
      return reply({
        ...message,
        content: contentBlocks,
        stop_reason: stopReason,
      });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, value: object = {}) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`,
      );
    const gate =
      responseGate &&
      (typeof responseGate.prompt === "string"
        ? text.split("\n").at(-1) === responseGate.prompt
        : responseGate.prompt.test(text))
        ? responseGate
        : undefined;
    if (gate?.beforeStart) await gate.release;
    send("message_start", { message });
    if (gate && !gate.beforeStart) await gate.release;
    for (const [index, block] of contentBlocks.entries()) {
      send("content_block_start", {
        index,
        content_block:
          "input" in block ? { ...block, input: {} } : { ...block, text: "" },
      });
      send("content_block_delta", {
        index,
        delta:
          "input" in block
            ? {
                type: "input_json_delta",
                partial_json: JSON.stringify(block.input),
              }
            : { type: "text_delta", text: block.text },
      });
      send("content_block_stop", { index });
    }
    send("message_delta", {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage,
    });
    send("message_stop");
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No loopback endpoint");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    turns,
    toolOffers,
    messengerInstructions,
    messengerAnswers,
    get requests() {
      return requests;
    },
    get receivedMessengerGuidance() {
      return receivedMessengerGuidance;
    },
    get rejectedRequests() {
      return rejectedRequests;
    },
    requireAuthorization(value: string) {
      expectedAuthorization = value;
    },
    get imageSent() {
      return imageSent;
    },
    get previousImageSent() {
      return previousImageSent;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
