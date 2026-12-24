import { webLinkMenu } from "./web-links";
import { localFileAddress } from "../browser/address";
import { actionButton as paneButton } from "./action-feedback";
import { reviewPane, updateReview } from "../review-pane";
import { previewPane, diffPane } from "../resource-panes";
import type { AppState, WorkspaceState, PaneState } from "../types";
import type { Invoke } from "./contracts";
import type { createConversationViews } from "./conversation-views";
import type { createDocumentViews } from "./document-views";
import type { createBrowserViews } from "./browser-views";
import type { createTerminalViews } from "./terminal-views";
import type { createPaneLayout } from "./pane-layout";
import type { createFocusManager } from "./focus";
import type { FileTree } from "./files";
import type { createCommands } from "./commands";

function decodedFileReference(reference: string): string | undefined {
  if (!/%[\da-f]{2}/i.test(reference)) return;
  try {
    const parts = reference.split("/");
    const decoded = parts.map((part) => decodeURIComponent(part));
    // An escaped filename must not change the path separators or root.
    if (
      decoded.some(
        (part, index) =>
          part !== parts[index] &&
          (/[/\\\x00-\x1f\x7f]/.test(part) || part === "." || part === ".."),
      )
    )
      return;
    const path = decoded.join("/");
    const explicitRoot = /^(?:~\/|[a-z]:)/i;
    if (explicitRoot.test(path) && !explicitRoot.test(reference)) return;
    return path;
  } catch {
    return;
  }
}

