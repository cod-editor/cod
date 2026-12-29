import { messengerStop } from "../../plugins/cod/messenger.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../application/request";
import { messengerImageReferences } from "../application/messenger-media";
import {
  captureDetachedMedia,
  checkpointDetachedMedia,
  removeDetachedMedia,
  type DetachedMedia,
} from "./detached-media";
import {
  readMessengerInput,
  readMessengerAnswerValue,
  type MessengerAnswerValue,
  type MessengerQuestion,
  type MessengerQuestionItem,
} from "../messenger";
import type { NativeAdapter } from "./adapter";
import type { ProviderEvent } from "./types";

export const detachedMessengerFixture = "COD_TEST_DETACHED_MESSENGER";
export type DetachedInput = { turnId: string; inputId: string };

export interface DetachedFinalReceipt extends DetachedInput {
  conversationId: string;
  generation: string;
  nativeId: string;
  nativeTurnId: string;
  callId: string;
  messageId: string;
  postedAt: string;
  text: string;
  state: "pending" | "completed";
  media?: DetachedMedia;
}

export interface DetachedStopReceipt extends DetachedInput {
  conversationId: string;
  generation: string;
  nativeId: string;
  nativeTurnId: string;
  completedAt: number;
}

export interface DetachedPlainPost extends Omit<
  DetachedFinalReceipt,
  "state" | "media"
> {
  workspaceId: string;
  // A final already acknowledged for a previous input in the same native turn.
  final?: true;
  media?: DetachedMedia;
}

export interface DetachedPlainCheckpoint extends DetachedPlainPost {
  sequence: number;
}

export interface DetachedQuestion extends DetachedInput {
  conversationId: string;
  generation: string;
  nativeId: string;
  nativeTurnId: string;
  callId: string;
  messageId: string;
  postedAt: string;
  text: string;
  question?: MessengerQuestion;
  questions?: MessengerQuestionItem[];
}

export interface DetachedQuestionJournal {
  sequence: number;
  question: DetachedQuestion;
  answer?: {
    value: MessengerAnswerValue;
    submittedAt: string;
    delivery: "sending" | "delivered";
  };
}

type QuestionReply = { messageId: string; answer: MessengerAnswerValue };
type PendingQuestion = {
  receipt: DetachedQuestion;
  response: Promise<QuestionReply>;
  resolve(reply: QuestionReply): void;
  reject(error: Error): void;
};

function receiptFile(
  profile: string,
  id: string,
  generation: string,
  question = false,
) {
  const name = createHash("sha256")
    .update(JSON.stringify([id, generation]))
    .digest("hex");
  return path.join(
    profile,
    "detached-messenger",
    question ? name + ".question" : name,
  );
}

function saveReceipt(file: string, receipt: object): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file + ".pending", JSON.stringify(receipt), { mode: 0o600 });
  renameSync(file + ".pending", file);
}

export function readDetachedQuestion(
  profile: string,
  id: string,
  generation: string,
): DetachedQuestionJournal | undefined {
  try {
    const journal = JSON.parse(
      readFileSync(receiptFile(profile, id, generation, true), "utf8"),
    ) as DetachedQuestionJournal;
    if (
      Number.isSafeInteger(journal.sequence) &&
      journal.sequence > 0 &&
      journal.question?.conversationId === id &&
      journal.question.generation === generation
    )
      return journal;
  } catch {
    // Missing or malformed records cannot establish a receipt.
  }
}

