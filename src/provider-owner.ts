import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import {
  inspectManagedCodexMessaging,
  readAgentWorkflow,
} from "./agent-plugin-receipt";
import type { Socket } from "node:net";
import { startCommandSocket } from "./application/command-socket";
import { object, requiredString } from "./application/request";
import {
  writeDetachedInputReceipt,
  type DetachedInputReceipt,
} from "./providers/detached-input-receipt";
import {
  DetachedMessenger,
  detachedMessengerFixture,
} from "./providers/detached-messenger";
import {
  messengerMcpArgument,
  messengerTokenVariable,
  codexMessengerArguments,
} from "./messenger";
import { createCodexAdapter, createKimiAdapter } from "./providers";
import { ProviderOptionError } from "./providers/option-error";
import { StaleCodexMessengerStopError } from "./providers/codex-messenger-readiness";
import type { ProviderAdapter, ProviderEvent } from "./providers/types";
import {
  localOwnerSocket,
  maximumOwnerFrame,
  ownerMethods,
  ownerProtocol,
  ownerBuildMismatchExit,
  ownerUnavailable,
  type LocalOwnerFrame,
  type LocalOwnerReply,
  type LocalOwnerState,
  type OwnerMethod,
} from "./providers/local-owner-protocol";
import type { OperationRequest } from "./types";

declare const __COD_OWNER_BUILD__: string;

const maximumReplayPerChat = 4 * 1024 * 1024;
const maximumChats = 32;

class OwnedChat {
  readonly generation = randomUUID();
  readonly listeners = new Set<Socket>();
  private sequence = 0;
  private droppedThrough = 0;
  private bufferedBytes = 0;
  private backlog: Array<{ sequence: number; frame: string; bytes: number }> =
    [];
  private messenger?: DetachedMessenger;
  private preparedMessengerSession?: string;
  private sendingManagedTurn = false;
  private managedToolResult?: string;
  constructor(
    readonly adapter: ProviderAdapter,
    private readonly profile: string,
    private readonly conversationId: string,
    private readonly managedMessaging = false,
  ) {
    adapter.subscribe((event) => {
      if (event.type === "diagnostic") return;
      if (
        event.type === "turn-started" &&
        event.managedInputId &&
        event.managedInputId === this.managedToolResult
      ) {
        this.messenger?.accept({
          inputId: event.managedInputId,
          turnId: event.managedInputId,
        });
      }
      try {
        let detachedStop;
        try {
          detachedStop = this.messenger?.completeStop(event);
        } catch {
          // A failed Stop checkpoint cannot prevent native completion.
        }
        const detachedFinal = this.messenger?.observe(event);
        if (event.type === "completed" && (detachedFinal || detachedStop))
          event = { ...event, detachedFinal, detachedStop };
      } catch {
        // A failed fixture checkpoint leaves its pending receipt unresolved.
      }
      this.publish(event);
    });
  }

  publish(event: ProviderEvent) {
    const sequence = this.sequence + 1;
    if (event.type === "detached-question")
      this.messenger!.checkpointQuestion(event.question, sequence);
    if (event.type === "detached-plain-post")
      this.messenger!.checkpointPlainPost(event.post, sequence);
    this.sequence = sequence;
    const frame =
      JSON.stringify({
        type: "event",
        sequence,
        at: Date.now(),
        event,
        activeTurnId: this.adapter.activeTurnIdentity(),
      } satisfies LocalOwnerFrame) + "\n";
    const bytes = Buffer.byteLength(frame);
    this.backlog.push({ sequence, frame, bytes });
    this.bufferedBytes += bytes;
    while (this.bufferedBytes > maximumReplayPerChat) {
      const dropped = this.backlog.shift()!;
      this.bufferedBytes -= dropped.bytes;
      this.droppedThrough = dropped.sequence;
    }
    for (const listener of this.listeners) this.write(listener, frame);
  }

  attachMessenger(messenger: DetachedMessenger) {
    this.messenger = messenger;
  }

  answerMessenger(messageId: string, answer: unknown) {
    if (!this.messenger)
      throw new Error("Detached Messenger fixture is unavailable");
    this.messenger.answer(messageId, answer);
  }

