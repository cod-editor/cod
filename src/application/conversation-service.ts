import {
  encodeQuestionAnswer,
  questionAnswers,
  questionHistory,
} from "../codex-questions";
import { conversationEvents } from "./conversation-icons";
import { normalizeGroups } from "../workspace-layout";
import {
  backgroundWithUnknownState,
  conversationHandoffReason,
  hasOnlyCodexPosts,
  hasRunningBackground,
  isPausedCodexPost,
  isNativeApprovalReport,
  maximumMessageLength,
} from "../conversation-actions";
import { conversationLabel } from "../message-label";
import { jsonPayload, type BoundSubmission } from "../agent-pages/form-payload";
import { parseProviderCommand } from "../provider-commands";
import { randomUUID } from "node:crypto";
import path from "node:path";
import os from "node:os";
import {
  inspectManagedCodexMessaging,
  readAgentWorkflow,
} from "../agent-plugin-receipt";
import { lstat, realpath, stat } from "node:fs/promises";
import { NativeAdapter } from "../providers/adapter";
import {
  assertCodexDraftAuthority,
  codexDraftConfigGeneration,
  codexDraftLaunchGeneration,
} from "../providers/codex-draft-authority";
import { StaleCodexMessengerStopError } from "../providers/codex-messenger-readiness";
import {
  claudeDraftAuthorityChanged,
  codexDraftAuthorityChanged,
  gatewayChoiceChanged,
  ProviderOptionError,
} from "../providers/option-error";
import { ClaudeAdapter } from "../providers/claude-adapter";
import {
  ClaudeGatewayCatalog,
  withoutClaudeGatewayDiscovery,
} from "../providers/claude-gateway-catalog";
import {
  verifyLinkedCodexRollout,
  type LinkedCodexRollout,
} from "../providers/codex-rollout";
import {
  codexExecutableAvailable,
  resolveProviderExecutable,
} from "../provider-executables";
import { kimiChatPaused, providerLabels } from "../providers/types";
import {
  detachedMessengerFixture,
  readDetachedPlainPosts,
  readDetachedStop,
  removeDetachedPlainPost,
  type DetachedFinalReceipt,
  type DetachedPlainPost,
  type DetachedStopReceipt,
} from "../providers/detached-messenger";
import {
  readDetachedMedia,
  readDetachedMediaFinals,
  removeDetachedMedia,
} from "../providers/detached-media";
import type { DetachedInputReceipt } from "../providers/detached-input-receipt";
import { defaultSocketPath } from "../paths";
import { MessengerBroker } from "./messenger-broker";
import {
  codexMessengerArguments,
  codexMessengerQuestionEnded,
  messengerSavedAnswerPrompt,
  messengerMcpArgument,
  messengerServerName,
  messengerTokenVariable,
  messengerToolName,
  nextConversationOrder,
  type MessengerMcpConfig,
  type MessengerEntry,
} from "../messenger";

import {
  DetachedProviderAdapter,
  LocalOwnerUnavailable,
  type LocalProviderOwner,
} from "../providers/local-owner-client";
import {
  createProviderAdapter,
  type ProviderAdapter,
  type ProviderEvent,
} from "../providers";
import { codexItemsCursor } from "../conversation-history-cursor";
import {
  commitHistory,
  emptyHistory,
  stageClaudeHistory,
  stageCodexItemsPage,
  stageCodexSnapshot,
  stageKimiEvent,
  type StagedHistory,
} from "../conversation-history";
import {
  claudeHandoffArgs,
  findClaudeSession,
  readClaudeFollowup,
  readClaudeSession,
} from "../providers/claude-native";
import type {
  AppState,
  ConversationMessage,
  ConversationState,
  QueuedMessage,
  WorkspaceState,
  TerminalState,
  OperationRequest,
  PageSubmissionStatus,
  PageSubmissionReceipt,
} from "../types";
import { ApplicationStateStore } from "./state";
import type {
  ClaudePermissionChoice,
  DraftOptionChange,
  ProviderOptions,
} from "../providers/types";
import type { TerminalApplicationService } from "./terminal-service";
import { requiredString, providerId, object } from "./request";
export interface ConversationViewPort {
  show(id: string): Promise<unknown>;
  updatePageResponse(
    conversationId: string,
    pageId: string,
    submissionId: string,
    status: PageSubmissionStatus,
  ): void;
}
const queuedApprovalPending = new Error("A Claude Code approval is pending");
const detachedMediaRecoveryError =
  "Cod could not save the detached response. Reopen Cod to recover it.";

export class ConversationApplicationService {
  private controllers = new Map<string, ProviderAdapter>();
  private controllerInitializations = new Map<
    string,
    Promise<ProviderAdapter>
  >();
  private generations = new Map<string, number>();
  private activeTurns = new Set<string>();
  private claudeAdmissions = new Set<string>();
  private claudePermissionChanges = new Set<string>();
  private externalTurns = new Set<string>();
  private steering = new Set<string>();
  private readonly codexReceiptReads = new WeakMap<
    ProviderAdapter,
    WeakSet<QueuedMessage>
  >();
  private readonly codexSubmissionOwners = new WeakMap<
    QueuedMessage,
    NativeAdapter
  >();
  private pendingToolResults = new Map<string, number>();
  private drainingQueues = new Set<string>();
  private canRecoverCodexPosts(conversation: ConversationState): boolean {
    return (
      hasOnlyCodexPosts(conversation) &&
      !this.store.closing &&
      !conversation.queuePaused &&
      !conversation.queueStopped &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      !conversation.pendingPermissions.length
    );
  }

  private scheduleQueue(id: string): void {
    // Let native completion handlers release their active turn first.
    setTimeout(() => void this.drainQueue(id), 0);
  }
  private parkedCodexPost(
    conversation: ConversationState,
  ): QueuedMessage | undefined {
    const message = conversation.queuedMessages?.[0];
    const scope = message?.resumeAfterReconnect;
    if (
      process.env.COD_TEST_MESSENGER_POSTS === "1" &&
      conversation.provider === "codex" &&
      conversation.queuedMessages?.length === 1 &&
      message?.status === "queued" &&
      message.post?.id === message.id &&
      !message.steering &&
      !message.editing &&
      !conversation.detachedOwner &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      !conversation.pendingPermissions.length &&
      scope?.workspaceId === conversation.workspaceId &&
      scope?.nativeId === conversation.nativeId &&
      this.store.data.workspaces.some(
        ({ id, panes }) =>
          id === scope.workspaceId &&
          panes.some(
            (pane) =>
              pane.kind === "conversation" &&
              pane.conversationId === conversation.id,
          ),
      )
    )
      return message;
  }

  private async resumeParkedCodexPost(
    conversation: ConversationState,
    message: QueuedMessage,
  ): Promise<void> {
    const stillParked = () =>
      !this.store.closing &&
      this.isCurrent(conversation) &&
      this.parkedCodexPost(conversation) === message;
    if (!stillParked()) return;
    try {
      const controller = await this.ensureController(conversation);
      const resume = await this.store.changeConversation(conversation, () => {
        if (
          !stillParked() ||
          !conversation.queuePaused ||
          conversation.status !== "ready" ||
          this.isActive(conversation.id) ||
          this.controllers.get(conversation.id) !== controller ||
          controller instanceof DetachedProviderAdapter ||
          controller.activeTurnIdentity()
        )
          return false;
        conversation.queuePaused = false;
        return true;
      });
      if (resume) this.scheduleQueue(conversation.id);
    } catch {
      // Binding did not prove a usable owner. Leave the post paused.
    }
  }

  async enqueuePageResponse(
    response: BoundSubmission,
    hostForm = false,
  ): Promise<PageSubmissionReceipt> {
    const { pageId, workspaceId, conversationId, submissionId } = response;
    const payload = hostForm ? jsonPayload(response.payload) : response.payload;
    const receipt = await this.store.change(() => {
      const conversation = this.store.conversation(conversationId);
      const workspace = this.store.workspace(workspaceId);
      const browser = hostForm
        ? undefined
        : this.store.data.browsers.find(
            (item) => item.id === pageId && item.workspaceId === workspaceId,
          );
      const page = browser?.agentPage;
      const form = hostForm ? workspace.artifactForms?.[pageId] : undefined;
      const origin = page ?? form;
      if (
        origin?.conversationId !== conversationId ||
        conversation.workspaceId !== workspaceId ||
        (hostForm &&
          !workspace.panes.some(
            (pane) => pane.kind === "browser" && pane.browserId === pageId,
          ))
      )
        throw new Error("Wrong page origin");
      if (origin.submission) {
        if (form && origin.submission.id === submissionId)
          return { id: submissionId, status: origin.submission.status };
        throw new Error("Page already submitted or uncertain; do not resend");
      }
      if (
        this.store.closing ||
        conversation.handoffTerminalId ||
        conversation.transfer
      )
        throw new Error("Origin conversation is unavailable");
      if ((conversation.queuedMessages?.length ?? 0) >= 100)
        throw new Error("Message queue is full");
      this.store.appendQueuedMessage(conversation, {
        id: submissionId,
        pageId,
        text: JSON.stringify({ pageId, submissionId, response: payload }),
        status: "queued",
      });
      const accepted = { id: submissionId, status: "queued" } as const;
      if (page) {
        page.error = undefined;
        page.submission = { ...accepted, payload };
      }
      if (form) form.submission = { ...accepted };
      if (conversation.status === "failed")
        this.store.edit(conversation, () => {
          conversation.queuePaused = true;
        });
      return accepted;
    });
    this.scheduleQueue(conversationId);
    return receipt;
  }

  hostPageResponse(
    workspaceId: string,
    pageId: string,
    conversationId: string,
  ) {
    const workspace = this.store.workspace(workspaceId);
    const form = workspace.artifactForms?.[pageId];
    if (
      form?.conversationId !== conversationId ||
      this.store.conversation(conversationId).workspaceId !== workspaceId ||
      !workspace.panes.some(
        (pane) => pane.kind === "browser" && pane.browserId === pageId,
      )
    )
      throw new Error("Wrong page origin");
    return form.submission ? { ...form.submission } : null;
  }

  private updatePageResponse(
    conversation: ConversationState,
    pageId: string,
    submissionId: string,
    status: PageSubmissionStatus,
  ): void {
    const form = this.store.workspace(conversation.workspaceId).artifactForms?.[
      pageId
    ];
    if (
      form?.conversationId === conversation.id &&
      form.submission?.id === submissionId
    ) {
      form.submission.status = status;
      return;
    }
    this.views.updatePageResponse(
      conversation.id,
      pageId,
      submissionId,
      status,
    );
  }

  private async drainQueue(
    id: string,
    retryMessageId?: string,
    automaticRetry = false,
  ): Promise<boolean | undefined> {
    const conversation = this.store.data.conversations.find((c) => c.id === id);
    if (this.store.closing || !conversation || this.drainingQueues.has(id))
      return;
    const feedback = this.turnClocks.get(id)?.feedback;
    if (!retryMessageId && feedback?.length && !this.isActive(id)) {
      this.drainingQueues.add(id);
      try {
        await feedback.shift()!();
      } finally {
        this.drainingQueues.delete(id);
        this.scheduleQueue(id);
      }
      return;
    }
    const message = conversation.queuedMessages?.[0];
    if (!message) return;
    const adapter = this.controllers.get(id);
    const nativeTurnId =
      conversation.provider === "claude" && !message.pageId && !retryMessageId
        ? adapter?.activeTurnIdentity()
        : undefined;
    const localTurnId = this.currentTurn(conversation);
    const steering =
      adapter && nativeTurnId && localTurnId
        ? { nativeTurnId, localTurnId }
        : undefined;
    const canOffer = () =>
      !!steering &&
      this.isCurrent(conversation) &&
      !conversation.queuePaused &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      conversation.status === "working" &&
      !this.claudeAdmissions.has(id) &&
      !this.claudePermissionChanges.has(id) &&
      !conversation.pendingPermissions.length &&
      this.currentTurn(conversation) === steering.localTurnId &&
      this.controllers.get(id) === adapter &&
      adapter!.activeTurnIdentity() === steering.nativeTurnId;
    const canAdmit = () =>
      !this.store.closing &&
      this.isCurrent(conversation) &&
      (!conversation.queuePaused || retryMessageId === message.id) &&
      (!automaticRetry ||
        (!message.autoRetried && this.canRecoverCodexPosts(conversation))) &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      !conversation.pendingPermissions.length &&
      conversation.queuedMessages?.[0] === message &&
      (retryMessageId
        ? retryMessageId === message.id &&
          ((message.status === "uncertain" &&
            message.codexSubmission?.absent === true) ||
            (!automaticRetry && isPausedCodexPost(conversation, message)))
        : message.status === "queued") &&
      !message.editing &&
      (steering
        ? canOffer()
        : !this.isActive(id) && conversation.status === "ready");
    if (!canAdmit()) return;
    this.drainingQueues.add(id);
    try {
      const admitted = await this.store.change(() => {
        if (!canAdmit()) return false;
        this.store.edit(message, () => {
          message.status = "sending";
          if (automaticRetry) message.autoRetried = true;
          delete message.resumeAfterReconnect;
          if (steering) message.steering = steering;
        });
        if (message.pageId)
          this.updatePageResponse(
            conversation,
            message.pageId,
            message.id,
            "sending",
          );
        return true;
      });
      if (!admitted) return;
      if (steering) {
        const offered = canOffer()
          ? await adapter!.steer(message, steering.nativeTurnId, message.id)
          : "unsupported";
        if (offered === "accepted") return;
        await this.store.change(() => {
          if (
            !this.isCurrent(conversation) ||
            !conversation.queuedMessages?.includes(message)
          )
            return;
          this.store.edit(message, () => {
            if (offered === "uncertain") message.status = "uncertain";
            else {
              delete message.steering;
              message.status = "queued";
            }
          });
        });
        return;
      }
      await this.sendConversation(
        {
          op: "conversation.send",
          id,
          text: message.text,
          images: message.images,
          skills: message.skills,
          queuedMessageId: message.id,
        },
        true,
      );
      return true;
    } catch (error) {
      if (this.isCurrent(conversation)) {
        const current = conversation.queuedMessages?.find(
          (m) => m.id === message.id,
        );
        if (current) {
          current.status =
            current.steering ||
            (retryMessageId && current.codexSubmission?.absent)
              ? "uncertain"
              : "queued";
          if (current.pageId)
            this.updatePageResponse(
              conversation,
              current.pageId,
              current.id,
              "queued",
            );
        }
        if (error !== queuedApprovalPending) {
          conversation.queuePaused = true;
          conversation.error = `Message remains queued: ${error instanceof Error ? error.message : String(error)}`;
        }
        this.store.notify();
        this.store.schedulePersist(true);
      }
    } finally {
      this.drainingQueues.delete(id);
      // A receipt or turn completion can arrive while admission is being saved.
      if (
        conversation.queuedMessages?.[0] !== message ||
        (message.status === "queued" &&
          !conversation.queuePaused &&
          !conversation.pendingPermissions.length &&
          conversation.status === "ready" &&
          !this.isActive(id))
      )
        this.scheduleQueue(id);
    }
  }
  private finishQueued(
    conversation: ConversationState,
    request: OperationRequest,
    pause: boolean,
    delivered = false,
  ): void {
    const message = conversation.queuedMessages?.find(
      (m) => m.id === request.queuedMessageId,
    );
    if (message) {
      if (message.pageId)
        this.updatePageResponse(
          conversation,
          message.pageId,
          message.id,
          delivered ? "completed" : "uncertain",
        );
      if (pause && !message.pageId) message.status = "uncertain";
      else
        conversation.queuedMessages = conversation.queuedMessages!.filter(
          (m) => m !== message,
        );
    }
    if (pause && !hasOnlyCodexPosts(conversation))
      conversation.queuePaused = true;
    this.store.notify();
    this.scheduleQueue(conversation.id);
  }

  private turnClocks = new Map<
    string,
    {
      id: string;
      start: number;
      workingStart?: number;
      worked: number;
      interrupted?: boolean;
      feedback?: Array<() => Promise<unknown>>;
    }
  >();
  private resumeContexts = new Map<string, StagedHistory>();
  private readonly replays = new Set<ProviderAdapter>();
  private codexDraftProbe = 0;
  private static readonly codexDraftPreviewBudgetMs = 150;
  private recentCodexDraft?: {
    cwd: string;
    launch: string;
    config: string;
    options: ProviderOptions;
  };
  private warmCodexDraft?: {
    paneId: string;
    workspaceId: string;
    authorityId: string;
    launch: string;
    config: string;
    authority: Promise<void>;
    seed?: ProviderOptions;
    refresh?: Promise<ProviderOptions>;
  };
  private readonly claudeGateways = new ClaudeGatewayCatalog();
  private recentClaudeDraft?: {
    authority: string;
    expiresAt: number;
    options: ProviderOptions;
  };
  private warmClaudeDraft?: {
    workspaceId: string;
    paneId: string;
    authorityId: string;
    authority: string;
    seed?: ProviderOptions;
  };
  private readonly messenger: MessengerBroker;
  private readonly detachedMediaImports = new Map<
    string,
    { owner: string | undefined; result: Promise<boolean> }
  >();
  private readonly detachedPlainCheckpoints = new WeakMap<
    ConversationState,
    Map<string, string>
  >();
  private readonly detachedMediaCheckpoints = new WeakMap<
    ConversationState,
    Map<string, DetachedFinalReceipt>
  >();
  constructor(
    private readonly store: ApplicationStateStore,
    private readonly terminals: Pick<
      TerminalApplicationService,
      "createProcess" | "attachTerminal"
    >,
    private readonly views: ConversationViewPort,
    private readonly detached?: {
      owner: LocalProviderOwner;
      enabled: () => boolean;
    },
    private readonly claudePermissionPreference?: () => ClaudePermissionChoice,
    readMessengerWorkspaceImage?: ConstructorParameters<
      typeof MessengerBroker
    >[1],
    private readonly runtime?: "desktop" | "workspace-host",
  ) {
    this.messenger = new MessengerBroker(store, readMessengerWorkspaceImage);
  }
  contextualSelection(
    id: string,
  ): import("../providers/types").ProviderOptions["current"] | undefined {
    const conversation = this.store.conversation(id);
    const controller = this.controllers.get(conversation.id);
    if (controller) {
      try {
        const selection = controller.getSelection();
        return selection.model ? selection : undefined;
      } catch (error) {
        if (
          error instanceof ProviderOptionError &&
          (error.code === "not-ready" || error.code === "busy")
        )
          return undefined;
        throw error;
      }
    }
    if (conversation.initialSelection?.model)
      return { ...conversation.initialSelection };
    if (conversation.claudeSelection?.model) {
      const { model, reasoning, claudeGateway } = conversation.claudeSelection;
      return {
        model,
        ...(reasoning && reasoning !== "default" && { reasoning }),
        ...(claudeGateway && { claudeGateway }),
      };
    }
    return undefined;
  }
  private beginTurn(
    conversation: ConversationState,
    acceptedInputId?: string,
    messengerOutput = false,
    id = randomUUID(),
  ): string {
    (conversation.turns ??= []).push({
      id,
      ...(acceptedInputId && { acceptedInputId }),
      ...(messengerOutput && { messengerOutput: true }),
      startedAt: new Date().toISOString(),
    });
    this.turnClocks.set(conversation.id, {
      id,
      start: performance.now(),
      worked: 0,
    });
    return id;
  }
  private finishTurn(
    conversation: ConversationState,
    outcome: "completed" | "cancelled" | "failed" | undefined,
    at = Date.now(),
  ): void {
    const clock = this.turnClocks.get(conversation.id);
    const turn = conversation.turns?.find((turn) => turn.id === clock?.id);
    if (!turn || !clock || turn.finishedAt) return;
    const now = performance.now() - Math.max(0, Date.now() - at);
    turn.elapsedMs = Math.max(0, Math.round(now - clock.start));
    turn.durationMs = Math.max(
      0,
      Math.round(
        clock.worked +
          (clock.workingStart === undefined ? 0 : now - clock.workingStart),
      ),
    );
    if (outcome) {
      turn.finishedAt = new Date(at).toISOString();
      turn.outcome = outcome;
      if (outcome !== "completed") delete turn.messengerCompletion;
      this.settleEndedDetachedAnswers(conversation, turn.id);
    }
  }
  private settleEndedDetachedAnswers(
    conversation: ConversationState,
    turnId: string | undefined,
  ): void {
    if (!turnId) return;
    for (const message of conversation.messengerMessages ?? [])
      if (
        message.detachedOwnerGeneration &&
        message.turnId === turnId &&
        message.answer?.delivery === "sending" &&
        !message.detachedOwnerUnavailable &&
        codexMessengerQuestionEnded(conversation, message)
      )
        message.answer.delivery = "uncertain";
  }

  private currentTurn(conversation: ConversationState): string | undefined {
    return this.activeTurns.has(conversation.id)
      ? this.turnClocks.get(conversation.id)?.id
      : undefined;
  }
  // Only the live turn can release feedback submitted while it was working.
  // Recovery, later turns and a reopened session never inherit that intent.
  reviewTurn(id: string) {
    const clock = this.turnClocks.get(id);
    if (!clock || !this.activeTurns.has(id)) return;
    const chat = this.store.conversation(id);
    const { nativeId, workspaceId } = chat;
    const feedback = (clock.feedback ??= []);
    const eligible = () => {
      const current = this.turnClocks.get(id);
      return (
        !this.store.closing &&
        current?.feedback === feedback &&
        !current.interrupted &&
        chat.turns?.find((turn) => turn.id === current.id)?.outcome ===
          "completed" &&
        this.isCurrent(chat) &&
        chat.nativeId === nativeId &&
        chat.workspaceId === workspaceId &&
        chat.status === "ready" &&
        !chat.queuePaused &&
        !chat.queueStopped &&
        !chat.handoffTerminalId &&
        !chat.transfer &&
        !chat.pendingPermissions.length
      );
    };
    return (dispatch: (eligible: () => boolean) => Promise<unknown>) => {
      feedback.push(() => dispatch(eligible));
      this.scheduleQueue(id);
    };
  }
  isActive(id: string): boolean {
    return (
      this.activeTurns.has(id) ||
      this.claudeAdmissions.has(id) ||
      this.pendingToolResults.has(id)
    );
  }
  reserve(id: string): void {
    if (this.isActive(id))
      throw new Error("A turn is already active for this conversation");
    this.activeTurns.add(id);
  }
  release(id: string): void {
    if (!this.externalTurns.has(id)) this.activeTurns.delete(id);
    this.scheduleQueue(id);
  }
  localCodexHookContext(id: string) {
    const conversation = this.store.conversation(id);
    if (
      this.runtime !== "desktop" ||
      conversation.provider !== "codex" ||
      !conversation.nativeId ||
      conversation.handoffTerminalId ||
      conversation.transfer ||
      this.store.data.activeWorkspaceId !== conversation.workspaceId
    )
      throw new Error("Open the local Codex chat to review its hooks.");
    const { nativeId, cwd, workspaceId, paneId } = conversation;
    const pane = this.store.pane(this.store.workspace(workspaceId), paneId);
    if (pane.kind !== "conversation" || pane.conversationId !== id)
      throw new Error("Open the local Codex chat to review its hooks.");
    return { id, nativeId, cwd, workspaceId, paneId };
  }

  async applyLocalCodexHookTrust(
    id: string,
    write: (ownerConfigPath: string, verifyOwner: () => void) => Promise<void>,
    key: string,
    hash: string,
  ) {
    const conversation = this.store.conversation(id);
    const verifyIdle = () => {
      this.localCodexHookContext(id);
      this.assertCurrent(conversation);
      if (
        this.store.closing ||
        this.controllerInitializations.has(id) ||
        hasRunningBackground(conversation) ||
        conversation.queuedMessages?.length ||
        conversation.pendingPermissions.length ||
        this.externalTurns.has(id)
      )
        throw new Error(
          "Finish the active Codex work before approving a hook.",
        );
    };
    verifyIdle();
    this.reserve(id);
    try {
      // A reopened idle conversation may have a lazy owner. Loading it uses its
      // saved native ID and does not send a prompt.
      const adapter = await this.ensureController(conversation);
      const verifyOwner = () => {
        verifyIdle();
        this.assertReservedDispatch(conversation, adapter);
        if (
          adapter.nativeId !== conversation.nativeId ||
          adapter.activeTurnIdentity()
        )
          throw new Error("The Codex session is no longer idle.");
      };
      verifyOwner();
      if (!adapter.codexHookConfigPath || !adapter.reloadCodexHookTrust)
        throw new Error("This Codex session cannot refresh its hook trust.");
      const ownerConfigPath = await adapter.codexHookConfigPath();
      verifyOwner();
      await write(ownerConfigPath, verifyOwner);
      try {
        verifyOwner();
        const trusted = await adapter.reloadCodexHookTrust();
        if (trusted.some((hook) => hook.key === key && hook.hash === hash))
          return true;
      } catch {
        // The native user configuration was already approved and read back.
        // Do not write it again if the current owner became unavailable.
      }
      return false;
    } finally {
      this.release(id);
    }
  }

