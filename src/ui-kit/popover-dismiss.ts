type OutsideClick = (path: EventTarget[]) => void;
const dismissers = new Set<OutsideClick>();

// Native browser contents live outside the shell's DOM event tree.
export function dismissPopoversOutside(path: EventTarget[] = []): void {
  for (const dismiss of dismissers) dismiss(path);
}

function dismissFromEvent(event: MouseEvent): void {
  dismissPopoversOutside(event.composedPath());
}

export function dismissOnOutsideClick<T>(
  current: () => T | undefined,
  boundaries: (popup: T) => Array<Element | null | undefined>,
  dismiss: () => void,
  signal: AbortSignal,
): void {
  if (signal.aborted) return;
  if (!dismissers.size) {
    document.addEventListener("click", dismissFromEvent, true);
    document.addEventListener("contextmenu", dismissFromEvent, true);
  }
  const listener: OutsideClick = (path) => {
    const popup = current();
    if (
      !popup ||
      boundaries(popup).some((element) => element && path.includes(element))
    )
      return;
    // Let the outside target receive the click before closing can render it
    // again. Keep a popup opened by this same click out of the dismissal.
    setTimeout(() => {
      if (!signal.aborted && current() === popup) dismiss();
    }, 0);
  };
  dismissers.add(listener);
  signal.addEventListener(
    "abort",
    () => {
      dismissers.delete(listener);
      if (!dismissers.size) {
        document.removeEventListener("click", dismissFromEvent, true);
        document.removeEventListener("contextmenu", dismissFromEvent, true);
      }
    },
    { once: true },
  );
}

// Dialogs with an explicit light-dismiss backdrop retain their native modal
// focus and inertness. Confirmation dialogs do not opt into this behavior.
export function dismissOnBackdrop(
  dialog: HTMLDialogElement,
  dismiss: () => void,
): void {
  dialog.addEventListener("click", (event) => {
    if (event.target !== dialog) return;
    const bounds = dialog.getBoundingClientRect();
    if (
      event.clientX < bounds.left ||
      event.clientX > bounds.right ||
      event.clientY < bounds.top ||
      event.clientY > bounds.bottom
    )
      dismiss();
  });
}