  get state(): LocalOwnerState {
    let selection: LocalOwnerState["selection"];
    try {
      selection = this.adapter.getSelection();
    } catch {
      // A newly allocated controller has no native session or model yet.
    }
    return {
      nativeId: this.adapter.nativeId,
      activeTurnId: this.adapter.activeTurnIdentity(),
      ...(this.managedMessaging && { managedMessaging: true }),
      ...(this.adapter.nativeWorkflow && { nativeWorkflow: true }),
      messengerToolStatus: this.adapter.messengerToolStatus,
      selection,
      capabilities: this.adapter.capabilities,
    };
  }

  watch(connection: Socket, sequence: number) {
    if (
      !Number.isSafeInteger(sequence) ||
      sequence < this.droppedThrough ||
      sequence > this.sequence
    )
      throw new Error(
        "Detached chat output no longer fits the recovery buffer",
      );
    const state = this.state;
    this.write(
      connection,
      JSON.stringify({
        type: "ready",
        protocol: ownerProtocol,
        cursor: { generation: this.generation, sequence },
        through: this.sequence,
        state,
      } satisfies LocalOwnerFrame) + "\n",
    );
    for (const event of this.backlog) {
      if (event.sequence > sequence) this.write(connection, event.frame);
    }
    this.listeners.add(connection);
    connection.once("close", () => this.listeners.delete(connection));
  }

  async call(method: OwnerMethod, args: unknown[]): Promise<LocalOwnerReply> {
    const action = this.adapter[method] as
      ((...values: unknown[]) => Promise<unknown>) | undefined;
    try {
      if (
        (method === "codexHookConfigPath" ||
          method === "reloadCodexHookTrust") &&
        args.length
      )
        throw new Error("Codex hook inspection and reload do not accept edits");
      if (!action)
        throw new Error("This provider does not support the operation");
      if (
        method === "ensureMessengerReady" ||
        method === "create" ||
        method === "resume"
      )
        this.preparedMessengerSession = undefined;
      if (method === "cancel") this.messenger?.cancelStop();
      // JSON encodes omitted optional arguments as null inside an array.
      const nativeArgs = args.map((argument) =>
        argument === null ? undefined : argument,
      );
      const submission = object(args[3]);
      const idleToolResult = method === "sendToolResult" && args[1] === false;
      const inputId = idleToolResult ? args[2] : submission.id;
      const turnId = idleToolResult ? inputId : submission.turnId;
      const managedSend =
        this.managedMessaging && (method === "send" || idleToolResult);
      if (managedSend) {
        const session = this.preparedMessengerSession;
        this.preparedMessengerSession = undefined;
        if (
          this.sendingManagedTurn ||
          !session ||
          session !== this.adapter.nativeId ||
          this.adapter.messengerToolStatus !== "ready"
        )
          throw new Error("Review managed Codex messaging before sending");
        if (
          typeof inputId !== "string" ||
          !inputId ||
          typeof turnId !== "string" ||
          !turnId
        )
          throw new Error("Managed Codex messaging requires an input identity");
      }
      if (method === "send") nativeArgs.length = Math.min(nativeArgs.length, 3);
      if (
        method === "send" &&
        this.adapter.provider === "codex" &&
        typeof inputId === "string" &&
        inputId &&
        typeof turnId === "string" &&
        turnId
      )
        nativeArgs[3] = {
          id: inputId,
          accepted: () => this.messenger?.accept({ turnId, inputId }),
          identifyInput: (nativeTurnId: string, nativeItemId: string) =>
            this.publishInitialInput(
              inputId,
              turnId,
              nativeTurnId,
              nativeItemId,
            ),
        };
      const steer =
        method === "steer" && typeof args[2] === "string" ? args[2] : undefined;
      if (steer)
        this.messenger?.expectSteer(steer, args[1], object(args[0]).steering);
      if (managedSend) {
        this.sendingManagedTurn = true;
        this.messenger?.beginManagedTurn();
        if (idleToolResult && typeof inputId === "string")
          this.managedToolResult = inputId;
      }
      let value;
      try {
        value = await action.apply(this.adapter, nativeArgs);
        if (
          method === "ensureMessengerReady" &&
          this.managedMessaging &&
          this.adapter.messengerToolStatus === "ready"
        )
          this.preparedMessengerSession = this.adapter.nativeId ?? undefined;
      } catch (error) {
        if (steer) this.messenger?.discardSteer(steer);
        throw error;
      } finally {
        if (managedSend) {
          this.managedToolResult = undefined;
          this.sendingManagedTurn = false;
        }
      }
      if (steer && value !== "accepted" && value !== "uncertain")
        this.messenger?.discardSteer(steer);
      return { ok: true, value, state: this.state, through: this.sequence };
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : String(error),
        ...(error instanceof ProviderOptionError
          ? { optionCode: error.code }
          : {}),
        ...(error instanceof StaleCodexMessengerStopError
          ? { messengerStale: true }
          : {}),
      };
    }
  }

  async dispose() {
    this.preparedMessengerSession = undefined;
    this.messenger?.cancelStop();
    this.messenger?.cancelQuestion();
    await this.adapter.dispose();
    for (const listener of this.listeners) listener.end();
  }

  private publishInitialInput(
    inputId: string,
    turnId: string,
    nativeTurnId: string,
    nativeItemId: string,
  ): void {
    const nativeId = this.adapter.nativeId;
    if (!nativeId || !nativeTurnId || !nativeItemId) return;
    const receipt: DetachedInputReceipt = {
      conversationId: this.conversationId,
      generation: this.generation,
      sequence: this.sequence + 1,
      inputId,
      turnId,
      nativeId,
      nativeTurnId,
      nativeItemId,
    };
    try {
      writeDetachedInputReceipt(this.profile, receipt);
    } catch {
      // The native send is already admitted. Leave its receipt unclaimed.
      return;
    }
    this.publish({
      type: "detached-initial-input",
      provider: "codex",
      nativeId,
      receipt,
    });
  }

  private write(connection: Socket, value: string) {
    if (
      connection.writableLength + Buffer.byteLength(value) >
      maximumOwnerFrame
    )
      connection.destroy();
    else connection.write(value);
  }
}

