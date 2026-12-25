import { randomUUID } from "node:crypto";
import { CommandSocketError } from "./command-client";
import {
  canApproveCodexHook,
  codexHookDisplay,
  verifyCodexHookReview,
  withCodexHookConfig,
  type CodexHook,
  type CodexHookReviewView,
} from "./providers/codex-hook-review";
import { desktopHourCycle } from "./macos/hour-cycle";
import { toggleDevTools } from "./devtools";
import os from "node:os";
import { DiagnosticJournal } from "./diagnostics";
import { startupBuildInfo } from "./build-info";
import {
  checkForReleaseUpdate,
  packagedReleaseTag,
  pollReleaseUpdates,
  releaseImage,
  type ReleaseUpdate,
  type ReleaseUpdateNotice,
} from "./release-update";
import { ReleaseInstaller } from "./release-install";
import { chromiumReleaseDownload } from "./release-download";
import {
  completeReleaseStartup,
  prepareReleaseUpdate,
  type ReleaseRecordOptions,
} from "./release-update-record";
import {
  installedApplication,
  installedBundlePath,
  macReleaseDesktop,
  macReleaseRestart,
  prepareMacQuit,
  type ReleaseRestart,
} from "./release-update-macos";
import { watchFile, unwatchFile } from "node:fs";
import {
  nativeKeyInput,
  isCloseCommand,
  resolveKeybinding,
  formatShortcut,
  configureKeymap,
  type CommandId,
  type KeymapState,
} from "./keyboard";
import { registerAgentPageScheme } from "./agent-pages";
import { ElectronChromeExtensions } from "electron-chrome-extensions";
import {
  app,
  BrowserWindow,
  ipcMain,
  Menu,
  session,
  protocol,
  dialog,
  shell,
  net,
  webContents,
  WebContentsView,
  type WebContents,
} from "electron";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import type { Server } from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ApplicationOperations } from "./operations";
import {
  BrowserApplicationService,
  type RemoteBrowserOpen,
} from "./application/browser-service";
import { startCommandSocket } from "./application/command-socket";
import { ReviewEditorChecks } from "./application/review-editor-checks";
import { isBrowserTabCommand } from "./command-catalog";
import { requiredString } from "./application/request";
import { WorkspaceDatabaseLoadError } from "./application/workspace-database-error";
import { preserveWorkspaceDatabase } from "./application/workspace-database-recovery";
import {
  workspaceFlag,
  workspacePreparation,
  type PreparedWorkspace,
} from "./application/workspace-preparation";
import { defaultDataDirectory, defaultSocketPath } from "./paths";
import type {
  AppState,
  BrowserState,
  PaneState,
  BrowserLayout,
  BrowserModalCover,
  ShellMenuAnchor,
  ShellMenuAppearance,
  ShellMenuItem,
  OperationRequest,
  ReviewSummary,
} from "./types";
import {
  canUsePairedDesktop,
  workspaceBrowserUrl,
  type WorkspaceHostFrame,
  type WorkspaceHostSelection,
} from "./remote-workspace/protocol";
import {
  attachWorkspaceHost,
  workspaceHostUpdate,
  type HostLink,
} from "./remote-workspace/client";
import {
  retryWorkspaceConnection,
  WorkspaceHostError,
} from "./remote-workspace/recovery-error";
import {
  sameDestination,
  WorkspaceReconnect,
} from "./remote-workspace/reconnect";
import {
  readWorkspaceHostTarget,
  resumeKey,
  readWorkspaceHostRecovery,
  saveWorkspaceHostRecovery,
  stageWorkspaceHostTarget,
  workspaceHostSelection,
} from "./remote-workspace/target";
import {
  combineWorkspaces,
  requestBelongsToHost,
  validateRemoteRequest,
} from "./remote-workspace/view";

const reviewEditorChecks = new ReviewEditorChecks<unknown>();

registerAgentPageScheme([
  {
    scheme: "cod-preview",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
    },
  },
]);

const dataDirectory = defaultDataDirectory();
const runningBuild = startupBuildInfo(__dirname);
let runtimeJournal: DiagnosticJournal | undefined;
let operations: ApplicationOperations;
let initialized = false;
const keyboardPlatform = process.platform === "darwin" ? "darwin" : "linux";
const keymapPath = path.join(dataDirectory, "keymap.json");
let keymapState: KeymapState = { path: keymapPath, overrides: {} };
let refreshKeyboardMenu = () => {};
function menuAccelerator(command: CommandId): string | undefined {
  return (
    formatShortcut(command, keyboardPlatform)
      .replaceAll("⌘", "Command+")
      .replaceAll("⌃", "Ctrl+")
      .replaceAll("⌥", "Alt+")
      .replaceAll("⇧", "Shift+")
      .replace(/^Ctrl(?=[^+])/, "Ctrl+") || undefined
  );
}
async function reloadKeymap(): Promise<void> {
  try {
    const raw = await readFile(keymapPath, "utf8");
    if (raw.length > 65536) throw new Error("Keymap exceeds 64 KiB");
    keymapState = {
      path: keymapPath,
      overrides: configureKeymap(JSON.parse(raw), keyboardPlatform),
    };
  } catch (error) {
    configureKeymap({}, keyboardPlatform);
    keymapState = {
      path: keymapPath,
      overrides: {},
      ...((error as NodeJS.ErrnoException).code === "ENOENT"
        ? {}
        : {
            error:
              error instanceof Error ? error.message : "Cannot read keymap",
          }),
    };
  }
  refreshKeyboardMenu();
  mainWindow?.webContents.send("cod:keymap", keymapState);
}

let mainWindow: BrowserWindow | null = null;
let shellBrowserPresentationReady = false;
let releaseUpdate: ReleaseUpdate | undefined;
let releaseNotice: ReleaseUpdateNotice | null = null;
let releaseInstaller: ReleaseInstaller | undefined;
let restartInstaller: Awaited<ReturnType<typeof macReleaseRestart>>;
let restartFallbackVersion: string | undefined;
let releaseRestart: ReleaseRestart | undefined;
let releaseStop: AbortController | undefined;
let releaseWork: Promise<void> | undefined;
let acknowledgeReleaseStartup: (() => Promise<void>) | undefined;
let releaseRecordOptions: (() => Promise<ReleaseRecordOptions>) | undefined;
function automaticReleaseInstaller(version: string) {
  return restartFallbackVersion === version ? undefined : restartInstaller;
}
function publishReleaseNotice(
  status: ReleaseUpdateNotice["status"] = "available",
) {
  releaseNotice = releaseUpdate
    ? {
        version: releaseUpdate.version,
        status,
        ...(automaticReleaseInstaller(releaseUpdate.version)
          ? { restarts: true }
          : {}),
      }
    : null;
  mainWindow?.webContents.send("cod:release-update", releaseNotice);
}
function cancelReleaseRestart() {
  if (!releaseRestart) return;
  releaseRestart.cancel();
  releaseRestart = undefined;
  publishReleaseNotice("ready");
}
function openReleaseUpdate(): Promise<void> | undefined {
  const update = releaseUpdate;
  const installer = releaseInstaller;
  const signal = releaseStop?.signal;
  if (!update || !installer || !signal || releaseRestart) return;
  if (!update.sha256)
    return shell.openExternal(releaseImage(update.version).releaseUrl);
  if (releaseWork) return releaseWork;
  publishReleaseNotice("downloading");
  const restart = automaticReleaseInstaller(update.version);
  releaseWork = (async () => {
    try {
      if (!restart) {
        await installer.open(update, signal);
        publishReleaseNotice("ready");
        return;
      }
      const image = await installer.prepareUpdate(update, signal);
      let handoff: ReleaseRestart;
      try {
        // The native helper refuses to install while an update record
        // exists. A record of an update that never finished is discarded
        // first, so a leftover record never forces the manual fallback.
        handoff = await prepareReleaseUpdate(
          () => restart.prepare(image, app.getVersion(), update.version),
          await releaseRecordOptions?.(),
        );
      } catch (error) {
        restartFallbackVersion = update.version;
        console.error("Could not prepare the automatic update", error);
        publishReleaseNotice("ready");
        return;
      }
      if (choosingQuit || quitting || shutdown) {
        handoff.cancel();
        publishReleaseNotice("ready");
        return;
      }
      releaseRestart = handoff;
      app.quit();
    } catch (error) {
      publishReleaseNotice("retry");
      throw error;
    }
  })().finally(() => {
    releaseWork = undefined;
  });
  return releaseWork;
}
function startReleaseChecks(): void {
  const version = app.getVersion();
  const current = packagedReleaseTag(
    app.isPackaged,
    process.platform,
    process.arch,
    version,
  );
  if (!current) return;
  const stop = new AbortController();
  const profile = app.getPath("userData");
  const installer = new ReleaseInstaller(
    profile,
    macReleaseDesktop((file) => shell.openPath(file)),
    chromiumReleaseDownload(),
  );
  releaseInstaller = installer;
  releaseStop = stop;
  // An operating-system approval can reopen the app without its old command
  // line or environment. Only offer automatic restart for the default profile.
  const defaultProfile =
    !process.env.COD_DATA_DIR &&
    profile === path.join(dataDirectory, "chromium");
  const trustedInstallation = (
    defaultProfile
      ? macReleaseRestart(process.execPath, os.homedir())
      : Promise.resolve(undefined)
  )
    .catch(() => undefined)
    .then((restart) => {
      restartInstaller = restart;
      return restart;
    });
  const recordOptions = async (): Promise<ReleaseRecordOptions> => ({
    profile,
    installedBundle: await installedBundlePath(process.execPath),
  });
  releaseRecordOptions = recordOptions;
  // The startup handling of the update record runs before the automatic
  // update path. A leftover record of an update that never finished is
  // discarded, and the cached disk images are cleaned up even when the
  // record handling fails. A record of a finished installation keeps its
  // backup until the app confirms a healthy start.
  let releaseStartup: Promise<void> | undefined;
  const startReleaseStartup = () => {
    releaseStartup ??= (async () => {
      const restart = await trustedInstallation;
      if (!(await installedApplication(process.execPath, os.homedir()))) return;
      await completeReleaseStartup({
        ...(await recordOptions()),
        version,
        runningExecutable: process.execPath,
        installer,
        restart,
        completeFinished: false,
      });
    })().catch((error) =>
      console.error("Could not clear the saved update record", error),
    );
    return releaseStartup;
  };
  acknowledgeReleaseStartup = async () => {
    const restart = await trustedInstallation;
    if (!(await installedApplication(process.execPath, os.homedir()))) return;
    // The record of a finished installation is completed once the app
    // confirms a healthy start. The cached disk images are cleaned up even
    // when the completion fails.
    await completeReleaseStartup({
      ...(await recordOptions()),
      version,
      runningExecutable: process.execPath,
      installer,
      restart,
    });
  };
  // The startup handling runs before the automatic update path, so a
  // leftover record never blocks an update. It also runs on its own, so the
  // cleanup happens even when the release feed is unreachable.
  void startReleaseStartup();
  pollReleaseUpdates(async () => {
    await trustedInstallation;
    await startReleaseStartup();
    const update = await checkForReleaseUpdate(
      current,
      stop.signal,
      (url, options) => net.fetch(url, options),
    );
    if (
      stop.signal.aborted ||
      releaseWork ||
      releaseRestart ||
      (update?.version === releaseUpdate?.version &&
        update?.sha256 === releaseUpdate?.sha256 &&
        update?.size === releaseUpdate?.size)
    )
      return;
    const status = !update
      ? "available"
      : !update.sha256
        ? "manual"
        : (await installer.ready(update))
          ? "ready"
          : "available";
    if (stop.signal.aborted || releaseWork || releaseRestart) return;
    releaseUpdate = update;
    publishReleaseNotice(status);
  }, stop.signal);
  app.once("will-quit", () => stop.abort());
}
let commandServer: Server | null = null;
let remoteWorkspace: HostLink | undefined;
let connectionSerial = 0;
let workspaceHostRecovery: AppState["workspaceHostRecovery"];
let savedHost: WorkspaceHostSelection | null = null;
const connections = new WorkspaceReconnect(connectRemoteWorkspace);
let remoteView: string | undefined;
let previousRemoteView: string | undefined;
let displayedWorkspace: string | null = null;
let workspaceNavigation = 0;
let displayedRemoteTab: string | undefined;
let pendingRemoteTab: string | undefined;
let pendingWorkspace:
  | { link: HostLink; id: string; navigation: number; paneId?: string }
  | undefined;

