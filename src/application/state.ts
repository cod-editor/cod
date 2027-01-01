import { codexToolForDisplay } from "../providers/tool-activity.ts";
import { conversationIcon } from "./conversation-icons.ts";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type {
  AppState,
  WorkspaceState,
  PaneState,
  ConversationState,
  OperationRequest,
  QueuedMessage,
} from "../types";
import {
  assertWorkspaceLayout,
  normalizeGroups,
  revealSplit,
  selectGroup,
} from "../workspace-layout.ts";
import { rollbackState } from "../state-rollback.ts";
import { requiredString } from "./request.ts";
import { WorkspaceDatabase } from "./sqlite-state.ts";
import {
  inspectWorkspaceRecovery,
  workspaceRecoverySignature,
} from "./workspace-database-recovery.ts";
import {
  malformedWorkspaceRecords,
  workspaceDatabaseLoadError,
  WorkspaceDatabaseLoadError,
} from "./workspace-database-error.ts";
import type { ImageAttachment } from "../providers/types";
import { codexMessengerQuestionEnded } from "../messenger.ts";
import { conversationAcknowledgement } from "../conversation-actions.ts";
import {
  archiveSummary,
  workspacePaneRowId,
  chatDraftRows,
  workspaceLayout,
  workspaceRows,
  workspaceState,
  type ArchivedWorkspace,
  type ClosedTab,
  type WorkspaceRow,
  type WorkspaceSaveScope,
} from "./sqlite-state-rows.ts";

