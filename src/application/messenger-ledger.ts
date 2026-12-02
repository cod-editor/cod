import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { marked } from "marked";
import { readMessengerAnswer, readMessengerInput } from "../messenger.ts";
import type {
  MessengerMessage,
  ReviewApprovalProof,
  ReviewApprovalTarget,
} from "../messenger.ts";
import type { ConversationState } from "../types";
import type {
  DetachedFinalReceipt,
  DetachedQuestion,
} from "../providers/detached-messenger";
import type { ApplicationStateStore } from "./state.ts";
import type { ImageAttachment } from "../providers/types";
import type { WorkspaceRow } from "./sqlite-state-rows.ts";

export interface MessengerSource {
  nativeId: string;
  callId: string;
  finalCoverage?: { turnId: string; inputId: string };
}

export type AnswerDelivery = NonNullable<
  MessengerMessage["answer"]
>["delivery"];

export type ReadWorkspaceImage = (
  workspaceId: string,
  path: string,
) => Promise<ImageAttachment>;

function messengerImageReferences(text: string): string[] {
  const references = new Set<string>();
  marked.walkTokens(marked.lexer(text), (token) => {
    if (token.type === "image") references.add(token.href);
  });
  if (references.size > 8) throw new Error("At most 8 images may be attached");
  return [...references];
}

