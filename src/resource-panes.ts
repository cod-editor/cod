import { textField, uiButton } from "./ui-kit";
import { imagePreviewPane } from "./ui/image-preview";
import { appearanceSettings } from "./ui/appearance";
import type { DiffPane, PreviewPane, WorkspaceState } from "./types";
import type { Invoke } from "./ui/contracts";
import type { MarkdownImage } from "./markdown-view";
export function previewPane(
  workspace: WorkspaceState,
  pane: PreviewPane,
  invoke: Invoke,
  buffer: () => string | undefined | null,
): HTMLElement {
  if (pane.format === "image") return imagePreviewPane(workspace, pane, invoke);
  const region = document.createElement("div");
  region.className = "pane-body markdown-preview";
  region.dataset.documentKey = pane.filePath;
  region.setAttribute("role", "region");
  region.setAttribute("aria-label", "Markdown preview");
  const frame = document.createElement("iframe");
  frame.title = "Markdown preview";
  frame.setAttribute("sandbox", "allow-scripts");
  frame.src = "cod-preview://preview/preview.html";
  const message = document.createElement("div");
  message.setAttribute("role", "status");
  region.append(frame, message);
  let ready = false;
  let generation = 0;
  let shown: string | undefined;
  let shownGeneration = 0;
  let imageRequestGeneration = 0;
  const events = new AbortController();
  // Only the current Preview frame may ask for image bytes for this document.
  window.addEventListener(
    "message",
    (event) => {
      const request = event.data;
      if (
        event.source !== frame.contentWindow ||
        request?.type !== "cod-preview-image" ||
        typeof request.reference !== "string" ||
        !shownGeneration ||
        request.generation !== shownGeneration ||
        imageRequestGeneration === shownGeneration
      )
        return;
      const generation = shownGeneration;
      imageRequestGeneration = generation;
      void invoke<MarkdownImage>(
        "file.image",
        {
          workspace: workspace.id,
          document: pane.filePath,
          path: request.reference,
        },
        { reportError: false },
      )
        .catch(() => undefined)
        .then((image) => {
          if (generation !== shownGeneration || events.signal.aborted) return;
          imageRequestGeneration = 0;
          frame.contentWindow?.postMessage(
            { type: "cod-preview-image-result", generation, image },
            "*",
          );
        });
    },
    { signal: events.signal },
  );
  function updateAppearance() {
    if (!ready) return;
    const settings = appearanceSettings();
    frame.contentWindow?.postMessage(
      {
        type: "cod-preview-appearance",
        size: settings["chat.fontSize"],
        maxWidth: settings["markdownPreview.limitContentWidth"]
          ? settings["markdownPreview.maxWidth"]
          : null,
      },
      "*",
    );
  }
  function refresh() {
    if (!ready) return;
    const request = ++generation;
    const content = buffer();
    if (content === null) {
      message.textContent = "Waiting for file contents…";
      return;
    }
    void (
      content !== undefined
        ? Promise.resolve({ content })
        : invoke<{ content: string }>("preview.read", {
            workspace: workspace.id,
            id: pane.id,
          })
    )
      .then((result) => {
        if (request !== generation) return;
        message.textContent = "";
        if (shown === result.content) return;
        shown = result.content;
        shownGeneration = request;
        frame.contentWindow?.postMessage(
          { type: "cod-preview", content: result.content, generation: request },
          "*",
        );
      })
      .catch((error) => {
        if (request === generation) message.textContent = String(error);
      });
  }
  region.addEventListener("cod:refresh-preview", refresh);
  document.addEventListener("cod:settings-changed", updateAppearance);
  region.addEventListener(
    "cod:dispose-view",
    () => {
      events.abort();
      document.removeEventListener("cod:settings-changed", updateAppearance);
    },
    { once: true },
  );
  frame.addEventListener("load", () => {
    ready = true;
    shown = undefined;
    shownGeneration = 0;
    updateAppearance();
    refresh();
  });
  return region;
}
export function diffPane(
  workspace: WorkspaceState,
  pane: DiffPane,
  invoke: Invoke,
): HTMLElement {
  const region = document.createElement("div");
  region.className = "pane-body repository-diff";
  region.setAttribute("role", "region");
  region.setAttribute("aria-label", "Repository diff");
  const title = document.createElement("div");
  title.textContent = pane.repoRoot;
  const mode = document.createElement("div");
  const form = document.createElement("form");
  const base = textField();
  base.setAttribute("aria-label", "Base");
  base.value = pane.base ?? "";
  base.placeholder = "Base";
  const head = textField();
  head.setAttribute("aria-label", "Head");
  head.value = pane.head ?? "";
  head.placeholder = "Head";
  const button = uiButton("Compare branches");
  button.type = "submit";
  form.append(base, head, button);
  const patch = document.createElement("pre");
  patch.textContent = "Loading diff";
  patch.addEventListener("copy", (event) => {
    const selection = window.getSelection();
    if (!selection?.rangeCount || selection.isCollapsed || !event.clipboardData)
      return;
    const range = selection.getRangeAt(0);
    if (!patch.contains(range.commonAncestorContainer)) return;
    event.clipboardData.setData("text/plain", range.toString());
    event.preventDefault();
  });
  let generation = 0;
  const load = (compare: boolean) => {
    const requestGeneration = ++generation;
    mode.textContent = compare
      ? "Direct two-tree comparison"
      : "Tracked working changes (staged and unstaged)";
    void invoke<{ patch: string; truncated: boolean }>(
      "git.diff",
      {
        workspace: workspace.id,
        repoRoot: pane.repoRoot,
        ...(compare ? { base: base.value, head: head.value } : {}),
      },
      { reportError: false },
    )
      .then((result) => {
        if (requestGeneration !== generation) return;
        renderPatch(
          patch,
          (result.patch || "No tracked changes") +
            (result.truncated ? "\nDiff truncated at configured limits." : ""),
        );
      })
      .catch((error) => {
        if (requestGeneration !== generation) return;
        patch.textContent = String(error);
      });
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    load(true);
  };
  region.append(title, mode, form, patch);
  load(pane.base !== undefined);
  return region;
}

function renderPatch(patch: HTMLElement, text: string) {
  const content = document.createDocumentFragment();
  let start = 0;
  for (const match of text.matchAll(/^[ +-][^\n]*/gm)) {
    const index = match.index!;
    const line = match[0];
    content.append(text.slice(start, index));
    const row = document.createElement("span");
    row.className = "repository-diff-row";
    const mark = document.createElement("span");
    mark.textContent = line[0];
    const source = document.createElement("span");
    source.textContent = line.slice(1);
    row.append(mark, source);
    content.append(row);
    start = index + line.length;
  }
  content.append(text.slice(start));
  patch.replaceChildren(content);
}
