import type { InspectionSection, ProviderInspection } from "./inspection.ts";
export type { InspectionSection, ProviderInspection } from "./inspection.ts";
export const providerLabels = {
  codex: "Codex",
  kimi: "Kimi",
  claude: "Claude Code",
} as const;
export type ProviderId = keyof typeof providerLabels;
export const providerIds = Object.keys(providerLabels) as ProviderId[];

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === "string" && Object.hasOwn(providerLabels, value);
}
export type ClaudePermissionMode =
  import("@anthropic-ai/claude-agent-sdk").PermissionMode;
export type ClaudePermissionChoice = Extract<
  ClaudePermissionMode,
  "default" | "bypassPermissions"
>;
export type ProviderState =
  "starting" | "ready" | "working" | "waiting" | "failed" | "closed";
export interface Conversation {
  provider: ProviderId;
  nativeId: string;
  cwd: string;
  /** Native session/model/mode metadata, without converting provider history. */
  metadata: unknown;
}
export interface PermissionOption {
  id: string;
  label: string;
  kind: string;
}
export interface TurnOutcome {
  status: "completed" | "cancelled";
  nativeReason: string;
}
export interface BackgroundActivity {
  id: string;
  kind: "agent" | "command" | "monitor";
  label: string;
  owner?: string;
  state: "running" | "completed" | "interrupted" | "failed" | "unknown";
  startedAt: number;
  finishedAt?: number;
  result?: string;
  exitCode?: number;
}

export type ProviderEvent = {
  provider: ProviderId;
  nativeId: string | null;
} & (
  | { type: "state"; state: ProviderState }
  | { type: "background"; activity: BackgroundActivity; removeId?: string }
  | { type: "turn-started"; nativeTurnId: string; managedInputId?: string }
  | { type: "agent-callback"; agentOnly: boolean }
  | { type: "follow-up-accepted"; itemId: string; nativeTurnId: string }
  | {
      type: "detached-initial-input";
      receipt: import("./detached-input-receipt").DetachedInputReceipt;
    }
  | {
      type: "text";
      text: string;
      role: "assistant" | "user";
      replay: boolean;
      itemId?: string;
      clientId?: string;
      managedTurnId?: string;
      nativeTurnId?: string;
    }
  | {
      type: "tool";
      phase: "started" | "updated" | "completed";
      details: unknown;
      replay: boolean;
    }
  | {
      type: "permission";
      requestId: string;
      options: PermissionOption[];
      details: unknown;
    }
  | { type: "permission-resolved"; requestId: string }
  | { type: "permission-mode" }
  | {
      type: "message-meta";
      itemId: string;
      inputId?: string;
      phase?: "commentary" | "partial" | "final";
      delivery?: "async";
      interactive?: boolean;
      questions?: import("../codex-questions").CodexQuestion[];
      text?: string;
    }
  | {
      type: "completed";
      outcome: TurnOutcome;
      detachedFinal?: import("./detached-messenger").DetachedFinalReceipt;
      detachedStop?: import("./detached-messenger").DetachedStopReceipt;
    }
  | {
      type: "detached-plain-post";
      post: import("./detached-messenger").DetachedPlainPost;
    }
  | {
      type: "detached-question";
      question: import("./detached-messenger").DetachedQuestion;
    }
  | { type: "detached-question-delivered"; messageId: string }
  | { type: "history"; details: unknown }
  | { type: "error"; message: string }
  | { type: "diagnostic"; message: string }
);
export interface AdapterOptions {
  nativeWorkflow?: boolean;
  readCodexStop?: () => Promise<
    import("./codex-messenger-readiness").ManagedCodexStop | undefined
  >;
  directClaudeMessenger?: boolean;
  messengerMcp?: import("../messenger").MessengerMcpConfig;
  messengerStop?: (
    input: import("../messenger").MessengerStopInput,
  ) => Promise<import("../messenger").MessengerStopOutput>;
  claudeBypassAllowed?: boolean;
  claudeSelection?: ProviderOptions["current"];
  claudeGatewayCatalog?: () => Promise<
    | {
        baselineEnv: NodeJS.ProcessEnv;
        defaults?: ProviderOptions["current"];
        models: Promise<import("@anthropic-ai/claude-agent-sdk").ModelInfo[]>;
      }
    | undefined
  >;
  claudeGatewayChoice?: () => Promise<{
    env: NodeJS.ProcessEnv;
    model: import("@anthropic-ai/claude-agent-sdk").ModelInfo;
    effort?: import("@anthropic-ai/claude-agent-sdk").Options["effort"];
    trusted?: boolean;
    verify(): Promise<void>;
  }>;
  cwd: string;
  executable?: string;
  /** Primarily for installations using a launcher, and subprocess contract tests. */
  args?: string[];
  /** Complete child environment; omitted means inherit without changing routing/auth. */
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  /** Deadline for a Kimi ACP session/prompt, which replies when its turn ends. */
  turnTimeoutMs?: number;
  /** Cod reserved this UUID locally, before Claude wrote native history. */
  unrecordedClaudeId?: string;
  onEvent?: (event: ProviderEvent) => void;
}
export interface NativeChoice {
  value: string;
  label: string;
  menuLabel?: string;
}
export interface ProviderSelection {
  option: "model" | "reasoning";
  value: string;
}
export interface DraftOptionChange {
  option: ProviderSelection["option"];
  value?: string;
}
export interface ProviderOptions {
  models: NativeChoice[];
  reasoning: NativeChoice[];
  /** Native binding/config response values, never optimistic local selections. */
  current: { model?: string; reasoning?: string; claudeGateway?: true };
  /** Explicit host overrides, independent of native defaults. */
  pending?: ProviderOptions["current"];
  warning?: string;
  /** Opaque ephemeral scope for refreshing a local Claude draft's choices. */
  claudeCatalogRevision?: string;
  selectionEffect: "next-turn" | "immediate";
}
export interface ProviderCapabilities {
  nativeResume: true;
  permissions: true;
  cancel: true;
  discovery: true;
  modelSelection: true;
  modeSelection: false;
  history: "native-snapshot" | "native-replay";
  caveats: readonly string[];
}
export interface ImageAttachment {
  reference?: number;
  name?: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  data: string;
  /** Present only in the desktop projection when the owner retains the bytes. */
  read?: {
    token: string;
    workspace: string;
    paneId: string;
    message?: string;
    queued?: string;
    encodedLength: number;
  };
}
export interface ToolResult {
  name: string;
  namespace: string | null;
  output: string;
}
export interface SteeringInput {
  text: string;
  images?: ImageAttachment[];
  skills?: Array<{ name: string; path: string }>;
}

