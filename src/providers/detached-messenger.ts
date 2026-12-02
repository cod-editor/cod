import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { object } from "../application/request";
import { readMessengerInput } from "../messenger";
import type { ProviderAdapter, ProviderEvent } from "./types";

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
}

function receiptFile(profile: string, id: string, generation: string) {
  const name = createHash("sha256")
    .update(JSON.stringify([id, generation]))
    .digest("hex");
  return path.join(profile, "detached-messenger", name);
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

export class DetachedMessenger {
  private input?: DetachedInput;
  private steers = new Set<string>();
  private calls = new Map<string, string>();
  private receipt?: DetachedFinalReceipt;

  constructor(
    private readonly profile: string,
    private readonly conversationId: string,
    private readonly generation: string,
    private readonly adapter: ProviderAdapter,
    readonly token: string,
  ) {}

  accept(input: DetachedInput) {
    this.input = input;
    this.steers.clear();
    this.calls.clear();
    this.receipt = undefined;
  }

  expectSteer(inputId: string) {
    this.steers.add(inputId);
  }

  discardSteer(inputId: string) {
    this.steers.delete(inputId);
  }

  observe(event: ProviderEvent): DetachedFinalReceipt | undefined {
    if (
      event.type === "text" &&
      event.role === "user" &&
      event.nativeTurnId === this.adapter.activeTurnIdentity() &&
      event.clientId &&
      this.steers.delete(event.clientId) &&
      this.input
    ) {
      this.input = { ...this.input, inputId: event.clientId };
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
    } else if (event.type === "completed" || event.type === "error") {
      const receipt =
        event.type === "completed" &&
        event.outcome.status === "completed" &&
        this.receipt?.inputId === this.input?.inputId &&
        !this.steers.size
          ? this.receipt
          : undefined;
      this.input = undefined;
      if (!receipt) return undefined;
      const complete = { ...receipt, state: "completed" } as const;
      this.save(complete);
      return complete;
    }
  }

  async submit(sourceValue: unknown, value: unknown) {
    const source = object(sourceValue);
    const input = readMessengerInput(value);
    const nativeId = this.adapter.nativeId;
    const nativeTurnId = this.adapter.activeTurnIdentity();
    const callId = source.callId;
    if (!input.final || typeof callId !== "string" || callId.length > 256)
      throw new Error("This fixture expects an explicit Messenger final");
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
      this.adapter.activeTurnIdentity() !== nativeTurnId ||
      source.threadId !== nativeId ||
      this.calls.get(callId) !== this.input.inputId ||
      this.steers.size
    )
      throw new Error(
        "The native Messenger call does not cover the current accepted input",
      );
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
    this.save(receipt);
    return { messageId: receipt.messageId };
  }

  private save(receipt: DetachedFinalReceipt) {
    const file = receiptFile(
      this.profile,
      this.conversationId,
      this.generation,
    );
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file + ".pending", JSON.stringify(receipt), { mode: 0o600 });
    renameSync(file + ".pending", file);
    this.receipt = receipt;
  }
}