async function main() {
  const [profile, expectedBuild] = process.argv.slice(2);
  const build = __COD_OWNER_BUILD__;
  if (expectedBuild !== build) {
    process.exitCode = ownerBuildMismatchExit;
    return;
  }
  const socket = await localOwnerSocket(profile!, build, true);
  const chats = new Map<string, OwnedChat>();
  const messengers = new Map<string, DetachedMessenger>();
  let stopping: Promise<void> | undefined;
  const owned = (request: OperationRequest) => {
    const id = requiredString(request, "id");
    const chat = chats.get(id);
    if (!chat || chat.generation !== request.generation)
      throw new Error(ownerUnavailable);
    return chat;
  };
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;

  const server = await startCommandSocket(
    socket,
    async (request) => {
      if (request.op === "owner.stop") {
        await stop();
        return { stopped: true };
      }
      if (stopping) throw new Error("The detached chat owner is stopping");
      if (request.op === "owner.ping")
        return { protocol: ownerProtocol, build };
      if (request.op === "conversation.messenger-stop") {
        const messenger = [...messengers.values()].find(
          ({ token }) => token === request.token,
        );
        return messenger?.stop(request.source) ?? {};
      }
      if (request.op === "conversation.messenger-call") {
        const messenger = [...messengers.values()].find(
          ({ token }) => token === request.token,
        );
        if (!messenger)
          throw new Error("The detached Messenger owner is unavailable");
        return messenger.submit(request.source, request.input);
      }
      if (request.op === "owner.add") {
        const id = requiredString(request, "id");
        const nativeWorkflow =
          request.provider === "codex" &&
          (await readAgentWorkflow("codex")) === "native";
        if (chats.has(id)) throw new Error("This chat already has an owner");
        if (chats.size >= maximumChats)
          throw new Error("Detached chat limit reached");
        if (request.provider !== "codex" && request.provider !== "kimi")
          throw new Error("Unsupported detached chat provider");
        if (
          request.args !== undefined &&
          (!Array.isArray(request.args) ||
            request.args.some((arg) => typeof arg !== "string"))
        )
          throw new Error("Invalid provider arguments");
        const options = {
          nativeWorkflow,
          executable: requiredString(request, "executable"),
          args: request.args as string[] | undefined,
          cwd: requiredString(request, "cwd"),
          env: {
            ...environment,
            COD_CONVERSATION_ID: id,
            COD_WORKSPACE_ID: requiredString(request, "workspace"),
            COD_SOCKET_PATH: requiredString(request, "commandSocket"),
            COD_DATA_DIR: profile,
            COD_CLI_PATH: requiredString(request, "cli"),
            COD_NODE_PATH: requiredString(request, "node"),
          },
        };
        let chat: OwnedChat;
        const profilePath = path.resolve(
          environment.CODEX_HOME || path.join(homedir(), ".codex"),
        );
        const inspectStop = () =>
          inspectManagedCodexMessaging({
            profilePath,
            nodePath: options.env.COD_NODE_PATH,
          });
        const managedMessaging =
          request.provider === "codex" &&
          !nativeWorkflow &&
          request.managedMessaging === "required";
        if (
          request.provider === "codex" &&
          !nativeWorkflow &&
          (managedMessaging || environment[detachedMessengerFixture] === "1")
        ) {
          const token = randomUUID();
          const config = {
            command: options.env.COD_NODE_PATH,
            args: [options.env.COD_CLI_PATH, messengerMcpArgument],
            env: {
              ELECTRON_RUN_AS_NODE: "1",
              COD_SOCKET_PATH: socket,
              [messengerTokenVariable]: token,
            },
          };
          const adapter = createCodexAdapter({
            ...options,
            args: codexMessengerArguments(options.args, config),
            ...(managedMessaging && {
              messengerMcp: config,
              readCodexStop: async () => (await inspectStop()).stop,
            }),
            env: {
              ...options.env,
              [messengerTokenVariable]: token,
              ...(managedMessaging && { COD_MESSENGER_STOP_SOCKET: socket }),
            },
          });
          chat = new OwnedChat(adapter, profile!, id, managedMessaging);
          const messenger = new DetachedMessenger(
            profile!,
            id,
            chat.generation,
            adapter,
            token,
            options.env.COD_WORKSPACE_ID,
            (event) => chat.publish(event),
            managedMessaging,
          );
          chat.attachMessenger(messenger);
          messengers.set(id, messenger);
        } else {
          chat = new OwnedChat(
            request.provider === "codex"
              ? createCodexAdapter(options)
              : createKimiAdapter(options),
            profile!,
            id,
          );
        }
        chats.set(id, chat);
        return { generation: chat.generation, sequence: 0, build };
      }
      if (request.op === "owner.release") {
        const id = requiredString(request, "id");
        const chat = chats.get(id);
        if (!chat || chat.generation !== request.generation)
          return { stopped: false };
        await chat.dispose();
        if (chats.get(id) === chat) {
          chats.delete(id);
          messengers.delete(id);
        }
        if (chats.size === 0) await stop();
        return { stopped: true };
      }
      const chat = owned(request);
      if (request.op === "owner.messenger-answer") {
        chat.answerMessenger(
          requiredString(request, "messageId"),
          request.answer,
        );
        return null;
      }
      if (
        request.op !== "owner.call" ||
        !ownerMethods.includes(request.method as OwnerMethod) ||
        !Array.isArray(request.args)
      )
        throw new Error("Invalid detached provider operation");
      return chat.call(request.method as OwnerMethod, request.args);
    },
    async (connection, request) => {
      if (stopping) throw new Error("The detached chat owner is stopping");
      owned(request).watch(connection, Number(request.sequence));
    },
  );
  function stop(): Promise<void> {
    stopping ??= (async () => {
      server.close();
      await Promise.allSettled(
        [...chats.values()].map((chat) => chat.dispose()),
      );
    })();
    return stopping;
  }
  process.on("SIGTERM", () => void stop());
  process.on("SIGINT", () => void stop());
}

void main().catch(() => {
  process.exitCode = 1;
});
