import { dismissPopoversOutside } from "./ui-kit";
import { newTab } from "./ui/new-tab";
import { updateLiveActivity } from "./ui/turn-activity";
import { configureKeymap } from "./keyboard";
import { keyboardPlatform, updateKeymapStatus } from "./ui/keyboard-ui";
import { createContentFind } from "./ui/content-find";
import { applyAppearance, initializeAppearance } from "./ui/appearance";
import type { DesktopOperationName } from "./ui/contracts";
import { createWorkspaceView } from "./ui/workspace-view";
import { createCommands } from "./ui/commands";
import { createFocusManager } from "./ui/focus";
import {
  actionButton as paneButton,
  showActionError,
} from "./ui/action-feedback";
import {
  WorkspaceHostError,
  type WorkspaceHostFailureResult,
} from "./remote-workspace/recovery-error";
import { createPaneLayout } from "./ui/pane-layout";
import { createWorkspaceNavigation } from "./ui/workspace-navigation";
import { createBrowserViews } from "./ui/browser-views";
import { createQuickTerminal } from "./ui/quick-terminal";
import { createConversationViews } from "./ui/conversation-views";
import { createDocumentViews } from "./ui/document-views";
import { FileTree } from "./ui/files";
import { icon, uiButton } from "./ui-kit";
import { createTerminalViews } from "./ui/terminal-views";
import { withReviewEditorFence } from "./review-pane";
import type { AppState, CodBridge, WorkspaceState } from "./types";

declare global {
  interface Window {
    cod: CodBridge;
  }
}

applyAppearance();

const panes = document.querySelector<HTMLDivElement>("#panes")!;
const workspaceName =
  document.querySelector<HTMLHeadingElement>("#workspace-name")!;
