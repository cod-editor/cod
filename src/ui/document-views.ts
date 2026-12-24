import { WorkspaceHostError } from "../remote-workspace/recovery-error";
import { reconnectWhilePending } from "./remote-workspace";
import { notice, uiButton } from "../ui-kit";
import { chooseHostPath } from "./host-file-picker";
import { confirmAction } from "./dialogs";
import {
  disposeHighlightedEditor,
  highlightedEditor,
  selectEditorLine,
  updateHighlightedEditor,
} from "../editor-highlight";
import { reconcileView } from "./view-reconcile";
import type { AppState, PaneState, WorkspaceState } from "../types";
import type { Invoke } from "./contracts";
import { documentKey, isTextDocument } from "../text-document";
export function focusReadyEditor(
  editor: HTMLTextAreaElement,
  stillWanted: () => boolean,
  intent?: AbortController,
): void {
  const focus = () => {
    if (
      editor.isConnected &&
      !editor.disabled &&
      stillWanted() &&
      !intent?.signal.aborted &&
      !document.querySelector("dialog[open]")
    )
      editor.focus({ preventScroll: true });
    intent?.abort();
  };
  if (editor.disabled)
    editor.addEventListener("cod:file-ready", focus, {
      once: true,
      signal: intent?.signal,
    });
  else focus();
}
function copyOrCutEditorLine(
  editor: HTMLTextAreaElement,
  event: ClipboardEvent,
): void {
  if (
    !event.clipboardData ||
    editor.disabled ||
    editor.readOnly ||
    editor.selectionStart !== editor.selectionEnd ||
    !editor.value
  )
    return;

  const value = editor.value;
  const caret = editor.selectionStart;
  const start = caret === 0 ? 0 : value.lastIndexOf("\n", caret - 1) + 1;
  const next = value.indexOf("\n", caret);
  const end = next === -1 ? value.length : next;
  event.preventDefault();
  if (event.type === "cut") {
    // At EOF the separator belongs to the preceding line. Remove it with
    // the final line, and let Chromium track the edit in its undo history.
    editor.setSelectionRange(
      next === -1 && start > 0 ? start - 1 : start,
      next === -1 ? end : end + 1,
    );
    if (!editor.ownerDocument.execCommand("delete")) {
      editor.setSelectionRange(caret, caret);
      return;
    }
  }
  event.clipboardData.setData("text/plain", value.slice(start, end) + "\n");
}