  private async ensureMessengerReady(
    conversation: ConversationState,
    adapter: ProviderAdapter,
  ): Promise<ProviderAdapter> {
    let current = adapter;
    const status = current.messengerToolStatus;
    try {
      try {
        await current.ensureMessengerReady?.();
      } catch (error) {
        if (!(error instanceof StaleCodexMessengerStopError)) throw error;
        if (this.controllers.get(conversation.id) !== current)
          throw new Error("Conversation controller changed before recovery");
        this.controllers.delete(conversation.id);
        await current.dispose();
        delete conversation.detachedOwner;
        this.assertCurrent(conversation);
        current = await this.ensureController(conversation, true);
        await current.ensureMessengerReady?.();
      }
      if (
        this.runtime !== undefined &&
        current.provider !== "kimi" &&
        !current.nativeWorkflow &&
        current.messengerToolStatus !== "ready"
      )
        throw new Error(
          "Cod messaging is unavailable. Your message was not sent.",
        );
    } finally {
      if (current.messengerToolStatus !== status) this.store.notify();
    }
    return current;
  }

  private assertCanSend(conversation: ConversationState): void {
    if (this.runtime !== undefined && conversation.provider === "kimi")
      throw new Error(kimiChatPaused);
  }

  isResumingIdleClaude(conversation: ConversationState): boolean {
    return (
      conversation.provider === "claude" &&
      conversation.status === "starting" &&
      this.controllerInitializations.has(conversation.id) &&
      !conversation.pendingPermissions.length &&
      !conversation.claudeSubmission &&
      !hasRunningBackground(conversation)
    );
  }

  async ensureReady(
    conversation: ConversationState,
    explicitLocalSend: boolean,
  ): Promise<ProviderAdapter> {
    this.assertCanSend(conversation);
    const adapter = await this.applyClaudePermissionPreference(
      conversation,
      await this.ensureController(conversation, true),
      explicitLocalSend,
    );
    const ready = await this.ensureMessengerReady(conversation, adapter);
    this.assertCurrent(conversation);
    return ready;
  }
  private assertReservedDispatch(
    conversation: ConversationState,
    adapter: ProviderAdapter,
  ): void {
    this.assertCurrent(conversation);
    if (this.store.closing) throw new Error("Cod is shutting down");
    if (this.controllers.get(conversation.id) !== adapter)
      throw new Error("Conversation controller changed before sending");
  }

  private checkpointDetachedInput(
    conversation: ConversationState,
    adapter: ProviderAdapter,
    turnId: string,
    messageId: string,
  ): Promise<void> {
    // The owner reads registered roots from SQLite and requires this exact
    // unfinished input. Save it before the native call can request an image.
    return this.store.serialize(async () => {
      try {
        this.assertReservedDispatch(conversation, adapter);
        this.store.scheduleConversationCheckpoint(conversation.id);
        await this.store.persist("conversation");
        this.assertReservedDispatch(conversation, adapter);
      } catch (error) {
        // Shutdown and other mutations must see rollback before they save.
        this.discardUnsentInput(conversation, turnId, messageId);
        throw error;
      }
    });
  }

  private discardUnsentInput(
    conversation: ConversationState,
    turnId: string,
    messageId: string,
  ): void {
    conversation.messages = conversation.messages.filter(
      ({ id }) => id !== messageId,
    );
    conversation.turns = conversation.turns?.filter(({ id }) => id !== turnId);
    if (this.turnClocks.get(conversation.id)?.id === turnId)
      this.turnClocks.delete(conversation.id);
    this.store.scheduleConversationCheckpoint(conversation.id);
  }

  async sendReserved(
    conversation: ConversationState,
    text: string,
    messageId: string,
    authorizeDispatch: () => Promise<boolean>,
  ): Promise<boolean> {
    const adapter = this.controllers.get(conversation.id);
    if (!adapter) throw new Error("Conversation controller unavailable");
    this.assertReservedDispatch(conversation, adapter);
    const detachedSubmission =
      adapter instanceof DetachedProviderAdapter &&
      conversation.provider === "codex";
    // Only feedback turns carry forward other submissions waiting on the same chat.
    const previous = this.turnClocks.get(conversation.id);
    const turnId = this.beginTurn(
      conversation,
      messageId,
      adapter.messengerToolStatus === "ready",
    );
    if (previous?.feedback && !previous.interrupted)
      this.turnClocks.get(conversation.id)!.feedback = previous.feedback;
    conversation.messages.push({
      id: messageId,
      turnId,
      role: "user",
      text,
      order: this.nextOrder(conversation),
    });
    let started = false;
    try {
      if (detachedSubmission && adapter.messengerToolStatus === "ready")
        await this.checkpointDetachedInput(
          conversation,
          adapter,
          turnId,
          messageId,
        );
      if (!(await authorizeDispatch())) return false;
      this.assertReservedDispatch(conversation, adapter);
      this.store.notify();
      started = true;
      const outcome = detachedSubmission
        ? await adapter.send(text, undefined, undefined, {
            id: messageId,
            turnId,
            accepted: () => undefined,
          })
        : await adapter.send(text);
      if (
        !this.store.closing &&
        this.turnClocks.get(conversation.id)?.id === turnId
      )
        this.finishTurn(conversation, outcome.status);
      return true;
    } catch (error) {
      if (
        started &&
        !this.store.closing &&
        this.turnClocks.get(conversation.id)?.id === turnId
      )
        this.finishTurn(conversation, "failed");
      throw error;
    } finally {
      if (!started) this.discardUnsentInput(conversation, turnId, messageId);
      this.store.schedulePersist(true);
    }
  }
  async findFreshUserMessage(
    conversation: ConversationState,
    text: string,
  ): Promise<ConversationMessage | undefined> {
    const existing = this.controllers.get(conversation.id);
    const previousStatus = conversation.status;
    if (existing) {
      this.controllers.delete(conversation.id);
      await existing.dispose();
      delete conversation.detachedOwner;
      this.assertCurrent(conversation);
      conversation.status = previousStatus;
    }
    const history = emptyHistory();
    const replay = await this.adapterFor(conversation, (event) => {
      if (conversation.provider === "codex" && event.type === "history")
        stageCodexSnapshot(
          history,
          event.details,
          undefined,
          conversation.nativeId,
        );
      else if (conversation.provider === "kimi") stageKimiEvent(history, event);
      else if (conversation.provider === "claude" && event.type === "history")
        stageClaudeHistory(
          history,
          event.details,
          conversation.nativeId,
          conversation,
        );
    });
    this.replays.add(replay);
    try {
      this.assertCurrent(conversation);
      const native = await replay.resume(conversation.nativeId);
      const match = (message: ConversationMessage) =>
        message.role === "user" && message.text === text;
      let found = history.messages.find(match);
      let cursor = codexItemsCursor(native.metadata);
      // An older missing receipt remains uncertain. Search native pages without
      // storing an unbounded replay or relying on cached conversation history.
      for (
        let pageCount = 0;
        !found && cursor && replay.earlierHistory && pageCount < 20;
        pageCount++
      ) {
        const page = await replay.earlierHistory(cursor);
        const staged = emptyHistory();
        stageCodexItemsPage(staged, page.items, conversation.nativeId);
        found = staged.messages.find(match);
        if (cursor === page.nextCursor) break;
        cursor = page.nextCursor;
      }
      return found;
    } finally {
      this.replays.delete(replay);
      await replay.dispose();
    }
  }
  quitStatus() {
    const active = this.store.data.conversations.filter(
      (conversation) =>
        this.isActive(conversation.id) ||
        ["starting", "working", "waiting"].includes(conversation.status) ||
        hasRunningBackground(conversation),
    );
    return {
      active: active.map((conversation) => ({
        workspace:
          this.store.data.workspaces.find(
            (workspace) => workspace.id === conversation.workspaceId,
          )?.name ?? "Workspace",
        session: conversationLabel(conversation, this.store.data),
      })),
      canLeaveRunning:
        active.length > 0 &&
        active.every(
          (conversation) =>
            this.controllers.get(conversation.id) instanceof
            DetachedProviderAdapter,
        ),
    };
  }

  async shutdown(leaveRunning = false): Promise<void> {
    this.claudeGateways.clear();
    this.recentClaudeDraft = undefined;
    this.warmClaudeDraft = undefined;

    await Promise.allSettled(
      [...this.controllers].flatMap(([id, adapter]) =>
        adapter.provider === "claude" && this.messenger.hasWaiting(id)
          ? [adapter.cancel()]
          : [],
      ),
    );
    for (const id of this.controllers.keys()) this.messenger.release(id);
    for (const id of this.activeTurns) {
      const conversation = this.store.data.conversations.find(
        (item) => item.id === id,
      );
      if (
        conversation &&
        !(
          leaveRunning &&
          this.controllers.get(id) instanceof DetachedProviderAdapter
        )
      ) {
        this.finishTurn(conversation, "cancelled");
        conversation.status = "failed";
        conversation.pendingPermissions = [];
        conversation.error =
          "Turn interrupted by app shutdown; send explicitly to resume.";
        this.addApplicationMessage(conversation, conversation.error);
      } else if (conversation) this.finishTurn(conversation, undefined);
    }
    this.activeTurns.clear();
    this.externalTurns.clear();
    const disposals = [...this.controllers.values(), ...this.replays].map(
      (adapter) => {
        if (adapter instanceof DetachedProviderAdapter) {
          adapter.detach();
          return;
        }
        return adapter.dispose();
      },
    );
    if (!leaveRunning) disposals.push(this.detached?.owner.stop());
    await Promise.all(disposals);
    if (!leaveRunning) {
      for (const conversation of this.store.data.conversations) {
        const generation = conversation.detachedOwner?.generation;
        if (
          !generation ||
          this.hasDetachedMediaCheckpoint(conversation, generation)
        )
          continue;
        if (
          this.detachedMessengerEnabled(conversation) &&
          conversation.provider === "codex" &&
          (
            await readDetachedPlainPosts(
              this.store.directory,
              conversation.id,
              generation,
            )
          ).length
        )
          continue;
        delete conversation.detachedOwner;
      }
    }
    for (const conversation of this.store.data.conversations) {
      const controller = this.controllers.get(conversation.id);
      if (controller instanceof ClaudeAdapter)
        this.markClaudeFollowupOwnerStopped(conversation, controller);
      this.markCodexSubmissionOwnerStopped(conversation, controller);
    }
    this.controllers.clear();
  }
  private draftCwd(workspace: WorkspaceState, paneId: string): string {
    return path.resolve(
      workspace.chatDrafts?.[paneId]?.cwd ??
        workspace.folders[0] ??
        process.env.HOME ??
        process.cwd(),
    );
  }

  visibleDraftSeed(
    workspaceId: string,
    paneId: string,
  ): AppState["localDraftOptionsSeed"] {
    const claude = this.warmClaudeDraft;
    if (
      claude?.workspaceId === workspaceId &&
      claude.paneId === paneId &&
      claude.seed
    ) {
      const options = claude.seed;
      claude.seed = undefined;
      return {
        workspaceId,
        paneId,
        provider: "claude",
        authorityId: claude.authorityId,
        options,
      };
    }
    const warm = this.warmCodexDraft;
    if (
      warm?.workspaceId !== workspaceId ||
      warm.paneId !== paneId ||
      !warm.seed
    )
      return;
    const options = warm.seed;
    warm.seed = undefined;
    return {
      workspaceId,
      paneId,
      provider: "codex",
      authorityId: warm.authorityId,
      options,
    };
  }

  async prepareEquivalentClaudeDraft(
    workspace: WorkspaceState,
    paneId: string,
  ) {
    const known = this.recentClaudeDraft;
    const selection = workspace.chatDrafts?.[paneId]?.initialSelection;
    const saved = known?.options.pending;
    if (
      !known ||
      known.expiresAt <= Date.now() ||
      !selection?.claudeGateway ||
      !saved?.claudeGateway ||
      selection.model !== saved.model ||
      selection.reasoning !== saved.reasoning
    )
      return;
    const deadline = AbortSignal.timeout(150);
    const prepare = async () => {
      const cwd = this.draftCwd(workspace, paneId);
      const launch = await resolveProviderExecutable("claude");
      const scope = await this.claudeGatewayScope(cwd, {
        ...launch,
        env: { ...launch.env },
      });
      if (
        deadline.aborted ||
        this.store.closing ||
        this.recentClaudeDraft !== known ||
        scope?.authority !== known.authority
      )
        return;
      this.warmClaudeDraft = {
        workspaceId: workspace.id,
        paneId,
        authorityId: randomUUID(),
        authority: known.authority,
        seed: known.options,
      };
    };
    await Promise.race([
      prepare().catch(() => undefined),
      new Promise<void>((done) =>
        deadline.addEventListener("abort", () => done(), { once: true }),
      ),
    ]);
  }

  async prepareDefaultCodexDraft(workspace: WorkspaceState, paneId: string) {
    const known = this.recentCodexDraft;
    if (
      this.runtime !== "desktop" ||
      !known?.options.current.model ||
      !known.options.current.reasoning ||
      known.options.models.length >= 128 ||
      known.options.reasoning.length >= 128 ||
      this.store.closing ||
      workspace.chatDrafts?.[paneId]
    )
      return;
    const cwd = this.draftCwd(workspace, paneId);
    if (cwd !== known.cwd) return;
    const deadline = AbortSignal.timeout(
      ConversationApplicationService.codexDraftPreviewBudgetMs,
    );
    const prepare = async () => {
      const resolved = await resolveProviderExecutable("codex");
      const launch = await codexDraftLaunchGeneration(cwd, resolved);
      if (deadline.aborted || launch !== known.launch || this.store.closing)
        return;
      const adapter = new NativeAdapter("codex", { cwd, ...resolved });
      const dispose = () => adapter.dispose().catch(() => undefined);
      this.replays.add(adapter);
      deadline.addEventListener("abort", dispose, { once: true });
      let retained = false;
      try {
        const nativeConfig = await adapter.getCodexDraftConfig();
        const config = codexDraftConfigGeneration(nativeConfig);
        if (
          deadline.aborted ||
          config !== known.config ||
          (await codexDraftLaunchGeneration(cwd, resolved)) !== launch ||
          deadline.aborted
        )
          return;
        retained = true;
        const probe = ++this.codexDraftProbe;
        const discovery = adapter.getDraftOptions(
          {},
          undefined,
          Promise.resolve(nativeConfig),
        );
        const verify = () =>
          assertCodexDraftAuthority(cwd, resolved, known, () =>
            adapter.getCodexDraftConfig(
              ConversationApplicationService.codexDraftPreviewBudgetMs,
            ),
          );
        const authority = discovery.then(verify, verify).catch((cause) => {
          if (this.recentCodexDraft === known)
            this.recentCodexDraft = undefined;
          throw cause;
        });
        const refresh = authority
          .then(() => discovery)
          .then((options) => {
            if (this.codexDraftProbe === probe)
              this.recentCodexDraft = { cwd, launch, config, options };
            return options;
          })
          .finally(() => {
            this.replays.delete(adapter);
            return dispose();
          });
        // The layout is published before the renderer asks for this outcome.
        void refresh.catch(() => undefined);
        this.warmCodexDraft = {
          workspaceId: workspace.id,
          paneId,
          authorityId: randomUUID(),
          launch,
          config,
          authority,
          seed: known.options,
          refresh,
        };
      } finally {
        deadline.removeEventListener("abort", dispose);
        if (!retained) {
          this.replays.delete(adapter);
          void dispose();
        }
      }
    };
    await Promise.race([
      prepare().catch(() => undefined),
      new Promise<void>((done) =>
        deadline.addEventListener("abort", () => done(), { once: true }),
      ),
    ]);
  }

  private async claudeGatewayScope(
    cwd: string,
    launch: Awaited<ReturnType<typeof resolveProviderExecutable>>,
  ) {
    if (this.runtime !== "desktop") return;
    return this.claudeGateways.authority(cwd, launch);
  }

  private async draftOptions(request: OperationRequest, selecting: boolean) {
    const workspaceId = requiredString(request, "workspace");
    const paneId = requiredString(request, "paneId");
    const target = () => {
      const workspace = this.store.workspace(workspaceId);
      const pane = this.store.pane(workspace, paneId);
      const draft = workspace.chatDrafts?.[paneId];
      const provider = draft?.provider ?? "codex";
      if (
        pane.kind !== "document" ||
        !!pane.filePath ||
        (provider !== "codex" && provider !== "claude")
      )
        throw new Error(
          "This pane no longer has an unsent chat with model choices",
        );
      return {
        workspace,
        draft,
        provider,
        cwd: this.draftCwd(workspace, paneId),
      };
    };
    const original = target();
    if (
      request.expectedProvider !== undefined &&
      request.expectedProvider !== original.provider
    )
      throw new Error("This draft provider changed. Open model choices again.");
    const selection = { ...original.draft?.initialSelection };
    let change: DraftOptionChange | undefined;
    if (selecting) {
      if (request.option !== "model" && request.option !== "reasoning")
        throw new Error("Unknown provider option");
      change = {
        option: request.option,
        value:
          request.value === undefined
            ? undefined
            : requiredString(request, "value"),
      };
    }
    const latest = () => {
      const current = target();
      if (
        original.workspace !== current.workspace ||
        original.provider !== current.provider ||
        original.cwd !== current.cwd ||
        selection.model !== current.draft?.initialSelection?.model ||
        selection.reasoning !== current.draft?.initialSelection?.reasoning ||
        selection.claudeGateway !==
          current.draft?.initialSelection?.claudeGateway
      )
        throw new Error("This draft setup changed. Open model choices again.");
      return current;
    };
    const discoverCodexDefaults =
      this.runtime === "desktop" &&
      original.provider === "codex" &&
      !change &&
      !selection.model &&
      !selection.reasoning;
    const warm = this.warmCodexDraft;
    const paneAuthority =
      warm?.workspaceId === workspaceId && warm.paneId === paneId
        ? warm
        : undefined;
    const claudeWarm = this.warmClaudeDraft;
    const expectedClaude =
      original.provider === "claude" &&
      request.expectedDraftAuthority !== undefined
        ? claudeWarm
        : undefined;
    if (
      original.provider === "claude" &&
      request.expectedDraftAuthority !== undefined &&
      (expectedClaude?.authorityId !== request.expectedDraftAuthority ||
        expectedClaude?.workspaceId !== workspaceId ||
        expectedClaude?.paneId !== paneId)
    )
      throw new ProviderOptionError("not-ready", claudeDraftAuthorityChanged);
    const expected =
      original.provider === "codex" &&
      change &&
      request.expectedDraftAuthority !== undefined
        ? paneAuthority
        : undefined;
    if (
      original.provider === "codex" &&
      change &&
      request.expectedDraftAuthority !== undefined
    ) {
      if (
        !expected ||
        expected.authorityId !== request.expectedDraftAuthority ||
        original.provider !== "codex"
      )
        throw new ProviderOptionError("not-ready", codexDraftAuthorityChanged);
      await expected.authority;
      latest();
    }
    if (discoverCodexDefaults && paneAuthority?.refresh) {
      const refresh = paneAuthority.refresh;
      paneAuthority.refresh = undefined;
      const options = await refresh.catch((cause) => {
        if (
          this.warmCodexDraft === paneAuthority &&
          cause instanceof ProviderOptionError &&
          cause.message === codexDraftAuthorityChanged
        )
          this.warmCodexDraft = undefined;
        throw cause;
      });
      latest();
      return options;
    }
    const resolved = await resolveProviderExecutable(original.provider);
    // The SDK annotates process.env on import and query. Compare one launch environment.
    if (original.provider === "claude") resolved.env = { ...resolved.env };
    let gatewayScope:
      | ReturnType<ConversationApplicationService["claudeGatewayScope"]>
      | undefined;
    if (
      original.provider === "claude" &&
      this.runtime === "desktop" &&
      typeof request.claudeCatalogRevision === "string"
    ) {
      gatewayScope = this.claudeGatewayScope(original.cwd, resolved);
      const authority = (await gatewayScope)?.authority ?? "";
      latest();
      if (change && authority !== request.claudeCatalogRevision)
        throw new ProviderOptionError("not-ready", claudeDraftAuthorityChanged);
      if (
        !change &&
        authority === request.claudeCatalogRevision &&
        (!authority || this.claudeGateways.hasCurrent(authority))
      )
        return null;
    }
    if (expectedClaude) {
      gatewayScope = this.claudeGatewayScope(original.cwd, resolved);
      if ((await gatewayScope)?.authority !== expectedClaude.authority)
        throw new ProviderOptionError("not-ready", claudeDraftAuthorityChanged);
      latest();
    }
    const adapter = createProviderAdapter(original.provider, {
      cwd: original.cwd,
      ...resolved,
      ...(original.provider === "claude" &&
        this.runtime === "desktop" && {
          claudeGatewayCatalog: async () => {
            gatewayScope ??= this.claudeGatewayScope(original.cwd, resolved);
            const scope = await gatewayScope;
            if (!scope) return;
            latest();
            return {
              baselineEnv: withoutClaudeGatewayDiscovery(scope.env),
              defaults: scope.defaults,
              models: this.claudeGateways.read(
                scope.authority,
                original.cwd,
                resolved.executable,
                scope.env,
              ),
            };
          },
        }),
    });
    const verifyGatewayScope = async (options: ProviderOptions) => {
      const checked = await gatewayScope;
      if (
        checked &&
        (await this.claudeGatewayScope(original.cwd, resolved))?.authority !==
          checked.authority
      )
        throw new ProviderOptionError(
          "not-ready",
          expectedClaude ? claudeDraftAuthorityChanged : gatewayChoiceChanged,
        );
      if (original.provider === "claude" && this.runtime === "desktop")
        options.claudeCatalogRevision = checked?.authority ?? "";
      if (
        checked &&
        options.pending?.claudeGateway &&
        !options.warning &&
        options.models.length < 128 &&
        options.reasoning.length < 128
      ) {
        latest();
        this.recentClaudeDraft = {
          authority: checked.authority,
          expiresAt: Date.now() + 30_000,
          options,
        };
      }
    };
    this.replays.add(adapter);
    try {
      let options: ProviderOptions;
      if (
        (discoverCodexDefaults || expected) &&
        adapter instanceof NativeAdapter
      ) {
        const probe = discoverCodexDefaults
          ? ++this.codexDraftProbe
          : undefined;
        const launch = await codexDraftLaunchGeneration(original.cwd, resolved);
        if (expected && launch !== expected.launch)
          throw new ProviderOptionError(
            "not-ready",
            codexDraftAuthorityChanged,
          );
        const nativeConfig = adapter.getCodexDraftConfig().catch(() => ({}));
        if (
          expected &&
          codexDraftConfigGeneration(await nativeConfig) !== expected.config
        )
          throw new ProviderOptionError(
            "not-ready",
            codexDraftAuthorityChanged,
          );
        options = await adapter.getDraftOptions(
          selection,
          change,
          nativeConfig,
        );
        const config = codexDraftConfigGeneration(await nativeConfig);
        if (discoverCodexDefaults && launch && config) {
          await assertCodexDraftAuthority(
            original.cwd,
            resolved,
            { launch, config },
            () => adapter.getCodexDraftConfig(),
          );
          latest();
          if (this.codexDraftProbe === probe)
            this.recentCodexDraft = {
              cwd: original.cwd,
              launch,
              config,
              options,
            };
        }
      } else {
        options = await adapter.getDraftOptions(selection, change);
      }
      if (!expected) {
        this.replays.delete(adapter);
        await adapter.dispose();
      }
      if (!change) {
        await verifyGatewayScope(options);
        latest();
        return options;
      }
      return await this.store.change(async () => {
        await verifyGatewayScope(options);
        if (expected && adapter instanceof NativeAdapter)
          await assertCodexDraftAuthority(
            original.cwd,
            resolved,
            expected,
            () =>
              adapter.getCodexDraftConfig(
                ConversationApplicationService.codexDraftPreviewBudgetMs,
              ),
          );
        const { workspace, draft } = latest();
        const updated = {
          text: "",
          ...draft,
          provider: original.provider,
          initialSelection: options.pending,
        };
        (workspace.chatDrafts ??= {})[paneId] = updated;
        return options;
      });
    } finally {
      if (this.replays.delete(adapter)) await adapter.dispose();
    }
  }

