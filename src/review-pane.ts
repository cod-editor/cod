import { diffHunks, splitDiffRows, type DiffRow } from "./diff-hunks";
import { highlight, languageFor } from "./editor-highlight";
import { isMarkdownDocument } from "./markdown-document";
import type { MarkdownImage } from "./markdown-view";
import {
  actionTooltip,
  uiButton,
  actionRow,
  selectField,
  toolbar,
  iconButton,
  dialogRegions,
  dialogSurface,
  textField,
} from "./ui-kit";
import { reviewDocument } from "./ui/review-document";
import {
  guardReviewText,
  reviewTextColumn,
  reviewTextPoint,
} from "./ui/review-source";
import { formatBinding } from "./keyboard";
import {
  isReviewCommentSave,
  keyboardPlatform,
  shortcutTitle,
} from "./ui/keyboard-ui";
import { conversationLabel } from "./message-label";
import { readPreference, writePreference } from "./ui/preferences";
import {
  createReviewEditorFence,
  reviewEditorPreference,
} from "./ui/review-editor-fence";
import { menu } from "./ui/controls";
import type { AppState, ReviewSummary } from "./types";
import type { Invoke } from "./ui/contracts";
import type { ReviewService } from "./reviews/index";
import type { ReviewedGitFile } from "./reviews/git-source";
import { FileTree, type ReviewFilesSource } from "./ui/files";
import { createNavigationHandle } from "./ui/navigation-widths";
type Detail = Awaited<ReturnType<ReviewService["detail"]>>;
type Range = import("./reviews/snapshots").Range;
type Submission = NonNullable<Detail["rounds"][number]["submission"]>;
function revisionLabels(ref: string, commit: string | null) {
  const literalCommit = commit !== null && commit.startsWith(ref.toLowerCase());
  return {
    display: literalCommit
      ? ref.slice(0, 12)
      : ref.replace(/^refs\/heads\//, ""),
    full: !commit ? ref : literalCommit ? commit : `${ref} (${commit})`,
  };
}
function labelPart(text: string): HTMLElement {
  const part = document.createElement("span");
  part.textContent = text;
  return part;
}

function diffPathLabel(path: string): HTMLElement {
  const label = document.createElement("span");
  label.className = "review-diff-path";
  const basename = path.lastIndexOf("/") + 1;
  if (basename) label.append(labelPart(path.slice(0, basename)));
  label.append(labelPart(path.slice(basename)));
  return label;
}

function fileTreeOrder(left: string, right: string): number {
  const a = left.split("/"),
    b = right.split("/");
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    const depthOrder = Number(i < b.length - 1) - Number(i < a.length - 1);
    return depthOrder || a[i].localeCompare(b[i]);
  }
  return a.length - b.length;
}