function displayState(local = operations.snapshot(true)): AppState {
  const link = remoteWorkspace;
  if (!link)
    return workspaceHostRecovery ? { ...local, workspaceHostRecovery } : local;
  const host = workspaceHostIdentity(link);
  return combineWorkspaces(
    {
      ...local,
      browsers: local.browsers.filter(
        (browser) =>
          !browser.desktopPresentation ||
          browser.desktopPresentation.host === host,
      ),
    },
    {
      state: link.state,
      connection: {
        destination: resumeKey(link.selection),
        serial: connectionSerial,
      },
      alias: link.selection.alias,
      connected: link.connected,
      reviewAccess: link.reviewAccess,
      providers: link.providers,
      workspacePins: link.workspacePins,
      chatReady: link.chatReady,
      viewing: remoteView,
    },
  );
}

function showWorkspaceState(local?: AppState) {
  const state = displayState(local);
  const link = remoteWorkspace;
  const workspace = link?.state.workspaces.find(
    (item) => item.id === remoteView,
  );
  displayedRemoteTab = workspace?.activePaneId;
  if (
    pendingRemoteTab &&
    (!link?.connected ||
      workspace?.activePaneId === pendingRemoteTab ||
      !workspace?.panes.some(({ id }) => id === pendingRemoteTab))
  )
    pendingRemoteTab = undefined;
  operations.showRemoteBrowserWorkspace(
    link && workspace
      ? { host: workspaceHostIdentity(link), workspace }
      : undefined,
  );
  if (state.activeWorkspaceId !== displayedWorkspace) {
    previousRemoteView =
      remoteView &&
      remoteWorkspace?.state.workspaces.some(
        ({ id }) => id === displayedWorkspace,
      )
        ? (displayedWorkspace ?? undefined)
        : undefined;
    displayedWorkspace = state.activeWorkspaceId;
    workspaceNavigation++;
  }
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.webContents.send("cod:state", state);
}

function workspaceHostIdentity(link: HostLink): string {
  return JSON.stringify([link.selection.alias, link.selection.socketPath]);
}

const pendingBrowserTabs = new Map<string, Promise<unknown>>();
function placeRemoteBrowserTab(
  host: string,
  request: OperationRequest,
): Promise<unknown> {
  const link = remoteWorkspace;
  if (
    !link ||
    workspaceHostIdentity(link) !== host ||
    !requestBelongsToHost(link.state, request)
  )
    throw new Error("The browser tab’s Linux workspace is no longer connected");
  return link.invoke(request);
}

async function openRemoteBrowser(
  link: HostLink,
  request: OperationRequest,
  delivery?: string,
  artifact?: { path: string; conversationId?: string; refresh?: boolean },
): Promise<unknown> {
  const newTab = request.url === "about:blank";
  const url =
    artifact?.path ??
    (newTab ? "about:blank" : workspaceBrowserUrl(request.url));
  const replacePane =
    newTab && typeof request.replacePane === "string"
      ? request.replacePane
      : undefined;
  if (replacePane && !link.replaceBrowserLauncher)
    throw new Error(
      "Update and reconnect the Linux host before replacing a tab",
    );
  const open: RemoteBrowserOpen = newTab
    ? { kind: "new-tab", replacePane }
    : { kind: "presentation", artifact };
  const key = JSON.stringify([
    workspaceHostIdentity(link),
    request.workspace,
    url,
    artifact?.conversationId,
  ]);
  const pending = pendingBrowserTabs.get(key);
  const opening = (pending ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => {
      if (remoteWorkspace !== link || !link.connected)
        throw new Error(
          "Reconnect to the Linux workspace before opening the browser tab",
        );
      if (delivery && !link.reviewAccess)
        throw new Error(
          "Pair this Linux workspace with a Cod desktop to open the page",
        );
      const workspace = link.state.workspaces.find(
        (item) => item.id === request.workspace,
      );
      if (!workspace) throw new Error("The Linux workspace is no longer open");
      return operations.presentRemoteBrowser(
        workspaceHostIdentity(link),
        workspace,
        url,
        (record) =>
          link.invoke({
            ...request,
            op: delivery
              ? "workspace-host.browser-reply"
              : "workspace-host.browser-place",
            ...(delivery
              ? {
                  id: delivery,
                  accepted: true,
                  browser: artifact ? undefined : pairedBrowserState(record),
                }
              : {}),
            url: undefined,
            browserId: record.id,
            paneId: record.paneId,
            focus:
              remoteView === workspace.id &&
              request.focus !== false &&
              request.focus !== "false",
          }),
        open,
      );
    });
  pendingBrowserTabs.set(key, opening);
  try {
    return await opening;
  } finally {
    if (pendingBrowserTabs.get(key) === opening) pendingBrowserTabs.delete(key);
  }
}

// Only the current tab goes back to Linux. Its desktop profile, saved history,
// certificate grants and bound response payloads stay on the desktop.
function pairedBrowserState(record: BrowserState): BrowserState {
  const {
    id,
    paneId,
    workspaceId,
    title,
    loading,
    visible,
    canGoBack,
    canGoForward,
    error,
    httpFallback,
    lastSuccessfulUrl,
  } = record;
  return {
    id,
    paneId,
    workspaceId,
    title,
    loading,
    visible,
    canGoBack,
    canGoForward,
    error,
    url: record.agentPage?.path ?? workspaceBrowserUrl(record.url),
    lastSuccessfulUrl:
      lastSuccessfulUrl && !record.agentPage
        ? workspaceBrowserUrl(lastSuccessfulUrl)
        : undefined,
    httpFallback: httpFallback && {
      id: httpFallback.id,
      url: workspaceBrowserUrl(httpFallback.url),
    },
  };
}

// A pin change or a close may be ahead of the watch stream. Check the
// owning host before exposing a retained tab or releasing a native view.
async function remoteBrowserPane(
  link: HostLink,
  workspace: string,
  id: string,
  browserId: string,
) {
  const pane = (await link.invoke({
    op: "workspace-host.browser-pane",
    workspace,
    id,
    browserId,
  })) as PaneState;
  if (
    remoteWorkspace !== link ||
    !link.connected ||
    pane?.kind !== "browser" ||
    pane.browserId !== browserId ||
    pane.id !== id
  )
    throw new Error(`Unknown browser: ${browserId}`);
  return pane;
}

async function closeRemotePane(
  link: HostLink,
  request: OperationRequest,
  browserId?: string,
) {
  if (browserId) {
    const workspace = requiredString(request, "workspace");
    const pane = await remoteBrowserPane(
      link,
      workspace,
      requiredString(request, "id"),
      browserId,
    );
    const closesPinned =
      request.includePinned === true || request.includePinned === "true";
    if (!pane.pinned || closesPinned)
      return operations.closeRemoteBrowserPane(workspace, browserId, () =>
        link.invoke(request),
      );
  }
  return link.invoke(request);
}

async function remoteBrowserAction(
  browser: BrowserState,
  request: OperationRequest,
) {
  const link = remoteWorkspace;
  if (
    !link?.connected ||
    browser.desktopPresentation?.host !== workspaceHostIdentity(link)
  )
    throw new Error("Reconnect to the browser tab’s Linux workspace first");
  if (request.op === "browser.inspect") {
    await remoteBrowserPane(
      link,
      browser.workspaceId,
      browser.paneId,
      browser.id,
    );
    return browser;
  }
  const result = (await closeRemotePane(
    link,
    {
      op: "pane.close",
      workspace: browser.workspaceId,
      id: browser.paneId,
      includePinned: request.includePinned,
    },
    browser.id,
  )) as { closed?: boolean };
  return { id: browser.id, closed: result.closed !== false };
}

async function pairedBrowserCommand(
  link: HostLink,
  frame: Extract<WorkspaceHostFrame, { type: "browser-command" }>,
) {
  const { request, workspace } = frame;
  if (!link.reviewAccess || !isBrowserTabCommand(request?.op))
    throw new Error("Unsupported paired browser command");
  const browser = (await operations.dispatch({
    op: "browser.inspect",
    id: request.id,
  })) as BrowserState;
  if (
    remoteWorkspace !== link ||
    !link.connected ||
    browser.workspaceId !== workspace ||
    browser.desktopPresentation?.host !== workspaceHostIdentity(link) ||
    !link.state.workspaces.some(
      (item) =>
        item.id === workspace &&
        item.panes.some(
          (pane) =>
            pane.kind === "browser" &&
            pane.browserId === browser.id &&
            pane.id === browser.paneId,
        ),
    )
  )
    throw new Error(
      "The browser tab is no longer open in this Linux workspace",
    );
  if (request.op === "browser.close")
    return remoteBrowserAction(browser, request);
  const result = await operations.dispatch(request);
  if (result && typeof result === "object" && "workspaceId" in result) {
    const tab = result as BrowserState;
    if (
      tab.workspaceId !== workspace ||
      tab.desktopPresentation?.host !== workspaceHostIdentity(link)
    )
      throw new Error("Browser tab belongs to a different workspace");
    return pairedBrowserState(tab);
  }
  return result;
}

