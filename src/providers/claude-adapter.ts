import { randomUUID } from "node:crypto";
import type {
  ModelInfo,
  Options,
  Query,
  SDKMessage,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  discoverClaudeSessions,
  openClaudeSession,
  readClaudeMessages,
  readClaudeFollowup,
  readClaudeSession,
} from "./claude-native.ts";
import { gatewayChoiceChanged, ProviderOptionError } from "./option-error.ts";
import { claudeModelName } from "./claude-model-label.ts";
import { emptyHistory, stageClaudeHistory } from "../conversation-history.ts";
import {
  claudeNativeCommandText,
  claudePromptText,
  trailingImageMarker,
} from "../message-label.ts";
import { messengerServerName, messengerToolName } from "../messenger.ts";
import type {
  AdapterOptions,
  BackgroundActivity,
  ClaudePermissionMode,
  Conversation,
  DiscoveryScope,
  DraftOptionChange,
  ImageAttachment,
  InspectionSection,
  ProviderAdapter,
  ProviderCapabilities,
  ProviderEvent,
  SteeringInput,
  ProviderOptions,
  ProviderSelection,
  TurnOutcome,
} from "./types.ts";

type EventBody = ProviderEvent extends infer E
  ? E extends ProviderEvent
    ? Omit<E, "provider" | "nativeId">
    : never
  : never;

type PermissionCallback = NonNullable<Options["canUseTool"]>;
type PermissionResult = NonNullable<Awaited<ReturnType<PermissionCallback>>>;
type ActiveTurn = ReturnType<typeof deferred<TurnOutcome>> & {
  authenticationFailed?: boolean;
  backgroundResponse?: true;
};

function modelChoice(models: ModelInfo[], value?: string) {
  return (
    models.find((model) => model.value === (value ?? "default")) ??
    (value
      ? (models.find(
          (model) => model.value !== "default" && model.resolvedModel === value,
        ) ?? models.find((model) => model.resolvedModel === value))
      : undefined)
  );
}

function effortChoices(model?: ModelInfo) {
  return model?.supportsEffort === false
    ? []
    : (model?.supportedEffortLevels ?? []);
}

export function nativeModels(models: ModelInfo[]) {
  return models.map(({ value, displayName, resolvedModel }) => {
    const id = resolvedModel ?? value;
    const modelName = claudeModelName(
      value.endsWith("[1m]") && !id.endsWith("[1m]") ? id + "[1m]" : id,
    );
    const officialName = displayName.replace(/^Claude /, "");
    if (modelName) {
      if (value === "default")
        return {
          value,
          label: displayName,
          menuLabel: `${displayName} — ${modelName}`,
        };
      const label =
        officialName === modelName ||
        (officialName.startsWith(modelName + " (") &&
          !officialName.includes(id))
          ? officialName
          : modelName;
      return { value, label };
    }
    if (
      !resolvedModel &&
      /^(?:Opus|Sonnet|Haiku|Fable|Mythos) \d{1,2}(?:\.\d{1,2})?(?: \(.+\))?$/.test(
        officialName,
      )
    )
      return { value, label: officialName };
    return {
      value,
      label: displayName,
      menuLabel: resolvedModel
        ? displayName === resolvedModel
          ? displayName
          : `${displayName} (${resolvedModel})`
        : `${displayName} (version unavailable)`,
    };
  });
}

function invalidChoice(option: string): never {
  throw new ProviderOptionError(
    "invalid-selection",
    `Choose an available Claude Code ${option}`,
  );
}

async function applySelection(
  query: Query,
  model?: string,
  effort?: Options["effort"] | null,
) {
  if (model) await query.setModel(model);
  if (effort !== undefined)
    await query.applyFlagSettings({ effortLevel: effort });
}

