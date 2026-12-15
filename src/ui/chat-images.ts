import type { ImageAttachment } from "../providers/types";
import { dialogSurface, iconButton, uiButton } from "../ui-kit";

export type AttachmentData = (attachment: ImageAttachment) => Promise<string>;

const pendingImages = new WeakMap<HTMLImageElement, () => Promise<void>>();
const visibleImages = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting || !target.isConnected) visibleImages.unobserve(target);
    if (isIntersecting)
      void loadImage(target as HTMLImageElement).catch(() => {});
  }
});

function loadImage(image: HTMLImageElement): Promise<void> {
  return pendingImages.get(image)?.() ?? Promise.resolve();
}

export function chatAttachmentImage(
  attachment: ImageAttachment,
  read?: AttachmentData,
) {
  const image = document.createElement("img");
  const assign = (data: string) => {
    image.src = `data:${attachment.mimeType};base64,${data}`;
  };
  if (attachment.data) assign(attachment.data);
  else if (attachment.read && read) {
    let loading: Promise<void> | undefined;
    pendingImages.set(image, () => {
      return (loading ??= read(attachment).then(
        (data) => {
          // A single tile grows after the transcript has restored its scroll.
          const transcript = image
            .closest('.chat-image-gallery[data-count="1"]')
            ?.closest<HTMLElement>(".transcript");
          if (transcript) {
            const top = transcript.scrollTop;
            if (transcript.scrollHeight - transcript.clientHeight - top < 1)
              image.addEventListener(
                "load",
                () => {
                  if (image.isConnected && transcript.scrollTop >= top)
                    transcript.scrollTop = transcript.scrollHeight;
                },
                { once: true },
              );
          }
          assign(data);
          pendingImages.delete(image);
        },
        () => {
          loading = undefined;
          throw new Error("Image unavailable");
        },
      ));
    });
    requestAnimationFrame(() => {
      if (image.isConnected && pendingImages.has(image))
        visibleImages.observe(image);
    });
  }
  image.alt = attachment.name || "Attached image";
  return image;
}

let hidePreview: (() => void) | undefined;

function showReferencePreview(
  anchor: HTMLButtonElement,
  image: HTMLImageElement,
) {
  hidePreview?.();
  const preview = image.cloneNode() as HTMLImageElement;
  preview.className = "chat-image-reference-preview";
  preview.alt = "";
  preview.setAttribute("aria-hidden", "true");
  const lifecycle = new AbortController();
  const { signal } = lifecycle;
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting) close();
  });
  const close = () => {
    lifecycle.abort();
    observer.disconnect();
    preview.remove();
    if (hidePreview === close) hidePreview = undefined;
  };
  const display = () => {
    if (!anchor.isConnected || !anchor.getClientRects().length) return close();
    if (!preview.naturalWidth || !preview.naturalHeight) return;
    const edge = 8;
    const scale = Math.min(
      210 / preview.naturalWidth,
      126 / preview.naturalHeight,
      1,
    );
    const width = Math.round(preview.naturalWidth * scale);
    const height = Math.round(preview.naturalHeight * scale);
    const box = anchor.getBoundingClientRect();
    const top = box.top - height - edge;
    Object.assign(preview.style, {
      width: width + "px",
      height: height + "px",
      left:
        Math.max(edge, Math.min(box.left, innerWidth - width - edge)) + "px",
      top:
        Math.max(
          edge,
          Math.min(
            top >= edge ? top : box.bottom + edge,
            innerHeight - height - edge,
          ),
        ) + "px",
    });
    document.body.append(preview);
  };

  hidePreview = close;
  observer.observe(anchor);
  window.addEventListener("scroll", close, { signal, capture: true });
  window.addEventListener("resize", close, { signal });
  anchor.addEventListener("blur", close, { signal });
  anchor.addEventListener(
    "pointerleave",
    () => {
      if (document.activeElement !== anchor) close();
    },
    { signal },
  );
  void loadImage(image).then(() => {
    if (signal.aborted) return;
    if (preview.src !== image.src) preview.src = image.src;
    if (preview.complete && !preview.naturalWidth) close();
    else if (preview.complete) display();
    else {
      preview.addEventListener("load", display, { signal, once: true });
      preview.addEventListener("error", close, { signal, once: true });
    }
  }, close);
}