function checkReviewEditor(
  id: string,
  commit: (held: () => boolean) => Promise<unknown>,
) {
  return reviewEditorChecks.request(
    id,
    (question) => {
      const shell = mainWindow?.webContents;
      if (!shell || shell.isDestroyed())
        throw new Error("Open the trusted desktop to check for Review drafts");
      shell.send("cod:review-completion", question);
    },
    commit,
  );
}

function receiveBrowserPresentation(
  link: HostLink,
  frame: Extract<WorkspaceHostFrame, { type: "browser-presentation" }>,
): void {
  void openRemoteBrowser(
    link,
    {
      op: "browser.open",
      workspace: frame.workspace,
      url: frame.url,
    },
    frame.id,
    frame.artifact
      ? {
          path: frame.artifact,
          conversationId: frame.conversation,
          refresh: frame.refresh,
        }
      : undefined,
  )
    .catch(() =>
      link.invoke({
        op: "workspace-host.browser-reply",
        id: frame.id,
        accepted: false,
      }),
    )
    .catch(() => undefined);
}

function reconcileQuickTerminalCompanions(link: HostLink) {
  if (link.connected)
    void operations
      .closeRemovedQuickTerminalCompanions(
        workspaceHostIdentity(link),
        link.state,
      )
      .catch((error) =>
        console.error("Could not close a Quick Terminal companion", error),
      );
}

function followPreparedWorkspace(link: HostLink) {
  const pending = pendingWorkspace;
  if (!pending || pending.link !== link) return;
  if (pending.navigation !== workspaceNavigation || !link.connected) {
    pendingWorkspace = undefined;
    return;
  }
  const target = link.state.workspaces.find(
    (workspace) => workspace.id === pending.id,
  );
  if (target && (!pending.paneId || target.activePaneId === pending.paneId)) {
    pendingWorkspace = undefined;
    remoteView = pending.id;
    operations.clearBrowserPresentation();
  }
}

function hostRows(state: AppState) {
  return [...state.workspaces]
    .sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0),
    )
    .map(({ id, name }) => ({ id, name }));
}

function rememberHostRows(link: HostLink) {
  const rows = hostRows(link.state);
  const previous = workspaceHostRecovery?.workspaces;
  if (
    previous?.length === rows.length &&
    rows.every(
      ({ id, name }, i) => previous[i].id === id && previous[i].name === name,
    )
  )
    return;
  try {
    saveWorkspaceHostRecovery(dataDirectory, link.selection, true, rows);
    workspaceHostRecovery = {
      alias: link.selection.alias,
      status: "saved",
      workspaces: rows,
    };
  } catch {
    console.warn("Could not save Linux workspace names for offline use");
  }
}

async function connectRemoteWorkspace(
  selection: WorkspaceHostSelection,
  signal: AbortSignal,
): Promise<HostLink> {
  const same = sameDestination(savedHost, selection);
  // Pairing can change without moving the currently displayed workspace.
  const sameHost =
    savedHost?.alias === selection.alias &&
    savedHost.socketPath === selection.socketPath;
  const previousStatus = workspaceHostRecovery?.status;
  if (!remoteWorkspace && same && workspaceHostRecovery) {
    workspaceHostRecovery.status = "connecting";
    showWorkspaceState();
  }
  try {
    const link = await attachWorkspaceHost(
      selection,
      (link, frame, previous, failure) => {
        if (remoteWorkspace !== link) return;
        if (failure) connections.lost(link.selection, failure);
        if (frame?.type === "state") rememberHostRows(link);
        if (previous)
          operations.reconcileRemoteBrowserClosures(
            workspaceHostIdentity(link),
            link.state,
            previous,
          );
        if (frame?.type === "terminal")
          mainWindow?.webContents.send("cod:terminal", frame.value);
        else if (frame?.type === "browser-presentation")
          receiveBrowserPresentation(link, frame);
        else if (frame?.type === "browser-command") {
          const reply = { op: "workspace-host.browser-reply", id: frame.id };
          void pairedBrowserCommand(link, frame)
            .then(
              (result) => link.invoke({ ...reply, accepted: true, result }),
              (error) =>
                link.invoke({
                  ...reply,
                  accepted: false,
                  error:
                    error instanceof Error
                      ? error.message
                      : "Browser command failed",
                }),
            )
            .catch(() => undefined);
        } else if (frame?.type === "review-editor-check") {
          const reply = (ready: boolean) =>
            link
              .invoke({
                op: "workspace-host.review-editor-ready",
                challenge: frame.challenge,
                ready,
              })
              .catch(() => undefined);
          // Hold the renderer fence until the paired host finishes its transaction.
          void checkReviewEditor(frame.reviewId, (held) => reply(held())).catch(
            () => reply(false),
          );
        } else {
          if (link.connected && link.reviewAccess)
            operations.refreshRemoteArtifactResponses(
              workspaceHostIdentity(link),
              link.state,
            );
          const follow = frame?.type === "state" ? frame.follow : undefined;
          if (follow && remoteView === follow.fromWorkspace) {
            const target = link.state.workspaces.find(
              ({ id }) => id === follow.workspace,
            );
            const pane = target?.panes.find(
              (p) =>
                p.kind === "conversation" &&
                p.conversationId === follow.conversation,
            );
            if (
              target &&
              pane &&
              // link.state already contains the move. Check the tab displayed
              // just before it, including a newer choice still in transit.
              displayedRemoteTab === pane.id &&
              (!pendingRemoteTab || pendingRemoteTab === pane.id)
            ) {
              const pending = {
                link,
                id: target.id,
                navigation: workspaceNavigation,
                paneId: pane.id,
              };
              pendingWorkspace = pending;
              if (target.activePaneId !== pane.id)
                void link
                  .invoke({
                    op: "pane.focus",
                    workspace: target.id,
                    id: pane.id,
                  })
                  .catch(() => {
                    if (pendingWorkspace === pending)
                      pendingWorkspace = undefined;
                  });
            }
          }
          if (
            remoteView &&
            !link.state.workspaces.some(({ id }) => id === remoteView)
          )
            remoteView = link.state.workspaces.find(
              ({ id }) => id === previousRemoteView,
            )?.id;
          if (frame?.type === "state") reconcileQuickTerminalCompanions(link);
          followPreparedWorkspace(link);
          showWorkspaceState();
          if (
            frame?.type === "state" &&
            frame.focusBrowser &&
            link.reviewAccess &&
            remoteView
          ) {
            const workspace = link.state.workspaces.find(
              (item) => item.id === remoteView,
            );
            const active = workspace?.panes.find(
              (item) => item.id === workspace.activePaneId,
            );
            if (
              active?.kind === "browser" &&
              active.browserId === frame.focusBrowser
            )
              operations.browserFocus(active.browserId);
          }
        }
      },
      signal,
    );
    let staged:
      Awaited<ReturnType<typeof stageWorkspaceHostTarget>> | undefined;
    try {
      signal.throwIfAborted();
      if (shutdown || quitting) throw new Error("Cod is shutting down");
      combineWorkspaces(operations.snapshot(true), {
        state: link.state,
        alias: link.selection.alias,
        connected: link.connected,
        reviewAccess: link.reviewAccess,
        providers: link.providers,
      });
      if (!same)
        staged = await stageWorkspaceHostTarget(dataDirectory, selection);
      signal.throwIfAborted();
      if (shutdown || quitting || !link.connected)
        throw new Error("The Linux host connection closed");
      // Publish the remembered destination and live link in the same turn.
      const workspaces = hostRows(link.state);
      if (staged) staged.commit(workspaces);
      else
        saveWorkspaceHostRecovery(dataDirectory, selection, true, workspaces);
      savedHost = selection;
      workspaceHostRecovery = {
        alias: selection.alias,
        status: "saved",
        workspaces,
      };
    } catch (error) {
      link.close();
      await staged?.discard();
      throw error;
    }
    remoteWorkspace?.close();
    pendingWorkspace = undefined;
    previousRemoteView = undefined;
    remoteWorkspace = link;
    connectionSerial++;
    operations.reconcileRemoteBrowserClosures(
      workspaceHostIdentity(link),
      link.state,
    );
    if (link.reviewAccess)
      operations.refreshRemoteArtifactResponses(workspaceHostIdentity(link));
    reconcileQuickTerminalCompanions(link);
    if (!sameHost || !link.state.workspaces.some(({ id }) => id === remoteView))
      remoteView = undefined;
    if (remoteView) operations.clearBrowserPresentation();
    showWorkspaceState();
    return link;
  } catch (error) {
    if (
      !remoteWorkspace &&
      same &&
      workspaceHostRecovery?.status === "connecting" &&
      !shutdown &&
      !quitting
    ) {
      workspaceHostRecovery.status =
        previousStatus === "saved" || previousStatus === "disconnected"
          ? previousStatus
          : "offline";
      showWorkspaceState();
    }
    throw error;
  }
}

async function prepareDesktopWorkspace(request: OperationRequest) {
  const task = workspacePreparation(
    request,
    operations.settings.state.values["workspace.defaultHost"],
  );
  const mayFocus = () => {
    const active = remoteView ? undefined : operations.activeConversationId;
    return (
      (!request.sourceConversation || request.sourceConversation === active) &&
      (!task.conversation || task.conversation === active)
    );
  };
  const focus = (task.focus ?? !!task.conversation) && mayFocus();
  const navigation =
    focus && task.focus ? ++workspaceNavigation : workspaceNavigation;
  const stillFocused = () =>
    focus && navigation === workspaceNavigation && mayFocus();
  if (task.location === "linux") {
    if (task.conversation)
      throw new Error(
        "A desktop conversation cannot move to a Linux workspace",
      );
    let link = remoteWorkspace;
    if (!link?.connected) {
      const target = link?.selection ?? savedHost;
      if (!target)
        throw new Error(
          "Choose Add Linux host in Commands or use codctl before preparing a task on Linux",
        );
      try {
        link = await connections.connect(target);
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        throw new Error(
          `Could not connect to the Linux workspace host "${target.alias}": ${reason}`,
          { cause },
        );
      }
    }
    const prepared = (await link.invoke({
      op: "workspace.prepare",
      ...task,
      focus,
    })) as PreparedWorkspace;
    if (remoteWorkspace === link && stillFocused()) {
      pendingWorkspace = { link, id: prepared.id, navigation };
      followPreparedWorkspace(link);
      showWorkspaceState();
    }
    return prepared;
  }

  if (task.conversation)
    await operations.dispatch({
      op: "context",
      conversation: task.conversation,
    });
  const prepared = (await operations.dispatch({
    op: "workspace.prepare",
    ...task,
  })) as PreparedWorkspace;
  if (task.conversation) {
    await operations.dispatch({
      op: "conversation.move",
      id: task.conversation,
      workspace: prepared.id,
      follow: stillFocused(),
    });
  } else if (stillFocused()) {
    await operations.dispatch({ op: "workspace.focus", id: prepared.id });
    if (remoteView && navigation === workspaceNavigation) {
      remoteView = undefined;
      showWorkspaceState();
    }
  }
  return { ...prepared, location: task.location };
}

