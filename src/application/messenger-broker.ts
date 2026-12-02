import { randomUUID } from "node:crypto";
import type {
  MessengerAnswer,
  MessengerQuestion,
  MessengerMessage,
  ReviewApprovalTarget,
  MessengerStopOutput,
} from "../messenger";
import { MessengerLedger, type ReadWorkspaceImage } from "./messenger-ledger";
import type { ApplicationStateStore } from "./state";
import { object } from "./request";

type Owner = {
  token: string;
  session: () => {
    nativeId: string;
    provider: "codex" | "claude";
    finalCoverage?: { turnId: string; inputId: string };
    nativeTurnId?: string;
  };
  checkCompletion: boolean;
};

type MessengerReply = { messageId: string; answer?: MessengerAnswer };
type BoundReviewQuestion = {
  target: ReviewApprovalTarget;
  input: { question: MessengerQuestion };
};
type Waiting = {
  conversationId: string;
  promise: Promise<MessengerReply>;
  resolve(reply: MessengerReply): void;
  reject(error: Error): void;
};

export class MessengerBroker {
  private readonly owners = new Map<string, Owner>();
  private readonly waiting = new Map<string, Waiting>();
  private readonly liveAnswers = new Map<
    string,
    {
      conversationId: string;
      callId: string;
    }
  >();
  readonly ledger: MessengerLedger;

  constructor(
    private readonly store: ApplicationStateStore,
    private readonly prepareReviewApproval?: (
      conversationId: string,
      request: Record<string, unknown>,
    ) => Promise<BoundReviewQuestion>,
    readWorkspaceImage?: ReadWorkspaceImage,
  ) {
    this.ledger = new MessengerLedger(store, readWorkspaceImage);
  }

  bind(
    conversationId: string,
    session: Owner["session"],
    checkCompletion = false,
  ): string {
    this.release(conversationId);
    const token = randomUUID();
    this.owners.set(conversationId, { token, session, checkCompletion });
    return token;
  }

  async stop(token: unknown, source: unknown): Promise<MessengerStopOutput> {
    const owner = [...this.owners.entries()].find(
      ([, candidate]) => candidate.token === token,
    );
    if (!owner?.[1].checkCompletion) return {};
    const [conversationId, binding] = owner;
    const event = object(source);
    return this.store.change(() => {
      if (this.owners.get(conversationId) !== binding) return {};
      const session = binding.session();
      const coverage = session.finalCoverage;
      if (
        !coverage ||
        event.session_id !== session.nativeId ||
        (session.provider === "codex" &&
          (!session.nativeTurnId || event.turn_id !== session.nativeTurnId))
      )
        return {};
      const conversation = this.store.conversation(conversationId);
      const turn = conversation.turns?.at(-1);
      if (!turn || turn.id !== coverage.turnId || turn.finishedAt) return {};
      const { inputId } = coverage;
      const save = (
        state: NonNullable<typeof turn.messengerCompletion>["state"],
      ) => {
        turn.messengerCompletion = { inputId, state };
      };
      if (
        conversation.queuedMessages?.some(
          ({ steering }) => steering?.localTurnId === turn.id,
        )
      ) {
        save("unconfirmed");
        return {};
      }
      if (this.ledger.hasFinal(conversationId, turn.id, inputId)) {
        save("covered");
        return {};
      }
      if (
        event.stop_hook_active === true ||
        (turn.messengerCompletion?.inputId === inputId &&
          ["reminded", "missing"].includes(turn.messengerCompletion.state))
      ) {
        save("missing");
        return {};
      }
      save("reminded");
      return {
        decision: "block",
        reason:
          "Send the conclusion for the latest user message with send_message(final=true).",
      };
    });
  }

  hasWaiting(conversationId: string): boolean {
    return [...this.waiting.values()].some(
      (request) => request.conversationId === conversationId,
    );
  }

  cancelWaiting(conversationId: string): void {
    for (const [id, request] of this.waiting)
      if (request.conversationId === conversationId) {
        this.waiting.delete(id);
        request.reject(new Error("The agent turn ended before the answer"));
      }
    for (const [id, request] of this.liveAnswers)
      if (request.conversationId === conversationId) {
        this.liveAnswers.delete(id);
        void this.ledger
          .delivery(conversationId, id, "sending", "uncertain")
          .catch(() => undefined);
      }
  }