export function createDocumentViews(
  getState: () => AppState,
  panes: HTMLElement,
  invoke: Invoke,
  invalidate: () => void,
  setStatus: (message: string, source?: string) => void,
  modifiedChanged: (key: string, modified: boolean) => void,
) {
  const drafts = new Map<string, string>();
  const originals = new Map<string, string>();
  const versions = new Map<string, string>();
  const problems = {
    unavailable: "This file is unavailable. Its location is still saved.",
    missing: "File missing or unreadable. Your draft is still here.",
    changed: "The file changed on disk. Your draft is still here.",
    destination: "The destination changed. Your draft is still here.",
    save: "Save did not complete. Your draft is still here. Check the destination before retrying.",
  };
  const messages = new Map<string, keyof typeof problems>();
  const loading = new Set<string>();
  const pendingLoads = new Map<string, Promise<void>>();
  const lineCache = new Map<string, number[]>();
  const lineLoading = new Set<string>();
  const revealedLines = new Map<string, string | number>();
  const noChangedLines: readonly number[] = [];
  type Save = { reconnecting?: string; content: string };
  const savingFiles = new Map<string, Save>();
  // Cancel stops further writes. A rename may already have completed.
  const unconfirmed = new Map<string, { key: string; content: string }>();
  const draftWrites = new Map<string, Promise<unknown>>();
  const failedDraftWrites = new Set<string>();
  const paneKeys = new Map<string, string>();
  const saveAs = new Map<
    string,
    { key: string; content: string; completed: boolean }
  >();
  function pruneBuffers(): void {
    const documents = getState().workspaces.flatMap((workspace) =>
      workspace.panes.filter(isTextDocument),
    );
    const open = new Set(documents.map(documentKey));
    const openIds = new Set(documents.map((pane) => pane.id));
    for (const [key, save] of savingFiles)
      if (save.reconnecting && !openIds.has(save.reconnecting))
        savingFiles.delete(key);
    for (const paneId of unconfirmed.keys())
      if (!openIds.has(paneId)) unconfirmed.delete(paneId);
    for (const pending of saveAs.values()) open.add(pending.key);
    for (const key of originals.keys())
      if (
        !open.has(key) &&
        !savingFiles.has(key) &&
        !draftWrites.has(key) &&
        !failedDraftWrites.has(key)
      ) {
        drafts.delete(key);
        originals.delete(key);
        versions.delete(key);
      }
    for (const [id, key] of paneKeys)
      if (
        !openIds.has(id) &&
        !loading.has(id) &&
        !saveAs.has(id) &&
        !savingFiles.has(key) &&
        !draftWrites.has(key) &&
        !failedDraftWrites.has(key)
      ) {
        paneKeys.delete(id);
        messages.delete(id);
        lineCache.delete(id);
        revealedLines.delete(id);
      }
  }
  function persistDraft(key: string, values: Record<string, unknown>): void {
    const write = invoke("file.draft", values, { reportError: false });
    draftWrites.set(key, write);
    void write.then(
      () => {
        if (draftWrites.get(key) !== write) return;
        draftWrites.delete(key);
        failedDraftWrites.delete(key);
        pruneBuffers();
      },
      () => {
        if (draftWrites.get(key) !== write) return;
        draftWrites.delete(key);
        failedDraftWrites.add(key);
        if (savingFiles.get(key)?.reconnecting) return;
        setStatus(
          "Could not save this file draft. Keep Cod open and retry before closing.",
        );
      },
    );
  }
  function fileKey(paneId: string): string {
    for (const workspace of getState().workspaces) {
      const pane = workspace.panes.find((pane) => pane.id === paneId);
      if (pane && isTextDocument(pane)) {
        const key = documentKey(pane),
          previous = paneKeys.get(paneId),
          pending = saveAs.get(paneId);
        const editor = panes.querySelector<HTMLTextAreaElement>(
          `[data-pane-id="${paneId}"] textarea.file-editor`,
        );
        const renderedKey = editor?.dataset.documentKey;
        const oldKey = renderedKey?.startsWith("untitled:")
          ? renderedKey
          : previous;
        if (key.startsWith("untitled:") && previous && previous !== key) {
          const content = drafts.get(previous);
          if (content !== undefined) drafts.set(key, content);
          originals.set(key, "");
        }
        if (oldKey && oldKey !== key && oldKey.startsWith("untitled:")) {
          const content = drafts.get(oldKey);
          if (pending || !originals.has(key))
            originals.set(key, pending?.content ?? originals.get(oldKey) ?? "");
          if (content !== undefined) drafts.set(key, content);
        }
        paneKeys.set(paneId, key);
        if (
          pending?.completed &&
          key !== pending.key &&
          renderedKey !== pending.key
        ) {
          originals.delete(pending.key);
          drafts.delete(pending.key);
          versions.delete(pending.key);
          saveAs.delete(paneId);
        }
        return key;
      }
    }
    return paneKeys.get(paneId) ?? paneId;
  }
  function syncDocumentViews(
    key: string,
    value: string,
    source?: HTMLTextAreaElement,
  ): void {
    for (const preview of panes.querySelectorAll<HTMLElement>(
      ".markdown-preview",
    ))
      if (preview.dataset.documentKey === key)
        preview.dispatchEvent(new Event("cod:refresh-preview"));
    for (const editor of panes.querySelectorAll<HTMLTextAreaElement>(
      "textarea.file-editor",
    )) {
      if (
        editor === source ||
        editor.dataset.documentKey !== key ||
        editor.value === value
      )
        continue;
      const start = editor.selectionStart,
        end = editor.selectionEnd,
        scrollTop = editor.scrollTop,
        scrollLeft = editor.scrollLeft;
      editor.value = value;
      editor.setSelectionRange(
        Math.min(start, value.length),
        Math.min(end, value.length),
      );
      editor.scrollTop = scrollTop;
      editor.scrollLeft = scrollLeft;
      editor.dispatchEvent(new Event("cod-editor-sync"));
    }
  }

  function loadFile(workspaceId: string, paneId: string): Promise<void> {
    const pending = pendingLoads.get(paneId);
    if (pending) return pending;
    const promise = readFile(workspaceId, paneId).finally(() =>
      pendingLoads.delete(paneId),
    );
    pendingLoads.set(paneId, promise);
    return promise;
  }
  async function readFile(workspaceId: string, paneId: string): Promise<void> {
    loading.add(paneId);
    const key = fileKey(paneId);
    const originalAtRead = originals.get(key);
    const pending = unconfirmed.get(paneId);
    try {
      const result = await invoke<{
        content: string;
        draft?: import("../types").FileDraft;
        unavailable?: boolean;
        version?: string;
      }>("file.read", {
        workspace: workspaceId,
        paneId,
        ...(pending && { sourceKey: key }),
      });
      if (originalAtRead !== undefined && originals.get(key) !== originalAtRead)
        return;
      if (
        pending &&
        pending.key === key &&
        pending === unconfirmed.get(paneId) &&
        !result.unavailable &&
        !savingFiles.has(key)
      ) {
        unconfirmed.delete(paneId);
        if (result.content === pending.content)
          originals.set(key, result.content);
      }
      if (result.version) versions.set(key, result.version);
      if (!originals.has(key)) {
        originals.set(key, result.draft?.expectedContent ?? result.content);
        if (result.draft && !drafts.has(key))
          drafts.set(key, result.draft.content);
      }
      const local = drafts.get(key);
      const dirty = local !== undefined && local !== originals.get(key);
      // An untitled draft refresh cannot recheck its separate Save As destination.
      if (
        !key.startsWith("untitled:") ||
        messages.get(paneId) !== "destination"
      )
        messages.delete(paneId);
      if (result.unavailable) {
        messages.set(paneId, "missing");
      } else if (dirty && result.content !== originals.get(key)) {
        messages.set(paneId, "changed");
      } else if (!dirty) {
        originals.set(key, result.content);
        drafts.delete(key);
        syncDocumentViews(key, result.content);
        // A clean persisted draft must not restore obsolete disk content later.
        if (
          result.draft &&
          (result.draft.content !== result.content ||
            result.draft.expectedContent !== result.content)
        )
          await invoke("file.draft", {
            workspace: workspaceId,
            paneId,
            content: result.content,
            expectedContent: result.content,
          });
      }
      lineCache.delete(paneId);
    } catch {
      messages.set(paneId, "unavailable");
    } finally {
      loading.delete(paneId);
      invalidate();
      views
        .get(paneId)
        ?.querySelector("textarea.file-editor")
        ?.dispatchEvent(new Event("cod:file-ready"));
    }
  }

  async function saveFile(workspaceId: string, paneId: string): Promise<void> {
    const key = fileKey(paneId);
    if (savingFiles.has(key)) {
      setStatus(
        "Save in progress; newer edits remain in the shared draft",
        paneId,
      );
      return;
    }
    if (!originals.has(key)) await loadFile(workspaceId, paneId);
    if (savingFiles.has(key)) return;
    const content = drafts.get(key) ?? originals.get(key);
    const expectedContent = originals.get(key);
    if (content === undefined || expectedContent === undefined) {
      setStatus("The file could not be loaded. Retry loading before saving.");
      return;
    }
    function reportConflict(problem: "destination" | "changed") {
      messages.set(paneId, problem);
      if (!views.get(paneId)?.getClientRects().length)
        setStatus(problems[problem]);
    }
    const save: Save = { content };
    savingFiles.set(key, save);
    try {
      const pane = getState()
        .workspaces.find((item) => item.id === workspaceId)
        ?.panes.find((item) => item.id === paneId);
      if (pane?.kind === "untitled") {
        const choice = getState().remoteWorkspace?.ids.includes(workspaceId)
          ? await chooseHostPath(invoke, workspaceId, paneId)
          : await window.cod.chooseSaveFile(workspaceId, paneId);
        if (!choice) return;
        const latest = drafts.get(key) ?? originals.get(key) ?? "";
        saveAs.set(paneId, { key, content: latest, completed: false });
        const result = await invoke<{
          saved: boolean;
          conflict: boolean;
          path?: string;
        }>("file.save-as", {
          workspace: workspaceId,
          paneId,
          path: choice.path,
          content: latest,
          ...(choice.expectedContent === undefined
            ? {}
            : { expectedContent: choice.expectedContent }),
        });
        if (result.conflict) {
          saveAs.delete(paneId);
          reportConflict("destination");
        } else {
          const pending = saveAs.get(paneId)!;
          pending.completed = true;
          const next = fileKey(paneId),
            newer = drafts.get(next);
          messages.delete(paneId);
          lineCache.delete(paneId);
          if (next !== key && newer === latest) drafts.delete(next);
          setStatus(
            newer !== undefined && newer !== latest
              ? "Saved previous revision; newer edits remain unsaved"
              : "",
            paneId,
          );
        }
        invalidate();
        return;
      }
      const target = { workspace: workspaceId, paneId, sourceKey: key };
      const host = getState().remoteWorkspace;
      const alias = host?.ids.includes(workspaceId) ? host.alias : undefined;
      const quiet = { reportError: false };
      const write = (expectedVersion?: string, base = expectedContent) =>
        invoke<{ conflict: boolean; version?: string }>(
          "file.save",
          {
            ...target,
            content,
            expectedContent: base,
            expectedVersion,
          },
          quiet,
        );
      const version = versions.get(key);
      const pending = unconfirmed.get(paneId);
      const recover = async () => {
        // A missing reply does not tell us whether the rename completed.
        // Inspect the same open document before repeating the captured save.
        const current = () => {
          if (savingFiles.get(key) !== save) return false;
          const state = getState(),
            remote = state.remoteWorkspace;
          const open = state.workspaces
            .find((w) => w.id === workspaceId)
            ?.panes.find((p) => p.id === paneId);
          return (
            open?.kind === "document" &&
            documentKey(open) === key &&
            (!alias ||
              !!(
                remote?.ids.includes(workspaceId) &&
                remote.alias === alias &&
                remote.reviewAccess
              ))
          );
        };
        if (alias && host?.reviewAccess)
          await reconnectWhilePending(
            invoke,
            workspaceId,
            alias,
            current,
            (error) => {
              if (!(error instanceof WorkspaceHostError && error.retryable))
                return false;
              if (current() && !save.reconnecting) {
                save.reconnecting = paneId;
                invalidate();
              }
              return true;
            },
          );
        if (!current()) return { cancelled: true };
        const disk = await invoke<{
          content: string;
          version?: string;
          unavailable?: boolean;
        }>("file.read", target, quiet);
        if (!current()) return { cancelled: true };
        if (save.reconnecting) {
          delete save.reconnecting;
          invalidate();
        }
        if (disk.unavailable) return { conflict: false, missing: true };
        unconfirmed.delete(paneId);
        if (disk.content === content)
          return { conflict: false, version: disk.version };
        if (
          pending?.key === key &&
          disk.content === pending.content &&
          disk.version
        )
          return write(disk.version, disk.content);
        if (
          !version ||
          disk.version !== version ||
          disk.content !== expectedContent
        )
          return { conflict: true };
        return write(version);
      };
      const result = pending ? await recover() : await write().catch(recover);
      if ("cancelled" in result) return;
      if ("missing" in result) {
        messages.set(paneId, "missing");
        invalidate();
        return;
      }
      if (result.conflict) {
        reportConflict("changed");
      } else {
        for (const workspace of getState().workspaces)
          for (const pane of workspace.panes)
            if (pane.kind === "document" && fileKey(pane.id) === key) {
              lineCache.delete(pane.id);
              messages.delete(pane.id);
            }
        originals.set(key, content);
        if ("version" in result && result.version)
          versions.set(key, result.version);
        const newer = drafts.get(key);
        if (newer === undefined || newer === content) {
          drafts.delete(key);
          setStatus("", paneId);
        } else {
          // The save wrote the captured revision. Keep and rebase subsequent typing.
          await invoke("file.draft", {
            workspace: workspaceId,
            paneId,
            content: newer,
            expectedContent: content,
          });
          failedDraftWrites.delete(key);
          setStatus(
            "Saved previous revision; newer edits remain unsaved",
            paneId,
          );
        }
      }
      invalidate();
    } catch {
      if (savingFiles.get(key) !== save) return;
      saveAs.delete(paneId);
      messages.set(paneId, "save");
      invalidate();
    } finally {
      if (savingFiles.get(key) === save) {
        savingFiles.delete(key);
        if (save.reconnecting) invalidate();
      }
    }
  }

  function renderDocument(
    workspace: WorkspaceState,
    pane: PaneState,
  ): HTMLElement {
    const body = document.createElement("div");
    body.className = "pane-body";
    const problem = messages.get(pane.id);
    if (isTextDocument(pane)) {
      const editor = document.createElement("textarea");
      editor.className = "file-editor";
      editor.setAttribute("aria-label", "File contents");
      editor.spellcheck = false;
      const key = fileKey(pane.id);
      editor.dataset.documentKey = key;
      editor.disabled = !originals.has(key);
      editor.setAttribute(
        "aria-busy",
        String(!originals.has(key) && problem !== "unavailable"),
      );
      editor.placeholder = originals.has(key)
        ? ""
        : problem === "unavailable"
          ? "File unavailable"
          : "Loading file...";
      editor.value = drafts.get(key) ?? originals.get(key) ?? "";
      for (const action of ["copy", "cut"] as const)
        editor.addEventListener(action, (event) =>
          copyOrCutEditorLine(editor, event),
        );
      editor.addEventListener("input", () => {
        const currentKey = editor.dataset.documentKey!;
        const value = editor.value;
        const original = originals.get(currentKey);
        const wasModified = (drafts.get(currentKey) ?? original) !== original;
        drafts.set(currentKey, value);
        const modified = value !== original;
        if (modified !== wasModified) modifiedChanged(currentKey, modified);
        syncDocumentViews(currentKey, value, editor);
        if (messages.get(pane.id) === "save") messages.delete(pane.id);
        const expectedContent =
          originals.get(currentKey) ??
          (currentKey.startsWith("untitled:") ? "" : undefined);
        if (expectedContent !== undefined)
          persistDraft(currentKey, {
            workspace: workspace.id,
            paneId: pane.id,
            content: value,
            expectedContent,
            sourceKey: currentKey,
          });
      });
      const highlighted = highlightedEditor(editor);
      if (!lineCache.has(pane.id) && !lineLoading.has(pane.id)) {
        lineLoading.add(pane.id);
        void invoke<{ lines: number[] }>(
          "file.lines",
          { workspace: workspace.id, paneId: pane.id },
          { reportError: false },
        )
          .then((result) => {
            if (fileKey(pane.id) !== key) return;
            lineCache.set(pane.id, result.lines);
            const current = views
              .get(pane.id)
              ?.querySelector<HTMLElement>(".highlighted-editor");
            if (current)
              updateHighlightedEditor(
                current,
                pane.kind === "document" ? (pane.filePath ?? "") : "",
                result.lines,
              );
          })
          .catch(() => {
            lineCache.set(pane.id, []);
          })
          .finally(() => {
            lineLoading.delete(pane.id);
            if (!lineCache.has(pane.id)) invalidate();
          });
      }
      body.append(highlighted);
      if (
        !originals.has(key) &&
        !loading.has(pane.id) &&
        problem !== "unavailable"
      ) {
        void loadFile(workspace.id, pane.id);
      }
    } else {
      const empty = document.createElement("div");
      empty.className = "empty-pane";
      const title = document.createElement("strong");
      title.textContent = "Empty document";
      const text = document.createElement("div");
      text.textContent =
        "Open a local file with codctl file open, or split this pane.";
      empty.append(title, text);
      body.append(empty);
    }
    const key = fileKey(pane.id);
    const save = savingFiles.get(key);
    if (save?.reconnecting === pane.id) {
      const cancel = uiButton("Cancel save");
      cancel.onclick = () => {
        if (savingFiles.get(key) !== save || !save.reconnecting) return;
        if (!unconfirmed.has(pane.id))
          unconfirmed.set(pane.id, { key, content: save.content });
        savingFiles.delete(key);
        setStatus("Stopped reconnecting. Your draft is still here.");
        views
          .get(pane.id)
          ?.querySelector<HTMLTextAreaElement>("textarea.file-editor")
          ?.focus();
        invalidate();
      };
      const { element } = notice("Reconnecting to save…", "info", cancel);
      element.classList.add("pane-message");
      body.append(element);
    } else if (problem) {
      const { element } = notice(
        problems[problem],
        problem === "unavailable" || problem === "save" ? "error" : "warning",
      );
      element.classList.add("pane-message");
      if (problem === "changed" || problem === "missing") {
        const reload = uiButton("Reload from disk");
        reload.onclick = () => {
          const confirmation = confirmAction(
            "Discard local changes?",
            "Reloading replaces your unsaved text with the current file on disk.",
            "Discard and reload",
            async () => {
              const key = fileKey(pane.id);
              const result = await invoke<{
                content: string;
                unavailable?: boolean;
                version?: string;
              }>("file.read", { workspace: workspace.id, paneId: pane.id });
              if (result.unavailable)
                throw new Error("The file is unavailable; local text retained");
              await invoke("file.draft", {
                workspace: workspace.id,
                paneId: pane.id,
                content: result.content,
                expectedContent: result.content,
              });
              originals.set(key, result.content);
              drafts.delete(key);
              if (result.version) versions.set(key, result.version);
              messages.delete(pane.id);
              syncDocumentViews(key, result.content);
              invalidate();

              // The successful reload removes the confirmation's return
              // target. Finish directly in the same editor if it still owns
              // this interaction.
              if (!confirmation.open) return;
              confirmation.close();
              const state = getState();
              const target = views
                .get(pane.id)
                ?.querySelector<HTMLTextAreaElement>("textarea.file-editor");
              if (
                state.activeWorkspaceId === workspace.id &&
                state.workspaces.find((item) => item.id === workspace.id)
                  ?.activePaneId === pane.id &&
                target?.dataset.documentKey === key &&
                !target.disabled &&
                target.getClientRects().length
              )
                focusReadyEditor(
                  target,
                  () =>
                    document.activeElement === document.body ||
                    confirmation.contains(document.activeElement),
                );
            },
          );
        };
        element.append(reload);
      } else if (problem === "destination") {
        const retry = uiButton("Save as...");
        retry.onclick = () => void saveFile(workspace.id, pane.id);
        element.append(retry);
      } else if (problem === "unavailable") {
        const retry = uiButton("Retry loading file");
        retry.onclick = () => {
          messages.delete(pane.id);
          void loadFile(workspace.id, pane.id);
        };
        element.append(retry);
      }
      body.append(element);
    }
    return body;
  }

  let refreshing = false;
  async function refreshVisibleFiles(): Promise<void> {
    if (refreshing || document.hidden) return;
    refreshing = true;
    try {
      const checked = new Set<string>();
      for (const editor of panes.querySelectorAll<HTMLElement>(
        '.pane:not([aria-hidden=true]) textarea.file-editor, [data-view-kind="document-preview"]:not([inert]) .markdown-preview',
      )) {
        if (!editor.getClientRects().length) continue;
        const paneId =
          editor.closest<HTMLElement>("[data-pane-id]")?.dataset.paneId;
        if (!paneId || loading.has(paneId)) continue;
        const key = fileKey(paneId);
        if (checked.has(key) || savingFiles.has(key)) continue;
        checked.add(key);
        const workspace = getState().workspaces.find((w) =>
          w.panes.some((p) => p.id === paneId),
        );
        if (!workspace || !originals.has(key)) continue;
        try {
          const result = await invoke<{ version: string }>(
            "file.version",
            { workspace: workspace.id, paneId },
            { reportError: false },
          );
          if (!savingFiles.has(key) && versions.get(key) !== result.version) {
            versions.set(key, result.version);
            await loadFile(workspace.id, paneId);
          }
        } catch {
          /* Pane closed or moved while the read was pending. */
        }
      }
    } finally {
      refreshing = false;
    }
  }
  const refreshTimer = setInterval(() => {
    void refreshVisibleFiles();
  }, 1500);
  const refreshOnFocus = () => {
    void refreshVisibleFiles();
  };
  window.addEventListener("focus", refreshOnFocus);
  panes.addEventListener("focusin", refreshOnFocus);
  const views = new Map<string, HTMLElement>();
  function disposeView(view: HTMLElement): void {
    const wrapper = view.querySelector<HTMLElement>(".highlighted-editor");
    if (wrapper) disposeHighlightedEditor(wrapper);
  }
  function updateView(view: HTMLElement, pane: PaneState): void {
    const wrapper = view.querySelector<HTMLElement>(".highlighted-editor");
    const editor = wrapper?.querySelector("textarea");
    if (!wrapper || !editor) return;
    updateHighlightedEditor(
      wrapper,
      pane.kind === "document" ? (pane.filePath ?? "") : "",
      lineCache.get(pane.id) ?? noChangedLines,
    );
    if (pane.kind !== "document" || !pane.line || editor.disabled) return;
    const lineRequest = pane.lineRequestId ?? pane.line;
    if (revealedLines.get(pane.id) === lineRequest) return;
    requestAnimationFrame(() => {
      const latest = getState()
        .workspaces.flatMap(({ panes }) => panes)
        .find(({ id }) => id === pane.id);
      if (
        latest?.kind === "document" &&
        (latest.lineRequestId ?? latest.line) === lineRequest &&
        revealedLines.get(pane.id) !== lineRequest &&
        selectEditorLine(editor, pane.line!)
      )
        revealedLines.set(pane.id, lineRequest);
    });
  }

  return {
    async previewContent(
      workspace: string,
      paneId: string,
      key: string,
      standalone = false,
    ) {
      if (standalone) {
        const draft = drafts.get(key);
        if (
          draft !== undefined &&
          getState()
            .workspaces.find((w) => w.id === workspace)
            ?.panes.some((p) => isTextDocument(p) && documentKey(p) === key)
        )
          return draft;
        return (
          await invoke<{ content: string }>("preview.read", {
            workspace,
            id: paneId,
          })
        ).content;
      }
      if (!originals.has(key) && !messages.has(paneId))
        await loadFile(workspace, paneId);
      const content = drafts.get(key) ?? originals.get(key);
      if (content === undefined) throw new Error(problems.unavailable);
      return content;
    },
    save: saveFile,
    modified(pane: PaneState) {
      if (!isTextDocument(pane)) return false;
      const key = documentKey(pane),
        draft = drafts.get(key);
      return draft !== undefined && draft !== originals.get(key);
    },
    dispose() {
      clearInterval(refreshTimer);
      window.removeEventListener("focus", refreshOnFocus);
      panes.removeEventListener("focusin", refreshOnFocus);
      for (const view of views.values()) disposeView(view);
    },
    view(workspace: WorkspaceState, pane: PaneState) {
      const next = renderDocument(workspace, pane);
      const current = views.get(pane.id);
      if (current) {
        const oldWrapper = current.querySelector<HTMLElement>(
          ".highlighted-editor",
        );
        const newWrapper = next.querySelector<HTMLElement>(
          ".highlighted-editor",
        );
        if (oldWrapper && newWrapper) {
          reconcileView(
            oldWrapper.querySelector("textarea")!,
            newWrapper.querySelector("textarea")!,
          );
          reconcileView(current, next, new Map([[newWrapper, oldWrapper]]));
        } else {
          disposeView(current);
          reconcileView(current, next);
        }
        updateView(current, pane);
        return current;
      }
      views.set(pane.id, next);
      updateView(next, pane);
      return next;
    },
    reconcile() {
      for (const [id, view] of views)
        if (
          !getState().workspaces.some((w) => w.panes.some((p) => p.id === id))
        ) {
          disposeView(view);
          views.delete(id);
        }
      pruneBuffers();
    },
  };
}