const status = document.querySelector<HTMLElement>("#status")!;
const focus = createFocusManager(panes, (id) => browsers.focusNative(id));
let renderedState: AppState | undefined;
const renderWaiters = new Set<() => void>();
let state: AppState = {
  workspaces: [],
  activeWorkspaceId: null,
  conversations: [],
  terminals: [],
  browsers: [],
  drafts: {},
};
const browsers = createBrowserViews(panes, () => state, invoke, focus);
window.cod.onBrowserPointerDown(() => dismissPopoversOutside());
const terminals = createTerminalViews(() => state, invoke);
const quickTerminal = createQuickTerminal(
  () => state,
  invoke,
  terminals,
  focus,
  browsers.stageBrowserBackdrop,
  () => commands.shortcutOriginSurface(),
);
document.querySelector("#pane-visibility")!.append(quickTerminal.trigger);
const documents = createDocumentViews(
  () => state,
  panes,
  invoke,
  render,
  setStatus,
  (key, modified) => layout.documentModified(key, modified),
);
let hourCycle: Intl.DateTimeFormatOptions["hourCycle"];
const hourCycleReady = window.cod.desktopHourCycle().then(
  (cycle) => {
    hourCycle = cycle;
  },
  () => undefined,
);
const chats = createConversationViews({
  getState: () => state,
  hourCycle: () => hourCycle,
  invoke,
  host: panes,
  invalidate: render,
  whenRendered,
  report: setStatus,
  openReference: (workspace, reference, conversation, kind) =>
    workspaceView.openReference(workspace, reference, conversation, kind),
  actionButton: paneButton,
});
const layout = createPaneLayout(() => state, invoke, {
  whenRendered,
  newTab: (workspace, group) => commands.newTab(workspace, group),
  chooseTabType: (anchor, workspace, group) =>
    commands.chooseTabType(anchor, workspace, group),
  markdownPreview: (workspace, pane, side) =>
    commands.markdownPreview(workspace, pane, side),
  refreshView: () => {
    finder.close(false);
    render();
  },
  renderPane: (workspace, pane) => workspaceView.pane(workspace, pane),
  saveFile: documents.save,
  documentModified: documents.modified,
  conversationActions: (c, rename) => commands.conversationActions(c, rename),
  tabCloseShortcutSurface: (workspace, pane) =>
    commands.tabCloseShortcutSurface(workspace, pane),
  nativeLayout: browsers.layout,
});
type ReleaseUpdateNotice = import("./release-update").ReleaseUpdateNotice;
let releaseNotice: ReleaseUpdateNotice | null = null;
const manualReplacementHint = "Quit Cod before replacing it.";
function manualInstallerReady(notice: ReleaseUpdateNotice | null): boolean {
  return notice?.status === "ready" && !notice.restarts;
}
const downloadUpdate = uiButton("", "quiet", icon("download"));
const updateLabel = document.createElement("span");
updateLabel.className = "ui-button-label";
downloadUpdate.append(updateLabel);
downloadUpdate.dataset.focusKey = "release-update";
let activatingUpdate = false;
downloadUpdate.onclick = async () => {
  if (
    !releaseNotice ||
    activatingUpdate ||
    releaseNotice.status === "downloading"
  )
    return;
  activatingUpdate = true;
  try {
    await window.cod.openReleaseUpdate();
  } catch {
    setStatus("Could not prepare the update. Try again.");
  } finally {
    activatingUpdate = false;
  }
};
downloadUpdate.classList.add("release-update", "compact-text");
downloadUpdate.hidden = true;
document.querySelector("#pane-visibility")!.prepend(downloadUpdate);
window.cod.onReleaseUpdate((notice) => {
  const installerReady = manualInstallerReady(notice);
  if (installerReady && !manualInstallerReady(releaseNotice)) {
    window.clearTimeout(statusTimeout);
    statusTimeout = undefined;
  }
  releaseNotice = notice;
  if (statusTimeout === undefined) renderStatus();
  downloadUpdate.hidden = !notice;
  if (!notice) return;
  const { status, version } = notice;
  const updateLabels = {
    available: [
      `Update to ${version}`,
      `Download Cod ${version} update`,
      "download",
    ],
    downloading: ["Preparing…", `Preparing Cod ${version} update`, "download"],
    ready: [
      "Open installer",
      `Open installer for Cod ${version}`,
      "folder-open",
    ],
    retry: ["Retry update", `Retry update to Cod ${version}`, "reload"],
    manual: [`View ${version}`, `View ${version} release for Cod`, "file"],
  } as const;
  const direct =
    notice.restarts && (status === "available" || status === "ready");
  const [label, title, glyph] = direct
    ? ([
        `Install ${version} & restart`,
        `Install and restart Cod ${version}`,
        "download",
      ] as const)
    : updateLabels[status];
  updateLabel.textContent = label;
  downloadUpdate.replaceChildren(icon(glyph), updateLabel);
  downloadUpdate.setAttribute(
    "aria-label",
    status === "available" && !direct ? label : title,
  );
  const busy = String(status === "downloading");
  downloadUpdate.setAttribute("aria-disabled", busy);
  downloadUpdate.setAttribute("aria-busy", busy);
  downloadUpdate.title = installerReady
    ? `${title}\n${manualReplacementHint}`
    : title;
});
const navigation = createWorkspaceNavigation(() => state, invoke, {
  folderDialog: (workspace, restoreFocus) =>
    commands.folder(workspace, restoreFocus),
  conversationActions: (c, rename) => commands.conversationActions(c, rename),
});
const projects = new FileTree(
  document.querySelector("#project-panel")!,
  invoke,
  { addFolder: (workspace) => commands.folder(workspace), focus, whenRendered },
);

const finder = createContentFind(
  () => state,
  focus,
  terminals.find,
  browsers.layout,
);
const commands = createCommands(() => state, invoke, panes, setStatus, {
  focus,
  whenRendered,
  files: projects,
  layout,
  chat: chats,
  navigation,
  saveFile: documents.save,
  focusNativeView: browsers.focusNative,
  showBrowserZoom: browsers.showZoom,
  showDownloads: browsers.showDownloads,
  quickTerminal,
  stageBrowserBackdrop: browsers.stageBrowserBackdrop,
  find: finder,
});

const workspaceView = createWorkspaceView(
  panes,
  workspaceName,
  () => state,
  invoke,
  setStatus,
  () => commands.workspace("create"),
  {
    newTab: (workspace, pane) =>
      newTab({
        file: () => commands.newFileInBlankTab(workspace, pane.id),
        browser: () =>
          commands.browser({ workspace: workspace.id, pane: pane.id }),
        chat: () => commands.newConversation(workspace.id, pane.id),
        terminal: () =>
          commands.terminal({ workspace: workspace.id, pane: pane.id }),
      }),
    chatOpen: commands.chatOpen,
    chats,
    documents,
    browsers,
    terminals,
    layout,
    focus,
    projects,
  },
);
function render() {
  workspaceView.render();
  finder.reconcile();
  renderedState = state;
  for (const complete of [...renderWaiters]) complete();
}
function whenRendered(
  check: () => boolean | undefined,
  signal: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      renderWaiters.delete(complete);
      signal.removeEventListener("abort", cancelled);
      resolve(ready);
    };
    const cancelled = () => finish(false);
    const complete = () => {
      if (signal.aborted) return finish(false);
      if (renderedState !== state) return;
      const decision = check();
      if (decision !== undefined) finish(decision);
    };
    renderWaiters.add(complete);
    signal.addEventListener("abort", cancelled, { once: true });
    complete();
  });
}