interface Views {
  chatOpen: ReturnType<typeof createCommands>["chatOpen"];
  newTab: (workspace: WorkspaceState, pane: PaneState) => HTMLElement;
  chats: ReturnType<typeof createConversationViews>;
  documents: ReturnType<typeof createDocumentViews>;
  browsers: ReturnType<typeof createBrowserViews>;
  terminals: ReturnType<typeof createTerminalViews>;
  layout: ReturnType<typeof createPaneLayout>;
  focus: ReturnType<typeof createFocusManager>;
  projects: FileTree;
}
export function createWorkspaceView(
  panes: HTMLElement,
  workspaceName: HTMLElement,
  getState: () => AppState,
  invoke: Invoke,
  setStatus: (message: string) => void,
  createWorkspace: () => void,
  views: Views,
) {
  const { chats, documents, browsers, terminals, layout, focus, projects } =
    views;
  const resourcePanes = new Map<string, HTMLElement>();
  const activeWorkspace = () =>
    getState().workspaces.find((w) => w.id === getState().activeWorkspaceId);
  const viewScrolls = new Map<string, { top: number; bottom: boolean }>();
  const editorSelections = new Map<
    string,
    {
      start: number;
      end: number;
      direction: HTMLTextAreaElement["selectionDirection"];
      top: number;
      left: number;
    }
  >();
  let outgoingChat:
    { workspace: string; pane: string; view: HTMLElement } | undefined;
  let browserReveal:
    | {
        pane: string;
        source: string;
        url: string;
        element: HTMLElement;
        timer: number;
      }
    | undefined;
  function clearBrowserReveal() {
    if (!browserReveal) return;
    window.clearTimeout(browserReveal.timer);
    browserReveal.element.remove();
    browserReveal = undefined;
  }
  function showBrowserReveal(
    pane: string,
    url: string,
    chat: NonNullable<typeof outgoingChat>,
    previous: DOMRect,
  ) {
    const slot = resourcePanes
      .get(pane)
      ?.querySelector<HTMLElement>(".browser-content");
    if (!slot?.getClientRects().length) return;
    clearBrowserReveal();
    const reserved = slot.getBoundingClientRect();
    const cover = document.createElement("div");
    cover.className = "browser-reveal-previous";
    cover.inert = true;
    cover.setAttribute("aria-hidden", "true");
    const surface = document.createElement("div");
    Object.assign(surface.style, {
      position: "absolute",
      display: "flex",
      top: `${previous.top - reserved.top}px`,
      left: `${previous.left - reserved.left}px`,
      width: `${previous.width}px`,
      height: `${previous.height}px`,
    });
    surface.append(chat.view);
    cover.append(surface);
    slot.append(cover);
    // The native view covers this surface when its layer presents. Bound
    // the handoff in case the view cannot produce a frame.
    browserReveal = {
      pane,
      source: chat.pane,
      url,
      element: cover,
      timer: window.setTimeout(clearBrowserReveal, 750),
    };
  }
  let rendering = false;
  function render(): void {
    rendering = true;
    try {
      const activeElement = document.activeElement as HTMLElement | null;
      const scrolls = viewScrolls;
      for (const input of panes.querySelectorAll<HTMLTextAreaElement>(
        ".pane:not([aria-hidden=true]) textarea",
      )) {
        const id = input.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
        if (id)
          editorSelections.set(id + ":" + input.getAttribute("aria-label"), {
            start: input.selectionStart,
            end: input.selectionEnd,
            direction: input.selectionDirection,
            top: input.scrollTop,
            left: input.scrollLeft,
          });
      }
      for (const element of panes.querySelectorAll<HTMLElement>(
        ".transcript",
      )) {
        const id =
          element.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
        if (id)
          scrolls.set(id, {
            top: element.scrollTop,
            bottom:
              element.scrollHeight - element.clientHeight - element.scrollTop <
              60,
          });
      }
      browsers.reconcile();
      const returnFocus = focus.capture();
      chats.reconcile();
      documents.reconcile();
      layout.reconcile();
      terminals.reconcile();
      const workspace = activeWorkspace();
      const selected = workspace?.panes.find(
        (pane) => pane.id === workspace.activePaneId,
      );
      const solo =
        workspace?.groups.filter((group) => !group.hidden).length === 1;
      const record =
        selected?.kind === "browser" && solo
          ? getState().browsers.find(
              (browser) => browser.id === selected.browserId,
            )
          : undefined;
      const modalOpen = record && document.querySelector("dialog[open]");
      const reveal =
        record &&
        record.visible === false &&
        record.nativeTabId !== undefined &&
        !record.loading &&
        !record.error &&
        !record.agentPage &&
        record.url !== "about:blank" &&
        outgoingChat?.view.isConnected &&
        workspace?.id === outgoingChat.workspace &&
        workspace.panes.some((pane) => pane.id === outgoingChat?.pane) &&
        !modalOpen
          ? outgoingChat
          : undefined;
      const previous = reveal?.view.getBoundingClientRect();
      if (
        browserReveal &&
        (!record ||
          browserReveal.pane !== selected?.id ||
          browserReveal.url !== record.url ||
          !workspace?.panes.some((pane) => pane.id === browserReveal?.source) ||
          record.loading ||
          record.error ||
          modalOpen)
      )
        clearBrowserReveal();
      for (const [id, view] of resourcePanes) {
        if (view.dataset.viewKind === "document" && view.parentElement) {
          const group = workspace && visibleGroup(workspace, id, view);
          const editor = view.querySelector("textarea");
          // Keep one text editor laid out under the browser in this
          // group. The normal document render restores its enabled state.
          if (
            editor &&
            group &&
            workspace?.panes.some(
              (p) => p.id === group.activePaneId && p.kind === "browser",
            ) &&
            !view.querySelector(".pane-message")
          ) {
            view.dataset.active = "false";
            editor.disabled = true;
            view.ariaHidden = "true";
          } else if (view.ariaHidden === "true") {
            view.ariaHidden = null;
            if (group?.activePaneId !== id) view.remove();
          }
        }
        if (view.firstElementChild?.classList.contains("markdown-preview")) {
          if (workspace && retainPreview(workspace, id, view)) continue;
        } else if (
          getState().workspaces.some((w) => w.panes.some((p) => p.id === id))
        )
          continue;
        view.firstElementChild?.dispatchEvent(new Event("cod:dispose-view"));
        view.remove();
        resourcePanes.delete(id);
      }
      const remote = getState().remoteWorkspace;
      const place =
        workspace && remote?.ids.includes(workspace.id) ? remote : null;
      workspaceName.textContent = workspace?.name ?? "No workspace";
      if (place)
        workspaceName.textContent +=
          " (" + place.alias + (place.connected ? ")" : ", disconnected)");
      if (!workspace) {
        layout.applySettings();
        const empty = document.createElement("div");
        empty.className = "empty-workspace";
        const content = document.createElement("div");
        const title = document.createElement("strong");
        title.textContent = "Cod";
        const text = document.createElement("p");
        text.append(paneButton("New workspace", async () => createWorkspace()));
        content.append(title, text);
        empty.append(content);
        panes.replaceChildren(empty);
      } else {
        layout.applySettings(workspace);
        const content = layout.render(workspace);
        if (panes.firstElementChild !== content) panes.replaceChildren(content);
      }
      projects.update(workspace);
      if (reveal && previous && selected && record)
        showBrowserReveal(selected.id, record.url, reveal, previous);
      const chat =
        selected?.kind === "conversation" && solo
          ? resourcePanes.get(selected.id)
          : undefined;
      outgoingChat =
        workspace && selected && chat
          ? { workspace: workspace.id, pane: selected.id, view: chat }
          : undefined;
      for (const element of panes.querySelectorAll<HTMLElement>(
        ".transcript",
      )) {
        const id =
          element.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
        const saved = id ? scrolls.get(id) : undefined;
        element.scrollTop =
          saved && !saved.bottom ? saved.top : element.scrollHeight;
        element.dispatchEvent(new Event("cod:transcript-scroll-restored"));
      }
      for (const input of panes.querySelectorAll<HTMLTextAreaElement>(
        ".pane:not([aria-hidden=true]) textarea",
      )) {
        const id = input.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
        const saved = id
          ? editorSelections.get(id + ":" + input.getAttribute("aria-label"))
          : undefined;
        if (saved) {
          input.setSelectionRange(saved.start, saved.end, saved.direction);
          input.scrollTop = saved.top;
          input.scrollLeft = saved.left;
          if (input.classList.contains("file-editor"))
            input.dispatchEvent(new Event("scroll"));
        }
      }
      // Native views retain their own focus and selection across renderer updates.
      // Restoring an old native origin here can undo an explicit tab switch before
      // its new layout has been applied. Only modal cancellation restores it.
      if (!returnFocus.browserId) {
        focus.restore(returnFocus);
        if (
          activeElement?.isConnected &&
          activeElement.closest("[data-pane-id]")
        )
          activeElement.focus({ preventScroll: true });
      }
      browsers.layout();
    } finally {
      rendering = false;
    }
  }

  function visibleGroup(
    workspace: WorkspaceState,
    id: string,
    view: HTMLElement,
  ) {
    const group = workspace.groups.find(
      (g) => !g.hidden && g.paneIds.includes(id),
    );
    return group &&
      group.id === view.closest<HTMLElement>(".tab-group")?.dataset.groupId
      ? group
      : undefined;
  }

  // Detaching an iframe destroys its browsing context. Keep at most the
  // latest Markdown preview in each visible group of the current workspace.
  function retainPreview(
    workspace: WorkspaceState,
    id: string,
    view: HTMLElement,
  ) {
    const group = visibleGroup(workspace, id, view);
    if (!group) return false;
    const pane = workspace.panes.find((p) => p.id === id);
    if (!pane || !layout.previewing(pane)) return false;
    const path =
      pane.kind === "document"
        ? (pane.canonicalPath ?? pane.filePath)
        : pane.kind === "preview" && !pane.format
          ? pane.filePath
          : undefined;
    if (
      !path ||
      path !== view.firstElementChild?.getAttribute("data-document-key")
    )
      return false;

    const active = workspace.panes.find((p) => p.id === group.activePaneId);
    if (!active || (active !== pane && layout.previewing(active))) return false;
    view.inert = active !== pane;
    if (view.inert) view.dataset.active = "false";
    return true;
  }

  function renderPane(workspace: WorkspaceState, pane: PaneState): HTMLElement {
    let container = resourcePanes.get(pane.id);
    const remoteHost = getState().remoteWorkspace;
    const remote = remoteHost?.ids.includes(workspace.id)
      ? remoteHost
      : undefined;
    const privateReviewUnavailable =
      pane.kind === "review" && remote && !remote.reviewAccess;
    const kind = privateReviewUnavailable
      ? "remote-review-unavailable"
      : pane.kind === "document" && !pane.filePath
        ? "draft-chat"
        : pane.kind === "document" && layout.previewing(pane)
          ? "document-preview"
          : pane.kind === "preview"
            ? `preview:${pane.format ?? "markdown"}`
            : pane.kind;
    if (container?.dataset.viewKind !== kind) {
      container?.firstElementChild?.dispatchEvent(
        new Event("cod:dispose-view"),
      );
      container = undefined;
    }
    if (!container) {
      container = document.createElement("section");
      container.className = "pane";
      container.dataset.testid = "pane";
      container.dataset.paneId = pane.id;
      container.dataset.viewKind = kind;
      container.addEventListener("focusin", () => {
        // Reattaching views and restoring their controls is not a new navigation
        // request. Echoing it to the backend can undo an explicit pane command.
        if (rendering) return;
        const current = getState().workspaces.find((w) =>
          w.panes.some((item) => item.id === pane.id),
        );
        if (current && current.activePaneId !== pane.id)
          void invoke("pane.focus", {
            workspace: current.id,
            id: pane.id,
          }).catch(() => undefined);
      });
      resourcePanes.set(pane.id, container);
    }
    const wasActive = container.dataset.active === "true";
    container.dataset.active = String(workspace.activePaneId === pane.id);
    if (
      pane.kind === "preview" &&
      !wasActive &&
      workspace.activePaneId === pane.id
    )
      container
        .querySelector(".markdown-preview")
        ?.dispatchEvent(new Event("cod:refresh-preview"));
    let content: HTMLElement | undefined;
    if (
      privateReviewUnavailable ||
      (remote &&
        pane.kind === "browser" &&
        !getState().browsers.some(
          (browser) =>
            browser.id === pane.browserId &&
            browser.workspaceId === workspace.id,
        ))
    ) {
      container.setAttribute("aria-label", "Unavailable view");
      content =
        (container.firstElementChild as HTMLElement | null) ??
        document.createElement("p");
      content.textContent =
        pane.kind === "browser"
          ? "This browser tab is open on another Cod desktop."
          : "Pair this desktop to open private review.";
    } else if (pane.kind === "empty") {
      container.setAttribute("aria-label", "Empty pane");
      container.tabIndex = 0;
      if (pane.launcher)
        content =
          (container.firstElementChild as HTMLElement) ??
          views.newTab(workspace, pane);
    } else if (pane.kind === "conversation") {
      const conversation = getState().conversations.find(
        (c) => c.id === pane.conversationId,
      );
      container.setAttribute(
        "aria-label",
        `${conversation?.provider ?? "Agent"} conversation`,
      );
      if (conversation) content = chats.conversation(conversation);
    } else if (pane.kind === "untitled") {
      container.setAttribute("aria-label", `File pane ${pane.name}`);
      content = documents.view(workspace, pane);
    } else if (pane.kind === "document") {
      container.setAttribute(
        "aria-label",
        pane.filePath
          ? `File pane ${pane.filePath.split("/").pop()}`
          : "New conversation",
      );
      if (pane.filePath && layout.previewing(pane)) {
        const filePath = pane.canonicalPath ?? pane.filePath;
        if (!container.firstElementChild)
          content = previewPane(
            workspace,
            { kind: "preview", id: pane.id, filePath },
            invoke,
            () => documents.previewContent(workspace.id, pane.id, filePath),
          );
        else
          container.firstElementChild.dispatchEvent(
            new Event("cod:refresh-preview"),
          );
      } else
        content = pane.filePath
          ? documents.view(workspace, pane)
          : chats.draft(workspace, pane);
    } else if (pane.kind === "review") {
      const previous = container.querySelector<HTMLElement>(".review-body");
      if (previous) updateReview(previous, getState());
      else
        content = reviewPane(
          pane.reviewId,
          pane.id,
          getState(),
          invoke,
          (document, href) =>
            openMarkdownReference(workspace.id, document, href),
          (path, line) => projects.openFile(path, line, workspace, pane.id),
        );
    } else if (pane.kind === "preview" || pane.kind === "diff") {
      if (!container.childElementCount)
        content =
          pane.kind === "preview"
            ? previewPane(workspace, pane, invoke, () =>
                documents.previewContent(
                  workspace.id,
                  pane.id,
                  pane.filePath,
                  true,
                ),
              )
            : diffPane(workspace, pane, invoke);
    } else if (pane.kind === "browser") {
      const record = getState().browsers.find((b) => b.id === pane.browserId);
      if (
        record &&
        !browsers.update(container, record, workspace.activePaneId === pane.id)
      )
        browsers.create(container, record);
    } else if (pane.kind === "terminal") {
      const record = getState().terminals.find((t) => t.id === pane.terminalId);
      container.setAttribute("aria-label", `Terminal ${pane.terminalId}`);
      if (
        record &&
        !terminals.update(record, workspace.activePaneId === pane.id)
      )
        terminals.create(container, record);
    }
    if (content && container.firstElementChild !== content)
      container.replaceChildren(content);
    return container;
  }

  async function openReference(
    workspace: string,
    reference: string,
    conversation?: string,
    kind?: "visualization",
    documentPath?: string,
  ): Promise<void> {
    const chat = conversation
      ? views.chatOpen(workspace, conversation)
      : undefined;
    if (chat && !kind && /^https?:\/\//i.test(reference)) {
      await chat.open("browser.open", { url: reference });
      return;
    }
    const resolve = (path: string) =>
      invoke<{
        candidates: Array<{ path: string }>;
        line?: number;
      }>("file.resolve", {
        workspace,
        path,
        ...(documentPath && { document: documentPath }),
        ...(kind === "visualization" && { workspaceOnly: true }),
      });
    let result = await resolve(reference);
    if (!kind && !result.candidates.length) {
      const decoded = decodedFileReference(reference);
      if (decoded) {
        const fallback = await resolve(decoded);
        if (fallback.line === result.line || fallback.line === undefined)
          result = fallback;
      }
    }
    if (kind === "visualization") {
      const path = result.candidates[0]?.path;
      if (!chat || !path || !/\.html?$/i.test(path) || result.line)
        throw new Error("Visualization HTML was not found in this workspace.");
      await chat.open("browser.open", { url: localFileAddress(path) });
      return;
    }
    const open = (path: string, target = chat) => {
      if (/\.html?$/i.test(path) && !result.line) {
        const url = localFileAddress(path);
        return target
          ? target.open("browser.open", { url })
          : invoke("browser.open", { workspace, url });
      }
      const values = { path, ...(result.line ? { line: result.line } : {}) };
      return target
        ? target.open("file.open", values)
        : invoke("file.open", { workspace, ...values });
    };
    if (!result.candidates.length) {
      setStatus(`File not found: ${reference}`);
      return;
    }
    if (result.candidates.length === 1) {
      await open(result.candidates[0].path);
      return;
    }
    if (chat?.signal.aborted) return;
    const dialog = document.createElement("dialog");
    dialog.setAttribute("aria-label", "Choose file");
    const title = document.createElement("h2");
    title.textContent = "Choose file";
    dialog.append(title);
    for (const candidate of result.candidates) {
      const button = paneButton(candidate.path, async () => {
        dialog.close();
        await open(
          candidate.path,
          conversation ? views.chatOpen(workspace, conversation) : undefined,
        );
      });
      dialog.append(button);
    }
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    cancel.onclick = () => dialog.close();
    dialog.append(cancel);
    document.body.append(dialog);
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    dialog.querySelector("button")?.focus();
  }
  function openMarkdownReference(
    workspace: string,
    document: string,
    href: string,
  ) {
    if (/^https?:\/\//i.test(href))
      void invoke("browser.open", { workspace, url: href }).catch(
        () => undefined,
      );
    else if (href && !/^(?:[a-z][a-z\d+.-]*:|#)/i.test(href))
      void openReference(workspace, href, undefined, undefined, document).catch(
        () => undefined,
      );
  }
  const events = new AbortController();
  window.addEventListener(
    "message",
    (event) => {
      if (
        !["cod-preview-link", "cod-preview-link-menu"].includes(
          event.data?.type,
        ) ||
        typeof event.data.href !== "string"
      )
        return;
      for (const workspace of getState().workspaces)
        for (const pane of workspace.panes) {
          if (
            !layout.previewing(pane) ||
            (pane.kind !== "preview" && pane.kind !== "document") ||
            !pane.filePath
          )
            continue;
          const view = resourcePanes.get(pane.id);
          if (!view || view.inert) continue;
          const frame = view.querySelector("iframe");
          if (frame?.contentWindow !== event.source) continue;
          const href = event.data.href;
          if (event.data.type === "cod-preview-link-menu") {
            const rect = frame.getBoundingClientRect();
            const x = Number.isFinite(event.data.x) ? event.data.x : 0;
            const y = Number.isFinite(event.data.y) ? event.data.y : 0;
            webLinkMenu(
              { x: rect.x + x, y: rect.y + y },
              href,
              workspace.id,
              invoke,
              () => {
                if (!frame.isConnected) return;
                frame.focus();
                frame.contentWindow?.postMessage(
                  { type: "cod-preview-link-restore" },
                  "*",
                );
              },
            );
            return;
          }
          openMarkdownReference(workspace.id, pane.filePath, href);
          return;
        }
    },
    { signal: events.signal },
  );

  return {
    render,
    pane: renderPane,
    openReference,
    dispose() {
      events.abort();
      for (const view of resourcePanes.values())
        view.firstElementChild?.dispatchEvent(new Event("cod:dispose-view"));
      resourcePanes.clear();
    },
  };
}
