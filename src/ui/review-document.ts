import { documentFragment, type TextFragment } from "../markdown-document";
import { renderMarkdown, type LoadMarkdownImage } from "../markdown-view";
import type { Range as CommentRange } from "../reviews/snapshots";
import { menu } from "./controls";
import { iconButton } from "../ui-kit";
import {
  createReviewSource,
  reviewTextPoint,
  selectionAt,
} from "./review-source";

const draftHighlight = "cod-review-draft";
const noSelection = { message: "Select a text fragment first" };
const diagramSelection = {
  message: "Select diagram source in Source mode to comment on its code.",
};
type CapturedSelection =
  { range: CommentRange; message?: never } | { range?: never; message: string };

function renderedRanges(
  rendered: HTMLElement,
  fragment: TextFragment,
  quote: string,
) {
  const ranges: Range[] = [];
  for (const block of rendered.querySelectorAll<HTMLElement>(
    ":scope > .markdown-block",
  )) {
    const start = Number(block.dataset.textStart);
    const end = Number(block.dataset.textEnd);
    if (start >= fragment.end || end <= fragment.start) continue;
    // Diagrams and sanitizer rewrites do not necessarily share text coordinates.
    if (
      block.querySelector("[data-diagram]") ||
      block.textContent.length !== end - start
    )
      return [];
    const first = reviewTextPoint(
      block,
      Math.max(fragment.start, start) - start,
    );
    const last = reviewTextPoint(block, Math.min(fragment.end, end) - start);
    const range = document.createRange();
    range.setStart(first.node, first.offset);
    range.setEnd(last.node, last.offset);
    ranges.push(range);
  }
  // Keep each range in its own block so draft and saved annotations between
  // blocks are never painted or included in the selection.
  return ranges.map((range) => range.toString()).join("") === quote
    ? ranges
    : [];
}