function draftOptions(
  models: ModelInfo[],
  configured: ProviderOptions["current"],
  selection: ProviderOptions["current"],
  change?: DraftOptionChange,
): ProviderOptions {
  const pending = { ...selection };
  if (pending.model && !modelChoice(models, pending.model)) {
    delete pending.model;
    delete pending.reasoning;
  }
  if (change?.option === "model") {
    if (change.value && !models.some((model) => model.value === change.value))
      invalidChoice("model");
    pending.model = change.value === "default" ? undefined : change.value;
  }
  const model = modelChoice(models, pending.model ?? configured.model);
  const efforts = effortChoices(model);
  if (change?.option === "reasoning") {
    const effort = efforts.find((entry) => entry === change.value);
    if (change.value && !effort) invalidChoice("effort");
    pending.reasoning = effort;
  } else if (
    pending.reasoning &&
    !efforts.some((entry) => entry === pending.reasoning)
  ) {
    delete pending.reasoning;
  }
  return {
    models: nativeModels(models).filter((choice) => choice.value !== "default"),
    reasoning: efforts.map((value) => ({ value, label: value })),
    current: {
      model: configured.model
        ? (modelChoice(models, configured.model)?.value ?? configured.model)
        : undefined,
      reasoning: pending.model ? undefined : configured.reasoning,
    },
    pending,
    selectionEffect: "next-turn",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function userInput(
  id: string,
  text: string,
  images: ImageAttachment[],
  priority?: SDKUserMessage["priority"],
): SDKUserMessage {
  return {
    type: "user",
    uuid: id as SDKUserMessage["uuid"],
    parent_tool_use_id: null,
    ...(priority ? { priority } : {}),
    message: {
      role: "user",
      content: [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...images.map((image) => ({
          type: "image" as const,
          source: {
            type: "base64" as const,
            media_type: image.mimeType,
            data: image.data,
          },
        })),
      ],
    },
  };
}

export class ClaudeAdapter implements ProviderAdapter {
  messengerToolStatus?: "ready" | "unavailable";
  readonly provider = "claude" as const;
  readonly capabilities: ProviderCapabilities = {
    nativeResume: true,
    permissions: true,
    cancel: true,
    discovery: true,
    modelSelection: true,
    modeSelection: false,
    history: "native-replay",
    caveats: ["Claude Code uses its native permission mode and history."],
  };
  private id: string | null = null;
  private closed = false;
  private failure?: Error;
  private native?: Awaited<ReturnType<typeof openClaudeSession>>;
  private opening?: ReturnType<typeof openClaudeSession>;
  private reading?: Promise<void>;
  private disposal?: Promise<void>;
  private input = deferred<SDKUserMessage | undefined>();
  private active?: ActiveTurn;
  private activeInput?: string;
  private nextInput?: { id: string; nativeTurnId: string };
  private offeredFollowupId?: string;
  private supportsNextPriority = false;
  private submission?: { id: string; accepted(): void };
  private interrupting = false;
  private listeners = new Set<(event: ProviderEvent) => void>();
  private permissions = new Map<
    string,
    {
      finish(result: PermissionResult): void;
      turn?: ActiveTurn;
      agentId?: string;
    }
  >();
  private backgroundToolKinds = new Map<string, "command" | "monitor">();
  private nativeTasks = new Map<
    string,
    { runId?: string; activity: BackgroundActivity; backgrounded?: boolean }
  >();
  private backgroundResponsePending?: "notification" | "init";
  private streamedItem?: string;
  private streamedWork?: {
    itemId: string;
    inputId: string;
    stage: "start" | "text" | "tool";
  };
  private sentText = new Set<string>();
  private model?: string;
  private observedPermissionMode: ClaudePermissionMode = "default";
  private permissionModeChange?: ReturnType<typeof deferred<void>>;
  private selection: ProviderOptions["current"] = {};
  private selectionWarning?: string;

  private readonly options: AdapterOptions;

  constructor(options: AdapterOptions) {
    this.options = options;
    if (options.onEvent) this.listeners.add(options.onEvent);
  }

  get nativeId() {
    return this.id;
  }

  get permissionMode() {
    return this.failure || this.closed
      ? undefined
      : this.observedPermissionMode;
  }

  subscribe(listener: (event: ProviderEvent) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: EventBody) {
    const envelope = {
      ...event,
      provider: this.provider,
      nativeId: this.id,
    } as ProviderEvent;
    for (const listener of this.listeners) {
      try {
        listener(envelope);
      } catch {
        /* A listener cannot interrupt the native session. */
      }
    }
  }

  async discover(scope: DiscoveryScope = "directory"): Promise<Conversation[]> {
    const sessions = await discoverClaudeSessions(
      scope === "directory" ? this.options.cwd : undefined,
    );
    return Promise.all(
      sessions.map(async (item) => {
        let preview = item.firstPrompt;
        let summary = item.summary;
        const command = preview && claudeNativeCommandText(preview);
        const commandSummary = claudeNativeCommandText(summary);
        if (
          command !== preview ||
          commandSummary !== summary ||
          (preview && trailingImageMarker.test(preview.trimEnd()))
        ) {
          // Check the native history before interpreting either an attachment
          // label or an envelope that might have been quoted by the user.
          const rows = await readClaudeMessages(
            item.cwd,
            item.sessionId,
            1,
          ).catch(() => []);
          const history = emptyHistory();
          stageClaudeHistory(history, rows, item.sessionId);
          const first = history.messages[0];
          if (first?.role === "user") {
            if (command && first.text.trim() === command.trim())
              preview = claudePromptText(command, first.images) || undefined;
            if (first.text === commandSummary) summary = commandSummary;
          }
        }
        return {
          provider: this.provider,
          nativeId: item.sessionId,
          cwd: item.cwd,
          metadata: {
            title:
              item.customTitle ??
              (item.summary === item.firstPrompt ? preview : summary),
            preview,
            updatedAt: item.lastModified,
          },
        };
      }),
    );
  }

  create() {
    return this.bind(randomUUID(), undefined);
  }

  async resume(id: string) {
    const history = await readClaudeSession(this.options.cwd, id);
    if (!history && this.options.unrecordedClaudeId !== id)
      throw new Error(
        "Claude Code has no saved session with that ID in this directory",
      );
    return this.bind(id, history);
  }

  private verifyGatewayFirstTurn?: () => Promise<void>;
  private gatewayModel?: ModelInfo;
  private gatewayChoiceUnavailable = false;

  private async bind(
    id: string,
    history: Awaited<ReturnType<typeof readClaudeSession>>,
  ): Promise<Conversation> {
    if (this.id || this.closed)
      throw new Error("Claude Code controller is already bound");
    if (!this.options.executable)
      throw new Error("Claude Code executable is unavailable");
    const savedGateway = this.options.claudeSelection?.claudeGateway;
    const gateway = savedGateway
      ? await this.options.claudeGatewayChoice?.().catch((error: unknown) => {
          if (!history || !(error instanceof ProviderOptionError)) throw error;
          return undefined;
        })
      : undefined;
    if (!history && savedGateway && !gateway)
      throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
    this.id = id;
    this.opening = openClaudeSession(
      {
        cwd: this.options.cwd,
        executable: this.options.executable,
        args: this.options.args,
        env: gateway?.env ?? this.options.env,
        environment: gateway ? undefined : this.options.claudeEnvironment,
        gatewayChoice: gateway && {
          model: gateway.model.value,
          effort: gateway.effort,
          trusted: gateway.trusted,
        },
        nativeId: id,
        resume: Boolean(history),
        allowBypass: this.options.claudeBypassAllowed,
        canUseTool: this.canUseTool,
        directClaudeMessenger: this.options.directClaudeMessenger,
        messengerMcp: this.options.messengerMcp,
        messengerStop: this.options.messengerStop,
      },
      this.inputs(),
    );
    this.emit({ type: "state", state: "starting" });
    this.native = await this.opening;
    this.opening = undefined;
    try {
      await this.native.ready;
    } catch {
      throw new Error("Could not open the native Claude Code session");
    }
    if (gateway) {
      const applied = await this.native.appliedSettings();
      if (
        applied.model !== gateway.model.value ||
        (gateway.effort && applied.effort !== gateway.effort)
      )
        throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
      this.selection = { ...this.options.claudeSelection };
      this.gatewayModel = gateway.model;
      this.verifyGatewayFirstTurn = gateway.verify;
    } else if (savedGateway) {
      this.gatewayChoiceUnavailable = true;
      this.selectionWarning = gatewayChoiceChanged;
    } else await this.restoreSelection();
    await this.refreshMessengerToolStatus();
    if (this.closed) {
      await this.native.dispose();
      throw new Error("Claude Code controller was closed");
    }
    if (history) this.emit({ type: "history", details: history.messages });
    this.reading = this.read();
    this.emit({ type: "state", state: "ready" });
    return {
      provider: this.provider,
      nativeId: id,
      cwd: this.options.cwd,
      metadata: {
        unrecorded: !history,
        title: history?.session.customTitle ?? history?.session.summary,
      },
    };
  }

  private async *inputs() {
    while (!this.closed && !this.failure) {
      const message = await this.input.promise;
      if (!message || this.closed || this.failure) return;
      this.input = deferred<SDKUserMessage | undefined>();
      yield message;
    }
  }

  private async read() {
    try {
      for await (const message of this.query()) this.nativeEvent(message);
      if (!this.closed) throw new Error();
    } catch {
      if (!this.closed) {
        this.failure = new Error("The native Claude Code connection ended");
        this.active?.reject(this.failure);
        this.active = undefined;
        this.activeInput = undefined;
        this.nextInput = undefined;
        this.submission = undefined;
        this.input.resolve(undefined);
        this.closePermissions(this.failure.message);
        this.emit({ type: "state", state: "failed" });
        this.emit({ type: "error", message: this.failure.message });
      }
    }
  }

  private nativeEvent(event: SDKMessage) {
    if (
      event.type === "user" &&
      "isReplay" in event &&
      event.isReplay &&
      event.session_id === this.id
    ) {
      this.acceptPrompt(event.uuid);
      this.acceptFollowup(event.uuid);
    }
    if (
      event.session_id === this.id &&
      (event.type === "result" ||
        (event.type === "assistant" && !event.parent_tool_use_id) ||
        (event.type === "stream_event" && !event.parent_tool_use_id)) &&
      this.nextInput &&
      (event.user_message_uuid === this.nextInput.id ||
        event.user_message_uuids?.includes(this.nextInput.id))
    )
      this.acceptFollowup(this.nextInput.id);
    if (
      event.type === "system" &&
      (event.subtype === "init" || event.subtype === "status") &&
      event.session_id === this.id &&
      event.permissionMode
    ) {
      if (event.permissionMode !== this.observedPermissionMode) {
        this.observedPermissionMode = event.permissionMode;
        this.emit({ type: "permission-mode" });
      }
      if (event.permissionMode === "bypassPermissions")
        this.permissionModeChange?.resolve();
    }
    if (event.type === "system" && event.subtype === "init") {
      this.model = event.model;
      // This release is the oldest native priority/receipt boundary verified in Cod.
      const version = /^(\d+)\.(\d+)\.(\d+)/.exec(event.claude_code_version);
      if (version) {
        const [major, minor, patch] = version.slice(1).map(Number) as [
          number,
          number,
          number,
        ];
        this.supportsNextPriority =
          major > 2 ||
          (major === 2 && (minor > 1 || (minor === 1 && patch >= 332)));
      }
      // A notification or init alone can precede an empty grouped result.
      // Only a subsequent parent status or response frame proves live work.
      if (
        event.session_id === this.id &&
        this.backgroundResponsePending &&
        !this.active &&
        !this.nextInput
      )
        this.backgroundResponsePending = "init";
      return;
    }
    if (
      this.backgroundResponsePending === "init" &&
      event.session_id === this.id &&
      !this.active &&
      !this.nextInput &&
      ((event.type === "system" && event.subtype === "status") ||
        (event.type === "stream_event" &&
          !event.parent_tool_use_id &&
          event.event.type === "message_start") ||
        (event.type === "assistant" && !event.parent_tool_use_id))
    ) {
      this.backgroundResponsePending = undefined;
      this.active = { ...deferred<TurnOutcome>(), backgroundResponse: true };
      void this.active.promise.catch(() => {});
      this.sentText.clear();
      this.streamedItem = undefined;
      this.emit({ type: "turn-started", nativeTurnId: event.uuid });
      this.emit({ type: "state", state: "working" });
    }
    if (
      event.type === "system" &&
      event.session_id === this.id &&
      (event.subtype === "task_started" ||
        event.subtype === "task_notification")
    ) {
      this.nativeTask(event);
      return;
    }
    if (
      event.type === "system" &&
      event.subtype === "task_updated" &&
      event.session_id === this.id &&
      event.patch.is_backgrounded !== undefined
    ) {
      const task = this.nativeTasks.get(event.task_id);
      if (
        task?.activity.state === "running" &&
        (!event.run_id || event.run_id === task.runId)
      )
        task.backgrounded = event.patch.is_backgrounded;
      return;
    }
    if (event.type === "stream_event" && !event.parent_tool_use_id) {
      if (event.event.type === "message_start") {
        this.streamedItem = event.event.message.id;
        // An input receipt on this response proves that it belongs to the
        // live submission. Subsequent responses can lack that provenance.
        this.streamedWork =
          event.session_id === this.id &&
          this.active &&
          !this.active.backgroundResponse &&
          this.activeInput &&
          event.user_message_uuid === this.activeInput &&
          !this.interrupting
            ? {
                itemId: this.streamedItem,
                inputId: this.activeInput,
                stage: "start",
              }
            : undefined;
      }
      if (
        event.session_id === this.id &&
        (event.event.type === "message_delta" ||
          event.event.type === "message_stop")
      ) {
        const work = this.streamedWork;
        if (
          event.event.type === "message_delta" &&
          event.event.delta.stop_reason === "tool_use" &&
          work?.stage === "tool" &&
          !this.interrupting &&
          this.activeInput === work.inputId
        )
          this.emit({
            type: "message-meta",
            phase: "commentary",
            itemId: work.itemId,
            inputId: work.inputId,
          });
        if (
          event.event.type === "message_stop" ||
          event.event.delta.stop_reason
        )
          this.streamedWork = undefined;
      }
      if (
        event.event.type === "content_block_delta" &&
        event.event.delta.type === "text_delta"
      ) {
        if (this.streamedItem) this.sentText.add(this.streamedItem);
        this.emit({
          type: "text",
          role: "assistant",
          itemId: this.streamedItem,
          text: event.event.delta.text,
          replay: false,
        });
      }
      return;
    }
    if (event.type === "assistant") {
      if (
        this.active &&
        event.session_id === this.id &&
        !event.parent_tool_use_id &&
        event.error === "authentication_failed"
      )
        this.active.authenticationFailed = true;
      for (const item of event.message.content) {
        if (item.type === "tool_use" && event.session_id === this.id)
          this.rememberBackgroundTool(item.id, item.name);
        if (event.parent_tool_use_id) continue;
        const work = this.streamedWork;
        if (event.session_id === this.id && work?.itemId === event.message.id) {
          if (item.type === "text" && item.text.trim()) {
            if (work.stage === "tool") this.streamedWork = undefined;
            else work.stage = "text";
          } else if (item.type === "tool_use") {
            if (
              work.stage === "start" ||
              item.name === `mcp__${messengerServerName}__${messengerToolName}`
            )
              this.streamedWork = undefined;
            else work.stage = "tool";
          }
        }
        if (item.type === "text" && !this.sentText.has(event.message.id))
          this.emit({
            type: "text",
            role: "assistant",
            itemId: event.message.id,
            text: item.text,
            replay: false,
          });
        else if (item.type === "tool_use") {
          this.emit({
            type: "tool",
            phase: "started",
            replay: false,
            details: {
              toolCallId: item.id,
              kind: item.name,
              title: item.name,
              input: item.input,
            },
          });
        }
      }
      return;
    }
    if (event.type === "user")
      for (const item of Array.isArray(event.message.content)
        ? event.message.content
        : []) {
        if (item.type === "tool_result")
          this.emit({
            type: "tool",
            phase: "completed",
            replay: false,
            details: {
              toolCallId: item.tool_use_id,
              output: item.content,
              status: item.is_error ? "failed" : "completed",
            },
          });
      }
    if (event.type !== "result") return;
    const backgroundResult =
      event.session_id === this.id &&
      event.origin?.kind === "task-notification" &&
      !event.user_message_uuid;
    const active = this.active;
    if (backgroundResult && !active?.backgroundResponse) {
      if (event.is_error || event.num_turns !== 0)
        this.backgroundResponsePending = undefined;
      else if (this.backgroundResponsePending === "init")
        this.backgroundResponsePending = "notification";
      return;
    }
    // The local parent lifecycle is live even if the SDK assigns another
    // autonomous origin. Its result cannot settle an app-owned human input.
    if (
      !active ||
      (active.backgroundResponse &&
        (event.session_id !== this.id || event.user_message_uuid))
    )
      return;
    this.active = undefined;
    this.activeInput = undefined;
    this.streamedWork = undefined;
    this.closePermissions("Claude Code turn ended", active);
    const interrupted = this.interrupting;
    this.interrupting = false;
    if (
      event.session_id === this.id &&
      !event.is_error &&
      event.user_message_uuid
    )
      this.acceptPrompt(event.user_message_uuid);
    this.submission = undefined;
    if (event.session_id !== this.id || (event.is_error && !interrupted)) {
      const message =
        event.session_id !== this.id
          ? "Claude Code returned a different native session"
          : active.authenticationFailed
            ? "Claude Code authentication failed for the account running this session."
            : "Claude Code could not complete the turn. Check native authentication and availability.";
      this.emit({ type: "error", message });
      active.reject(new Error(message));
      return;
    }
    const outcome: TurnOutcome = {
      status: interrupted ? "cancelled" : "completed",
      nativeReason: event.subtype,
    };
    this.emit({ type: "completed", outcome });
    this.emit({ type: "state", state: "ready" });
    active.resolve(outcome);
  }

  private async refreshMessengerToolStatus(): Promise<void> {
    if (!this.options.directClaudeMessenger) return;
    const registrations = await this.native
      ?.messengerStatus()
      .catch(() => undefined);
    const servers = Array.isArray(registrations)
      ? registrations.filter((server) => server?.name === messengerServerName)
      : [];
    const server = servers.length === 1 ? servers[0] : undefined;
    const expected = this.options.messengerMcp;
    const config = server?.config;
    const owned =
      !!expected &&
      server?.source === "dynamic" &&
      !!config &&
      typeof config === "object" &&
      "command" in config &&
      config.command === expected.command &&
      Array.isArray(config.args) &&
      config.args.length === expected.args.length &&
      config.args.every((arg, index) => arg === expected.args[index]);
    this.messengerToolStatus =
      owned &&
      server?.status === "connected" &&
      Array.isArray(server.tools) &&
      server.tools.some(
        (tool) =>
          tool?.name === messengerToolName ||
          tool?.name === `mcp__${messengerServerName}__${messengerToolName}`,
      )
        ? "ready"
        : "unavailable";
  }

  async ensureMessengerReady(): Promise<void> {
    await this.refreshMessengerToolStatus();
    if (this.messengerToolStatus === "unavailable")
      throw new Error(
        "Claude Code could not connect to Cod messaging. Your message was not sent. Retry when the connection is available.",
      );
  }

  private rememberBackgroundTool(id: string, name: string): void {
    if (name !== "Bash" && name !== "Monitor") return;
    this.backgroundToolKinds.set(
      id,
      name === "Monitor" ? "monitor" : "command",
    );
    if (this.backgroundToolKinds.size > 64) {
      const oldest = this.backgroundToolKinds.keys().next().value;
      if (oldest !== undefined) this.backgroundToolKinds.delete(oldest);
    }
  }

  private nativeTask(
    event: SDKTaskStartedMessage | SDKTaskNotificationMessage,
  ): void {
    if (event.ambient || event.skip_transcript) return;
    const previous = this.nativeTasks.get(event.task_id);
    if (event.subtype === "task_started") {
      let kind: BackgroundActivity["kind"] | undefined;
      if (event.task_type === "local_agent") kind = "agent";
      else if (
        event.task_type === "local_bash" &&
        event.is_backgrounded &&
        event.tool_use_id
      ) {
        // Claude reports Bash and Monitor as local_bash. The live tool call supplies their identity.
        kind = this.backgroundToolKinds.get(event.tool_use_id);
      }
      if (
        !kind ||
        (previous &&
          (event.run_id === previous.runId ||
            (event.run_id && previous.runId && event.run_id < previous.runId)))
      )
        return;

      const type = kind === "command" ? "shell" : kind;
      const activity: BackgroundActivity = {
        id: `claude-${type}:${event.task_id}`,
        kind,
        label: event.description.trim().slice(0, 160) || `Claude Code ${type}`,
        state: "running",
        startedAt: Date.now(),
      };
      this.nativeTasks.delete(event.task_id);
      this.nativeTasks.set(event.task_id, {
        runId: event.run_id,
        activity,
        backgrounded: event.is_backgrounded,
      });
      const oldest =
        this.nativeTasks.size > 64
          ? this.nativeTasks.entries().next().value
          : undefined;
      if (oldest) this.nativeTasks.delete(oldest[0]);
      this.emit({
        type: "background",
        activity,
        removeId: oldest?.[1].activity.id,
      });
      return;
    }
    if (
      !previous ||
      previous.activity.state !== "running" ||
      (event.run_id && previous.runId && event.run_id !== previous.runId)
    )
      return;
    previous.activity = {
      ...previous.activity,
      state: event.status === "stopped" ? "interrupted" : event.status,
      finishedAt: Date.now(),
    };
    if (
      previous.activity.kind === "agent" &&
      previous.backgrounded &&
      event.status !== "stopped" &&
      !event.reason &&
      !this.interrupting
    )
      this.backgroundResponsePending = "notification";
    this.emit({ type: "background", activity: previous.activity });
  }

  private acceptPrompt(id: string) {
    if (this.submission?.id !== id) return;
    const submission = this.submission;
    this.submission = undefined;
    submission.accepted();
  }

  private acceptFollowup(id: string) {
    const next = this.nextInput;
    if (!next || id !== next.id) return;
    this.nextInput = undefined;
    if (!this.active) {
      // Native priority next can miss the tool boundary and start another response.
      // Attribute its output to that response before emitting any text.
      this.active = deferred<TurnOutcome>();
      void this.active.promise.catch(() => {});
      this.activeInput = id;
      this.sentText.clear();
      this.streamedItem = undefined;
      this.emit({ type: "turn-started", nativeTurnId: id });
      this.emit({ type: "state", state: "working" });
    }
    this.emit({
      type: "follow-up-accepted",
      itemId: id,
      nativeTurnId: next.nativeTurnId,
    });
  }

  private closePermissions(message: string, turn?: ActiveTurn) {
    for (const permission of this.permissions.values())
      if (!turn || (permission.turn === turn && !permission.agentId))
        permission.finish({ behavior: "deny", message });
  }

  private readonly canUseTool: PermissionCallback = (
    tool,
    input,
    { signal, toolUseID, agentID },
  ) => {
    const active = this.active;
    if ((!active && !agentID) || signal.aborted || this.closed || this.failure)
      return Promise.resolve({
        behavior: "deny",
        message: "Claude Code permission request closed",
      });
    return new Promise<PermissionResult>((resolve) => {
      const requestId = randomUUID();
      const close = () =>
        finish({
          behavior: "deny",
          message: "Claude Code permission request closed",
        });
      const finish = (result: PermissionResult) => {
        if (!this.permissions.delete(requestId)) return;
        signal.removeEventListener("abort", close);
        this.emit({ type: "permission-resolved", requestId });
        if (
          active &&
          this.active === active &&
          !this.closed &&
          !this.failure &&
          ![...this.permissions.values()].some(
            (permission) => permission.turn === active,
          )
        )
          this.emit({ type: "state", state: "working" });
        resolve({ ...result, toolUseID });
      };
      // Native subagents may outlive the foreground turn.
      this.permissions.set(requestId, {
        finish,
        turn: active,
        agentId: agentID,
      });
      signal.addEventListener("abort", close, { once: true });
      this.emit({
        type: "permission",
        requestId,
        options: [
          { id: "allow", label: "Allow once", kind: "allow_once" },
          { id: "deny", label: "Deny", kind: "reject_once" },
        ],
        details: { title: tool, input },
      });
      if (active) this.emit({ type: "state", state: "waiting" });
    });
  };

  async permission(id: string, choice: string) {
    const permission = this.permissions.get(id);
    if (!permission || (choice !== "allow" && choice !== "deny"))
      throw new Error(
        "That Claude Code permission choice is no longer available",
      );
    permission.finish(
      choice === "allow"
        ? { behavior: "allow" }
        : { behavior: "deny", message: "User declined" },
    );
  }

  private query() {
    if (this.failure) throw this.failure;
    if (!this.native || this.closed)
      throw new Error("Claude Code controller is not ready");
    return this.native.query;
  }

  async prepareGatewayFirstTurn() {
    if (this.gatewayChoiceUnavailable)
      throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
    await this.verifyGatewayFirstTurn?.();
  }

  async send(
    text: string,
    images: ImageAttachment[] = [],
    skills: Array<{ name: string; path: string }> = [],
    submission?: { id: string; accepted(): void },
  ) {
    await this.prepareGatewayFirstTurn();
    this.verifyGatewayFirstTurn = undefined;
    this.query();
    if (this.active || this.nextInput)
      throw new Error("Claude Code is already working");
    if (skills.length)
      throw new Error("Claude Code skill references are not supported in Cod");
    this.sentText.clear();
    this.streamedItem = undefined;
    this.activeInput = submission?.id ?? randomUUID();
    this.active = deferred<TurnOutcome>();
    this.submission = submission;
    const result = this.active.promise;
    this.emit({ type: "state", state: "working" });
    this.input.resolve(userInput(this.activeInput, text, images));
    return result;
  }

  async cancel() {
    if (!this.active) throw new Error("Claude Code has no active response");
    this.interrupting = true;
    await this.query()
      .interrupt()
      .catch((error) => {
        this.interrupting = false;
        throw error;
      });
  }

  dispose() {
    return (this.disposal ??= this.close().catch((error) => {
      this.disposal = undefined;
      throw error;
    }));
  }

  async enablePermissionBypass(): Promise<void> {
    if (
      !this.options.claudeBypassAllowed ||
      this.active ||
      this.permissions.size ||
      this.permissionModeChange
    )
      throw new Error("Claude Code permissions cannot change in this session");
    const confirmed = deferred<void>();
    this.permissionModeChange = confirmed;
    const timer = setTimeout(
      () => confirmed.reject(new Error("Claude Code did not confirm the mode")),
      5_000,
    );
    try {
      await Promise.all([
        this.query().setPermissionMode("bypassPermissions"),
        confirmed.promise,
      ]);
      if (this.permissionMode !== "bypassPermissions")
        throw new Error("Claude Code did not keep the requested mode");
    } finally {
      clearTimeout(timer);
      this.permissionModeChange = undefined;
    }
  }

  private async close() {
    this.closed = true;
    this.permissionModeChange?.reject(
      new Error("Claude Code controller closed"),
    );
    this.closePermissions("Controller closed");
    this.active?.reject(new Error("Claude Code controller closed"));
    this.active = undefined;
    this.input.resolve(undefined);
    const native = this.native ?? (await this.opening?.catch(() => undefined));
    await native?.dispose();
    await this.reading;
  }

  async getOptions(): Promise<ProviderOptions> {
    const models = await this.availableModels();
    const selected = this.getSelection().model;
    const model = modelChoice(models, selected);
    const reasoning = effortChoices(model).map((value) => ({
      value,
      label: value,
    }));
    return {
      models: nativeModels(models),
      reasoning: reasoning.length
        ? [{ value: "default", label: "Use provider default" }, ...reasoning]
        : [],
      current: {
        model: model?.value ?? selected,
        ...(reasoning.length && {
          reasoning: this.selection.reasoning ?? "default",
        }),
      },
      pending: { ...this.selection },
      warning: this.selectionWarning,
      selectionEffect: "next-turn",
    };
  }

  private async availableModels() {
    const models = await this.query().supportedModels();
    const selected = this.gatewayModel;
    return selected && !models.some(({ value }) => value === selected.value)
      ? [...models, selected]
      : models;
  }

  async getDraftOptions(
    selection: ProviderOptions["current"],
    change?: DraftOptionChange,
  ): Promise<ProviderOptions> {
    const { cwd, executable, args, env, claudeEnvironment } = this.options;
    if (!executable) throw new Error("Claude Code executable is unavailable");
    const end = deferred<void>();
    const gatewayCatalog = await this.options
      .claudeGatewayCatalog?.()
      .catch(() => undefined);
    this.opening = openClaudeSession(
      {
        cwd,
        executable,
        args,
        env: gatewayCatalog?.baselineEnv ?? env,
        environment: gatewayCatalog ? undefined : claudeEnvironment,
        nativeId: randomUUID(),
        resume: false,
        persistSession: false,
      },
      (async function* () {
        await end.promise;
      })(),
    );
    try {
      this.native = await this.opening;
      this.opening = undefined;
      await this.native.ready;
      const [nativeModels, applied, gateway] = await Promise.all([
        this.query().supportedModels(),
        this.native.appliedSettings(),
        gatewayCatalog?.models,
      ]);
      const models = [
        ...nativeModels,
        ...(gateway ?? []).filter(
          (row) => !nativeModels.some(({ value }) => value === row.value),
        ),
      ];
      const chosen =
        change?.option === "model" ? change.value : selection.model;
      const gatewayChoice = gateway?.some(({ value }) => value === chosen);
      const staleChoice =
        selection.claudeGateway && !gatewayChoice && change?.option !== "model";
      if (staleChoice && change)
        throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
      const options = draftOptions(
        models,
        {
          model: gatewayCatalog?.defaults?.model ?? applied.model,
          reasoning: gatewayCatalog?.defaults?.reasoning ?? applied.effort,
        },
        selection,
        change,
      );
      if (staleChoice)
        return {
          ...options,
          current: selection,
          pending: selection,
          reasoning: [],
          warning: gatewayChoiceChanged,
        };
      if (options.pending) {
        if (gatewayChoice) options.pending.claudeGateway = true;
        else delete options.pending.claudeGateway;
      }
      if (gateway) {
        if (options.pending?.model) options.current = { ...options.pending };
        return options;
      }
      const model = options.pending?.model;
      const effort = effortChoices(
        modelChoice(models, model ?? applied.model),
      ).find((value) => value === options.pending?.reasoning);
      if (model || effort) {
        await applySelection(this.query(), model, effort);
        const selected = await this.native.appliedSettings();
        options.current = {
          model: selected.model
            ? (modelChoice(models, selected.model)?.value ?? selected.model)
            : (model ?? options.current.model),
          reasoning: selected.effort,
        };
      }
      return options;
    } finally {
      end.resolve();
      await this.native?.dispose();
    }
  }

  getSelection(): ProviderOptions["current"] {
    return {
      ...(this.model && { model: this.model }),
      ...(this.selection.model && { model: this.selection.model }),
      ...(this.selection.claudeGateway && { claudeGateway: true }),
      ...(this.selection.reasoning &&
        this.selection.reasoning !== "default" && {
          reasoning: this.selection.reasoning,
        }),
    };
  }

  private async restoreSelection() {
    const saved = this.options.claudeSelection;
    if (!saved?.model && !saved?.reasoning) return;
    const query = this.query();
    const models = await query.supportedModels();
    const configured = saved.model
      ? undefined
      : await this.native?.appliedSettings();
    const model = modelChoice(models, saved.model ?? configured?.model);
    const effort = effortChoices(model).find(
      (value) => value === saved.reasoning,
    );
    const selection = {
      model: saved.model ? model?.value : undefined,
      reasoning: saved.reasoning === "default" ? "default" : effort,
    };
    await applySelection(
      query,
      selection.model,
      selection.reasoning === "default" ? null : effort,
    );
    this.selection = {
      ...(selection.model && { model: selection.model }),
      ...(selection.reasoning && { reasoning: selection.reasoning }),
    };
    if (
      (saved.model && !selection.model) ||
      (saved.reasoning && !selection.reasoning)
    )
      this.selectionWarning =
        "A saved Claude Code choice is unavailable. Using the current provider choice.";
  }

  async setOption(selection: ProviderSelection) {
    if (this.active)
      throw new ProviderOptionError(
        "busy",
        "Wait until Claude Code finishes the turn",
      );
    const query = this.query();
    const models = await this.availableModels();
    if (selection.option === "model") {
      const model = models.find(({ value }) => value === selection.value);
      if (!model) invalidChoice("model");
      if (model.value === this.gatewayModel?.value) return this.getOptions();
      const keepNativeDefault =
        this.gatewayChoiceUnavailable && model.value === "default";
      if (keepNativeDefault) {
        // The reopened controller is already using its native defaults.
        delete this.selection.reasoning;
      } else if (
        this.selection.reasoning &&
        this.selection.reasoning !== "default" &&
        !effortChoices(model).some(
          (value) => value === this.selection.reasoning,
        )
      ) {
        await query.applyFlagSettings({
          model: model.value,
          effortLevel: null,
        });
        delete this.selection.reasoning;
      } else {
        await query.setModel(model.value);
      }
      this.gatewayModel = undefined;
      this.gatewayChoiceUnavailable = false;
      this.verifyGatewayFirstTurn = undefined;
      delete this.selection.claudeGateway;
      if (keepNativeDefault) delete this.selection.model;
      else this.selection.model = model.value;
    } else {
      const efforts = effortChoices(
        modelChoice(models, this.getSelection().model),
      );
      const effort = efforts.find((value) => value === selection.value);
      if (!effort && (selection.value !== "default" || !efforts.length))
        invalidChoice("effort");
      await query.applyFlagSettings({ effortLevel: effort ?? null });
      this.selection.reasoning = selection.value;
    }
    this.selectionWarning = undefined;
    return this.getOptions();
  }

  async inspect(section: InspectionSection) {
    if (!this.id) throw new Error("Open a Claude Code session first");
    return {
      section,
      provider: this.provider,
      nativeId: this.id,
      fields:
        section === "status"
          ? [
              { label: "Native session", value: this.id },
              { label: "Working directory", value: this.options.cwd },
            ]
          : [],
      entries: [],
      unavailable:
        section === "status"
          ? []
          : ["Use the native Claude Code terminal for this information."],
    };
  }

  async resolveSkills(
    _text: string,
    skills: Array<{ name: string; path: string }> = [],
  ): Promise<Array<{ name: string; path: string }>> {
    if (skills.length)
      throw new Error("Claude Code skill references are not supported in Cod");
    return [];
  }
  activeTurnIdentity() {
    return this.supportsNextPriority && !this.submission && !this.nextInput
      ? this.activeInput
      : undefined;
  }
  async steer(
    input: SteeringInput,
    nativeTurnId: string,
    id: string,
  ): Promise<"accepted" | "unsupported"> {
    if (
      this.activeTurnIdentity() !== nativeTurnId ||
      this.permissions.size ||
      this.interrupting ||
      input.skills?.length
    )
      return "unsupported";
    this.query();
    this.nextInput = { id, nativeTurnId };
    this.offeredFollowupId = id;
    this.input.resolve(userInput(id, input.text, input.images ?? [], "next"));
    return "accepted";
  }
  offeredFollowup(id: string): boolean {
    return this.offeredFollowupId === id;
  }

  async findSteeredItem(_nativeTurnId: string, id: string) {
    if (!this.id) throw new Error("Claude Code has no native session");
    if (this.failure) await this.native?.dispose();
    const saved = await readClaudeFollowup(this.options.cwd, this.id, id);
    if (saved) {
      // A saved prompt confirms delivery, but only live frames start a turn.
      if (this.nextInput?.id === id) this.nextInput = undefined;
      return id;
    }
    if (
      !this.offeredFollowup(id) ||
      this.nextInput?.id === id ||
      saved === undefined
    )
      throw new Error("Claude Code has not confirmed follow-up delivery.");
    return null;
  }
  async sendToolResult(): Promise<string> {
    throw new Error("Claude Code tool output is provider-owned");
  }
}
