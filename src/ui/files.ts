import { focusReadyEditor } from "./document-views";
import { createSearchList } from "./search-list";
import { readPreference, writePreference } from "./preferences";
import type { WorkspaceState } from "../types";
import type { Invoke, WhenRendered } from "./contracts";
import type { createFocusManager } from "./focus";
import { icon, pickerShortcuts, textField } from "../ui-kit";
import { menu } from "./controls";
interface Entry {
  name: string;
  path: string;
  kind: "file" | "directory";
  root: string;
}
export interface ReviewFilesSource {
  key: string;
  root: string;
  selected?: string;
  changes: Map<string, string>;
  changedFolders: ReadonlyMap<string, string>;
  changedOnly?: boolean;
  comments: Map<string, number>;
  list: (directory: string) => Promise<Array<Omit<Entry, "root">>>;
  select: (file: string) => void;
}
export function changedFolderStatuses(changes: ReadonlyMap<string, string>) {
  const folders = new Map<string, string>();
  for (const [path, status] of changes) {
    const value =
      status === "?" || status === "A" ? "A" : status === "D" ? "D" : "M";
    for (
      let i = path.lastIndexOf("/");
      i >= 0;
      i = path.lastIndexOf("/", i - 1)
    ) {
      const parent = path.slice(0, i) || "/";
      const other = folders.get(parent);
      if (other === value || other === "M") break;
      folders.set(parent, other ? "M" : value);
      if (!i) break;
    }
  }
  return folders;
}
interface ProjectTreeActions {
  whenRendered: WhenRendered;
  addFolder: (workspace: string) => void;
  focus: Pick<ReturnType<typeof createFocusManager>, "capture" | "restore">;
}
let fileGroupSequence = 0;
const fileExpansion = readPreference<Record<string, boolean>>(
  "file-expansion",
  {},
);