export function reviewDocument(
  source: string,
  path: string,
  preview: boolean,
  initial: CommentRange | undefined,
  changed: (range: CommentRange) => void,
  comment: (range: CommentRange) => void,
  report: (message: string) => void,
  openLink: (href: string) => void,
  loadImage?: LoadMarkdownImage,
) {
  const element = document.createElement("div");
  element.className = "review-document";
  const sourceView = createReviewSource(source, path, comment);
  let commenting = false;
  let disposed = false;
  const rendered = document.createElement("article");
  rendered.className = "review-markdown";
  rendered.setAttribute("aria-label", "Review preview");
  rendered.setAttribute("role", "document");
  rendered.setAttribute("aria-readonly", "true");
  rendered.tabIndex = 0;
  // A read-only editing host supplies a real keyboard caret in formatted text.
  rendered.contentEditable = "true";
  rendered.spellcheck = false;
  rendered.addEventListener("beforeinput", (event) => {
    if (!(event.target as Element).closest("[data-review-annotation]"))
      event.preventDefault();
  });
  rendered.addEventListener("drop", (event) => event.preventDefault());
  rendered.addEventListener("paste", (event) => {
    if (!(event.target as Element).closest("[data-review-annotation]"))
      event.preventDefault();
  });
  rendered.addEventListener("click", (event) => {
    const link = (event.target as Element).closest<HTMLAnchorElement>(
      ".markdown-block a[href]",
    );
    if (!link) return;
    event.preventDefault();
    const selection = window.getSelection();
    if (
      event.detail &&
      selection?.rangeCount &&
      !selection.isCollapsed &&
      selection.getRangeAt(0).intersectsNode(link)
    )
      return;
    openLink(link.getAttribute("href") ?? "");
  });
  rendered.addEventListener("keydown", (event) => {
    if (
      event.key === "Enter" &&
      !event.defaultPrevented &&
      !event.isComposing &&
      !event.repeat &&
      event.target instanceof HTMLAnchorElement &&
      event.target.closest(".markdown-block")
    ) {
      event.preventDefault();
      event.target.click();
    }
  });
  const action = iconButton("review", "Comment on selection", () => {
    const range = captureInteraction();
    if (range && commenting) comment(range);
    action.hidden = true;
  });
  action.classList.add("compact", "review-selection-action");
  action.hidden = true;
  action.onpointerdown = (event) => event.preventDefault();
  element.append(sourceView.element, rendered, action);
  const anchored = new Map<HTMLElement, CommentRange>();
  // The immutable snapshot lets us retain a pending form's exact anchor quote.
  const contextAnchors = new WeakMap<HTMLElement, string>();
  let draft:
    | { context: HTMLElement; fragment?: TextFragment; wholeLine: boolean }
    | undefined;
  let marked: Range[] = [];
  function clearMark() {
    const registry = CSS.highlights;
    const highlight = registry?.get(draftHighlight);
    if (highlight) {
      for (const range of marked) highlight.delete(range);
      if (!highlight.size) registry.delete(draftHighlight);
    }
    marked = [];
  }

  function wholeLine(range: CommentRange, quote: string) {
    if (range.startLine !== range.endLine) return false;
    const line = sourceView.lineRange(range.startLine)?.fragment;
    return line ? quote === source.slice(line.start, line.end) : !quote;
  }

  function updateDraftMark() {
    clearMark();
    if (!draft) return;
    const { context, fragment } = draft;
    context.hidden = !preview && draft.wholeLine;
    if (!preview || fragment?.view !== "markdown" || !CSS.highlights) return;
    const quote = context.lastElementChild!.textContent;
    marked = renderedRanges(rendered, fragment, quote);
    if (!marked.length) return;
    const highlight = CSS.highlights.get(draftHighlight) ?? new Highlight();
    for (const range of marked) highlight.add(range);
    CSS.highlights.set(draftHighlight, highlight);
    context.hidden = true;
  }

  function clearDraftAnchor() {
    if (draft) draft.context.hidden = false;
    draft = undefined;
    clearMark();
  }

  function positionAnnotations() {
    const blocks = preview
      ? [...rendered.querySelectorAll<HTMLElement>(".markdown-block")]
      : [];
    for (const [node, range] of anchored) {
      node.contentEditable = "false";
      node.dataset.reviewAnnotation = "true";
      if (!preview) {
        sourceView.place(node, range.endLine);
        continue;
      }
      const block =
        blocks.find(
          (block) =>
            Number(block.dataset.startLine) <= range.endLine &&
            Number(block.dataset.endLine) >= range.endLine,
        ) ??
        blocks
          .filter((block) => Number(block.dataset.startLine) <= range.endLine)
          .at(-1);
      if (block) {
        let sibling: Element = block;
        while (
          sibling.nextElementSibling !== node &&
          sibling.nextElementSibling?.hasAttribute("data-review-annotation")
        )
          sibling = sibling.nextElementSibling;
        if (sibling.nextElementSibling !== node) sibling.after(node);
      } else if (rendered.lastElementChild !== node) rendered.append(node);
    }
  }

  let selected = initial;
  let renderedOnce = false;
  function remember(fragment: TextFragment) {
    const range = documentFragment(source, fragment);
    selected = { startLine: range.startLine, endLine: range.endLine, fragment };
    changed(selected);
    return selected;
  }
  function capture(allowCaret = false): CapturedSelection {
    if (!preview) {
      const range =
        sourceView.readSelection() ?? selected ?? sourceView.firstRange();
      if (range) {
        selected = range;
        changed(range);
      }
      return range ? { range } : noSelection;
    }
    const selection = window.getSelection();
    if (!selection?.rangeCount) return noSelection;
    const range = selection.getRangeAt(0);
    if (!rendered.contains(range.commonAncestorContainer)) return noSelection;
    if (!range.collapsed) return captureRendered(range);
    // A caret targets its passage only on Add comment, never on a view toggle.
    return allowCaret && document.activeElement === rendered
      ? capturePassage(range.startContainer)
      : noSelection;
  }
  function capturePassage(node: Node): CapturedSelection {
    const target = node instanceof Element ? node : node.parentElement;
    const block = target?.closest(
      "td, th, p, h1, h2, h3, h4, h5, h6, li, pre, .markdown-block",
    );
    if (!block || !rendered.contains(block)) return noSelection;
    const passage = document.createRange();
    passage.selectNodeContents(block);
    return captureRendered(passage);
  }
  function captureRendered(range: Range): CapturedSelection {
    const blockFor = (node: Node) =>
      (node instanceof Element
        ? node
        : node.parentElement
      )?.closest<HTMLElement>(".markdown-block");
    const endpoint = (node: Node, count: number, end: boolean) => {
      if (node === rendered) {
        const block = rendered.children[end ? count - 1 : count] as
          HTMLElement | undefined;
        return block
          ? {
              block,
              node: block as Node,
              count: end ? block.childNodes.length : 0,
            }
          : undefined;
      }
      const block = blockFor(node);
      return block ? { block, node, count } : undefined;
    };
    const start = endpoint(range.startContainer, range.startOffset, false);
    const end = endpoint(range.endContainer, range.endOffset, true);
    if (!start || !end) return noSelection;
    const first = start.block,
      last = end.block;
    if (
      first.querySelector("[data-diagram]") ||
      last.querySelector("[data-diagram]") ||
      range.cloneContents().querySelector("[data-diagram]")
    ) {
      return diagramSelection;
    }
    const offset = (block: HTMLElement, node: Node, count: number) => {
      const prefix = document.createRange();
      prefix.selectNodeContents(block);
      prefix.setEnd(node, count);
      return Number(block.dataset.textStart) + prefix.toString().length;
    };
    const from = offset(first, start.node, start.count);
    const to = offset(last, end.node, end.count);
    if (from >= to) return noSelection;
    return { range: remember({ view: "markdown", start: from, end: to }) };
  }
  function captureInteraction() {
    const selection = capture();
    if (selection === diagramSelection) report(diagramSelection.message);
    return selection.range;
  }
  function showSelectionAction() {
    action.hidden = true;
    const selection = window.getSelection();
    if (
      !preview ||
      !commenting ||
      !selection?.rangeCount ||
      selection.isCollapsed
    )
      return;
    const range = selection.getRangeAt(0);
    if (
      !rendered.contains(range.commonAncestorContainer) ||
      !captureInteraction()
    )
      return;
    const rect = range.getClientRects()[0];
    if (!rect) return;
    action.hidden = false;
    action.style.top = `${rect.top - element.getBoundingClientRect().top + (rect.height - action.offsetHeight) / 2}px`;
  }
  rendered.addEventListener("pointerdown", () => {
    action.hidden = true;
  });
  for (const target of [sourceView.editor, rendered]) {
    const fromAnnotation = (event: Event) =>
      event.target instanceof Element &&
      !!event.target.closest("[data-review-annotation]");
    target.addEventListener("keyup", (event) => {
      if (fromAnnotation(event)) return;
      if (preview) showSelectionAction();
      else captureInteraction();
    });
    target.addEventListener("mouseup", (event) => {
      if (fromAnnotation(event) || event.button !== 0) return;
      if (preview) showSelectionAction();
      else captureInteraction();
    });
    target.addEventListener("contextmenu", (event) => {
      if (fromAnnotation(event)) return;
      event.preventDefault();
      if (!(event.target instanceof Element)) return;
      let range: CommentRange | undefined;
      if (selectionAt(event, target)) range = captureInteraction();
      else if (!preview) {
        const row = event.target.closest<HTMLElement>("[data-source-line]");
        if (row) range = sourceView.lineRange(Number(row.dataset.sourceLine));
      } else {
        const selection = capturePassage(event.target);
        if (selection === diagramSelection) report(diagramSelection.message);
        range = selection.range;
      }
      if (range)
        menu({ x: event.clientX, y: event.clientY }, [
          {
            label: "Add comment",
            command: "review.addComment",
            surface: "review",
            disabled: !commenting,
            run: () => comment(range),
          },
        ]);
    });
  }
  function show() {
    action.hidden = true;
    sourceView.element.hidden = preview;
    rendered.hidden = !preview;
    if (preview && !renderedOnce) {
      renderedOnce = true;
      const rendering = renderMarkdown(
        rendered,
        source,
        () => !disposed,
        loadImage,
      );
      for (const link of rendered.querySelectorAll<HTMLAnchorElement>(
        ".markdown-block a[href]",
      ))
        link.tabIndex = 0;
      void rendering
        .then(() => {
          if (disposed) return;
          positionAnnotations();
          updateDraftMark();
        })
        .catch((error) => report(String(error)));
    }
  }
  function focus(range = selected) {
    if (preview) rendered.focus({ preventScroll: true });
    else sourceView.focus(range);
  }
  show();
  return {
    element,
    wholeLine,
    dispose() {
      disposed = true;
      sourceView.dispose();
    },
    capture: () => capture(true),
    focus,
    setCommenting(enabled: boolean) {
      commenting = enabled;
      if (!enabled) action.hidden = true;
      sourceView.setCommenting(enabled);
    },
    clearDraftAnchor,
    clearAnnotations(retain?: HTMLElement) {
      clearDraftAnchor();
      for (const node of anchored.keys()) {
        if (node !== retain) node.remove();
      }
      anchored.clear();
    },
    place(node: HTMLElement, range: CommentRange) {
      const label =
        range.startLine === range.endLine
          ? `Line ${range.startLine}`
          : `Lines ${range.startLine}-${range.endLine}`;
      if (node.classList.contains("review-comment-editor")) {
        action.hidden = true;
        let context = node.querySelector<HTMLElement>(".review-anchor-context");
        if (!context) {
          context = document.createElement("div");
          context.className = "review-anchor-context";
          const quote = document.createElement("blockquote");
          quote.id = `review-comment-quote-${crypto.randomUUID()}`;
          context.append(document.createElement("span"), quote);
          node.querySelector(".review-comment-heading")?.after(context);
          node
            .querySelector("textarea")
            ?.setAttribute("aria-describedby", quote.id);
        }
        const anchor = `${range.startLine}:${range.endLine}:${range.fragment?.view}:${range.fragment?.start}:${range.fragment?.end}`;
        if (contextAnchors.get(node) !== anchor) {
          context.firstElementChild!.textContent = label;
          context.lastElementChild!.textContent = range.fragment
            ? documentFragment(source, range.fragment).quote
            : source
                .split("\n")
                .slice(range.startLine - 1, range.endLine)
                .join("\n");
          contextAnchors.set(node, anchor);
        }
        draft = {
          context,
          fragment: range.fragment,
          wholeLine: wholeLine(
            range,
            context.lastElementChild!.textContent ?? "",
          ),
        };
        updateDraftMark();
      } else node.setAttribute("aria-description", label);
      anchored.set(node, range);
      positionAnnotations();
    },
    toggle() {
      captureInteraction();
      preview = !preview;
      show();
      positionAnnotations();
      updateDraftMark();
      focus();
      return preview;
    },
  };
}
