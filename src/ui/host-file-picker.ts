import type { ChooserDirectory } from "../types";
import {
  dialogRegions,
  dialogSurface,
  icon,
  textField,
  toolbar,
  uiButton,
} from "../ui-kit";
import type { Invoke } from "./contracts";
import { confirmAction, inputDialog } from "./dialogs";
import { formField } from "./form-field";
import { createSearchList } from "./search-list";

type Choice = { path: string; expectedContent?: string };

export function chooseHostPath(
  invoke: Invoke,
  workspace: string,
  paneId?: string,
): Promise<Choice | null> {
  const title = paneId ? "Save file" : "Add folder to workspace";
  const dialog = dialogSurface(title);
  dialog.classList.add("host-file-picker");
  const { body, actions } = dialogRegions(dialog, title);
  const name = textField(),
    folder = textField();
  const up = uiButton("Up"),
    home = uiButton("Home"),
    create = uiButton("New folder");
  const list = document.createElement("div");
  list.className = "command-list";
  const selection = createSearchList(folder, list);
  const error = document.createElement("div");
  error.className = "dialog-error";
  error.setAttribute("role", "alert");
  const cancel = uiButton("Cancel", "quiet"),
    accept = uiButton(paneId ? "Save" : "Add folder", "primary");
  if (paneId) body.append(formField("File name", name));
  body.append(
    formField("Folder", folder),
    toolbar(up, home, create),
    list,
    error,
  );
  actions.append(cancel, accept);
  let current: ChooserDirectory | undefined,
    choice: Choice | null = null;
  let busy = false;
  function update() {
    up.disabled = busy || !current || current.parent === current.path;
    home.disabled = folder.readOnly = name.readOnly = busy;
    create.disabled = busy || !current || current.path !== folder.value;
    accept.disabled = busy || !folder.value || (!!paneId && !name.value);
    list.inert = busy;
  }
  async function run(action: () => Promise<void>) {
    if (busy) return;
    busy = true;
    update();
    error.textContent = "";
    try {
      await action();
    } catch (cause) {
      error.textContent =
        cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = false;
      update();
    }
  }
  async function browse(path?: string, newFolder?: string) {
    const result = await invoke<ChooserDirectory>(
      "file.browse",
      { workspace, paneId, path, newFolder },
      { reportError: false },
    );
    if (!dialog.open) return;
    current = result;
    folder.value = result.path;
    if (path === undefined && result.name) name.value = result.name;
    list.replaceChildren();
    for (const entry of result.entries) {
      const row = uiButton(
        entry.name,
        "quiet",
        icon(entry.directory ? "folder" : "file"),
      );
      row.title = entry.name;
      row.onclick = () => {
        if (entry.directory)
          navigate(result.path.replace(/\/$/, "") + "/" + entry.name);
        else {
          name.value = entry.name;
          name.select();
          update();
        }
      };
      list.append(row);
    }
    if (!result.entries.length)
      list.textContent = paneId ? "Empty folder" : "No subfolders";
    selection.update();
    selection.select(undefined);
    list.scrollTop = 0;
  }
  function navigate(path?: string) {
    void run(async () => {
      await browse(path);
      if (!dialog.open) return;
      const field = paneId && !path ? name : folder;
      field.focus();
      field.select();
    });
  }
  up.onclick = () => navigate(current!.parent);
  home.onclick = () => navigate("~");
  create.onclick = () =>
    inputDialog({
      title: "New folder",
      label: "Folder name",
      submitLabel: "Create",
      submit: (value) => browse(folder.value, value),
      completed: () => {
        update();
        (paneId ? name : folder).select();
      },
    });
  folder.oninput = () => {
    current = undefined;
    selection.select(undefined);
    list.textContent = "Press Enter to open this folder.";
    update();
  };
  name.oninput = update;
  folder.addEventListener("keydown", (event) => {
    if (
      event.key !== "Enter" ||
      event.isComposing ||
      event.repeat ||
      selection.selected()
    )
      return;
    if (folder.value !== current?.path) navigate(folder.value);
    else accept.click();
  });
  name.onkeydown = (event) => {
    if (event.key === "Enter" && !event.isComposing && !event.repeat)
      accept.click();
  };
  cancel.onclick = () => dialog.close();
  accept.onclick = () =>
    void run(async () => {
      if (current?.path !== folder.value) await browse(folder.value);
      if (!dialog.open) return;
      const target = paneId
        ? await invoke<Choice>(
            "file.save-choice",
            { workspace, paneId, path: folder.value, name: name.value },
            { reportError: false },
          )
        : { path: folder.value };
      if (!dialog.open) return;
      if (target.expectedContent !== undefined) {
        const replace = confirmAction(
          "Replace file?",
          `“${name.value}” already exists in ${folder.value}. Replace its contents?`,
          "Replace",
          async () => {
            choice = target;
          },
        );
        replace.addEventListener("close", () => {
          if (choice) dialog.close();
        });
        return;
      }
      choice = target;
      dialog.close();
    });
  document.body.append(dialog);
  dialog.showModal();
  navigate();
  return new Promise((resolve) => {
    // Release the save lock as focus returns. The close event can arrive
    // a frame later, after the next Save shortcut.
    dialog.onbeforetoggle = (event) => {
      if (event.newState === "closed") resolve(choice);
    };
    dialog.onclose = () => dialog.remove();
  });
}