const updates = new WeakMap<HTMLElement, (state: AppState) => void>();
const unsavedEditors = new Set<string>();
const editorFence = createReviewEditorFence(
  { getItem: (key) => localStorage.getItem(key) },
  (id) => unsavedEditors.has(id),
);
export const withReviewEditorFence = editorFence.withClearDraft;
export function updateReview(element: HTMLElement, state: AppState) {
  updates.get(element)?.(state);
}
export function reviewPane(
  id: string,
  paneId: string,
  initial: AppState,
  invoke: Invoke,
  openLink: (document: string, href: string) => void,
): HTMLElement {
  const host = document.createElement("div");
  host.className = "pane-body review-body";
  let state = initial,
    detail: Detail | undefined,
    selectedRound = "",
    version = -1,
    selection = 0,
    end = 0,
    editing: string | undefined,
    loading = 0;
  type PendingEditor = {
    roundId: string;
    snapshotId: string;
    selection: number;
    end: number;
    body: string;
    editing?: string;
    range?: Range;
  };
  const editorKey = reviewEditorPreference(id);
  let pending = readPreference<PendingEditor | null>(editorKey, null),
    restored = false,
    staleEditor = false;
  if (pending) unsavedEditors.add(id);
  const markdownDraftRange = () =>
    pending?.range?.fragment?.view === "markdown" ? pending.range : undefined;
  const remember = (range: Range | undefined) => {
    if (!detail) return;
    unsavedEditors.add(id);
    if (staleEditor && pending) {
      pending = { ...pending, body: input.value };
      writePreference(editorKey, pending);
      return;
    }
    pending = {
      roundId: selectedRound,
      snapshotId: detail.rounds.find((r) => r.id === selectedRound)!.snapshotId,
      selection,
      end,
      range,
      body: input.value,
      ...(editing ? { editing } : {}),
    };
    writePreference(editorKey, pending);
  };
  const forget = () => {
    pending = null;
    unsavedEditors.delete(id);
    writePreference(editorKey, null);
    staleEditor = false;
  };
  const pendingSubmissionKey = `review-submission.${id}`;
  let pendingSubmission = readPreference<{
    round: string;
    version: number;
    requestId: string;
  } | null>(pendingSubmissionKey, null);
  let remoteConnected: boolean | undefined;
  let textRange: Range | undefined;
  let presentationToken: string | undefined;
  let presentCurrent = false;
  let documentView: ReturnType<typeof reviewDocument> | undefined;
  let documentSnapshot = "";
  let previewMode = readPreference<boolean>(`review-preview.${id}`, false);
  let splitView = readPreference<boolean>(`review-split.${id}`, false);
  let shownError = false;
  let diskTimer: ReturnType<typeof setTimeout> | undefined;
  let checkingDisk = false;
  let diffAnchors: Array<{ old?: Range; new?: Range }> = [];
  let gitColumn = 0;
  let gitPath: string | undefined,
    gitRequest = "",
    gitFile: ReviewedGitFile | undefined,
    gitError = "",
    changeIndex = -1,
    lastGitRound = "";
  let deletingGitComment:
    | { id: string; roundId: string; anchor: Range; focused: Element }
    | undefined;
  type Change = { file: string; line: number; side: "old" | "new" };
  type ChangeFocus = { signal: AbortSignal; origin: Element | null };
  let navigation: Change[] = [],
    changedPaths: string[] = [],
    jump: (Change & { focus?: ChangeFocus }) | undefined;
  function showGitFile(
    file: string,
    point = navigation.find((change) => change.file === file),
    focus?: ChangeFocus,
  ) {
    gitPath = file;
    gitColumn = 0;
    writePreference(`review-file.${id}`, { round: selectedRound, path: file });
    selection = end = 0;
    jump = point && { ...point, focus };
    changeIndex = point ? navigation.indexOf(point) : -1;
    draw();
    if (!point) sourceArea.scrollTop = 0;
  }
  function adjacentChange(direction: 1 | -1): Change | undefined {
    if (changeIndex >= 0) return navigation[changeIndex + direction];
    const path = gitPath;
    if (!path) return direction > 0 ? navigation[0] : navigation.at(-1);
    const matches = (point: Change) =>
      direction * fileTreeOrder(point.file, path) > 0;
    if (direction > 0) return navigation.find(matches);
    for (let index = navigation.length - 1; index >= 0; index--)
      if (matches(navigation[index])) return navigation[index];
  }
  function stepChange(direction: 1 | -1, signal?: AbortSignal) {
    const point = adjacentChange(direction);
    if (point)
      showGitFile(
        point.file,
        point,
        signal && { signal, origin: document.activeElement },
      );
  }
  function adjacentFile(direction: 1 | -1): string | undefined {
    const path = gitPath;
    if (!path) return direction > 0 ? changedPaths[0] : changedPaths.at(-1);
    const matches = (file: string) => direction * fileTreeOrder(file, path) > 0;
    if (direction > 0) return changedPaths.find(matches);
    for (let index = changedPaths.length - 1; index >= 0; index--)
      if (matches(changedPaths[index])) return changedPaths[index];
  }
  function stepFile(direction: 1 | -1) {
    const file = adjacentFile(direction);
    if (file) showGitFile(file);
  }
  let ranges: Range[] = [],
    buttons: HTMLButtonElement[] = [];
  function pickDiffLayout(split: boolean) {
    if (split === splitView) return;
    const active = ranges[end];
    if (gitPath && active?.side)
      jump = { file: gitPath, line: active.endLine, side: active.side };
    splitView = split;
    writePreference(`review-split.${id}`, splitView);
    draw();
  }
  function selectedLine(index: number, anchor = ranges[index]) {
    return (
      index >= Math.min(selection, end) &&
      index <= Math.max(selection, end) &&
      (!splitView || anchor?.side === ranges[selection]?.side)
    );
  }
  const header = toolbar(),
    content = region("Review content"),
    comments = region("Draft comments"),
    feedback = region("Submitted feedback"),
    delivery = region("Delivery status"),
    changes = region("Document changes"),
    status = document.createElement("div");
  const workbench = document.createElement("div");
  workbench.className = "review-workbench";
  const sourceArea = document.createElement("div");
  sourceArea.className = "review-source-area";
  const filesPanel = document.createElement("aside");
  filesPanel.className = "review-files-panel";
  filesPanel.id = `review-files-${paneId}`;
  filesPanel.hidden = true;
  workbench.append(filesPanel, sourceArea);
  const reviewWidth = createNavigationHandle(
    filesPanel,
    "Resize review files",
    () => {
      const width = workbench.clientWidth;
      // Preserve the usual list share in tight panes and leave room for the diff.
      const maximum = Math.min(
        Math.floor(width * 0.55),
        Math.max(Math.floor(width * 0.42), width - 220),
      );
      return [Math.min(144, Math.floor(width * 0.32)), maximum];
    },
    () => (width) => reviewWidth.apply(width),
  );
  const resizeReview = new ResizeObserver(() => reviewWidth.apply());
  resizeReview.observe(workbench);
  function showReviewFiles(visible: boolean) {
    filesPanel.hidden = !visible;
    reviewWidth.apply();
  }
  const filesMode = select("Review file filter");
  filesMode.append(
    new Option("Changed files", "changed"),
    new Option("All files", "all"),
  );
  const filesList = document.createElement("div");
  filesList.className = "review-files-list";
  const filesTree = new FileTree(filesList, invoke);
  let reviewFiles: ReviewFilesSource | undefined;
  let filesOpen = true;
  function updateReviewTree() {
    const source = reviewFiles;
    if (!source || !filesOpen) return;
    const changedOnly = filesMode.value === "changed";
    filesTree.update(undefined, {
      ...source,
      key: JSON.stringify([source.key, filesMode.value]),
      list: async (path) => {
        const entries = await source.list(path);
        return changedOnly
          ? entries.filter(
              (entry) =>
                source.changes.has(entry.path) ||
                source.changedFolders.has(entry.path),
            )
          : entries;
      },
    });
  }
  filesMode.onchange = updateReviewTree;
  const treeControls = toolbar(selectField(filesMode));
  treeControls.classList.add("review-files-controls");
  filesPanel.append(treeControls, filesList);
  const sourceViewport = () =>
    host.hasAttribute("data-git-review") ? sourceArea : host;
  status.setAttribute("role", "status");
  content.className = "review-content";
  const deliveryText = document.createElement("p");
  deliveryText.className = "review-delivery-status";
  deliveryText.tabIndex = -1;
  deliveryText.setAttribute("aria-live", "polite");
  const deliveryNote = document.createElement("div");
  deliveryNote.className = "review-delivery-attempt";
  deliveryNote.setAttribute("role", "status");
  deliveryNote.setAttribute("aria-label", "Delivery attempt");
  let visibleSubmission: Submission | undefined;
  let delivering = false;
  const deliveryAction = button("Deliver queued feedback", async () => {
    const submission = visibleSubmission;
    if (
      delivering ||
      (submission?.delivery.status !== "queued" &&
        submission?.delivery.status !== "uncertain")
    )
      return;
    const round = selectedRound;
    const isSameDelivery = () =>
      visibleSubmission?.id === submission.id &&
      visibleSubmission.delivery.status === submission.delivery.status;
    delivering = true;
    deliveryAction.setAttribute("aria-disabled", "true");
    deliveryAction.setAttribute("aria-busy", "true");
    deliveryNote.textContent = "";
    try {
      const result = await invoke<Submission>(
        "review.deliver",
        { id, round },
        { reportError: false },
      );
      await reload();
      if (
        isSameDelivery() &&
        result.delivery.status === submission.delivery.status
      )
        deliveryNote.textContent =
          submission.delivery.status === "queued"
            ? "The destination conversation is busy or unavailable. Try again when it is ready."
            : "The destination conversation is busy. Check again when it is idle.";
    } catch (error) {
      if (isSameDelivery())
        deliveryNote.textContent =
          error instanceof Error ? error.message : String(error);
    } finally {
      delivering = false;
      deliveryAction.removeAttribute("aria-disabled");
      deliveryAction.removeAttribute("aria-busy");
    }
  });
  delivery.className = "review-delivery";
  delivery.hidden = true;
  delivery.append(deliveryText, deliveryAction, deliveryNote);
  const roundSelect = select("Round");
  const form = document.createElement("div"),
    formHeading = document.createElement("div"),
    gitDraftQuote = document.createElement("blockquote"),
    input = textField("textarea");
  formHeading.className = "review-comment-heading";
  input.setAttribute("aria-label", "Comment");
  form.hidden = true;
  let savingComment = false;
  const save = button("Save comment", async () => {
    if (!detail || staleEditor || savingComment) return;
    savingComment = true;
    const edited = editing;
    let restoreSelection = form.contains(document.activeElement);
    const movedFocus = (event: FocusEvent) => {
      if (
        event.target instanceof HTMLElement &&
        event.target !== document.body &&
        !form.contains(event.target)
      )
        restoreSelection = false;
    };
    document.addEventListener("focusin", movedFocus, true);
    try {
      const range = editing
        ? undefined
        : (pending?.range ?? markdownDraftRange() ?? selectedRange());
      await invoke(editing ? "review.comment-edit" : "review.comment-add", {
        id,
        roundId: selectedRound,
        expectedVersion: detail.version,
        body: input.value,
        ...(editing ? { commentId: editing } : { range }),
      });
      form.hidden = true;
      documentView?.clearDraftAnchor();
      forget();
      editing = undefined;
      input.value = "";
      await reload();
      if (restoreSelection && !focusGitComment(edited)) focusSelection();
      status.textContent = "";
    } finally {
      document.removeEventListener("focusin", movedFocus, true);
      savingComment = false;
    }
  });
  const cancel = button("Cancel comment", () => {
    const edited = editing;
    forget();
    editing = undefined;
    form.hidden = true;
    shownError = false;
    status.textContent = "";
    draw();
    if (!focusGitComment(edited)) focusSelection();
  });
  cancel.setAttribute("aria-label", "Cancel comment");
  save.setAttribute("aria-label", "Save comment");
  const saveShortcut = formatBinding(
    { code: "Enter", mod: true, surfaces: ["review"] },
    keyboardPlatform,
  );
  save.title = `Save comment (${saveShortcut})`;
  save.setAttribute(
    "aria-keyshortcuts",
    keyboardPlatform === "darwin" ? "Meta+Enter" : "Control+Enter",
  );
  form.addEventListener("keydown", (event) => {
    if (!isReviewCommentSave(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) save.click();
  });
  form.append(formHeading, input, actionRow(cancel, save));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      // Leave the draft and its actions visible when returning to the document.
      // Hiding it would leave submission blocked without a recovery affordance.
      status.textContent = pending?.body.trim()
        ? "Unfinished comment retained. Save or cancel it before sending feedback."
        : "";
      focusSelection();
    }
  });
  function captureCommentRange(anchor?: Range): Range | undefined {
    if (anchor || !documentView) return anchor;
    const selection = documentView.capture();
    if (selection.message) status.textContent = selection.message;
    return selection.range;
  }
  function openComment(commentId?: string, body = "", anchor?: Range) {
    if (editorFence.isActive(id)) {
      status.textContent = "Wait for Review completion before adding notes";
      return;
    }
    if (pending?.body.trim()) {
      if (staleEditor && !commentId) {
        if (documentView) {
          textRange = captureCommentRange(anchor);
          if (!textRange) return;
        }
        editing = undefined;
        staleEditor = false;
        save.disabled = false;
        remember(documentView ? textRange : selectedRange());
        draw();
        status.textContent = "";
        input.focus();
        return;
      }
      const sameComment = commentId === pending.editing;
      status.textContent = sameComment
        ? ""
        : "Save or cancel the unfinished comment first.";
      // Reopening the same comment resumes its editor; the saved card is not
      // authoritative while a newer, persisted rewrite exists.
      form.hidden = false;
      draw();
      input.focus({ preventScroll: true });
      return;
    }
    if (!commentId && documentView) {
      textRange = captureCommentRange(anchor);
      if (!textRange) return;
    }
    const existingComment = detail?.rounds
      .find((r) => r.id === selectedRound)
      ?.comments.find((c) => c.id === commentId);
    if (existingComment && !existingComment.outdated)
      textRange = existingComment.anchor;
    editing = commentId;
    input.value = body || (!commentId ? (pending?.body ?? "") : "");
    staleEditor = false;
    save.disabled = false;
    restored = true;
    remember(
      documentView
        ? textRange
        : (existingComment?.anchor ?? anchor ?? selectedRange()),
    );
    form.hidden = false;
    formHeading.textContent = editing ? "Edit comment" : "Add comment";
    if (existingComment?.outdated) comments.after(form);
    else if (documentView)
      documentView.place(
        form,
        commentId
          ? detail!.rounds
              .find((r) => r.id === selectedRound)!
              .comments.find((c) => c.id === commentId)!.anchor
          : selectedRange(),
      );
    else draw();
    input.focus();
  }
  input.addEventListener("input", () => {
    remember(pending?.range ?? markdownDraftRange() ?? textRange);
    submit.disabled = !!input.value.trim();
  });
  function focusSelection() {
    if (documentView) {
      documentView.focus(textRange);
      return;
    }
    const line = buttons[selection];
    if (!line) return;
    line.dataset.rangeMove = "true";
    line.focus({ preventScroll: true });
    delete line.dataset.rangeMove;
  }
  function focusGitComment(commentId?: string) {
    if (!commentId) return false;
    const item = host.querySelector<HTMLElement>(
      `.review-inline-git-comment[data-comment-id="${CSS.escape(commentId)}"]`,
    );
    if (!item) return false;
    item.focus({ preventScroll: true });
    return true;
  }
  function selectedRange(): Range {
    if (documentView) {
      if (textRange) return textRange;
      const selection = documentView.capture();
      if (!selection.range) throw new Error(selection.message);
      return selection.range;
    }
    if (diffAnchors.length) {
      const fragment = captureGitSelection();
      if (fragment) return fragment;
      let rows = diffAnchors.slice(
        Math.min(selection, end),
        Math.max(selection, end) + 1,
      );
      const side = splitView
        ? ranges[selection]?.side
        : rows.some((row) => !row.new)
          ? "old"
          : "new";
      if (!side || (splitView && ranges[end]?.side !== side))
        throw new Error("Select consecutive lines on the same file and side");
      if (splitView) rows = rows.filter((row) => row[side]);
      if (
        !rows.length ||
        rows.some(
          (row, index) =>
            !row[side] ||
            row[side]!.path !== rows[0][side]?.path ||
            row[side]!.startLine !== (rows[0][side]?.startLine ?? 0) + index,
        )
      )
        throw new Error("Select consecutive lines on the same file and side");
      return { ...rows[0][side]!, endLine: rows.at(-1)![side]!.endLine };
    }
    const a = ranges[Math.min(selection, end)],
      b = ranges[Math.max(selection, end)];
    if (!a || !b || a.path !== b.path || a.side !== b.side)
      throw new Error("Select lines on the same file and side");
    return { ...a, endLine: b.endLine };
  }
  function gitAnchorIndex(anchor: Range) {
    const side = anchor.side;
    return side
      ? diffAnchors.findIndex(
          (row) =>
            row[side]?.endLine === anchor.endLine &&
            row[side]?.path === anchor.path,
        )
      : -1;
  }
  function focusGitCaret(
    line: HTMLButtonElement,
    source: HTMLElement,
    selectLine: () => void,
  ) {
    function place() {
      line.contentEditable = "true";
      const point = reviewTextPoint(source, gitColumn);
      window.getSelection()?.collapse(point.node, point.offset);
    }
    if (!line.matches(":active")) place();
    if (line.onclick) return;
    guardReviewText(line);
    // An editing host during a drag would trap selection on one row.
    line.onblur = () => line.removeAttribute("contenteditable");
    line.onmousedown = (event) => {
      line.removeAttribute("contenteditable");
      if (event.button === 0 && event.detail === 1 && !event.shiftKey) {
        if (selection !== end) selectLine();
        window.getSelection()?.removeAllRanges();
      }
    };
    line.onclick = (event) => {
      if (!window.getSelection()?.isCollapsed) return;
      const point = document.caretPositionFromPoint(
        event.clientX,
        event.clientY,
      );
      gitColumn =
        point && source.contains(point.offsetNode)
          ? reviewTextColumn(source, point.offsetNode, point.offset)
          : event.clientX < source.getBoundingClientRect().left
            ? 0
            : source.textContent.length;
      place();
    };
    line.onkeyup = (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const sel = window.getSelection();
      if (sel?.focusNode && source.contains(sel.focusNode))
        gitColumn = reviewTextColumn(source, sel.focusNode, sel.focusOffset);
    };
  }
  function captureGitSelection(): Range | undefined {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed) return;
    const selected = selection.getRangeAt(0);
    const point = (node: Node, offset: number) => {
      const text = (
        node instanceof Element ? node : node.parentElement
      )?.closest<HTMLElement>(".review-git-text");
      if (!text || !content.contains(text)) return undefined;
      const index = buttons.indexOf(text.parentElement as HTMLButtonElement);
      const anchor = ranges[index];
      if (!anchor?.side) return undefined;
      return { anchor, column: reviewTextColumn(text, node, offset) };
    };
    const first = point(selected.startContainer, selected.startOffset);
    const last = point(selected.endContainer, selected.endOffset);
    if (!first || !last) return;
    if (
      first.anchor.side !== last.anchor.side ||
      first.anchor.path !== last.anchor.path
    )
      throw new Error("Select a text fragment on the same file and side");
    return {
      ...first.anchor,
      endLine: last.anchor.endLine,
      columns: { start: first.column, end: last.column },
    };
  }
  const gitMarks: globalThis.Range[] = [];
  function clearGitMarks() {
    const mark = CSS.highlights?.get("cod-review-git-anchor");
    if (!mark) return;
    for (const range of gitMarks.splice(0)) mark.delete(range);
    if (!mark.size) CSS.highlights.delete("cod-review-git-anchor");
  }
  function gitSourceFragments(anchor: Range) {
    if (!anchor.columns || !anchor.side) return [];
    const { side, columns } = anchor;
    const fragments: globalThis.Range[] = [];
    for (let index = 0; index < diffAnchors.length; index++) {
      const line = diffAnchors[index][side];
      if (
        !line ||
        line.path !== anchor.path ||
        line.startLine < anchor.startLine ||
        line.endLine > anchor.endLine
      )
        continue;
      const text =
        buttons[index].querySelector<HTMLElement>(".review-git-text")!;
      const start = reviewTextPoint(
        text,
        line.startLine === anchor.startLine ? columns.start : 0,
      );
      const end = reviewTextPoint(
        text,
        line.endLine === anchor.endLine ? columns.end : text.textContent.length,
      );
      const fragment = document.createRange();
      fragment.setStart(start.node, start.offset);
      fragment.setEnd(end.node, end.offset);
      fragments.push(fragment);
    }
    return fragments;
  }
  function markGitAnchor(fragments: globalThis.Range[]) {
    if (!fragments.length || !CSS.highlights) return;
    const mark = CSS.highlights.get("cod-review-git-anchor") ?? new Highlight();
    for (const fragment of fragments) mark.add(fragment);
    gitMarks.push(...fragments);
    CSS.highlights.set("cod-review-git-anchor", mark);
  }
  function showGitDraftQuote(anchor?: Range) {
    const fragments = anchor ? gitSourceFragments(anchor) : [];
    if (!fragments.length) {
      gitDraftQuote.remove();
      return;
    }
    gitDraftQuote.textContent = fragments
      .map((fragment) => fragment.toString())
      .join("\n");
    formHeading.after(gitDraftQuote);
    markGitAnchor(fragments);
  }
  host.addEventListener("cod:add-comment", () => {
    const round = detail?.rounds.find((r) => r.id === selectedRound);
    if (
      round?.status === "draft" &&
      round.id === detail?.currentRoundId &&
      !addComment.disabled
    )
      openComment();
  });
  host.addEventListener("cod:submit-review", () => {
    if (!submit.disabled && !submit.hidden) submit.click();
  });
  const addComment = button("Add comment", () => openComment());
  const refresh = button("Refresh round", async () => {
    if (!detail) return;
    await invoke("review.refresh", {
      id,
      expectedRound: detail.currentRoundId,
      expectedVersion: detail.version,
    });
    presentCurrent = true;
    await reload();
  });
  const compare = button("Changes since previous round", async () => {
    const value = await invoke<
      Awaited<ReturnType<ReviewService["documentChanges"]>>
    >("review.changes", { id });
    changes.textContent = value.changes
      .map((c) =>
        c.lines
          .map(
            (line) =>
              `${c.type === "insert" ? "+" : c.type === "delete" ? "-" : " "}${line}`,
          )
          .join(""),
      )
      .join("");
  });
  const submit = button("Submit round", async () => {
    if (!detail) return;
    let requestId: string = crypto.randomUUID();
    if (remoteConnected) {
      if (
        pendingSubmission?.round === selectedRound &&
        pendingSubmission.version === detail.version
      )
        requestId = pendingSubmission.requestId;
      pendingSubmission = {
        round: selectedRound,
        version: detail.version,
        requestId,
      };
      writePreference(pendingSubmissionKey, pendingSubmission);
    }
    await invoke("review.submit", {
      id,
      round: selectedRound,
      requestId,
      expectedVersion: detail.version,
    });
    await reload();
  });
  async function cancelReview() {
    const round = detail?.rounds.find((r) => r.id === selectedRound);
    if (
      !detail ||
      !round ||
      round.id !== detail.currentRoundId ||
      round.status !== "draft"
    )
      return;
    if (pending?.body.trim()) {
      form.hidden = false;
      draw();
      shownError = true;
      status.textContent =
        "Save or cancel the unfinished comment before cancelling the review.";
      input.focus();
      return;
    }
    await invoke("review.cancel", {
      id,
      roundId: round.id,
      expectedVersion: detail.version,
    });
    if (!pending?.body.trim()) {
      forget();
      editing = undefined;
      form.hidden = true;
    }
    await reload();
    if (document.activeElement === document.body)
      more.focus({ preventScroll: true });
  }
  header.className = "review-header ui-toolbar";
  form.className = "review-comment-editor review-annotation ui-stack";
  const originLabel = document.createElement("span");
  originLabel.className = "review-origin";
  const reviewDetails = dialogSurface("Review details");
  const details = dialogRegions(reviewDetails, "Review details");
  const completionLabel = document.createElement("p");
  completionLabel.className = "review-completion-label";
  const done = uiButton("Done");
  done.onclick = () => reviewDetails.close();
  details.actions.append(done);
  const more = iconButton("more", "Review actions", () =>
    menu(more, [
      {
        label: "Add comment",
        command: "review.addComment",
        surface: "review",
        disabled: addComment.disabled,
        run: () => addComment.click(),
      },
      ...(selectedRound === detail?.currentRoundId && !addComment.disabled
        ? [
            {
              label: "Cancel review",
              run: () => void cancelReview().catch(showError),
            },
          ]
        : []),
      { label: "Refresh round", run: () => refresh.click() },
      ...(detail?.target.kind === "diff"
        ? ([
            {
              label: "Review details",
              run: () => reviewDetails.showModal(),
            },
            {
              label: "Inline",
              selected: !splitView,
              run: () => pickDiffLayout(false),
            },
            {
              label: "Split",
              selected: splitView,
              run: () => pickDiffLayout(true),
            },
            {
              label: "First change",
              disabled: !navigation.some((point) => point.file === gitPath),
              run: () => {
                if (gitPath) showGitFile(gitPath);
              },
            },
            {
              label: "Previous change",
              command: "review.previousChange",
              surface: "git-review",
              disabled: !adjacentChange(-1),
              run: () => stepChange(-1),
            },
            {
              label: "Next change",
              command: "review.nextChange",
              surface: "git-review",
              disabled: !adjacentChange(1),
              run: () => stepChange(1),
            },
          ] as const)
        : []),
      {
        label: "Changes since previous round",
        disabled: compare.disabled,
        run: () => compare.click(),
      },
    ]),
  );
  reviewDetails.onclose = () => more.focus({ preventScroll: true });
  const previewButton = iconButton("eye", "Preview Markdown", () => {
    if (!documentView) return;
    previewMode = documentView.toggle();
    writePreference(`review-preview.${id}`, previewMode);
    previewButton.setAttribute("aria-pressed", String(previewMode));
    previewButton.title = previewMode ? "Show source" : "Preview Markdown";
    previewButton.setAttribute("aria-label", previewButton.title);
  });
  previewButton.dataset.previewToggle = "";
  host.addEventListener("cod:toggle-preview", () => {
    if (!previewButton.hidden) previewButton.click();
  });
  const context = document.createElement("div");
  context.className = "review-context";
  context.append(selectField(roundSelect), originLabel);
  const controls = document.createElement("div");
  controls.className = "review-controls";
  submit.classList.add("primary");
  controls.append(more, previewButton, submit);
  const gitControls = document.createElement("div");
  gitControls.className = "review-change-controls";
  const toggleReviewFiles = iconButton("folder", "Review files", () => {
    filesOpen = !filesOpen;
    showReviewFiles(filesOpen);
    toggleReviewFiles.setAttribute("aria-expanded", String(filesOpen));
    updateReviewTree();
  });
  toggleReviewFiles.setAttribute("aria-controls", filesPanel.id);
  toggleReviewFiles.setAttribute("aria-expanded", String(filesOpen));
  const previousFile = iconButton("chevron", "Previous changed file", () =>
    stepFile(-1),
  );
  actionTooltip(previousFile, "Previous changed file");
  previousFile.classList.add("review-previous-file");
  host.addEventListener("cod:previous-change", (event) =>
    stepChange(-1, (event as CustomEvent<AbortSignal>).detail),
  );
  const nextFile = iconButton("chevron", "Next changed file", () =>
    stepFile(1),
  );
  actionTooltip(nextFile, "Next changed file");
  nextFile.classList.add("review-next-file");
  host.addEventListener("cod:next-change", (event) =>
    stepChange(1, (event as CustomEvent<AbortSignal>).detail),
  );
  function updateShortcutTitles() {
    addComment.title = shortcutTitle("review.addComment", "Add comment");
  }
  updateShortcutTitles();
  document.addEventListener("cod:keymap-changed", updateShortcutTitles);
  const position = document.createElement("span");
  position.setAttribute("role", "status");
  gitControls.append(toggleReviewFiles, previousFile, position, nextFile);
  header.append(context, gitControls, controls, delivery);
  sourceArea.append(status, content, form, comments, feedback, changes);
  host.append(header, workbench, reviewDetails);
  function chooseRound(roundId: string) {
    selectedRound = roundId;
    selection = end = 0;
    textRange = undefined;
  }
  roundSelect.addEventListener("change", () => {
    presentCurrent = false;
    chooseRound(roundSelect.value);
    draw();
  });
  function draw() {
    if (!detail) return;
    const focused = host.contains(document.activeElement)
      ? (document.activeElement as HTMLElement)
      : undefined;
    const focusedLine = focused?.classList.contains("review-line")
      ? focused.getAttribute("aria-label")
      : undefined;
    const focusedSource = focused?.matches(
      ".review-source-editor, .review-markdown",
    );
    const { scrollTop, scrollLeft } = sourceViewport();
    clearGitMarks();
    const round =
      detail.rounds.find((r) => r.id === selectedRound) ??
      detail.rounds.at(-1)!;
    selectedRound = round.id;
    roundSelect.length = 0;
    roundSelect.append(
      ...detail.rounds.map(
        (r) =>
          new Option(
            r.status === "cancelled"
              ? `Round ${r.number} (cancelled)`
              : `Round ${r.number}`,
            r.id,
          ),
      ),
    );
    roundSelect.value = round.id;
    const snapshot = detail.snapshots[round.snapshotId];
    gitControls.hidden = detail.target.kind !== "diff";
    host.toggleAttribute("data-git-review", !gitControls.hidden);
    cancel.textContent = gitControls.hidden ? "Cancel comment" : "Cancel";
    save.textContent = gitControls.hidden ? "Save comment" : "Save";
    if (!gitControls.hidden && context.parentElement !== details.body)
      details.body.append(context);
    showReviewFiles(!gitControls.hidden && filesOpen);
    const gitHunks =
      detail.target.kind === "diff" ? diffHunks(snapshot.text) : [];
    if (detail.target.kind === "diff") {
      changedPaths = snapshot.files
        .map(({ newPath, oldPath }) => newPath ?? oldPath)
        .filter((file) => file !== null)
        .sort(fileTreeOrder);
      const enteringRound = lastGitRound !== round.id;
      if (enteringRound) {
        lastGitRound = round.id;
        changeIndex = -1;
        const saved = readPreference<{ round: string; path: string } | null>(
          `review-file.${id}`,
          null,
        );
        const original =
          (pending?.roundId === round.id ? pending.range?.path : undefined) ??
          (saved?.round === round.id ? saved.path : undefined);
        gitPath =
          snapshot.files.find(({ oldPath }) => oldPath === original)?.newPath ??
          original ??
          changedPaths[0];
      }
      navigation = snapshot.files
        .flatMap((file, index) => {
          const display = file.newPath ?? file.oldPath;
          if (!display) return [];
          return (gitHunks[index] ?? []).flatMap((hunk) => {
            let previousChanged = false;
            return hunk.rows.flatMap((row): Change[] => {
              const changed = row.kind !== "context";
              const first = changed && !previousChanged;
              previousChanged = changed;
              return first
                ? [
                    {
                      file: display,
                      line: row.newLine ?? row.oldLine!,
                      side: row.newLine === undefined ? "old" : "new",
                    },
                  ]
                : [];
            });
          });
        })
        .sort((left, right) => fileTreeOrder(left.file, right.file));
      if (enteringRound && !pending?.body.trim()) {
        changeIndex = navigation.findIndex((point) => point.file === gitPath);
        jump = navigation[changeIndex];
      }
      const root = detail.target.repoRoot;
      const fileKey = JSON.stringify([round.id, gitPath]);
      if (gitPath && gitRequest !== fileKey) {
        gitRequest = fileKey;
        gitFile = undefined;
        gitError = "";
        void invoke<ReviewedGitFile>(
          "review.file-source",
          { id, roundId: round.id, path: gitPath },
          { reportError: false },
        ).then(
          (file) => {
            if (gitRequest !== fileKey) return;
            gitFile = file;
            draw();
          },
          () => {
            if (gitRequest !== fileKey) return;
            gitError = "Saved source is unavailable";
            draw();
          },
        );
      }
      if (!gitPath) {
        gitRequest = fileKey;
        gitFile = undefined;
      }
      const changes = new Map<string, string>();
      const changedFolders = new Set<string>();
      for (const { oldPath, newPath } of snapshot.files) {
        const path = newPath ?? oldPath;
        if (!path) continue;
        changes.set(
          path,
          !oldPath ? "A" : !newPath ? "D" : oldPath === newPath ? "M" : "R",
        );
        let parent = path.slice(0, path.lastIndexOf("/")) || "/";
        while (parent.length >= root.length && !changedFolders.has(parent)) {
          changedFolders.add(parent);
          if (parent === root) break;
          parent = parent.slice(0, parent.lastIndexOf("/")) || "/";
        }
      }
      const commentsByFile = new Map<string, number>();
      for (const comment of round.comments) {
        const path =
          snapshot.files.find(({ oldPath }) => oldPath === comment.anchor.path)
            ?.newPath ?? comment.anchor.path;
        commentsByFile.set(path, (commentsByFile.get(path) ?? 0) + 1);
      }
      reviewFiles = {
        key: JSON.stringify([id, round.id, snapshot.id]),
        root,
        selected: gitPath,
        changes,
        changedFolders,
        comments: commentsByFile,
        list: (path) =>
          invoke(
            "review.file-tree",
            { id, roundId: round.id, path },
            { reportError: false },
          ),
        select: (path) => showGitFile(path),
      };
      updateReviewTree();
      const currentFile = gitPath ? changedPaths.indexOf(gitPath) : -1;
      position.textContent = `${currentFile >= 0 ? currentFile + 1 : "—"}/${changedPaths.length}`;
      position.setAttribute(
        "aria-label",
        currentFile < 0
          ? `${changedPaths.length} changed files`
          : `Changed file ${currentFile + 1} of ${changedPaths.length}`,
      );
      previousFile.disabled = !adjacentFile(-1);
      nextFile.disabled = !adjacentFile(1);
    }

    if (pending && !restored) {
      restored = true;
      input.value = pending.body;
      editing = pending.editing;
      selection = pending.selection;
      end = pending.end;
      textRange = pending.range;
      form.hidden = false;
    }
    const wasStale = staleEditor;
    staleEditor =
      !!pending &&
      (pending.roundId !== detail.currentRoundId ||
        pending.roundId !== round.id ||
        pending.snapshotId !== snapshot.id ||
        round.status === "cancelled");
    save.disabled = staleEditor;
    if (staleEditor) {
      shownError = true;
      status.textContent =
        round.status === "cancelled" && round.id === detail.currentRoundId
          ? "Review cancelled. Copy or discard the unfinished comment."
          : pending!.roundId === detail.currentRoundId
            ? "Your unfinished comment is in the current round. Switch back to continue writing."
            : "Unfinished comment belongs to an older revision. Select lines and choose Add comment to re-anchor it.";
    } else if (wasStale) {
      shownError = false;
      status.textContent = "";
    }
    const reuseDocument =
      snapshot.kind === "document" &&
      documentView &&
      documentSnapshot === snapshot.id;
    documentView?.clearAnnotations(
      reuseDocument && !form.hidden ? form : undefined,
    );
    if (!reuseDocument) {
      documentView?.dispose();
      const label = document.createElement("p");
      label.className = "review-source";
      const sourcePath =
        detail.target.kind === "document"
          ? detail.target.path
          : detail.target.repoRoot;
      label.textContent =
        detail.target.kind === "diff" && gitPath
          ? gitPath.slice(sourcePath.length + 1)
          : sourcePath;
      if (detail.target.kind === "document")
        label.replaceChildren(diffPathLabel(sourcePath));
      label.title = `Saved revision ${snapshot.hash}`;
      label.hidden = detail.target.kind === "diff" && Boolean(gitPath);
      content.replaceChildren(label);
      if (detail.target.kind === "diff") {
        const comparison = document.createElement("p");
        comparison.className = "review-diff-comparison";
        if (detail.target.base && detail.target.head) {
          const base = revisionLabels(detail.target.base, snapshot.base);
          const head = revisionLabels(detail.target.head, snapshot.head);
          comparison.append(
            labelPart(base.display),
            " → ",
            labelPart(head.display),
          );
          comparison.title = `${base.full} → ${head.full}`;
          comparison.setAttribute("aria-description", comparison.title);
        } else {
          comparison.textContent =
            "Local tracked changes (saved working-tree diff)";
        }
        content.append(comparison);
      }
      ranges = [];
      diffAnchors = [];
      buttons = [];
      let sourceRows: HTMLElement = content;
      function add(
        prefix: string,
        text: string,
        name: string,
        range: Range,
        highlightSource: boolean,
        parent = sourceRows,
      ) {
        const index = buttons.length;
        const line = document.createElement("button");
        line.type = "button";
        line.tabIndex = index === end ? 0 : -1;
        line.className = "review-line";
        const gutter = document.createElement("span");
        gutter.className = "review-git-gutter";
        gutter.textContent = prefix;
        const source = document.createElement("span");
        source.className = "review-git-text";
        source.textContent = text;
        line.append(gutter, source);
        if (highlightSource && range.path && text.length <= 4_000) {
          const language = languageFor(range.path);
          if (language !== "plaintext") {
            // The shared highlighter escapes source text. Keep the original
            // row if the HTML parser normalizes any source characters.
            source.innerHTML = highlight(text, language);
            if (source.textContent !== text) source.textContent = text;
          }
        }
        line.setAttribute("aria-label", name);
        line.setAttribute("aria-pressed", String(selectedLine(index, range)));
        ranges.push(range);
        buttons.push(line);
        if (!splitView) {
          gutter.contentEditable = "false";
          if (!text) source.append(document.createElement("br"));
        }
        function selectLine() {
          selection = end = index;
          sourceRows.removeAttribute("data-line-range");
          buttons.forEach((button, current) =>
            button.setAttribute("aria-pressed", String(current === index)),
          );
        }
        line.addEventListener("focus", () => {
          if (!splitView) focusGitCaret(line, source, selectLine);
          for (const item of buttons) item.tabIndex = item === line ? 0 : -1;
          if (!line.dataset.rangeMove) selectLine();
        });
        line.addEventListener("keydown", (event) => {
          if (event.isComposing) return;
          if (["ArrowLeft", "ArrowRight"].includes(event.key)) {
            if (!splitView) {
              if (selection !== end) selectLine();
              return;
            }
            const side = event.key === "ArrowLeft" ? "old" : "new";
            if (side === range.side || event.shiftKey) return;
            event.preventDefault();
            line
              .closest(".review-split-row")
              ?.querySelector<HTMLButtonElement>(
                `[data-review-side="${side}"] > .review-line`,
              )
              ?.focus();
            return;
          }
          if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            const direction =
              event.key === "Home" || event.key === "ArrowUp" ? -1 : 1;
            const whole = event.key === "Home" || event.key === "End";
            let next = index;
            for (
              let candidate =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? buttons.length - 1
                    : index + direction;
              candidate >= 0 && candidate < buttons.length;
              candidate += whole ? -direction : direction
            ) {
              if (!splitView || ranges[candidate].side === range.side) {
                next = candidate;
                break;
              }
            }
            if (event.shiftKey) end = next;
            else selection = end = next;
            sourceRows.toggleAttribute("data-line-range", selection !== end);
            buttons[next].dataset.rangeMove = "true";
            buttons[next].focus();
            delete buttons[next].dataset.rangeMove;
            buttons.forEach((b, i) =>
              b.setAttribute("aria-pressed", String(selectedLine(i))),
            );
          }
        });
        line.oncontextmenu = (event) => {
          event.preventDefault();
          let selectedFragment: Range | undefined;
          try {
            selectedFragment = captureGitSelection();
          } catch (error) {
            showError(error);
            return;
          }
          selection = end = index;
          menu({ x: event.clientX, y: event.clientY }, [
            {
              label: "Add comment",
              command: "review.addComment",
              surface: "review",
              disabled:
                round.status !== "draft" || round.id !== detail!.currentRoundId,
              run: () => openComment(undefined, "", selectedFragment),
            },
          ]);
        };
        parent.append(line);
        return line;
      }
      previewButton.hidden =
        snapshot.kind !== "document" ||
        detail.target.kind !== "document" ||
        !isMarkdownDocument(detail.target.path);
      previewButton.setAttribute("aria-pressed", String(previewMode));
      previewButton.title = previewMode ? "Show source" : "Preview Markdown";
      previewButton.setAttribute("aria-label", previewButton.title);
      if (snapshot.kind === "document" && detail.target.kind === "document") {
        if (documentSnapshot && documentSnapshot !== snapshot.id && !pending)
          textRange = undefined;
        documentSnapshot = snapshot.id;
        const document = detail.target.path;
        const workspace = detail.workspaceId;
        documentView = reviewDocument(
          snapshot.text,
          document,
          !previewButton.hidden && previewMode,
          textRange,
          (range) => {
            textRange = range;
          },
          (range) => {
            if (!addComment.disabled) openComment(undefined, "", range);
          },
          (message) => {
            status.textContent = message;
          },
          (href) => openLink(document, href),
          state.remoteWorkspace?.ids.includes(workspace)
            ? undefined
            : (reference) =>
                invoke<MarkdownImage>(
                  "file.image",
                  { workspace, document, path: reference },
                  { reportError: false },
                ),
        );
        content.append(documentView.element);
      } else {
        documentView = undefined;
        if (gitFile && gitPath) {
          const { oldPath, newPath } = gitFile;
          const heading = document.createElement("h3");
          heading.className = "review-diff-file";
          const paths = [...new Set([oldPath, newPath])].filter(
            (path) => path !== null,
          );
          paths.forEach((path, index) => {
            if (index) heading.append(" → ");
            heading.append(diffPathLabel(path.slice(sourcePath.length + 1)));
          });
          heading.title = paths.join(" → ");
          heading.setAttribute("aria-description", heading.title);
          content.append(heading);
          if (!gitFile.complete)
            content.append(
              labelPart(
                gitFile.rows.length
                  ? "Only saved change lines are available"
                  : "Saved source is unavailable",
              ),
            );
          const rows = gitFile.rows;
          const syntax =
            rows.length <= 2_000 &&
            rows.reduce((size, row) => size + row.text.length, 0) <= 200_000;
          sourceRows = document.createElement("div");
          sourceRows.className = "review-git-source";
          sourceRows.toggleAttribute("data-line-range", selection !== end);
          content.append(sourceRows);
          function addGitLine(
            row: DiffRow,
            side?: "old" | "new",
            parent = sourceRows,
          ) {
            const old =
              row.oldLine !== undefined && oldPath
                ? {
                    path: oldPath,
                    side: "old" as const,
                    startLine: row.oldLine,
                    endLine: row.oldLine,
                  }
                : undefined;
            const next =
              row.newLine !== undefined && newPath
                ? {
                    path: newPath,
                    side: "new" as const,
                    startLine: row.newLine,
                    endLine: row.newLine,
                  }
                : undefined;
            const anchor =
              side === "old" ? old : side === "new" ? next : (next ?? old);
            if (!anchor) return;
            const mark =
              row.kind === "removed" ? "-" : row.kind === "added" ? "+" : " ";
            const line = add(
              side
                ? `${mark}${String(anchor.startLine).padStart(4)}  `
                : `${mark}${String(row.oldLine ?? "").padStart(4)} ${String(row.newLine ?? "").padStart(4)}  `,
              row.text,
              `${anchor.side === "old" ? "Old" : "New"} line ${anchor.startLine} ${anchor.path}`,
              anchor,
              syntax,
              parent,
            );
            line.dataset.diffKind = row.kind;
            diffAnchors.push({
              old: side === "new" ? undefined : old,
              new: side === "old" ? undefined : next,
            });
            if (row.noNewline) {
              const note = document.createElement("div");
              note.className = "review-diff-note";
              note.textContent = "No newline at end of file";
              parent.append(note);
            }
          }
          if (splitView) {
            sourceRows.classList.add("review-split-source");
            const labels = document.createElement("div");
            labels.className = "review-split-row review-split-labels";
            labels.append(labelPart("Before"), labelPart("After"));
            sourceRows.append(labels);
            for (const pair of splitDiffRows(rows)) {
              const aligned = document.createElement("div");
              aligned.className = "review-split-row";
              for (const side of ["old", "new"] as const) {
                const column = document.createElement("div");
                column.className = "review-split-column";
                column.dataset.reviewSide = side;
                const row = pair[side];
                if (row) addGitLine(row, side, column);
                aligned.append(column);
              }
              sourceRows.append(aligned);
            }
          } else {
            for (const row of rows) addGitLine(row);
          }
          if (splitView)
            buttons.forEach((line, index) =>
              line.setAttribute("aria-pressed", String(selectedLine(index))),
            );
          const requested = jump;
          const target = requested
            ? diffAnchors.findIndex(
                (row) => row[requested.side]?.startLine === requested.line,
              )
            : -1;
          if (requested && target >= 0) {
            jump = undefined;
            selection = end = target;
            for (const [index, line] of buttons.entries()) {
              line.setAttribute("aria-pressed", String(index === target));
              line.tabIndex = index === target ? 0 : -1;
            }
            const line = buttons[target];
            queueMicrotask(() => {
              if (!line.isConnected) return;
              line.scrollIntoView({ block: "center" });
              const focus = requested.focus;
              if (
                focus &&
                !focus.signal.aborted &&
                host.closest('[data-pane-id][data-active="true"]') &&
                (document.activeElement === focus.origin ||
                  (document.activeElement === document.body &&
                    !focus.origin?.isConnected))
              )
                line.focus({ preventScroll: true });
            });
          }
        } else
          content.append(
            labelPart(
              gitError ||
                (gitPath
                  ? "Loading saved source…"
                  : "Choose a file in Review files"),
            ),
          );
      }
    }
    comments.replaceChildren();
    for (const comment of round.comments) {
      if (
        detail.target.kind === "diff" &&
        !comment.outdated &&
        gitFile &&
        (comment.anchor.side === "old" ? gitFile.oldPath : gitFile.newPath) !==
          comment.anchor.path
      )
        continue;
      const anchorIndex =
        detail.target.kind === "diff" && !comment.outdated
          ? gitAnchorIndex(comment.anchor)
          : -1;
      const gitInline = anchorIndex >= 0;
      if (gitInline && !form.hidden && editing === comment.id) continue;
      const item = document.createElement("div"),
        body = document.createElement("p");
      item.className = "review-comment review-annotation";
      item.tabIndex = 0;
      const commentState =
        round.status === "cancelled"
          ? "Unsent"
          : round.status === "draft"
            ? "Draft"
            : round.submission?.delivery.status === "acknowledged"
              ? "Sent"
              : "Submitted";
      item.setAttribute("aria-label", `${commentState} comment`);
      const commentHeader = document.createElement("div");
      commentHeader.className = "review-comment-header";
      const caption = document.createElement("div");
      caption.className = "review-comment-caption";
      caption.textContent = comment.outdated
        ? `${commentState} · Outdated anchor`
        : commentState;
      body.textContent = comment.body;
      if (!gitInline) {
        commentHeader.append(caption);
        item.append(commentHeader, body);
      }
      if (comment.quote && (!gitInline || comment.anchor.columns)) {
        const quote = document.createElement("blockquote");
        quote.textContent = comment.quote;
        item.append(quote);
      }
      if (gitInline) {
        item.classList.add("review-inline-git-comment");
        item.dataset.commentId = comment.id;
        item.append(body);
        markGitAnchor(gitSourceFragments(comment.anchor));
      }
      if (round.status === "draft" && round.id === detail.currentRoundId) {
        const removeComment = () => {
          const focused = document.activeElement;
          if (gitInline && focused && item.contains(focused))
            deletingGitComment = {
              id: comment.id,
              roundId: round.id,
              anchor: comment.anchor,
              focused,
            };
          void invoke("review.comment-delete", {
            id,
            roundId: round.id,
            expectedVersion: detail!.version,
            commentId: comment.id,
          })
            .then(reload)
            .catch((error) => {
              if (deletingGitComment?.id === comment.id)
                deletingGitComment = undefined;
              showError(error);
            });
        };
        if (gitInline) {
          const remove = iconButton("close", "Delete comment", removeComment);
          remove.addEventListener("click", (event) => event.stopPropagation());
          item.classList.add("editable");
          item.append(remove);
        } else {
          const edit = uiButton("Edit", "quiet");
          edit.classList.add("embedded", "compact-text");
          edit.onclick = (event) => {
            event.stopPropagation();
            openComment(comment.id, comment.body);
          };
          commentHeader.append(edit);
        }
        item.onclick = () => openComment(comment.id, comment.body);
        item.onkeydown = (event) => {
          if (
            event.target === item &&
            (event.key === "Enter" || event.key === " ")
          ) {
            event.preventDefault();
            openComment(comment.id, comment.body);
          }
        };
        item.oncontextmenu = (event) => {
          event.preventDefault();
          menu({ x: event.clientX, y: event.clientY }, [
            {
              label: "Edit comment",
              run: () => openComment(comment.id, comment.body),
            },
            {
              label: "Delete comment",
              run: removeComment,
            },
            {
              label: "Re-anchor to selected lines",
              run: () => {
                void invoke("review.comment-reanchor", {
                  id,
                  roundId: round.id,
                  expectedVersion: detail!.version,
                  commentId: comment.id,
                  range: selectedRange(),
                })
                  .then(reload)
                  .catch(showError);
              },
            },
          ]);
        };
      }
      if (documentView && !comment.outdated)
        documentView.place(item, comment.anchor);
      else if (anchorIndex >= 0) buttons[anchorIndex].after(item);
      else comments.append(item);
    }
    if (!form.hidden) {
      formHeading.textContent = editing ? "Edit comment" : "Add comment";
      if (staleEditor || round.comments.find((c) => c.id === editing)?.outdated)
        comments.after(form);
      else if (documentView)
        documentView.place(
          form,
          editing
            ? round.comments.find((c) => c.id === editing)!.anchor
            : (markdownDraftRange() ?? selectedRange()),
        );
      else {
        const saved = pending?.range;
        const index = saved ? gitAnchorIndex(saved) : end;
        showGitDraftQuote(saved);
        const line = buttons[index];
        if (line) line.after(form);
        else comments.after(form);
      }
    }
    compare.disabled =
      detail.target.kind !== "document" || detail.rounds.length < 2;
    addComment.disabled =
      round.status !== "draft" ||
      round.id !== detail.currentRoundId ||
      (detail.target.kind === "diff" && !buttons.length);
    documentView?.setCommenting(!addComment.disabled);
    submit.textContent = round.comments.length ? "Send feedback" : "Approve";
    const headerFocus = gitControls.hidden ? roundSelect : more;
    if (round.status !== "draft" && focused === submit)
      headerFocus.focus({ preventScroll: true });
    submit.disabled =
      round.status !== "draft" ||
      round.id !== detail.currentRoundId ||
      !!pending?.body.trim();
    submit.hidden = round.status !== "draft";
    if (round.completion) {
      completionLabel.textContent = {
        "approved-in-chat": "Approved in chat",
        "committed-from-chat": "Committed from chat",
        "merged-from-chat": "Merged from chat",
      }[round.completion.reason];
      if (!completionLabel.isConnected) details.body.prepend(completionLabel);
    } else completionLabel.remove();
    feedback.replaceChildren();
    if (round.submission) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Feedback details";
      const payload = document.createElement("pre");
      payload.className = "feedback-envelope";
      try {
        payload.textContent = JSON.stringify(
          JSON.parse(round.submission.envelope),
          null,
          2,
        );
      } catch {
        payload.textContent = round.submission.envelope;
      }
      details.append(summary, payload);
      feedback.append(details);
    }
    const deliveryState = round.submission?.delivery.status;
    if (
      visibleSubmission?.id !== round.submission?.id ||
      visibleSubmission?.delivery.status !== deliveryState
    )
      deliveryNote.textContent = "";
    visibleSubmission = round.submission;
    delivery.hidden = !deliveryState;
    delivery.dataset.state = deliveryState ?? "";
    const canDeliver =
      deliveryState === "queued" || deliveryState === "uncertain";
    deliveryText.textContent = deliveryState
      ? {
          queued: "Feedback queued",
          dispatching: "Sending feedback",
          acknowledged: "Feedback sent",
          cancelled: "Feedback cancelled before sending",
          uncertain: "Delivery uncertain",
        }[deliveryState]
      : "";
    if (!canDeliver && focused === deliveryAction) {
      const target = deliveryState ? deliveryText : headerFocus;
      target.focus({ preventScroll: true });
    }
    deliveryAction.hidden = !canDeliver;
    deliveryAction.textContent =
      deliveryState === "uncertain"
        ? "Reconcile native history"
        : "Deliver queued feedback";
    const deletion = deletingGitComment;
    if (deletion && deletion.roundId !== round.id)
      deletingGitComment = undefined;
    else if (deletion && !round.comments.some(({ id }) => id === deletion.id)) {
      deletingGitComment = undefined;
      if (
        document.activeElement === deletion.focused ||
        document.activeElement === document.body
      )
        buttons[gitAnchorIndex(deletion.anchor)]?.focus({
          preventScroll: true,
        });
    }
    // Refreshing saved comments can replace diff rows or temporarily detach the
    // retained comment form. Keep keyboard focus on the same visible control.
    if (focused && document.activeElement === document.body) {
      const target = focused.isConnected
        ? focused
        : focusedLine
          ? buttons.find(
              (line) => line.getAttribute("aria-label") === focusedLine,
            )
          : undefined;
      if (target?.getClientRects().length)
        target.focus({ preventScroll: true });
      else if (focusedSource) documentView?.focus(textRange);
    }
    sourceViewport().scrollTop = scrollTop;
    sourceViewport().scrollLeft = scrollLeft;
  }
  async function reload() {
    const generation = ++loading;
    const next = await invoke<Detail>("review.detail", { id });
    if (generation !== loading) return;
    const followCurrent =
      presentCurrent ||
      !selectedRound ||
      selectedRound === detail?.currentRoundId;
    presentCurrent = false;
    detail = next;
    if (
      pendingSubmission &&
      next.rounds.some(
        (round) =>
          round.id === pendingSubmission?.round && round.status !== "draft",
      )
    ) {
      pendingSubmission = null;
      writePreference(pendingSubmissionKey, null);
    }
    if (followCurrent && selectedRound !== next.currentRoundId)
      chooseRound(next.currentRoundId);
    shownError = false;
    version = next.version;
    draw();
    pollDisk(true);
  }
  function pollDisk(reportError = false) {
    clearTimeout(diskTimer);
    diskTimer = undefined;
    if (checkingDisk || !host.isConnected || remoteConnected === false) return;
    checkingDisk = true;
    const generation = loading;
    void invoke<{ changed: boolean; unavailable: boolean }>(
      "review.changed",
      { id },
      { reportError },
    )
      .then((value) => {
        if (
          generation === loading &&
          host.isConnected &&
          remoteConnected !== false &&
          !shownError
        )
          status.textContent = value.changed
            ? `Changed on disk${value.unavailable ? " (unavailable)" : ""}; saved revision retained`
            : "";
      })
      .catch(() => {})
      .finally(() => {
        checkingDisk = false;
        if (host.isConnected && remoteConnected !== false)
          diskTimer = setTimeout(pollDisk, 2000);
      });
  }
  function update(next: AppState) {
    state = next;
    const review = state.reviews?.find((r) => r.id === id);
    const remote = state.remoteWorkspace;
    const connected =
      review && remote?.ids.includes(review.workspaceId)
        ? remote.connected
        : undefined;
    if (connected !== remoteConnected) {
      remoteConnected = connected;
      if (connected === true) {
        version = -1;
        if (gitError) gitRequest = "";
      }
    }
    if (connected === false) {
      status.textContent = "Reconnect to use this review.";
      return;
    }
    const origin = state.conversations.find(
      (c) => c.id === review?.originConversationId,
    );
    originLabel.textContent = origin
      ? `Feedback to ${conversationLabel(origin, state)}`
      : "";
    originLabel.title = originLabel.textContent ?? "";
    if (!diskTimer && !checkingDisk) diskTimer = setTimeout(pollDisk, 2000);
    const summary: ReviewSummary | undefined = state.reviews?.find(
      (r) => r.id === id,
    );
    const presentation = state.reviewPresentation;
    if (
      presentation?.paneId === paneId &&
      presentation.token !== presentationToken
    ) {
      presentationToken = presentation.token;
      presentCurrent = true;
    }
    if (summary && summary.version !== version) void reload().catch(showError);
    else if (presentCurrent && detail) {
      presentCurrent = false;
      if (selectedRound !== detail.currentRoundId) {
        chooseRound(detail.currentRoundId);
        draw();
      }
    }
  }
  function showError(error: unknown) {
    shownError = true;
    status.textContent = error instanceof Error ? error.message : String(error);
  }
  function button(label: string, action: () => unknown) {
    const element = uiButton(label);
    element.addEventListener("click", () => {
      Promise.resolve().then(action).catch(showError);
    });
    return element;
  }
  host.addEventListener(
    "cod:dispose-view",
    () => {
      loading++;
      clearTimeout(diskTimer);
      documentView?.clearAnnotations();
      documentView?.dispose();
      clearGitMarks();
      filesTree.dispose();
      resizeReview.disconnect();
      reviewWidth.dispose();
      document.removeEventListener("cod:keymap-changed", updateShortcutTitles);
      updates.delete(host);
    },
    { once: true },
  );
  updates.set(host, update);
  update(initial);
  return host;
}
function region(label: string) {
  const el = document.createElement("div");
  el.setAttribute("role", "region");
  el.setAttribute("aria-label", label);
  return el;
}
function select(label: string) {
  const el = document.createElement("select");
  el.setAttribute("aria-label", label);
  return el;
}