  release(conversationId: string): void {
    this.owners.delete(conversationId);
    this.cancelWaiting(conversationId);
  }

  async call(
    token: unknown,
    source: unknown,
    input: unknown,
  ): Promise<MessengerReply> {
    const owner = [...this.owners.entries()].find(
      ([, candidate]) => candidate.token === token,
    );
    if (!owner) throw new Error("The messenger owner is unavailable");
    const [conversationId, binding] = owner;
    const session = binding.session();
    const meta = object(source);
    if (session.provider === "codex" && meta.threadId !== session.nativeId)
      throw new Error("The tool call belongs to a different agent session");
    const callId =
      meta[session.provider === "codex" ? "callId" : "claudecode/toolUseId"];
    if (typeof callId !== "string")
      throw new Error("Missing native tool call identity");
    const verify = () => {
      if (
        this.owners.get(conversationId) !== binding ||
        binding.session().nativeId !== session.nativeId
      )
        throw new Error("The messenger owner changed");
    };
    const request = object(input);
    let approval: BoundReviewQuestion | undefined;
    if (request.reviewApproval !== undefined) {
      if (!this.prepareReviewApproval)
        throw new Error("Review approval is unavailable on this host");
      if (
        request.question !== undefined ||
        request.text !== undefined ||
        request.final !== undefined
      )
        throw new Error("A Review approval is its own question");
      approval = await this.prepareReviewApproval(
        conversationId,
        object(request.reviewApproval),
      );
    }
    const published = await this.ledger.publish(
      conversationId,
      {
        nativeId: session.nativeId,
        callId,
        finalCoverage: session.finalCoverage,
      },
      approval?.input ?? input,
      verify,
      approval?.target,
    );
    if (!published.question) return { messageId: published.id };
    verify();
    const current = this.store
      .conversation(conversationId)
      .messengerMessages?.find((message) => message.id === published.id);
    if (!current) throw new Error("The messenger question disappeared");
    if (current.answer?.delivery === "delivered")
      return { messageId: current.id, answer: current.answer.value };
    if (current.answer && current.answer.delivery !== "recorded")
      throw new Error("The earlier answer is awaiting its delivery receipt");

    const existing = this.waiting.get(current.id);
    if (existing) return existing.promise;
    let resolve!: Waiting["resolve"];
    let reject!: Waiting["reject"];
    const promise = new Promise<MessengerReply>((accept, fail) => {
      resolve = accept;
      reject = fail;
    });
    this.waiting.set(current.id, { conversationId, promise, resolve, reject });
    if (current.answer)
      void this.deliverWaiting(conversationId, current).catch(reject);
    return promise;
  }

  async answer(conversationId: string, messageId: string, answer: unknown) {
    const saved = await this.ledger.answer(conversationId, messageId, answer);
    if (await this.deliverWaiting(conversationId, saved))
      saved.answer!.delivery = "sending";
    return saved;
  }

  async acknowledge(
    conversationId: string,
    callId: string,
    output: unknown,
  ): Promise<void> {
    const message = this.store
      .conversation(conversationId)
      .messengerMessages?.find((item) => item.callId === callId);
    if (!message?.answer || this.liveAnswers.get(message.id)?.callId !== callId)
      return;
    const values = Array.isArray(output)
      ? output.map((part) => object(part).text)
      : [output];
    const expected = JSON.stringify({
      messageId: message.id,
      answer: message.answer.value,
    });
    if (!values.includes(expected)) return;
    this.liveAnswers.delete(message.id);
    await this.ledger.delivery(
      conversationId,
      message.id,
      "sending",
      "delivered",
    );
  }

  private async deliverWaiting(
    conversationId: string,
    message: MessengerMessage,
  ) {
    const request = this.waiting.get(message.id);
    if (
      !request ||
      request.conversationId !== conversationId ||
      message.answer?.delivery !== "recorded" ||
      !(await this.ledger.delivery(
        conversationId,
        message.id,
        "recorded",
        "sending",
      ))
    )
      return false;
    if (this.waiting.get(message.id) !== request) {
      await this.ledger.delivery(
        conversationId,
        message.id,
        "sending",
        "recorded",
      );
      return false;
    }
    this.waiting.delete(message.id);
    this.liveAnswers.set(message.id, {
      conversationId,
      callId: message.callId,
    });
    request.resolve({ messageId: message.id, answer: message.answer.value });
    return true;
  }
}
