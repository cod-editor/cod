import type { ConversationState } from "./types.ts";

export function nextConversationOrder(conversation: ConversationState): number {
  return (
    Math.max(
      0,
      ...conversation.messages.map(({ order }) => order),
      ...conversation.tools.map(({ order }) => order),
      ...(conversation.messengerMessages ?? []).map(({ order }) => order),
      ...(conversation.queuedMessages ?? []).map(
        ({ post }) => post?.order ?? 0,
      ),
    ) + 1
  );
}

export type MessengerQuestion =
  | { kind: "text"; prompt: string }
  | {
      kind: "single" | "multiple";
      prompt: string;
      options: Array<{ id: string; label: string }>;
      allowOther: boolean;
    };

export type MessengerAnswer =
  | { kind: "text"; text: string }
  | { kind: "single" | "multiple"; selected: string[]; other?: string };

export interface MessengerMessage {
  id: string;
  nativeId: string;
  callId: string;
  turnId?: string;
  coveredInputId?: string;
  detachedOwnerGeneration?: string;
  detachedOwnerUnavailable?: true;
  order: number;
  postedAt: string;
  text: string;
  final: boolean;
  images?: Array<{ id: string; reference: string }>;
  question?: MessengerQuestion;
  answer?: {
    value: MessengerAnswer;
    submittedAt: string;
    delivery: "recorded" | "sending" | "delivered" | "uncertain";
  };
}

export function detachedMessengerQuestionEnded(
  conversation: ConversationState,
  message: MessengerMessage,
): boolean {
  if (
    !message.detachedOwnerGeneration ||
    !message.turnId ||
    message.nativeId !== conversation.nativeId
  )
    return false;
  if (
    conversation.turns?.some(
      (turn) => turn.id === message.turnId && turn.finishedAt,
    )
  )
    return true;
  return conversation.tools.some((tool) => {
    if (tool.turnId !== message.turnId || tool.phase !== "completed")
      return false;
    const item = tool.details as Record<string, unknown> | undefined;
    return (
      item?.id === message.callId &&
      item.type === "mcpToolCall" &&
      item.server === messengerServerName &&
      item.tool === messengerToolName
    );
  });
}

export function messengerAnswerPrompt(
  id: string,
  question: MessengerQuestion,
  answer: MessengerAnswer,
): string {
  return `Cod question answer: ${JSON.stringify({
    questionId: id,
    prompt: question.prompt,
    answer,
  })}`;
}

export type MessengerInput = Pick<
  MessengerMessage,
  "text" | "final" | "question"
>;

export const messengerServerName = "cod_messenger";
export const messengerGuidance = [
  "Use send_message for user-visible replies and questions in Cod's asynchronous work chat with a person. Every post costs the reader attention.",
  "Work independently as long as practical and combine related findings into one update. Before sending, check that it conveys a useful outcome, a material change in direction, or a specific blocker, decision, or question that needs attention.",
  "Write in concise, natural work-chat language. Say what matters, why the reader is receiving it, and what action or decision they can take, if any. Skip routine progress, action narration, and details the reader does not need.",
  "A message can ask one question. Send the conclusion with final=true once you have a final outcome and no answer is needed. A message with a question must omit final or set it to false.",
].join(" ");
export const messengerMcpArgument = "--cod-messenger-mcp";
export const messengerStopArgument = "--cod-messenger-stop";
export const messengerTokenVariable = "COD_MESSENGER_OWNER";
export const messengerToolName = "send_message";

export type MessengerStopInput = {
  session_id: string;
  turn_id?: string;
  stop_hook_active?: boolean;
};
export type MessengerStopOutput = { decision?: "block"; reason?: string };

export interface MessengerMcpConfig {
  command: string;
  args: string[];
  env: Record<string, string>;
}
export const messengerToolSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    text: { type: "string", maxLength: 65_536 },
    final: { type: "boolean" },
    question: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "prompt"],
      properties: {
        kind: { enum: ["text", "single", "multiple"] },
        prompt: { type: "string", maxLength: 4_096 },
        options: {
          type: "array",
          maxItems: 12,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["id", "label"],
            properties: {
              id: { type: "string", maxLength: 128 },
              label: { type: "string", maxLength: 512 },
            },
          },
        },
        allowOther: { type: "boolean" },
      },
    },
  },
} as const;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}