function imagePath(reference: string): string {
  const path = decodeURIComponent(reference);
  if (
    !path ||
    path.length > 4_096 ||
    /^(?:~\/|[a-z][a-z\d+.-]*:|\/)|[\\\0?#]/i.test(path) ||
    path.split("/").includes("..")
  )
    throw new Error(
      "Messenger images require workspace-relative file references",
    );
  return path;
}

export class MessengerLedger {
  private readonly store: Pick<
    ApplicationStateStore,
    "change" | "conversation"
  >;
  private readonly readWorkspaceImage?: ReadWorkspaceImage;
  constructor(
    store: Pick<ApplicationStateStore, "change" | "conversation">,
    readWorkspaceImage?: ReadWorkspaceImage,
  ) {
    this.store = store;
    this.readWorkspaceImage = readWorkspaceImage;
  }

  publish(
    conversationId: string,
    source: MessengerSource,
    value: unknown,
    assertOwner: () => void,
    reviewApproval?: ReviewApprovalTarget,
  ): Promise<MessengerMessage> {
    const input = readMessengerInput(value);
    if (!source.callId || source.callId.length > 256)
      throw new Error("Missing native tool call identity");
    const messengerImages: WorkspaceRow[] = [];
    return this.store.change(
      async () => {
        assertOwner();
        const conversation = this.store.conversation(conversationId);
        if (!source.nativeId || conversation.nativeId !== source.nativeId)
          throw new Error("The agent session changed");
        if (
          reviewApproval &&
          (reviewApproval.conversationId !== conversation.id ||
            reviewApproval.workspaceId !== conversation.workspaceId ||
            input.question?.kind !== "single" ||
            input.question.allowOther ||
            !isDeepStrictEqual(input.question.options, [
              { id: "approve", label: "Approve" },
              { id: "keep-open", label: "Keep open" },
            ]))
        )
          throw new Error("Invalid Review approval question");
        const messages = (conversation.messengerMessages ??= []);
        const previous = messages.find(
          (message) =>
            message.nativeId === source.nativeId &&
            message.callId === source.callId,
        );
        if (previous) {
          if (
            previous.text !== input.text ||
            previous.final !== input.final ||
            !isDeepStrictEqual(previous.question, input.question) ||
            !isDeepStrictEqual(previous.reviewApproval, reviewApproval)
          )
            throw new Error("The native tool call was already used");
          return structuredClone(previous);
        }
        const turn = conversation.turns?.at(-1);
        const activeTurnId = turn?.finishedAt ? undefined : turn?.id;
        const coverage = source.finalCoverage;
        const id = randomUUID();
        const images: NonNullable<MessengerMessage["images"]> = [];
        if (this.readWorkspaceImage) {
          const references = messengerImageReferences(input.text);
          const paths = references.map(imagePath);
          const workspaceId = conversation.workspaceId;
          let bytes = 0;
          for (const [index, reference] of references.entries()) {
            const image = await this.readWorkspaceImage(
              workspaceId,
              paths[index]!,
            );
            bytes += Buffer.byteLength(image.data, "base64");
            if (bytes > 20 * 1024 * 1024)
              throw new Error("Attachments exceed 20 MB");
            const imageId = randomUUID();
            images.push({ id: imageId, reference });
            messengerImages.push({
              kind: "messenger-image",
              id: JSON.stringify([conversationId, id, imageId]),
              position: 0,
              body: image,
            });
          }
          if (images.length) {
            assertOwner();
            if (
              !activeTurnId ||
              turn?.finishedAt ||
              conversation.turns?.at(-1) !== turn ||
              conversation.workspaceId !== workspaceId
            )
              throw new Error("The agent turn changed while preparing images");
          }
        }
        const message = {
          id,
          nativeId: source.nativeId,
          callId: source.callId,
          turnId: activeTurnId,
          ...(input.final &&
          coverage?.turnId === activeTurnId &&
          coverage?.inputId
            ? { coveredInputId: coverage.inputId }
            : {}),
          order: this.nextOrder(conversation),
          postedAt: new Date().toISOString(),
          ...input,
          ...(images.length ? { images } : {}),
          ...(reviewApproval ? { reviewApproval } : {}),
        };
        messages.push(message);
        return structuredClone(message);
      },
      { messengerImages },
    );
  }

  private nextOrder(conversation: ConversationState) {
    return (
      Math.max(
        0,
        ...conversation.messages.map(({ order }) => order),
        ...conversation.tools.map(({ order }) => order),
        ...(conversation.messengerMessages ?? []).map(({ order }) => order),
      ) + 1
    );
  }

  importDetachedFinal(
    conversation: ConversationState,
    generation: string,
    receipt: DetachedFinalReceipt,
  ): boolean {
    const turn = conversation.turns?.find(({ id }) => id === receipt.turnId);
    if (
      receipt.state !== "completed" ||
      receipt.conversationId !== conversation.id ||
      receipt.generation !== generation ||
      receipt.nativeId !== conversation.nativeId ||
      !turn ||
      turn.acceptedInputId !== receipt.inputId ||
      (turn.finishedAt && turn.outcome !== "completed")
    )
      return false;
    const input = readMessengerInput({ text: receipt.text, final: true });
    const messages = (conversation.messengerMessages ??= []);
    const previous = messages.find(
      ({ nativeId, callId }) =>
        nativeId === receipt.nativeId && callId === receipt.callId,
    );
    if (previous)
      return (
        previous.id === receipt.messageId &&
        previous.coveredInputId === receipt.inputId &&
        previous.text === input.text
      );
    messages.push({
      id: receipt.messageId,
      nativeId: receipt.nativeId,
      callId: receipt.callId,
      turnId: turn.id,
      coveredInputId: receipt.inputId,
      order: this.nextOrder(conversation),
      postedAt: receipt.postedAt,
      ...input,
    });
    turn.messengerCompletion = { inputId: receipt.inputId, state: "covered" };
    return true;
  }

  importDetachedQuestion(
    conversation: ConversationState,
    generation: string,
    receipt: DetachedQuestion,
  ): boolean {
    const turn = conversation.turns?.at(-1);
    if (
      receipt.conversationId !== conversation.id ||
      receipt.generation !== generation ||
      receipt.nativeId !== conversation.nativeId ||
      !turn ||
      turn.finishedAt ||
      turn.id !== receipt.turnId ||
      turn.acceptedInputId !== receipt.inputId
    )
      return false;
    const input = readMessengerInput({
      text: receipt.text,
      question: receipt.question,
    });
    const messages = (conversation.messengerMessages ??= []);
    const previous = messages.find(
      ({ nativeId, callId }) =>
        nativeId === receipt.nativeId && callId === receipt.callId,
    );
    if (previous)
      return (
        previous.id === receipt.messageId &&
        previous.detachedOwnerGeneration === generation &&
        previous.text === input.text &&
        isDeepStrictEqual(previous.question, input.question)
      );
    messages.push({
      id: receipt.messageId,
      nativeId: receipt.nativeId,
      callId: receipt.callId,
      turnId: turn.id,
      detachedOwnerGeneration: generation,
      order: this.nextOrder(conversation),
      postedAt: receipt.postedAt,
      ...input,
    });
    return true;
  }

  confirmDetachedQuestion(
    conversation: ConversationState,
    generation: string,
    messageId: string,
  ): boolean {
    const entry = conversation.messengerMessages?.find(
      (message) =>
        message.id === messageId &&
        message.nativeId === conversation.nativeId &&
        message.detachedOwnerGeneration === generation,
    );
    if (
      !entry?.answer ||
      !["sending", "uncertain"].includes(entry.answer.delivery)
    )
      return false;
    entry.answer.delivery = "delivered";
    return true;
  }

  async requireReviewApproval(
    target: ReviewApprovalTarget,
    messageId: string,
  ): Promise<ReviewApprovalProof> {
    const conversation = this.store.conversation(target.conversationId);
    const message = this.find(target.conversationId, messageId);
    const answer = message.answer;
    if (
      message.nativeId !== conversation.nativeId ||
      target.workspaceId !== conversation.workspaceId ||
      !isDeepStrictEqual(message.reviewApproval, target) ||
      answer?.value.kind !== "single" ||
      !isDeepStrictEqual(answer.value.selected, ["approve"])
    )
      throw new Error("No explicit approval for this Review round");
    return {
      ...target,
      questionId: message.id,
      approvedAt: answer.submittedAt,
    };
  }

  hasFinal(conversationId: string, turnId: string, inputId: string): boolean {
    const conversation = this.store.conversation(conversationId);
    return (
      conversation.messengerMessages?.some(
        (message) =>
          message.final &&
          message.nativeId === conversation.nativeId &&
          message.turnId === turnId &&
          message.coveredInputId === inputId,
      ) ?? false
    );
  }

  answer(
    conversationId: string,
    messageId: string,
    value: unknown,
  ): Promise<MessengerMessage> {
    return this.store.change(() => {
      const message = this.find(conversationId, messageId);
      if (!message.question) throw new Error("This message has no question");
      const answer = readMessengerAnswer(message.question, value);
      if (message.answer) {
        if (!isDeepStrictEqual(message.answer.value, answer))
          throw new Error("An answer was already saved");
      } else {
        message.answer = {
          value: answer,
          submittedAt: new Date().toISOString(),
          delivery: "recorded",
        };
      }
      return structuredClone(message);
    });
  }

  delivery(
    conversationId: string,
    messageId: string,
    expected: AnswerDelivery,
    next: AnswerDelivery,
  ): Promise<boolean> {
    return this.store.change(() => {
      const message = this.find(conversationId, messageId);
      if (message.answer?.delivery !== expected) return false;
      message.answer.delivery = next;
      return true;
    });
  }

  private find(conversationId: string, messageId: string): MessengerMessage {
    const conversation = this.store.conversation(conversationId);
    const message = conversation.messengerMessages?.find(
      (candidate) =>
        candidate.id === messageId &&
        candidate.nativeId === conversation.nativeId,
    );
    if (!message) throw new Error("Message not found in this agent session");
    return message;
  }
}
