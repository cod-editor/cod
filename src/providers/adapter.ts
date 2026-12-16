import { messengerGuidance } from "../../plugins/cod/messenger.ts";
import { codexQuestions, questionAnswers } from "../codex-questions.ts";
import { messengerServerName } from "../messenger.ts";
import { codexHistoryTurns } from "../conversation-history.ts";
import {
  codexHistoryPage,
  codexLinkedHistoryProof,
  readCodexHistoryPage,
} from "./codex-history.ts";
import { CodexBackground } from "./codex-background.ts";
import { listCodexChildren } from "./codex-children.ts";
import {
  codexMessengerReadiness,
  StaleCodexMessengerStopError,
  type ManagedCodexStop,
  type CodexMessengerReadiness,
} from "./codex-messenger-readiness.ts";
import {
  codexHookInventory,
  codexHookUserConfig,
} from "./codex-hook-review.ts";
import { NativeInspection, type InspectionSection } from "./inspection.ts";
import { ProviderOptionError } from "./option-error.ts";
import {
  NativeSelection,
  readCodexDraftConfig,
  readCodexDraftOptions,
} from "./selection.ts";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
  RpcTransport,
  ProviderRpcError,
  errorOf,
  object,
  string,
  type RpcMessage,
  type RpcId,
} from "./transport.ts";
import type {
  AdapterOptions,
  Conversation,
  DiscoveryScope,
  PermissionOption,
  ProviderAdapter,
  MessengerToolStatus,
  ProviderCapabilities,
  ProviderEvent,
  ProviderId,
  ProviderState,
  ProviderOptions,
  ProviderSelection,
  DraftOptionChange,
  ToolResult,
  SteeringInput,
  TurnOutcome,
} from "./types.ts";

type EventBody = ProviderEvent extends infer E
  ? E extends ProviderEvent
    ? Omit<E, "provider" | "nativeId">
    : never
  : never;
interface Approval {
  rpcId: RpcId;
  options: PermissionOption[];
  nativeOptions: Map<string, unknown>;
}
interface ActiveTurn {
  outputReceived?: boolean;
  id?: string;
  external?: boolean;
  externalInput?: "agent" | "user";
  clientUserMessageId?: string;
  identifyInput?: (nativeTurnId: string, nativeItemId: string) => void;
  cancelRequested?: boolean;
  announcedPlanSteps?: Set<string>;
  buffer: RpcMessage[];
  resolve(value: TurnOutcome): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
}