export function showChatImageViewer(
  sources: readonly HTMLImageElement[],
  initial: number,
  trigger: HTMLElement,
) {
  hidePreview?.();
  const dialog = dialogSurface("Image viewer");
  dialog.className = "image-viewer";
  dialog.classList.toggle("album", sources.length > 1);
  const image = document.createElement("img");
  const bar = document.createElement("div");
  bar.className = "image-viewer-controls";
  bar.hidden = sources.length === 1;
  const counter = document.createElement("span");
  counter.setAttribute("aria-live", "polite");
  let selected = initial;
  const restore = () => {
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  const close = () => {
    dialog.close();
    restore();
  };
  const closeButton = iconButton("close", "Close image", close);
  closeButton.classList.add("image-viewer-close");
  const previous = iconButton("back", "Previous image", () => step(-1));
  const next = iconButton("forward", "Next image", () => step(1));
  bar.append(previous, counter, next);
  dialog.append(image, bar, closeButton);
  const render = () => {
    const current = sources[selected];
    image.removeAttribute("src");
    image.alt = current.alt;
    void loadImage(current).then(
      () => {
        if (sources[selected] === current && dialog.open)
          image.src = current.src;
      },
      () => {
        if (sources[selected] === current && dialog.open)
          image.alt = "Image unavailable";
      },
    );
    counter.textContent = `${selected + 1} / ${sources.length}`;
    previous.disabled = selected === 0;
    next.disabled = selected === sources.length - 1;
  };
  const step = (direction: number) => {
    const index = selected + direction;
    if (index < 0 || index >= sources.length) return;
    const active = document.activeElement;
    selected = index;
    render();
    if (
      (active === previous && previous.disabled) ||
      (active === next && next.disabled)
    )
      closeButton.focus();
  };
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    close();
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  });
  dialog.onclose = () => {
    const restoreFocus =
      dialog.contains(document.activeElement) ||
      document.activeElement === document.body;
    dialog.remove();
    if (restoreFocus) restore();
  };
  render();
  document.body.append(dialog);
  dialog.showModal();
  closeButton.focus();
}

export class ChatImageGallery {
  readonly element = document.createElement("div");
  private readonly images: HTMLImageElement[];
  private readonly indexes = new Map<number, number>();

  constructor(
    private readonly attachments: readonly ImageAttachment[],
    readonly key: string,
    read?: AttachmentData,
  ) {
    const { element } = this;
    element.className = "chat-image-gallery";
    element.dataset.count = String(attachments.length);
    element.dataset.focusKey = key;
    this.images = attachments.map((attachment) =>
      chatAttachmentImage(attachment, read),
    );
    this.images.forEach((image, index) => {
      const number = attachments[index].reference ?? index + 1;
      this.indexes.set(number, index);
      const tile = uiButton("", "quiet");
      tile.classList.add("chat-image-tile");
      tile.setAttribute("aria-label", `View image ${number}: ${image.alt}`);
      tile.setAttribute("aria-haspopup", "dialog");
      const badge = document.createElement("span");
      badge.className = "chat-image-number";
      badge.textContent = String(number);
      tile.append(image, badge);
      tile.onclick = () => showChatImageViewer(this.images, index, tile);
      element.append(tile);
    });
  }

  matches(images: readonly ImageAttachment[]) {
    return (
      images.length === this.attachments.length &&
      images.every((image, index) => {
        const original = this.attachments[index];
        return (
          image === original ||
          (image.reference === original.reference &&
            image.name === original.name &&
            image.mimeType === original.mimeType &&
            // Resume can keep the image token but change its owning message.
            image.read?.token === original.read?.token &&
            image.read?.message === original.read?.message &&
            image.data === original.data)
        );
      })
    );
  }

  linkReferences(caption: HTMLElement) {
    // Work on sanitized Markdown text, preserving existing link and code semantics.
    const walker = document.createTreeWalker(caption, NodeFilter.SHOW_TEXT, {
      acceptNode: (text) =>
        text.parentElement?.closest("a, button, code, pre")
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const chunks: Text[] = [];
    while (walker.nextNode()) chunks.push(walker.currentNode as Text);
    for (const chunk of chunks) {
      const content = chunk.data;
      const linked = document.createDocumentFragment();
      let offset = 0;
      for (const marker of content.matchAll(/\[image ([1-9]\d*)\]/gi)) {
        const index = this.indexes.get(Number(marker[1]));
        if (index === undefined) continue;
        linked.append(content.slice(offset, marker.index));
        const link = uiButton(marker[0], "quiet");
        link.classList.add("chat-image-reference");
        link.setAttribute("aria-haspopup", "dialog");
        link.onclick = () => showChatImageViewer(this.images, index, link);
        link.onpointerenter = link.onfocus = () =>
          showReferencePreview(link, this.images[index]);
        linked.append(link);
        offset = marker.index + marker[0].length;
      }
      if (!offset) continue;
      linked.append(content.slice(offset));
      chunk.replaceWith(linked);
    }
  }
}
