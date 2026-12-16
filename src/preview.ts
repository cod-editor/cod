import { renderMarkdown, type MarkdownImage } from "./markdown-view";
import { settingsSchema } from "./settings";
let revision = 0;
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
  const main = document.querySelector("main")!;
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
  ).catch((error) => {
    if (generation === revision) main.textContent = String(error);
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