/** Single owner of application state, transaction ordering and durable snapshots. */
export class ApplicationStateStore {
  readonly bundledProviders = new Set<ConversationState["provider"]>();
  iconColor(chat: ConversationState, request?: OperationRequest) {
    return conversationIcon(
      this.data,
      chat,
      this.bundledProviders.has(chat.provider),
      request,
    );
  }
  readonly data: AppState = {
    workspaces: [],
    activeWorkspaceId: null,
    conversations: [],
    terminals: [],
    browsers: [],
    pinnedSites: [],
    browserDownloads: [],
    drafts: {},
    transferredCodexSessions: [],
    pendingCodexImports: {},
    completedCodexImports: {},
    shownReleaseNotesVersions: [],
  };
  private readonly database: WorkspaceDatabase;
  private readonly unloadedArchives = new WeakSet<ArchivedWorkspace>();
  private readonly attachmentTokens = new WeakMap<ImageAttachment, string>();
  private queue: Promise<unknown> = Promise.resolve();
  private pendingDrafts = new Map<
    string,
    {
      mutation: () => unknown | Promise<unknown>;
      promise: Promise<unknown>;
      finishCoalescing(): void;
    }
  >();
  private scheduledPersist?: {
    timer: NodeJS.Timeout;
    scope: "all" | "browser";
  };
  private conversationCheckpoint?: NodeJS.Timeout;
  private pendingConversations = new Set<string>();
  private notificationTimer?: NodeJS.Timeout;
  private reviewPresentation?: AppState["reviewPresentation"];
  closing = false;
  onDidChange?: (state: AppState) => void;
  beforeNotify?: () => void;
  readonly directory: string;
  constructor(directory: string) {
    this.directory = directory;
    this.database = new WorkspaceDatabase(directory);
  }
  async load(): Promise<void> {
    let saved: Partial<AppState>;
    let originalIndex: Uint8Array | undefined;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      originalIndex = await inspectWorkspaceRecovery(this.directory);
      saved = workspaceState(
        await this.database.request<WorkspaceRow[]>({ operation: "load" }),
      );
      try {
        saved.workspaces?.forEach(assertWorkspaceLayout);
      } catch {
        throw malformedWorkspaceRecords();
      }
      await this.database.request({ operation: "open" });
    } catch (error) {
      await this.database.close().catch(() => undefined);
      const failure = workspaceDatabaseLoadError(error);
      if (failure.kind === "corrupt")
        throw new WorkspaceDatabaseLoadError(failure.kind, failure.message, {
          originalIndex,
          signature: await workspaceRecoverySignature(this.directory),
        });
      throw failure;
    }
    // A crash during upload cannot have started a host import. Only a transfer
    // that reached the commit request can keep the source fenced on restart.
    for (const chat of saved.conversations ?? []) {
      if (chat.transfer?.committing === false) delete chat.transfer;
      // The process that was waiting for this native receipt did not survive.
      // Keep the accepted answer and require reconciliation before another send.
      for (const message of chat.messengerMessages ?? []) {
        if (message.answer?.delivery !== "sending") continue;
        message.answer.delivery = "uncertain";
        if (codexMessengerQuestionEnded(chat, message))
          this.scheduleConversationCheckpoint(chat.id);
      }
    }
    for (const archive of saved.closedWorkspaces ?? [])
      this.unloadedArchives.add(archive);
    Object.assign(this.data, saved, {
      browserDownloads: (saved.browserDownloads ?? []).map((item) => ({
        ...item,
        canResume: false,
        status: ["progressing", "paused"].includes(item.status)
          ? "interrupted"
          : item.status,
      })),
      browsers: (saved.browsers ?? []).map((browser) => ({
        ...browser,
        nativeTabId: undefined,
        httpFallback: undefined,
        certificateOffer: undefined,
        temporaryCertificate: undefined,
        temporaryNavigationBlocked: undefined,
        permissionRequests: undefined,
        addons: undefined,
        visible: false,
        loading: false,
        canGoBack: false,
        canGoForward: false,
      })),
    });
  }

  private async readArchive(
    record: ArchivedWorkspace,
  ): Promise<ArchivedWorkspace> {
    if (!this.unloadedArchives.has(record)) return structuredClone(record);
    const archive = await this.database.request<ArchivedWorkspace | undefined>({
      operation: "read",
      kind: "archive",
      id: record.workspace.id,
    });
    if (!archive) throw new Error("Workspace archive is missing");
    return archive;
  }

  async closedTab(workspaceId: string, tab: ClosedTab): Promise<ClosedTab> {
    if (tab.pane.kind !== "conversation" || tab.conversation) return tab;
    const conversation = await this.database.request<
      ConversationState | undefined
    >({
      operation: "read",
      kind: "closed-chat",
      id: workspacePaneRowId(workspaceId, tab.pane.id),
    });
    return conversation ? { ...tab, conversation } : tab;
  }

  async workspaceWithClosedChats(
    workspace: WorkspaceState,
  ): Promise<WorkspaceState> {
    if (!workspace.closedTabs?.some(({ pane }) => pane.kind === "conversation"))
      return workspace;
    return {
      ...workspace,
      closedTabs: await Promise.all(
        workspace.closedTabs.map((tab) => this.closedTab(workspace.id, tab)),
      ),
    };
  }

  async archivedWorkspace(id?: string): Promise<ArchivedWorkspace | undefined> {
    const archive =
      id === undefined
        ? this.data.closedWorkspaces?.at(-1)
        : this.data.closedWorkspaces?.find(
            ({ workspace }) => workspace.id === id,
          );
    return archive && this.readArchive(archive);
  }

  async fullSnapshot(): Promise<AppState> {
    return this.serialize(async () => {
      const state = this.snapshot();
      const [workspaces, archives] = await Promise.all([
        Promise.all(
          state.workspaces.map((workspace) =>
            this.workspaceWithClosedChats(workspace),
          ),
        ),
        Promise.all(
          (this.data.closedWorkspaces ?? []).map((archive) =>
            this.readArchive(archive),
          ),
        ),
      ]);
      return { ...state, workspaces, closedWorkspaces: archives };
    });
  }

  private async commitDraft(
    mutation: () => unknown | Promise<unknown>,
  ): Promise<unknown> {
    // Draft edits replace the draft value. The current layout and large
    // attachments are shared with rollback until the write succeeds.
    const before = this.data.workspaces.map((workspace) => ({
      workspace,
      drafts: workspace.chatDrafts ? { ...workspace.chatDrafts } : undefined,
    }));
    try {
      const result = await mutation();
      const rows: WorkspaceRow[] = [];
      for (const { workspace, drafts } of before) {
        const current = workspace.chatDrafts ?? {};
        for (const pane of new Set([
          ...Object.keys(drafts ?? {}),
          ...Object.keys(current),
        ])) {
          if (current[pane] === drafts?.[pane]) continue;
          rows.push(
            ...chatDraftRows(
              workspacePaneRowId(workspace.id, pane),
              current[pane],
              drafts?.[pane],
            ),
          );
        }
      }
      if (rows.length)
        await this.database.request({
          operation: "save",
          scope: "partial",
          rows,
        });
      return result;
    } catch (error) {
      for (const { workspace, drafts } of before) workspace.chatDrafts = drafts;
      throw error;
    }
  }
  private projectImages(
    images: ImageAttachment[] | undefined,
    coordinates: Omit<
      NonNullable<ImageAttachment["read"]>,
      "token" | "encodedLength"
    >,
  ): ImageAttachment[] | undefined {
    return images?.map((image) => {
      let token = this.attachmentTokens.get(image);
      if (!token) {
        token = randomUUID();
        this.attachmentTokens.set(image, token);
      }
      return {
        ...image,
        data: "",
        read: { ...coordinates, token, encodedLength: image.data.length },
      };
    });
  }

  private projectDraft(
    draft: NonNullable<WorkspaceState["chatDrafts"]>[string],
    workspace: string,
    paneId: string,
  ): typeof draft {
    return {
      ...draft,
      images: this.projectImages(draft.images, { workspace, paneId }),
      ...(draft.localDraft && {
        localDraft: {
          ...draft.localDraft,
          images: this.projectImages(draft.localDraft.images, {
            workspace,
            paneId,
          }),
        },
      }),
    };
  }

  readAttachment(request: OperationRequest): string {
    const workspace = this.workspace(requiredString(request, "workspace"));
    const pane = workspace.panes.find(({ id }) => id === request.paneId);
    if (!pane) throw new Error("Attachment is no longer available");
    const token = requiredString(request, "token");
    const match = (images: ImageAttachment[] | undefined) =>
      images?.find((image) => this.attachmentTokens.get(image) === token);
    let image: ImageAttachment | undefined;
    if (request.message === undefined && request.queued === undefined) {
      const draft = workspace.chatDrafts?.[pane.id];
      image = match(draft?.images) ?? match(draft?.localDraft?.images);
    } else if (pane.kind === "conversation") {
      const conversation = this.data.conversations.find(
        ({ id, workspaceId, paneId }) =>
          id === pane.conversationId &&
          workspaceId === workspace.id &&
          paneId === pane.id,
      );
      if (typeof request.message === "string" && request.queued === undefined) {
        image = match(
          conversation?.messages.find(({ id }) => id === request.message)
            ?.images,
        );
      } else if (
        typeof request.queued === "string" &&
        request.message === undefined
      ) {
        image = match(
          conversation?.queuedMessages?.find(({ id }) => id === request.queued)
            ?.images,
        );
      }
    }
    if (!image) throw new Error("Attachment is no longer available");
    return image.data;
  }

  snapshot(visibleConversationsOnly = false): AppState {
    this.data.workspaces.forEach(normalizeGroups);
    if (!visibleConversationsOnly) return structuredClone(this.data);
    const workspace = this.data.workspaces.find(
      (item) => item.id === this.data.activeWorkspaceId,
    );
    const visiblePanes = new Set(
      workspace?.groups
        ?.filter((group) => !group.hidden)
        .map((group) => group.activePaneId),
    );
    return structuredClone({
      ...this.data,
      pendingCodexImports: undefined,
      completedCodexImports: undefined,
      transferredCodexSessions: undefined,
      shownReleaseNotesVersions: undefined,
      reviewPresentation: this.reviewPresentation,
      // Editors read their resource through file.read; unrelated navigation does
      // not need every open or recoverable file buffer's text.
      drafts: {},
      workspaces: this.data.workspaces.map((item) => ({
        ...item,
        chatDrafts:
          item.chatDrafts &&
          Object.fromEntries(
            Object.entries(item.chatDrafts).map(([paneId, draft]) => [
              paneId,
              this.projectDraft(draft, item.id, paneId),
            ]),
          ),
        // Reopening a closed tab restores its conversation from the owner.
        closedTabs: item.closedTabs?.map(
          ({ conversation: _conversation, ...tab }) => tab,
        ),
      })),
      // Terminal views hydrate through terminal.inspect and receive sequenced output events.
      terminals: this.data.terminals.map((terminal) => ({
        ...terminal,
        output: "",
      })),
      conversations: this.data.conversations.map((conversation) => {
        const coordinates = {
          workspace: conversation.workspaceId,
          paneId: conversation.paneId,
        };
        const queuedMessages = conversation.queuedMessages?.map((message) => ({
          ...message,
          images: this.projectImages(message.images, {
            ...coordinates,
            queued: message.id,
          }),
        }));
        if (
          conversation.workspaceId === workspace?.id &&
          visiblePanes.has(conversation.paneId)
        )
          return {
            ...conversation,
            iconColor: this.iconColor(conversation),
            queuedMessages,
            tools:
              conversation.provider === "codex"
                ? conversation.tools.map((tool) => ({
                    ...tool,
                    details: codexToolForDisplay(tool.details),
                  }))
                : conversation.tools,
            messages: conversation.messages.map((message) =>
              message.images?.length
                ? {
                    ...message,
                    images: this.projectImages(message.images, {
                      ...coordinates,
                      message: message.id,
                    }),
                  }
                : message,
            ),
          };
        // Hidden tabs need their label and attention state, not their complete
        // transcript, tool output or image payload on every navigation update.
        const first = conversation.messages.find(
          (message) => message.role === "user",
        );
        return {
          ...conversation,
          iconColor: this.iconColor(conversation),
          queuedMessages,
          messages: first
            ? [
                {
                  ...first,
                  images: first.images?.map((image) => ({
                    ...image,
                    data: "",
                  })),
                },
              ]
            : [],
          tools: [],
          messengerMessages: undefined,
          turns: undefined,
          backgroundActivities: conversation.backgroundActivities?.map(
            ({ result: _result, ...item }) => item,
          ),
          metadata: undefined,
        };
      }),
      // Closed workspaces are restored by an operation; the renderer only needs
      // their identity for the reopen menu.
      closedWorkspaces: this.data.closedWorkspaces?.map(archiveSummary),
    });
  }
  workspace(id: string): WorkspaceState {
    const workspace = this.data.workspaces.find((item) => item.id === id);
    if (!workspace) throw new Error(`Workspace not found: ${id}`);
    return workspace;
  }
  /** Resolve a stable source, or replace only the blank tab the user selected. */
  openingPane(workspace: WorkspaceState, request: OperationRequest): PaneState {
    if (
      request.focus !== undefined &&
      ![true, false, "true", "false"].includes(request.focus as boolean)
    )
      throw new Error("focus must be true or false");
    if (request.replacePane !== undefined && request.sourcePane !== undefined)
      throw new Error("Choose replacePane or sourcePane, not both");
    const id = request.replacePane ?? request.sourcePane;
    if (id !== undefined && typeof id !== "string")
      throw new Error("replacePane must be a pane ID");
    const pane =
      id === undefined
        ? this.pane(workspace, workspace.activePaneId)
        : workspace.panes.find((item) => item.id === id);
    if (!pane)
      throw new Error(
        request.sourcePane !== undefined
          ? "The source tab was closed. Choose a tab in the target pane again."
          : "The blank tab was closed. Open a new tab and choose again.",
      );
    if (
      request.replacePane !== undefined &&
      !(pane.kind === "empty" && pane.launcher)
    )
      throw new Error(
        "The blank tab was changed. Open a new tab and choose again.",
      );
    if (request.sourcePane !== undefined) {
      normalizeGroups(workspace);
      const owner = workspace.groups!.find((group) =>
        group.paneIds.includes(pane.id),
      );
      if (!owner || (request.group !== undefined && request.group !== owner.id))
        throw new Error(
          "The source tab moved. Choose a tab in the target pane again.",
        );
    }
    return pane;
  }

  /** Append a fresh tab to its stable source group. */
  insertPane(
    workspace: WorkspaceState,
    pane: PaneState,
    request: OperationRequest,
  ): void {
    if (
      request.focus !== undefined &&
      ![true, false, "true", "false"].includes(request.focus as boolean)
    )
      throw new Error("focus must be true or false");
    normalizeGroups(workspace);
    const group =
      request.group === undefined
        ? workspace.groups!.find((item) =>
            item.paneIds.includes(
              String(request.sourcePane ?? workspace.activePaneId),
            ),
          )
        : workspace.groups!.find((item) => item.id === request.group);
    if (!group) throw new Error("Target group not found");
    const sourceId =
      request.sourcePane === undefined
        ? group.activePaneId
        : requiredString(request, "sourcePane");
    if (!group.paneIds.includes(sourceId))
      throw new Error("The source tab closed or moved");
    if (workspace.panes.some((item) => item.id === pane.id))
      throw new Error("Tab already exists");
    workspace.panes.push(pane);
    group.paneIds.push(pane.id);
    if (request.focus === true || request.focus === "true") {
      group.activePaneId = pane.id;
      selectGroup(workspace, group);
    }
  }
  /** Present material relative to its chat, independent of the active workspace view. */
  presentBesideConversation(
    workspace: WorkspaceState,
    request: OperationRequest,
    pane: PaneState,
  ): void {
    if (
      [request.group, request.sourcePane, request.replacePane].some(
        (value) => value !== undefined,
      )
    )
      throw new Error("Choose a conversation or an explicit tab destination");
    if (
      request.focus !== undefined &&
      ![true, false, "true", "false"].includes(request.focus as boolean)
    )
      throw new Error("focus must be true or false");
    const conversation = this.conversation(
      requiredString(request, "besideConversation"),
    );
    const source = workspace.groups.find((group) =>
      group.paneIds.includes(conversation.paneId),
    );
    if (conversation.workspaceId !== workspace.id || !source)
      throw new Error(
        "The source conversation has no open tab in this workspace",
      );

    this.presentBeside(
      workspace,
      source,
      pane,
      request.focus === true || request.focus === "true",
    );
  }
  presentBeside(
    workspace: WorkspaceState,
    source: WorkspaceState["groups"][number],
    pane: PaneState,
    focus: boolean,
  ) {
    // Moving an already active file in the background would move focus too.
    if (
      !focus &&
      workspace.activePaneId === pane.id &&
      source.id === workspace.activeGroupId
    )
      return;
    revealSplit(workspace);
    const destination = workspace.groups.find((group) => group !== source)!;
    if (!destination.paneIds.includes(pane.id)) {
      const previous = workspace.groups.find((group) =>
        group.paneIds.includes(pane.id),
      );
      if (previous)
        previous.paneIds = previous.paneIds.filter((id) => id !== pane.id);
      else workspace.panes.push(pane);
      destination.paneIds.push(pane.id);
    }
    if (focus || workspace.activeGroupId !== destination.id)
      destination.activePaneId = pane.id;
    if (focus) selectGroup(workspace, destination);
  }
  pane(workspace: WorkspaceState, id: string): PaneState {
    const pane = workspace.panes.find((item) => item.id === id);
    if (!pane) throw new Error(`Pane not found: ${id}`);
    return pane;
  }
  conversation(id: string): ConversationState {
    const conversation = this.data.conversations.find((item) => item.id === id);
    if (!conversation) throw new Error(`Conversation not found: ${id}`);
    return conversation;
  }
  serialize<T>(operation: () => T | Promise<T>): Promise<T> {
    // Any intervening operation is an ordering barrier for draft coalescing.
    this.pendingDrafts.clear();
    const result = this.queue.then(operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
  change<T>(
    mutation: () => T | Promise<T>,
    options: { notify?: boolean; messengerImages?: WorkspaceRow[] } = {},
  ): Promise<T> {
    return this.serialize(() => this.commitChange(mutation, options));
  }
  acknowledgeConversation(id: string): Promise<{ id: string }> {
    return this.serialize(async () => {
      const conversation = this.conversation(id);
      const acknowledgement = conversationAcknowledgement(conversation);
      if (!acknowledgement) return { id };
      // Stage only this conversation row. A failed write never advances the
      // in-memory acknowledgement or restores unrelated live state.
      await this.database.request({
        operation: "save",
        scope: "partial",
        rows: [
          {
            kind: "conversation",
            id,
            position: this.data.conversations.indexOf(conversation),
            body: { ...conversation, ...acknowledgement },
          },
        ],
      });
      const { taskStatusAcknowledgedAt, acknowledgedCompletionRevision } =
        acknowledgement;
      if (taskStatusAcknowledgedAt !== undefined)
        conversation.taskStatusAcknowledgedAt = taskStatusAcknowledgedAt;
      // A native send can acknowledge a newer revision while SQLite commits.
      if (
        acknowledgedCompletionRevision !== undefined &&
        acknowledgedCompletionRevision >
          (conversation.acknowledgedCompletionRevision ?? 0)
      )
        conversation.acknowledgedCompletionRevision =
          acknowledgedCompletionRevision;
      this.notify();
      return { id };
    });
  }
  /** A tab close can update recovery rows and resources, but never chat history. */
  changeTabs<T>(
    mutation: () => T | Promise<T>,
    stillNeeded?: () => boolean,
  ): Promise<T | undefined> {
    return this.serialize(() => {
      if (stillNeeded && !stillNeeded()) return;
      return this.commitChange(mutation, {}, "tabs");
    });
  }
  /** A change confined to open workspace layout cannot mutate closed archives. */
  changeLayout<T>(mutation: () => T): Promise<T> {
    // Keep the draft write first without delaying selection for more edits.
    for (const draft of this.pendingDrafts.values()) draft.finishCoalescing();
    return this.serialize(() => this.commitChange(mutation, {}, "layout"));
  }
  /** Coalesce only consecutive trusted text edits, never across another operation. */
  changeDraft(
    key: string,
    mutation: () => unknown | Promise<unknown>,
  ): Promise<unknown> {
    const pending = this.pendingDrafts.get(key);
    if (pending) {
      pending.mutation = mutation;
      return pending.promise;
    }
    let finishCoalescing!: () => void;
    const coalesced = new Promise<void>((resolve) => {
      finishCoalescing = resolve;
    });
    const entry = {
      mutation,
      promise: Promise.resolve() as Promise<unknown>,
      finishCoalescing,
    };
    entry.promise = this.serialize(async () => {
      const timer = setTimeout(finishCoalescing, 150);
      await coalesced;
      clearTimeout(timer);
      if (this.pendingDrafts.get(key) === entry) this.pendingDrafts.delete(key);
      return this.commitDraft(entry.mutation);
    });
    this.pendingDrafts.set(key, entry);
    return entry.promise;
  }
  // Conversation objects also receive provider events outside the operation queue.
  // Roll back only assignments made in this synchronous edit, and keep later
  // assignments from the owning controller.
  private rollbackEdits?: (() => void)[];
  edit<T>(record: object, mutation: () => T): T {
    const edits = this.rollbackEdits;
    if (!edits) throw new Error("A state edit requires a transaction");
    const fields = record as Record<string, unknown>;
    const before = { ...fields };
    try {
      return mutation();
    } finally {
      const after = { ...fields };
      for (const key of new Set([
        ...Object.keys(before),
        ...Object.keys(after),
      ])) {
        const had = Object.hasOwn(before, key);
        const has = Object.hasOwn(after, key);
        if (had === has && Object.is(before[key], after[key])) continue;
        const written = after[key];
        const previous = before[key];
        const writtenLength = Array.isArray(written)
          ? written.length
          : undefined;
        edits.push(() => {
          if (
            Object.hasOwn(fields, key) !== has ||
            !Object.is(fields[key], written)
          )
            return;
          // Provider callbacks can append to a replaced list while SQLite saves.
          const appended =
            writtenLength === undefined
              ? []
              : (written as unknown[]).slice(writtenLength);
          if (appended.length) {
            fields[key] = [
              ...(Array.isArray(previous) ? previous : []),
              ...appended,
            ];
          } else if (had) fields[key] = previous;
          else delete fields[key];
        });
      }
    }
  }
  appendQueuedMessage(
    conversation: ConversationState,
    message: QueuedMessage,
  ): void {
    const edits = this.rollbackEdits;
    if (!edits) throw new Error("A queue edit requires a transaction");
    const previousQueue = conversation.queuedMessages;
    const queue = (conversation.queuedMessages ??= []);
    queue.push(message);
    edits.push(() => {
      const current = conversation.queuedMessages;
      const index = current?.indexOf(message) ?? -1;
      if (!current || index === -1) return;
      current.splice(index, 1);
      if (!previousQueue && !current.length) delete conversation.queuedMessages;
    });
  }
  removeQueuedMessage(
    conversation: ConversationState,
    message: QueuedMessage,
  ): void {
    const edits = this.rollbackEdits;
    if (!edits) throw new Error("A queue edit requires a transaction");
    const queue = conversation.queuedMessages!;
    const index = queue.indexOf(message);
    const following = queue.slice(index + 1);
    conversation.queuedMessages = queue.filter((entry) => entry !== message);
    edits.push(() => {
      const current = (conversation.queuedMessages ??= []);
      if (current.some(({ id }) => id === message.id)) return;
      const next = current.findIndex((entry) => following.includes(entry));
      current.splice(next === -1 ? current.length : next, 0, message);
    });
  }
  changeConversation<T>(
    conversation: ConversationState,
    mutation: () => T,
  ): Promise<T> {
    return this.change(() => this.edit(conversation, mutation));
  }
  changeConversationAndDraft<T>(
    conversation: ConversationState,
    mutation: () => T,
  ): Promise<T> {
    return this.serialize(() => {
      const { id, paneId, workspaceId } = conversation;
      const previous = this.workspace(workspaceId).chatDrafts?.[paneId];
      return this.commitChange(() => this.edit(conversation, mutation), {
        save: () => {
          const draft = this.workspace(workspaceId).chatDrafts?.[paneId];
          const rows: WorkspaceRow[] = [
            {
              kind: "conversation",
              id,
              position: this.data.conversations.indexOf(conversation),
              body: conversation,
            },
          ];
          if (draft !== previous)
            rows.push(
              ...chatDraftRows(
                workspacePaneRowId(workspaceId, paneId),
                draft,
                previous,
              ),
            );
          // Commit the queue and draft together without consuming other chat checkpoints.
          return this.database.request({
            operation: "save",
            scope: "partial",
            rows,
          });
        },
      });
    });
  }
  private async commitChange<T>(
    mutation: () => T | Promise<T>,
    options: {
      notify?: boolean;
      messengerImages?: WorkspaceRow[];
      save?: () => Promise<void>;
    },
    scope: WorkspaceSaveScope = "all",
  ): Promise<T> {
    const layoutOnly = scope === "layout";
    this.data.workspaces.forEach(normalizeGroups);
    const before: AppState = structuredClone({
      ...this.data,
      workspaces: layoutOnly
        ? this.data.workspaces.map(workspaceLayout)
        : this.data.workspaces,
      closedWorkspaces: undefined,
      drafts: layoutOnly ? {} : this.data.drafts,
      terminals: this.data.terminals.map((terminal) => ({
        ...terminal,
        output: "",
      })),
      conversations: [],
    });
    // Archive mutations replace the record. Copy only the list so rollback
    // retains unloaded summaries rather than materializing archived payloads.
    before.closedWorkspaces = this.data.closedWorkspaces?.slice();
    if (layoutOnly) {
      before.drafts = this.data.drafts;
      before.workspaces.forEach((workspace, index) => {
        workspace.chatDrafts = this.data.workspaces[index]?.chatDrafts;
        workspace.closedTabs = this.data.workspaces[index]?.closedTabs;
      });
    }
    const original = {
      ...this.data,
      workspaces: [...this.data.workspaces],
      conversations: [...this.data.conversations],
      browsers: [...this.data.browsers],
      terminals: [...this.data.terminals],
    };
    const notify = options.notify !== false;
    const edits: (() => void)[] = [];
    this.rollbackEdits = edits;
    try {
      const result = await mutation();
      // Display layout selections while the existing checkpoint is saved.
      // The operation and subsequent mutations still wait for that checkpoint.
      if (notify && layoutOnly) this.notify();
      if (options.save) await options.save();
      else await this.persist(scope, options.messengerImages);
      if (notify && !layoutOnly) this.notify();
      return result;
    } catch (error) {
      for (const restore of edits.reverse()) restore();
      rollbackState(this.data, before, original);
      // Native events can expose an in-flight mutation while persistence waits.
      // Publish the restored model too, so observers cannot keep a phantom tab/path.
      if (notify) this.notify();
      throw error;
    } finally {
      this.rollbackEdits = undefined;
    }
  }
  presentReview(paneId: string): void {
    this.reviewPresentation = { paneId, token: randomUUID() };
    this.notify();
  }
  notify(coalesce = false): void {
    this.beforeNotify?.();
    if (!coalesce) {
      if (this.notificationTimer) clearTimeout(this.notificationTimer);
      this.notificationTimer = undefined;
      this.onDidChange?.(this.snapshot(true));
      return;
    }
    if (this.notificationTimer || this.closing) return;
    // Streaming events can arrive faster than the UI can consume full snapshots.
    // Snapshot the latest state once per batch, not once per token/tool event.
    this.notificationTimer = setTimeout(() => {
      this.notificationTimer = undefined;
      if (!this.closing) this.onDidChange?.(this.snapshot(true));
    }, 50);
    this.notificationTimer.unref();
  }
  scheduleBrowserPersist(): void {
    this.schedulePersist(false, "browser");
  }
  schedulePersist(immediate = false, scope: "all" | "browser" = "all"): void {
    if (this.closing) return;
    if (this.scheduledPersist) clearTimeout(this.scheduledPersist.timer);
    const pending = this.scheduledPersist?.scope === "all" ? "all" : scope;
    const timer = setTimeout(
      () => {
        this.scheduledPersist = undefined;
        void this.serialize(() => this.persist(pending)).catch((error) =>
          console.error(error),
        );
      },
      immediate ? 0 : 100,
    );
    this.scheduledPersist = { timer, scope: pending };
  }
  scheduleConversationCheckpoint(id: string): void {
    this.pendingConversations.add(id);
    this.armConversationCheckpoint();
  }
  private armConversationCheckpoint(): void {
    if (this.closing || this.conversationCheckpoint) return;
    // Use one deadline for all changed chats, even as deltas keep arriving.
    const checkpoint = setTimeout(() => {
      void this.serialize(() => {
        if (this.conversationCheckpoint !== checkpoint) return;
        this.conversationCheckpoint = undefined;
        return this.persist("conversation");
      }).catch((error) => console.error(error));
    }, 2_000);
    this.conversationCheckpoint = checkpoint;
  }
  private cancelConversationCheckpoint(): void {
    if (this.conversationCheckpoint) clearTimeout(this.conversationCheckpoint);
    this.conversationCheckpoint = undefined;
  }
  beginShutdown(): void {
    this.closing = true;
    this.cancelConversationCheckpoint();
    if (this.scheduledPersist) clearTimeout(this.scheduledPersist.timer);
    this.scheduledPersist = undefined;
  }
  async persist(
    scope: WorkspaceSaveScope | "conversation" = "all",
    messengerImages: WorkspaceRow[] = [],
  ): Promise<void> {
    if (scope === "layout" || scope === "tabs" || scope === "browser")
      return this.saveWorkspace(scope, messengerImages);
    const captured = this.pendingConversations;
    this.pendingConversations = new Set();
    this.cancelConversationCheckpoint();
    try {
      if (scope === "conversation") {
        const rows = this.data.conversations.flatMap(
          (conversation, position) =>
            captured.has(conversation.id)
              ? [
                  {
                    kind: "conversation",
                    id: conversation.id,
                    position,
                    body: conversation,
                  },
                ]
              : [],
        );
        if (rows.length)
          await this.database.request({
            operation: "save",
            scope: "partial",
            rows,
          });
        return;
      }
      await this.saveWorkspace(scope, messengerImages);
    } catch (error) {
      for (const id of captured) this.scheduleConversationCheckpoint(id);
      throw error;
    }
  }
  async readMessengerImage(
    conversationId: string,
    messageId: string,
    id: string,
  ) {
    const message = this.conversation(conversationId).messengerMessages?.find(
      (item) => item.id === messageId,
    );
    if (!message?.images?.some((image) => image.id === id))
      throw new Error("This image is unavailable in the conversation");
    const image = await this.database.request<ImageAttachment | undefined>({
      operation: "read",
      kind: "messenger-image",
      id: JSON.stringify([conversationId, messageId, id]),
    });
    if (!image)
      throw new Error("This image is unavailable in the conversation");
    return image;
  }
  private async saveWorkspace(
    scope: WorkspaceSaveScope,
    messengerImages: WorkspaceRow[],
  ): Promise<void> {
    const savesDrafts = scope === "all" || scope === "tabs";
    const pendingArchives =
      scope === "all"
        ? (this.data.closedWorkspaces?.filter(
            (archive) => !this.unloadedArchives.has(archive),
          ) ?? [])
        : [];
    const rows = workspaceRows(
      savesDrafts
        ? {
            ...this.data,
            terminals: this.data.terminals.map((terminal) => ({
              ...terminal,
              status: "starting",
              pid: 0,
              output: "",
              sequence: 0,
              exitCode: undefined,
              error: undefined,
            })),
          }
        : this.data,
      scope,
    );
    for (const archive of pendingArchives)
      rows.push({
        kind: "archive",
        id: archive.workspace.id,
        position: 0,
        body: archive,
      });
    rows.push(...messengerImages);
    await this.database.request({ operation: "save", scope, rows });
    if (!savesDrafts) return;
    for (const workspace of this.data.workspaces)
      for (const tab of workspace.closedTabs ?? []) delete tab.conversation;
    if (pendingArchives.length)
      this.data.closedWorkspaces = this.data.closedWorkspaces?.map(
        (archive) => {
          if (!pendingArchives.includes(archive)) return archive;
          const summary = archiveSummary(archive);
          this.unloadedArchives.add(summary);
          return summary;
        },
      );
  }

  async close(): Promise<void> {
    await this.database.close();
  }
}