async function connectWorkspaceFromCommand(
  request: OperationRequest,
  allowReviewKey: boolean,
) {
  let selection: WorkspaceHostSelection;
  if (request.op === "workspace.reconnect") {
    const previous = remoteWorkspace?.selection ?? savedHost;
    if (!previous) throw new Error("Connect to a Linux host first");
    selection = previous;
  } else {
    selection = workspaceHostSelection({
      alias:
        typeof request.alias === "string"
          ? request.alias.trim()
          : request.alias,
      socketPath: request.socketPath,
      publicKey: allowReviewKey ? request.publicKey : undefined,
    });
  }
  const link = await connections.connect(selection);
  return {
    alias: link.selection.alias,
    workspaceId: link.state.activeWorkspaceId ?? null,
    reviewAccess: link.reviewAccess,
  };
}

async function submitRemoteReview(link: HostLink, request: OperationRequest) {
  const review = link.state.reviews?.find(({ id }) => id === request.id);
  try {
    return await link.invoke(request);
  } catch (error) {
    // The host may have committed the round before the signed reply was lost.
    // Reconnect only the original link and ask for its receipt, never resubmit.
    if (
      !(error instanceof CommandSocketError) ||
      !error.sent ||
      link.connected ||
      !link.reviewAccess ||
      remoteWorkspace !== link ||
      !review ||
      shutdown ||
      quitting
    )
      throw error;
    const recovered = await retryWorkspaceConnection(
      () => connections.connect(link.selection, true),
      () =>
        remoteWorkspace === link && link.reviewAccess && !shutdown && !quitting,
      (problem) => problem instanceof WorkspaceHostError && problem.retryable,
    ).catch(() => undefined);
    if (!recovered?.reviewAccess || recovered !== remoteWorkspace) throw error;
    const saved = (await recovered.invoke({
      op: "review.inspect",
      id: review.id,
    })) as ReviewSummary;
    const receipt = saved.rounds.find(
      ({ id }) => id === request.round,
    )?.submission;
    if (
      recovered !== remoteWorkspace ||
      saved.id !== review.id ||
      saved.workspaceId !== review.workspaceId ||
      !receipt ||
      receipt.requestId !== request.requestId ||
      receipt.conversationId !== review.originConversationId
    )
      throw error;
    return receipt;
  }
}