function activeWorkspace(): WorkspaceState | undefined {
  return state.workspaces.find(
    (workspace) => workspace.id === state.activeWorkspaceId,
  );
}

let statusTimeout: number | undefined;
function renderStatus(message = "", keepOverview = false): void {
  const fallback = manualInstallerReady(releaseNotice)
    ? manualReplacementHint
    : "";
  status.classList.toggle("with-overview", message ? keepOverview : !!fallback);
  status.textContent = message || fallback;
  status.title = message || fallback;
}
function setStatus(message: string, { keepOverview = false } = {}): void {
  window.clearTimeout(statusTimeout);
  renderStatus(message, keepOverview);
  statusTimeout = window.setTimeout(() => {
    statusTimeout = undefined;
    renderStatus();
  }, 5000);
}

async function invoke<T>(
  op: DesktopOperationName,
  values: Record<string, unknown> = {},
  options: { reportError?: boolean } = {},
): Promise<T> {
  const surface =
    document.activeElement?.closest("dialog, [data-pane-id]") ?? null;
  try {
    const result = await window.cod.invoke<T | WorkspaceHostFailureResult>({
      op,
      ...values,
    });
    if (
      (op.startsWith("remote.") ||
        op === "workspace.connect" ||
        op === "workspace.reconnect") &&
      result &&
      typeof result === "object" &&
      "workspaceHostFailure" in result
    ) {
      const { message, details, retryable } = result.workspaceHostFailure;
      throw new WorkspaceHostError(message, details, retryable);
    }
    return result as T;
  } catch (cause) {
    const error =
      cause instanceof WorkspaceHostError
        ? cause
        : new Error(
            (cause instanceof Error ? cause.message : String(cause)).replace(
              /^Error invoking remote method ['"][^'"]+['"]:\s*(?:Error:\s*)?/,
              "",
            ),
          );
    if (options.reportError !== false) {
      if (surface?.isConnected) showActionError(error, surface);
      else setStatus(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }
}

window.cod.onCommand(({ command, browserId }) => {
  void commands.execute(command, browserId);
});

window.cod.onReviewCompletion(({ challenge, reviewId }) => {
  let ready = false;
  void withReviewEditorFence(reviewId, async () => {
    ready = true;
    await window.cod.reviewCompletionReady(challenge, true);
  }).catch(() => {
    if (!ready)
      void window.cod.reviewCompletionReady(challenge, false).catch(() => {});
  });
});

let pendingStateRender = false;
window.cod.onDraftSaveCheck(chats.draftsSaved);
window.cod.onState((next) => {
  state = next;
  quickTerminal.reconcile();
  commands.refresh();
  if (pendingStateRender) return;
  pendingStateRender = true;
  requestAnimationFrame(() => {
    pendingStateRender = false;
    render();
  });
});
const keymapReady = window.cod.getKeymap().then((keymap) => {
  configureKeymap(keymap.overrides, keyboardPlatform);
  updateKeymapStatus(keymap);
});
window.cod.onKeymap((keymap) => {
  configureKeymap(keymap.overrides, keyboardPlatform);
  updateKeymapStatus(keymap);
  render();
});
void Promise.all([keymapReady, hourCycleReady, initializeAppearance()])
  .then(() => invoke<AppState>("state"))
  .then((next) => {
    state = next;
    quickTerminal.reconcile();
    render();
    if (
      document.activeElement === document.body &&
      !document.querySelector("dialog[open]")
    )
      panes
        .querySelector<HTMLTextAreaElement>(
          '[data-active="true"] textarea[aria-label="Message"]',
        )
        ?.focus();
    document.body.dataset.ready = "true";
    return window.cod.releaseUpdateReady();
  })
  .catch(() => undefined);

if (navigator.userAgent.includes("Mac"))
  document.body.classList.add("platform-mac");

const activityClock = setInterval(() => updateLiveActivity(), 1000);

window.addEventListener(
  "beforeunload",
  () => {
    clearInterval(activityClock);
    commands.dispose();
    chats.dispose();
    finder.dispose();
    layout.dispose();
    workspaceView.dispose();
    projects.dispose();
    focus.dispose();
    browsers.dispose();
    terminals.dispose();
    documents.dispose();
  },
  { once: true },
);