export class NativeAdapter implements ProviderAdapter {
  messengerToolStatus?: MessengerToolStatus;
  readonly provider: ProviderId;
  readonly capabilities: ProviderCapabilities;
  private options: AdapterOptions;
  private listeners = new Set<(event: ProviderEvent) => void>();
  private rpc?: RpcTransport;
  private initialization?: Promise<void>;
  private binding = false;
  private replay = false;
  private closed = false;
  private failure?: Error;
  private id: string | null = null;
  private paginatedHistory = false;
  private codexVersion?: string;
  private active?: ActiveTurn;
  private managedIdleResult?: { inputId: string; nativeTurnId?: string };
  private steeringUnavailable = false;
  private finishedTurns = new Set<string>();
  private readonly background = new CodexBackground();
  private approvals = new Map<string, Approval>();
  private readonly controllerId = randomUUID();
  private permissionSequence = 0;
  private cwd: string;
  private selection: NativeSelection;
  private inspection = new NativeInspection();
  private optionsBusy = false;
  private selectionChanges = 0;
  private optionWaiters: Array<() => void> = [];
  private cancellationSequence = 0;
  constructor(
    provider: Exclude<ProviderId, "claude">,
    options: AdapterOptions,
  ) {
    if (!isAbsolute(options.cwd))
      throw new Error("Provider cwd must be an absolute path");
    this.provider = provider;
    this.selection = new NativeSelection(provider);
    this.options = { ...options };
    this.cwd = options.cwd;
    if (options.onEvent) this.listeners.add(options.onEvent);
    this.capabilities = {
      nativeResume: true,
      permissions: true,
      cancel: true,
      discovery: true,
      modelSelection: true,
      modeSelection: false,
      history: provider === "codex" ? "native-snapshot" : "native-replay",
      caveats:
        provider === "kimi"
          ? [
              "Kimi default mode may permit native file edits without an approval request.",
              "ACP does not attach a turn ID to session updates. Native handoff requires one controller at a time.",
            ]
          : [
              "Only command-execution and file-change approvals are currently supported. Other native requests fail explicitly.",
            ],
    };
  }
  get nativeWorkflow() {
    return this.options.nativeWorkflow;
  }
  get nativeId() {
    return this.id;
  }
  subscribe(listener: (event: ProviderEvent) => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private emit(event: EventBody) {
    const full = {
      provider: this.provider,
      nativeId: this.id,
      ...event,
    } as ProviderEvent;
    for (const listener of this.listeners) {
      // A UI listener must not break the protocol controller.
      try {
        listener(full);
      } catch {
        /* Consumer owns its listener errors. */
      }
    }
  }
  private state(state: ProviderState) {
    this.emit({ type: "state", state });
  }
  private ensureOpen() {
    if (this.closed) throw new Error("Provider adapter is disposed");
    if (this.failure) throw this.failure;
  }
  private fail(error: Error) {
    if (this.closed || this.failure) return;
    this.failure = error;
    this.finish(undefined, error);
    this.state("failed");
    this.emit({ type: "error", message: error.message });
    void this.rpc?.close();
  }
  private initialize(): Promise<void> {
    this.ensureOpen();
    if (!this.initialization)
      this.initialization = (async () => {
        this.state("starting");
        this.cwd = await realpath(this.options.cwd);
        this.ensureOpen();
        this.rpc = new RpcTransport(
          this.options,
          this.provider,
          this.provider === "codex" ? ["app-server", "--stdio"] : ["acp"],
          (message) => this.receive(message),
          (error) => this.fail(error),
          (message) => this.emit({ type: "diagnostic", message }),
        );
        const initialized = await this.rpc.request(
          "initialize",
          this.provider === "codex"
            ? {
                clientInfo: { name: "cod", version: "0.0.0" },
                capabilities: { experimentalApi: true },
              }
            : { protocolVersion: 1, clientCapabilities: {} },
        );
        if (this.provider === "codex") {
          const agent = string(object(initialized).userAgent);
          this.codexVersion = agent?.match(/^cod\/([^ ]+) /)?.[1];
          this.rpc.notify("initialized", {});
        } else if (object(initialized).protocolVersion !== 1) {
          throw new Error("Unsupported Kimi ACP protocol version");
        }
      })().catch((error) => {
        this.fail(errorOf(error));
        throw error;
      });
    return this.initialization;
  }
  create() {
    return this.bind();
  }
  resume(nativeId: string) {
    if (!nativeId.trim())
      return Promise.reject(
        new Error("Native conversation identity is required"),
      );
    return this.bind(nativeId);
  }
  private async bind(resumeId?: string): Promise<Conversation> {
    this.ensureOpen();
    if (this.id || this.binding)
      throw new Error("Adapter already owns a conversation");
    this.binding = true;
    try {
      await this.initialize();
      // ACP replay is emitted during load, before its response arrives.
      if (resumeId) this.id = resumeId;
      this.replay = Boolean(resumeId);
      const result = await this.rpc!.request(
        this.provider === "codex"
          ? resumeId
            ? "thread/resume"
            : "thread/start"
          : resumeId
            ? "session/load"
            : "session/new",
        this.provider === "codex"
          ? {
              cwd: this.cwd,
              ...(resumeId
                ? { threadId: resumeId, excludeTurns: true }
                : { ephemeral: false }),
            }
          : {
              cwd: this.cwd,
              mcpServers: [],
              ...(resumeId ? { sessionId: resumeId } : {}),
            },
      );
      const data = object(result);
      const returnedId =
        this.provider === "codex"
          ? string(object(data.thread).id)
          : string(data.sessionId);
      // ACP load is allowed to omit sessionId: its target is the request sessionId.
      const id =
        returnedId ?? (this.provider === "kimi" ? resumeId : undefined);
      if (!id || (resumeId && id !== resumeId))
        throw new Error(
          "Provider returned an unexpected native conversation identity",
        );
      this.id = id;
      this.selection.bind(data);
      if (this.provider === "codex" && resumeId) {
        const thread = object(data.thread);
        this.paginatedHistory = thread.historyMode === "paginated";
        const page = await codexHistoryPage(
          this.rpc!,
          id,
          this.paginatedHistory,
        );
        data.turnsBackwardsCursor = null;
        data.itemsBackwardsCursor = page.nextCursor ?? null;
        this.emit({
          type: "history",
          details: {
            turns: codexHistoryTurns(page.items),
            historyMode: page.nextCursor ? "paginated" : "legacy",
          },
        });
      }
      this.state("ready");
      if (this.provider === "codex" && resumeId) this.reconcileCodexChildren();
      return {
        provider: this.provider,
        nativeId: id,
        cwd: this.cwd,
        metadata: result,
      };
    } catch (error) {
      this.fail(errorOf(error));
      throw error;
    } finally {
      this.binding = false;
      this.replay = false;
    }
  }
  async earlierHistory(cursor: string) {
    this.ensureOpen();
    if (this.provider !== "codex" || !this.id || this.binding)
      throw new Error("Codex history requires a bound conversation");
    return codexHistoryPage(this.rpc!, this.id, this.paginatedHistory, cursor);
  }

  async historyOutput(turnId: string, itemId: string): Promise<unknown> {
    this.ensureOpen();
    if (this.provider !== "codex" || !this.id || this.binding)
      throw new Error("Codex history requires a bound conversation");
    const page = object(
      await this.rpc!.request(
        "thread/items/read",
        { threadId: this.id, turnId, itemIds: [itemId] },
        undefined,
        "history",
      ),
    );
    const entry = Array.isArray(page.data) ? object(page.data[0]) : {};
    if (
      entry.turnId !== turnId ||
      object(entry.item).id !== itemId ||
      entry.outputDeferred
    )
      throw new Error("Codex did not return the selected history output");
    return entry.item;
  }

  async codexRolloutPath(nativeId: string): Promise<string> {
    if (this.provider !== "codex" || this.id || this.binding)
      throw new Error(
        "Checking a saved Codex session requires an unbound client",
      );
    await this.initialize();
    const response = object(
      await this.rpc!.request(
        "thread/read",
        { threadId: nativeId, includeTurns: false },
        undefined,
        "read-only",
      ),
    );
    const thread = object(response.thread);
    const rollout = string(thread.path);
    if (thread.id !== nativeId || !rollout || !isAbsolute(rollout))
      throw new Error("Codex could not identify this saved session file");
    return rollout;
  }

  async supportsLinkedCodexTransfer(): Promise<boolean> {
    if (this.provider !== "codex") return false;
    await this.initialize();
    return this.codexVersion === "0.172.0";
  }

  async codexLinkedTransferProof(nativeId: string) {
    if (!(await this.supportsLinkedCodexTransfer()))
      throw new Error("Linked transfers require Codex 0.172.0");
    return codexLinkedHistoryProof(this.rpc!, nativeId);
  }

  async codexReindexLinkedTransfer(nativeId: string, lastTurnId: string) {
    if (this.id || this.binding || !(await this.supportsLinkedCodexTransfer()))
      throw new Error(
        "Linked transfer indexing requires an unbound Codex 0.172.0 client",
      );
    const result = object(
      await this.rpc!.request("thread/fork", {
        threadId: nativeId,
        cwd: this.cwd,
        lastTurnId,
        ephemeral: true,
        excludeTurns: true,
      }),
    );
    const fork = object(result.thread);
    const helperId = string(fork.id);
    if (!helperId || helperId === nativeId || fork.path !== null)
      throw new Error("Codex did not create a transient history index helper");
    const unsubscribed = object(
      await this.rpc!.request("thread/unsubscribe", {
        threadId: helperId,
      }),
    );
    if (unsubscribed.status !== "unsubscribed")
      throw new Error("Codex could not release the history index helper");
  }

  async codexDiscoverImportedThread(
    nativeId: string,
    rolloutPath: string,
    cwd = this.cwd,
  ): Promise<Conversation | undefined> {
    if (!(await this.supportsLinkedCodexTransfer())) return;
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = object(
        await this.rpc!.request("thread/list", {
          cwd,
          sourceKinds: [],
          limit: 100,
          useStateDbOnly: true,
          ...(cursor ? { cursor } : {}),
        }),
      );
      if (!Array.isArray(page.data))
        throw new Error(
          "Codex returned invalid imported session discovery data",
        );
      for (const row of page.data) {
        const thread = object(row);
        if (
          thread.id === nativeId &&
          thread.path === rolloutPath &&
          thread.cwd === cwd
        )
          return { provider: "codex", nativeId, cwd, metadata: row };
      }
      cursor = string(page.nextCursor);
      if (cursor && cursors.has(cursor))
        throw new Error("Provider repeated an imported session cursor");
      if (cursor) cursors.add(cursor);
    } while (cursor);
  }

