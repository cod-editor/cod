import { libraryPicker } from "./browser-library";
import { actionRow, textField } from "../ui-kit";
import type { Invoke } from "./contracts";
import type { Bookmark } from "../browser/library";
import { actionButton, showActionError } from "./action-feedback";
export function browserBookmarks(
  invoke: Invoke,
  open: (url: string) => Promise<void>,
  restoreFocus: () => void,
) {
  const { input, refresh, selection, show } = libraryPicker(
    "bookmarks",
    open,
    restoreFocus,
    (query) =>
      invoke<Bookmark[]>(
        "browser.bookmarks",
        { query },
        { reportError: false },
      ),
    (entry, link) => {
      const row = document.createElement("section");
      row.className = "bookmark-row";
      link.classList.add("bookmark-link");
      link.title = entry.url;
      const edit = actionButton("Edit", async () => {
        const form = document.createElement("form");
        const title = textField(),
          url = textField();
        title.value = entry.title;
        title.setAttribute("aria-label", "Bookmark name");
        url.value = entry.url;
        url.setAttribute("aria-label", "Bookmark address");
        url.required = true;
        const save = document.createElement("button");
        save.textContent = "Save";
        const cancel = actionButton("Cancel", async () => {
          await refresh(entry.id);
          input.focus();
        });
        cancel.type = "button";
        form.append(title, url, save, cancel);
        form.onsubmit = async (event) => {
          event.preventDefault();
          save.disabled = true;
          try {
            await invoke(
              "browser.bookmark",
              { id: entry.id, title: title.value, url: url.value },
              { reportError: false },
            );
            await refresh(entry.id);
            input.focus();
          } catch (error) {
            showActionError(error, form);
          } finally {
            save.disabled = false;
          }
        };
        form.onkeydown = (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel.click();
          }
        };
        selection.select(undefined);
        row.replaceChildren(form);
        title.focus();
        title.select();
      });
      const remove = actionButton("Remove", async () => {
        await invoke(
          "browser.bookmark-delete",
          { id: entry.id },
          { reportError: false },
        );
        await refresh();
        input.focus();
      });
      const actions = actionRow(edit, remove);
      actions.classList.add("bookmark-actions");
      row.append(link, actions);
      return row;
    },
  );
  show();
}