export class FileTree {
  private timer?: ReturnType<typeof setInterval>;
  private workspace?: WorkspaceState;
  private review?: ReviewFilesSource;
  private key = "";
  private generation = 0;
  private changes = new Map<string, string>();
  private refreshing = false;
  private directories = new Set<{
    element: HTMLElement;
    children: HTMLElement;
    path: string;
    reveal: () => void;
    refresh: () => Promise<void>;
  }>();
  constructor(
    private host: HTMLElement,
    private invoke: Invoke,
    private project?: ProjectTreeActions,
  ) {
    host.tabIndex = 0;
    host.addEventListener("focusin", (event) => {
      const row = (event.target as HTMLElement).closest<HTMLElement>(
        '[role="treeitem"]',
      );
      if (!row) return;
      if (this.review && row.matches(":focus-visible")) this.revealRow(row);
      host.tabIndex = -1;
      for (const item of host.querySelectorAll<HTMLElement>(
        '[role="treeitem"]',
      ))
        item.tabIndex = item === row ? 0 : -1;
    });
    host.addEventListener("keydown", (event) => {
      if (
        event.target === host &&
        !event.isComposing &&
        ["ArrowDown", "ArrowRight", "Home"].includes(event.key)
      ) {
        event.preventDefault();
        host.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
      }
    });
    if (project) {
      host.oncontextmenu = (event) => {
        if (event.defaultPrevented || !this.workspace) return;
        event.preventDefault();
        const id = this.workspace.id;
        menu({ x: event.clientX, y: event.clientY }, [
          {
            label: "Add folder...",
            command: "folders.add",
            run: () => project.addFolder(id),
          },
        ]);
      };
    }
  }
  private refresh(): void {
    if (this.host.hidden || document.hidden) return;
    const folders = [];
    for (const directory of this.directories) {
      if (!directory.element.isConnected) this.directories.delete(directory);
      else if (!directory.children.closest("[hidden]")) {
        folders.push(directory.path);
        void directory.refresh();
      }
    }
    if (folders.length) void this.refreshChanges(folders);
  }
  dispose(): void {
    clearInterval(this.timer);
    this.generation++;
    this.directories.clear();
  }
  update(
    workspace: WorkspaceState | undefined,
    review?: ReviewFilesSource,
  ): void {
    this.workspace = workspace;
    const previousReview = this.review;
    this.review = review;
    const key = JSON.stringify([
      workspace?.id,
      workspace?.folders,
      review?.key,
    ]);
    if (this.project) {
      if (this.host.hidden) {
        clearInterval(this.timer);
        this.timer = undefined;
        return;
      }
      if (!this.timer) {
        this.timer = setInterval(() => this.refresh(), 3000);
        if (key === this.key) this.refresh();
      }
    }
    if (key === this.key) {
      if (review?.selected && review.selected !== previousReview?.selected) {
        for (const directory of this.directories)
          if (
            directory.element.isConnected &&
            review.selected.startsWith(directory.path + "/")
          )
            directory.reveal();
      }
      if (review)
        for (const row of this.host.querySelectorAll<HTMLElement>(
          "[data-entry-kind=file]",
        ))
          this.decorate(row);
      return;
    }
    this.key = key;
    this.generation++;
    this.directories.clear();
    this.host.replaceChildren();
    this.host.tabIndex = 0;
    this.changes.clear();
    this.host.setAttribute("role", "tree");
    this.host.setAttribute("aria-label", review ? "Review files" : "File tree");
    for (const root of review ? [review.root] : (workspace?.folders ?? []))
      this.host.append(
        this.directory(root, root.split("/").pop() || root, 0, true),
      );
    if (this.project) this.refresh();
  }
  private directory(
    path: string,
    name: string,
    depth: number,
    root = false,
  ): HTMLElement {
    const group = document.createElement("div"),
      row = document.createElement("div"),
      children = document.createElement("div");
    row.className = "file-row";
    row.tabIndex = -1;
    row.setAttribute("role", "treeitem");
    row.setAttribute("aria-label", name);
    row.setAttribute("aria-expanded", "false");
    row.title = path;
    row.dataset.path = path;
    group.dataset.entryPath = path;
    group.dataset.entryKind = "directory";
    row.style.setProperty("--tree-depth", String(depth));
    const folderIcon = icon("folder");
    folderIcon.classList.add("folder-state");
    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = name;
    row.append(folderIcon, label);
    children.className = "file-children";
    children.style.setProperty("--tree-depth", String(depth));
    children.hidden = true;
    children.setAttribute("role", "group");
    children.id = `file-group-${++fileGroupSequence}`;
    row.setAttribute("aria-owns", children.id);
    group.append(row, children);
    let signature = "",
      refreshing = false,
      enterAfterRefresh = false;
    const workspaceId = this.workspace?.id,
      expansionKey = this.review
        ? `review:${this.review.changedOnly ? "changed" : "all"}:${this.review.root}:${path}`
        : `${workspaceId}:${path}`,
      review = this.review,
      generation = this.generation;
    if (review?.changedFolders.has(path)) {
      row.dataset.change = review.changedFolders.get(path);
      row.setAttribute("data-review-changed", "");
      row.setAttribute("aria-description", "Contains changed files");
    }
    const refresh = async () => {
      if (children.hidden || refreshing) return;
      refreshing = true;
      try {
        const entries = review
          ? (await review.list(path)).map((entry) => ({
              ...entry,
              root: review.root,
            }))
          : await this.invoke<Entry[]>(
              "project.list",
              { workspace: workspaceId, path },
              { reportError: false },
            );
        if (
          generation !== this.generation ||
          !group.isConnected ||
          (this.project && children.closest("[hidden]"))
        )
          return;
        const nextSignature = JSON.stringify(entries);
        if (nextSignature === signature) return;
        if (!signature) children.replaceChildren();
        signature = nextSignature;
        const active =
          document.activeElement instanceof HTMLElement &&
          children.contains(document.activeElement)
            ? document.activeElement
            : undefined;
        const focusedPath = active?.dataset.path,
          scrollTop = this.host.scrollTop;
        const existing = new Map(
          [...children.children].map((element) => [
            (element as HTMLElement).dataset.entryPath,
            element as HTMLElement,
          ]),
        );
        entries.forEach((entry, index) => {
          let element = existing.get(entry.path);
          if (element?.dataset.entryKind !== entry.kind) {
            element?.remove();
            element = undefined;
          }
          existing.delete(entry.path);
          element ??=
            entry.kind === "directory"
              ? this.directory(entry.path, entry.name, depth + 1)
              : this.file(entry, depth + 1);
          if (children.children[index] !== element)
            children.insertBefore(element, children.children[index] ?? null);
        });
        for (const element of existing.values()) element.remove();
        if (focusedPath && document.activeElement !== active) {
          const restored = [
            ...children.querySelectorAll<HTMLElement>("[data-path]"),
          ].find((row) => row.dataset.path === focusedPath);
          (restored ?? row).focus({ preventScroll: true });
        }
        this.host.scrollTop = scrollTop;
      } catch (error) {
        if (generation === this.generation && !signature)
          children.textContent = String(error);
      } finally {
        refreshing = false;
        const enter = enterAfterRefresh;
        enterAfterRefresh = false;
        if (
          enter &&
          generation === this.generation &&
          group.isConnected &&
          !children.hidden &&
          document.activeElement === row
        )
          children.querySelector<HTMLElement>('[role="treeitem"]')?.focus();
      }
    };
    const toggle = async (force?: boolean, remember = true) => {
      const open = force ?? Boolean(children.hidden);
      if (remember) {
        fileExpansion[expansionKey] = open;
        writePreference("file-expansion", fileExpansion);
      }
      children.hidden = !open;
      if (!open) enterAfterRefresh = false;
      row.setAttribute("aria-expanded", String(open));
      const nextIcon = icon(open ? "folder-open" : "folder");
      nextIcon.classList.add("folder-state");
      row.querySelector(".folder-state")?.replaceWith(nextIcon);
      if (open) await refresh();
    };
    this.directories.add({
      element: group,
      children,
      refresh,
      path,
      reveal: () => {
        if (children.hidden) void toggle(true, false);
      },
    });
    row.onclick = () => void toggle();
    row.addEventListener("blur", () => {
      enterAfterRefresh = false;
    });
    row.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "ArrowRight" || e.key === "Enter") {
        e.preventDefault();
        if (e.key === "ArrowRight" && !children.hidden) {
          const first =
            children.querySelector<HTMLElement>('[role="treeitem"]');
          if (first) first.focus();
          else {
            enterAfterRefresh = true;
            void refresh();
          }
        } else void toggle(true);
      } else if (e.key === "ArrowLeft" && !children.hidden) {
        e.preventDefault();
        void toggle(false);
      } else this.navigate(e, row);
    };
    const context = (x: number, y: number) =>
      menu({ x, y }, [
        {
          label: "Search in files...",
          command: "files.search",
          run: () => this.search(),
        },
        {
          label: "Open terminal here",
          run: () =>
            void this.invoke("terminal.open", {
              workspace: this.workspace!.id,
              cwd: path,
            }),
        },
        ...(root
          ? [
              null,
              {
                label: "Show changes",
                run: () =>
                  void this.invoke("diff.open", {
                    workspace: this.workspace!.id,
                    repoRoot: path,
                  }),
              },
              {
                label: "Review changes",
                run: () =>
                  void this.invoke("review.open-diff", {
                    workspace: this.workspace!.id,
                    repoRoot: path,
                  }),
              },
              null,
              {
                label: "Add folder...",
                run: () => this.project?.addFolder(workspaceId!),
              },
              {
                label: "Remove from workspace",
                run: () =>
                  void this.invoke("workspace.remove-folder", {
                    id: this.workspace!.id,
                    path,
                  }),
              },
            ]
          : []),
      ]);
    if (!review)
      row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        context(e.clientX, e.clientY);
      };
    const revealed = review?.selected?.startsWith(path + "/");
    if (
      fileExpansion[expansionKey] ??
      (root ||
        revealed ||
        (review?.changedOnly && review.changedFolders.has(path)))
    )
      void toggle(true, false);
    return group;
  }
  private file(entry: Entry, depth: number): HTMLElement {
    const row = document.createElement("div");
    row.className = "file-row";
    row.tabIndex = -1;
    row.setAttribute("role", "treeitem");
    row.setAttribute("aria-label", entry.name);
    row.title = entry.path;
    row.dataset.path = entry.path;
    row.dataset.entryPath = entry.path;
    row.dataset.entryKind = "file";
    row.style.setProperty("--tree-depth", String(depth));
    const label = document.createElement("span");
    label.className = "tree-label";
    label.textContent = entry.name;
    label.title = entry.path;
    row.append(icon("file"), label);
    this.decorate(row);
    const open = () => {
      if (this.review) this.review.select(entry.path);
      else void this.openFile(entry.path);
    };
    row.onclick = open;
    row.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        open();
      } else this.navigate(e, row);
    };
    if (!this.review)
      row.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        menu({ x: e.clientX, y: e.clientY }, [
          { label: "Open", key: "Enter", run: open },
          {
            label: "Review document",
            run: () =>
              void this.invoke("review.open-document", {
                workspace: this.workspace!.id,
                path: entry.path,
              }),
          },
          ...(/\.md$/i.test(entry.path)
            ? [
                {
                  label: "Markdown preview",
                  run: () =>
                    void this.invoke("preview.open", {
                      workspace: this.workspace!.id,
                      path: entry.path,
                    }),
                },
              ]
            : []),
        ]);
      };
    return row;
  }
  private revealRow(row: HTMLElement): void {
    row.scrollIntoView({
      block: "nearest",
      inline: "nearest",
    });
  }
  private decorate(row: HTMLElement): void {
    const file = row.dataset.path ?? "";
    const status = this.review
      ? this.review.changes.get(file)
      : this.changes.get(file);
    if (status) row.dataset.change = status;
    else delete row.dataset.change;
    row.querySelector(".file-status")?.remove();
    row.querySelector(".review-file-count")?.remove();
    if (status || this.review) {
      const badge = document.createElement("span");
      badge.className = "file-status";
      badge.textContent = status ?? "";
      if (!status) badge.setAttribute("aria-hidden", "true");
      row.append(badge);
    }
    if (this.review) {
      row.toggleAttribute("data-review-changed", Boolean(status));
      const selected = this.review.selected === file;
      if (selected && row.ariaSelected !== "true") {
        queueMicrotask(() => this.revealRow(row));
      }
      row.ariaSelected = String(selected);
      const count = this.review.comments.get(file);
      const badge = document.createElement("span");
      badge.className = "review-file-count";
      badge.textContent = count ? String(count) : "";
      badge.setAttribute("aria-hidden", "true");
      const changed = { A: "Added", D: "Removed", M: "Modified", R: "Renamed" }[
        status as "A" | "D" | "M" | "R"
      ];
      const description = [
        changed,
        count ? `${count} ${count === 1 ? "comment" : "comments"}` : undefined,
      ]
        .filter(Boolean)
        .join(", ");
      if (description) row.setAttribute("aria-description", description);
      else row.removeAttribute("aria-description");
      row.append(badge);
    } else row.removeAttribute("aria-selected");
  }
  private async refreshChanges(folders: string[]): Promise<void> {
    const workspace = this.workspace;
    if (!workspace?.folders.length || this.refreshing || this.review) return;
    this.refreshing = true;
    try {
      const result = await this.invoke<{
        repositories: Array<{ root: string }>;
      }>(
        "git.repositories",
        { workspace: workspace.id, folders },
        { reportError: false },
      );
      const changes = new Map<string, string>();
      for (const repo of result.repositories) {
        if (this.host.hidden || this.workspace?.id !== workspace.id) return;
        const result = await this.invoke<{
          files: Array<{
            path: string;
            indexStatus: string;
            worktreeStatus: string;
          }>;
        }>(
          "git.changes",
          { workspace: workspace.id, repoRoot: repo.root },
          { reportError: false },
        );
        for (const file of result.files)
          changes.set(
            file.path,
            file.worktreeStatus.trim() || file.indexStatus.trim() || "M",
          );
      }
      if (this.workspace?.id !== workspace.id || this.review) return;
      this.changes = changes;
      const folderStatuses = changedFolderStatuses(changes);
      for (const row of this.host.querySelectorAll<HTMLElement>(
        "[data-path]",
      )) {
        this.decorate(row);
        const folder = folderStatuses.get(row.dataset.path!);
        if (folder) row.dataset.change = folder;
      }
    } catch {
    } finally {
      this.refreshing = false;
    }
  }
  private navigate(event: KeyboardEvent, row: HTMLElement): void {
    if (event.isComposing) return;
    if (event.key === "ArrowLeft") {
      const parentGroup =
        row.parentElement?.closest<HTMLElement>('[role="group"]');
      const parent = parentGroup?.previousElementSibling;
      if (parent instanceof HTMLElement) {
        event.preventDefault();
        parent.focus();
      }
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const rows = [
      ...this.host.querySelectorAll<HTMLElement>("[role=treeitem]"),
    ].filter((e) => e.getClientRects().length);
    const i = rows.indexOf(row);
    rows[
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? rows.length - 1
          : Math.max(
              0,
              Math.min(
                rows.length - 1,
                i + (event.key === "ArrowDown" ? 1 : -1),
              ),
            )
    ]?.focus();
  }
  async openFile(
    path: string,
    line?: number,
    workspace = this.workspace,
    sourcePane?: string,
  ): Promise<void> {
    if (!workspace || !this.project) return;
    // Native dialog focus restoration is not a new user navigation intent.
    // A later real key/pointer action is, and must cancel deferred autofocus.
    const intent = new AbortController();
    const cancel = (event: Event) => {
      if (event.isTrusted) intent.abort();
    };
    for (const type of ["keydown", "pointerdown"])
      document.addEventListener(type, cancel, {
        capture: true,
        signal: intent.signal,
      });
    try {
      const result = await this.invoke<{ paneId: string }>("file.open", {
        workspace: workspace.id,
        ...(sourcePane ? { sourcePane, focus: true } : {}),
        path,
        ...(line ? { line } : {}),
      });
      const active = () =>
        this.workspace?.id === workspace.id &&
        this.workspace.activePaneId === result.paneId;
      const ready = await this.project.whenRendered(() => {
        if (
          this.workspace?.id !== workspace.id ||
          document.querySelector("dialog[open]")
        )
          return false;
        return active() || undefined;
      }, intent.signal);
      if (!ready) {
        intent.abort();
        return;
      }
      const pane = document.querySelector<HTMLElement>(
        `[data-pane-id="${result.paneId}"][data-active=true]`,
      );
      const editor = pane?.querySelector<HTMLTextAreaElement>(".file-editor");
      if (editor) focusReadyEditor(editor, active, intent);
      else {
        pane
          ?.querySelector<HTMLElement>(".image-preview-pane")
          ?.focus({ preventScroll: true });
        intent.abort();
      }
    } catch (error) {
      intent.abort();
      throw error;
    }
  }
  search(path?: string): void {
    this.openPicker(false, path);
  }
  quickOpen(): void {
    this.openPicker(true);
  }
  private openPicker(files: boolean, path?: string): void {
    const workspace = this.workspace;
    const focus = this.project?.focus;
    if (!workspace || !focus) return;
    const previous = focus.capture();
    let performed = false;
    const dialog = document.createElement("dialog");
    dialog.className = "picker search-picker";
    dialog.setAttribute("aria-label", files ? "Open file" : "Search workspace");
    const input = textField();
    input.placeholder = files ? "Open file..." : "Search in files...";
    input.setAttribute("aria-label", files ? "Open file" : "Workspace search");
    const results = document.createElement("div");
    results.className = "command-list";
    results.setAttribute("role", "region");
    results.setAttribute("aria-label", "Search results");
    const notice = document.createElement("div");
    notice.className = "search-limit";
    notice.setAttribute("role", "status");
    notice.hidden = true;
    const footer = pickerShortcuts("Open");
    dialog.append(input, results, notice, footer);
    document.body.append(dialog);
    const restore = () => focus.restore(previous);
    dialog.oncancel = (event) => {
      event.preventDefault();
      dialog.close();
      restore();
    };
    dialog.onclose = () => {
      const abandoned =
        dialog.contains(document.activeElement) ||
        document.activeElement === document.body;
      dialog.remove();
      if (!performed && abandoned) restore();
    };
    const selection = createSearchList(input, results, {
      onSelect: (row) => footer.toggleAttribute("data-no-results", !row),
    });
    let generation = 0,
      timer: ReturnType<typeof setTimeout>;
    const fileList: Entry[] = [];
    let filesLoading = files;
    let filesPartial = false;
    const fill = (
      matches: Array<{ path: string; line?: number; text?: string }>,
      truncated = false,
      partial = false,
    ) => {
      results.replaceChildren();
      for (const match of matches.slice(0, 100)) {
        const button = document.createElement("button");
        button.type = "button";
        button.textContent =
          match.path.replace(
            (workspace.folders.find((root) =>
              match.path.startsWith(root + "/"),
            ) || "") + "/",
            "",
          ) + (match.line ? `:${match.line}  ${match.text || ""}` : "");
        if (workspace.folders.length > 1) {
          const root = workspace.folders.find((root) =>
            match.path.startsWith(root + "/"),
          );
          if (root)
            button.textContent = `${root.split("/").pop()}/${button.textContent}`;
        }
        button.title = match.path;
        button.onclick = () => {
          performed = true;
          dialog.close();
          // A failed open must report on a live surface, not this closing dialog.
          dialog.remove();
          void this.openFile(match.path, match.line, workspace).catch(
            () => undefined,
          );
        };
        results.append(button);
      }
      if (!matches.length) results.textContent = "No matches";
      else if (truncated || matches.length > 100) {
        const limit = document.createElement("div");
        limit.className = "search-limit";
        limit.textContent = "Results limited. Refine the search.";
        results.append(limit);
      }
      notice.hidden = !partial;
      notice.textContent = partial
        ? "Some locations couldn’t be read. Results may be incomplete."
        : "";
      selection.update();
    };
    const search = async () => {
      const current = ++generation;
      if (files) {
        if (filesLoading) {
          results.textContent = "Loading files...";
          selection.update();
          return;
        }
        fill(
          fileList.filter((f) =>
            f.path.toLowerCase().includes(input.value.toLowerCase()),
          ),
          false,
          filesPartial,
        );
        return;
      }
      if (!input.value.trim()) {
        results.replaceChildren();
        selection.update();
        return;
      }
      try {
        const result = await this.invoke<{
          matches: Array<{ path: string; line: number; text: string }>;
          truncated?: boolean;
          partial?: true;
        }>(
          "project.search",
          {
            workspace: workspace.id,
            query: input.value,
            ...(path ? { path } : {}),
          },
          { reportError: false },
        );
        if (current === generation)
          fill(result.matches, result.truncated, result.partial);
      } catch {
        if (current === generation) {
          results.textContent = "Couldn’t search this workspace.";
          selection.update();
        }
      }
    };
    if (files) {
      results.textContent = "Loading files...";
      const walk = async (dir: string, depth = 0): Promise<void> => {
        if (depth > 20 || fileList.length > 10000) return;
        let entries: Entry[];
        try {
          entries = await this.invoke<Entry[]>(
            "project.list",
            { workspace: workspace.id, path: dir },
            { reportError: false },
          );
        } catch {
          filesPartial = true;
          return;
        }
        for (const e of entries) {
          if (e.kind === "file") fileList.push(e);
          else if (!["node_modules", ".git", "dist", "target"].includes(e.name))
            await walk(e.path, depth + 1);
        }
      };
      void Promise.all(workspace.folders.map((root) => walk(root))).then(() => {
        filesLoading = false;
        if (dialog.open) void search();
      });
    }
    input.oninput = () => {
      ++generation;
      clearTimeout(timer);
      results.replaceChildren();
      notice.hidden = true;
      selection.update();
      timer = setTimeout(() => void search(), 150);
    };
    dialog.showModal();
    input.focus();
  }
}