export function readDetachedFinal(
  profile: string,
  id: string,
  generation: string,
): DetachedFinalReceipt | undefined {
  try {
    return JSON.parse(
      readFileSync(receiptFile(profile, id, generation), "utf8"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function readDetachedStop(
  profile: string,
  id: string,
  generation: string,
): DetachedStopReceipt | undefined {
  try {
    const receipt = JSON.parse(
      readFileSync(receiptFile(profile, id, generation) + ".stop", "utf8"),
    ) as DetachedStopReceipt;
    if (
      receipt?.conversationId === id &&
      receipt.generation === generation &&
      [
        receipt.turnId,
        receipt.inputId,
        receipt.nativeId,
        receipt.nativeTurnId,
      ].every((field) => typeof field === "string" && field.length > 0) &&
      Number.isFinite(receipt.completedAt)
    )
      return receipt;
  } catch {
    // Missing or malformed records do not establish native completion.
  }
}

function plainPostDirectory(profile: string, id: string, generation: string) {
  return receiptFile(profile, id, generation) + ".posts";
}

function plainPostFile(profile: string, post: DetachedPlainPost) {
  const key = createHash("sha256")
    .update(JSON.stringify([post.nativeId, post.nativeTurnId, post.callId]))
    .digest("hex");
  return path.join(
    plainPostDirectory(profile, post.conversationId, post.generation),
    key + ".json",
  );
}

export async function readDetachedPlainPosts(
  profile: string,
  id: string,
  generation: string,
): Promise<DetachedPlainCheckpoint[]> {
  const directory = plainPostDirectory(profile, id, generation);
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const posts: DetachedPlainCheckpoint[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/.test(entry.name)) continue;
    try {
      const file = path.join(directory, entry.name);
      if ((await stat(file)).size > 512 * 1024) continue;
      const post = JSON.parse(
        await readFile(file, "utf8"),
      ) as DetachedPlainCheckpoint;
      if (
        post?.conversationId === id &&
        post.generation === generation &&
        (post.final === undefined || post.final === true) &&
        (!post.media ||
          (post.final && post.media.workspaceId === post.workspaceId)) &&
        [
          post.workspaceId,
          post.nativeId,
          post.nativeTurnId,
          post.turnId,
          post.inputId,
          post.callId,
          post.messageId,
          post.postedAt,
          post.text,
        ].every((field) => typeof field === "string" && field.length > 0) &&
        Number.isSafeInteger(post.sequence) &&
        post.sequence > 0 &&
        file === plainPostFile(profile, post)
      )
        posts.push(post);
    } catch {
      // A missing or malformed checkpoint has no authority over other posts.
    }
  }
  return posts.sort((a, b) => a.sequence - b.sequence);
}

export async function removeDetachedPlainPost(
  profile: string,
  post: DetachedPlainPost,
): Promise<void> {
  await unlink(plainPostFile(profile, post)).catch(() => undefined);
}

export class DetachedMessenger {
  private input?: DetachedInput;
  private steers = new Map<
    string,
    { nativeTurnId: string; localTurnId: string }
  >();
  private acceptedSteer = false;
  private stopCancelled = false;
  private stopInput?: DetachedInput & {
    nativeTurnId: string;
    reminded: boolean;
  };
  private calls = new Map<string, string>();
  private plainPosts = new Map<string, DetachedPlainPost>();
  private receipt?: DetachedFinalReceipt;
  private question?: PendingQuestion;
  private questionJournal?: DetachedQuestionJournal;

  constructor(
    private readonly profile: string,
    private readonly conversationId: string,
    private readonly generation: string,
    private readonly adapter: NativeAdapter,
    readonly token: string,
    private readonly workspaceId: string,
    private readonly publish: (event: ProviderEvent) => void,
    private readonly managedMessaging = false,
  ) {}

  beginManagedTurn(): void {
    this.steers.clear();
    this.stopCancelled = false;
    this.stopInput = undefined;
  }

  accept(input: DetachedInput) {
    this.cancelQuestion();
    this.input = input;
    this.acceptedSteer = false;
    this.calls.clear();
    this.plainPosts.clear();
    this.receipt = undefined;
  }

  expectSteer(inputId: string, nativeTurnId: unknown, steering: unknown) {
    const target = object(steering);
    const localTurnId = target.localTurnId;
    if (
      typeof nativeTurnId === "string" &&
      nativeTurnId &&
      target.nativeTurnId === nativeTurnId &&
      typeof localTurnId === "string" &&
      localTurnId
    )
      this.steers.set(inputId, { nativeTurnId, localTurnId });
  }

  discardSteer(inputId: string) {
    this.steers.delete(inputId);
  }

  observe(event: ProviderEvent): DetachedFinalReceipt | undefined {
    if (event.type === "turn-started" && !event.managedInputId)
      this.beginManagedTurn();
    if (
      event.type === "text" &&
      event.role === "user" &&
      !event.replay &&
      event.nativeId === this.adapter.nativeId &&
      event.itemId &&
      event.clientId &&
      event.nativeTurnId &&
      event.nativeTurnId === this.adapter.liveCodexTurnIdentity()
    ) {
      const target = this.steers.get(event.clientId);
      if (target?.nativeTurnId !== event.nativeTurnId) return;
      this.steers.delete(event.clientId);
      if (this.input) {
        this.input = { ...this.input, inputId: event.clientId };
        this.publishPreviousFinal();
      } else {
        // A provider-started turn has no local submission until the native
        // user item confirms a steer sent by this desktop.
        if (
          !this.managedMessaging ||
          this.adapter.messengerToolStatus !== "ready"
        )
          return;
        this.accept({ turnId: target.localTurnId, inputId: event.clientId });
        event.managedTurnId = target.localTurnId;
      }
      this.acceptedSteer = true;
    } else if (
      event.type === "tool" &&
      event.phase === "started" &&
      this.input
    ) {
      const item = object(event.details);
      if (
        item.type === "mcpToolCall" &&
        item.server === "cod_messenger" &&
        item.tool === "send_message" &&
        typeof item.id === "string" &&
        this.calls.size < 100
      )
        this.calls.set(item.id, this.input.inputId);
    } else if (event.type === "tool" && event.phase === "completed") {
      this.confirmQuestion(event.details);
    } else if (event.type === "completed" || event.type === "error") {
      this.cancelQuestion();
      const receipt = this.receipt;
      const input = this.input;
      this.input = undefined;
      if (!receipt || !input || receipt.turnId !== input.turnId) return;
      if (
        event.type !== "completed" ||
        event.outcome.status !== "completed" ||
        receipt.inputId !== input.inputId ||
        this.steers.size
      ) {
        // An acknowledged post survives interruption without claiming that
        // the turn completed or that it covered a later input.
        this.publishFinalPost(receipt);
        return;
      }
      const complete = { ...receipt, state: "completed" } as const;
      if (complete.media) checkpointDetachedMedia(this.profile, complete);
      this.save(complete);
      return complete;
    }
  }

  private publishPreviousFinal(): void {
    const receipt = this.receipt;
    if (
      !receipt ||
      !this.input ||
      receipt.turnId !== this.input.turnId ||
      receipt.inputId === this.input.inputId
    )
      return;
    this.publishFinalPost(receipt);
  }

  private publishFinalPost(receipt: DetachedFinalReceipt): void {
    if (this.plainPosts.has(receipt.callId)) return;
    const { state: _state, ...final } = receipt;
    const post: DetachedPlainPost = {
      ...final,
      workspaceId: receipt.media?.workspaceId ?? this.workspaceId,
      final: true,
    };
    this.publish({
      type: "detached-plain-post",
      provider: "codex",
      nativeId: receipt.nativeId,
      post,
    });
    this.plainPosts.set(post.callId, post);
  }

  cancelStop(): void {
    this.stopCancelled = true;
  }

  stop(value: unknown): import("../messenger").MessengerStopOutput {
    const source = object(value);
    const nativeTurnId = this.adapter.liveCodexTurnIdentity();
    const input = this.input;
    if (
      !this.managedMessaging ||
      this.adapter.messengerToolStatus !== "ready" ||
      !input ||
      !nativeTurnId ||
      this.stopCancelled ||
      this.steers.size ||
      source.session_id !== this.adapter.nativeId ||
      source.turn_id !== nativeTurnId ||
      typeof source.stop_hook_active !== "boolean"
    )
      return {};
    const finalDelivered =
      this.receipt?.inputId === input.inputId &&
      this.receipt.nativeTurnId === nativeTurnId;
    const previous = this.stopInput;
    const sameTurn = previous?.nativeTurnId === nativeTurnId;
    const repeated = sameTurn && previous.inputId === input.inputId;
    // The native flag stays set across steers. Only continue past it after
    // Cod's own preceding reminder was fulfilled for a different input.
    const progressed =
      sameTurn &&
      previous.reminded &&
      !repeated &&
      this.receipt?.nativeTurnId === nativeTurnId &&
      this.receipt.inputId === previous.inputId &&
      this.plainPosts.has(this.receipt.callId);
    const result =
      !repeated && (!source.stop_hook_active || progressed)
        ? messengerStop({ finalDelivered })
        : {};
    if (!finalDelivered)
      this.stopInput = {
        ...input,
        nativeTurnId,
        reminded:
          result.decision === "block" || (repeated && previous.reminded),
      };
    return result;
  }

  completeStop(event: ProviderEvent): DetachedStopReceipt | undefined {
    const stop = this.stopInput;
    const nativeId = this.adapter.nativeId;
    if (
      event.type !== "completed" ||
      event.outcome.status !== "completed" ||
      !stop ||
      !nativeId ||
      this.stopCancelled ||
      this.steers.size ||
      stop.inputId !== this.input?.inputId ||
      this.receipt?.inputId === stop.inputId
    )
      return undefined;
    const receipt: DetachedStopReceipt = {
      turnId: stop.turnId,
      inputId: stop.inputId,
      nativeTurnId: stop.nativeTurnId,
      conversationId: this.conversationId,
      generation: this.generation,
      nativeId,
      completedAt: Date.now(),
    };
    saveReceipt(
      receiptFile(this.profile, this.conversationId, this.generation) + ".stop",
      receipt,
    );
    return receipt;
  }

  async submit(sourceValue: unknown, value: unknown) {
    if (this.managedMessaging && this.adapter.messengerToolStatus !== "ready")
      throw new Error("Cod messaging tool is unavailable");
    const source = object(sourceValue);
    const input = readMessengerInput(value);
    const nativeId = this.adapter.nativeId;
    const nativeTurnId = this.adapter.liveCodexTurnIdentity();
    const callId = source.callId;
    if (typeof callId !== "string" || !callId || callId.length > 256)
      throw new Error("This detached Messenger call has no native identity");
    // The local MCP request and provider notifications arrive on separate
    // sockets. Require the exact provider event even when it arrives second.
    const expectedTurn = this.input?.turnId;
    for (
      let attempt = 0;
      expectedTurn &&
      nativeTurnId &&
      source.threadId === nativeId &&
      expectedTurn === this.input?.turnId &&
      !this.calls.has(callId) &&
      attempt < 20;
      attempt++
    )
      await delay(25);
    if (
      !this.input ||
      expectedTurn !== this.input.turnId ||
      !nativeId ||
      !nativeTurnId ||
      this.adapter.liveCodexTurnIdentity() !== nativeTurnId ||
      source.threadId !== nativeId ||
      this.calls.get(callId) !== this.input.inputId ||
      this.steers.size
    )
      throw new Error(
        "The native Messenger call does not cover the current accepted input",
      );
    // A native call keeps its original kind even while a final is still
    // pending and ordinary posts are recorded separately.
    const assertCallKind = () => {
      const asking = !!(input.question || input.questions);
      if (
        (this.receipt?.callId === callId && !input.final) ||
        (this.plainPosts.has(callId) && (input.final || asking)) ||
        (this.question?.receipt.callId === callId && !asking)
      )
        throw new Error("This native call already posted a different message");
    };
    assertCallKind();
    if (input.question || input.questions) {
      return this.ask({
        ...this.input,
        conversationId: this.conversationId,
        generation: this.generation,
        nativeId,
        nativeTurnId,
        callId,
        messageId: randomUUID(),
        postedAt: new Date().toISOString(),
        text: input.text,
        ...(input.question && { question: input.question }),
        ...(input.questions && { questions: input.questions }),
      });
    }
    if (!input.final) {
      const duplicate = this.plainPosts.get(callId);
      if (duplicate) {
        if (
          duplicate.inputId !== this.input.inputId ||
          duplicate.text !== input.text
        )
          throw new Error(
            "This native call already posted a different message",
          );
        return { messageId: duplicate.messageId };
      }
      if (messengerImageReferences(input.text).length)
        throw new Error("Detached image attachments require a final message");
      const post: DetachedPlainPost = {
        ...this.input,
        conversationId: this.conversationId,
        workspaceId: this.workspaceId,
        generation: this.generation,
        nativeId,
        nativeTurnId,
        callId,
        messageId: randomUUID(),
        postedAt: new Date().toISOString(),
        text: input.text,
      };
      this.publish({
        type: "detached-plain-post",
        provider: "codex",
        nativeId,
        post,
      });
      this.plainPosts.set(callId, post);
      return { messageId: post.messageId };
    }
    this.publishPreviousFinal();
    const previous = this.receipt;
    if (previous?.inputId === this.input.inputId) {
      if (previous.callId !== callId || previous.text !== input.text)
        throw new Error("An explicit final already covers this input");
      return { messageId: previous.messageId };
    }
    const receipt: DetachedFinalReceipt = {
      ...this.input,
      conversationId: this.conversationId,
      generation: this.generation,
      nativeId,
      nativeTurnId,
      callId,
      messageId: randomUUID(),
      postedAt: new Date().toISOString(),
      text: input.text,
      state: "pending",
    };
    const references =
      this.managedMessaging || process.env.COD_TEST_MESSENGER_IMAGES === "1"
        ? messengerImageReferences(input.text)
        : [];
    if (references.length) {
      const assertCurrentInput = () => {
        if (
          this.input?.turnId !== receipt.turnId ||
          this.input.inputId !== receipt.inputId ||
          this.adapter.nativeId !== nativeId ||
          this.adapter.liveCodexTurnIdentity() !== nativeTurnId ||
          this.calls.get(callId) !== receipt.inputId ||
          (this.managedMessaging && this.stopCancelled) ||
          this.steers.size
        )
          throw new Error("The agent turn changed while preparing images");
      };
      const commit = await captureDetachedMedia(
        this.profile,
        receipt,
        references,
        assertCurrentInput,
        this.managedMessaging && this.acceptedSteer,
      );
      assertCurrentInput();
      assertCallKind();
      const completed = this.receipt;
      if (completed?.inputId === receipt.inputId) {
        if (
          completed.callId !== receipt.callId ||
          completed.text !== receipt.text
        )
          throw new Error("An explicit final already covers this input");
        return { messageId: completed.messageId };
      }
      commit();
    }
    try {
      this.save(receipt);
    } catch (error) {
      if (receipt.media) await removeDetachedMedia(this.profile, receipt);
      throw error;
    }
    return { messageId: receipt.messageId };
  }

  private ask(receipt: DetachedQuestion): Promise<QuestionReply> {
    const current = this.question;
    if (current) {
      if (
        current.receipt.callId !== receipt.callId ||
        current.receipt.inputId !== receipt.inputId ||
        current.receipt.text !== receipt.text ||
        !isDeepStrictEqual(current.receipt.question, receipt.question) ||
        !isDeepStrictEqual(current.receipt.questions, receipt.questions)
      )
        throw new Error("This detached turn already has a Messenger question");
      return current.response;
    }
    let resolve!: PendingQuestion["resolve"];
    let reject!: PendingQuestion["reject"];
    const response = new Promise<QuestionReply>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    this.publish({
      provider: "codex",
      nativeId: receipt.nativeId,
      type: "detached-question",
      question: receipt,
    });
    this.question = { receipt, response, resolve, reject };
    return response;
  }

  checkpointPlainPost(post: DetachedPlainPost, sequence: number): void {
    saveReceipt(plainPostFile(this.profile, post), { ...post, sequence });
  }

  checkpointQuestion(question: DetachedQuestion, sequence: number): void {
    this.saveQuestion({ question, sequence });
  }

  answer(messageId: string, value: unknown): void {
    const pending = this.question;
    if (
      !pending ||
      pending.receipt.messageId !== messageId ||
      pending.receipt.nativeId !== this.adapter.nativeId ||
      pending.receipt.nativeTurnId !== this.adapter.liveCodexTurnIdentity()
    )
      throw new Error(
        "The originating detached Messenger question is unavailable",
      );
    const answer = readMessengerAnswerValue(pending.receipt, value);
    const journal = this.questionJournal;
    if (journal?.question.messageId !== messageId)
      throw new Error(
        "The originating detached Messenger question is unavailable",
      );
    if (journal.answer) {
      if (!isDeepStrictEqual(journal.answer.value, answer))
        throw new Error("The detached question already has an answer");
      return;
    }
    // A replacement owner cannot know that a resolved native request reached
    // inference. Save the fence before resolving it.
    this.saveQuestion({
      ...journal,
      answer: {
        value: answer,
        submittedAt: new Date().toISOString(),
        delivery: "sending",
      },
    });
    pending.resolve({ messageId, answer });
  }

  cancelQuestion() {
    this.question?.reject(
      new Error("The detached turn ended before its answer"),
    );
    this.question = undefined;
  }

  private confirmQuestion(value: unknown) {
    const pending = this.question;
    const journal = this.questionJournal;
    const item = object(value);
    const output = object(item.result).content;
    if (
      !pending ||
      journal?.question.messageId !== pending.receipt.messageId ||
      journal.answer?.delivery !== "sending" ||
      item.id !== pending.receipt.callId ||
      item.type !== "mcpToolCall" ||
      item.server !== "cod_messenger" ||
      item.tool !== "send_message" ||
      item.status !== "completed" ||
      !Array.isArray(output)
    )
      return;
    const expected = JSON.stringify({
      messageId: pending.receipt.messageId,
      answer: journal.answer.value,
    });
    if (!output.some((entry) => object(entry).text === expected)) return;
    this.saveQuestion({
      ...journal,
      answer: { ...journal.answer, delivery: "delivered" },
    });
    this.publish({
      type: "detached-question-delivered",
      provider: "codex",
      nativeId: pending.receipt.nativeId,
      messageId: pending.receipt.messageId,
    });
  }

  private save(receipt: DetachedFinalReceipt) {
    const file = receiptFile(
      this.profile,
      this.conversationId,
      this.generation,
    );
    saveReceipt(file, receipt);
    this.receipt = receipt;
  }

  private saveQuestion(journal: DetachedQuestionJournal): void {
    saveReceipt(
      receiptFile(this.profile, this.conversationId, this.generation, true),
      journal,
    );
    this.questionJournal = journal;
  }
}
