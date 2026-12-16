import { actionRow, dialogSurface, iconButton, textField } from "../ui-kit";
import type { Invoke } from "./contracts";
import { actionButton, showActionError } from "./action-feedback";
import { createSearchList } from "./search-list";
import { menu } from "./controls";
export function libraryPicker<
  T extends { title: string; url: string; id?: string },
>(
  kind: "history" | "bookmarks",
  open: (url: string) => Promise<void>,
  restoreFocus: () => void,
  load: (query: string) => Promise<T[]>,
  render: (entry: T, link: HTMLButtonElement) => HTMLElement,
) {
  const dialog = dialogSurface(
    kind === "history" ? "Browsing history" : "Bookmarks",
  );
  dialog.className = "picker browser-library";
  const input = textField();
  input.placeholder = "Search " + kind;
  input.setAttribute("aria-label", input.placeholder);
  const list = document.createElement("div");
  if (kind === "history") {
    input.classList.add("browser-history-query");
    list.className = "command-list";
  }
  let actions: HTMLButtonElement[] = [];
  const selection = createSearchList(input, list, {
    selector: "[data-library-key]:not(:disabled)",
    onSelect(row) {
      for (const action of actions) action.tabIndex = -1;
      actions = [
        ...(row?.parentElement?.querySelectorAll<HTMLButtonElement>(
          "button:not([data-library-key])",
        ) ?? []),
      ];
      for (const action of actions) action.tabIndex = 0;
    },
  });
  let revision = 0;
  async function refresh(preferred?: string) {
    const request = ++revision;
    dialog.querySelector(".action-error")?.remove();
    try {
      const entries = await load(input.value);
      if (request !== revision || !dialog.open) return;
      const previous = selection.selected();
      const key = preferred ?? previous?.dataset.libraryKey;
      const index = previous
        ? [...list.children].indexOf(previous.parentElement!)
        : 0;
      list.replaceChildren();
      const links = entries.map((entry) => {
        const link = actionButton(entry.title, async () => {
          await open(entry.url);
          dialog.close();
        });
        link.dataset.libraryKey = entry.id ?? entry.url;
        link.setAttribute("aria-label", entry.title);
        const title = document.createElement("span");
        title.textContent = entry.title;
        const detail = document.createElement("small");
        detail.textContent = entry.url;
        detail.id = "library-address-" + crypto.randomUUID();
        link.setAttribute("aria-describedby", detail.id);
        link.replaceChildren(title, detail);
        const row = render(entry, link);
        for (const button of row.querySelectorAll("button"))
          button.tabIndex = -1;
        list.append(row);
        return link;
      });
      if (!entries.length) {
        const empty = document.createElement("p");
        empty.textContent =
          kind === "history" ? "No history matches" : "No bookmarks";
        list.append(empty);
      }
      selection.update(
        links.find((link) => link.dataset.libraryKey === key) ??
          links[Math.min(index, links.length - 1)],
      );
    } catch (error) {
      if (request === revision && dialog.open) showActionError(error, dialog);
    }
  }
  input.oninput = () => {
    // Neither pointer nor Enter can activate the old query while the new one loads.
    list.replaceChildren();
    selection.update();
    void refresh();
  };
  function close() {
    dialog.close();
    restoreFocus();
  }
  dialog.oncancel = (event) => {
    event.preventDefault();
    close();
  };
  dialog.onclose = () => {
    revision++;
    dialog.remove();
  };
  function show(...buttons: HTMLButtonElement[]) {
    dialog.append(
      input,
      list,
      ...buttons,
      actionRow(actionButton("Done", async () => close())),
    );
    document.body.append(dialog);
    dialog.showModal();
    input.focus();
    void refresh();
  }
  return { dialog, input, selection, refresh, show };
}
export function browserHistory(
  invoke: Invoke,
  open: (url: string) => Promise<void>,
  restoreFocus: () => void,
) {
  const { dialog, input, selection, refresh, show } = libraryPicker(
    "history",
    open,
    restoreFocus,
    (query) =>
      invoke<Array<{ url: string; title: string; visitedAt: number }>>(
        "browser.history",
        { query, limit: 100 },
        { reportError: false },
      ),
    (entry, button) => {
      const row = document.createElement("div");
      row.className = "ui-picker-row browser-history-row";
      button.classList.add("browser-history-link", "ui-picker-row-main");
      button.title = new Date(entry.visitedAt).toLocaleString();
      const showActions = (anchor: HTMLElement | { x: number; y: number }) => {
        if (!button.isConnected) return;
        selection.select(button);
        menu(anchor, [
          {
            label: "Remove from history",
            run: () => {
              input.focus({ preventScroll: true });
              void remove(entry.url).catch((error) =>
                showActionError(error, dialog),
              );
            },
          },
        ]);
      };
      const more = iconButton("more", `Actions for ${entry.title}`, () =>
        showActions(more),
      );
      more.classList.add("embedded", "browser-history-actions");
      more.setAttribute("aria-haspopup", "dialog");
      more.tabIndex = -1;
      row.oncontextmenu = (event) => {
        event.preventDefault();
        showActions({ x: event.clientX, y: event.clientY });
      };
      row.append(button, more);

      return row;
    },
  );
  async function remove(url?: string) {
    await invoke(
      url ? "browser.history-delete" : "browser.history-clear",
      url ? { url } : {},
      { reportError: false },
    );
    await refresh();
  }
  input.addEventListener("keydown", (event) => {
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.getModifierState("AltGraph") ||
      event.ctrlKey ||
      event.metaKey ||
      event.altKey ||
      (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10"))
    )
      return;
    event.preventDefault();
    if (!event.repeat)
      selection
        .selected()
        ?.parentElement?.querySelector<HTMLButtonElement>(
          ".browser-history-actions",
        )
        ?.click();
  });
  show(actionButton("Clear history", () => remove()));
}