export type DiscoveryScope = "directory" | "all";

export const kimiChatPaused = "New messages to Kimi are paused in Cod.";

export type MessengerToolStatus = "ready" | "unavailable" | "setup-required";

export interface ProviderAdapter {
  readonly provider: ProviderId;
  readonly nativeId: string | null;
  readonly capabilities: ProviderCapabilities;
  readonly nativeWorkflow?: boolean;
  readonly messengerToolStatus?: MessengerToolStatus;
  ensureMessengerReady?(): Promise<void>;
  codexHookConfigPath?(): Promise<string>;
  reloadCodexHookTrust?(): Promise<Array<{ key: string; hash: string }>>;
  subscribe(listener: (event: ProviderEvent) => void): () => void;
  create(): Promise<Conversation>;
  resume(nativeId: string): Promise<Conversation>;
  discover(scope?: DiscoveryScope): Promise<Conversation[]>;
  inspect(section: InspectionSection): Promise<ProviderInspection>;
  earlierHistory?(cursor: string): Promise<{
    items: unknown[];
    nextCursor?: string;
  }>;
  historyOutput?(turnId: string, itemId: string): Promise<unknown>;
  getOptions(): Promise<ProviderOptions>;
  getDraftOptions(
    selection: ProviderOptions["current"],
    change?: DraftOptionChange,
  ): Promise<ProviderOptions>;
  getSelection(): ProviderOptions["current"];
  setOption(selection: ProviderSelection): Promise<ProviderOptions>;
  /** Resolves after the native turn finishes, not merely after prompt acceptance. */
  resolveSkills(
    text: string,
    selected?: Array<{ name: string; path: string }>,
  ): Promise<Array<{ name: string; path: string }>>;
  send(
    text: string,
    images?: ImageAttachment[],
    skills?: Array<{ name: string; path: string }>,
    submission?: {
      id: string;
      turnId?: string;
      clientUserMessageId?: string;
      accepted(): void;
      identifyInput?(nativeTurnId: string, nativeItemId: string): void;
    },
  ): Promise<TurnOutcome>;
  activeTurnIdentity(): string | undefined;
  steer(
    input: SteeringInput,
    expectedTurnId: string,
    clientId: string,
  ): Promise<"accepted" | "uncertain" | "unsupported">;
  findSteeredItem(turnId: string, clientId: string): Promise<string | null>;
  sendToolResult(
    result: ToolResult,
    requireDispatchedTurn: boolean,
    managedInputId?: string,
  ): Promise<string>;
  permission(requestId: string, optionId: string): Promise<void>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
}
