import type { WorkspaceState } from "../types";
import type { Invoke } from "./contracts";

/** Viewport clamping never changes the preferred width. */
export function createNavigationHandle(
  host: HTMLElement,
  label: string,
  range: () => readonly [minimum: number, maximum: number],
  beginResize: () => ((width: number) => void) | undefined,
) {
  let preferred = 210;
  let dragging = false;
  const handle = document.createElement("div");
  function paint(width: number) {
    const [minimum, maximum] = range();
    const actual = Math.max(minimum, Math.min(maximum, width));
    host.style.width = `${actual}px`;
    handle.setAttribute("aria-valuenow", String(actual));
    handle.setAttribute("aria-valuemin", String(minimum));
    handle.setAttribute("aria-valuemax", String(maximum));
    return actual;
  }
  function apply(width = preferred) {
    preferred = width;
    handle.hidden = host.hidden;
    if (!dragging) paint(preferred);
  }
  host.classList.add("resizable-navigation");
  handle.className = "navigation-handle";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-label", label);
  handle.setAttribute("aria-controls", host.id);
  handle.setAttribute("aria-orientation", "vertical");
  handle.title = label;
  handle.tabIndex = 0;
  host.after(handle);
  handle.onpointerdown = (event) => {
    if (event.button !== 0) return;
    const commit = beginResize();
    if (!commit) return;
    event.preventDefault();
    handle.focus({ preventScroll: true });
    handle.setPointerCapture(event.pointerId);
    const startX = event.clientX;
    const startWidth = host.getBoundingClientRect().width;
    dragging = true;
    let width = startWidth;
    handle.onpointermove = (move) => {
      width = paint(startWidth + move.clientX - startX);
    };
    const finish = (persist: boolean) => {
      dragging = false;
      handle.onpointermove = null;
      handle.onpointerup = null;
      handle.onpointercancel = null;
      if (persist) commit(width);
      else apply();
    };
    handle.onpointerup = () => finish(true);
    handle.onpointercancel = () => finish(false);
  };
  handle.onkeydown = (event) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const commit = beginResize();
    if (!commit) return;
    event.preventDefault();
    const [minimum, maximum] = range();
    const current = host.getBoundingClientRect().width;
    const width =
      event.key === "Home"
        ? minimum
        : event.key === "End"
          ? maximum
          : current + (event.key === "ArrowLeft" ? -16 : 16);
    commit(paint(width));
  };
  return { apply, handle, dispose: () => handle.remove() };
}

export function createNavigationWidths(invoke: Invoke) {
  let workspace: WorkspaceState | undefined;
  const events = new AbortController();
  const host = document.querySelector<HTMLElement>("#project-panel")!;
  const resize = createNavigationHandle(
    host,
    "Resize files",
    () => [160, Math.max(160, Math.min(800, Math.floor(innerWidth * 0.4)))],
    () => {
      const id = workspace?.id;
      if (id) return (width) => void save(width, id);
    },
  );
  function apply(next: WorkspaceState | undefined) {
    workspace = next;
    resize.apply(next?.settings?.filesWidth ?? 210);
  }
  async function save(width: number, workspaceId: string) {
    resize.handle.setAttribute("aria-busy", "true");
    try {
      await invoke("workspace.settings", {
        id: workspaceId,
        settings: { filesWidth: Math.round(width) },
      });
    } catch {
      apply(workspace);
    } finally {
      resize.handle.removeAttribute("aria-busy");
    }
  }
  window.addEventListener("resize", () => apply(workspace), {
    signal: events.signal,
  });
  return {
    apply,
    dispose() {
      events.abort();
      resize.dispose();
    },
  };
}
