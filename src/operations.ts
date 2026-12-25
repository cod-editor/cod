import { randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import {
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { readWorkspaceArtifact } from "./artifact-assets";
import { defaultSearchEngine } from "./browser/address";
import { suspendPageResponses } from "./agent-pages/submissions";
import { conversationHandoffReason } from "./conversation-actions";
import { SettingsService } from "./application/settings-service";
import { discoverIntegrationProfiles } from "./agent-plugin";
import { IntegrationApplicationService } from "./application/integration-service";
import {
  WorkspaceApplicationService,
  workspaceContext,
} from "./application/workspace-service";
import { ReviewApplicationService } from "./application/review-service";
import { ConversationApplicationService } from "./application/conversation-service";
import { ConversationTransferService } from "./application/conversation-transfer";
import type {
  BrowserApplicationService,
  BrowserConversationPort,
  RemoteBrowserOpen,
} from "./application/browser-service";
import { FileApplicationService } from "./application/file-service";
import { TerminalApplicationService } from "./application/terminal-service";
import { ApplicationStateStore } from "./application/state";
import { requiredString } from "./application/request";
import { isReviewFeedbackPending } from "./reviews/delivery";
import type { BrowserWindow, Session } from "electron";
import {
  desktopWorkspaceOperations,
  operations,
  isBrowserTabCommand,
} from "./command-catalog";
import type { BuildInfo } from "./build-info";
import { LocalProviderOwner } from "./providers/local-owner-client";
import { isReleaseVersion } from "./release-update";
import type {
  AppState,
  BrowserState,
  BrowserLayout,
  BrowserModalCover,
  ShellMenuAnchor,
  ShellMenuAppearance,
  ShellMenuItem,
  OperationRequest,
  TerminalUiEvent,
  WorkspaceState,
} from "./types";

export class ApplicationOperations {
  readonly settings: SettingsService;
  readonly transfers: ConversationTransferService;
  private readonly integration = new IntegrationApplicationService(
    (provider) => {
      if (
        this.store.data.conversations.some(
          (chat) =>
            chat.provider === provider &&
            (this.conversations.isActive(chat.id) ||
              chat.claudeSubmission ||
              conversationHandoffReason(this.store.data, chat)),
        )
      )
        throw new Error(
          "Finish active work and resolve pending deliveries for this provider before changing its workflow.",
        );
    },
  );
  private readonly files: FileApplicationService;
  private readonly browserHost?: BrowserApplicationService;
  private readonly conversations: ConversationApplicationService;
  private readonly workspaces: WorkspaceApplicationService;
  private readonly store: ApplicationStateStore;
  private readonly reviews: ReviewApplicationService;
  private readonly terminals: TerminalApplicationService;
  onDidChange: ((state: AppState) => void) | undefined;
  onDidTerminal: ((event: TerminalUiEvent) => void) | undefined;

  localCodexHookContext(id: string) {
    return this.conversations.localCodexHookContext(id);
  }

  applyLocalCodexHookTrust(
    id: string,
    write: (ownerConfigPath: string, verifyOwner: () => void) => Promise<void>,
    key: string,
    hash: string,
  ) {
    return this.conversations.applyLocalCodexHookTrust(id, write, key, hash);
  }

  closeReview(id: string, editorFenceHeld: () => boolean) {
    return this.store.change(async () => {
      const review = await this.reviews.inspect(id);
      const workspace = this.store.workspace(review.workspaceId);
      const pane = workspace.panes.find(
        (item) => item.kind === "review" && item.reviewId === id,
      );
      if (pane?.pinned) throw new Error("Unpin the Review before closing it");
      if (
        review.rounds.some((round) =>
          isReviewFeedbackPending(round.submission?.delivery.status),
        )
      )
        throw new Error("Resolve pending feedback before removing the review");
      if (!editorFenceHeld())
        throw new Error("Could not verify the Review editor has no draft");
      if (review.status === "draft")
        await this.reviews.reviewOperation(
          {
            op: "review.cancel",
            id,
            roundId: review.currentRoundId,
            expectedVersion: review.version,
          },
          true,
        );
      if (pane)
        await this.workspaces.closePane({
          op: "pane.close",
          workspace: workspace.id,
          id: pane.id,
        });
      return { reviewId: id, closed: true as const };
    });
  }

  constructor(
    dataDirectory: string,
    private readonly runtimeBuild: Readonly<BuildInfo> | null = null,
    createBrowserHost?: (
      store: ApplicationStateStore,
      conversations: BrowserConversationPort,
    ) => BrowserApplicationService,
  ) {
    this.settings = new SettingsService(dataDirectory);
    this.store = new ApplicationStateStore(dataDirectory);
    this.files = new FileApplicationService(this.store, (request) =>
      this.openDesktopBrowser
        ? (this.openDesktopBrowser(request) as Promise<{ paneId: string }>)
        : this.browsers.openBrowser(request),
    );
    this.browserHost = createBrowserHost?.(this.store, {
      enqueuePageResponse: async (response) => {
        await this.conversations.enqueuePageResponse(response);
      },
    });
    this.store.onDidChange = (state) =>
      this.onDidChange?.(this.withDesktopState(state, true));
    this.store.beforeNotify = () => this.browserHost?.synchronizeNativeViews();
    this.terminals = new TerminalApplicationService(this.store);
    this.terminals.onDidTerminal = (event) => this.onDidTerminal?.(event);
    this.conversations = new ConversationApplicationService(
      this.store,
      this.terminals,
      {
        show: (id) => this.workspaces.handle({ op: "conversation.show", id }),
        updatePageResponse: (id, pageId, submissionId, status) =>
          this.browserHost?.updatePageResponse(
            id,
            pageId,
            submissionId,
            status,
          ),
      },
      this.browserHost &&
        (process.platform === "darwin" || process.platform === "linux")
        ? {
            owner: new LocalProviderOwner(
              dataDirectory,
              runtimeBuild?.sourceHash.slice(0, 24),
            ),
            enabled: () => this.settings.state.values["chat.detachedSessions"],
          }
        : undefined,
      this.browserHost ? () => this.settings.claudePermissions : undefined,
      (workspace, path) =>
        this.files.readImage({
          op: "file.image",
          workspace,
          path,
          workspaceOnly: true,
        }),
      this.browserHost ? "desktop" : "workspace-host",
    );
    this.reviews = new ReviewApplicationService(this.store, this.conversations);
    this.workspaces = new WorkspaceApplicationService(
      this.store,
      this.conversations,
      this.browserHost,
      this.terminals,
      this.reviews,
    );
    this.transfers = new ConversationTransferService(
      this.store,
      this.conversations,
      this.workspaces,
    );
  }

  private get browsers(): BrowserApplicationService {
    if (!this.browserHost)
      throw new Error("Browser operations require the desktop client");
    return this.browserHost;
  }

  attachAgentPageHost(window: BrowserWindow, session: Session): void {
    this.browsers.attachAgentPageHost(window, session);
  }
  fileSaveDefault(workspace: string, paneId: string): string {
    return this.files.saveDefault(workspace, paneId);
  }
  fileSaveChoice(
    path: string,
  ): Promise<{ path: string; expectedContent?: string }> {
    return this.files.saveChoice(path);
  }
  attachBrowserHost(
    window: BrowserWindow,
    session: Session,
    downloadDirectory: string,
  ): void {
    this.browsers.attachBrowserHost(window, session, downloadDirectory);
  }
  browserLayout(layout: BrowserLayout): void {
    this.browsers.browserLayout(layout);
  }
  placeDesktopBrowser(request: OperationRequest, formPath?: string) {
    if (this.browserHost)
      throw new Error("This placement belongs to the Linux workspace host");
    return this.workspaces.placeDesktopBrowser(request, formPath);
  }
  hostArtifactResponse(request: OperationRequest) {
    const workspaceId = requiredString(request, "workspace");
    const pageId = requiredString(request, "pageId");
    const conversationId = requiredString(request, "conversationId");
    if (request.op === "workspace-host.artifact-status")
      return this.conversations.hostPageResponse(
        workspaceId,
        pageId,
        conversationId,
      );
    const submissionId = requiredString(request, "submissionId");
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(submissionId))
      throw new Error("Invalid form response identity");
    return this.conversations.enqueuePageResponse(
      {
        workspaceId,
        pageId,
        conversationId,
        submissionId,
        payload: request.payload,
      },
      true,
    );
  }
  refreshRemoteArtifactResponses(host: string, remote?: AppState): void {
    this.browsers.refreshRemoteArtifactResponses(host, remote);
  }
  showRemoteBrowserWorkspace(presentation?: {
    host: string;
    workspace: WorkspaceState;
  }): void {
    this.browsers.showRemoteWorkspace(presentation);
  }
  reconcileRemoteBrowserClosures(
    host: string,
    current: AppState,
    previous?: AppState,
  ) {
    this.browsers.reconcileRemoteBrowserClosures(host, current, previous);
  }
  closeRemoteBrowserPane(
    workspace: string,
    browser: string,
    commit: () => Promise<unknown>,
  ) {
    return this.browsers.closeRemoteBrowserPane(workspace, browser, commit);
  }
  presentRemoteBrowser(
    host: string,
    workspace: WorkspaceState,
    url: string,
    place: (record: BrowserState) => Promise<unknown>,
    open: RemoteBrowserOpen,
  ) {
    return this.browsers.presentRemoteBrowser(
      host,
      workspace,
      url,
      place,
      open,
    );
  }
  readWorkspaceArtifact(
    workspaceId: string,
    entry: string,
    reference: string,
    cursor?: unknown,
  ) {
    return readWorkspaceArtifact(
      this.store.workspace(workspaceId).folders,
      entry,
      reference,
      cursor,
    );
  }
  clearBrowserPresentation(): void {
    this.browsers.clearBrowserPresentation();
  }
  browserShellMenu(
    anchor: ShellMenuAnchor,
    items: ShellMenuItem[],
    appearance: ShellMenuAppearance,
  ): Promise<number | null> {
    return this.browsers.browserShellMenu(anchor, items, appearance);
  }
  browserCoverModal(cover: BrowserModalCover): boolean {
    return this.browsers.browserCoverModal(cover);
  }
  browserPrepareModal(ids: unknown, opening: number) {
    return this.browsers.browserPrepareModal(ids, opening);
  }
  browserFind(
    id: string,
    text: string,
    options: { forward?: boolean; findNext?: boolean } = {},
  ): Promise<number> {
    return this.browsers.browserFind(id, text, options);
  }
  browserFindVisibility(id: string, visible: boolean): void {
    this.browsers.browserFindVisibility(id, visible);
  }
  browserStopFind(id: string): void {
    this.browsers.browserStopFind(id);
  }
  browserDevTools(id: string): void {
    this.browsers.browserDevTools(id);
  }
  browserFocus(id: string): void {
    this.browsers.browserFocus(id);
  }
  browserSelect(id: string): void {
    this.browsers.browserSelect(id);
  }
  browserPermissionDenied(contentsId: number, permission: string): void {
    this.browsers.browserPermissionDenied(contentsId, permission);
  }

  private async refreshBundledProviders() {
    const profiles = await discoverIntegrationProfiles();
    this.store.bundledProviders.clear();
    for (const profile of profiles)
      if (
        profile.installed ||
        ("guidanceOnly" in profile && profile.guidanceOnly)
      )
        this.store.bundledProviders.add(profile.provider);
  }
  async initialize(): Promise<void> {
    await this.settings.load();
    if (this.browserHost) await this.settings.loadClaudePermissions();
    await this.store.load();
    await this.refreshBundledProviders();
    if (
      !this.store.data.workspaces.length &&
      !this.store.data.closedWorkspaces?.length
    )
      await this.store.change(() =>
        this.workspaces.createWorkspace("Untitled"),
      );
    suspendPageResponses(this.store.data);
    await this.conversations.restoreInterrupted();
    await this.files.restoreIdentity();
    this.terminals.restoreAll();
    await this.reviews.reconcileOrigins();
    await this.reviews.refreshReviews();
  }

  async openReleaseNotes(version: string, bundledPath: string): Promise<void> {
    if (
      !isReleaseVersion(version) ||
      version === "0.0.0" ||
      this.store.data.shownReleaseNotesVersions?.includes(version)
    )
      return;
    const markdown = await readFile(bundledPath);
    if (
      !isUtf8(markdown) ||
      markdown.includes(0) ||
      !markdown.toString().trim()
    )
      return;
    const directory = path.join(this.store.directory, "release-notes");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const filePath = path.join(
      await realpath(directory),
      `Release Notes ${version}.md`,
    );
    const temporary = path.join(path.dirname(filePath), `.${randomUUID()}.md`);
    try {
      await writeFile(temporary, markdown, { flag: "wx", mode: 0o600 });
      await rename(temporary, filePath);
    } finally {
      await rm(temporary, { force: true });
    }
    await this.store.changeLayout(() => {
      const workspace = this.store.workspace(
        this.activeWorkspaceId ??
          this.workspaces.createWorkspace("Release Notes").id,
      );
      this.store.insertPane(
        workspace,
        { id: randomUUID(), kind: "preview", filePath },
        { op: "preview.open", focus: true },
      );
      this.store.data.shownReleaseNotesVersions = [
        ...(this.store.data.shownReleaseNotesVersions ?? []),
        version,
      ];
    });
  }

  diagnosticContext(contentsId: number) {
    return this.browsers.diagnosticContext(contentsId);
  }

  conversationWorkspace(id: string) {
    return this.store.workspace(this.store.conversation(id).workspaceId);
  }
  get activeConversationId() {
    const workspace = this.store.data.workspaces.find(
      ({ id }) => id === this.activeWorkspaceId,
    );
    const pane = workspace?.panes.find(
      ({ id }) => id === workspace.activePaneId,
    );
    return pane?.kind === "conversation" ? pane.conversationId : undefined;
  }
  get activeWorkspaceId(): string | null {
    return this.store.data.activeWorkspaceId;
  }
  snapshot(forUi = false): AppState {
    const state = this.store.snapshot(forUi);
    return forUi
      ? this.withDesktopState(state)
      : this.withQuickTerminals(state);
  }

  private withDesktopState(state: AppState, publishing = false): AppState {
    if (publishing) {
      const workspace = state.workspaces.find(
        ({ id }) => id === state.activeWorkspaceId,
      );
      if (
        workspace?.panes.some(
          (pane) =>
            pane.id === workspace.activePaneId &&
            pane.kind === "document" &&
            pane.draftChat,
        )
      )
        state.localDraftOptionsSeed = this.conversations.visibleDraftSeed(
          workspace.id,
          workspace.activePaneId,
        );
    }
    for (const conversation of state.conversations) {
      const mode = this.conversations.claudePermissionMode(conversation.id);
      if (mode) conversation.claudePermissionMode = mode;
      const messengerToolStatus =
        this.conversations.messengerToolStatus(conversation);
      if (messengerToolStatus)
        conversation.messengerToolStatus = messengerToolStatus;
    }
    return this.withQuickTerminals(state);
  }

  private withQuickTerminals(state: AppState): AppState {
    const quickTerminals = this.terminals.quickTerminalSummaries();
    return quickTerminals.length ? { ...state, quickTerminals } : state;
  }

  openQuickTerminalCompanion(workspace: string, host: string) {
    return this.store.serialize(() =>
      this.terminals.openQuickTerminal(workspace, host),
    );
  }

  closeRemovedQuickTerminalCompanions(host: string, state: AppState) {
    return this.terminals.closeRemovedCompanions(host, state.workspaces);
  }

  openDesktopBrowser?: (request: OperationRequest) => Promise<unknown>;
  private async newContextualTab(
    request: OperationRequest,
    trustedUi: boolean,
  ): Promise<unknown> {
    const source = await this.store.serialize(() => {
      const workspace = this.store.workspace(String(request.workspace));
      const pane = this.store.openingPane(workspace, {
        ...request,
        sourcePane: request.sameAs,
      });
      const group = workspace.groups!.find((item) =>
        item.paneIds.includes(pane.id),
      )!;
      const conversation =
        pane.kind === "conversation"
          ? this.store.conversation(pane.conversationId)
          : undefined;
      const draft =
        pane.kind === "document" && !pane.filePath
          ? workspace.chatDrafts?.[pane.id]
          : undefined;
      return {
        pane: { ...pane },
        group: group.id,
        provider: conversation?.provider ?? draft?.provider ?? "codex",
        selection: conversation
          ? this.conversations.contextualSelection(conversation.id)
          : draft?.initialSelection,
        cwd: conversation?.cwd ?? draft?.cwd,
      };
    });
    const target = {
      workspace: request.workspace,
      group: source.group,
      sourcePane: source.pane.id,
      focus: request.focus ?? false,
    };
    if (source.pane.kind === "browser") {
      const open = {
        op: "browser.open",
        ...target,
        url: "about:blank",
        conversation: request.conversation,
      };
      return this.openDesktopBrowser
        ? this.openDesktopBrowser(open)
        : this.browsers.handle(open);
    }
    if (source.pane.kind === "terminal") {
      const cwd = await this.terminals.currentDirectory(source.pane.terminalId);
      return this.terminals.handle({ op: "terminal.open", ...target, cwd });
    }
    if (
      source.pane.kind === "conversation" ||
      (source.pane.kind === "document" && !source.pane.filePath)
    )
      return this.workspaces.handle(
        {
          op: "conversation.draft",
          ...target,
          provider: source.provider,
          initialSelection: source.selection,
          cwd: source.cwd,
        },
        trustedUi,
      );
    if (
      source.pane.kind === "document" ||
      source.pane.kind === "untitled" ||
      source.pane.kind === "preview"
    )
      return this.files.handle({ op: "file.new", ...target });
    return this.workspaces.handle({ op: "pane.new", ...target });
  }

  async dispatch(
    request: OperationRequest,
    trustedUi = false,
    localDesktopSocket = false,
  ): Promise<unknown> {
    if (
      !request ||
      typeof request !== "object" ||
      typeof request.op !== "string"
    ) {
      throw new Error("An operation object with an op string is required");
    }
    const location = this.browserHost ? "local" : "linux";
    if (
      request.op === "agent-integration.workflow" &&
      request.location !== location
    )
      throw new Error(
        "Reconnect to the selected workflow owner before changing agent setup",
      );
    if (request.op === "conversation.accept-transfer") {
      if (!trustedUi || this.browserHost)
        throw new Error("Pair the desktop to move a conversation to Linux");
      return this.transfers.accept(request);
    }
    if (request.op === "workspace.prepare" && request.location !== location)
      throw new Error("This workspace preparation targets a different host");
    if (request.op.startsWith("review."))
      return this.reviews.handle(
        request,
        trustedUi,
        !!this.browserHost && (trustedUi || localDesktopSocket),
      );
    if (request.op === "pane.new" && request.sameAs !== undefined) {
      if (request.sourcePane !== undefined)
        throw new Error("Choose sameAs or sourcePane, not both");
      if (typeof request.sameAs !== "string" || !request.sameAs)
        throw new Error("sameAs must be a source tab ID");
      return this.newContextualTab(request, trustedUi);
    }
    if (request.op === "settings.get") return this.settings.state;
    if (request.op === "settings.update") {
      const result = await this.settings.update(
        request.values,
        request.reset === true,
      );
      if (request.reset === true && this.browserHost) {
        try {
          await this.browsers.handle({
            op: "browser.settings",
            searchEngine: defaultSearchEngine,
          });
        } catch (error) {
          throw new Error(
            `Appearance settings were reset, but browser settings could not be reset: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return result;
    }
    if (request.op === "browser.close" || request.op === "terminal.close") {
      const resource =
        request.op === "browser.close"
          ? this.browsers.browser(String(request.id))
          : this.terminals.terminal(String(request.id));
      const result = (await this.workspaces.handle(
        {
          op: "pane.close",
          workspace: resource.workspaceId,
          id: resource.paneId,
          includePinned: request.includePinned,
        },
        trustedUi,
      )) as { closed?: boolean };
      return { id: resource.id, closed: result.closed !== false };
    }
    const domain = request.op.split(".")[0];
    if (
      domain === "workspace" ||
      domain === "pane" ||
      domain === "group" ||
      request.op === "conversation.draft" ||
      request.op === "conversation.show" ||
      request.op === "conversation.move" ||
      request.op === "conversation.remove"
    )
      return this.workspaces.handle(request, trustedUi);
    if (domain === "conversation")
      return this.conversations.handle(
        request,
        trustedUi,
        localDesktopSocket && !!this.browserHost,
      );
    if (["file", "project", "git", "preview", "diff"].includes(domain!))
      return this.files.handle(request, trustedUi);
    if (domain === "browser" || domain === "page")
      return this.browsers.handle(request, trustedUi);
    if (domain === "terminal") return this.terminals.handle(request, trustedUi);
    if (domain === "agent-integration") {
      const result = await this.integration.handle(request, trustedUi);
      if (request.expectedPreviewHash !== undefined) {
        await this.refreshBundledProviders();
        this.store.notify();
      }
      return result;
    }
    switch (request.op) {
      case "capabilities":
        return {
          runtime: { build: this.runtimeBuild },
          operations: this.browserHost
            ? operations
            : operations.filter(
                (op) =>
                  (!op.startsWith("browser.") ||
                    op === "browser.open" ||
                    isBrowserTabCommand(op)) &&
                  (!op.startsWith("page.") || op === "page.open") &&
                  !desktopWorkspaceOperations.has(op),
              ),
          // Adapter support does not imply that a provider is installed or signed in.
          providers: {
            codex: {
              available: true,
              nativeResume: true,
              permissions: true,
              cancel: true,
              images: true,
              modelSelection: true,
              toolResults: true,
            },
            kimi: {
              available: true,
              nativeResume: true,
              permissions: true,
              cancel: true,
              images: true,
              modelSelection: true,
              toolResults: false,
            },
            claude: {
              available: true,
              nativeResume: true,
              permissions: true,
              cancel: true,
              images: true,
              modelSelection: true,
              toolResults: false,
            },
          },
        };

      case "context": {
        const conversation = this.store.data.conversations.find(
          (item) => item.id === request.conversation,
        );
        if (!conversation) throw new Error("Unknown conversation");
        const workspace = this.store.workspace(conversation.workspaceId);
        return {
          location,
          workspace: {
            ...workspaceContext(workspace),
            activePaneId: workspace.activePaneId,
          },
          conversation: {
            id: conversation.id,
            provider: conversation.provider,
            nativeId: conversation.nativeId,
            cwd: conversation.cwd,
            status: conversation.status,
          },
        };
      }
      case "state":
        return trustedUi
          ? this.snapshot(true)
          : this.withQuickTerminals(await this.store.fullSnapshot());

      default:
        throw new Error(`Unknown operation: ${request.op}`);
    }
  }

  quitStatus() {
    return this.conversations.quitStatus();
  }

  async shutdown(leaveRunning = false): Promise<void> {
    this.store.beginShutdown();
    await this.conversations.shutdown(leaveRunning);
    await this.reviews.shutdown();
    await this.browserHost?.shutdown();
    await this.terminals.shutdown();
    try {
      await this.store.serialize(() => this.store.persist());
    } finally {
      await this.store.close();
    }
  }
}
