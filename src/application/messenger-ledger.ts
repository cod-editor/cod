import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  messengerImageFailure,
  messengerImagePath,
  messengerImageReferences,
} from "./messenger-media.ts";
import { maximumWorkspaceImageBytes } from "./workspace-image.ts";
import {
  matchesCodexMessengerCall,
  nextConversationOrder,
  readMessengerAnswerValue,
  readMessengerInput,
} from "../messenger.ts";
import type { MessengerAnswerValue, MessengerEntry } from "../messenger.ts";
import type { ConversationState } from "../types";
import type {
  DetachedFinalReceipt,
  DetachedPlainPost,
  DetachedQuestion,
  DetachedQuestionJournal,
} from "../providers/detached-messenger";
import type { LocalOwnerCursor } from "../providers/local-owner-protocol";
import type { ApplicationStateStore } from "./state.ts";
import type { ImageAttachment } from "../providers/types";
import type { WorkspaceRow } from "./sqlite-state-rows.ts";

export interface MessengerSource {
  nativeId: string;
  callId: string;
  finalCoverage?: { turnId: string; inputId: string };
  codexStart?: { turnId: string; inputId?: string };
}

export type AnswerDelivery = NonNullable<MessengerEntry["answer"]>["delivery"];

function saveAnswer(
  message: MessengerEntry,
  value: MessengerAnswerValue,
  submittedAt: string,
  delivery: AnswerDelivery,
): void {
  if (message.questions) {
    if (value.kind !== "group")
      throw new Error("The answer format has changed");
    message.answer = { value, submittedAt, delivery };
  } else {
    if (value.kind === "group")
      throw new Error("The answer format has changed");
    message.answer = { value, submittedAt, delivery };
  }
}

export type ReadWorkspaceImage = (
  workspaceId: string,
  path: string,
) => Promise<ImageAttachment>;