async function displayCommand(
  request: OperationRequest,
  caller: "renderer" | "socket" = "renderer",
): Promise<unknown> {
  const link = remoteWorkspace;
  const trustedUi = caller === "renderer";
  if (!request || typeof request.op !== "string")
    return operations.dispatch(request, trustedUi);
  if (
    trustedUi &&
    [
      "workspace.create",
      "workspace.focus",
      "workspace.reopen",
      "conversation.move",
    ].includes(request.op)
  )
    request = { ...request, usedAt: Date.now() };
  // Renderer state represents its visible workspaces. The socket's state is
  // the observation endpoint for the process it is attached to.
  if (request.op === "state" && trustedUi) return displayState();
  // A tab choice also supersedes an in-flight request to open a workspace.
  if (trustedUi && request.op === "pane.focus") workspaceNavigation++;
  if (request.op === "workspace.prepare")
    return prepareDesktopWorkspace(request);
  if (request.op === "conversation.accept-transfer")
    throw new Error(
      "A native session can only be sent by an explicit conversation move",
    );
  if (request.op === "conversation.transfer") {
    if (!link?.connected || !link.reviewAccess)
      throw new Error(
        "Connect and pair with the Linux workspace to move this chat",
      );
    if (
      typeof request.id !== "string" ||
      typeof request.workspace !== "string" ||
      typeof request.cwd !== "string"
    )
      throw new Error(
        "Choose the conversation, Linux workspace, and its folder",
      );
    const workspace = link.state.workspaces.find(
      (item) => item.id === request.workspace,
    );
    if (!workspace?.folders.includes(request.cwd))
      throw new Error("Choose a folder attached to the Linux workspace");
    const navigation = workspaceNavigation;
    const receipt = await operations.transfers.move(
      request.id,
      { host: link.selection.alias, workspace: workspace.id, cwd: request.cwd },
      (operation) => link.invoke(operation),
    );
    if (remoteWorkspace === link && navigation === workspaceNavigation) {
      try {
        await link.invoke({ op: "conversation.show", id: receipt.id });
        if (remoteWorkspace === link && navigation === workspaceNavigation) {
          pendingWorkspace = { link, id: workspace.id, navigation };
          followPreparedWorkspace(link);
          showWorkspaceState();
        }
      } catch {
        // The move is already confirmed. The destination may be opened after reconnecting.
      }
    }
    return receipt;
  }
  if (
    request.op === "workspace.connect" ||
    request.op === "workspace.reconnect"
  )
    return connectWorkspaceFromCommand(request, trustedUi);
  if (!trustedUi && request.op.startsWith("remote."))
    throw new Error("Manage the Linux workspace connection from Cod");
  if (request.op === "remote.target")
    return readWorkspaceHostTarget(dataDirectory);
  if (request.op === "remote.cancel") {
    connections.cancel();
    return;
  }
  if (request.op === "remote.disconnect") {
    if (savedHost) {
      saveWorkspaceHostRecovery(
        dataDirectory,
        savedHost,
        false,
        workspaceHostRecovery?.workspaces,
      );
      workspaceHostRecovery = {
        ...workspaceHostRecovery,
        alias: savedHost.alias,
        status: "disconnected",
      };
    }
    connections.stop();
    link?.close();
    remoteWorkspace = undefined;
    pendingWorkspace = undefined;
    remoteView = undefined;
    showWorkspaceState();
    return;
  }
  if (
    request.op === "remote.update-status" ||
    request.op === "remote.activate-update"
  ) {
    if (!link || request.alias !== link.selection.alias)
      throw new Error("Connect to the selected Linux workspace host first.");
    const activating = request.op === "remote.activate-update";
    const expectedBuild = activating
      ? requiredString(request, "build")
      : undefined;
    const result = await workspaceHostUpdate(link.selection, expectedBuild);
    if (result.state === "current") {
      if (activating && result.build !== expectedBuild)
        throw new WorkspaceHostError(
          "The staged host update changed. Check again before restarting.",
        );
      if (remoteWorkspace !== link)
        throw new WorkspaceHostError(
          "The selected Linux connection changed. Open the host update again.",
        );
      if (activating || !link.connected || !link.chatReady) {
        const refreshed = await connections.connect(link.selection);
        if (!refreshed.chatReady)
          throw new WorkspaceHostError(
            "This Linux host is connected but still too old to send messages. Update the host and check again.",
          );
      }
    }
    return result;
  }
  if (request.op === "remote.reconnect-current") {
    // An interrupted send may only recover the existing link. A deliberate
    // disconnect must not fall back to the last saved destination.
    if (request.workspace !== undefined) {
      if (
        !link ||
        link.selection.alias !== request.alias ||
        !link.state.workspaces.some(({ id }) => id === request.workspace)
      )
        throw new Error("The Linux workspace changed.");
      if (link.connected) return;
    }
    const target = link?.selection ?? savedHost;
    if (!target) throw new Error("Connect to a Linux host first");
    const id = request.selectWorkspace;
    if (
      id !== undefined &&
      (request.alias !== target.alias ||
        !workspaceHostRecovery?.workspaces?.some((row) => row.id === id))
    )
      throw new Error("The Linux workspace changed.");
    const connected =
      link?.connected && id !== undefined
        ? link
        : await connections.connect(target, request.workspace !== undefined);
    if (
      connected !== remoteWorkspace ||
      !connected.connected ||
      !sameDestination(connected.selection, target)
    )
      throw new Error("The Linux workspace changed.");
    if (id !== undefined) {
      if (!connected.state.workspaces.some((row) => row.id === id))
        throw new Error("The Linux workspace is no longer available.");
      return { alias: target.alias, workspaceId: id };
    }
    return;
  }
  if (request.op === "terminal.quick-open" && request.location === "local") {
    if (link && requestBelongsToHost(link.state, request)) {
      if (
        typeof request.workspace !== "string" ||
        request.workspace !== remoteView
      )
        throw new Error(
          "Select the Linux workspace before opening its Local shell",
        );
      return operations.openQuickTerminalCompanion(
        request.workspace,
        workspaceHostIdentity(link),
      );
    }
    return operations.dispatch(request, trustedUi);
  }
  if (
    request.op === "terminal.quick-open" &&
    request.location === "linux" &&
    (!link || !requestBelongsToHost(link.state, request))
  )
    throw new Error("Reconnect to the Linux workspace first");
  if (request.op === "browser.close" || request.op === "browser.inspect") {
    const browser = (await operations.dispatch({
      op: "browser.inspect",
      id: request.id,
    })) as BrowserState;
    if (browser.desktopPresentation)
      return remoteBrowserAction(browser, request);
    if (request.op === "browser.inspect") return browser;
  }
  const remoteOwner = link && requestBelongsToHost(link.state, request);
  if (link && request.op === "conversation.move") {
    const remoteDestination = link.state.workspaces.some(
      ({ id }) => id === request.workspace,
    );
    if (remoteDestination !== remoteOwner)
      throw new Error(
        "Choose a destination on the same host as the conversation",
      );
  }
  if (link && remoteOwner) {
    if (
      request.op === "browser.open" &&
      typeof request.url === "string" &&
      (request.url === "about:blank" || /^https?:\/\//i.test(request.url))
    )
      return openRemoteBrowser(link, request);
    if (
      trustedUi &&
      request.op === "browser.open" &&
      typeof request.url === "string" &&
      /^file:/i.test(request.url)
    ) {
      if (!link.reviewAccess)
        throw new Error(
          "Pair this Linux workspace with a Cod desktop to open the page",
        );
      return link.invoke(request);
    }
    // The local command socket does not inherit the renderer's paired proof.
    if (!trustedUi && canUsePairedDesktop(request))
      throw new Error("Use the chat or review in Cod for this Linux action");
    if (request.op === "review.submit")
      return submitRemoteReview(link, request);
    if (
      canUsePairedDesktop(request) &&
      request.op !== "conversation.send" &&
      request.op !== "workspace-host.artifact-submit" &&
      request.op !== "workspace-host.artifact-status"
    )
      return link.invoke(request);
    const conversationProvider = [
      "conversation.send",
      "conversation.native-inspect",
      "conversation.handoff",
      "conversation.reclaim",
    ].includes(request.op)
      ? link.state.conversations.find(({ id }) => id === request.id)?.provider
      : undefined;
    validateRemoteRequest(
      conversationProvider
        ? { ...request, provider: conversationProvider }
        : request,
      {
        alias: link.selection.alias,
        providers: link.providers,
      },
    );
    if (
      trustedUi &&
      request.op === "pane.focus" &&
      request.workspace === remoteView
    ) {
      // The command reply can arrive before an older follow on the watch socket.
      const navigation = workspaceNavigation;
      pendingRemoteTab = requiredString(request, "id");
      try {
        return await link.invoke(request);
      } catch (error) {
        if (navigation === workspaceNavigation) pendingRemoteTab = undefined;
        throw error;
      }
    }
    if (request.op === "conversation.move") {
      const navigation = workspaceNavigation;
      const visible = link.state.workspaces.find(({ id }) => id === remoteView);
      const active = visible?.panes.find(
        ({ id }) => id === visible.activePaneId,
      );
      const follow = workspaceFlag(request, "follow");
      const showing =
        active?.kind === "conversation" &&
        active.conversationId === request.id &&
        (!request.sourceConversation ||
          request.sourceConversation === request.id) &&
        (!pendingRemoteTab || pendingRemoteTab === active.id);
      const moved = (await link.invoke({
        ...request,
        // The desktop has decided whether to follow. Don't ask the host's
        // socket to send a second follow notification for the same move.
        sourceConversation: undefined,
        follow: trustedUi ? follow : (follow ?? true) && showing,
      })) as {
        followed: boolean;
        workspaceId: string;
      };
      if (
        moved.followed &&
        remoteWorkspace === link &&
        navigation === workspaceNavigation
      ) {
        pendingWorkspace = {
          link,
          id: moved.workspaceId,
          navigation: ++workspaceNavigation,
        };
        followPreparedWorkspace(link);
        showWorkspaceState();
      }
      return moved;
    }
    if (request.op === "workspace.reopen") {
      const navigation = ++workspaceNavigation;
      const reopened = (await link.invoke(request)) as { id: string };
      if (remoteWorkspace === link && navigation === workspaceNavigation) {
        pendingWorkspace = { link, id: reopened.id, navigation };
        followPreparedWorkspace(link);
        showWorkspaceState();
      }
      return reopened;
    }
    if (request.op === "pane.close") {
      const workspace = link.state.workspaces.find(
        (item) => item.id === request.workspace,
      );
      const pane = workspace?.panes.find((item) => item.id === request.id);
      return closeRemotePane(
        link,
        request,
        pane?.kind === "browser" ? pane.browserId : undefined,
      );
    }
    if (request.op === "workspace.focus") {
      const navigation = ++workspaceNavigation;
      if (link.connected) await link.invoke(request);
      if (remoteWorkspace === link && navigation === workspaceNavigation) {
        remoteView = String(request.id);
        operations.clearBrowserPresentation();
        showWorkspaceState();
      }
      return;
    }
    return link.invoke(
      request.op === "conversation.send" && !link.reviewAccess
        ? { ...request, requireIdle: true }
        : request,
    );
  }
  if (
    trustedUi &&
    remoteView &&
    /^(conversation|terminal|project|git|file|pane|group|review)\./.test(
      request.op,
    ) &&
    !requestBelongsToHost(operations.snapshot(true), request)
  )
    throw new Error("Select a tab or workspace for this operation");
  if (!trustedUi && request.op === "conversation.move") {
    workspaceFlag(request, "follow");
    if (
      remoteView ||
      operations.activeConversationId !== request.id ||
      (request.sourceConversation && request.sourceConversation !== request.id)
    )
      request = { ...request, follow: false };
  }
  if (
    !trustedUi &&
    request.op === "workspace.create" &&
    request.sourceConversation &&
    (remoteView ||
      operations.activeConversationId !== request.sourceConversation)
  )
    request = { ...request, focus: false };
  const selectsLocalWorkspace =
    trustedUi &&
    ["workspace.focus", "workspace.create", "workspace.reopen"].includes(
      request.op,
    );
  const navigation = selectsLocalWorkspace
    ? ++workspaceNavigation
    : workspaceNavigation;
  const result = await operations.dispatch(
    request,
    trustedUi,
    caller === "socket" &&
      ["conversation.send", "review.submit", "review.deliver"].includes(
        request.op,
      ),
  );
  if (
    remoteView &&
    selectsLocalWorkspace &&
    navigation === workspaceNavigation
  ) {
    remoteView = undefined;
    showWorkspaceState();
  }
  return result;
}

const rendererPath = path.join(__dirname, "index.html");
const rendererUrl = pathToFileURL(rendererPath).href;

const pendingUrls: string[] = [];
let canOpenUrls = false;
async function openExternalUrl(raw: string): Promise<unknown> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  if (!["http:", "https:"].includes(url.protocol)) return;
  if (!canOpenUrls) {
    pendingUrls.push(url.href);
    return;
  }
  try {
    let workspace = operations.activeWorkspaceId;
    if (!workspace)
      workspace = (
        (await operations.dispatch(
          { op: "workspace.create", name: "Browsing" },
          true,
        )) as { id: string }
      ).id;
    const result = await operations.dispatch(
      { op: "browser.open", workspace, url: url.href },
      true,
    );
    if (remoteView) {
      remoteView = undefined;
      showWorkspaceState();
    }
    if (!mainWindow) createWindow();
    mainWindow?.show();
    mainWindow?.focus();
    return result;
  } catch (error) {
    console.error(
      "Could not open external URL",
      error instanceof Error ? error.message : String(error),
    );
  }
}
app.on("open-url", (event, url) => {
  event.preventDefault();
  void openExternalUrl(url);
});
app.on("second-instance", (_event, argv) => {
  for (const argument of argv)
    if (/^https?:\/\//i.test(argument)) void openExternalUrl(argument);
});

app.setName("Cod");
if (!app.commandLine.hasSwitch("user-data-dir")) {
  app.setPath("userData", path.join(dataDirectory, "chromium"));
}
const ownsInstance = app.requestSingleInstanceLock();

function createWindow(): void {
  shellBrowserPresentationReady = false;
  ElectronChromeExtensions.handleCRXProtocol(session.defaultSession);
  mainWindow = new BrowserWindow({
    icon: path.join(__dirname, "cod-icon.png"),
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 500,
    backgroundColor: "#282c34",
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: { x: 12, y: 10 },
        }
      : {}),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // Own native macOS tab-closing and settings accelerators before DOM/menu
  // dispatch. Prevent the DOM duplicate, including when a preview frame has focus.
  // Linux Ctrl+W remains surface-specific (terminal readline owns that key).
  mainWindow.webContents.on("before-input-event", (event, input) => {
    const match = resolveKeybinding(
      nativeKeyInput(input),
      process.platform === "darwin" ? "darwin" : "linux",
      "shell",
    );
    const ownsDevTools =
      match?.command === "devtools.toggle" &&
      resolveKeybinding(
        nativeKeyInput(input),
        process.platform === "darwin" ? "darwin" : "linux",
        "terminal",
      )?.command === "devtools.toggle";
    if (
      !match ||
      (!ownsDevTools &&
        match.command !== "settings" &&
        !(process.platform === "darwin" && isCloseCommand(match.command)))
    )
      return;
    event.preventDefault();
    if (match.dispatch) {
      if (ownsDevTools) toggleDevTools(mainWindow!.webContents);
      else
        mainWindow?.webContents.send("cod:command", { command: match.command });
    }
  });

  const browserSession = session.fromPartition("persist:cod-browser");
  operations.attachBrowserHost(
    mainWindow,
    browserSession,
    path.resolve(process.env.COD_DOWNLOAD_DIR ?? app.getPath("downloads")),
  );
  operations.attachAgentPageHost(
    mainWindow,
    session.fromPartition("cod-agent-pages"),
  );
  mainWindow.once("ready-to-show", () => mainWindow?.show());
  mainWindow.on("close", (event) => {
    // A window close precedes window-all-closed/before-quit. Enter durable
    // shutdown while native views still exist, rather than treating their
    // destruction as explicit tab-close events.
    if (initialized && !quitting) {
      event.preventDefault();
      app.quit();
    }
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url !== rendererUrl) event.preventDefault();
  });
  mainWindow.webContents.on("did-start-navigation", (details) => {
    if (
      details.isMainFrame &&
      !details.isSameDocument &&
      details.url === rendererUrl
    ) {
      // The outgoing document can still send modal IPC before the reload commits.
      shellBrowserPresentationReady = false;
      operations.clearBrowserPresentation();
    }
  });
  mainWindow.webContents.on("did-navigate", (_event, url) => {
    if (url === rendererUrl) shellBrowserPresentationReady = true;
  });
  mainWindow.webContents.on("render-process-gone", () => {
    shellBrowserPresentationReady = false;
    operations.clearBrowserPresentation();
  });
  mainWindow.webContents.on("did-finish-load", () => {
    if (releaseNotice)
      mainWindow?.webContents.send("cod:release-update", releaseNotice);
  });
  void mainWindow.loadFile(rendererPath);
}