  async discover(scope: DiscoveryScope = "directory"): Promise<Conversation[]> {
    await this.initialize();
    const result: Conversation[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = object(
        await this.rpc!.request(
          this.provider === "codex" ? "thread/list" : "session/list",
          {
            ...(scope === "directory" ? { cwd: this.cwd } : {}),
            ...(this.provider === "codex"
              ? { sourceKinds: [], limit: 100 }
              : {}),
            ...(cursor ? { cursor } : {}),
          },
        ),
      );
      const rows = this.provider === "codex" ? page.data : page.sessions;
      if (!Array.isArray(rows))
        throw new Error(
          "Provider returned invalid conversation discovery data",
        );
      for (const row of rows) {
        const data = object(row);
        const id = string(this.provider === "codex" ? data.id : data.sessionId);
        const savedDirectory = string(data.cwd);
        const cwd = scope === "all" ? savedDirectory : this.cwd;
        if (!id || !cwd || !isAbsolute(cwd)) continue;
        if (scope === "directory" && savedDirectory && savedDirectory !== cwd)
          continue;
        result.push({
          provider: this.provider,
          nativeId: id,
          cwd,
          metadata: row,
        });
      }
      cursor = string(page.nextCursor);
      if (cursor && cursors.has(cursor))
        throw new Error("Provider repeated a discovery cursor");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return result;
  }
  private async optionOperation(action: () => Promise<ProviderOptions>) {
    if (this.closed || this.failure || !this.id || this.binding)
      throw new ProviderOptionError(
        "not-ready",
        "A ready native conversation is required",
      );
    if (this.active || this.optionsBusy)
      throw new ProviderOptionError(
        "busy",
        "Provider options require an idle conversation",
      );
    this.optionsBusy = true;
    try {
      const result = await action();
      this.ensureOpen();
      return result;
    } catch (error) {
      if (error instanceof ProviderOptionError) throw error;
      throw new ProviderOptionError(
        "unavailable",
        "Native option state unavailable; reconnect or retry",
      );
    } finally {
      this.optionsBusy = false;
      for (const resolve of this.optionWaiters.splice(0)) resolve();
    }
  }
  async inspect(section: InspectionSection) {
    this.ensureOpen();
    if (!this.id || this.binding || !this.rpc)
      throw new Error("A connected native conversation is required");
    if (!["status", "skills", "plugins", "config", "agents"].includes(section))
      throw new Error("Unknown inspection section");
    return this.inspection.read(
      this.provider,
      this.id,
      this.cwd,
      section,
      (method, params) =>
        this.rpc!.request(
          method,
          params,
          undefined,
          section === "agents" ? "read-only" : undefined,
        ),
    );
  }
  private async prepareDraftOptions(timeout?: number) {
    if (this.provider !== "codex" || this.id || this.binding)
      throw new Error("Draft model discovery requires an unbound Codex client");
    await this.initialize();
    return (method: string, params: unknown) =>
      this.rpc!.request(method, params, timeout, "read-only");
  }
  async getCodexDraftConfig(timeout?: number) {
    const request = await this.prepareDraftOptions(timeout);
    return readCodexDraftConfig(request, this.cwd);
  }
  async getDraftOptions(
    selection: ProviderOptions["current"],
    change?: DraftOptionChange,
    configuration?: Promise<Record<string, unknown>>,
  ): Promise<ProviderOptions> {
    const request = await this.prepareDraftOptions();
    return readCodexDraftOptions(
      request,
      this.cwd,
      selection,
      change,
      configuration,
    );
  }
  getOptions() {
    return this.optionOperation(() =>
      this.selection.read((method, params) =>
        this.rpc!.request(method, params),
      ),
    );
  }
  getSelection(): ProviderOptions["current"] {
    this.ensureOpen();
    if (!this.id || this.binding)
      throw new ProviderOptionError(
        "not-ready",
        "The source chat model is not ready",
      );
    if (this.selectionChanges)
      throw new ProviderOptionError(
        "busy",
        "The source chat model is still changing",
      );
    return this.selection.snapshot();
  }
  async setOption(selection: ProviderSelection) {
    const captured = { ...selection };
    this.selectionChanges++;
    try {
      return await this.optionOperation(() =>
        this.selection.set(captured, this.id!, (method, params) =>
          this.rpc!.request(method, params),
        ),
      );
    } finally {
      this.selectionChanges--;
    }
  }
  async resolveSkills(
    text: string,
    selected: Array<{ name: string; path: string }> = [],
  ): Promise<Array<{ name: string; path: string }>> {
    if (this.provider === "codex" && questionAnswers(text).length) return [];
    const names = [
      ...new Set(
        [...text.matchAll(/(?:^|\s)\$([\w:.-]+)/g)].map((match) => match[1]!),
      ),
    ];
    if (!names.length && !selected.length) return [];
    if (this.provider !== "codex") {
      if (selected.length)
        throw new Error(
          "Native skill references are unavailable for this provider",
        );
      return [];
    }
    const catalog = (await this.inspect("skills")).entries.flatMap((entry) =>
      entry.skill ? [entry.skill] : [],
    );
    for (const skill of selected) {
      if (
        !names.includes(skill.name) ||
        !catalog.some(
          (entry) => entry.name === skill.name && entry.path === skill.path,
        )
      )
        throw new Error(`Selected skill is no longer available: ${skill.name}`);
      if (selected.filter((entry) => entry.name === skill.name).length > 1)
        throw new Error(`Choose one specific skill named ${skill.name}`);
    }
    return names.flatMap((name) => {
      const explicit = selected.find((entry) => entry.name === name);
      if (explicit) return [explicit];
      const matches = catalog.filter((entry) => entry.name === name);
      if (matches.length > 1)
        throw new Error(
          `Choose a specific skill named ${name}; several native paths match`,
        );
      return matches;
    });
  }

  private codexInput(
    text: string,
    images: NonNullable<SteeringInput["images"]>,
    skills: NonNullable<SteeringInput["skills"]>,
  ) {
    return [
      ...skills.map((skill) => ({ type: "skill", ...skill })),
      ...(text ? [{ type: "text", text }] : []),
      ...images.flatMap((image, index) => [
        { type: "text", text: `[Image ${image.reference ?? index + 1}]` },
        { type: "image", url: `data:${image.mimeType};base64,${image.data}` },
      ]),
    ];
  }

  activeTurnIdentity(): string | undefined {
    return this.steeringUnavailable ? undefined : this.liveCodexTurnIdentity();
  }

  unsupportedSteeringTurnIdentity(): string | undefined {
    return this.steeringUnavailable ? this.liveCodexTurnIdentity() : undefined;
  }

  liveCodexTurnIdentity(): string | undefined {
    if (this.provider === "codex" && !this.failure && !this.closed)
      return this.active?.cancelRequested ? undefined : this.active?.id;
  }

  async codexHookConfigPath() {
    const { rpc, cwd } = this;
    this.ensureOpen();
    if (this.provider !== "codex" || !rpc || !this.id)
      throw new Error("The original Codex session is unavailable.");
    return (await codexHookUserConfig(rpc, cwd)).file;
  }

  async reloadCodexHookTrust() {
    const { rpc, id, cwd } = this;
    if (
      this.provider !== "codex" ||
      !rpc ||
      !id ||
      this.active ||
      this.approvals.size
    )
      throw new Error("Finish the active Codex turn before refreshing hooks.");
    // The owner accepts no configuration changes through this method.
    await rpc.request(
      "config/batchWrite",
      { edits: [], reloadUserConfig: true },
      5_000,
      "reconcile",
    );
    const hooks = codexHookInventory(
      await rpc.request("hooks/list", { threadId: id }, 5_000, "read-only"),
      cwd,
    );
    if (this.closed || this.rpc !== rpc || this.id !== id || this.cwd !== cwd)
      throw new Error("The Codex session changed while refreshing hooks.");
    return hooks
      .filter(({ status, enabled }) => status === "trusted" && enabled)
      .map(({ key, hash }) => ({ key, hash }));
  }

  async checkCodexMessengerReadiness(
    stop: ManagedCodexStop,
  ): Promise<CodexMessengerReadiness> {
    const { rpc, id } = this;
    const mcp = this.options.messengerMcp;
    if (this.provider !== "codex" || !mcp || !rpc || !id)
      return "tool-unavailable";
    const cwd = this.cwd;
    const [config, inventory, hooks] = await Promise.all([
      rpc
        .request(
          "config/read",
          { cwd, includeLayers: false },
          2_000,
          "read-only",
        )
        .catch(() => undefined),
      rpc
        .request(
          "mcpServerStatus/list",
          {
            threadId: id,
            serverName: messengerServerName,
            detail: "toolsAndAuthOnly",
          },
          2_000,
          "read-only",
        )
        .catch(() => undefined),
      rpc
        .request("hooks/list", { threadId: id }, 2_000, "read-only")
        .catch(() => undefined),
    ]);
    if (this.rpc !== rpc || this.id !== id || this.cwd !== cwd || this.closed)
      return "tool-unavailable";
    const readiness = codexMessengerReadiness(
      config,
      inventory,
      hooks,
      cwd,
      mcp,
      stop,
    );
    if (readiness !== "stop-unavailable") return readiness;
    const currentHooks = await rpc
      .request("hooks/list", { cwds: [cwd] }, 2_000, "read-only")
      .catch(() => undefined);
    if (this.rpc !== rpc || this.id !== id || this.cwd !== cwd || this.closed)
      return "tool-unavailable";
    const current = codexMessengerReadiness(
      config,
      inventory,
      currentHooks,
      cwd,
      mcp,
      stop,
    );
    return current === "ready" || current === "stop-untrusted"
      ? "stop-stale"
      : readiness;
  }

  async ensureMessengerReady(): Promise<void> {
    if (!this.options.readCodexStop) return;
    const stop = await this.options.readCodexStop();
    const readiness = stop
      ? await this.checkCodexMessengerReadiness(stop)
      : "stop-unavailable";
    if (readiness === "ready") {
      this.messengerToolStatus = "ready";
      return;
    }
    this.messengerToolStatus =
      readiness === "stop-unavailable" ? "setup-required" : "unavailable";
    if (readiness === "stop-stale")
      throw new StaleCodexMessengerStopError(
        "The Codex thread has an outdated messaging hook snapshot",
      );
    if (readiness === "stop-untrusted")
      throw new Error(
        "Review and trust the Cod messaging Stop hook in Codex. Your message was not sent.",
      );
    if (readiness === "stop-unavailable")
      throw new Error(
        "Review the managed Codex integration to make the messaging Stop hook available. Your message was not sent.",
      );
    throw new Error(
      "Codex could not connect to Cod messaging. Your message was not sent. Retry when the connection is available.",
    );
  }

  private codexGuidanceContext() {
    if (!this.options.readCodexStop) return {};
    return {
      additionalContext:
        this.messengerToolStatus === "ready"
          ? {
              "cod-messenger": {
                kind: "application",
                value: messengerGuidance,
              },
            }
          : {},
    };
  }

  async steer(
    { text, images = [], skills = [] }: SteeringInput,
    expectedTurnId: string,
    clientId: string,
  ): Promise<"accepted" | "uncertain" | "unsupported"> {
    if (this.provider !== "codex")
      throw new Error(
        "This provider does not support sending to the current turn",
      );
    this.ensureOpen();
    const resolvedSkills = await this.resolveSkills(text, skills);
    this.ensureOpen();
    if (!this.id || this.activeTurnIdentity() !== expectedTurnId)
      throw new Error("The selected turn is no longer active");
    try {
      const result = object(
        await this.rpc!.request(
          "turn/steer",
          {
            threadId: this.id,
            expectedTurnId,
            clientUserMessageId: clientId,
            input: this.codexInput(text, images, resolvedSkills),
            ...this.codexGuidanceContext(),
          },
          undefined,
          "reconcile",
        ),
      );
      return result.turnId === expectedTurnId ? "accepted" : "uncertain";
    } catch (error) {
      if (error instanceof ProviderRpcError) {
        if (error.code === -32601) {
          this.steeringUnavailable = true;
          return "unsupported";
        }
        if (error.code === -32600 || error.code === -32602) throw error;
      }
      return "uncertain";
    }
  }

  private async findInCodexHistory(
    method: "thread/items/list" | "thread/turns/list",
    target: Record<string, unknown>,
    match: (row: Record<string, unknown>) => boolean,
  ): Promise<Record<string, unknown> | null> {
    this.ensureOpen();
    if (this.provider !== "codex" || !this.id || this.binding)
      throw new Error("Codex history requires a bound conversation");
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (seen.size < 20) {
      const page = await readCodexHistoryPage(
        this.rpc!,
        method,
        { threadId: this.id, ...target, cursor },
        30,
      );
      if (!Array.isArray(page.data) || !("nextCursor" in page))
        throw new Error("Codex did not confirm the selected turn history");
      const found = page.data.map(object).find(match);
      if (found) return found;
      if (page.nextCursor === null) return null;
      cursor = string(page.nextCursor);
      if (!cursor || seen.has(cursor)) break;
      seen.add(cursor);
    }
    throw new Error(
      "Codex could not finish checking the selected turn history",
    );
  }

  async findSteeredItem(
    turnId: string,
    clientId: string,
  ): Promise<string | null> {
    // Capture terminal state before reading items. A negative item lookup
    // while native work can still consume the input is not a rejection.
    const turn = await this.findInCodexHistory(
      "thread/turns/list",
      { itemsView: "summary" },
      (row) => row.id === turnId,
    );
    const match = await this.findInCodexHistory(
      "thread/items/list",
      { turnId, deferOutput: {} },
      (row) => {
        if (row.turnId !== turnId)
          throw new Error("Codex returned items from a different turn");
        const item = object(row.item);
        return item.type === "userMessage" && item.clientId === clientId;
      },
    );
    if (match) {
      const id = string(object(match.item).id);
      if (!id) throw new Error("Codex omitted the message identity");
      return id;
    }
    if (!["completed", "interrupted", "failed"].includes(String(turn?.status)))
      throw new Error(
        "Codex did not confirm that the selected turn has finished",
      );
    return null;
  }

  supportsQueuedReceiptReadback(): boolean {
    return this.provider === "codex" && this.codexVersion === "0.174.0";
  }

  async findSubmittedItem(clientId: string, ownerStopped: boolean) {
    if (!this.supportsQueuedReceiptReadback()) return undefined;
    const idleNative = async () => {
      if (this.active || !this.id) return false;
      const threadId = this.id;
      const [queue, result] = await Promise.all([
        this.rpc!.request(
          "thread/queue/list",
          { threadId, limit: 1 },
          undefined,
          "read-only",
        ),
        this.rpc!.request(
          "thread/read",
          { threadId, includeTurns: false },
          undefined,
          "read-only",
        ),
      ]);
      const queued = object(queue);
      const thread = object(object(result).thread);
      return (
        !this.active &&
        thread.id === threadId &&
        object(thread.status).type === "idle" &&
        Array.isArray(queued.data) &&
        queued.data.length === 0 &&
        queued.nextCursor === null
      );
    };
    const canEstablishAbsence =
      ownerStopped && (await idleNative().catch(() => false));
    const match = await this.findInCodexHistory(
      "thread/items/list",
      { sortDirection: "desc" },
      (row) => {
        const item = object(row.item);
        return item.type === "userMessage" && item.clientId === clientId;
      },
    );
    if (match) {
      const turnId = string(match.turnId);
      const itemId = string(object(match.item).id);
      if (!turnId || !itemId)
        throw new Error("Codex omitted the message identity");
      return { turnId, itemId };
    }
    if (!canEstablishAbsence || this.active) return undefined;
    const unsettled = await this.findInCodexHistory(
      "thread/turns/list",
      { itemsView: "summary" },
      (row) =>
        !["completed", "interrupted", "failed"].includes(String(row.status)),
    );
    return !unsettled && (await idleNative().catch(() => false))
      ? null
      : undefined;
  }

  private identifyCodexInput(
    active: ActiveTurn,
    item: Record<string, unknown>,
  ): void {
    if (
      !active.identifyInput ||
      !active.id ||
      item.type !== "userMessage" ||
      typeof item.id !== "string" ||
      active.clientUserMessageId !== string(item.clientId)
    )
      return;
    const accept = active.identifyInput;
    delete active.identifyInput;
    accept(active.id, item.id);
  }

  async send(
    text: string,
    images: import("./types").ImageAttachment[] = [],
    selectedSkills: Array<{ name: string; path: string }> = [],
    submission?: Parameters<ProviderAdapter["send"]>[3],
  ): Promise<TurnOutcome> {
    this.ensureOpen();
    const cancellationSequence = this.cancellationSequence;
    // Renderer metadata discovery can overlap an accepted prompt after resume.
    // Finish that native operation before starting inference or reading overrides.
    while (this.optionsBusy) {
      await new Promise<void>((resolve) => this.optionWaiters.push(resolve));
      this.ensureOpen();
    }
    if (!this.id || this.binding)
      throw new Error("Create or resume a native conversation first");
    if (this.active) throw new Error("A provider turn is already active");
    if (cancellationSequence !== this.cancellationSequence) {
      const outcome: TurnOutcome = {
        status: "cancelled",
        nativeReason: "cancelled-before-dispatch",
      };
      this.emit({ type: "completed", outcome });
      this.state("ready");
      return outcome;
    }
    if (!text.trim() && !images.length)
      throw new Error("Prompt must not be empty");
    const resolvedSkills = await this.resolveSkills(text, selectedSkills);
    this.ensureOpen();
    if (this.active) throw new Error("A provider turn is already active");
    if (cancellationSequence !== this.cancellationSequence) {
      const outcome: TurnOutcome = {
        status: "cancelled",
        nativeReason: "cancelled-before-dispatch",
      };
      this.emit({ type: "completed", outcome });
      this.state("ready");
      return outcome;
    }
    let active!: ActiveTurn;
    const result = new Promise<TurnOutcome>((resolve, reject) => {
      active = {
        buffer: [],
        resolve,
        reject,
        clientUserMessageId: submission?.clientUserMessageId,
        identifyInput: submission?.identifyInput,
        // Codex acknowledges turn/start separately from native completion.
        // A quiet accepted turn is still owned until completion or disconnect.
        timer: this.provider === "kimi" ? this.kimiTurnTimer() : undefined,
      };
    });
    this.active = active;
    this.state("working");
    // Do not await acceptance before returning the completion promise: early notifications are buffered.
    void (async () => {
      try {
        if (this.provider === "codex") {
          const started = object(
            await this.rpc!.request("turn/start", {
              threadId: this.id,
              ...(submission?.clientUserMessageId && {
                clientUserMessageId: submission.clientUserMessageId,
              }),
              input: this.codexInput(text, images, resolvedSkills),
              ...this.codexGuidanceContext(),
              ...this.selection.overrides(),
            }),
          );
          if (this.active !== active) return;
          const turn = object(started.turn);
          active.id = string(turn.id);
          if (!active.id)
            throw new Error("Provider omitted native turn identity");
          submission?.accepted();
          if (Array.isArray(turn.items)) {
            for (const item of turn.items)
              this.identifyCodexInput(active, object(item));
          }
          const buffered = active.buffer.splice(0);
          for (const message of buffered) this.receive(message);
          if (this.active === active && active.cancelRequested)
            await this.cancel();
        } else {
          const response = object(
            await this.rpc!.request(
              "session/prompt",
              {
                sessionId: this.id,
                prompt: [
                  ...(text ? [{ type: "text", text }] : []),
                  ...images.flatMap((image, index) => [
                    {
                      type: "text",
                      text: `[Image ${image.reference ?? index + 1}]`,
                    },
                    {
                      type: "image",
                      mimeType: image.mimeType,
                      data: image.data,
                    },
                  ]),
                ],
              },
              this.options.turnTimeoutMs ?? 60 * 60 * 1000,
            ),
          );
          if (this.active !== active) return;
          const reason = string(response.stopReason);
          if (!reason) throw new Error("Provider omitted native stop reason");
          if (reason === "cancelled")
            this.finish({ status: "cancelled", nativeReason: reason });
          else if (reason === "end_turn") {
            if (!active.outputReceived)
              throw new Error(
                "Kimi returned no response. Check account limits or continue in its CLI for details.",
              );
            this.finish({ status: "completed", nativeReason: reason });
          } else
            throw new Error(`Provider stopped before completion: ${reason}`);
        }
      } catch (error) {
        this.fail(errorOf(error));
      }
    })();
    return result;
  }
  async sendToolResult(
    result: ToolResult,
    requireDispatchedTurn: boolean,
    managedInputId?: string,
  ): Promise<string> {
    this.ensureOpen();
    if (this.provider !== "codex")
      throw new Error("Tool results are only supported in Codex conversations");
    if (!this.id || this.binding)
      throw new Error("Create or resume a native conversation first");
    if (requireDispatchedTurn && !this.active)
      throw new Error("A message is being prepared for this conversation");
    const managedStart = managedInputId
      ? { inputId: managedInputId }
      : undefined;
    if (managedStart) {
      if (
        this.active ||
        this.managedIdleResult ||
        this.messengerToolStatus !== "ready"
      )
        throw new Error(
          "The conversation changed while preparing the tool result",
        );
      this.managedIdleResult = managedStart;
    }

    try {
      const started = object(
        await this.rpc!.request("turn/start", {
          threadId: this.id,
          input: [],
          toolOutput: { ...result, retain: true },
          ...(managedStart && this.codexGuidanceContext()),
          ...(this.active ? {} : this.selection.overrides()),
        }),
      );
      this.ensureOpen();
      const turnId = string(object(started.turn).id);
      if (!turnId) throw new Error("Provider omitted native turn identity");
      // Codex may respond before turn/started. Claim the accepted turn before
      // permitting a pending user message to start another turn.
      this.observeCodexTurnStart(turnId);
      if (managedStart && this.managedIdleResult?.nativeTurnId !== turnId)
        throw new Error(
          "The provider acknowledged a different tool result turn",
        );
      return turnId;
    } catch (error) {
      throw new Error(
        `Tool result delivery was not confirmed. Inspect native history before resending. ${errorOf(error).message}`,
      );
    } finally {
      if (managedStart && this.managedIdleResult === managedStart)
        this.managedIdleResult = undefined;
    }
  }

  private observeCodexTurnStart(turnId: string): void {
    if (this.active || this.binding || this.finishedTurns.has(turnId)) return;
    this.active = {
      id: turnId,
      external: true,
      buffer: [],
      resolve: () => {},
      reject: () => {},
    };
    const managedStart = this.managedIdleResult;
    const managedInputId = managedStart?.nativeTurnId
      ? undefined
      : managedStart?.inputId;
    if (managedStart && managedInputId) managedStart.nativeTurnId = turnId;
    this.emit({
      type: "turn-started",
      nativeTurnId: turnId,
      ...(managedInputId && { managedInputId }),
    });
    this.state("working");
  }

  private noteCodexExternalInput(source: "agent" | "user"): void {
    const active = this.active;
    if (
      !active?.external ||
      this.messengerToolStatus !== "ready" ||
      active.externalInput === "user" ||
      active.externalInput === source
    )
      return;
    if (source === "agent" || active.externalInput === "agent")
      this.emit({ type: "agent-callback", agentOnly: source === "agent" });
    active.externalInput = source;
  }

  private kimiTurnTimer() {
    return setTimeout(
      () => {
        this.fail(
          new Error("Provider turn timed out; controller must be resumed"),
        );
      },
      this.options.turnTimeoutMs ?? 60 * 60 * 1000,
    );
  }

  private reconcileCodexChildren(childId?: string) {
    const parentThreadId = this.id;
    const rpc = this.rpc;
    if (!rpc || !parentThreadId) return;
    void this.background
      .reconcileChildren(
        childId,
        () =>
          listCodexChildren(
            (method, params) => rpc.request(method, params, 5_000, "read-only"),
            parentThreadId,
            childId,
          ),
        (update) => this.emit({ type: "background", ...update }),
        () => !this.closed && !this.failure && this.id === parentThreadId,
      )
      .catch(() => {
        // Missing child lookup support does not affect ordinary chat or
        // direct subagent lifecycle events.
      });
  }

  private receive(message: RpcMessage) {
    if (this.closed || this.failure) return;
    const p = message.params;
    const origin = this.provider === "codex" ? p.threadId : p.sessionId;
    // Native activity can outlive its turn. Track it without admitting late
    // messages, approvals or turns from unrelated threads.
    if (this.provider === "codex" && this.id) {
      for (const update of this.background.finishTurn(this.id, message))
        this.emit({ type: "background", ...update });
      const update = this.background.observe(this.id, message, (childId) =>
        this.reconcileCodexChildren(childId),
      );
      if (update) this.emit({ type: "background", ...update });
    }
    if (origin !== this.id || !this.id) {
      if (message.id !== undefined)
        this.rpc?.reject(
          message.id,
          -32602,
          "Request does not belong to this conversation",
        );
      return;
    }
    if (
      this.provider === "codex" &&
      message.method === "thread/tokenUsage/updated"
    ) {
      this.inspection.updateUsage(p.tokenUsage);
      return;
    }
    if (
      this.provider === "kimi" &&
      message.method === "session/update" &&
      object(p.update).sessionUpdate === "usage_update"
    ) {
      this.inspection.updateUsage(p.update);
      return;
    }
    if (
      this.provider === "kimi" &&
      message.method === "session/update" &&
      object(p.update).sessionUpdate === "config_option_update"
    ) {
      this.selection.update(object(p.update).configOptions);
      return;
    }
    if (this.provider === "codex" && this.active && !this.active.id) {
      if (this.active.buffer.length >= 1000) {
        this.fail(new Error("Too many provider events before turn identity"));
        void this.rpc?.close();
        return;
      }
      this.active.buffer.push(message);
      return;
    }
    if (this.provider === "codex") {
      const turnId = string(p.turnId) ?? string(object(p.turn).id);
      // Native queue/goal continuations start without a Cod turn/start request.
      // Only an explicit start for our bound thread may establish ownership;
      // arbitrary late item events must never resurrect a finished turn.
      if (
        message.method === "turn/started" &&
        message.id === undefined &&
        turnId
      )
        this.observeCodexTurnStart(turnId);
      if (!this.active || turnId !== this.active.id) {
        if (message.id !== undefined)
          this.rpc?.reject(
            message.id,
            -32602,
            "Request does not belong to the active turn",
          );
        return;
      }
    }
    if (message.id !== undefined) {
      this.requestPermission(message);
      return;
    }
    if (this.provider === "codex") {
      if (message.method === "turn/plan/updated" && this.active) {
        const announced = (this.active.announcedPlanSteps ??= new Set());
        // The native plan is explicit progress. Free-form explanation and
        // reasoning items are outside this user-visible projection.
        if (Array.isArray(p.plan)) {
          for (const entry of p.plan) {
            if (announced.size >= 64) break;
            const { step, status } = object(entry);
            if (
              typeof step !== "string" ||
              (status !== "inProgress" && status !== "completed")
            )
              continue;
            const text = step.trim().slice(0, 512);
            if (!text || announced.has(text)) continue;
            announced.add(text);
            this.emit({
              type: "tool",
              phase: "completed",
              replay: false,
              details: {
                type: "codexPlanStep",
                id: `codex-plan:${this.active.id}:${createHash("sha256").update(text).digest("hex")}`,
                text,
              },
            });
          }
        }
        return;
      }
      if (message.method === "rawResponseItem/completed") {
        const item = object(p.item);
        // Retained agent mail is a separate native item, not user-role text.
        if (
          item.type === "agent_message" &&
          string(item.author) &&
          string(item.recipient)
        )
          this.noteCodexExternalInput("agent");
        else if (item.type === "message" && item.role === "user")
          this.noteCodexExternalInput("user");
        return;
      }
      if (
        message.method === "item/agentMessage/delta" &&
        typeof p.delta === "string"
      )
        this.emit({
          type: "text",
          role: "assistant",
          text: p.delta,
          replay: false,
          itemId: string(p.itemId),
        });
      else if (
        message.method === "item/started" ||
        message.method === "item/completed"
      ) {
        const item = object(p.item);
        if (this.active) this.identifyCodexInput(this.active, item);
        if (item.type === "userMessage") this.noteCodexExternalInput("user");
        if (
          item.type === "userMessage" &&
          typeof item.id === "string" &&
          ((message.method === "item/started" &&
            (this.active?.external ||
              (typeof item.clientId === "string" &&
                item.clientId !== this.active?.clientUserMessageId))) ||
            (message.method === "item/completed" &&
              Array.isArray(item.content) &&
              item.content.some((part) => {
                const content = string(object(part).text);
                return !!content && questionAnswers(content).length > 0;
              })))
        ) {
          this.emit({
            type: "text",
            role: "user",
            itemId: item.id,
            clientId: string(item.clientId),
            nativeTurnId: this.active?.id,
            text: (Array.isArray(item.content) ? item.content : [])
              .map(
                (part) =>
                  string(object(part).text) ??
                  `[Native ${string(object(part).type) ?? "non-text"} content]`,
              )
              .join("\n"),
            replay: false,
          });
        }
        if (item.type === "agentMessage" && typeof item.id === "string") {
          this.emit({
            type: "message-meta",
            itemId: item.id,
            phase:
              item.phase === "commentary"
                ? "commentary"
                : item.phase === "partial_answer"
                  ? "partial"
                  : item.phase === "final_answer"
                    ? "final"
                    : undefined,
            ...(item.delivery === "async" && { delivery: "async" }),
            interactive:
              Array.isArray(item.questions) && item.questions.length > 0,
            ...(message.method === "item/completed"
              ? {
                  questions: codexQuestions(item.id, item.questions),
                  ...(typeof item.text === "string" ? { text: item.text } : {}),
                }
              : {}),
          });
        }
        if (
          [
            "commandExecution",
            "fileChange",
            "mcpToolCall",
            "dynamicToolCall",
            "functionCallOutput",
            "webSearch",
            "collabAgentToolCall",
          ].includes(String(item.type))
        )
          this.emit({
            type: "tool",
            phase: message.method === "item/started" ? "started" : "completed",
            details: item,
            replay: false,
          });
      } else if (message.method === "turn/completed") {
        const turn = object(p.turn);
        if (turn.status === "completed" || turn.status === "interrupted")
          this.finish({
            status: turn.status === "completed" ? "completed" : "cancelled",
            nativeReason: String(turn.status),
          });
        else
          this.fail(
            new Error(
              string(object(turn.error).message) ??
                `Native turn failed: ${String(turn.status)}`,
            ),
          );
      } else if (message.method === "error")
        this.emit({
          type: "diagnostic",
          message: string(object(p.error).message) ?? "Native provider error",
        });
    } else if (
      message.method === "session/update" &&
      (this.active || this.replay)
    ) {
      const update = object(p.update);
      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk" || kind === "user_message_chunk") {
        const content = object(update.content);
        if (
          kind === "agent_message_chunk" &&
          content.type === "text" &&
          typeof content.text === "string" &&
          content.text.trim() &&
          this.active
        )
          this.active.outputReceived = true;
        if (content.type === "text" && typeof content.text === "string")
          this.emit({
            type: "text",
            role: kind === "agent_message_chunk" ? "assistant" : "user",
            text: content.text,
            replay: this.replay,
          });
        else this.emit({ type: "history", details: update });
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        if (this.active) this.active.outputReceived = true;
        this.emit({
          type: "tool",
          phase: kind === "tool_call" ? "started" : "updated",
          details: update,
          replay: this.replay,
        });
      } else this.emit({ type: "history", details: update });
    }
  }
  private requestPermission(message: RpcMessage) {
    const id = message.id!;
    if ([...this.approvals.values()].some((request) => request.rpcId === id)) {
      this.rpc!.reject(id, -32600, "Duplicate permission request");
      return;
    }
    if (!this.active) {
      this.rpc!.reject(id, -32602, "No active turn");
      return;
    }
    const nativeOptions = new Map<string, unknown>();
    let options: PermissionOption[];
    if (
      this.provider === "codex" &&
      [
        "item/commandExecution/requestApproval",
        "item/fileChange/requestApproval",
      ].includes(message.method)
    ) {
      options = [
        { id: "allow_once", label: "Allow once", kind: "allow_once" },
        { id: "deny", label: "Deny", kind: "reject_once" },
      ];
      nativeOptions.set("allow_once", { decision: "accept" });
      nativeOptions.set("deny", { decision: "decline" });
    } else if (
      this.provider === "kimi" &&
      message.method === "session/request_permission"
    ) {
      const rows = message.params.options;
      if (!Array.isArray(rows)) {
        this.rpc!.reject(id, -32602, "Missing permission options");
        return;
      }
      options = rows.flatMap((row) => {
        const option = object(row);
        const key = string(option.optionId),
          label = string(option.name),
          kind = string(option.kind);
        if (!key || !label || !kind || nativeOptions.has(key)) return [];
        nativeOptions.set(key, {
          outcome: { outcome: "selected", optionId: key },
        });
        return [{ id: key, label, kind }];
      });
    } else {
      this.rpc!.reject(
        id,
        -32601,
        "This native request is not supported by Cod",
      );
      return;
    }
    if (!options.length) {
      this.rpc!.reject(id, -32602, "No valid permission options");
      return;
    }
    const requestId = `permission-${this.controllerId}-${++this.permissionSequence}`;
    this.approvals.set(requestId, { rpcId: id, options, nativeOptions });
    this.state("waiting");
    this.emit({
      type: "permission",
      requestId,
      options,
      details: message.params,
    });
  }
  async permission(requestId: string, optionId: string) {
    this.ensureOpen();
    const request = this.approvals.get(requestId);
    if (!request) throw new Error("Permission request is no longer pending");
    if (!request.nativeOptions.has(optionId))
      throw new Error("Unknown permission option");
    this.rpc!.respond(request.rpcId, request.nativeOptions.get(optionId));
    this.approvals.delete(requestId);
    this.emit({ type: "permission-resolved", requestId });
    if (!this.approvals.size && this.active) this.state("working");
  }
  async cancel() {
    this.ensureOpen();
    this.cancellationSequence += 1;
    if (!this.active) return;
    for (const [requestId, request] of this.approvals) {
      this.rpc!.respond(
        request.rpcId,
        this.provider === "kimi"
          ? { outcome: { outcome: "cancelled" } }
          : { decision: "decline" },
      );
      this.emit({ type: "permission-resolved", requestId });
    }
    this.approvals.clear();
    if (this.provider === "kimi")
      this.rpc!.notify("session/cancel", { sessionId: this.id });
    else {
      if (!this.active.id) {
        this.active.cancelRequested = true;
        return;
      }
      await this.rpc!.request("turn/interrupt", {
        threadId: this.id,
        turnId: this.active.id,
      });
    }
  }
  private finish(outcome?: TurnOutcome, error?: Error) {
    const active = this.active;
    this.active = undefined;
    for (const requestId of this.approvals.keys())
      this.emit({ type: "permission-resolved", requestId });
    this.approvals.clear();
    if (!active) return;
    if (active.id) {
      this.finishedTurns.add(active.id);
      if (this.finishedTurns.size > 128)
        this.finishedTurns.delete(this.finishedTurns.values().next().value!);
    }
    clearTimeout(active.timer);
    if (error) active.reject(error);
    else if (outcome) {
      active.resolve(outcome);
      this.emit({ type: "completed", outcome });
      this.state("ready");
    }
  }
  async dispose() {
    if (!this.closed) {
      this.closed = true;
      this.finish(undefined, new Error("Provider adapter is disposed"));
      this.state("closed");
    }
    await this.rpc?.close();
  }
}
