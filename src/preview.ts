import { textSearch } from "./text-find";
import { renderMarkdown, type MarkdownImage } from "./markdown-view";
import { settingsSchema } from "./settings";
let revision = 0;
const main = document.querySelector("main")!;
let find: { query: string; request: number; index: number } | undefined;

function showMatch(forward = true, next = false) {
  CSS.highlights.delete("cod-find-match");
  if (!find) return;
  const search = textSearch(find.query);
  search.collectContent(main);
  find.index = search.index(find.index, forward, next);
  const match = search.matches[find.index];
  if (match?.node) {
    const range = document.createRange();
    range.setStart(match.node, match.start);
    range.setEnd(match.node, match.end);
    CSS.highlights.set("cod-find-match", new Highlight(range));
    match.node.parentElement?.scrollIntoView({
      block: "center",
      inline: "nearest",
    });
  }
  parent.postMessage(
    {
      type: "cod-preview-find-result",
      request: find.request,
      current: find.index + 1,
      total: search.matches.length,
    },
    "*",
  );
}

let imageRequest:
  | {
      generation: number;
      resolve: (image?: MarkdownImage) => void;
    }
  | undefined;
let linkReturn: { element: HTMLElement; range?: Range } | undefined;
function rememberFocus(element = document.activeElement as HTMLElement) {
  const selection = window.getSelection();
  linkReturn = {
    element,
    range: selection?.rangeCount
      ? selection.getRangeAt(0).cloneRange()
      : undefined,
  };
}
// The parent can return focus after a modal without discarding the inner target.
document.addEventListener("focusout", (event) => {
  if (event.target instanceof HTMLElement) rememberFocus(event.target);
});
window.addEventListener("message", (event) => {
  if (event.source !== parent) return;
  if (event.data?.type === "cod-preview-find") {
    const { query, request, forward, next } = event.data;
    find = query ? { query, request, index: find?.index ?? 0 } : undefined;
    showMatch(forward, next);
    return;
  }
  if (event.data?.type === "cod-preview-image-result") {
    if (imageRequest && event.data.generation === imageRequest.generation) {
      const { resolve } = imageRequest;
      imageRequest = undefined;
      resolve(event.data.image);
    }
    return;
  }
  if (event.data?.type === "cod-preview-appearance") {
    const { size, maxWidth } = event.data;
    const { min, max } = settingsSchema["chat.fontSize"];
    if (typeof size === "number" && size >= min && size <= max)
      document.body.style.fontSize = `${size}px`;
    const width = settingsSchema["markdownPreview.maxWidth"];
    if (
      maxWidth === null ||
      (typeof maxWidth === "number" &&
        maxWidth >= width.min &&
        maxWidth <= width.max)
    )
      document.querySelector("main")!.style.maxWidth =
        maxWidth === null ? "none" : `${maxWidth}px`;
    return;
  }
  if (event.data?.type === "cod-preview-link-restore") {
    const origin = linkReturn;
    linkReturn = undefined;
    if (origin?.element.isConnected)
      origin.element.focus({ preventScroll: true });
    if (
      origin?.range?.startContainer.isConnected &&
      origin.range.endContainer.isConnected
    ) {
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(origin.range);
    }
    return;
  }
  if (
    event.data?.type !== "cod-preview" ||
    typeof event.data.content !== "string"
  )
    return;
  imageRequest?.resolve();
  imageRequest = undefined;
  const generation = ++revision;
  const requestGeneration = event.data.generation;
  void renderMarkdown(
    main,
    event.data.content,
    () => generation === revision,
    (reference) =>
      new Promise<MarkdownImage | undefined>((resolve) => {
        imageRequest = { generation: requestGeneration, resolve };
        parent.postMessage(
          {
            type: "cod-preview-image",
            generation: requestGeneration,
            reference,
          },
          "*",
        );
      }),
  )
    .catch((error) => {
      if (generation === revision) main.textContent = String(error);
    })
    .then(() => {
      if (generation === revision && find) showMatch();
    });
});
document.addEventListener("click", (event) => {
  const link = (event.target as Element).closest("a");
  if (!link) return;
  event.preventDefault();
  parent.postMessage(
    { type: "cod-preview-link", href: link.getAttribute("href") ?? "" },
    "*",
  );
});

document.addEventListener("contextmenu", (event) => {
  const link = (event.target as Element).closest("a");
  const href = link?.getAttribute("href") ?? "";
  if (!/^https?:\/\//i.test(href)) return;
  event.preventDefault();
  rememberFocus();
  parent.postMessage(
    { type: "cod-preview-link-menu", href, x: event.clientX, y: event.clientY },
    "*",
  );
});

document.addEventListener("keydown", (event) => {
  // The host resolves the user's current Find binding. Ordinary typing stays here.
  const {
    key,
    code,
    ctrlKey,
    metaKey,
    altKey,
    shiftKey,
    repeat,
    isComposing,
    keyCode,
  } = event;
  if (
    !isComposing &&
    keyCode !== 229 &&
    !event.getModifierState("AltGraph") &&
    (ctrlKey ||
      metaKey ||
      altKey ||
      (shiftKey && key === "Escape") ||
      /^F\d+$/.test(key))
  ) {
    parent.postMessage(
      {
        type: "cod-preview-shortcut",
        input: { key, code, ctrlKey, metaKey, altKey, shiftKey, repeat },
      },
      "*",
    );
  }

  if (!(event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)))
    return;
  const link = document.activeElement?.closest("a");
  if (!link || !/^https?:\/\//i.test(link.getAttribute("href") ?? "")) return;
  event.preventDefault();
  const rect = link.getBoundingClientRect();
  link.dispatchEvent(
    new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: rect.x,
      clientY: rect.bottom,
    }),
  );
});