async function initializeDesktopWorkspace(
  createOperations: () => ApplicationOperations,
): Promise<boolean> {
  operations = createOperations();
  try {
    await operations.initialize();
    return true;
  } catch (error) {
    if (!(error instanceof WorkspaceDatabaseLoadError)) throw error;
    await app.whenReady();
    const interrupted = error.kind === "interrupted";
    if (!interrupted && error.kind !== "corrupt") {
      await dialog.showMessageBox({
        type: "error",
        title: "Workspace database unavailable",
        message: "Cod could not open the workspace database",
        detail: error.message,
        buttons: ["Quit"],
      });
      return false;
    }
    const { response } = await dialog.showMessageBox({
      type: "warning",
      title: "Workspace database recovery",
      message: interrupted
        ? "Finish workspace database recovery?"
        : "Recover from a damaged workspace database?",
      detail:
        "Cod will preserve the previous workspace files in a recovery folder, then open a fresh workspace.",
      buttons: ["Quit", interrupted ? "Finish recovery" : "Start fresh"],
      defaultId: 0,
      cancelId: 0,
    });
    if (response !== 1) return false;
    let backup: string | undefined;
    try {
      backup = await preserveWorkspaceDatabase(dataDirectory, error);
      operations = createOperations();
      await operations.initialize();
    } catch (cause) {
      await dialog.showMessageBox({
        type: "error",
        title: "Workspace recovery incomplete",
        message: "Cod could not finish workspace recovery",
        detail: `${backup ? `The previous files are saved in ${backup}.` : "Reopen Cod after checking access to the profile folder."}\n\n${cause instanceof Error ? cause.message : "Unable to finish recovery."}`,
        buttons: ["Quit"],
      });
      return false;
    }
    await dialog.showMessageBox({
      type: "info",
      title: "Workspace database preserved",
      message: "Cod recovered with a fresh workspace",
      detail: `Previous workspace files are saved in:\n${backup}`,
      buttons: ["Continue"],
    });
    return true;
  }
}