function boundedText(value: unknown, limit: number, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit)
    throw new Error(`${label} must contain at most ${limit} characters`);
  return value;
}

function readQuestion(value: unknown): MessengerQuestion {
  const { kind, prompt, options, allowOther } = record(value);
  const title = boundedText(prompt, 4_096, "Question");
  if (kind === "text") {
    if (options !== undefined || allowOther !== undefined)
      throw new Error("A text question does not take choices");
    return { kind, prompt: title };
  }
  if (kind !== "single" && kind !== "multiple")
    throw new Error("Unknown question format");
  if (!Array.isArray(options) || !options.length || options.length > 12)
    throw new Error("Provide between one and twelve choices");
  if (allowOther !== undefined && typeof allowOther !== "boolean")
    throw new Error("allowOther must be a boolean");
  const choices = options.map((option: unknown) => {
    const { id, label } = record(option);
    return {
      id: boundedText(id, 128, "Choice ID"),
      label: boundedText(label, 512, "Choice label"),
    };
  });
  if (new Set(choices.map(({ id }) => id)).size !== choices.length)
    throw new Error("Choice IDs must be unique");
  return {
    kind,
    prompt: title,
    options: choices,
    allowOther: allowOther === true,
  };
}

export function readMessengerInput(value: unknown): MessengerInput {
  const { text, final, question } = record(value);
  if (final !== undefined && typeof final !== "boolean")
    throw new Error("final must be a boolean");
  if (question !== undefined && final === true)
    throw new Error("A final message cannot ask a question");
  const body =
    text === undefined && question !== undefined
      ? ""
      : boundedText(text, 65_536, "Message");
  return {
    text: body,
    final: final === true,
    ...(question !== undefined ? { question: readQuestion(question) } : {}),
  };
}

export function readMessengerAnswer(
  question: MessengerQuestion,
  value: unknown,
): MessengerAnswer {
  const { kind, text, selected, other } = record(value);
  if (kind !== question.kind) throw new Error("The answer format has changed");
  if (kind === "text") {
    if (selected !== undefined || other !== undefined)
      throw new Error("A text answer does not take choices");
    return { kind, text: boundedText(text, 16_384, "Answer") };
  }
  if (
    question.kind === "text" ||
    text !== undefined ||
    !Array.isArray(selected)
  )
    throw new Error("Select an available choice");
  const choices = new Set(question.options.map(({ id }) => id));
  const ids = new Set<unknown>(selected);
  if (selected.length !== ids.size || !selected.every((id) => choices.has(id)))
    throw new Error("Select only available choices");
  const custom =
    other === undefined
      ? undefined
      : boundedText(other, 16_384, "Other answer");
  if (custom !== undefined && !question.allowOther)
    throw new Error("This question does not allow an Other answer");
  const count = ids.size + Number(custom !== undefined);
  if (!count || (kind === "single" && count !== 1))
    throw new Error(
      kind === "single" ? "Select one answer" : "Select at least one answer",
    );
  return {
    kind: question.kind,
    selected: question.options.map(({ id }) => id).filter((id) => ids.has(id)),
    ...(custom !== undefined ? { other: custom } : {}),
  };
}

export function codexMessengerArguments(
  args: string[] | undefined,
  config: MessengerMcpConfig,
): string[] {
  const prefix = `mcp_servers.${messengerServerName}`;
  return [
    ...(args ?? ["app-server", "--stdio"]),
    ...Object.entries({
      command: config.command,
      args: config.args,
      env_vars: [messengerTokenVariable],
      "env.ELECTRON_RUN_AS_NODE": "1",
      "env.COD_SOCKET_PATH": config.env.COD_SOCKET_PATH,
      enabled_tools: [messengerToolName],
      [`tools.${messengerToolName}.approval_mode`]: "approve",
    }).flatMap(([key, value]) => [
      "-c",
      `${prefix}.${key}=${JSON.stringify(value)}`,
    ]),
  ];
}
