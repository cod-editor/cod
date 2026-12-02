import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readMessengerAnswer, readMessengerInput } from "../messenger.ts";
import type { MessengerMessage } from "../messenger.ts";
import type { ApplicationStateStore } from "./state.ts";

export interface MessengerSource {
  nativeId: string;
  callId: string;
}

export type AnswerDelivery = NonNullable<
  MessengerMessage["answer"]
>["delivery"];

export class MessengerLedger {
  private readonly store: Pick<
    ApplicationStateStore,
    "change" | "conversation"
  >;
  constructor(store: Pick<ApplicationStateStore, "change" | "conversation">) {
    this.store = store;
  }

  publish(
    conversationId: string,
    source: MessengerSource,
    value: unknown,
    assertOwner: () => void,
  ): Promise<MessengerMessage> {
    const input = readMessengerInput(value);
    if (!source.callId || source.callId.length > 256)
      throw new Error("Missing native tool call identity");
    return this.store.change(() => {
      assertOwner();
      const conversation = this.store.conversation(conversationId);
      if (!source.nativeId || conversation.nativeId !== source.nativeId)
        throw new Error("The agent session changed");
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
          !isDeepStrictEqual(previous.question, input.question)
        )
          throw new Error("The native tool call was already used");
        return structuredClone(previous);
      }
      const turn = conversation.turns?.at(-1);
      const message = {
        id: randomUUID(),
        nativeId: source.nativeId,
        callId: source.callId,
        turnId: turn?.finishedAt ? undefined : turn?.id,
        order:
          Math.max(
            0,
            ...conversation.messages.map(({ order }) => order),
            ...conversation.tools.map(({ order }) => order),
            ...messages.map(({ order }) => order),
          ) + 1,
        postedAt: new Date().toISOString(),
        ...input,
      };
      messages.push(message);
      return structuredClone(message);
    });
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