async function start(): Promise<void> {
  try {
    const hourCycle = desktopHourCycle();
    const started = await initializeDesktopWorkspace(
      () =>
        new ApplicationOperations(
          dataDirectory,
          runningBuild,
          (store, conversations) =>
            new BrowserApplicationService(
              store,
              conversations,
              displayCommand,
              placeRemoteBrowserTab,
            ),
        ),
    );
    if (!started) {
      app.exit(1);
      return;
    }
    const startupUrls = process.argv.filter((argument) =>
      /^https?:\/\//i.test(argument),
    );
    if (app.isPackaged && !pendingUrls.length && !startupUrls.length) {
      try {
        await operations.openReleaseNotes(
          app.getVersion(),
          path.join(app.getAppPath(), "release-notes.md"),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          console.error("Could not open release notes", error);
      }
    }
    savedHost = await readWorkspaceHostTarget(dataDirectory).catch(() => null);
    const recovery = readWorkspaceHostRecovery(dataDirectory, savedHost);
    if (recovery)
      workspaceHostRecovery = {
        alias: recovery.alias,
        status: recovery.enabled
          ? "connecting"
          : recovery.workspaces.length
            ? "disconnected"
            : "saved",
        workspaces: recovery.workspaces,
      };
    initialized = true;
    displayedWorkspace = operations.activeWorkspaceId;
    commandServer = await startCommandSocket(defaultSocketPath(), (request) => {
      if (request?.op === "review.close") {
        const id = requiredString(request, "id");
        return checkReviewEditor(id, (held) =>
          operations.closeReview(id, held),
        );
      }
      return displayCommand(request, "socket");
    });
    await app.whenReady();
    operations.settings.onChange = (value) =>
      mainWindow?.webContents.send("cod:settings", value);
    operations.settings.watch();
    app.once("will-quit", () => operations.settings.dispose());
    await reloadKeymap();
    watchFile(keymapPath, { interval: 500, persistent: false }, () => {
      void reloadKeymap();
    });
    app.once("will-quit", () => unwatchFile(keymapPath));
    const requireShellRenderer = (event: Electron.IpcMainInvokeEvent) => {
      if (
        event.sender !== mainWindow?.webContents ||
        event.senderFrame !== mainWindow.webContents.mainFrame ||
        event.senderFrame.url !== rendererUrl
      )
        throw new Error("Untrusted renderer request");
    };
    const hookContext = (id: string) => {
      const target = operations.localCodexHookContext(id);
      if (remoteView)
        throw new Error("Open the local Codex workspace to review this hook.");
      return target;
    };
    let hookPreview:
      | {
          target: ReturnType<typeof hookContext>;
          approvals: Map<string, CodexHook>;
          configPath: string;
        }
      | undefined;
    let reviewingHook = false;
    async function readHookReview(
      id: string,
      notice?: string,
    ): Promise<CodexHookReviewView> {
      const target = hookContext(id);
      const { hooks, configPath } = await withCodexHookConfig(
        target.cwd,
        async ({ list, userConfigPath }) => ({
          configPath: await userConfigPath(),
          hooks: await list(),
        }),
      );
      if (JSON.stringify(hookContext(id)) !== JSON.stringify(target))
        throw new Error("The Codex chat changed. Open Review hooks again.");
      const approvals = new Map<string, CodexHook>();
      const rows = hooks.map((hook) => {
        const { key: _key, hash: _hash, ...row } = hook;
        const view = {
          ...row,
          event: codexHookDisplay(row.event),
          source: codexHookDisplay(row.source),
          path: codexHookDisplay(row.path),
          target: codexHookDisplay(row.target),
          matcher: row.matcher && codexHookDisplay(row.matcher),
        };
        if (!canApproveCodexHook(hook)) return view;
        const approval = randomUUID();
        approvals.set(approval, hook);
        return { ...view, approval };
      });
      hookPreview = { target, approvals, configPath };
      return { rows, notice };
    }
    ipcMain.handle(
      "cod:review-hooks",
      async (event, id: unknown, approval: unknown) => {
        requireShellRenderer(event);
        if (
          typeof id !== "string" ||
          (approval !== undefined && typeof approval !== "string")
        )
          throw new Error("Invalid Codex hook review request.");
        const parent = mainWindow;
        if (!parent || reviewingHook)
          throw new Error("Wait for the current hook review to finish.");
        reviewingHook = true;
        try {
          if (approval === undefined) {
            hookPreview = undefined;
            return await readHookReview(id);
          }
          const preview = hookPreview;
          const hook = preview?.approvals.get(approval);
          if (!preview || !hook || preview.target.id !== id)
            throw new Error(
              "This hook review has expired. Open Review hooks again.",
            );
          hookPreview = undefined;
          const assertTarget = () => {
            requireShellRenderer(event);
            if (
              mainWindow !== parent ||
              JSON.stringify(hookContext(id)) !== JSON.stringify(preview.target)
            )
              throw new Error(
                "The Codex chat changed. Open Review hooks again.",
              );
          };
          assertTarget();
          await withCodexHookConfig(
            preview.target.cwd,
            async ({ list, userConfigPath }) => {
              if ((await userConfigPath()) !== preview.configPath)
                throw new Error(
                  "The Codex profile changed. Open Review hooks again.",
                );
              verifyCodexHookReview(hook, await list());
            },
          );
          assertTarget();
          const { response } = await dialog.showMessageBox(parent, {
            type: "warning",
            title: "Codex hook trust",
            message: "Trust this Codex hook?",
            detail: codexHookDisplay(
              [
                [hook.event, hook.matcher && `Matcher: ${hook.matcher}`]
                  .filter(Boolean)
                  .join("\n"),
                hook.path,
                hook.target,
                `Working directory: ${preview.target.cwd}`,
                "Codex may run this hook automatically when its event occurs.",
              ].join("\n\n"),
            ),
            buttons: ["Cancel", "Trust hook"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          assertTarget();
          if (response !== 1) return await readHookReview(id);
          const refreshed = await operations.applyLocalCodexHookTrust(
            id,
            (ownerConfigPath, verifyOwner) => {
              if (ownerConfigPath !== preview.configPath)
                throw new Error(
                  "This chat is using a different Codex profile. Reopen Cod with that profile to review the hook.",
                );
              return withCodexHookConfig(preview.target.cwd, ({ trust }) =>
                trust(hook, ownerConfigPath, () => {
                  assertTarget();
                  verifyOwner();
                }),
              );
            },
            hook.key,
            hook.hash,
          );
          return await readHookReview(
            id,
            refreshed
              ? "Codex confirmed trust for this hook."
              : "Trust was saved in Codex settings, but the open session could not confirm the refresh.",
          );
        } finally {
          reviewingHook = false;
        }
      },
    );
    ipcMain.handle("cod:desktop-hour-cycle", (event) => {
      requireShellRenderer(event);
      return hourCycle;
    });
    ipcMain.handle(
      "cod:review-completion-ready",
      async (event, challenge: unknown, ready: unknown) => {
        requireShellRenderer(event);
        if (typeof challenge !== "string" || typeof ready !== "boolean")
          throw new Error("Invalid Review editor response");
        await reviewEditorChecks.acknowledge(
          challenge,
          ready,
          () =>
            event.sender === mainWindow?.webContents &&
            !event.sender.isDestroyed(),
        );
      },
    );
    ipcMain.handle("cod:release-update-open", async (event) => {
      requireShellRenderer(event);
      await openReleaseUpdate();
    });
    ipcMain.handle("cod:release-update-ready", (event) => {
      requireShellRenderer(event);
      const acknowledge = acknowledgeReleaseStartup;
      acknowledgeReleaseStartup = undefined;
      return acknowledge?.().catch((error) =>
        console.error("Could not complete the update", error),
      );
    });
    ipcMain.handle("cod:devtools", (event, id: unknown) => {
      if (
        event.sender !== mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== rendererUrl
      )
        throw new Error("Developer Tools rejected from an untrusted renderer");
      if (id === undefined) toggleDevTools(mainWindow.webContents);
      else {
        if (typeof id !== "string")
          throw new Error("Browser ID must be a string");
        operations.browserDevTools(id);
      }
    });
    ipcMain.handle("cod:settings-open", async (event) => {
      requireShellRenderer(event);
      if (!operations.settings.state.error)
        await operations.settings.update({});
      const error = await shell.openPath(operations.settings.state.path);
      if (error) throw new Error(error);
    });
    let savingClaudePermissions = false;
    ipcMain.handle(
      "cod:claude-permission-preference",
      async (event, mode: unknown) => {
        requireShellRenderer(event);
        const parent = mainWindow;
        const { settings } = operations;
        if (mode === undefined) return settings.claudePermissions;
        if (!parent || (mode !== "default" && mode !== "bypassPermissions"))
          throw new Error("Choose a permission mode in Cod Settings");
        if (savingClaudePermissions)
          throw new Error("Wait for the Claude Code setting to finish saving");
        if (mode === settings.claudePermissions) return mode;
        savingClaudePermissions = true;
        try {
          if (mode === "bypassPermissions") {
            const { response } = await dialog.showMessageBox(parent, {
              type: "warning",
              title: "Claude Code permissions",
              message: "Bypass Claude Code confirmations?",
              detail:
                "Claude Code may run tools without asking after you send a message in a local Cod chat. Managed rules still apply.",
              buttons: ["Cancel", "Bypass confirmations"],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            });
            if (response !== 1 || mainWindow !== parent)
              return settings.claudePermissions;
          }
          await settings.saveClaudePermissions(mode);
          return settings.claudePermissions;
        } finally {
          savingClaudePermissions = false;
        }
      },
    );
    ipcMain.handle("cod:keymap", (event) => {
      requireShellRenderer(event);
      return keymapState;
    });
    ipcMain.handle("cod:keymap-open", async (event) => {
      requireShellRenderer(event);
      await mkdir(dataDirectory, { recursive: true });
      try {
        await writeFile(keymapPath, "{}\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const error = await shell.openPath(keymapPath);
      if (error) throw new Error(error);
    });
    if (process.platform === "darwin")
      app.dock?.setIcon(path.join(__dirname, "cod-icon.png"));
    protocol.handle("cod-preview", async (request) => {
      const url = new URL(request.url),
        asset = url.pathname.slice(1);
      if (
        request.method !== "GET" ||
        url.hostname !== "preview" ||
        !["preview.html", "preview.js", "preview.css"].includes(asset)
      )
        return new Response("Not found", { status: 404 });
      const content = await readFile(path.join(__dirname, asset));
      const type = asset.endsWith(".js")
        ? "text/javascript"
        : asset.endsWith(".css")
          ? "text/css"
          : "text/html";
      return new Response(content, {
        headers: { "Content-Type": type, "X-Content-Type-Options": "nosniff" },
      });
    });
    operations.onDidChange = showWorkspaceState;
    operations.onDidTerminal = (event) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("cod:terminal", event);
      }
    };
    ipcMain.handle(
      "cod:browser-find",
      (event, id: unknown, text: unknown, options: unknown) => {
        if (
          event.sender !== mainWindow?.webContents ||
          event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== rendererUrl ||
          typeof id !== "string" ||
          typeof text !== "string"
        )
          throw new Error("Search rejected from an untrusted renderer");
        if (options !== undefined && (!options || typeof options !== "object"))
          throw new Error("Invalid search options");
        const value = (options ?? {}) as {
          forward?: unknown;
          findNext?: unknown;
        };
        if (
          (value.forward !== undefined && typeof value.forward !== "boolean") ||
          (value.findNext !== undefined && typeof value.findNext !== "boolean")
        )
          throw new Error("Invalid search options");
        return operations.browserFind(
          id,
          text,
          value as { forward?: boolean; findNext?: boolean },
        );
      },
    );
    ipcMain.on(
      "cod:browser-find-visibility",
      (event, id: unknown, visible: unknown) => {
        if (
          event.sender === mainWindow?.webContents &&
          event.senderFrame === event.sender.mainFrame &&
          event.senderFrame.url === rendererUrl &&
          typeof id === "string" &&
          typeof visible === "boolean"
        )
          operations.browserFindVisibility(id, visible);
      },
    );
    ipcMain.on("cod:browser-stop-find", (event, id: unknown) => {
      if (
        event.sender !== mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== rendererUrl ||
        typeof id !== "string"
      )
        return;
      operations.browserStopFind(id);
    });
    ipcMain.on("cod:browser-focus", (event, id: unknown) => {
      if (
        event.sender !== mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== rendererUrl ||
        typeof id !== "string"
      )
        return;
      operations.browserFocus(id);
    });
    ipcMain.on("cod:browser-select", (event, id: unknown) => {
      if (
        event.sender !== mainWindow?.webContents ||
        event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== rendererUrl ||
        typeof id !== "string"
      )
        return;
      operations.browserSelect(id);
    });
    ipcMain.on("cod:browser-layout", (event, layout: BrowserLayout) => {
      if (
        shellBrowserPresentationReady &&
        event.sender === mainWindow?.webContents &&
        event.senderFrame === event.sender.mainFrame &&
        event.senderFrame.url === rendererUrl &&
        layout &&
        Array.isArray(layout.rectangles)
      )
        operations.browserLayout(layout);
    });
    ipcMain.handle(
      "cod:shell-menu",
      (
        event,
        anchor: ShellMenuAnchor,
        items: ShellMenuItem[],
        appearance: ShellMenuAppearance,
      ) => {
        const window = mainWindow;
        if (
          !window ||
          event.sender !== window.webContents ||
          event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== rendererUrl ||
          !anchor ||
          !Number.isFinite(anchor.x) ||
          !Number.isFinite(anchor.y) ||
          (anchor.top !== undefined && !Number.isFinite(anchor.top)) ||
          !Array.isArray(items) ||
          items.length > 128 ||
          !items.every(
            (item) =>
              item === null ||
              (item &&
                typeof item.label === "string" &&
                item.label.length <= 512 &&
                typeof item.shortcut === "string" &&
                item.shortcut.length <= 60 &&
                typeof item.disabled === "boolean" &&
                (item.selected === undefined ||
                  typeof item.selected === "boolean") &&
                (item.title === undefined ||
                  (typeof item.title === "string" &&
                    item.title.length <= 512))),
          )
        )
          return null;
        const [width, height] = window.getContentSize();
        const x = Math.round(Math.max(0, Math.min(width - 1, anchor.x)));
        const y = Math.round(Math.max(0, Math.min(height - 1, anchor.y)));
        if (
          !appearance ||
          typeof appearance.fontSize !== "string" ||
          !/^\d+(?:\.\d+)?px$/.test(appearance.fontSize) ||
          appearance.fontSize.length > 12 ||
          typeof appearance.fontFamily !== "string" ||
          appearance.fontFamily.length > 512
        )
          return null;
        const top =
          anchor.top === undefined
            ? undefined
            : Math.round(Math.max(0, Math.min(y, anchor.top)));
        return operations.browserShellMenu({ x, y, top }, items, appearance);
      },
    );
    ipcMain.handle(
      "cod:browser-cover-modal",
      (event, cover: BrowserModalCover | undefined) => {
        if (
          !shellBrowserPresentationReady ||
          event.sender !== mainWindow?.webContents ||
          event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== rendererUrl ||
          cover?.kind !== "shell-modal" ||
          !Number.isSafeInteger(cover.opening)
        )
          return false;
        return operations.browserCoverModal(cover);
      },
    );
    ipcMain.handle(
      "cod:browser-prepare-modal",
      (event, ids: unknown, opening: unknown) => {
        if (
          !shellBrowserPresentationReady ||
          event.sender !== mainWindow?.webContents ||
          event.senderFrame !== event.sender.mainFrame ||
          event.senderFrame.url !== rendererUrl ||
          typeof opening !== "number" ||
          !Number.isSafeInteger(opening) ||
          opening <= 0
        )
          return [];
        return operations.browserPrepareModal(ids, opening);
      },
    );
    ipcMain.handle(
      "cod:choose-directory",
      async (event, workspace?: string) => {
        requireShellRenderer(event);
        const parent = mainWindow!;
        if (
          remoteWorkspace?.state.workspaces.some(
            (item) => item.id === (workspace ?? remoteView),
          )
        )
          throw new Error("Use the workspace folder picker");
        const result = await dialog.showOpenDialog(parent, {
          title: "Add folder to workspace",
          properties: ["openDirectory", "createDirectory"],
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
    );
    ipcMain.handle(
      "cod:choose-save-file",
      async (event, workspace: string, paneId: string) => {
        requireShellRenderer(event);
        const parent = mainWindow!;
        if (
          remoteWorkspace?.state.workspaces.some(
            (item) => item.id === workspace,
          )
        )
          throw new Error("Use the workspace file picker");
        const defaultPath = operations.fileSaveDefault(workspace, paneId);
        const result = await dialog.showSaveDialog(parent, {
          title: "Save file",
          defaultPath,
          properties: ["createDirectory", "showOverwriteConfirmation"],
        });
        return result.canceled || !result.filePath
          ? null
          : operations.fileSaveChoice(result.filePath);
      },
    );
    ipcMain.handle("cod:invoke", async (event, request: OperationRequest) => {
      if (
        event.sender !== mainWindow?.webContents ||
        event.senderFrame?.url !== rendererUrl
      ) {
        throw new Error("Operation rejected from an untrusted renderer");
      }
      if (
        request.op === "conversation.send" ||
        request.op === "conversation.messenger-answer" ||
        request.op === "conversation.messenger-image" ||
        request.op === "conversation.attachment" ||
        request.op === "file.browse" ||
        request.op === "file.save-choice" ||
        request.op === "remote.update-status" ||
        request.op === "remote.activate-update"
      )
        requireShellRenderer(event);
      if (
        request.op === "conversation.composer" &&
        request.retryConnection !== undefined
      ) {
        if (
          request.retryConnection !== connectionSerial ||
          !remoteWorkspace?.connected ||
          !remoteWorkspace.reviewAccess ||
          !requestBelongsToHost(remoteWorkspace.state, request)
        )
          throw new Error("The Linux workspace changed.");
        delete request.retryConnection;
      }
      const tracked = request.op === "pane.close";
      const started = Date.now();
      if (tracked) runtimeJournal?.record("close-tab-request");
      try {
        const result = await displayCommand(request);
        if (tracked)
          runtimeJournal?.record("close-tab-result", {
            elapsedMs: Date.now() - started,
            closed: (result as { closed?: boolean })?.closed !== false,
          });
        return result;
      } catch (error) {
        if (tracked)
          runtimeJournal?.record("close-tab-error", {
            elapsedMs: Date.now() - started,
          });
        if (error instanceof WorkspaceHostError)
          return {
            workspaceHostFailure: {
              message: error.message,
              details: error.details,
              retryable: error.retryable,
            },
          };
        throw error;
      }
    });
    const settingsItem: Electron.MenuItemConstructorOptions = {
      id: "settings",
      label: "Settings...",
      accelerator: menuAccelerator("settings"),
      click: () =>
        mainWindow?.webContents.send("cod:command", { command: "settings" }),
    };
    const quickTerminalItem: Electron.MenuItemConstructorOptions = {
      id: "terminal.quickToggle",
      label: "Quick Terminal",
      visible: false,
      acceleratorWorksWhenHidden: true,
      click: () => {
        const window = mainWindow;
        if (!window?.isFocused()) return;
        const contents = webContents.getFocusedWebContents();
        const browserId = contents
          ? operations.diagnosticContext(contents.id)?.browserId
          : undefined;
        if (contents && contents !== window.webContents && !browserId) return;
        if (browserId) window.webContents.focus();
        window.webContents.send("cod:command", {
          command: "terminal.quickToggle",
          browserId,
        });
      },
    };
    // Unlike the before-input route, the menu receives keys Chromium leaves
    // unhandled. Website editors and their shortcuts get the first response.
    const toggleFilesItem: Electron.MenuItemConstructorOptions = {
      label: "Toggle files",
      id: "navigation.toggleFiles",
      visible: false,
      acceleratorWorksWhenHidden: true,
      click: () => {
        const window = mainWindow;
        const contents = webContents.getFocusedWebContents();
        if (
          !window?.isFocused() ||
          !contents ||
          operations.diagnosticContext(contents.id)?.role !== "browser" ||
          !window.contentView.children.some(
            (view) =>
              view instanceof WebContentsView && view.webContents === contents,
          )
        )
          return;
        window.webContents.send("cod:command", {
          command: "navigation.toggleFiles",
        });
      },
    };
    const template: Electron.MenuItemConstructorOptions[] =
      process.platform === "darwin"
        ? [
            {
              label: app.name,
              submenu: [
                settingsItem,
                quickTerminalItem,
                toggleFilesItem,
                { type: "separator" },
                { role: "quit" },
              ],
            },
            { role: "editMenu" },
          ]
        : [
            {
              label: "File",
              submenu: [
                settingsItem,
                toggleFilesItem,
                { type: "separator" },
                { role: "quit" },
              ],
            },
            {
              label: "Edit",
              submenu: [
                { role: "copy", accelerator: "Ctrl+Shift+C" },
                { role: "paste", accelerator: "Ctrl+Shift+V" },
              ],
            },
          ];
    refreshKeyboardMenu = () => {
      settingsItem.accelerator = menuAccelerator("settings");
      toggleFilesItem.accelerator = menuAccelerator("navigation.toggleFiles");
      // AppKit can claim Command+Backquote before it reaches a view. Only an
      // explicit binding for it in Cod may take precedence over window cycling.
      quickTerminalItem.accelerator =
        keyboardPlatform === "darwin" &&
        resolveKeybinding(
          {
            key: "`",
            metaKey: true,
            ctrlKey: false,
            altKey: false,
            shiftKey: false,
          },
          keyboardPlatform,
          "shell",
        )?.command === "terminal.quickToggle"
          ? "Command+`"
          : undefined;
      Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    };
    refreshKeyboardMenu();
    createWindow();
    if (
      savedHost &&
      recovery?.enabled &&
      !remoteWorkspace &&
      !connections.connecting &&
      workspaceHostRecovery?.status === "connecting"
    )
      void connections.start(savedHost).catch(() => {});
    startReleaseChecks();
    canOpenUrls = true;
    for (const url of [...pendingUrls.splice(0), ...startupUrls])
      void openExternalUrl(url);
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}

if (ownsInstance) {
  const journal = new DiagnosticJournal(dataDirectory);
  runtimeJournal = journal;
  journal.start(app.getVersion(), runningBuild);
  const contexts = new Map<
    number,
    {
      id: number;
      pid: number;
      type: string;
      role: string;
      browserId?: string;
      workspaceId?: string;
    }
  >();
  const contentContext = (contents: WebContents) => {
    const previous = contexts.get(contents.id);
    const unavailable = previous ?? {
      id: contents.id,
      pid: 0,
      type: "unavailable",
      role: "unknown",
    };
    if (contents.isDestroyed()) return unavailable;
    try {
      const owner = operations?.diagnosticContext(contents.id);
      const context = {
        id: contents.id,
        pid: contents.getOSProcessId() || previous?.pid || 0,
        type: contents.getType(),
        role:
          owner?.role ??
          (mainWindow &&
          !mainWindow.isDestroyed() &&
          contents === mainWindow.webContents
            ? "application"
            : contents.getType()),
        ...(owner
          ? { browserId: owner.browserId, workspaceId: owner.workspaceId }
          : {}),
      };
      contexts.set(contents.id, context);
      return context;
    } catch {
      return unavailable;
    }
  };
  const sample = () => {
    try {
      journal.record("memory", {
        main: process.memoryUsage(),
        freeSystemBytes: os.freemem(),
        totalSystemBytes: os.totalmem(),
        contents: webContents.getAllWebContents().map(contentContext),
        processes: app.getAppMetrics().map((metric) => ({
          pid: metric.pid,
          type: metric.type,
          memory: metric.memory,
          cpuPercent: metric.cpu.percentCPUUsage,
        })),
      });
    } catch {
      journal.record("memory-sample-unavailable");
    }
  };
  void app.whenReady().then(() => {
    sample();
    const timer = setInterval(sample, 30_000);
    timer.unref();
    app.once("will-quit", () => {
      clearInterval(timer);
      sample();
      journal.stop();
    });
  });
  app.on("web-contents-created", (_event, contents) => {
    const updateContext = () => {
      const previous = contexts.get(contents.id);
      const current = contentContext(contents);
      if (JSON.stringify(previous) !== JSON.stringify(current))
        journal.record("renderer-context", current);
    };
    contents.on("dom-ready", updateContext);
    contents.on("did-finish-load", updateContext);
    contents.once("destroyed", () => {
      const context = contexts.get(contents.id);
      if (context) journal.record("renderer-destroyed", context);
      contexts.delete(contents.id);
    });
    contents.on("before-input-event", (_event, input) => {
      // Only the close chord, never arbitrary text or URLs.
      if (
        input.type !== "keyDown" ||
        input.isAutoRepeat ||
        (!input.meta && !input.control) ||
        (input.code !== "KeyW" && input.key.toLowerCase() !== "w")
      )
        return;
      journal.record("close-tab-key", {
        id: contents.id,
        type: contents.getType(),
        meta: input.meta,
        control: input.control,
        shift: input.shift,
        alt: input.alt,
        composing: !!input.isComposing,
        command:
          resolveKeybinding(
            nativeKeyInput(input),
            process.platform === "darwin" ? "darwin" : "linux",
            "shell",
          )?.command ?? null,
      });
    });
    contents.on("render-process-gone", (_event, details) => {
      journal.record("renderer-gone", {
        ...contentContext(contents),
        reason: details.reason,
        exitCode: details.exitCode,
      });
    });
    contents.on("unresponsive", () =>
      journal.record("unresponsive", contentContext(contents)),
    );
    contents.on("responsive", () =>
      journal.record("responsive", contentContext(contents)),
    );
  });
  app.on("child-process-gone", (_event, details) =>
    journal.record("child-gone", {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
    }),
  );
  // Observe fatal exceptions without suppressing Node's normal fatal exit.
  process.on("uncaughtExceptionMonitor", (_error, origin) =>
    journal.record("fatal-exception", { origin }),
  );
}
if (ownsInstance) void start();
else app.quit();
app.on("window-all-closed", () => app.quit());
let quitting = false;
let choosingQuit = false;
let shutdown: Promise<void> | undefined;

function quitSessionLabel(name: string, limit: number): string {
  const characters = Array.from(name.replace(/\s+/g, " ").trim());
  return characters.length > limit
    ? characters.slice(0, limit - 1).join("") + "…"
    : characters.join("");
}

// Only the trusted shell knows which edits still have no durable copy.
function draftsSaved(shell: WebContents): Promise<boolean> {
  const reply = "cod:drafts-saved:" + randomUUID();
  return new Promise((resolve) => {
    const finish = (saved: boolean) => {
      clearTimeout(timer);
      shell.ipc.removeListener(reply, receive);
      resolve(saved);
    };
    const receive = (event: Electron.IpcMainEvent, saved: boolean) => {
      if (
        event.senderFrame === shell.mainFrame &&
        event.senderFrame.url === rendererUrl
      )
        finish(saved === true);
    };
    const timer = setTimeout(() => finish(false), 2000);
    shell.ipc.on(reply, receive);
    shell.send("cod:check-drafts", reply);
  });
}

async function confirmQuit(): Promise<"leave" | "stop" | "cancel"> {
  if (
    mainWindow &&
    mainWindow.webContents.getURL() === rendererUrl &&
    !(await draftsSaved(mainWindow.webContents))
  ) {
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: "Quit Cod",
      message: "A chat draft may not be saved",
      detail:
        "Cancel to review the draft or retry saving. Quitting now may lose unsaved changes.",
      buttons: ["Quit Anyway", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) return "cancel";
  }
  const status = operations.quitStatus();
  const count = status.active.length;
  if (!count) return "stop";
  const lines = status.active
    .slice(0, 5)
    .map(
      ({ workspace, session }) =>
        `• ${quitSessionLabel(workspace, 28)} — ${quitSessionLabel(session, 42)}`,
    );
  const remaining = count - lines.length;
  if (remaining) lines.push(`… and ${remaining} more`);
  const choices = status.canLeaveRunning
    ? ["Leave Running", "Stop", "Cancel"]
    : ["Stop", "Cancel"];
  const options: Electron.MessageBoxOptions = {
    type: "question",
    title: "Quit Cod",
    message:
      count === 1
        ? "One local agent is active"
        : `${count} local agents are active`,
    detail: lines.join("\n"),
    buttons: choices,
    defaultId: choices.length - 1,
    cancelId: choices.length - 1,
    noLink: true,
  };
  const { response } = await (mainWindow
    ? dialog.showMessageBox(mainWindow, options)
    : dialog.showMessageBox(options));
  const selected = choices[response];
  if (selected === "Leave Running")
    return operations.quitStatus().canLeaveRunning ? "leave" : confirmQuit();
  return selected === "Stop" ? "stop" : "cancel";
}

app.on("before-quit", (event) => {
  if (!initialized || quitting) return;
  event.preventDefault();
  if (choosingQuit || shutdown) return;
  choosingQuit = true;
  void confirmQuit().then(
    (decision) => {
      choosingQuit = false;
      if (decision === "cancel") {
        cancelReleaseRestart();
        return;
      }
      const restart = releaseRestart;
      releaseRestart = undefined;
      releaseStop?.abort();
      commandServer?.close();
      commandServer = null;
      connections.stop();
      remoteWorkspace?.close();
      remoteWorkspace = undefined;
      shutdown = operations
        .shutdown(decision === "leave")
        .then(async () => {
          if (restart) return restart.commit();
          if (process.platform === "darwin" && app.isPackaged) {
            const guard = await prepareMacQuit();
            app.once("quit", () => void guard.commit().catch(console.error));
          }
        })
        .catch(async (error) => {
          restart?.cancel();
          if (restart) {
            const options: Electron.MessageBoxOptions = {
              type: "error",
              message: "Could not install the update.",
              detail: "The installed version of Cod was kept.",
            };
            await (mainWindow
              ? dialog.showMessageBox(mainWindow, options)
              : dialog.showMessageBox(options));
          }
          throw error;
        })
        .finally(() => {
          quitting = true;
          app.quit();
        });
      void shutdown.catch((error) => console.error(error));
    },
    (error) => {
      choosingQuit = false;
      cancelReleaseRestart();
      console.error(error);
    },
  );
});