export class MessengerLedger {
  private readonly store: Pick<
    ApplicationStateStore,
    "change" | "conversation" | "edit"
  >;
  private readonly readWorkspaceImage?: ReadWorkspaceImage;
  constructor(
    store: Pick<ApplicationStateStore, "change" | "conversation" | "edit">,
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
  ): Promise<MessengerEntry> {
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
        const previous = conversation.messengerMessages?.find(
          (message) =>
            message.nativeId === source.nativeId &&
            message.callId === source.callId,
        );
        if (previous) {
          if (
            previous.text !== input.text ||
            previous.final !== input.final ||
            !isDeepStrictEqual(previous.question, input.question) ||
            !isDeepStrictEqual(previous.questions, input.questions)
          )
            throw new Error("The native tool call was already used");
          return structuredClone(previous);
        }
        const turn = conversation.turns?.at(-1);
        const activeTurnId = turn?.finishedAt ? undefined : turn?.id;
        const coverage = source.finalCoverage;
        const id = randomUUID();
        const images: NonNullable<MessengerEntry["images"]> = [];
        if (this.readWorkspaceImage) {
          const references = messengerImageReferences(input.text);
          const workspaceId = conversation.workspaceId;
          let bytes = 0;
          for (const reference of references) {
            let image;
            try {
              image = await this.readWorkspaceImage(
                workspaceId,
                messengerImagePath(reference),
              );
            } catch (error) {
              throw messengerImageFailure(reference, error);
            }
            bytes += Buffer.byteLength(image.data, "base64");
            if (bytes > maximumWorkspaceImageBytes)
              throw messengerImageFailure(
                reference,
                new Error("Attachments exceed 20 MB"),
              );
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
        if (
          source.codexStart &&
          (source.codexStart.turnId !== activeTurnId ||
            source.codexStart.inputId !== turn?.acceptedInputId)
        )
          throw new Error(
            "The native Messenger call does not cover the current accepted input",
          );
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
          order: nextConversationOrder(conversation),
          postedAt: new Date().toISOString(),
          ...input,
          ...(images.length ? { images } : {}),
        };
        this.store.edit(conversation, () => {
          conversation.messengerMessages = [
            ...(conversation.messengerMessages ?? []),
            message,
          ];
        });
        return structuredClone(message);
      },
      { messengerImages },
    );
  }

  importDetachedFinal(
    conversation: ConversationState,
    generation: string,
    receipt: DetachedFinalReceipt,
  ): boolean {
    const turns = conversation.turns ?? [];
    const turnIndex = turns.findIndex(({ id }) => id === receipt.turnId);
    const turn = turns[turnIndex];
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
    const messages = conversation.messengerMessages ?? [];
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
    let order = nextConversationOrder(conversation);
    if (receipt.media && turnIndex < turns.length - 1) {
      const laterTurns = new Set(
        turns.slice(turnIndex + 1).map(({ id }) => id),
      );
      // A recovered final still belongs before the user starts a later turn.
      for (const message of conversation.messages)
        if (
          message.role === "user" &&
          message.turnId &&
          laterTurns.has(message.turnId)
        )
          order = Math.min(order, message.order - 0.5);
    }
    conversation.messengerMessages = [
      ...messages,
      {
        id: receipt.messageId,
        nativeId: receipt.nativeId,
        callId: receipt.callId,
        turnId: turn.id,
        coveredInputId: receipt.inputId,
        order,
        postedAt: receipt.postedAt,
        ...input,
      },
    ];
    turn.messengerCompletion = { inputId: receipt.inputId, state: "covered" };
    return true;
  }

  importDetachedPlainPost(
    conversation: ConversationState,
    generation: string,
    post: DetachedPlainPost,
  ): boolean {
    const turns = conversation.turns ?? [];
    const turnIndex = turns.findIndex(({ id }) => id === post.turnId);
    const turn = turns[turnIndex];
    if (
      post.conversationId !== conversation.id ||
      // A detached owner retains its launch workspace when the chat moves.
      // Only text tied to this chat’s own Messenger call can follow it.
      (post.workspaceId !== conversation.workspaceId &&
        (post.media ||
          !conversation.tools.some((tool) =>
            matchesCodexMessengerCall(tool, post),
          ))) ||
      post.generation !== generation ||
      conversation.provider !== "codex" ||
      post.nativeId !== conversation.nativeId ||
      !post.inputId ||
      !post.nativeTurnId ||
      !turn
    )
      return false;
    const nativeSessionPrefix = `codex/${post.nativeId}/`;
    const nativeTurnPrefix = nativeSessionPrefix + post.nativeTurnId + "/";
    const inputMessage = conversation.messages.find(
      (message) =>
        message.role === "user" &&
        message.turnId === turn.id &&
        (message.id === post.inputId || message.post?.id === post.inputId),
    );
    const nativeInputId =
      inputMessage?.nativeMessageId ??
      (inputMessage?.id.startsWith(nativeSessionPrefix)
        ? inputMessage.id
        : undefined);
    if (
      (nativeInputId && !nativeInputId.startsWith(nativeTurnPrefix)) ||
      (turn.acceptedInputId !== post.inputId && !nativeInputId)
    )
      return false;
    const input = readMessengerInput({ text: post.text, final: post.final });
    const coveredInputId = post.final ? post.inputId : undefined;
    const messages = conversation.messengerMessages ?? [];
    const previous = messages.find(
      ({ nativeId, callId, turnId }) =>
        nativeId === post.nativeId &&
        callId === post.callId &&
        turnId === turn.id,
    );
    if (previous)
      return (
        previous.id === post.messageId &&
        previous.final === input.final &&
        previous.coveredInputId === coveredInputId &&
        !previous.question &&
        !previous.questions &&
        previous.text === input.text &&
        isDeepStrictEqual(previous.images, post.media?.images)
      );
    const laterTurns = new Set(turns.slice(turnIndex + 1).map(({ id }) => id));
    let before = Infinity;
    for (const message of conversation.messages) {
      if (message.role !== "user" || !message.turnId) continue;
      if (
        laterTurns.has(message.turnId) ||
        (message.turnId === turn.id &&
          inputMessage &&
          message.order > inputMessage.order)
      )
        before = Math.min(before, message.order);
    }
    for (const message of messages)
      if (
        message.turnId === turn.id &&
        (message.postedAt > post.postedAt ||
          (message.final && message.postedAt === post.postedAt))
      )
        before = Math.min(before, message.order);
    let order = nextConversationOrder(conversation);
    if (Number.isFinite(before)) {
      const previousOrder = messages.reduce(
        (latest, message) =>
          message.turnId === turn.id && message.order < before
            ? Math.max(latest, message.order)
            : latest,
        before - 1,
      );
      order = (previousOrder + before) / 2;
    }
    conversation.messengerMessages = [
      ...messages,
      {
        ...input,
        id: post.messageId,
        nativeId: post.nativeId,
        callId: post.callId,
        turnId: turn.id,
        ...(coveredInputId && { coveredInputId }),
        ...(post.media && { images: post.media.images }),
        order,
        postedAt: post.postedAt,
      },
    ];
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
      text: receipt.text === "" ? undefined : receipt.text,
      question: receipt.question,
      questions: receipt.questions,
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
        isDeepStrictEqual(previous.question, input.question) &&
        isDeepStrictEqual(previous.questions, input.questions)
      );
    messages.push({
      id: receipt.messageId,
      nativeId: receipt.nativeId,
      callId: receipt.callId,
      turnId: turn.id,
      detachedOwnerGeneration: generation,
      order: nextConversationOrder(conversation),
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

  recoverDetachedQuestion(
    conversation: ConversationState,
    cursor: LocalOwnerCursor,
    journal: DetachedQuestionJournal,
  ): boolean {
    const { question, answer } = journal;
    if (
      question.conversationId !== conversation.id ||
      question.generation !== cursor.generation ||
      question.nativeId !== conversation.nativeId
    )
      return false;
    const imported =
      journal.sequence > cursor.sequence &&
      this.importDetachedQuestion(conversation, cursor.generation, question);
    if (
      !answer ||
      !["sending", "delivered"].includes(answer.delivery) ||
      !Number.isFinite(Date.parse(answer.submittedAt))
    )
      return imported;
    const message = conversation.messengerMessages?.find(
      (candidate) =>
        candidate.id === question.messageId &&
        candidate.callId === question.callId &&
        candidate.turnId === question.turnId &&
        candidate.nativeId === question.nativeId &&
        candidate.detachedOwnerGeneration === cursor.generation,
    );
    if (!message || message.answer?.delivery === "delivered") return imported;
    const value = readMessengerAnswerValue(message, answer.value);
    if (message.answer && !isDeepStrictEqual(message.answer.value, value))
      return imported;
    saveAnswer(
      message,
      value,
      message.answer?.submittedAt ?? answer.submittedAt,
      answer.delivery === "delivered" ? "delivered" : "uncertain",
    );
    return true;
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

  answer(conversationId: string, messageId: string, value: unknown) {
    return this.store.change(() => {
      const message = this.find(conversationId, messageId);
      const answer = readMessengerAnswerValue(message, value);
      const newlyRecorded = !message.answer;
      if (message.answer) {
        if (!isDeepStrictEqual(message.answer.value, answer))
          throw new Error("An answer was already saved");
      } else {
        this.store.edit(message, () =>
          saveAnswer(message, answer, new Date().toISOString(), "recorded"),
        );
      }
      return { saved: structuredClone(message), newlyRecorded };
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
      const { answer } = message;
      this.store.edit(answer, () => {
        answer.delivery = next;
      });
      return true;
    });
  }

  private find(conversationId: string, messageId: string): MessengerEntry {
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