  async createConversation(
    request: OperationRequest,
    resume: boolean,
  ): Promise<{ id: string; paneId: string; nativeId: string }> {
    const workspace = this.store.workspace(
      requiredString(request, "workspace"),
    );
    const provider = providerId(request);
    const cwd =
      typeof request.cwd === "string"
        ? path.resolve(request.cwd)
        : this.draftCwd(
            workspace,
            typeof request.paneId === "string"
              ? request.paneId
              : workspace.activePaneId,
          );
    const nativeId = resume ? requiredString(request, "nativeId") : "";
    const verifyOwnership = () => {
      if (provider !== "codex" || !nativeId) return;
      if (this.store.data.transferredCodexSessions?.includes(nativeId))
        throw new Error("This saved Codex session was moved to Linux");
      if (this.store.data.pendingCodexImports?.[nativeId])
        throw new Error("This Codex session is being moved into a workspace");
    };
    verifyOwnership();
    const attached = () =>
      resume
        ? this.store.data.conversations.find(
            (item) => item.provider === provider && item.nativeId === nativeId,
          )
        : undefined;
    let existing = attached();
    if (!existing) {
      if (!(await stat(cwd)).isDirectory())
        throw new Error("Working directory is not a directory");
      if (!this.store.data.workspaces.includes(workspace))
        throw new Error("Workspace was closed");
      // Another request may have attached it while this directory was checked.
      verifyOwnership();
      existing = attached();
    }
    if (existing) {
      await this.views.show(existing.id);
      return {
        id: existing.id,
        paneId: existing.paneId,
        nativeId: existing.nativeId,
      };
    }
    if (typeof request.paneId === "string") {
      const target = this.store.pane(workspace, request.paneId);
      if (target.kind !== "document" || target.filePath)
        throw new Error("Target must be an empty chat");
      workspace.activePaneId = target.id;
    }
    const previousPane = this.store.pane(workspace, workspace.activePaneId);
    const restoreDraft =
      previousPane.kind === "document" && !previousPane.filePath
        ? structuredClone(previousPane)
        : undefined;
    const previousConversationId = workspace.lastConversationId;
    const id = randomUUID();
    const conversation: ConversationState = {
      id,
      paneId: "",
      workspaceId: workspace.id,
      provider,
      nativeId,
      cwd,
      status: "starting",
      messages: [],
      tools: [],
      pendingPermissions: [],
      ...(!resume &&
      restoreDraft &&
      workspace.chatDrafts?.[restoreDraft.id]?.provider === provider
        ? {
            [provider === "claude" ? "claudeSelection" : "initialSelection"]:
              workspace.chatDrafts[restoreDraft.id].initialSelection,
          }
        : {}),
    };
    this.generations.set(id, 0);
    this.store.data.conversations.push(conversation);
    conversation.paneId = this.attachConversation(workspace, id);
    workspace.lastConversationId = id;
    this.store.notify();
    let adapter: ProviderAdapter | undefined;
    try {
      adapter = await this.adapterFor(conversation);
      this.assertCurrent(conversation);
      this.controllers.set(id, adapter);
      const staged = emptyHistory();
      if (resume) this.resumeContexts.set(id, staged);
      const native = resume
        ? await adapter.resume(nativeId)
        : await adapter.create();
      this.assertCurrent(conversation);
      this.checkClaudeController(conversation);
      if (resume) {
        const metadata = object(native.metadata);
        if (metadata.turnsBackwardsCursor || metadata.itemsBackwardsCursor)
          staged.partial = true;
        commitHistory(conversation, staged);
      }
      conversation.nativeId = native.nativeId;
      conversation.metadata = native.metadata;
      conversation.status = "ready";
      await this.store.serialize(() => this.store.persist());
      this.store.notify();
      return {
        id,
        paneId: conversation.paneId,
        nativeId: conversation.nativeId,
      };
    } catch (error) {
      if (adapter?.provider === "claude") {
        try {
          await this.disposeController(id);
        } catch (releaseError) {
          conversation.nativeId = adapter.nativeId ?? conversation.nativeId;
          if (!resume) conversation.metadata = { unrecorded: true };
          conversation.status = "failed";
          conversation.error = "Claude Code has not released this session.";
          this.store.notify();
          this.store.schedulePersist(true);
          throw releaseError;
        }
      }
      try {
        await this.store.serialize(() =>
          this.removeConversationRecord(
            conversation,
            restoreDraft,
            previousConversationId,
          ),
        );
      } finally {
        await this.disposeController(id);
        await adapter?.dispose();
        this.store.notify();
        this.store.schedulePersist(true);
      }
      throw error;
    } finally {
      this.resumeContexts.delete(id);
    }
  }

