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
    };

export type MessengerAnswer =
  | { kind: "text"; text: string }
  | { kind: "single" | "multiple"; selected: string[]; other?: string };

export type MessengerQuestionItem = MessengerQuestion & {
  id: string;
  label: string;
};

export type MessengerGroupAnswer = {
  kind: "group";
  answers: Array<{ id: string; answer: MessengerAnswer }>;
};
export type MessengerAnswerValue = MessengerAnswer | MessengerGroupAnswer;

type MessengerAnswerState<Value> = {
  value: Value;
  submittedAt: string;
  delivery: "recorded" | "sending" | "delivered" | "uncertain";
};

interface MessengerMessageFields {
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
}

export interface MessengerMessage extends MessengerMessageFields {
  question?: MessengerQuestion;
  questions?: never;
  answer?: MessengerAnswerState<MessengerAnswer>;
}

export interface GroupedMessengerMessage extends MessengerMessageFields {
  question?: never;
  questions: MessengerQuestionItem[];
  answer?: MessengerAnswerState<MessengerGroupAnswer>;
}

export type MessengerEntry = MessengerMessage | GroupedMessengerMessage;
type QuestionFields = Pick<MessengerEntry, "question" | "questions">;

export function detachedMessengerQuestionEnded(
  conversation: ConversationState,
  message: MessengerEntry,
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

export function messengerSavedAnswerPrompt(
  message: MessengerEntry,
): string | undefined {
  if (message.questions) {
    if (!message.answer) return;
    const { answers } = message.answer.value;
    if (
      answers.length !== message.questions.length ||
      message.questions.some(({ id }, index) => id !== answers[index]?.id)
    )
      return;
    return `Cod question answer: ${JSON.stringify({
      questionId: message.id,
      answers: message.questions.map(({ id, prompt }, index) => ({
        id,
        prompt,
        answer: answers[index]?.answer,
      })),
    })}`;
  }
  if (message.question && message.answer)
    return messengerAnswerPrompt(
      message.id,
      message.question,
      message.answer.value,
    );
}

export type MessengerInput =
  | Pick<MessengerMessage, "text" | "final" | "question" | "questions">
  | Pick<GroupedMessengerMessage, "text" | "final" | "question" | "questions">;

export const messengerServerName = "cod_messenger";
export const messengerGuidance = [
  "Use send_message for user-visible replies and questions in Cod's asynchronous work chat with a person. The reader sees only send_message posts.",
  "For a substantial request, send a brief first message with send_message before implementation. Say what you understand the user wants and how you plan to approach it. If you disagree, explain the concrete concern and recommend an alternative. Ask up front if the answer would change your approach. Proceed without waiting for routine confirmation.",
  "If you can answer immediately, send just the answer. After the first message, combine related findings into concise updates only when an outcome, change of direction, blocker or decision matters to the reader. Skip routine progress, repeated acknowledgments and action narration.",
  "Before marking a reply final, include the complete answer and every promised item in those posts. Never substitute ellipses for requested content.",
  "Use question for one question or questions for two to four related questions answered together. Give each grouped question a stable ID and short tab label. A message with a question must omit final or set it to false. Send the conclusion with final=true once you have a final outcome and no answer is needed.",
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
const messengerQuestionProperties = {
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
  allowOther: {
    type: "boolean",
    description: "Choice questions always accept a custom answer.",
  },
} as const;

export const messengerToolSchema = {
  type: "object",
  additionalProperties: false,
  not: { required: ["question", "questions"] },
  properties: {
    text: { type: "string", maxLength: 65_536 },
    final: { type: "boolean" },
    question: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "prompt"],
      properties: messengerQuestionProperties,
    },
    questions: {
      type: "array",
      minItems: 2,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "label", "kind", "prompt"],
        properties: {
          ...messengerQuestionProperties,
          id: { type: "string", maxLength: 128 },
          label: { type: "string", maxLength: 24 },
        },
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
  return { kind, prompt: title, options: choices };
}

function boundedGroup(value: unknown, label: string): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > 65_536)
    throw new Error(`${label} exceeds 64 KiB`);
}

export function readMessengerInput(value: unknown): MessengerInput {
  const { text, final, question, questions } = record(value);
  if (final !== undefined && typeof final !== "boolean")
    throw new Error("final must be a boolean");
  if (question !== undefined && questions !== undefined)
    throw new Error("Use either question or questions");
  const asking = question !== undefined || questions !== undefined;
  if (asking && final === true)
    throw new Error("A final message cannot ask a question");
  const body =
    text === undefined && asking ? "" : boundedText(text, 65_536, "Message");
  const post = { text: body, final: final === true };
  if (questions === undefined)
    return question === undefined
      ? post
      : { ...post, question: readQuestion(question) };
  if (!Array.isArray(questions) || questions.length < 2 || questions.length > 4)
    throw new Error("Provide between two and four questions");
  const items = questions.map((item: unknown) => {
    const entry = record(item);
    if ("question" in entry || "questions" in entry)
      throw new Error("Question groups cannot be nested");
    const { id, label } = entry;
    return {
      id: boundedText(id, 128, "Question ID"),
      label: boundedText(label, 24, "Question label"),
      ...readQuestion(item),
    };
  });
  if (new Set(items.map(({ id }) => id)).size !== items.length)
    throw new Error("Question IDs must be unique");
  boundedGroup(items, "Questions");
  return { ...post, questions: items };
}

export function readMessengerAnswerValue(
  message: QuestionFields,
  value: unknown,
): MessengerAnswerValue {
  if (!message.questions) {
    if (!message.question) throw new Error("This message has no question");
    return readMessengerAnswer(message.question, value);
  }
  const { kind, answers } = record(value);
  if (
    kind !== "group" ||
    !Array.isArray(answers) ||
    answers.length !== message.questions.length
  )
    throw new Error("Answer every question in the group");
  const values = new Map<string, unknown>();
  for (const entry of answers) {
    const { id, answer } = record(entry);
    if (typeof id !== "string" || values.has(id))
      throw new Error("Answer each question exactly once");
    values.set(id, answer);
  }
  const ordered = message.questions.map((question) => {
    if (!values.has(question.id))
      throw new Error("The answer does not match these questions");
    return {
      id: question.id,
      answer: readMessengerAnswer(question, values.get(question.id)),
    };
  });
  boundedGroup(ordered, "Answers");
  return { kind, answers: ordered };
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