  async importSavedCodex(input: {
    transferId: string;
    workspaceId: string;
    nativeId: string;
    cwd: string;
    requestedCwd: string;
    rolloutPath: string;
    linkedHistory?: LinkedCodexRollout["history"];
    title?: string;
    draft?: string;
  }): Promise<{ id: string; paneId: string; nativeId: string }> {
    const conversation: ConversationState = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      nativeId: input.nativeId,
      cwd: input.cwd,
      displayName: input.title,
      provider: "codex",
      paneId: "",
      status: "ready",
      messages: [],
      tools: [],
      pendingPermissions: [],
    };
    const history = emptyHistory();
    const reader = await this.adapterFor(conversation, (event) => {
      if (event.type === "history")
        stageCodexSnapshot(history, event.details, undefined, input.nativeId);
    });
    this.replays.add(reader);
    try {
      const native = await reader.resume(input.nativeId);
      const metadata = object(native.metadata);
      if (metadata.cwd !== input.cwd)
        throw new Error("Codex did not resume in the selected Linux directory");
      if (object(metadata.thread).path !== input.rolloutPath)
        throw new Error(
          "The destination Codex session already has a different saved file",
        );
      if (metadata.turnsBackwardsCursor || metadata.itemsBackwardsCursor)
        history.partial = true;
      commitHistory(conversation, history);
      conversation.metadata = native.metadata;
    } finally {
      this.replays.delete(reader);
      await reader.dispose();
    }
    if (input.linkedHistory)
      await verifyLinkedCodexRollout(
        input.nativeId,
        input.cwd,
        input.rolloutPath,
        input.linkedHistory,
      );
    return this.store.change(() => {
      if (this.store.closing)
        throw new Error("The Linux workspace host is shutting down");
      const workspace = this.store.workspace(input.workspaceId);
      if (!workspace.folders.includes(input.requestedCwd))
        throw new Error("The destination folder is no longer attached");
      if (
        this.store.data.pendingCodexImports?.[input.nativeId]?.id !==
          input.transferId ||
        this.store.data.conversations.some(
          (item) =>
            item.provider === "codex" && item.nativeId === input.nativeId,
        )
      )
        throw new Error("Another move already owns this Codex session");
      conversation.paneId = this.attachConversation(
        workspace,
        conversation.id,
        false,
      );
      workspace.lastConversationId = conversation.id;
      if (input.draft)
        (workspace.chatDrafts ??= {})[conversation.paneId] = {
          text: input.draft,
        };
      this.store.data.conversations.push(conversation);
      const receipt = {
        id: conversation.id,
        paneId: conversation.paneId,
        nativeId: input.nativeId,
      };
      (this.store.data.completedCodexImports ??= {})[input.transferId] =
        input.linkedHistory
          ? {
              ...receipt,
              linkedRollout: { cwd: input.cwd, path: input.rolloutPath },
            }
          : receipt;
      delete this.store.data.pendingCodexImports![input.nativeId];
      return receipt;
    });
  }

  private async removeConversationRecord(
    conversation: ConversationState,
    restoreDraft?: import("../types").DocumentPane,
    previousConversationId?: string,
  ): Promise<void> {
    const open = this.store.data.workspaces.find(
      (item) => item.id === conversation.workspaceId,
    );
    const archive = open
      ? undefined
      : await this.store.archivedWorkspace(conversation.workspaceId);
    this.store.data.conversations = this.store.data.conversations.filter(
      (item) => item.id !== conversation.id,
    );
    if (archive) {
      archive.conversations = archive.conversations.filter(
        (item) => item.id !== conversation.id,
      );
      this.store.data.closedWorkspaces = this.store.data.closedWorkspaces?.map(
        (item) =>
          item.workspace.id === conversation.workspaceId ? archive : item,
      );
    }
    const workspace = open ?? archive?.workspace;
    if (!workspace || !conversation.paneId) return;
    if (workspace.lastConversationId === conversation.id)
      workspace.lastConversationId = previousConversationId;
    workspace.panes = workspace.panes.filter(
      (pane) => pane.id !== conversation.paneId,
    );
    if (restoreDraft) {
      workspace.panes.push({ ...restoreDraft, draftChat: true });
      if (workspace.activePaneId === conversation.paneId)
        workspace.activePaneId = restoreDraft.id;
      return;
    }
    if (!workspace.panes.length) {
      const paneId = randomUUID();
      workspace.panes.push({ id: paneId, kind: "document", draftChat: true });
    }
    normalizeGroups(workspace);
  }

  attachConversation(
    workspace: WorkspaceState,
    conversationId: string,
    reuseDraft = true,
  ): string {
    const active = this.store.pane(workspace, workspace.activePaneId);
    if (reuseDraft && active.kind === "document" && !active.filePath) {
      const index = workspace.panes.indexOf(active);
      workspace.panes[index] = {
        id: active.id,
        pinned: active.pinned,
        kind: "conversation",
        conversationId,
      };
      workspace.activePaneId = active.id;
      return active.id;
    }
    const paneId = randomUUID();
    workspace.panes.push({ id: paneId, kind: "conversation", conversationId });
    workspace.activePaneId = paneId;
    return paneId;
  }

  async adapterFor(
    conversation: ConversationState,
    onEvent?: (event: ProviderEvent) => void,
    allowClaudeBypass = false,
  ): Promise<ProviderAdapter> {
    const resolved = await resolveProviderExecutable(conversation.provider);
    if (conversation.provider === "claude") resolved.env = { ...resolved.env };
    if (this.store.closing) throw new Error("Cod is shutting down");
    if (!onEvent) {
      if (conversation.detachedOwner)
        throw new Error(
          "Quit Cod to stop the disconnected owner before resuming this chat",
        );
      if (conversation.provider !== "claude" && this.detached?.enabled()) {
        const adapter = await this.detached.owner.open(
          {
            id: conversation.id,
            workspace: conversation.workspaceId,
            provider: conversation.provider,
            cwd: conversation.cwd,
            executable: resolved.executable,
            args: resolved.args,
            commandSocket: defaultSocketPath(),
            ...(this.runtime === "desktop" &&
              conversation.provider === "codex" && {
                managedMessaging: "required",
              }),
          },
          (event, cursor, at) => {
            if (this.store.closing) return;
            conversation.detachedOwner = cursor;
            this.providerEvent(conversation.id, event, at);
          },
        );
        conversation.detachedOwner = { ...adapter.cursor };
        return adapter;
      }
    }
    const codEnvironment = {
      COD_CONVERSATION_ID: conversation.id,
      COD_WORKSPACE_ID: conversation.workspaceId,
      COD_SOCKET_PATH: defaultSocketPath(),
      COD_DATA_DIR: this.store.directory,
      COD_CLI_PATH: path.join(__dirname, "cli.cjs"),
      COD_NODE_PATH: process.execPath,
    };
    const env: NodeJS.ProcessEnv = { ...resolved.env, ...codEnvironment };
    let adapter: ProviderAdapter;
    const provider = conversation.provider;
    const direct = this.runtime !== undefined && !onEvent;
    const nativeWorkflow =
      direct &&
      provider !== "kimi" &&
      (await readAgentWorkflow(provider)) === "native";
    const directClaudeMessenger =
      direct && !nativeWorkflow && provider === "claude";
    const profilePath = env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const inspectDirectCodex =
      direct && !nativeWorkflow && provider === "codex"
        ? () =>
            inspectManagedCodexMessaging({
              profilePath: path.resolve(profilePath),
            })
        : undefined;
    const directMessenger = directClaudeMessenger || !!inspectDirectCodex;
    const checkMessengerCompletion =
      directMessenger || process.env.COD_TEST_MESSENGER_FINAL === "1";
    const messengerMcp =
      provider !== "kimi" &&
      !nativeWorkflow &&
      (directMessenger || (!onEvent && process.env.COD_TEST_MESSENGER === "1"))
        ? this.messengerConfig(
            conversation.id,
            () => {
              if (
                this.controllers.get(conversation.id) !== adapter ||
                !this.isActive(conversation.id) ||
                !adapter.nativeId
              )
                throw new Error("The agent session is no longer active");
              if (directMessenger && adapter.messengerToolStatus !== "ready")
                throw new Error("Cod messaging tool is unavailable");
              const turn = conversation.turns?.at(-1);
              const finalCoverage =
                turn?.acceptedInputId &&
                turn.id === this.currentTurn(conversation) &&
                !turn.finishedAt
                  ? { turnId: turn.id, inputId: turn.acceptedInputId }
                  : undefined;
              return {
                provider,
                nativeId: adapter.nativeId,
                finalCoverage,
                nativeTurnId: adapter.activeTurnIdentity(),
              };
            },
            checkMessengerCompletion,
          )
        : undefined;
    const options = {
      cwd: conversation.cwd,
      executable: resolved.executable,
      args:
        messengerMcp && provider === "codex"
          ? codexMessengerArguments(resolved.args, messengerMcp)
          : resolved.args,
      messengerMcp,
      nativeWorkflow,
      directClaudeMessenger,
      ...(inspectDirectCodex && {
        readCodexStop: async () => (await inspectDirectCodex()).stop,
      }),
      ...(messengerMcp &&
        provider === "claude" &&
        checkMessengerCompletion && {
          messengerStop: (event: import("../messenger").MessengerStopInput) =>
            directClaudeMessenger && adapter.messengerToolStatus !== "ready"
              ? Promise.resolve({})
              : this.messenger.stop(
                  messengerMcp.env[messengerTokenVariable],
                  event,
                ),
        }),
      unrecordedClaudeId:
        object(conversation.metadata).unrecorded === true
          ? conversation.nativeId
          : undefined,
      env:
        messengerMcp && provider === "codex"
          ? {
              ...env,
              [messengerTokenVariable]:
                messengerMcp.env[messengerTokenVariable],
            }
          : env,
      ...(conversation.provider === "claude" && {
        claudeBypassAllowed: allowClaudeBypass,
        claudeSelection: conversation.claudeSelection,
        claudeGatewayChoice: async () => {
          const { model, reasoning } = conversation.claudeSelection ?? {};
          const scope =
            model &&
            (await this.claudeGatewayScope(conversation.cwd, resolved));
          if (!model || !scope)
            throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
          const models = await this.claudeGateways.read(
            scope.authority,
            conversation.cwd,
            resolved.executable,
            scope.env,
          );
          const selected = models.find(({ value }) => value === model);
          const effort = selected?.supportedEffortLevels?.find(
            (level) => level === reasoning,
          );
          if (!selected || (reasoning && reasoning !== "default" && !effort))
            throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
          const verify = async () => {
            if (
              (await this.claudeGatewayScope(conversation.cwd, resolved))
                ?.authority !== scope.authority
            )
              throw new ProviderOptionError("not-ready", gatewayChoiceChanged);
          };
          await verify();
          return {
            env: withoutClaudeGatewayDiscovery({
              ...scope.env,
              ...codEnvironment,
            }),
            model: selected,
            effort,
            trusted: scope.trusted,
            verify,
          };
        },
      }),
      onEvent:
        onEvent ??
        ((event: ProviderEvent) => this.providerEvent(conversation.id, event)),
    };
    adapter = createProviderAdapter(conversation.provider, options);
    return adapter;
  }

  private messengerConfig(
    id: string,
    session: Parameters<MessengerBroker["bind"]>[1],
    checkCompletion: boolean,
  ): MessengerMcpConfig {
    return {
      command: process.execPath,
      args: [path.join(__dirname, "cli.cjs"), messengerMcpArgument],
      env: {
        ELECTRON_RUN_AS_NODE: "1",
        COD_SOCKET_PATH: defaultSocketPath(),
        [messengerTokenVariable]: this.messenger.bind(
          id,
          session,
          checkCompletion,
        ),
      },
    };
  }

  async handoffConversation(
    id: string,
  ): Promise<{ id: string; paneId: string; terminalId: string }> {
    const terminalId = randomUUID();
    await this.recoverIdleClaudeSubmission(this.store.conversation(id));
    const { conversation, workspace } = await this.store.serialize(() => {
      const conversation = this.store.conversation(id);
      if (
        conversation.provider === "codex" &&
        this.store.data.transferredCodexSessions?.includes(
          conversation.nativeId,
        )
      )
        throw new Error("This saved Codex session was moved to Linux");
      if (conversation.claudeSubmission)
        throw new Error(
          "Resolve the last Claude Code delivery before continuing in CLI",
        );
      const reason = conversationHandoffReason(this.store.data, conversation);
      if (reason) throw new Error(reason);
      if (this.isActive(id) || this.controllerInitializations.has(id))
        throw new Error(
          "Finish or interrupt the active turn before continuing in CLI",
        );
      const workspace = this.store.workspace(conversation.workspaceId);
      conversation.handoffTerminalId = terminalId;
      return { conversation, workspace };
    });
    try {
      const resolved = await resolveProviderExecutable(conversation.provider);
      let nativeArgs: string[];
      switch (conversation.provider) {
        case "claude": {
          const saved = await findClaudeSession(
            conversation.cwd,
            conversation.nativeId,
          );
          if (!saved && object(conversation.metadata).unrecorded !== true)
            throw new Error(
              "Claude Code has no saved session with that ID in this directory",
            );
          nativeArgs = claudeHandoffArgs(conversation.nativeId, Boolean(saved));
          break;
        }
        case "codex":
          nativeArgs = ["resume", conversation.nativeId];
          break;
        case "kimi":
          nativeArgs = ["--session", conversation.nativeId];
          break;
      }
      await this.disposeController(id);
      this.assertCurrent(conversation);
      const snapshot = this.terminals.createProcess({
        id: terminalId,
        workspaceId: workspace.id,
        cwd: conversation.cwd,
        cols: 100,
        rows: 30,
        shell: resolved.executable,
        env: {
          ...resolved.env,
          COD_CONVERSATION_ID: id,
          COD_WORKSPACE_ID: workspace.id,
          COD_SOCKET_PATH: defaultSocketPath(),
          COD_DATA_DIR: this.store.directory,
          COD_CLI_PATH: path.join(__dirname, "cli.cjs"),
          COD_NODE_PATH: process.execPath,
        },
        args: [...(resolved.args ?? []), ...nativeArgs],
      });
      const terminal: TerminalState = {
        ...snapshot,
        paneId: "",
        sequence: 0,
        nativeConversationId: id,
      };
      terminal.paneId = this.terminals.attachTerminal(workspace, terminalId);
      this.store.data.terminals.push(terminal);
      conversation.handoffTerminalId = terminalId;
      conversation.status = "closed";
      conversation.pendingPermissions = [];
      await this.store.serialize(() => this.store.persist());
      this.store.notify();
      return { id, paneId: terminal.paneId, terminalId };
    } catch (error) {
      if (
        !this.store.data.terminals.some(
          (terminal) => terminal.id === terminalId,
        )
      )
        conversation.handoffTerminalId = undefined;
      throw error;
    }
  }

  async reclaimConversation(
    id: string,
  ): Promise<{ id: string; paneId: string }> {
    const conversation = this.store.conversation(id);
    if (!conversation.handoffTerminalId)
      throw new Error("Conversation is not handed off");
    const terminal = this.store.data.terminals.find(
      (item) => item.id === conversation.handoffTerminalId,
    );
    if (terminal && ["running", "starting"].includes(terminal.status))
      throw new Error(
        "Exit the native CLI or close its terminal before returning to chat",
      );
    const previous = conversation.handoffTerminalId;
    conversation.handoffTerminalId = undefined;
    try {
      await this.ensureController(conversation);
    } catch (error) {
      conversation.handoffTerminalId = previous;
      throw error;
    }
    await this.views.show(id);
    return { id, paneId: conversation.paneId };
  }

  private needsManagedOwner(adapter: ProviderAdapter): boolean {
    return (
      this.runtime === "desktop" &&
      adapter.provider === "codex" &&
      adapter instanceof DetachedProviderAdapter &&
      !adapter.nativeWorkflow &&
      !adapter.managedMessaging
    );
  }

  private ownsDetachedCodex(
    conversation: ConversationState,
    adapter: ProviderAdapter | undefined,
  ): adapter is DetachedProviderAdapter {
    return (
      this.runtime === "desktop" &&
      conversation.provider === "codex" &&
      adapter instanceof DetachedProviderAdapter &&
      !adapter.watchError &&
      adapter.nativeId === conversation.nativeId &&
      adapter.cursor.generation === conversation.detachedOwner?.generation
    );
  }

  ensureController(
    conversation: ConversationState,
    forSend = false,
  ): Promise<ProviderAdapter> {
    if (
      conversation.provider === "codex" &&
      this.store.data.transferredCodexSessions?.includes(conversation.nativeId)
    )
      return Promise.reject(
        new Error("This saved Codex session was moved to Linux"),
      );
    if (conversation.transfer)
      return Promise.reject(
        new Error("Resolve the pending move to Linux first"),
      );
    const pending = this.controllerInitializations.get(conversation.id);
    if (pending)
      return forSend
        ? pending.then((adapter) =>
            this.needsManagedOwner(adapter)
              ? this.ensureController(conversation, true)
              : adapter,
          )
        : pending;
    const loading = this.loadController(conversation, undefined, forSend).then(
      async (adapter) => {
        const selection = conversation.initialSelection;
        if (selection) {
          for (const option of ["model", "reasoning"] as const) {
            const value = selection[option];
            if (!value || adapter.getSelection()[option] === value) continue;
            try {
              await adapter.setOption({ option, value });
            } catch (error) {
              if (
                conversation.provider !== "codex" ||
                !(error instanceof ProviderOptionError) ||
                error.code !== "invalid-selection"
              )
                throw error;
              this.assertCurrent(conversation);
              // Drop rejected overrides before the first send and the options
              // menu share this controller. An effort only belongs to a valid model.
              if (conversation.initialSelection === selection) {
                if (option === "reasoning" && selection.model)
                  conversation.initialSelection = { model: selection.model };
                else delete conversation.initialSelection;
                this.store.schedulePersist(true);
              }
              if (option === "model") break;
            }
            this.assertCurrent(conversation);
          }
        }
        this.scheduleCodexReceiptReadback(conversation, adapter);
        return adapter;
      },
    );
    this.controllerInitializations.set(conversation.id, loading);
    void loading
      .finally(() => {
        if (this.controllerInitializations.get(conversation.id) === loading)
          this.controllerInitializations.delete(conversation.id);
      })
      .catch(() => undefined);
    return loading;
  }

  private async earlierHistory(id: string): Promise<{ added: number }> {
    const conversation = this.store.conversation(id);
    if (conversation.provider !== "codex" || !conversation.historyPartial)
      return { added: 0 };
    const adapter = await this.ensureController(conversation);
    this.assertCurrent(conversation);
    if (!conversation.historyPartial) return { added: 0 };
    const cursor = codexItemsCursor(conversation.metadata);
    if (!cursor || !adapter.earlierHistory)
      throw new Error("Codex does not provide an earlier item cursor");
    const { items, nextCursor } = await adapter.earlierHistory(cursor);
    const staged = emptyHistory();
    stageCodexItemsPage(staged, items, conversation.nativeId);
    return this.store.changeConversation(conversation, () => {
      this.assertCurrent(conversation);
      // Resume, a moved cursor or controller replacement supersedes this page.
      if (
        this.controllers.get(id) !== adapter ||
        codexItemsCursor(conversation.metadata) !== cursor
      )
        return { added: 0 };
      const before = conversation.messages.length + conversation.tools.length;
      commitHistory(conversation, staged, true);
      this.bindCodexPendingPosts(conversation, staged);
      conversation.historyPartial = Boolean(nextCursor);
      conversation.metadata = {
        ...object(conversation.metadata),
        itemsBackwardsCursor: nextCursor ?? null,
      };
      return {
        added:
          conversation.messages.length + conversation.tools.length - before,
      };
    });
  }

  private async historyOutput(id: string, toolId: string): Promise<void> {
    const conversation = this.store.conversation(id);
    const adapter = await this.ensureController(conversation);
    this.assertCurrent(conversation);
    const tool = conversation.tools.find((item) => item.id === toolId);
    if (!tool || !object(tool.details).outputDeferred) return;
    const prefix = `codex/${conversation.nativeId}/`;
    if (!toolId.startsWith(prefix) || !adapter.historyOutput)
      throw new Error("Codex does not provide the selected history output");
    const [turnId, itemId] = toolId.slice(prefix.length).split("/");
    if (!turnId || !itemId)
      throw new Error("Codex does not provide the selected history output");
    const details = await adapter.historyOutput(turnId, itemId);
    await this.store.change(() => {
      this.assertCurrent(conversation);
      const current = conversation.tools.find((item) => item.id === toolId);
      if (
        this.controllers.get(id) === adapter &&
        current &&
        object(current.details).outputDeferred
      )
        this.store.edit(current, () => {
          current.details = details;
        });
    });
  }

  async loadController(
    conversation: ConversationState,
    replaceForClaudePermission?: ClaudePermissionChoice,
    forSend = false,
  ): Promise<ProviderAdapter> {
    if (conversation.handoffTerminalId)
      throw new Error(
        "Native CLI owns this session; return to chat explicitly after it exits",
      );
    this.assertCurrent(conversation);
    const existing = this.controllers.get(conversation.id);
    if (existing instanceof DetachedProviderAdapter && existing.watchError) {
      // A replay failure cannot tell us whether the owner is still running.
      // A verified unavailable owner can be retired locally without release.
      if (!(existing.watchError instanceof LocalOwnerUnavailable))
        throw existing.watchError;
      this.controllers.delete(conversation.id);
      existing.detach();
      this.recoverDetachedInitialInput(conversation);
      delete conversation.detachedOwner;
    } else if (existing) {
      const replaceUnmanaged = forSend && this.needsManagedOwner(existing);
      if (
        replaceUnmanaged &&
        (conversation.status !== "ready" ||
          conversation.turns?.some(
            ({ id, finishedAt }) =>
              id === this.currentTurn(conversation) && !finishedAt,
          ) ||
          existing.activeTurnIdentity() ||
          conversation.pendingPermissions.length ||
          hasRunningBackground(conversation) ||
          conversation.queuedMessages?.some(
            ({ steering, status }) => steering || status === "uncertain",
          ))
      )
        throw new Error(
          "Finish the current Codex work before connecting Cod messaging. Your message was not sent.",
        );
      if (
        !replaceUnmanaged &&
        conversation.status !== "failed" &&
        replaceForClaudePermission === undefined
      )
        return existing;
      if (existing.provider !== "claude")
        this.controllers.delete(conversation.id);
      await existing.dispose();
      this.markCodexSubmissionOwnerStopped(conversation, existing);
      if (this.controllers.get(conversation.id) === existing)
        this.controllers.delete(conversation.id);
      delete conversation.detachedOwner;
      this.assertCurrent(conversation);
      if (existing instanceof ClaudeAdapter) {
        this.markClaudeFollowupOwnerStopped(conversation, existing);
        await this.reconcileClaudeFollowup(conversation);
      }
    }
    await this.recoverIdleClaudeSubmission(conversation);
    const adapter = await this.adapterFor(
      conversation,
      undefined,
      replaceForClaudePermission === "bypassPermissions",
    );
    this.assertCurrent(conversation);
    this.controllers.set(conversation.id, adapter);
    const staged = emptyHistory();
    this.resumeContexts.set(conversation.id, staged);
    try {
      const native = await adapter.resume(conversation.nativeId);
      this.assertCurrent(conversation);
      this.checkClaudeController(conversation);
      const metadata = object(native.metadata);
      if (metadata.turnsBackwardsCursor || metadata.itemsBackwardsCursor)
        staged.partial = true;
      commitHistory(conversation, staged);
      this.bindCodexPendingPosts(conversation, staged);
      conversation.metadata = native.metadata;
      conversation.status = "ready";
      conversation.error = undefined;
      this.store.notify();
      this.store.schedulePersist(true);
      return adapter;
    } catch (error) {
      if (
        adapter.provider !== "claude" &&
        this.controllers.get(conversation.id) === adapter
      )
        this.controllers.delete(conversation.id);
      if (this.isCurrent(conversation)) {
        conversation.status = "failed";
        conversation.error =
          error instanceof Error ? error.message : String(error);
        this.addApplicationMessage(
          conversation,
          `Resume failed: ${conversation.error}`,
        );
        this.store.notify();
        this.store.schedulePersist(true);
      }
      await adapter.dispose();
      if (this.controllers.get(conversation.id) === adapter)
        this.controllers.delete(conversation.id);
      delete conversation.detachedOwner;
      throw error;
    } finally {
      this.resumeContexts.delete(conversation.id);
    }
  }

  private checkClaudeController(conversation: ConversationState): void {
    if (conversation.provider === "claude" && conversation.status === "failed")
      throw new Error(
        conversation.error ?? "The native Claude Code connection ended",
      );
  }

  messengerToolStatus(conversation: ConversationState) {
    const adapter = this.controllers.get(conversation.id);
    if (
      adapter?.nativeId === conversation.nativeId &&
      !conversation.handoffTerminalId &&
      !conversation.transfer
    )
      return adapter.messengerToolStatus;
  }

  claudePermissionMode(id: string) {
    const adapter = this.controllers.get(id);
    return adapter instanceof ClaudeAdapter
      ? adapter.permissionMode
      : undefined;
  }

  private assertStableClaudePermissions(id: string): void {
    if (this.claudePermissionChanges.has(id))
      throw new Error("Wait for the Claude Code permission change to finish");
  }

  private async applyClaudePermissionPreference(
    conversation: ConversationState,
    original: ProviderAdapter,
    explicitLocalSend: boolean,
  ): Promise<ProviderAdapter> {
    if (!(original instanceof ClaudeAdapter)) return original;
    const id = conversation.id;
    const preferred = this.claudePermissionPreference?.() ?? "default";
    const bypassing = original.permissionMode === "bypassPermissions";
    // Starting queued work or admitting an agent-page request cannot adopt
    // the desktop preference for a session in Default mode.
    const wantsBypass =
      preferred === "bypassPermissions" && (explicitLocalSend || bypassing);
    if (wantsBypass === bypassing) return original;
    this.assertCurrent(conversation);
    if (
      conversation.status !== "ready" ||
      this.controllers.get(id) !== original ||
      hasRunningBackground(conversation) ||
      conversation.pendingPermissions.length ||
      conversation.claudeSubmission
    )
      throw new Error(
        "Claude Code must be idle to apply its permission setting. The message was not sent.",
      );
    this.claudePermissionChanges.add(id);
    const apply = async () => {
      const adapter = await this.loadController(
        conversation,
        wantsBypass ? "bypassPermissions" : "default",
      );
      if (!(adapter instanceof ClaudeAdapter))
        throw new Error("Claude Code controller is unavailable");
      if (wantsBypass) {
        try {
          await adapter.enablePermissionBypass();
        } catch {
          await this.loadController(conversation, "default");
          throw new Error(
            "Claude Code did not allow Bypass confirmations. The message was not sent.",
          );
        }
      }
      return adapter;
    };
    const replacement = apply();
    this.controllerInitializations.set(id, replacement);
    try {
      return await replacement;
    } finally {
      if (this.controllerInitializations.get(id) === replacement)
        this.controllerInitializations.delete(id);
      this.claudePermissionChanges.delete(id);
    }
  }

  validateImages(
    value: unknown,
  ): import("../providers/types").ImageAttachment[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 8)
      throw new Error("At most 8 images may be attached");
    let bytes = 0;
    const references = new Set<number>();
    return value.map((item, index) => {
      const image = object(item);
      if (
        !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
          String(image.mimeType),
        ) ||
        typeof image.data !== "string" ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
      )
        throw new Error("Invalid image attachment");
      const reference = image.reference ?? index + 1;
      if (
        !Number.isSafeInteger(reference) ||
        Number(reference) <= 0 ||
        references.has(Number(reference))
      )
        throw new Error("Image references must be distinct positive integers");
      references.add(Number(reference));
      bytes += Buffer.byteLength(image.data, "base64");
      if (bytes > 20 * 1024 * 1024) throw new Error("Attachments exceed 20 MB");
      return {
        mimeType:
          image.mimeType as import("../providers/types").ImageAttachment["mimeType"],
        data: image.data,
        ...(Number.isSafeInteger(image.reference) && Number(image.reference) > 0
          ? { reference: Number(image.reference) }
          : {}),
        ...(typeof image.name === "string"
          ? { name: image.name.slice(0, 255) }
          : {}),
      };
    });
  }

  private validateSkills(
    value: unknown,
  ): Array<{ name: string; path: string }> {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 32)
      throw new Error("skills must be an array of at most 32 references");
    return value.map((entry: unknown) => {
      if (!entry || typeof entry !== "object")
        throw new Error("Invalid skill reference");
      const skill = entry as Record<string, unknown>;
      if (
        typeof skill.name !== "string" ||
        !skill.name ||
        skill.name.length > 256 ||
        typeof skill.path !== "string" ||
        !skill.path ||
        skill.path.length > 8192
      )
        throw new Error("A skill reference requires its native name and path");
      return { name: skill.name, path: skill.path };
    });
  }

  // Only edits paired with this submission may replace the cleared draft.
  // If the process exits first the saved pair uses normal conflict recovery.
  private followingDrafts = new WeakMap<object, string>();
  private clearSubmittedDraft(
    conversation: ConversationState,
    text: string,
    images: import("../providers/types").ImageAttachment[],
    writer?: string,
    expectedVersion?: string,
  ): void {
    const workspace = this.store.workspace(conversation.workspaceId);
    const draft = workspace.chatDrafts?.[conversation.paneId];
    const attachments = draft?.images ?? [];
    if (
      (!draft?.localDraft ||
        (writer &&
          expectedVersion &&
          this.followingDrafts.get(draft.localDraft) === writer)) &&
      (expectedVersion === undefined ||
        (draft?.version ?? "") === expectedVersion) &&
      draft?.text === text &&
      attachments.length === images.length &&
      attachments.every(
        (image, i) =>
          image.data === images[i].data &&
          image.mimeType === images[i].mimeType &&
          image.reference === images[i].reference,
      )
    ) {
      // Keep one version transition so the writer can rebase an autosave
      // that was already in flight when its submitted message was cleared.
      workspace.chatDrafts![conversation.paneId] = {
        text: "",
        ...draft.localDraft,
        version: randomUUID(),
        writer:
          typeof writer === "string" && writer.length <= 64
            ? writer
            : draft.writer,
        clearedFromVersion: draft.version ?? "",
      };
    }
  }

  private async recoverClaudeSubmission(conversation: ConversationState) {
    const pending = conversation.claudeSubmission;
    if (!pending) return;
    let saved: boolean | undefined;
    const probe = async () => {
      const history = await readClaudeSession(
        conversation.cwd,
        conversation.nativeId,
      );
      if (!history?.messages.length)
        return object(conversation.metadata).unrecorded === true
          ? false
          : undefined;
      return history.messages.some(
        (row) =>
          row.type === "user" &&
          row.session_id === conversation.nativeId &&
          row.uuid === pending.messageId,
      );
    };
    try {
      saved = await probe();
      if (saved !== true && this.controllers.has(conversation.id)) {
        // A failed response can precede the native transcript flush.
        await this.disposeController(conversation.id);
        saved = await probe();
      }
    } catch {
      // A read or native release failure cannot establish that the prompt was never saved.
      saved = undefined;
    }
    if (saved === undefined)
      throw new Error(
        "Claude Code delivery could not be verified. Check the native session before sending again.",
      );
    const messageId = `claude/live/${conversation.nativeId}/${pending.messageId}`;
    return this.store.changeConversation(conversation, () => {
      this.assertCurrent(conversation);
      if (conversation.claudeSubmission !== pending)
        throw new Error("The Claude Code submission changed");
      const prompt = conversation.messages.find(({ id }) => id === messageId);
      const workspace = this.store.workspace(conversation.workspaceId);
      const draft = workspace.chatDrafts?.[conversation.paneId];
      if (saved) {
        if (prompt && pending.draftVersion !== undefined)
          this.clearSubmittedDraft(
            conversation,
            prompt.text,
            prompt.images ?? [],
            undefined,
            pending.draftVersion,
          );
        conversation.metadata = {
          ...object(conversation.metadata),
          unrecorded: false,
        };
      } else {
        if (
          prompt &&
          pending.draftVersion !== undefined &&
          draft?.clearedFromVersion === pending.draftVersion &&
          draft.text === "" &&
          !draft.images?.length &&
          !draft.localDraft
        ) {
          // Recovery is an owner update, not an echo of the composer's save.
          workspace.chatDrafts![conversation.paneId] = {
            text: prompt.text,
            ...(prompt.images?.length ? { images: prompt.images } : {}),
            version: randomUUID(),
          };
        }
        conversation.messages = conversation.messages.filter(
          ({ id }) => id !== messageId,
        );
      }
      delete conversation.claudeSubmission;
      return { saved, prompt };
    });
  }

  private async recoverIdleClaudeSubmission(conversation: ConversationState) {
    if (!conversation.claudeSubmission || this.isActive(conversation.id))
      return;
    this.claudeAdmissions.add(conversation.id);
    try {
      return await this.recoverClaudeSubmission(conversation);
    } finally {
      this.claudeAdmissions.delete(conversation.id);
      this.scheduleQueue(conversation.id);
    }
  }

  async sendConversation(
    request: OperationRequest,
    fromQueue = false,
    source: boolean | "local-desktop-socket" = false,
    questionId?: string,
    answerReceipt?: (received: boolean) => void,
    expectedNativeId?: string,
  ): Promise<{ id: string; status: string; messageId?: string }> {
    const trustedUi = source === true;
    const conversation = this.store.conversation(requiredString(request, "id"));
    this.assertCanSend(conversation);
    this.assertStableClaudePermissions(conversation.id);
    if (conversation.transfer)
      throw new Error("Resolve the pending move to Linux first");
    if (trustedUi && typeof request.expectedImageDraftVersion === "string") {
      const draft = this.store.workspace(conversation.workspaceId).chatDrafts?.[
        conversation.paneId
      ];
      if ((draft?.version ?? "") !== request.expectedImageDraftVersion)
        throw new Error(
          "The draft changed while saving the image. Your message was not sent.",
        );
    }
    if (
      trustedUi &&
      request.expectedClaudePermissionMode !== undefined &&
      request.expectedClaudePermissionMode !==
        (this.claudePermissionMode(conversation.id) ?? null)
    )
      throw new Error(
        "Permissions changed while saving the image. Your message was not sent.",
      );
    const awaitNativeReceipt =
      conversation.provider === "claude" && !fromQueue && !questionId;
    const submittedDraftVersion =
      !fromQueue && !questionId && typeof request.draftVersion === "string"
        ? request.draftVersion
        : undefined;
    const text = typeof request.text === "string" ? request.text : "";
    if (parseProviderCommand(text, conversation.provider))
      throw new Error(
        "Session commands are not prompts. Use conversation.native-inspect with a section, or open the desktop command menu.",
      );
    if (text.length > maximumMessageLength)
      throw new Error("Message is too long");
    const images = this.validateImages(request.images);
    const skills = this.validateSkills(request.skills);
    if (!text.trim() && !images.length)
      throw new Error("Message must not be blank");
    if (conversation.handoffTerminalId)
      throw new Error("Return to chat before sending a message");
    if (this.claudeAdmissions.has(conversation.id))
      throw new Error(
        "Wait while Cod verifies the last Claude Code submission.",
      );
    const recovered = conversation.claudeSubmission
      ? await this.recoverIdleClaudeSubmission(conversation)
      : undefined;
    if (
      recovered?.saved &&
      recovered.prompt?.text === text &&
      (recovered.prompt.images ?? []).length === images.length &&
      (recovered.prompt.images ?? []).every(
        (image, index) =>
          image.data === images[index]?.data &&
          image.mimeType === images[index]?.mimeType &&
          image.reference === images[index]?.reference,
      )
    )
      throw new Error("Claude Code already saved that prompt.");
    this.assertStableClaudePermissions(conversation.id);
    const directCodexSend = trustedUi && conversation.provider === "codex";
    const showPendingPost =
      trustedUi &&
      !fromQueue &&
      !questionId &&
      process.env.COD_TEST_MESSENGER_POSTS === "1";
    if (
      !fromQueue &&
      (directCodexSend || conversation.provider === "claude") &&
      conversation.queuedMessages?.some(
        (item) =>
          item.steering &&
          item.text === text &&
          (item.images ?? []).length === images.length &&
          (item.images ?? []).every(
            (image, index) =>
              image.data === images[index]?.data &&
              image.mimeType === images[index]?.mimeType &&
              image.reference === images[index]?.reference,
          ),
      )
    )
      throw new Error(
        conversation.provider === "claude"
          ? "This follow-up is already pending. Cod is checking its delivery."
          : "Check the pending follow-up before sending it again",
      );
    if (directCodexSend && !fromQueue) {
      const adapter = this.controllers.get(conversation.id);
      const nativeTurnId = adapter?.activeTurnIdentity();
      const localTurnId = this.currentTurn(conversation);
      if (
        request.expectedTurn === null
          ? this.isActive(conversation.id)
          : request.expectedTurn !== undefined &&
            request.expectedTurn !== localTurnId &&
            // Approval can advance the active turn while the composer saves.
            // A follow-up still behind the same post belongs in that queue.
            !(
              typeof request.queuedAfter === "string" &&
              conversation.queuedMessages?.some(
                (item) => item.id === request.queuedAfter,
              )
            )
      )
        throw new Error(
          request.expectedTurn === null
            ? "A new turn started while saving the image. Your message was not sent."
            : "The selected turn has ended. Your message was not sent.",
        );
      if (
        localTurnId &&
        adapter &&
        nativeTurnId &&
        !this.needsManagedOwner(adapter) &&
        (questionId || !conversation.queuedMessages?.length)
      ) {
        const steered = await this.steerConversation(
          conversation,
          adapter,
          localTurnId,
          nativeTurnId,
          { id: randomUUID(), text, images, skills, status: "sending" },
          request.writer as string | undefined,
          questionId,
          submittedDraftVersion,
          showPendingPost,
        );
        if (steered) return steered;
      }
    }
    if (
      !fromQueue &&
      (this.isActive(conversation.id) ||
        conversation.queuedMessages?.length ||
        (conversation.provider === "claude" &&
          conversation.pendingPermissions.length))
    ) {
      if (request.requireIdle === true)
        throw new Error(
          `Wait for the active or queued ${providerLabels[conversation.provider]} work before sending`,
        );
      const messageId = randomUUID();
      const changeQueue =
        trustedUi &&
        this.runtime === "desktop" &&
        this.isActive(conversation.id) &&
        submittedDraftVersion !== undefined &&
        !images.length &&
        !skills.length
          ? this.store.changeConversationAndDraft.bind(this.store)
          : this.store.changeConversation.bind(this.store);
      await changeQueue(conversation, () => {
        if (this.store.closing) throw new Error("Cod is shutting down");
        this.assertCurrent(conversation);
        this.assertStableClaudePermissions(conversation.id);
        if ((conversation.queuedMessages?.length ?? 0) >= 100)
          throw new Error("Message queue is full");

        const controller = this.controllers.get(conversation.id);
        const foreground = this.currentTurn(conversation) !== undefined;
        const ownerStatus = this.messengerToolStatus(conversation);
        const readyOwner = ownerStatus === "ready";
        const unassessedNativeOwner =
          controller instanceof NativeAdapter &&
          controller.nativeId === conversation.nativeId &&
          ownerStatus === undefined;
        const activeManagedPost =
          readyOwner &&
          (conversation.provider === "claude"
            ? foreground || conversation.pendingPermissions.length > 0
            : foreground &&
              controller instanceof NativeAdapter &&
              controller.unsupportedSteeringTurnIdentity() !== undefined);
        const pausedVisibleBacklog =
          conversation.queuePaused &&
          conversation.queuedMessages?.some(
            ({ id, pageId, post, presentPost }) =>
              !pageId && presentPost && post?.id === id,
          );
        // Reopening a paused direct session may load Codex options before
        // checking Messenger readiness. Keep its saved posts visible while the
        // existing dispatch path checks the owner again before sending.
        const pausedManagedPost =
          pausedVisibleBacklog &&
          (conversation.provider === "codex" ||
            conversation.provider === "claude") &&
          !conversation.handoffTerminalId &&
          !conversation.transfer &&
          !conversation.detachedOwner &&
          !(controller instanceof DetachedProviderAdapter) &&
          (!controller || readyOwner || unassessedNativeOwner) &&
          conversation.turns?.some(({ messengerOutput }) => messengerOutput);
        // A connected detached Codex owner can defer an app-accepted post
        // without using the Messenger integration. Native dispatch still runs
        // through the existing queue and owner readiness checks.
        const detachedCodexPost =
          this.ownsDetachedCodex(conversation, controller) &&
          (foreground || pausedVisibleBacklog);
        const orderedCodexPost =
          directCodexSend &&
          !!conversation.queuedMessages?.length &&
          controller?.nativeId === conversation.nativeId &&
          (readyOwner || this.ownsDetachedCodex(conversation, controller));
        const presentAcceptedPost =
          trustedUi &&
          !questionId &&
          this.runtime !== undefined &&
          (activeManagedPost ||
            pausedManagedPost ||
            detachedCodexPost ||
            orderedCodexPost);
        const message: QueuedMessage = {
          id: messageId,
          text,
          ...((showPendingPost || presentAcceptedPost) && {
            post: this.createPost(conversation, messageId),
          }),
          ...(presentAcceptedPost && { presentPost: true }),
          ...(images.length ? { images } : {}),
          ...(skills.length ? { skills } : {}),
          status: "queued",
        };
        this.store.appendQueuedMessage(conversation, message);
        if (
          directCodexSend &&
          !questionId &&
          conversation.queueStopped &&
          hasOnlyCodexPosts(conversation)
        ) {
          delete conversation.queueStopped;
          conversation.queuePaused = false;
        }
        this.clearSubmittedDraft(
          conversation,
          text,
          images,
          request.writer as string | undefined,
          submittedDraftVersion,
        );
      });
      this.scheduleQueue(conversation.id);
      return { id: conversation.id, status: "queued", messageId };
    }
    if (this.isActive(conversation.id)) throw new Error("Conversation is busy");
    if (!fromQueue) {
      conversation.queuePaused = false;
      if (!questionId) delete conversation.queueStopped;
    }
    this.activeTurns.add(conversation.id);
    try {
      // Capture the submitted version after pending composer writes and before native startup.
      const draftVersion = !fromQueue
        ? await this.store.serialize(
            () =>
              submittedDraftVersion ??
              (awaitNativeReceipt
                ? (this.store.workspace(conversation.workspaceId).chatDrafts?.[
                    conversation.paneId
                  ]?.version ?? "")
                : undefined),
          )
        : undefined;
      const adapter = await this.ensureReady(
        conversation,
        (trustedUi || source === "local-desktop-socket") &&
          !fromQueue &&
          !questionId,
      );
      if (adapter instanceof ClaudeAdapter)
        await adapter.prepareGatewayFirstTurn();
      await adapter.resolveSkills(text, skills);
      this.assertCurrent(conversation);
      const assertAnswerThread = () => {
        if (expectedNativeId === undefined) return;
        this.assertReservedDispatch(conversation, adapter);
        if (
          conversation.nativeId !== expectedNativeId ||
          adapter.nativeId !== expectedNativeId ||
          adapter.activeTurnIdentity() ||
          conversation.handoffTerminalId ||
          conversation.transfer
        )
          throw new Error("The agent chat changed. Your answer was not sent.");
      };
      assertAnswerThread();
      if (fromQueue && conversation.pendingPermissions.length)
        throw queuedApprovalPending;
      if (this.externalTurns.has(conversation.id))
        throw new Error("A turn is already active for this conversation");
      delete conversation.initialSelection;
      const userMessageId = randomUUID();
      const canIdentifyCodexInput =
        conversation.provider === "codex" &&
        !(adapter instanceof DetachedProviderAdapter);
      const detachedCodexOwner =
        conversation.provider === "codex" &&
        adapter instanceof DetachedProviderAdapter;
      const managedDetached =
        detachedCodexOwner && adapter.messengerToolStatus === "ready";
      // A settled post may affect replay order only when the conversation owner
      // can identify its native input independently of the prompt text.
      const assignPost =
        !questionId &&
        (showPendingPost ||
          canIdentifyCodexInput ||
          managedDetached ||
          conversation.provider === "claude");
      const queued = fromQueue
        ? conversation.queuedMessages?.find(
            ({ id }) => id === request.queuedMessageId,
          )
        : undefined;
      const post = fromQueue
        ? queued?.post
        : assignPost
          ? this.createPost(conversation, userMessageId)
          : undefined;
      const turnId = this.beginTurn(
        conversation,
        userMessageId,
        adapter.messengerToolStatus === "ready",
      );
      const userMessage: ConversationMessage = {
        id:
          conversation.provider === "claude"
            ? `claude/live/${conversation.nativeId}/${userMessageId}`
            : userMessageId,
        turnId,
        role: "user",
        text,
        ...(images.length ? { images } : {}),
        ...(post && { post }),
        order: post?.order ?? this.nextOrder(conversation),
      };
      conversation.messages.push(userMessage);
      const queuedCodexOwner =
        adapter instanceof NativeAdapter &&
        adapter.supportsQueuedReceiptReadback()
          ? adapter
          : undefined;
      const queuedCodexSubmission =
        queued && !queued.pageId && queuedCodexOwner;
      const previousSubmission = queued?.codexSubmission;
      if (queuedCodexSubmission) {
        queued.codexSubmission = {
          workspaceId: conversation.workspaceId,
          nativeId: conversation.nativeId,
          localMessageId: userMessage.id,
        };
        this.codexSubmissionOwners.set(queued, queuedCodexSubmission);
      }
      if (managedDetached)
        await this.checkpointDetachedInput(
          conversation,
          adapter,
          turnId,
          userMessage.id,
        );
      conversation.error = undefined;
      conversation.acknowledgedCompletionRevision =
        conversation.completionRevision ?? 0;
      const clearDraft = () =>
        this.clearSubmittedDraft(
          conversation,
          text,
          images,
          request.writer as string | undefined,
          draftVersion,
        );
      if (awaitNativeReceipt) {
        this.claudeAdmissions.add(conversation.id);
        conversation.claudeSubmission = {
          messageId: userMessageId,
          draftVersion,
        };
        const drafts = this.store.workspace(
          conversation.workspaceId,
        ).chatDrafts;
        const paneId = conversation.paneId;
        const previousDraft = drafts?.[paneId];
        // Publish the post and its versioned draft clear together. The same
        // durable submission record can restore this draft if Claude never saves it.
        if (
          submittedDraftVersion !== undefined &&
          typeof request.writer === "string"
        )
          clearDraft();
        const clearedDraft = drafts?.[paneId];
        try {
          await this.store.serialize(() => this.store.persist());
        } catch (error) {
          if (previousDraft && drafts?.[paneId] === clearedDraft)
            drafts[paneId] = previousDraft;
          delete conversation.claudeSubmission;
          conversation.messages = conversation.messages.filter(
            (message) => message !== userMessage,
          );
          conversation.turns = conversation.turns?.filter(
            (turn) => turn.id !== turnId,
          );
          this.turnClocks.delete(conversation.id);
          this.store.notify();
          throw error;
        }
        this.assertCurrent(conversation);
        this.store.notify();
      } else if (queuedCodexSubmission) {
        try {
          await this.store.serialize(() => this.store.persist());
          this.assertCurrent(conversation);
          if (
            this.controllers.get(conversation.id) !== adapter ||
            conversation.handoffTerminalId ||
            conversation.transfer ||
            !conversation.queuedMessages?.includes(queued)
          )
            throw new Error("The queued message owner changed before sending");
        } catch (error) {
          queued.codexSubmission = previousSubmission;
          this.codexSubmissionOwners.delete(queued);
          conversation.messages = conversation.messages.filter(
            (item) => item !== userMessage,
          );
          conversation.turns = conversation.turns?.filter(
            (turn) => turn.id !== turnId,
          );
          if (this.turnClocks.get(conversation.id)?.id === turnId)
            this.turnClocks.delete(conversation.id);
          this.store.notify();
          throw error;
        }
        this.store.notify();
      } else {
        if (!fromQueue && !questionId) clearDraft();
        this.store.notify();
        if (!managedDetached && (showPendingPost || (fromQueue && post))) {
          await this.store.serialize(() => this.store.persist());
          this.assertCurrent(conversation);
        } else {
          this.store.schedulePersist();
        }
      }
      let confirm: (() => void) | undefined;
      let nativeAccepted = false;
      const accepted = awaitNativeReceipt
        ? new Promise<void>((resolve) => {
            confirm = resolve;
          })
        : undefined;
      const detachedSubmission =
        detachedCodexOwner &&
        (!questionId || this.detachedMessengerEnabled(conversation, turnId));
      const identifyCodexPost =
        (!!post || queuedCodexSubmission) && canIdentifyCodexInput;
      try {
        assertAnswerThread();
      } catch (error) {
        this.discardUnsentInput(conversation, turnId, userMessage.id);
        throw error;
      }
      const turn = adapter.send(
        text,
        images,
        skills,
        conversation.provider === "claude" ||
          detachedSubmission ||
          identifyCodexPost
          ? {
              id: userMessageId,
              ...(queuedCodexSubmission && { clientUserMessageId: queued.id }),
              ...(detachedSubmission && { turnId }),
              ...(identifyCodexPost && {
                identifyInput: (nativeTurnId: string, nativeItemId: string) => {
                  if (
                    !this.isCurrent(conversation) ||
                    this.controllers.get(conversation.id) !== adapter ||
                    !conversation.messages.includes(userMessage)
                  )
                    return;
                  userMessage.nativeMessageId = `codex/${conversation.nativeId}/${nativeTurnId}/${nativeItemId}`;
                  const pending = queued?.codexSubmission;
                  if (pending?.localMessageId === userMessage.id)
                    pending.nativeMessageId = userMessage.nativeMessageId;
                  if (queued) this.settleCodexPost(conversation, userMessage);
                  this.store.scheduleConversationCheckpoint(conversation.id);
                },
              }),
              accepted: () => {
                if (identifyCodexPost) return;
                nativeAccepted = true;
                confirm?.();
                this.scheduleQueue(conversation.id);
              },
            }
          : undefined,
      );
      void turn.then(
        (outcome) => {
          if (this.store.closing) return;

          answerReceipt?.(
            conversation.provider === "claude"
              ? nativeAccepted
              : outcome.status === "completed",
          );
          if (
            outcome.status === "completed" &&
            nativeAccepted &&
            conversation.claudeSubmission?.messageId === userMessageId
          ) {
            clearDraft();
            delete conversation.claudeSubmission;
          }
          if (this.turnClocks.get(conversation.id)?.id === turnId) {
            this.finishTurn(conversation, outcome.status);
            this.activeTurns.delete(conversation.id);
          }
          if (questionId && outcome.status === "completed")
            this.releaseQuestionAnswer(conversation, questionId);
          if (
            outcome.status === "cancelled" &&
            !hasOnlyCodexPosts(conversation)
          )
            conversation.queuePaused = true;
          this.finishQueued(
            conversation,
            fromQueue ? request : { op: "" },
            fromQueue && conversation.provider === "claude" && !nativeAccepted,
            outcome.status === "completed" &&
              (conversation.provider !== "claude" || nativeAccepted),
          );
          this.store.schedulePersist(true);
        },
        (error) => {
          if (this.store.closing) return;

          answerReceipt?.(nativeAccepted);
          if (this.turnClocks.get(conversation.id)?.id !== turnId) return;
          this.finishTurn(conversation, "failed");
          this.activeTurns.delete(conversation.id);
          this.finishQueued(
            conversation,
            fromQueue ? request : { op: "" },
            true,
          );
          conversation.status = "failed";
          conversation.error =
            error instanceof Error ? error.message : String(error);
          if (
            !conversation.messages.some(
              (message) =>
                message.origin === "application" &&
                message.text === `Provider failed: ${conversation.error}`,
            )
          ) {
            this.addApplicationMessage(
              conversation,
              `Provider failed: ${conversation.error}`,
            );
          }
          this.store.notify();
          this.store.schedulePersist(true);
          if (queuedCodexSubmission)
            void this.ensureController(conversation).catch(() => undefined);
        },
      );
      if (accepted) {
        const received = await Promise.race([
          accepted.then(() => true),
          turn.then(
            () => false,
            () => false,
          ),
        ]);
        if (!received) {
          if (!(await this.recoverClaudeSubmission(conversation))?.saved)
            throw new Error(
              "Claude Code did not save this prompt. The draft is ready to retry.",
            );
        }
        this.assertCurrent(conversation);
        clearDraft();
        this.store.notify();
        this.store.schedulePersist(true);
      }
      return {
        id: conversation.id,
        status: conversation.status,
        ...(trustedUi &&
          submittedDraftVersion && { messageId: userMessage.id }),
      };
    } catch (error) {
      this.release(conversation.id);
      throw error;
    } finally {
      if (this.claudeAdmissions.delete(conversation.id))
        this.scheduleQueue(conversation.id);
    }
  }

  private clearSteeredDraft(
    conversation: ConversationState,
    message: QueuedMessage,
    writer?: string,
  ): void {
    const version = message.steering?.draftVersion;
    if (!version) return;
    this.clearSubmittedDraft(
      conversation,
      message.text,
      message.images ?? [],
      writer,
      version,
    );
  }

  private async steerConversation(
    conversation: ConversationState,
    adapter: ProviderAdapter,
    localTurnId: string,
    nativeTurnId: string,
    message: QueuedMessage,
    writer?: string,
    questionId?: string,
    submittedDraftVersion?: string,
    showPendingPost = false,
  ) {
    const isSameTurnOwner = () =>
      this.currentTurn(conversation) === localTurnId &&
      this.controllers.get(conversation.id) === adapter;
    const isTargetActive = () =>
      isSameTurnOwner() && adapter.activeTurnIdentity() === nativeTurnId;
    if (this.steering.has(conversation.id)) {
      if (!questionId) return;
      throw new Error("A follow-up is being prepared for the current turn");
    }

    this.steering.add(conversation.id);
    try {
      const reserved = await this.store.changeConversation(conversation, () => {
        this.assertCurrent(conversation);
        if (this.store.closing || !isTargetActive())
          throw new Error(
            "The selected turn has ended. Your message was not sent.",
          );
        const queue = conversation.queuedMessages ?? [];
        if (!questionId && queue.length) return false;
        if (queue.length >= 100) throw new Error("Message queue is full");
        message.steering = {
          nativeTurnId,
          localTurnId,
          draftVersion: questionId
            ? undefined
            : (submittedDraftVersion ??
              this.store.workspace(conversation.workspaceId).chatDrafts?.[
                conversation.paneId
              ]?.version),
          ...(submittedDraftVersion !== undefined &&
            !questionId &&
            !(adapter instanceof DetachedProviderAdapter) &&
            adapter.nativeId === conversation.nativeId && {
              receiptOwner: {
                workspaceId: conversation.workspaceId,
                nativeId: conversation.nativeId,
              },
            }),
        };

        // A detached Codex steer reports admission before its native echo,
        // just like a direct steer. Keep the post identity on the accepted
        // input without assigning the detached owner a direct receipt lookup.
        const presentAfterAdmission =
          !showPendingPost &&
          (!!message.steering.receiptOwner ||
            (!questionId &&
              submittedDraftVersion !== undefined &&
              this.ownsDetachedCodex(conversation, adapter) &&
              adapter.managedMessaging));
        if (showPendingPost || presentAfterAdmission)
          message.post = this.createPost(conversation, message.id);
        if (presentAfterAdmission) message.presentPost = false;
        this.store.appendQueuedMessage(conversation, message);
        return true;
      });
      if (!reserved) return;
      let status;
      try {
        if (!isTargetActive())
          throw new Error(
            "The selected turn has ended. Your message was not sent.",
          );
        status = await adapter.steer(message, nativeTurnId, message.id);
      } finally {
        if (!status)
          await this.store.changeConversation(conversation, () => {
            this.assertCurrent(conversation);
            conversation.queuedMessages = conversation.queuedMessages!.filter(
              (item) => item.id !== message.id,
            );
          });
      }
      if (status === "unsupported") {
        // Method Not Found proves that native input was never admitted.
        const parked = await this.store.changeConversation(conversation, () => {
          this.assertCurrent(conversation);
          const owner = message.steering?.receiptOwner;
          const lastTurn = conversation.turns?.at(-1);
          // Method Not Found proves non-admission even if its response lands
          // after this same owned turn settled.
          const sameSettledTurn =
            this.controllers.get(conversation.id) === adapter &&
            lastTurn?.id === localTurnId &&
            !!lastTurn.finishedAt &&
            !this.isActive(conversation.id) &&
            !conversation.handoffTerminalId &&
            !conversation.transfer &&
            !conversation.detachedOwner;
          const managedPost =
            this.runtime !== undefined &&
            adapter.messengerToolStatus === "ready" &&
            message.presentPost === false &&
            message.post?.id === message.id &&
            owner?.workspaceId === conversation.workspaceId &&
            owner.nativeId === conversation.nativeId &&
            adapter.nativeId === conversation.nativeId &&
            adapter instanceof NativeAdapter &&
            ((isSameTurnOwner() &&
              adapter.unsupportedSteeringTurnIdentity() === nativeTurnId) ||
              sameSettledTurn);
          if (!showPendingPost && !managedPost) {
            conversation.queuedMessages = conversation.queuedMessages!.filter(
              (item) => item !== message,
            );
            return;
          }
          if (!conversation.queuedMessages?.includes(message))
            throw new Error("The pending post changed");
          this.clearSteeredDraft(conversation, message, writer);
          this.store.edit(message, () => {
            delete message.steering;
            message.status = "queued";
            if (managedPost) message.presentPost = true;
            if (
              showPendingPost &&
              !(adapter instanceof DetachedProviderAdapter) &&
              !conversation.pendingPermissions.length
            )
              message.resumeAfterReconnect = {
                workspaceId: conversation.workspaceId,
                nativeId: conversation.nativeId,
              };
          });
          return {
            id: conversation.id,
            status: "queued",
            messageId: message.id,
          };
        });
        if (parked) return parked;
        if (this.currentTurn(conversation) !== localTurnId)
          throw new Error(
            "The selected turn has ended. Your message was not sent.",
          );
        return;
      }
      await this.store.change(() => {
        this.assertCurrent(conversation);
        const current = conversation.queuedMessages?.find(
          (item) => item.id === message.id,
        );
        if (current)
          this.store.edit(current, () => {
            if (current.presentPost === false) current.presentPost = true;
            if (status === "uncertain" || !isTargetActive())
              current.status = "uncertain";
          });
        this.clearSteeredDraft(conversation, message, writer);
      });
      return { id: conversation.id, status, messageId: message.id };
    } finally {
      this.steering.delete(conversation.id);
      this.scheduleCodexReceiptReadback(conversation, adapter);
      this.scheduleQueue(conversation.id);
    }
  }

  private recordSteeredItem(
    conversation: ConversationState,
    message: QueuedMessage,
    itemId: string,
  ): void {
    const steering = message.steering!;
    const claude = conversation.provider === "claude";
    const id = claude
      ? `claude/live/${conversation.nativeId}/${itemId}`
      : `codex/${conversation.nativeId}/${steering.nativeTurnId}/${itemId}`;
    const existing = conversation.messages.find((item) => item.id === id);
    const turnId = claude
      ? (this.currentTurn(conversation) ?? steering.localTurnId)
      : steering.localTurnId;
    const turn = conversation.turns?.find((item) => item.id === turnId);
    if (turn && !turn.finishedAt) turn.acceptedInputId = message.id;
    if (existing) {
      existing.text = message.text;
      existing.images = message.images;
      if (message.post) {
        existing.post = message.post;
        existing.order = message.post.order;
      }
    } else {
      conversation.messages.push({
        id,
        turnId,
        role: "user",
        order: message.post?.order ?? this.nextOrder(conversation),
        ...(message.post && { post: message.post }),
        text: message.text,
        ...(message.images?.length ? { images: message.images } : {}),
      });
    }
    conversation.queuedMessages = conversation.queuedMessages!.filter(
      (item) => item.id !== message.id,
    );
    this.confirmQuestionAnswers(conversation, message.text);
  }

  private bindCodexPendingPosts(
    conversation: ConversationState,
    staged: StagedHistory,
  ): void {
    const identities = staged.codexUserIdentities;
    if (!identities) return;
    for (const queued of conversation.queuedMessages ?? []) {
      const submission = queued.codexSubmission;
      if (
        submission?.workspaceId === conversation.workspaceId &&
        submission.nativeId === conversation.nativeId &&
        queued.status === "uncertain" &&
        !queued.steering
      ) {
        const matches = conversation.messages.filter(
          (message) => identities.get(message.id)?.clientId === queued.id,
        );
        if (matches.length === 1)
          this.settleQueuedCodexReceipt(
            conversation,
            queued,
            submission,
            matches[0]!.id,
          );
        continue;
      }
      const steering = queued.steering;
      if (
        queued.presentPost === undefined ||
        !queued.post ||
        steering?.receiptOwner?.workspaceId !== conversation.workspaceId ||
        steering.receiptOwner.nativeId !== conversation.nativeId
      )
        continue;
      const matches = conversation.messages.filter((message) => {
        const identity = identities.get(message.id);
        return (
          identity?.turnId === steering.nativeTurnId &&
          identity.clientId === queued.id
        );
      });
      if (matches.length !== 1) continue;
      // Reuse the displayed post without settling its transport receipt.
      matches[0]!.post = queued.post;
      matches[0]!.order = queued.post.order;
      matches[0]!.images = queued.images;
      matches[0]!.text = queued.text;
    }
  }

  private releaseQuestionAnswer(conversation: ConversationState, id: string) {
    const remaining = conversation.reservedQuestionAnswers?.filter(
      (item) => item !== id,
    );
    if (remaining?.length) conversation.reservedQuestionAnswers = remaining;
    else delete conversation.reservedQuestionAnswers;
  }

  private confirmQuestionAnswers(
    conversation: ConversationState,
    text: string,
  ) {
    if (!conversation.reservedQuestionAnswers?.length) return;
    for (const { questionItemId } of questionAnswers(text))
      this.releaseQuestionAnswer(conversation, questionItemId);
  }

  private async answerQuestion(request: OperationRequest) {
    const conversation = this.store.conversation(requiredString(request, "id"));
    const id = requiredString(request, "questionId");
    const answer = requiredString(request, "answer").trim();
    if (!answer || answer.length > 16_384)
      throw new Error("Enter an answer of at most 16,384 characters");
    if (
      conversation.provider !== "codex" ||
      conversation.handoffTerminalId ||
      conversation.transfer
    )
      throw new Error("Answer from a connected Codex chat");
    await this.ensureController(conversation);
    const { text, expectedTurn } = await this.store.changeConversation(
      conversation,
      () => {
        this.assertCurrent(conversation);
        if (this.store.closing) throw new Error("Cod is shutting down");
        if (conversation.handoffTerminalId || conversation.transfer)
          throw new Error("Answer from a connected Codex chat");
        const history = questionHistory(conversation);
        for (const replied of history.acknowledged.keys())
          this.releaseQuestionAnswer(conversation, replied);
        const question = conversation.messages
          .filter((message) => message.order > history.latestPrompt)
          .flatMap((message) => message.questions ?? [])
          .find((question) => question.id === id);
        if (!question) throw new Error("This question is no longer pending");
        if (
          conversation.reservedQuestionAnswers?.includes(id) ||
          history.wasAnswered(question)
        )
          throw new Error(
            "An answer was already submitted. Check the conversation before answering again.",
          );
        if ((conversation.reservedQuestionAnswers?.length ?? 0) >= 100)
          throw new Error("Too many unconfirmed answers");
        conversation.reservedQuestionAnswers = [
          ...(conversation.reservedQuestionAnswers ?? []),
          id,
        ];
        return {
          text: encodeQuestionAnswer(question, answer),
          expectedTurn: this.currentTurn(conversation),
        };
      },
    );
    try {
      if (expectedTurn !== this.currentTurn(conversation))
        throw new Error(
          "The selected turn has changed. Your answer was not sent.",
        );
      return await this.sendConversation(
        {
          op: "conversation.send",
          id: conversation.id,
          text,
          expectedTurn,
          requireIdle: true,
        },
        false,
        true,
        id,
      );
    } catch (error) {
      await this.store.changeConversation(conversation, () => {
        this.assertCurrent(conversation);
        const hasAdmissionRecord =
          conversation.messages.some(
            (message) => message.role === "user" && message.text === text,
          ) ||
          conversation.queuedMessages?.some((message) => message.text === text);
        if (!hasAdmissionRecord) this.releaseQuestionAnswer(conversation, id);
      });
      throw error;
    }
  }

  private async answerMessenger(request: OperationRequest) {
    const conversation = this.store.conversation(requiredString(request, "id"));
    if (conversation.handoffTerminalId || conversation.transfer)
      throw new Error("Return to the agent chat before answering");
    const id = requiredString(request, "messageId");
    const message = conversation.messengerMessages?.find(
      (item) => item.id === id,
    );
    if (
      message?.detachedOwnerGeneration &&
      !this.detachedMessengerEnabled(conversation, message.turnId)
    )
      throw new Error("The originating detached agent is unavailable");
    const ended = message && codexMessengerQuestionEnded(conversation, message);
    if (
      message &&
      (ended ||
        (message.detachedOwnerGeneration && !message.detachedOwnerUnavailable))
    ) {
      if (message.nativeId !== conversation.nativeId)
        throw new Error("The originating detached agent is unavailable");
      const { saved, newlyRecorded } = await this.messenger.ledger.answer(
        conversation.id,
        id,
        request.answer,
      );
      if (codexMessengerQuestionEnded(conversation, message)) {
        if (!newlyRecorded && request.sendSaved !== true) return saved;
        return this.sendRecordedMessengerAnswer(
          conversation,
          saved,
          message.nativeId,
        );
      }
      const adapter = this.controllers.get(conversation.id);
      if (
        this.currentTurn(conversation) !== message.turnId ||
        !(adapter instanceof DetachedProviderAdapter) ||
        adapter.cursor.generation !== message.detachedOwnerGeneration ||
        adapter.nativeId !== message.nativeId ||
        !adapter.activeTurnIdentity()
      )
        return saved;
      if (
        saved.answer?.delivery !== "recorded" ||
        !(await this.messenger.ledger.delivery(
          conversation.id,
          id,
          "recorded",
          "sending",
        ))
      )
        return saved;
      try {
        await adapter.answerMessenger(id, saved.answer.value);
      } catch (error) {
        await this.messenger.ledger.delivery(
          conversation.id,
          id,
          "sending",
          "uncertain",
        );
        throw error;
      }
      return structuredClone(
        conversation.messengerMessages?.find((item) => item.id === id) ?? saved,
      );
    }
    const { saved, newlyRecorded } = await this.messenger.answer(
      conversation.id,
      id,
      request.answer,
    );
    if (saved.questions && !newlyRecorded && request.sendSaved !== true)
      return saved;
    return this.sendRecordedMessengerAnswer(
      conversation,
      saved,
      saved.questions ? saved.nativeId : undefined,
    );
  }

  private async sendRecordedMessengerAnswer(
    conversation: ConversationState,
    saved: MessengerEntry,
    expectedNativeId?: string,
  ) {
    if (
      saved.answer?.delivery !== "recorded" ||
      this.isActive(conversation.id) ||
      (expectedNativeId !== undefined && conversation.queuedMessages?.length)
    )
      return saved;
    const text = messengerSavedAnswerPrompt(saved);
    if (text === undefined) return saved;
    const id = saved.id;
    if (
      !(await this.messenger.ledger.delivery(
        conversation.id,
        id,
        "recorded",
        "sending",
      ))
    )
      return saved;
    try {
      await this.sendConversation(
        {
          op: "conversation.send",
          id: conversation.id,
          text,
          expectedTurn: null,
          requireIdle: true,
        },
        false,
        true,
        id,
        (received) => {
          void this.messenger.ledger
            .delivery(
              conversation.id,
              id,
              "sending",
              received ? "delivered" : "uncertain",
            )
            .catch(() => undefined);
        },
        expectedNativeId,
      );
      saved.answer.delivery = "sending";
      return saved;
    } catch (error) {
      await this.messenger.ledger.delivery(
        conversation.id,
        id,
        "sending",
        "recorded",
      );
      throw error;
    }
  }

  private markClaudeFollowupOwnerStopped(
    conversation: ConversationState,
    controller: ClaudeAdapter,
  ) {
    for (const message of conversation.queuedMessages ?? []) {
      if (!message.steering || !controller.offeredFollowup(message.id))
        continue;
      message.steering.ownerStopped = true;
      message.status = "uncertain";
    }
  }

  private async reconcileClaudeFollowup(
    conversation: ConversationState,
    message = conversation.queuedMessages?.find(
      (item) => item.steering && item.status === "uncertain",
    ),
  ): Promise<{ status: "delivered" | "queued" | "uncertain" }> {
    const steering = message?.steering;
    if (!message || !steering) return { status: "delivered" };
    let saved: boolean | undefined;
    const adapter = this.controllers.get(conversation.id);
    try {
      if (
        adapter instanceof ClaudeAdapter &&
        adapter.offeredFollowup(message.id)
      ) {
        saved = Boolean(
          await adapter.findSteeredItem(steering.nativeTurnId, message.id),
        );
      } else {
        saved = await readClaudeFollowup(
          conversation.cwd,
          conversation.nativeId,
          message.id,
        );
        // An unclean exit or a missing transcript cannot prove non-delivery.
        if (saved === false && !steering.ownerStopped) saved = undefined;
      }
    } catch {
      // The live controller or its saved history cannot yet determine delivery.
    }

    if (saved === undefined) return { status: "uncertain" };
    const result = await this.store.changeConversation(conversation, () => {
      if (!this.isCurrent(conversation))
        return { status: "uncertain" } as const;
      if (!conversation.queuedMessages?.includes(message))
        return { status: "delivered" } as const;
      if (message.steering !== steering || message.status !== "uncertain")
        return { status: "uncertain" } as const;
      if (saved) {
        this.recordSteeredItem(conversation, message, message.id);
        return { status: "delivered" } as const;
      }
      if (this.controllers.get(conversation.id) !== adapter)
        return { status: "uncertain" } as const;
      this.store.edit(message, () => {
        delete message.steering;
        message.status = "queued";
      });
      conversation.queuePaused = true;
      return { status: "queued" } as const;
    });
    if (result.status === "delivered") this.scheduleQueue(conversation.id);
    return result;
  }

  private scheduleCodexReceiptReadback(
    conversation: ConversationState,
    adapter = this.controllers.get(conversation.id),
  ): void {
    if (
      conversation.provider !== "codex" ||
      !adapter ||
      adapter instanceof DetachedProviderAdapter ||
      !conversation.queuedMessages?.some(
        (item) => item.steering?.receiptOwner || item.codexSubmission,
      )
    )
      return;
    setTimeout(() => {
      void this.readCodexReceipts(conversation, adapter);
    }, 0);
  }

  private async readCodexReceipts(
    conversation: ConversationState,
    adapter: ProviderAdapter,
  ): Promise<void> {
    const checked =
      this.codexReceiptReads.get(adapter) ?? new WeakSet<QueuedMessage>();
    this.codexReceiptReads.set(adapter, checked);
    for (const message of conversation.queuedMessages ?? []) {
      if (
        !this.isCurrent(conversation) ||
        this.controllers.get(conversation.id) !== adapter ||
        adapter.nativeId !== conversation.nativeId ||
        adapter.activeTurnIdentity() ||
        this.steering.has(conversation.id) ||
        conversation.pendingPermissions.length ||
        conversation.handoffTerminalId ||
        conversation.transfer
      )
        return;
      const owner = message.steering?.receiptOwner;
      if (message.codexSubmission && !message.steering) {
        if (checked.has(message) || message.status !== "uncertain") continue;
        checked.add(message);
        const result = await this.readQueuedCodexSubmission(
          conversation,
          message,
          adapter,
        ).catch(() => undefined);
        if (result === "absent" && this.canRecoverCodexPosts(conversation))
          await this.drainQueue(conversation.id, message.id, true);
        else if (result === "delivered") this.scheduleQueue(conversation.id);
        continue;
      }
      if (
        message.status !== "uncertain" ||
        message.steering?.draftVersion === undefined ||
        owner?.nativeId !== conversation.nativeId ||
        owner.workspaceId !== conversation.workspaceId ||
        checked.has(message) ||
        !conversation.queuedMessages?.includes(message)
      )
        continue;
      checked.add(message);
      try {
        const result = await this.readCodexSteeredMessage(
          conversation,
          message,
          adapter,
        );
        if (
          (result.found || result.status === "queued") &&
          !conversation.queuePaused &&
          conversation.queuedMessages?.length
        )
          this.scheduleQueue(conversation.id);
      } catch {
        // An incomplete native receipt leaves the existing submission uncertain.
      }
    }
  }

  private markCodexSubmissionOwnerStopped(
    conversation: ConversationState,
    adapter: ProviderAdapter | undefined,
  ): void {
    if (!(adapter instanceof NativeAdapter)) return;
    for (const message of conversation.queuedMessages ?? [])
      if (
        message.codexSubmission &&
        this.codexSubmissionOwners.get(message) === adapter
      )
        message.codexSubmission.ownerStopped = true;
  }

  private async readQueuedCodexSubmission(
    conversation: ConversationState,
    message: QueuedMessage,
    adapter: ProviderAdapter,
  ): Promise<"delivered" | "absent" | "uncertain"> {
    const submission = message.codexSubmission;
    const stillCurrent = () =>
      this.isCurrent(conversation) &&
      this.controllers.get(conversation.id) === adapter &&
      submission?.nativeId === conversation.nativeId &&
      submission?.workspaceId === conversation.workspaceId &&
      adapter.nativeId === conversation.nativeId &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      conversation.queuedMessages?.includes(message) &&
      message.status === "uncertain" &&
      message.codexSubmission === submission;
    if (!submission || !stillCurrent() || !(adapter instanceof NativeAdapter))
      return "uncertain";
    const receipt = await adapter.findSubmittedItem(
      message.id,
      !!submission.ownerStopped && !this.isActive(conversation.id),
    );
    if (receipt === undefined) return "uncertain";
    return this.store.changeConversation(conversation, () => {
      if (!stillCurrent()) return "uncertain";
      if (receipt === null) {
        if (
          this.isActive(conversation.id) ||
          !submission.ownerStopped ||
          submission.nativeMessageId
        )
          return "uncertain";
        this.store.edit(submission, () => {
          submission.absent = true;
        });
        conversation.messages = conversation.messages.filter(
          (item) => item.id !== submission.localMessageId,
        );
        return "absent";
      }
      const id = `codex/${submission.nativeId}/${receipt.turnId}/${receipt.itemId}`;
      return this.settleQueuedCodexReceipt(
        conversation,
        message,
        submission,
        id,
      )
        ? "delivered"
        : "uncertain";
    });
  }

  private settleQueuedCodexReceipt(
    conversation: ConversationState,
    message: QueuedMessage,
    submission: NonNullable<QueuedMessage["codexSubmission"]>,
    id: string,
  ): boolean {
    const local = conversation.messages.find(
      (item) => item.id === submission.localMessageId,
    );
    const knownId = submission.nativeMessageId ?? local?.nativeMessageId;
    if (knownId && knownId !== id) return false;
    const item = conversation.messages.find((item) => item.id === id);
    if (item) {
      item.post = message.post ?? item.post;
      item.images = message.images;
      item.text = message.text;
      item.order = message.post?.order ?? item.order;
      if (local)
        conversation.messages = conversation.messages.filter(
          (entry) => entry !== local,
        );
    } else if (local) {
      local.nativeMessageId = id;
    } else {
      conversation.messages.push({
        id,
        role: "user",
        text: message.text,
        images: message.images,
        ...(message.post && { post: message.post }),
        order: message.post?.order ?? this.nextOrder(conversation),
      });
    }
    conversation.queuedMessages = conversation.queuedMessages!.filter(
      (item) => item !== message,
    );
    if (!conversation.queuedMessages.length) conversation.queuePaused = false;
    return true;
  }

  private async checkQueuedCodexSubmission(request: OperationRequest) {
    const conversation = this.store.conversation(requiredString(request, "id"));
    const message = conversation.queuedMessages?.find(
      (item) => item.id === requiredString(request, "messageId"),
    );
    if (
      conversation.provider !== "codex" ||
      !message ||
      message.steering ||
      message.status !== "uncertain" ||
      message.pageId
    )
      throw new Error("There is no uncertain Codex message to check");
    if (!message.codexSubmission) return { status: "uncertain" };
    try {
      const adapter = await this.ensureController(conversation);
      return {
        status: await this.readQueuedCodexSubmission(
          conversation,
          message,
          adapter,
        ),
      };
    } catch {
      return { status: "uncertain" };
    }
  }

  private async readCodexSteeredMessage(
    conversation: ConversationState,
    message: QueuedMessage,
    adapter: ProviderAdapter,
  ) {
    const steering = message.steering;
    const nativeId = conversation.nativeId;
    const workspaceId = conversation.workspaceId;
    const isOwner = () =>
      this.isCurrent(conversation) &&
      this.controllers.get(conversation.id) === adapter &&
      conversation.nativeId === nativeId &&
      adapter.nativeId === nativeId &&
      conversation.workspaceId === workspaceId &&
      !conversation.handoffTerminalId &&
      !conversation.transfer;
    if (!steering || !isOwner()) return { status: "uncertain" };
    const { nativeTurnId } = steering;
    const clientId = message.id;
    const itemId = await adapter.findSteeredItem(nativeTurnId, clientId);
    return this.store.changeConversation(conversation, () => {
      if (!isOwner()) return { status: "uncertain" };
      if (!conversation.queuedMessages?.includes(message))
        return { status: "delivered" };
      if (
        message.id !== clientId ||
        message.steering !== steering ||
        message.status !== "uncertain"
      )
        return { status: "uncertain" };
      const replayed =
        message.presentPost !== undefined &&
        conversation.messages.find((item) => item.post?.id === message.id);
      // Keep a contradictory lookup uncertain; it may not make this post
      // sendable or replace its exact already replayed native identity.
      if (
        replayed &&
        (!itemId ||
          replayed.id !== `codex/${nativeId}/${nativeTurnId}/${itemId}`)
      )
        return { status: "uncertain" };
      if (itemId) {
        this.recordSteeredItem(conversation, message, itemId);
        this.clearSteeredDraft(conversation, message);
        return { status: "delivered", found: true };
      }
      if (adapter.activeTurnIdentity() === nativeTurnId)
        throw new Error(
          "The turn may still accept the follow-up. Check again after it ends.",
        );
      this.clearSteeredDraft(conversation, message);
      if (questionAnswers(message.text).length) {
        conversation.queuedMessages = conversation.queuedMessages.filter(
          (item) => item !== message,
        );
        this.confirmQuestionAnswers(conversation, message.text);
        return { status: "not-delivered" };
      }
      const retry =
        this.canRecoverCodexPosts(conversation) && !message.autoRetried;
      this.store.edit(message, () => {
        delete message.steering;
        message.status = "queued";
        if (message.presentPost === false) message.presentPost = true;
        if (retry) message.autoRetried = true;
      });
      if (!retry) conversation.queuePaused = true;
      return { status: "queued" };
    });
  }

  private async checkSteeredMessage(request: OperationRequest) {
    const conversation = this.store.conversation(requiredString(request, "id"));
    const id = requiredString(request, "messageId");
    const message = conversation.queuedMessages?.find((item) => item.id === id);
    if (
      !message?.steering ||
      message.status !== "uncertain" ||
      this.steering.has(conversation.id)
    )
      throw new Error("There is no uncertain follow-up to check");
    if (conversation.provider === "claude")
      return this.reconcileClaudeFollowup(conversation, message);
    const adapter = await this.ensureController(conversation);
    const result = await this.readCodexSteeredMessage(
      conversation,
      message,
      adapter,
    );
    if (result.status === "delivered") this.scheduleQueue(conversation.id);
    return { status: result.status };
  }

  private waitForClaudeFollowup(conversation: ConversationState): void {
    const pending = conversation.queuedMessages?.find(
      (message) => message.steering && message.status === "sending",
    );
    if (!pending) return;
    // The native input can miss this tool boundary and be consumed by another
    // response. Let its receipt settle before consulting its history.
    setTimeout(() => {
      if (
        !this.isCurrent(conversation) ||
        !conversation.queuedMessages?.includes(pending) ||
        pending.status !== "sending"
      )
        return;
      pending.status = "uncertain";
      this.store.notify();
      this.store.schedulePersist(true);
      this.scheduleClaudeFollowupCheck(conversation);
    }, 5000).unref();
  }

  private scheduleClaudeFollowupCheck(conversation: ConversationState): void {
    // Allow the result handler to release the turn and commit any native receipt.
    setTimeout(() => {
      if (this.isCurrent(conversation))
        void this.reconcileClaudeFollowup(conversation).catch(() => undefined);
    }, 0).unref();
  }

  private markSteerUncertain(conversation: ConversationState): void {
    for (const message of conversation.queuedMessages ?? [])
      if (message.steering) message.status = "uncertain";
    if (
      conversation.provider === "claude" &&
      conversation.queuedMessages?.some((message) => message.steering)
    )
      this.scheduleClaudeFollowupCheck(conversation);
  }

  private async sendToolResult(
    request: OperationRequest,
  ): Promise<{ id: string; status: "accepted"; nativeTurnId: string }> {
    const id = requiredString(request, "id");
    const conversation = this.store.conversation(id);
    this.assertCurrent(conversation);
    if (conversation.provider !== "codex")
      throw new Error("Tool results are only supported in Codex conversations");
    const name = requiredString(request, "name").trim();
    const namespace =
      request.namespace === undefined
        ? null
        : requiredString(request, "namespace").trim();
    if (
      !name ||
      name.length > 256 ||
      namespace === "" ||
      (namespace?.length ?? 0) > 256
    )
      throw new Error(
        "Tool name and optional namespace must contain 1–256 characters",
      );
    const output = request.output;
    if (typeof output !== "string" || output.length > 1_000_000)
      throw new Error(
        "Tool output must be a string of at most 1,000,000 characters",
      );

    this.pendingToolResults.set(id, (this.pendingToolResults.get(id) ?? 0) + 1);
    try {
      // Preserve transactions already admitted before this result arrived.
      await this.store.serialize(() => undefined);
      this.assertCurrent(conversation);
      const idleResult =
        this.runtime !== undefined && !this.activeTurns.has(id);
      let adapter = await this.ensureController(conversation, idleResult);
      this.assertCurrent(conversation);
      const result = { name, namespace, output };
      const active = this.activeTurns.has(id);
      if (idleResult && !active && !adapter.activeTurnIdentity()) {
        adapter = await this.ensureMessengerReady(conversation, adapter);
        this.assertCurrent(conversation);
        if (
          this.controllers.get(id) !== adapter ||
          this.activeTurns.has(id) ||
          adapter.activeTurnIdentity()
        )
          throw new Error(
            "The conversation changed while preparing the tool result",
          );
        const inputId = adapter.nativeWorkflow ? undefined : randomUUID();
        if (inputId && adapter instanceof DetachedProviderAdapter) {
          // A native tool result has no user message. Use its preflight ID for
          // both the application turn and the root-authorized owner input.
          this.beginTurn(conversation, inputId, true, inputId);
          await this.checkpointDetachedInput(
            conversation,
            adapter,
            inputId,
            inputId,
          );
        }
        return {
          id,
          status: "accepted",
          nativeTurnId: await adapter.sendToolResult(result, false, inputId),
        };
      }
      const nativeTurnId = await adapter.sendToolResult(
        result,
        this.runtime !== undefined || active,
      );
      return { id, status: "accepted", nativeTurnId };
    } finally {
      const remaining = this.pendingToolResults.get(id)! - 1;
      if (remaining) this.pendingToolResults.set(id, remaining);
      else {
        this.pendingToolResults.delete(id);
        this.scheduleQueue(id);
      }
    }
  }

  async interruptConversation(id: string): Promise<{ id: string }> {
    const conversation = this.store.conversation(id);
    this.assertStableClaudePermissions(id);
    const adapter = this.controllers.get(id);
    if (!adapter)
      throw new Error("Conversation has no running provider controller");
    const clock = this.turnClocks.get(id);
    if (clock) clock.interrupted = true;
    const parked = conversation.queuedMessages?.filter(
      ({ resumeAfterReconnect }) => resumeAfterReconnect,
    );
    const stopCodexPosts =
      hasOnlyCodexPosts(conversation) ||
      (conversation.provider === "codex" &&
        this.messengerToolStatus(conversation) === "ready");
    if (parked?.length || stopCodexPosts)
      await this.store.changeConversation(conversation, () => {
        this.assertCurrent(conversation);
        conversation.queuePaused = true;
        if (stopCodexPosts) conversation.queueStopped = true;
        for (const message of parked ?? [])
          this.store.edit(message, () => delete message.resumeAfterReconnect);
      });
    await adapter.cancel();
    return { id: conversation.id };
  }

  async answerPermission(request: OperationRequest): Promise<{ id: string }> {
    const conversation = this.store.conversation(requiredString(request, "id"));
    const adapter = this.controllers.get(conversation.id);
    if (!adapter)
      throw new Error("Conversation has no running provider controller");
    await adapter.permission(
      requiredString(request, "requestId"),
      requiredString(request, "optionId"),
    );
    return { id: conversation.id };
  }

  providerEvent(id: string, event: ProviderEvent, at = Date.now()): void {
    if (this.store.closing || event.type === "diagnostic") return;
    const conversation = this.store.data.conversations.find(
      (item) => item.id === id,
    );
    if (!conversation) return;
    if (event.type === "detached-initial-input") {
      if (conversation.detachedOwner?.sequence === event.receipt.sequence)
        this.claimDetachedInitialInput(conversation, event.receipt);
      return;
    }
    if (event.type === "detached-plain-post") {
      const generation = conversation.detachedOwner?.generation;
      if (
        generation &&
        this.detachedMessengerEnabled(conversation, event.post.turnId)
      )
        void this.importDetachedPlainPost(
          conversation,
          generation,
          generation,
          event.post,
        );
      return;
    }
    if (
      event.type === "detached-question" ||
      event.type === "detached-question-delivered"
    ) {
      const owner = conversation.detachedOwner;
      const turnId =
        event.type === "detached-question"
          ? event.question.turnId
          : conversation.messengerMessages?.find(
              ({ id }) => id === event.messageId,
            )?.turnId;
      if (
        owner &&
        turnId &&
        this.detachedMessengerEnabled(conversation, turnId)
      ) {
        try {
          const changed =
            event.type === "detached-question"
              ? this.messenger.ledger.importDetachedQuestion(
                  conversation,
                  owner.generation,
                  event.question,
                )
              : this.messenger.ledger.confirmDetachedQuestion(
                  conversation,
                  owner.generation,
                  event.messageId,
                );
          if (changed) {
            this.store.notify(true);
            this.store.schedulePersist(true);
          }
        } catch {
          // A malformed fixture event does not update the conversation.
        }
      }
      return;
    }
    if (event.type === "permission-mode") {
      this.store.notify();
      return;
    }
    if (event.type === "background") {
      const activities = conversation.backgroundActivities ?? [];
      const next = activities.filter((item) => item.id !== event.removeId);
      const index = next.findIndex((item) => item.id === event.activity.id);
      if (index < 0) next.push(event.activity);
      else next[index] = event.activity;
      if (next.length > 64) {
        // A resumed controller reports new work beside retained activity history.
        const oldestInactive = next.findIndex(
          ({ state }) => state !== "running",
        );
        next.splice(Math.max(0, oldestInactive), 1);
      }
      conversation.backgroundActivities = next;
      this.store.notify(true);
      if (event.activity.state === "running")
        this.store.scheduleConversationCheckpoint(id);
      else this.store.schedulePersist(true);
      return;
    }
    const resume = this.resumeContexts.get(id);
    if (resume) {
      if (conversation.provider === "claude" && event.type === "error") {
        conversation.status = "failed";
        conversation.error = event.message;
      }
      if (event.type === "state" && event.state === "starting")
        conversation.status = "starting";
      if (conversation.provider === "codex" && event.type === "history") {
        stageCodexSnapshot(
          resume,
          event.details,
          undefined,
          conversation.nativeId,
        );
      } else if (conversation.provider === "kimi") {
        stageKimiEvent(resume, event);
      } else if (
        conversation.provider === "claude" &&
        event.type === "history"
      ) {
        stageClaudeHistory(
          resume,
          event.details,
          conversation.nativeId,
          conversation,
        );
      }
      this.store.notify(true);
      return;
    }
    switch (event.type) {
      case "turn-started": {
        const turn = conversation.turns?.at(-1);
        if (
          !event.managedInputId ||
          !conversation.detachedOwner ||
          turn?.id !== event.managedInputId ||
          turn.acceptedInputId !== event.managedInputId ||
          turn.finishedAt
        )
          this.beginTurn(
            conversation,
            event.managedInputId,
            Boolean(event.managedInputId),
          );
        this.activeTurns.add(id);
        this.externalTurns.add(id);
        conversation.error = undefined;
        break;
      }
      case "agent-callback": {
        const turn = conversation.turns?.at(-1);
        if (!this.externalTurns.has(id) || !turn || turn.finishedAt) return;
        if (event.agentOnly) turn.agentCallback = true;
        else delete turn.agentCallback;
        this.store.notify(true);
        this.store.scheduleConversationCheckpoint(id);
        return;
      }
      case "state": {
        const clock = this.turnClocks.get(id);
        const turn = conversation.turns?.find((turn) => turn.id === clock?.id);
        if (clock && turn && !turn.finishedAt) {
          const now = performance.now() - Math.max(0, Date.now() - at);
          if (event.state === "working" && clock.workingStart === undefined)
            clock.workingStart = now;
          else if (
            event.state !== "working" &&
            clock.workingStart !== undefined
          ) {
            clock.worked += now - clock.workingStart;
            clock.workingStart = undefined;
          }
        }
        conversation.status = event.state;
        if (
          event.state === "ready" ||
          event.state === "failed" ||
          event.state === "closed"
        )
          this.messenger.cancelWaiting(id);
        if (
          conversation.provider === "claude" &&
          conversation.queuedMessages?.length &&
          (event.state === "ready" || event.state === "working")
        )
          this.scheduleQueue(id);
        if (event.state === "failed" || event.state === "closed")
          conversation.backgroundActivities =
            backgroundWithUnknownState(conversation);
        break;
      }
      case "follow-up-accepted": {
        const message = conversation.queuedMessages?.find(
          (item) =>
            item.id === event.itemId &&
            item.steering?.nativeTurnId === event.nativeTurnId,
        );
        if (message) {
          this.recordSteeredItem(conversation, message, event.itemId);
          this.scheduleQueue(id);
          this.store.schedulePersist(true);
        }
        break;
      }
      case "text":
        if (event.role === "user" && event.itemId && event.clientId) {
          const message = conversation.queuedMessages?.find(
            (item) =>
              item.id === event.clientId &&
              item.steering?.nativeTurnId === event.nativeTurnId,
          );
          if (message) {
            const turn = conversation.turns?.at(-1);
            if (
              event.managedTurnId &&
              turn?.id === event.managedTurnId &&
              !turn.finishedAt &&
              message.steering?.localTurnId === turn.id
            )
              turn.messengerOutput = true;
            this.recordSteeredItem(conversation, message, event.itemId);
            break;
          }
          const steeredId = `codex/${conversation.nativeId}/${event.nativeTurnId}/${event.itemId}`;
          if (conversation.messages.some((item) => item.id === steeredId))
            break;
        }
        if (!event.replay) {
          const prefix =
            conversation.provider === "claude" ? "claude" : "codex";
          const id = event.itemId
            ? `${prefix}/live/${conversation.nativeId}/${event.itemId}`
            : randomUUID();
          const existing = event.itemId
            ? conversation.messages.find((message) => message.id === id)
            : undefined;
          if (
            event.role === "user" &&
            event.itemId &&
            questionAnswers(event.text).length
          ) {
            const prior = conversation.messages.find(
              (message) =>
                message.role === "user" &&
                !message.id.includes("/") &&
                message.text === event.text &&
                message.turnId === this.currentTurn(conversation),
            );
            this.confirmQuestionAnswers(conversation, event.text);
            if (prior) {
              prior.id = id;
              break;
            }
          }
          const last = conversation.messages.at(-1);
          const lastToolOrder = Math.max(
            0,
            ...conversation.tools.map((tool) => tool.order),
            ...(conversation.messengerMessages ?? []).map(({ order }) => order),
          );
          if (existing) {
            if (event.role === "assistant" && event.text) {
              if (!existing.text)
                existing.postedAt ??= new Date(at).toISOString();
              existing.text += event.text;
            }
          } else if (
            !event.itemId &&
            last?.role === event.role &&
            last.turnId === this.currentTurn(conversation) &&
            !last.origin &&
            last.order >= lastToolOrder
          ) {
            if (event.role === "assistant" && !last.text && event.text)
              last.postedAt ??= new Date(at).toISOString();
            last.text += event.text;
          } else {
            conversation.messages.push({
              id,
              role: event.role,
              turnId: this.currentTurn(conversation),
              text: event.text,
              ...(event.role === "assistant" && event.text
                ? { postedAt: new Date(at).toISOString() }
                : {}),
              order: this.nextOrder(conversation),
            });
          }
        }
        break;
      case "message-meta": {
        const messageId = `${conversation.provider}/live/${conversation.nativeId}/${event.itemId}`;
        let message = conversation.messages.find(
          (message) => message.id === messageId,
        );
        if (conversation.provider === "claude") {
          const turnId = this.currentTurn(conversation);
          const inputId = `claude/live/${conversation.nativeId}/${event.inputId}`;
          const input = conversation.messages.some(
            ({ role, id, turnId: owner, post }) =>
              role === "user" && owner === turnId && id === inputId && !!post,
          );
          if (
            !event.inputId ||
            event.nativeId !== conversation.nativeId ||
            !input ||
            !turnId ||
            message?.turnId !== turnId ||
            !message.text.trim()
          )
            return;
        }
        if (!message) {
          message = {
            id: messageId,
            role: "assistant",
            text: "",
            order: this.nextOrder(conversation),
            turnId: this.currentTurn(conversation),
          };
          conversation.messages.push(message);
        }
        if (event.phase) message.phase = event.phase;
        if (event.delivery) message.delivery = event.delivery;
        if (event.interactive) message.interactive = true;
        if (event.questions?.length) message.questions = event.questions;
        if (!message.text && (event.text || event.questions?.length)) {
          message.postedAt ??= new Date(at).toISOString();
          if (event.text) message.text = event.text;
        }
        break;
      }
      case "tool":
        if (!event.replay) {
          this.mergeLiveTool(conversation, event);
          const details = object(event.details);
          const codex =
            event.provider === "codex" &&
            details.type === "mcpToolCall" &&
            details.server === messengerServerName &&
            details.tool === messengerToolName;
          const callId = codex ? details.id : details.toolCallId;
          if (codex && typeof callId === "string")
            this.messenger.observeCodexCall(conversation, callId, event.phase);
          if (
            event.phase === "completed" &&
            conversation.messengerMessages?.length
          ) {
            if (codex)
              this.settleEndedDetachedAnswers(
                conversation,
                this.currentTurn(conversation),
              );
            if (codex && details.status === "failed") {
              // A failed MCP request can end long before its turn. Retire only
              // that wait, keeping any already returned answer unconfirmed.
              const message = conversation.messengerMessages.find(
                (m) =>
                  m.callId === callId &&
                  m.turnId === this.currentTurn(conversation) &&
                  m.nativeId === conversation.nativeId,
              );
              if (message) this.messenger.cancelWaiting(id, message.id);
            }
            if (details.status === "completed" && typeof callId === "string")
              void this.messenger
                .acknowledge(
                  id,
                  callId,
                  codex ? object(details.result).content : details.output,
                )
                .catch(() => undefined);
          }
        }
        break;
      case "permission":
        conversation.pendingPermissions.push({
          id: event.requestId,
          options: event.options,
          details: event.details,
        });
        break;
      case "permission-resolved":
        conversation.pendingPermissions =
          conversation.pendingPermissions.filter(
            (permission) => permission.id !== event.requestId,
          );
        if (conversation.queuedMessages?.length) this.scheduleQueue(id);
        break;
      case "completed":
        if (
          event.detachedFinal &&
          event.outcome.status === "completed" &&
          conversation.detachedOwner &&
          this.detachedMessengerEnabled(
            conversation,
            event.detachedFinal.turnId,
          )
        ) {
          if (event.detachedFinal.media) {
            void this.importDetachedMediaFinal(
              conversation,
              conversation.detachedOwner.generation,
              event.detachedFinal,
              conversation.detachedOwner.generation,
            );
          } else {
            try {
              this.messenger.ledger.importDetachedFinal(
                conversation,
                conversation.detachedOwner.generation,
                event.detachedFinal,
              );
            } catch {
              // A malformed fixture receipt cannot interrupt provider completion.
            }
          }
        }
        if (
          event.detachedStop &&
          event.outcome.status === "completed" &&
          conversation.detachedOwner
        )
          this.claimDetachedStop(
            conversation,
            conversation.detachedOwner.generation,
            event.detachedStop,
          );
        if (
          conversation.provider === "claude" &&
          event.outcome.status === "completed"
        )
          this.waitForClaudeFollowup(conversation);
        else this.markSteerUncertain(conversation);
        this.finishTurn(conversation, event.outcome.status, at);
        this.scheduleCodexReceiptReadback(conversation);
        if (
          event.outcome.status === "cancelled" &&
          !hasOnlyCodexPosts(conversation)
        )
          conversation.queuePaused = true;
        this.scheduleQueue(id);
        if (this.externalTurns.delete(id)) this.activeTurns.delete(id);
        if (event.outcome.status === "completed") {
          if (conversation.provider === "claude")
            conversation.metadata = {
              ...object(conversation.metadata),
              unrecorded: false,
            };
          conversation.completionRevision =
            (conversation.completionRevision ?? 0) + 1;
        }
        if (event.outcome.status === "cancelled") {
          this.addApplicationMessage(conversation, "Turn interrupted.");
        }
        break;
      case "error":
        this.markSteerUncertain(conversation);
        this.finishTurn(conversation, "failed", at);
        if (!hasOnlyCodexPosts(conversation)) conversation.queuePaused = true;
        if (this.externalTurns.delete(id)) this.activeTurns.delete(id);
        conversation.status = "failed";
        conversation.error = event.message;
        this.addApplicationMessage(
          conversation,
          `Provider failed: ${event.message}`,
        );
        break;
      case "history":
        return;
    }
    this.store.notify(true);
    if (
      event.type === "message-meta" ||
      event.type === "tool" ||
      (event.type === "text" && event.role === "assistant")
    ) {
      this.store.scheduleConversationCheckpoint(id);
      return;
    }
    this.store.schedulePersist(
      event.type === "completed" ||
        event.type === "error" ||
        (event.type === "state" &&
          ["ready", "failed", "waiting"].includes(event.state)),
    );
  }

  mergeLiveTool(
    conversation: ConversationState,
    event: Extract<ProviderEvent, { type: "tool" }>,
  ): void {
    const details = object(event.details);
    const nativeId =
      typeof details.id === "string"
        ? details.id
        : typeof details.toolCallId === "string"
          ? details.toolCallId
          : undefined;
    const existing = nativeId
      ? conversation.tools.find((tool) => tool.id.endsWith(`/${nativeId}`))
      : undefined;
    const status = details.status;
    const completed = status === "completed" || status === "failed";
    if (existing) {
      existing.details = { ...object(existing.details), ...details };
      existing.phase = completed ? "completed" : event.phase;
    } else {
      conversation.tools.push({
        id: `live/${conversation.nativeId}/${nativeId ?? randomUUID()}`,
        turnId: this.currentTurn(conversation),
        phase: completed ? "completed" : event.phase,
        details: event.details,
        order: this.nextOrder(conversation),
      });
    }
  }

  nextOrder(conversation: ConversationState): number {
    return nextConversationOrder(conversation);
  }

  private recoverDetachedInitialInput(conversation: ConversationState): void {
    const owner = conversation.detachedOwner;
    if (!owner || conversation.provider !== "codex") return;
    const receipt = this.detached?.owner.readInitialInput(
      conversation.id,
      owner.generation,
    );
    if (receipt && receipt.sequence > owner.sequence)
      this.claimDetachedInitialInput(conversation, receipt);
  }

  private detachedMessengerEnabled(
    conversation: ConversationState,
    turnId?: string,
  ): boolean {
    return (
      process.env[detachedMessengerFixture] === "1" ||
      (conversation.provider === "codex" &&
        Boolean(
          conversation.turns?.some(
            (turn) =>
              turn.messengerOutput &&
              (turnId === undefined || turn.id === turnId),
          ),
        ))
    );
  }

  private claimDetachedStop(
    conversation: ConversationState,
    generation: string,
    receipt: DetachedStopReceipt,
  ): boolean {
    const turn = conversation.turns?.at(-1);
    if (
      conversation.provider !== "codex" ||
      !turn?.messengerOutput ||
      turn.id !== receipt.turnId ||
      turn.acceptedInputId !== receipt.inputId ||
      (turn.finishedAt && turn.outcome !== "completed") ||
      receipt.conversationId !== conversation.id ||
      receipt.generation !== generation ||
      receipt.nativeId !== conversation.nativeId ||
      turn.messengerCompletion?.state === "covered"
    )
      return false;
    turn.messengerCompletion = { inputId: receipt.inputId, state: "missing" };
    return true;
  }

  private hasDetachedPlainCheckpoint(
    conversation: ConversationState,
    generation: string,
  ): boolean {
    const receipts = this.detachedPlainCheckpoints.get(conversation);
    return !!receipts && [...receipts.values()].includes(generation);
  }

  private async restoreDetachedPlainPosts(
    conversation: ConversationState,
    generation: string,
    expectedOwner: string | undefined,
  ) {
    if (
      !this.detachedMessengerEnabled(conversation) ||
      conversation.provider !== "codex"
    )
      return;
    const posts = await readDetachedPlainPosts(
      this.store.directory,
      conversation.id,
      generation,
    );
    for (const post of posts)
      await this.importDetachedPlainPost(
        conversation,
        generation,
        expectedOwner,
        post,
      );
  }

  private async importDetachedPlainPost(
    conversation: ConversationState,
    generation: string,
    expectedOwner: string | undefined,
    post: DetachedPlainPost,
  ): Promise<void> {
    const current = () =>
      this.isCurrent(conversation) &&
      conversation.detachedOwner?.generation === expectedOwner &&
      post.generation === generation &&
      post.conversationId === conversation.id &&
      (!post.media ||
        (post.workspaceId === conversation.workspaceId &&
          post.media.workspaceId === conversation.workspaceId)) &&
      post.nativeId === conversation.nativeId;
    if (
      this.store.closing ||
      !current() ||
      !this.detachedMessengerEnabled(conversation, post.turnId)
    )
      return;
    let checkpoints = this.detachedPlainCheckpoints.get(conversation);
    if (!checkpoints) {
      checkpoints = new Map();
      this.detachedPlainCheckpoints.set(conversation, checkpoints);
    }
    checkpoints.set(post.messageId, generation);
    let admitted = false;
    try {
      const media = post.final && post.media;
      const receipt = media && { ...post, state: "completed" as const };
      const saved = conversation.messengerMessages?.some(
        (message) =>
          message.id === post.messageId &&
          message.nativeId === post.nativeId &&
          message.callId === post.callId &&
          message.coveredInputId === post.inputId &&
          JSON.stringify(message.images) ===
            JSON.stringify(media && media.images),
      );
      const rows =
        receipt && !saved
          ? await readDetachedMedia(this.store.directory, receipt)
          : undefined;
      await this.store.change(
        () =>
          this.store.edit(conversation, () => {
            if (
              this.store.closing ||
              !current() ||
              !this.messenger.ledger.importDetachedPlainPost(
                conversation,
                generation,
                post,
              )
            )
              throw new Error("This detached post no longer matches its input");
            admitted = true;
          }),
        { messengerImages: rows },
      );
      if (receipt) await removeDetachedMedia(this.store.directory, receipt);
      await removeDetachedPlainPost(this.store.directory, post);
      checkpoints.delete(post.messageId);
    } catch {
      if (!admitted && !this.store.closing) checkpoints.delete(post.messageId);
    }
  }

  private hasDetachedMediaCheckpoint(
    conversation: ConversationState,
    generation: string | undefined,
    messageId?: string,
  ): boolean {
    const receipts = this.detachedMediaCheckpoints.get(conversation);
    return (
      !!receipts &&
      [...receipts.values()].some(
        (receipt) =>
          receipt.generation === generation &&
          (messageId === undefined || receipt.messageId === messageId),
      )
    );
  }

  private async restoreDetachedMediaFinals(
    conversation: ConversationState,
    generation: string,
    expectedOwner: string | undefined,
  ): Promise<Map<string, boolean>> {
    const imported = new Map<string, boolean>();
    if (!this.detachedMessengerEnabled(conversation)) return imported;
    const receipts = await readDetachedMediaFinals(
      this.store.directory,
      conversation.id,
      generation,
    );
    for (const receipt of receipts)
      imported.set(
        receipt.messageId,
        await this.importDetachedMediaFinal(
          conversation,
          generation,
          receipt,
          expectedOwner,
        ),
      );
    return imported;
  }

  private async importDetachedMediaFinal(
    conversation: ConversationState,
    generation: string,
    receipt: DetachedFinalReceipt,
    expectedOwner: string | undefined,
  ): Promise<boolean> {
    const media = receipt.media;
    const current = () =>
      !this.store.closing &&
      this.isCurrent(conversation) &&
      conversation.detachedOwner?.generation === expectedOwner &&
      conversation.id === receipt.conversationId &&
      conversation.nativeId === receipt.nativeId &&
      conversation.workspaceId === media?.workspaceId &&
      receipt.generation === generation;
    const turn = conversation.turns?.find(({ id }) => id === receipt.turnId);
    if (
      !media ||
      !current() ||
      !this.detachedMessengerEnabled(conversation, receipt.turnId) ||
      receipt.state !== "completed" ||
      turn?.acceptedInputId !== receipt.inputId ||
      (turn.finishedAt && turn.outcome !== "completed")
    )
      return false;
    const key = JSON.stringify([
      conversation.id,
      generation,
      receipt.messageId,
    ]);
    const pending = this.detachedMediaImports.get(key);
    if (pending) {
      const imported = await pending.result;
      if (imported || pending.owner === expectedOwner)
        return imported && current();
      return this.importDetachedMediaFinal(
        conversation,
        generation,
        receipt,
        expectedOwner,
      );
    }
    let receipts = this.detachedMediaCheckpoints.get(conversation);
    if (!receipts) {
      receipts = new Map();
      this.detachedMediaCheckpoints.set(conversation, receipts);
    }
    receipts.set(key, receipt);
    const result = this.commitDetachedMediaFinal(
      conversation,
      generation,
      receipt,
      media,
      current,
    )
      .then((status) => {
        if (status !== "retry") receipts.delete(key);
        return status === "saved";
      })
      .finally(() => this.detachedMediaImports.delete(key));
    this.detachedMediaImports.set(key, { owner: expectedOwner, result });
    return result;
  }

  private async commitDetachedMediaFinal(
    conversation: ConversationState,
    generation: string,
    receipt: DetachedFinalReceipt,
    media: NonNullable<DetachedFinalReceipt["media"]>,
    current: () => boolean,
  ): Promise<"saved" | "unavailable" | "retry"> {
    const saved = () =>
      conversation.messengerMessages?.find(
        ({ id, nativeId, callId, coveredInputId }) =>
          id === receipt.messageId &&
          nativeId === receipt.nativeId &&
          callId === receipt.callId &&
          coveredInputId === receipt.inputId,
      );
    if (JSON.stringify(saved()?.images) === JSON.stringify(media.images)) {
      await removeDetachedMedia(this.store.directory, receipt);
      return "saved";
    }
    const rows = await readDetachedMedia(this.store.directory, receipt).catch(
      () => undefined,
    );
    if (!rows) return "unavailable";
    if (!current()) return this.store.closing ? "retry" : "unavailable";
    let admitted = false;
    try {
      await this.store.change(
        () => {
          const turn = conversation.turns?.find(
            ({ id }) => id === receipt.turnId,
          );
          if (!turn || !current())
            throw new Error(
              "The detached media receipt no longer matches this conversation",
            );
          this.store.edit(conversation, () =>
            this.store.edit(turn, () => {
              if (
                !this.messenger.ledger.importDetachedFinal(
                  conversation,
                  generation,
                  receipt,
                )
              )
                throw new Error(
                  "The detached media receipt no longer matches this conversation",
                );
              const message = saved()!;
              this.store.edit(message, () => {
                message.images = media.images;
              });
              admitted = true;
            }),
          );
        },
        { messengerImages: rows },
      );
      await removeDetachedMedia(this.store.directory, receipt);
      return "saved";
    } catch {
      return admitted || this.store.closing ? "retry" : "unavailable";
    }
  }

  // Direct and detached sends resolve at turn completion. The native item
  // receipt already proves delivery of this exact queued post.
  private settleCodexPost(
    conversation: ConversationState,
    confirmed?: ConversationMessage,
  ): void {
    const message = conversation.queuedMessages?.[0];
    if (
      conversation.provider !== "codex" ||
      !message ||
      (message.status !== "uncertain" &&
        !(confirmed && message.status === "sending")) ||
      message.codexSubmission ||
      message.steering ||
      message.pageId ||
      message.presentPost === undefined ||
      message.post?.id !== message.id
    )
      return;
    const matches = ({ role, post, nativeMessageId }: ConversationMessage) =>
      role === "user" &&
      post?.id === message.id &&
      nativeMessageId?.startsWith(`codex/${conversation.nativeId}/`);
    if (confirmed ? !matches(confirmed) : !conversation.messages.some(matches))
      return;
    conversation.queuedMessages = conversation.queuedMessages!.slice(1);
    this.store.scheduleConversationCheckpoint(conversation.id);
    this.store.notify();
    this.scheduleQueue(conversation.id);
  }

  private claimDetachedInitialInput(
    conversation: ConversationState,
    receipt: DetachedInputReceipt,
  ): void {
    if (
      conversation.provider !== "codex" ||
      conversation.id !== receipt.conversationId ||
      conversation.nativeId !== receipt.nativeId ||
      conversation.detachedOwner?.generation !== receipt.generation ||
      !conversation.turns?.some(({ id }) => id === receipt.turnId)
    )
      return;
    const message = conversation.messages.find(
      ({ id, turnId, role }) =>
        role === "user" && id === receipt.inputId && turnId === receipt.turnId,
    );
    const nativeMessageId = `codex/${receipt.nativeId}/${receipt.nativeTurnId}/${receipt.nativeItemId}`;
    if (
      !message ||
      message.nativeMessageId ||
      conversation.messages.some(
        (item) => item.nativeMessageId === nativeMessageId,
      )
    )
      return;
    message.nativeMessageId = nativeMessageId;
    this.settleCodexPost(conversation, message);
    this.store.scheduleConversationCheckpoint(conversation.id);
  }

  private createPost(conversation: ConversationState, id: string) {
    return {
      id,
      postedAt: new Date().toISOString(),
      order: this.nextOrder(conversation),
    };
  }

  addApplicationMessage(conversation: ConversationState, text: string): void {
    conversation.messages.push({
      id: randomUUID(),
      role: "system",
      turnId: this.currentTurn(conversation),
      text,
      order: this.nextOrder(conversation),
      origin: "application",
    });
  }

  isCurrent(conversation: ConversationState): boolean {
    return (
      !this.store.closing &&
      this.store.data.conversations.includes(conversation)
    );
  }

  assertCurrent(conversation: ConversationState): void {
    if (!this.isCurrent(conversation))
      throw new Error("Conversation was closed");
  }

  async disposeController(
    id: string,
    removedOwner?: ConversationState["detachedOwner"],
  ): Promise<void> {
    const adapter = this.controllers.get(id);
    this.messenger.release(id);
    if (adapter?.provider === "claude") await adapter.dispose();
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    if (this.controllers.get(id) === adapter) this.controllers.delete(id);
    this.activeTurns.delete(id);
    this.externalTurns.delete(id);
    this.resumeContexts.delete(id);
    const conversation = this.store.data.conversations.find(
      (item) => item.id === id,
    );
    const cursor = conversation?.detachedOwner ?? removedOwner;
    if (adapter && adapter.provider !== "claude") await adapter.dispose();
    else if (!adapter && cursor) await this.detached?.owner.release(id, cursor);
    if (conversation) delete conversation.detachedOwner;
  }

  checkTransferReadiness(conversation: ConversationState): void {
    if (
      this.isActive(conversation.id) ||
      this.controllerInitializations.has(conversation.id)
    )
      throw new Error(
        "Finish the current Codex activity before moving this chat",
      );
  }

  async handle(
    request: OperationRequest,
    trustedUi = false,
    localDesktopSocket = false,
  ): Promise<unknown> {
    switch (request.op) {
      case "conversation.discover": {
        const provider = providerId(request);
        const workspace = this.store.workspace(
          requiredString(request, "workspace"),
        );
        const scope = request.scope ?? "directory";
        if (scope !== "directory" && scope !== "all")
          throw new Error("Discovery scope must be directory or all");
        if (scope === "all" && request.cwd !== undefined)
          throw new Error(
            "Global discovery cannot specify a working directory",
          );
        const fallback = process.env.HOME ?? process.cwd();
        const cwd =
          scope === "all"
            ? fallback
            : typeof request.cwd === "string"
              ? path.resolve(request.cwd)
              : (workspace.folders[0] ?? fallback);
        const resolved = await resolveProviderExecutable(provider);
        const adapter =
          provider === "claude"
            ? createProviderAdapter(provider, { cwd, ...resolved })
            : new NativeAdapter(provider, { cwd, ...resolved });
        try {
          const ordinary = await adapter.discover(scope);
          if (provider !== "codex" || !(adapter instanceof NativeAdapter))
            return ordinary;
          const imported = Object.values(
            this.store.data.completedCodexImports ?? {},
          );
          if (!imported.some((receipt) => receipt.linkedRollout))
            return ordinary;
          const directory =
            scope === "directory" ? await realpath(cwd) : undefined;
          const discovered = new Set(ordinary.map(({ nativeId }) => nativeId));
          for (const { nativeId, linkedRollout } of imported) {
            if (
              !linkedRollout ||
              (directory && linkedRollout.cwd !== directory) ||
              discovered.has(nativeId)
            )
              continue;
            // A stale provider index row after removal is not a saved session.
            try {
              if (
                !(await lstat(linkedRollout.path)).isFile() ||
                (await realpath(linkedRollout.path)) !== linkedRollout.path
              )
                continue;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
              continue;
            }
            const result = await adapter.codexDiscoverImportedThread(
              nativeId,
              linkedRollout.path,
              linkedRollout.cwd,
            );
            if (result) {
              ordinary.push(result);
              discovered.add(nativeId);
            }
          }
          return ordinary;
        } finally {
          await adapter.dispose();
        }
      }

      case "conversation.handoff":
        return this.handoffConversation(requiredString(request, "id"));

      case "conversation.reclaim":
        return this.reclaimConversation(requiredString(request, "id"));

      case "conversation.rename":
        return this.store.change(() => {
          const conversation = this.store.conversation(
            requiredString(request, "id"),
          );
          const name = requiredString(request, "name").trim();
          if (!name || name.length > 255)
            throw new Error("Name must contain 1-255 characters");
          this.store.edit(conversation, () => {
            conversation.displayName = name;
          });
          return { id: conversation.id, name };
        });

      case "conversation.composer": {
        if (request.confirmCommittedDraft === true) {
          if (!trustedUi || this.runtime !== "desktop")
            throw new Error("Open the local Cod chat to check its saved draft");
          return this.store.serialize(() => {
            const workspace = this.store.workspace(
              requiredString(request, "workspace"),
            );
            const pane = this.store.pane(
              workspace,
              requiredString(request, "paneId"),
            );
            if (
              pane.kind !== "conversation" ||
              this.store.conversation(pane.conversationId).transfer
            )
              return null;
            const draft = workspace.chatDrafts?.[pane.id];
            return typeof request.writer === "string" &&
              typeof request.expectedVersion === "string" &&
              draft?.writer === request.writer &&
              draft.text === request.text &&
              Boolean(draft.version) &&
              draft.version !== request.expectedVersion &&
              !draft.localDraft &&
              !draft.images?.length &&
              !draft.skills?.length
              ? { version: draft.version }
              : null;
          });
        }
        const versioned =
          trustedUi ||
          (typeof request.expectedVersion === "string" &&
            typeof request.writer === "string" &&
            request.writer.length <= 64);
        const textOnly = versioned && request.images === undefined;
        const save =
          textOnly && request.parkSubmitted === undefined
            ? (mutation: () => unknown) =>
                this.store.changeDraft(
                  `composer:${requiredString(request, "workspace")}:${requiredString(request, "paneId")}`,
                  mutation,
                )
            : (mutation: () => unknown) => this.store.change(mutation);
        const result = await save(() => {
          const workspace = this.store.workspace(
            requiredString(request, "workspace"),
          );
          const pane = this.store.pane(
            workspace,
            requiredString(request, "paneId"),
          );
          if (
            pane.kind === "conversation" &&
            this.store.conversation(pane.conversationId).transfer
          )
            throw new Error("Resolve the pending move to Linux first");
          if (
            pane.kind !== "conversation" &&
            !(pane.kind === "document" && !pane.filePath)
          )
            throw new Error("Not a chat composer");
          const previous = workspace.chatDrafts?.[pane.id];
          const following =
            typeof request.following === "string" &&
            request.following === request.expectedVersion &&
            typeof request.writer === "string";
          const ownSubmittedVersion =
            previous &&
            !previous.localDraft &&
            previous.clearedFromVersion !== undefined &&
            previous.clearedFromVersion === request.expectedVersion &&
            typeof request.writer === "string" &&
            previous.writer === request.writer;
          if (
            versioned &&
            (request.saveConflict !== true || following) &&
            !ownSubmittedVersion &&
            typeof request.expectedVersion === "string" &&
            request.expectedVersion !== (previous?.version ?? "")
          )
            return {
              paneId: pane.id,
              conflict: true,
              draft: previous ?? { text: "" },
            };
          const text = typeof request.text === "string" ? request.text : "";
          if (text.length > maximumMessageLength)
            throw new Error("Composer draft is too long");
          const images =
            request.images === undefined
              ? (workspace.chatDrafts?.[pane.id]?.images ?? [])
              : this.validateImages(request.images);
          const skills = this.validateSkills(request.skills);
          const provider =
            request.provider === undefined
              ? previous?.provider
              : providerId(request);
          workspace.chatDrafts ??= {};
          if (
            versioned &&
            request.saveConflict === true &&
            !(following && ownSubmittedVersion)
          ) {
            if (!previous)
              throw new Error("Conflicting draft is no longer available");
            if (
              following &&
              previous.localDraft &&
              this.followingDrafts.get(previous.localDraft) !== request.writer
            )
              return { paneId: pane.id, conflict: true, draft: previous };
            // A third writer displaced the submitted text before admission.
            // Keep the existing two draft slots for their edit and the next
            // draft. Only an explicit Continue queue can release this copy.
            if (
              request.parkSubmitted !== undefined &&
              request.submittedVersion !== previous.version
            ) {
              if (!trustedUi || pane.kind !== "conversation")
                throw new Error("Recover the unsent message from its chat");
              const chat = this.store.conversation(pane.conversationId);
              const id = requiredString(request, "submittedId");
              if (!chat.queuedMessages?.some((message) => message.id === id)) {
                const submitted = requiredString(request, "parkSubmitted");
                if (
                  !submitted.trim() ||
                  submitted.length > maximumMessageLength ||
                  parseProviderCommand(submitted, chat.provider) ||
                  (chat.queuedMessages?.length ?? 0) >= 100
                )
                  throw new Error("The conflicting draft changed");
                this.store.appendQueuedMessage(chat, {
                  id,
                  text: submitted,
                  status: "queued",
                });
                this.store.edit(chat, () => {
                  chat.queuePaused = true;
                });
              }
            }
            workspace.chatDrafts[pane.id] = {
              ...previous,
              localDraft: {
                text,
                ...(provider ? { provider } : {}),
                ...(skills.length ? { skills } : {}),
                ...(request.images === undefined
                  ? {
                      images:
                        previous.localDraft?.images ?? previous.images ?? [],
                    }
                  : { images }),
              },
            };
            // A reloaded renderer can edit the second draft before the
            // original request arrives. Keep only the existing owner binding.
            const priorWriter =
              previous.localDraft &&
              this.followingDrafts.get(previous.localDraft);
            if (
              following ||
              (priorWriter &&
                priorWriter === request.followingWriter &&
                previous.version === request.expectedVersion)
            )
              this.followingDrafts.set(
                workspace.chatDrafts[pane.id].localDraft!,
                following ? (request.writer as string) : priorWriter!,
              );
            return {
              paneId: pane.id,
              version: previous.version,
              conflictSaved: true,
            };
          }
          const version = randomUUID();
          const previousProvider = previous?.provider ?? "codex";
          const selectedProvider = provider ?? "codex";
          let inactiveSelections = { ...previous?.inactiveSelections };
          let initialSelection = previous?.initialSelection;
          if (selectedProvider !== previousProvider) {
            if (previousProvider === "kimi" || selectedProvider === "kimi") {
              initialSelection = undefined;
              inactiveSelections = {};
            } else {
              if (initialSelection)
                inactiveSelections[previousProvider] = initialSelection;
              initialSelection = inactiveSelections[selectedProvider];
              delete inactiveSelections[selectedProvider];
            }
          }
          workspace.chatDrafts[pane.id] = {
            text,
            version,
            ...(previous?.cwd ? { cwd: previous.cwd } : {}),
            ...(initialSelection ? { initialSelection } : {}),
            ...(Object.keys(inactiveSelections).length
              ? { inactiveSelections }
              : {}),
            ...(!versioned && previous?.localDraft
              ? { localDraft: previous.localDraft }
              : {}),
            ...(versioned &&
            typeof request.writer === "string" &&
            request.writer.length <= 64
              ? { writer: request.writer }
              : {}),
            ...(provider ? { provider } : {}),
            ...(skills.length ? { skills } : {}),
            ...(images.length ? { images } : {}),
          };
          return { paneId: pane.id, version };
        });
        // Partial draft writes do not publish state. Keep a paired desktop's
        // cached conflict copy current across renderer reloads.
        if (
          this.runtime === "workspace-host" &&
          textOnly &&
          request.saveConflict === true
        )
          this.store.notify(true);
        return result;
      }

      case "conversation.acknowledge":
        return this.store.acknowledgeConversation(
          requiredString(request, "id"),
        );

      case "conversation.events":
        return conversationEvents(
          this.store.data,
          this.store.conversation(requiredString(request, "id")),
        );
      case "conversation.icon": {
        const chat = this.store.conversation(requiredString(request, "id"));
        const result = {
          id: chat.id,
          color: this.store.iconColor(chat, request),
        };
        if (request.color !== undefined || request.clear !== undefined)
          this.store.notify();
        return result;
      }

      case "conversation.report-status":
        return this.store.change(() => {
          const conversation = this.store.conversation(
            requiredString(request, "id"),
          );
          const status = requiredString(request, "status");
          if (
            !["working", "waiting", "review", "ready", "failed"].includes(
              status,
            )
          )
            throw new Error("Unsupported task status");
          const hook = request.source === "hook";
          if (
            hook &&
            (conversation.taskStatus === "review" ||
              isNativeApprovalReport(conversation, status, request.context))
          )
            return { id: conversation.id, taskStatus: conversation.taskStatus };
          this.store.edit(conversation, () => {
            conversation.taskStatus = status as ConversationState["taskStatus"];
            conversation.taskStatusSource = hook ? "hook" : "explicit";
            conversation.taskStatusContext =
              typeof request.context === "string"
                ? request.context.slice(0, 1000)
                : undefined;
            conversation.taskStatusUpdatedAt = new Date().toISOString();
          });
          return { id: conversation.id, taskStatus: conversation.taskStatus };
        });

      case "conversation.codex-readiness": {
        const workspace = this.store.workspace(
          requiredString(request, "workspace"),
        );
        const pane = this.store.pane(
          workspace,
          requiredString(request, "paneId"),
        );
        const cwd =
          pane.kind === "conversation"
            ? this.store.conversation(pane.conversationId).cwd
            : this.draftCwd(workspace, pane.id);
        return { available: await codexExecutableAvailable(cwd) };
      }

      case "conversation.draft-options":
      case "conversation.draft-option":
        return this.draftOptions(
          request,
          request.op === "conversation.draft-option",
        );

      case "conversation.options": {
        const conversation = this.store.conversation(
          requiredString(request, "id"),
        );
        if (conversation.status === "failed")
          throw new Error("Conversation failed. Send explicitly to retry.");
        return (await this.ensureController(conversation)).getOptions();
      }

      case "conversation.option": {
        if (request.option !== "model" && request.option !== "reasoning")
          throw new Error("Unknown provider option");
        const conversation = this.store.conversation(
          requiredString(request, "id"),
        );
        const claude = conversation.provider === "claude";
        if (claude) this.reserve(conversation.id);
        try {
          const adapter = await this.ensureController(conversation);
          const result = await adapter.setOption({
            option: request.option,
            value: requiredString(request, "value"),
          });
          if (claude) {
            this.assertCurrent(conversation);
            conversation.claudeSelection = result.pending;
            this.store.schedulePersist(true);
          } else if (conversation.initialSelection) {
            conversation.initialSelection = adapter.getSelection();
            this.store.schedulePersist(true);
          }
          return result;
        } finally {
          if (claude) this.release(conversation.id);
        }
      }

      case "conversation.start":

      case "conversation.create":
        return this.createConversation(request, false);

      case "conversation.resume":
        return this.createConversation(request, true);

      case "conversation.send": {
        const result = await this.sendConversation(
          request,
          false,
          localDesktopSocket ? "local-desktop-socket" : trustedUi,
        );
        // Admission can promote a following draft before its snapshot reaches
        // the desktop. Return only this writer's exact version transition.
        if (
          typeof request.writer !== "string" ||
          typeof request.draftVersion !== "string"
        )
          return result;
        const chat = this.store.data.conversations.find(
          (c) => c.id === result.id,
        );
        const draft =
          chat &&
          this.store.data.workspaces.find((w) => w.id === chat.workspaceId)
            ?.chatDrafts?.[chat.paneId];
        return draft?.writer === request.writer &&
          draft.clearedFromVersion === request.draftVersion &&
          draft.text &&
          !draft.localDraft
          ? { ...result, promotedDraftVersion: draft.version }
          : result;
      }

      case "conversation.send-tool-result":
        return this.sendToolResult(request);

      case "conversation.answer-question":
        return this.answerQuestion(request);

      case "conversation.messenger-call":
        return this.messenger.call(
          request.token,
          request.source,
          request.input,
        );
      case "conversation.messenger-stop":
        return this.messenger.stop(request.token, request.source);

      case "conversation.messenger-answer":
        if (!trustedUi) throw new Error("Answer from the chat in Cod");
        return this.answerMessenger(request);

      case "conversation.messenger-image":
        if (!trustedUi) throw new Error("View the image in Cod");
        return this.store.readMessengerImage(
          requiredString(request, "id"),
          requiredString(request, "message"),
          requiredString(request, "image"),
        );

      case "conversation.attachment":
        if (!trustedUi) throw new Error("View the image in Cod");
        return this.store.readAttachment(request);

      case "conversation.check-steer":
        return this.checkSteeredMessage(request);

      case "conversation.check-delivery":
        if (!trustedUi) throw new Error("Check delivery from the chat in Cod");
        return this.checkQueuedCodexSubmission(request);

      case "conversation.retry-post": {
        if (!trustedUi)
          throw new Error("Retry the message from the chat in Cod");
        const id = requiredString(request, "id");
        const messageId = requiredString(request, "messageId");
        const conversation = this.store.conversation(id);
        const message = conversation.queuedMessages?.[0];
        if (
          message?.id === messageId &&
          isPausedCodexPost(conversation, message)
        ) {
          const nativeId = conversation.nativeId;
          const workspaceId = conversation.workspaceId;
          const adapter = await this.ensureController(conversation, true);
          if (
            !this.isCurrent(conversation) ||
            this.controllers.get(id) !== adapter ||
            conversation.workspaceId !== workspaceId ||
            conversation.nativeId !== nativeId ||
            adapter.nativeId !== nativeId ||
            !(await this.drainQueue(id, messageId))
          )
            throw new Error("This message could not be retried yet");
          return { id, messageId };
        }
        if (
          conversation.provider !== "codex" ||
          message?.id !== messageId ||
          message.status !== "uncertain" ||
          !message.codexSubmission?.absent ||
          message.steering ||
          message.pageId ||
          message.codexSubmission.nativeId !== conversation.nativeId ||
          message.codexSubmission.workspaceId !== conversation.workspaceId
        )
          throw new Error("Cod has not confirmed that this message was unsent");
        const adapter = await this.ensureController(conversation, true);
        if (
          !(adapter instanceof NativeAdapter) ||
          !adapter.supportsQueuedReceiptReadback()
        )
          throw new Error("This message could not be retried yet");
        const status = await this.readQueuedCodexSubmission(
          conversation,
          message,
          adapter,
        );
        if (status === "delivered") return { id, messageId, status };
        if (status !== "absent" || !(await this.drainQueue(id, messageId)))
          throw new Error("This message could not be retried yet");
        return { id, messageId };
      }

      case "conversation.queue-edit":
      case "conversation.queue-remove":
        return this.store
          .change(() => {
            const conversation = this.store.conversation(
              requiredString(request, "id"),
            );
            const message = conversation.queuedMessages?.find(
              (m) => m.id === requiredString(request, "messageId"),
            );
            if (!message) throw new Error("Queued message not found");
            if (message.pageId)
              throw new Error("A queued page response is read-only");
            if (message.status === "sending" || message.steering)
              throw new Error(
                "Check the follow-up delivery before changing this message",
              );
            if (request.op === "conversation.queue-remove") {
              if (message.codexSubmission && !message.codexSubmission.absent)
                throw new Error(
                  "Check the message delivery before discarding it",
                );
              this.store.removeQueuedMessage(conversation, message);
            } else {
              if (message.status !== "queued")
                throw new Error(
                  "Delivery is uncertain; inspect native history before resending",
                );
              const text =
                typeof request.text === "string" ? request.text : message.text;
              if (
                text.length > maximumMessageLength ||
                parseProviderCommand(text, conversation.provider)
              )
                throw new Error("Invalid queued prompt");
              const images =
                request.images === undefined
                  ? message.images
                  : this.validateImages(request.images);
              if (!text.trim() && !images?.length)
                throw new Error("Message must not be blank");
              this.store.edit(message, () => {
                delete message.resumeAfterReconnect;
                message.text = text;
                message.editing = request.editing === true;
                message.images = images;
                if (request.skills !== undefined)
                  message.skills = this.validateSkills(request.skills);
              });
            }
            return { id: conversation.id, messageId: message.id };
          })
          .then((result) => {
            this.scheduleQueue(result.id);
            return result;
          });
      case "conversation.queue-resume": {
        const conversation = this.store.conversation(
          requiredString(request, "id"),
        );
        if (conversation.queuedMessages?.some((m) => m.status !== "queued"))
          throw new Error(
            "Resolve the uncertain message before continuing the queue",
          );
        await this.ensureController(conversation);
        await this.store.changeConversation(conversation, () => {
          conversation.queuePaused = false;
          delete conversation.queueStopped;
          conversation.error = undefined;
        });
        this.scheduleQueue(conversation.id);
        return { id: conversation.id };
      }

      case "conversation.interrupt":
        return this.interruptConversation(requiredString(request, "id"));

      case "conversation.permission":
        return this.answerPermission(request);

      case "conversation.native-inspect": {
        const section = requiredString(request, "section");
        if (
          !["status", "skills", "plugins", "config", "agents"].includes(section)
        )
          throw new Error("Unknown native inspection section");
        const adapter = await this.ensureController(
          this.store.conversation(requiredString(request, "id")),
        );
        return adapter.inspect(
          section as import("../providers/inspection").InspectionSection,
        );
      }
      case "conversation.earlier-history":
        return this.earlierHistory(requiredString(request, "id"));
      case "conversation.history-output":
        return this.historyOutput(
          requiredString(request, "id"),
          requiredString(request, "toolId"),
        );
      case "conversation.inspect":
        return structuredClone(
          this.store.conversation(requiredString(request, "id")),
        );

      default:
        throw new Error("Unknown conversation operation");
    }
  }

  private trackDetachedTurn(conversation: ConversationState): void {
    this.activeTurns.add(conversation.id);
    this.externalTurns.add(conversation.id);
    const turn = conversation.turns?.at(-1);
    if (!turn || turn.finishedAt) return;
    const start =
      performance.now() - Math.max(0, Date.now() - Date.parse(turn.startedAt));
    this.turnClocks.set(conversation.id, {
      id: turn.id,
      start,
      worked: turn.durationMs ?? 0,
      workingStart:
        conversation.status === "working"
          ? start + (turn.elapsedMs ?? 0)
          : undefined,
    });
  }

  async restoreInterrupted(): Promise<void> {
    await Promise.all(
      this.store.data.conversations.map(async (conversation) => {
        const active =
          ["starting", "working", "waiting"].includes(conversation.status) ||
          hasRunningBackground(conversation);
        const parked = conversation.queuePaused
          ? undefined
          : this.parkedCodexPost(conversation);
        if (conversation.queuedMessages?.length) {
          if (!hasOnlyCodexPosts(conversation) || conversation.queueStopped)
            conversation.queuePaused = true;
          for (const message of conversation.queuedMessages)
            if (message.status === "sending") message.status = "uncertain";
        }
        if (conversation.provider === "claude")
          await this.reconcileClaudeFollowup(conversation);
        if (conversation.claudeSubmission) {
          try {
            await this.recoverClaudeSubmission(conversation);
          } catch (error) {
            conversation.status = "failed";
            conversation.error =
              error instanceof Error ? error.message : String(error);
            return;
          }
        }
        const cursor = conversation.detachedOwner;
        if (cursor && this.detached) {
          const turn = conversation.turns?.at(-1);
          if (active && turn && !turn.finishedAt)
            this.trackDetachedTurn(conversation);
          try {
            const adapter = await this.detached.owner.reconnect(
              conversation.id,
              conversation.provider,
              conversation.nativeId,
              cursor,
              (event, recovered, at) => {
                if (this.store.closing) return;
                conversation.detachedOwner = recovered;
                this.providerEvent(conversation.id, event, at);
              },
              ({ activeTurnId }, through) => {
                if (
                  !this.isCurrent(conversation) ||
                  !turn?.messengerOutput ||
                  !turn.finishedAt ||
                  turn.outcome !== "failed" ||
                  !activeTurnId
                )
                  return;
                const receipt = this.detached?.owner.readInitialInput(
                  conversation.id,
                  cursor.generation,
                );
                if (
                  receipt?.turnId !== turn.id ||
                  receipt.nativeId !== conversation.nativeId ||
                  receipt.nativeTurnId !== activeTurnId ||
                  receipt.sequence > through ||
                  !conversation.messages.some(
                    ({ id, turnId, role }) =>
                      id === receipt.inputId &&
                      turnId === turn.id &&
                      role === "user",
                  )
                )
                  return;
                // The exact accepted turn is still live. Recover its clock
                // before replay so native text stays in that managed turn.
                delete turn.finishedAt;
                delete turn.outcome;
                this.trackDetachedTurn(conversation);
                this.store.scheduleConversationCheckpoint(conversation.id);
              },
            );
            this.controllers.set(conversation.id, adapter);
            await this.restoreDetachedPlainPosts(
              conversation,
              cursor.generation,
              cursor.generation,
            );
            await this.restoreDetachedMediaFinals(
              conversation,
              cursor.generation,
              cursor.generation,
            );
            if (!adapter.activeTurnIdentity()) {
              const stop = readDetachedStop(
                this.store.directory,
                conversation.id,
                cursor.generation,
              );
              if (
                stop &&
                this.claimDetachedStop(conversation, cursor.generation, stop)
              ) {
                this.finishTurn(conversation, "completed", stop.completedAt);
                this.activeTurns.delete(conversation.id);
                this.externalTurns.delete(conversation.id);
                conversation.status = "ready";
                this.store.schedulePersist(true);
              }
            }
            if (
              adapter.activeTurnIdentity() &&
              (!this.activeTurns.has(conversation.id) ||
                !["working", "waiting"].includes(conversation.status) ||
                conversation.error !== undefined)
            ) {
              // The connected owner can have a live turn after the saved
              // desktop turn ended. Preserve completed history and track the
              // recovered turn without releasing or replacing its controller.
              if (conversation.status !== "waiting")
                conversation.status = conversation.pendingPermissions.length
                  ? "waiting"
                  : "working";
              if (!this.activeTurns.has(conversation.id))
                this.trackDetachedTurn(conversation);
              conversation.error = undefined;
              this.store.schedulePersist(true);
            }
            return;
          } catch (error) {
            if (error instanceof LocalOwnerUnavailable) {
              this.recoverDetachedInitialInput(conversation);
              delete conversation.detachedOwner;
              await this.restoreDetachedPlainPosts(
                conversation,
                cursor.generation,
                undefined,
              );
              if (this.detachedMessengerEnabled(conversation)) {
                try {
                  const journal = this.detached.owner.readMessengerQuestion(
                    conversation.id,
                    cursor.generation,
                  );
                  if (
                    journal &&
                    this.detachedMessengerEnabled(
                      conversation,
                      journal.question.turnId,
                    ) &&
                    this.messenger.ledger.recoverDetachedQuestion(
                      conversation,
                      cursor,
                      journal,
                    )
                  )
                    this.store.schedulePersist(true);
                } catch {
                  // Malformed journal content cannot replace a saved answer.
                }
                const retired = (conversation.messengerMessages ?? []).filter(
                  (message) =>
                    (message.question || message.questions) &&
                    message.nativeId === conversation.nativeId &&
                    message.detachedOwnerGeneration === cursor.generation &&
                    !message.detachedOwnerUnavailable,
                );
                for (const message of retired)
                  message.detachedOwnerUnavailable = true;
                if (retired.length) this.store.schedulePersist(true);
                try {
                  const mediaImports = await this.restoreDetachedMediaFinals(
                    conversation,
                    cursor.generation,
                    undefined,
                  );
                  const receipt = this.detached.owner.readMessengerFinal(
                    conversation.id,
                    cursor.generation,
                  );
                  const imported =
                    receipt &&
                    this.detachedMessengerEnabled(
                      conversation,
                      receipt.turnId,
                    ) &&
                    (receipt.media
                      ? (mediaImports.get(receipt.messageId) ??
                        (await this.importDetachedMediaFinal(
                          conversation,
                          cursor.generation,
                          receipt,
                          undefined,
                        )))
                      : this.messenger.ledger.importDetachedFinal(
                          conversation,
                          cursor.generation,
                          receipt,
                        ));
                  const waitingMedia = this.hasDetachedMediaCheckpoint(
                    conversation,
                    cursor.generation,
                  );
                  const awaitingPost =
                    waitingMedia ||
                    this.hasDetachedPlainCheckpoint(
                      conversation,
                      cursor.generation,
                    );
                  if (awaitingPost) conversation.detachedOwner = cursor;
                  if (imported) this.store.schedulePersist(true);
                  if (
                    receipt?.turnId === turn?.id &&
                    (imported ||
                      (receipt?.media &&
                        this.hasDetachedMediaCheckpoint(
                          conversation,
                          cursor.generation,
                          receipt.messageId,
                        )))
                  ) {
                    this.finishTurn(conversation, "completed");
                    this.activeTurns.delete(conversation.id);
                    this.externalTurns.delete(conversation.id);
                    conversation.status = awaitingPost ? "failed" : "ready";
                    if (awaitingPost)
                      conversation.error = detachedMediaRecoveryError;
                    else if (
                      receipt?.media ||
                      conversation.error === detachedMediaRecoveryError
                    )
                      delete conversation.error;
                    this.store.schedulePersist(true);
                    return;
                  }
                } catch {
                  // Let the existing owner-loss path report an unresolved turn.
                }
                const stop = readDetachedStop(
                  this.store.directory,
                  conversation.id,
                  cursor.generation,
                );
                if (
                  stop &&
                  this.claimDetachedStop(conversation, cursor.generation, stop)
                ) {
                  this.finishTurn(conversation, "completed", stop.completedAt);
                  this.activeTurns.delete(conversation.id);
                  this.externalTurns.delete(conversation.id);
                  conversation.status = conversation.detachedOwner
                    ? "failed"
                    : "ready";
                  if (conversation.detachedOwner)
                    conversation.error = detachedMediaRecoveryError;
                  else if (conversation.error === detachedMediaRecoveryError)
                    delete conversation.error;
                  this.store.schedulePersist(true);
                  return;
                }
              }
            }
            this.finishTurn(conversation, "failed");
            this.externalTurns.delete(conversation.id);
            this.activeTurns.delete(conversation.id);
          }
        }
        conversation.backgroundActivities =
          backgroundWithUnknownState(conversation);
        if (active) {
          conversation.status = "failed";
          conversation.pendingPermissions = [];
          conversation.error = conversation.detachedOwner
            ? "The detached chat could not reconnect. Quit Cod to stop its owner before resuming."
            : cursor
              ? "Detached session owner stopped; send explicitly to resume the saved conversation."
              : "Turn interrupted by app shutdown; send explicitly to resume.";
          this.addApplicationMessage(conversation, conversation.error);
        }
        if (parked)
          setTimeout(
            () => void this.resumeParkedCodexPost(conversation, parked),
            0,
          );
      }),
    );
    for (const conversation of this.store.data.conversations) {
      this.settleCodexPost(conversation);
      if (!this.canRecoverCodexPosts(conversation)) continue;
      void this.ensureController(conversation)
        .then((adapter) => {
          if (
            !this.canRecoverCodexPosts(conversation) ||
            !this.isCurrent(conversation) ||
            this.controllers.get(conversation.id) !== adapter ||
            adapter.nativeId !== conversation.nativeId
          )
            return;
          this.scheduleQueue(conversation.id);
        })
        .catch(() => undefined);
    }
  }
}
