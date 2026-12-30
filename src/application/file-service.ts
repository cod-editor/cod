import { isUtf8 } from "node:buffer";
import os from "node:os";
import { pathToFileURL } from "node:url";
import path from "node:path";
import {
  mkdir,
  opendir,
  realpath,
  stat,
  readFile,
  writeFile,
  chmod,
  rename,
  link,
  unlink,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type {
  ChooserDirectory,
  OperationRequest,
  WorkspaceState,
  PaneState,
  FileDraft,
} from "../types";
import { ProjectService } from "../projects";
import { changedLines } from "../git-lines";
import { ApplicationStateStore } from "./state";
import { requiredString } from "./request";
import {
  readImageFile,
  resolveWorkspaceRelativeFiles,
} from "./workspace-image";
import {
  documentKey,
  isTextDocument,
  type TextDocument,
} from "../text-document";

async function readTextFile(file: string): Promise<string> {
  const bytes = await readFile(file);
  if (bytes.includes(0) || !isUtf8(bytes))
    throw new Error("Binary files cannot be opened or saved as text");
  return bytes.toString("utf8");
}

function chooserName(request: OperationRequest, key: string): string {
  const name = requiredString(request, key);
  if (name === "." || name === ".." || path.basename(name) !== name)
    throw new Error("Enter a name without a folder path");
  return name;
}

export class FileApplicationService {
  constructor(
    private readonly store: ApplicationStateStore,
    private readonly openBrowser: (
      request: OperationRequest,
    ) => Promise<{ paneId: string }>,
  ) {}
  saveDefault(workspaceId: string, paneId: string): string {
    const { workspace, pane } = this.filePane({
      op: "file.read",
      workspace: workspaceId,
      paneId,
    });
    if (pane.kind !== "untitled")
      throw new Error("This file already has a path");
    return path.join(workspace.folders[0] ?? os.homedir(), pane.name);
  }
  async saveChoice(
    file: string,
  ): Promise<{ path: string; expectedContent?: string }> {
    const target = path.resolve(file);
    try {
      if (!(await stat(target)).isFile())
        throw new Error("Choose a regular text file destination");
      return { path: target, expectedContent: await readTextFile(target) };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return { path: target };
      throw error;
    }
  }
  // A chooser must also work before the first project root is attached.
  // Keep this separate from project.list and available only to the desktop.
  private async browse(request: OperationRequest): Promise<ChooserDirectory> {
    const workspace = this.store.workspace(
      requiredString(request, "workspace"),
    );
    const suggested =
      request.paneId === undefined
        ? undefined
        : this.saveDefault(workspace.id, requiredString(request, "paneId"));
    let folder =
      request.path === undefined
        ? (workspace.folders[0] ?? os.homedir())
        : requiredString(request, "path");
    if (folder === "~" || folder.startsWith("~/"))
      folder = path.join(os.homedir(), folder.slice(2));
    if (!path.isAbsolute(folder))
      throw new Error("Enter an absolute folder path");
    folder = await realpath(folder);
    if (request.newFolder !== undefined) {
      folder = path.join(folder, chooserName(request, "newFolder"));
      await mkdir(folder);
    }
    const entries: ChooserDirectory["entries"] = [];
    for await (const item of await opendir(folder)) {
      let directory = item.isDirectory();
      if (item.isSymbolicLink()) {
        const target = await stat(path.join(folder, item.name)).catch(
          () => undefined,
        );
        if (!target?.isDirectory() && !target?.isFile()) continue;
        directory = target.isDirectory();
      } else if (!directory && !item.isFile()) continue;
      if (directory || suggested) entries.push({ name: item.name, directory });
      if (entries.length > 20_000)
        throw new Error("Too many entries. Enter a more specific folder path.");
    }
    entries.sort(
      (a, b) =>
        Number(b.directory) - Number(a.directory) ||
        a.name.localeCompare(b.name),
    );
    return {
      path: folder,
      parent: path.dirname(folder),
      name: suggested && path.basename(suggested),
      entries,
    };
  }
  async newFile(request: OperationRequest): Promise<{ paneId: string }> {
    return this.store.change(() => {
      const workspace = this.store.workspace(
        requiredString(request, "workspace"),
      );
      const sequence = workspace.untitledSequence ?? 0;
      if (
        !Number.isSafeInteger(sequence) ||
        sequence < 0 ||
        sequence >= Number.MAX_SAFE_INTEGER
      )
        throw new Error("Invalid untitled file sequence");
      const launcher =
        request.replacePane === undefined
          ? undefined
          : this.store.openingPane(workspace, request);
      const pane: import("../types").UntitledPane = {
        id: launcher?.id ?? randomUUID(),
        kind: "untitled",
        name: `Untitled ${sequence + 1}`,
        ...(launcher?.pinned ? { pinned: true } : {}),
      };
      if (launcher) {
        const group = workspace.groups!.find((item) =>
          item.paneIds.includes(launcher.id),
        );
        if (
          !group ||
          (request.group !== undefined && group.id !== request.group)
        )
          throw new Error(
            "The blank tab moved. Choose again in its current pane.",
          );
        workspace.panes[workspace.panes.indexOf(launcher)] = pane;
        if (request.focus === true || request.focus === "true") {
          group.activePaneId = pane.id;
          group.hidden = false;
          workspace.activePaneId = pane.id;
          workspace.activeGroupId = group.id;
        }
      } else {
        this.store.insertPane(workspace, pane, request);
      }
      workspace.untitledSequence = sequence + 1;
      return { paneId: pane.id };
    });
  }
  async openFile(request: OperationRequest): Promise<{ paneId: string }> {
    const filePath = await realpath(
      path.resolve(requiredString(request, "path")),
    );
    const background =
      (request.focus === false || request.focus === "false") &&
      request.sourcePane === undefined &&
      request.replacePane === undefined &&
      request.besideConversation === undefined;
    if (/\.pdf$/i.test(filePath)) {
      if (request.line !== undefined)
        throw new Error("PDF documents do not have editable source lines");
      if (!(await stat(filePath)).isFile())
        throw new Error("File path is not a regular file");
      if (background) {
        const workspace = this.store.workspace(
          requiredString(request, "workspace"),
        );
        // Browser tabs use the source pane to select the insertion group.
        const group = workspace.groups.find(
          (item) => item.id === request.group,
        );
        request = {
          ...request,
          sourcePane: group?.activePaneId ?? workspace.activePaneId,
        };
      }
      return this.openBrowser({
        ...request,
        op: "browser.open",
        url: pathToFileURL(filePath).href,
      });
    }
    if (/\.(png|jpe?g|gif|webp|apng)$/i.test(filePath))
      return this.openResourcePane(
        {
          ...request,
          op: "preview.open",
          path: filePath,
        },
        background,
      );
    return this.store.change(() => this.openTextFile(request, background));
  }
  private async openTextFile(
    request: OperationRequest,
    background: boolean,
  ): Promise<{ paneId: string }> {
    const workspace = this.store.workspace(
      requiredString(request, "workspace"),
    );
    const filePath = path.resolve(requiredString(request, "path"));
    const canonicalPath = await realpath(filePath);
    const line = request.line === undefined ? undefined : Number(request.line);
    if (line !== undefined && (!Number.isInteger(line) || line < 1))
      throw new Error("line must be a positive integer");
    const location = {
      line,
      lineRequestId: line === undefined ? undefined : randomUUID(),
    };
    if (!(await stat(filePath)).isFile())
      throw new Error("File path is not a regular file");
    await readTextFile(filePath);
    const existing = workspace.panes.find(
      (pane) =>
        pane.kind === "document" && pane.canonicalPath === canonicalPath,
    );
    if (request.besideConversation !== undefined) {
      const pane = existing ?? {
        id: randomUUID(),
        kind: "document" as const,
        filePath,
        canonicalPath,
      };
      if (
        pane.kind === "document" &&
        (line !== undefined ||
          pane.id !== workspace.activePaneId ||
          request.focus === true ||
          request.focus === "true")
      )
        Object.assign(pane, location);
      this.store.presentBesideConversation(workspace, request, pane);
      return { paneId: pane.id };
    }
    const opening = this.store.openingPane(workspace, request);
    if (existing && existing.kind === "document") {
      Object.assign(existing, location);
      if (background) return { paneId: existing.id };
      if (opening.kind === "empty" && opening.launcher) {
        if (opening.pinned) existing.pinned = true;
        workspace.panes = workspace.panes.filter(
          (pane) => pane.id !== opening.id,
        );
      }
      if (
        request.sourcePane === undefined ||
        request.focus === true ||
        request.focus === "true"
      )
        workspace.activePaneId = existing.id;
      return { paneId: existing.id };
    }
    if (background || request.sourcePane !== undefined) {
      const id = randomUUID();
      this.store.insertPane(
        workspace,
        {
          id,
          kind: "document",
          filePath,
          canonicalPath,
          ...location,
        },
        request,
      );
      return { paneId: id };
    }
    let pane = opening;
    if (pane.kind === "empty" && pane.launcher) {
      const document: PaneState = {
        id: pane.id,
        pinned: pane.pinned,
        kind: "document",
        filePath,
        canonicalPath,
        ...location,
      };
      workspace.panes[workspace.panes.indexOf(pane)] = document;
      pane = document;
    } else if (pane.kind !== "document" || pane.filePath || pane.draftChat) {
      const document: PaneState = {
        id: randomUUID(),
        kind: "document",
        filePath,
        canonicalPath,
        ...location,
      };
      workspace.panes.push(document);
      pane = document;
    } else {
      pane.filePath = filePath;
      pane.canonicalPath = canonicalPath;
      Object.assign(pane, location);
    }
    workspace.activePaneId = pane.id;
    return { paneId: pane.id };
  }

  projects(request: OperationRequest): ProjectService {
    return new ProjectService({
      roots: this.store.workspace(requiredString(request, "workspace")).folders,
    });
  }
  async openResourcePane(
    request: OperationRequest,
    background = false,
  ): Promise<{ paneId: string; besideSource?: boolean }> {
    const workspaceId = requiredString(request, "workspace");
    this.store.workspace(workspaceId);
    let resource:
      | Omit<import("../types").PreviewPane, "id">
      | Omit<import("../types").DiffPane, "id">;
    if (request.op === "preview.open") {
      const filePath = await realpath(requiredString(request, "path"));
      if (!(await stat(filePath)).isFile())
        throw new Error("Preview path must be a file");
      resource = {
        kind: "preview",
        filePath,
        ...(/\.(png|jpe?g|gif|webp|apng)$/i.test(filePath)
          ? { format: "image" as const }
          : {}),
      };
    } else {
      const diff = await this.projects(request).diff({
        repoRoot: requiredString(request, "repoRoot"),
        base: request.base as string | undefined,
        head: request.head as string | undefined,
      });
      resource = {
        kind: "diff",
        repoRoot: diff.repoRoot,
        ...(request.base === undefined
          ? {}
          : { base: String(request.base), head: String(request.head) }),
      };
    }
    return this.store.change(() => {
      const workspace = this.store.workspace(workspaceId);
      const existing =
        resource.kind === "preview"
          ? workspace.panes.find(
              (p) => p.kind === "preview" && p.filePath === resource.filePath,
            )
          : undefined;
      if (resource.kind === "preview" && request.besideSource === true) {
        const source = this.store.openingPane(workspace, request);
        const group = workspace.groups.find((group) =>
          group.paneIds.includes(source.id),
        );
        if (
          !group ||
          workspace.activePaneId !== source.id ||
          source.kind !== "document" ||
          source.canonicalPath !== resource.filePath
        )
          throw new Error("The source tab changed");
        const pane = existing ?? { id: randomUUID(), ...resource };
        this.store.presentBeside(
          workspace,
          group,
          pane,
          request.focus === true || request.focus === "true",
        );
        return { paneId: pane.id, besideSource: true };
      }
      if (request.besideConversation !== undefined) {
        const pane = existing ?? { id: randomUUID(), ...resource };
        if (pane.kind === "preview" && resource.kind === "preview")
          pane.format = resource.format;
        this.store.presentBesideConversation(workspace, request, pane);
        return { paneId: pane.id };
      }
      const opening = this.store.openingPane(workspace, request);
      if (existing) {
        if (existing.kind === "preview" && resource.kind === "preview")
          existing.format = resource.format;
        if (background) return { paneId: existing.id };
        if (opening.kind === "empty" && opening.launcher) {
          if (opening.pinned) existing.pinned = true;
          workspace.panes = workspace.panes.filter(
            (pane) => pane.id !== opening.id,
          );
        }
        if (
          request.sourcePane === undefined ||
          request.focus === true ||
          request.focus === "true"
        )
          workspace.activePaneId = existing.id;
        return { paneId: existing.id };
      }
      const launcher =
        opening.kind === "empty" && opening.launcher ? opening : undefined;
      if (background || request.sourcePane !== undefined) {
        const id = randomUUID();
        this.store.insertPane(workspace, { id, ...resource }, request);
        return { paneId: id };
      }
      if (launcher) {
        workspace.panes[workspace.panes.indexOf(launcher)] = {
          id: launcher.id,
          pinned: launcher.pinned,
          ...resource,
        };
        workspace.activePaneId = launcher.id;
        return { paneId: launcher.id };
      }
      const id = randomUUID();
      workspace.panes.push({ id, ...resource });
      workspace.activePaneId = id;
      return { paneId: id };
    });
  }
  async saveDraft(request: OperationRequest): Promise<{ saved: true }> {
    const { pane } = this.filePane(request, true);
    if (
      typeof request.content !== "string" ||
      typeof request.expectedContent !== "string"
    )
      throw new Error("Draft content and expectedContent must be strings");
    const canonical = documentKey(pane);
    const previous = this.store.data.drafts[canonical];
    const formerUntitled =
      pane.kind === "document" && request.sourceKey === `untitled:${pane.id}`;
    this.store.data.drafts[canonical] = {
      content: request.content,
      expectedContent:
        pane.kind === "untitled"
          ? ""
          : formerUntitled && previous
            ? previous.expectedContent
            : request.expectedContent,
      ...(pane.kind === "untitled" ? { version: randomUUID() } : {}),
    };
    this.store.schedulePersist();
    return { saved: true };
  }
  async fileLines(
    request: OperationRequest,
  ): Promise<{ lines: number[]; error?: string }> {
    const { pane } = this.filePane(request);
    if (pane.kind === "untitled") return { lines: [] };
    if (pane.kind !== "document") throw new Error("Not a document");
    const file = await realpath(pane.filePath!);
    const service = this.projects(request),
      discovery = await service.repositories();
    const repo = discovery.repositories
      .filter((repo) => file.startsWith(repo.root + path.sep))
      .sort((a, b) => b.root.length - a.root.length)[0];
    if (!repo) return { lines: [] };
    const diff = await service.diff({ repoRoot: repo.root });
    return { lines: changedLines(diff.patch, repo.root, file) };
  }
  async readImage(
    request: OperationRequest,
  ): Promise<import("../providers/types").ImageAttachment> {
    let file: string;
    if (request.document !== undefined) {
      const document = requiredString(request, "document");
      const reference = requiredString(request, "path");
      if (/[?#]/.test(reference))
        throw new Error("Markdown images require a relative file reference");
      const relative = decodeURIComponent(reference);
      if (
        !path.isAbsolute(document) ||
        path.isAbsolute(relative) ||
        /^[a-z][a-z\d+.-]*:/i.test(relative) ||
        relative.startsWith("~/") ||
        relative.includes("\\")
      )
        throw new Error("Markdown images require a relative file reference");
      file = await realpath(path.resolve(path.dirname(document), relative));
    } else {
      if (
        request.workspaceOnly === true &&
        !this.store.workspace(requiredString(request, "workspace")).folders
          .length
      )
        throw new Error("This workspace has no folders");
      const result = await this.resolveFile(request);
      if (result.candidates.length !== 1)
        throw new Error(
          "Image reference must resolve to one file inside workspace folders",
        );
      file = result.candidates[0]!.path;
    }
    const roots = await Promise.all(
      this.store
        .workspace(requiredString(request, "workspace"))
        .folders.map((root) => realpath(root).catch(() => "")),
    );
    if (!roots.some((root) => root && file.startsWith(root + path.sep)))
      throw new Error(
        "Automatic image previews are limited to workspace folders",
      );
    return readImageFile(file);
  }

  async resolveFile(
    request: OperationRequest,
  ): Promise<{ candidates: Array<{ path: string }>; line?: number }> {
    const workspace = this.store.workspace(
        requiredString(request, "workspace"),
      ),
      reference = requiredString(request, "path");
    const document =
      request.document === undefined
        ? undefined
        : requiredString(request, "document");
    if (document !== undefined && !path.isAbsolute(document))
      throw new Error("Markdown link document must be an absolute path");
    const directory = document && path.dirname(document);
    const find = async (reference: string) => {
      if (
        request.workspaceOnly !== true &&
        (path.isAbsolute(reference) || reference.startsWith("~/"))
      ) {
        try {
          const file = await realpath(
            reference.startsWith("~/")
              ? path.join(os.homedir(), reference.slice(2))
              : reference,
          );
          return (await stat(file)).isFile() ? [{ path: file }] : [];
        } catch {
          return [];
        }
      }
      return resolveWorkspaceRelativeFiles(
        workspace.folders,
        reference,
        directory,
      );
    };
    const exact = await find(reference);
    if (exact.length) return { candidates: exact };
    const suffix = reference.match(/:(\d+)$/);
    return suffix
      ? {
          candidates: await find(reference.slice(0, -suffix[0].length)),
          line: Number(suffix[1]),
        }
      : { candidates: [] };
  }

  filePane(
    request: OperationRequest,
    includeClosed = false,
  ): {
    workspace: WorkspaceState;
    pane: TextDocument;
  } {
    const workspaceId = requiredString(request, "workspace");
    const workspace =
      this.store.data.workspaces.find((item) => item.id === workspaceId) ??
      (includeClosed
        ? this.store.data.closedWorkspaces?.find(
            (item) => item.workspace.id === workspaceId,
          )?.workspace
        : undefined);
    if (!workspace) throw new Error("Workspace not found");
    const id = requiredString(request, "paneId");
    const pane =
      workspace.panes.find((item) => item.id === id) ??
      (includeClosed
        ? workspace.closedTabs?.find((item) => item.pane.id === id)?.pane
        : undefined);
    if (!pane || !isTextDocument(pane))
      throw new Error("Pane has no open file");
    return { workspace, pane };
  }

  async fileVersion(request: OperationRequest): Promise<{ version: string }> {
    const { pane } = this.filePane(request);
    if (pane.kind === "untitled")
      return {
        version:
          this.store.data.drafts[documentKey(pane)]?.version ??
          "untitled:empty",
      };
    try {
      const metadata = await stat(pane.filePath!, { bigint: true });
      return {
        version: `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`,
      };
    } catch {
      return { version: "unavailable" };
    }
  }
  async readPaneFile(request: OperationRequest): Promise<{
    content: string;
    draft?: FileDraft;
    unavailable?: boolean;
    version?: string;
  }> {
    const { pane } = this.filePane(request);
    if (pane.kind === "untitled") {
      const draft = this.store.data.drafts[documentKey(pane)];
      return {
        content: "",
        version: draft?.version ?? "untitled:empty",
        ...(draft ? { draft: structuredClone(draft) } : {}),
      };
    }
    let canonical = pane.canonicalPath ?? path.resolve(pane.filePath!);
    try {
      canonical = await realpath(pane.filePath!);
      if (request.sourceKey !== undefined && request.sourceKey !== canonical)
        throw new Error("The file destination changed");
      const version = (await this.fileVersion(request)).version;
      const content = await readTextFile(canonical),
        draft = this.store.data.drafts[canonical];
      return {
        content,
        version,
        ...(draft ? { draft: structuredClone(draft) } : {}),
      };
    } catch (error) {
      const draft = this.store.data.drafts[canonical];
      if (draft)
        return {
          content: "",
          draft: structuredClone(draft),
          unavailable: true,
        };
      throw error;
    }
  }

  async savePaneFile(
    request: OperationRequest,
  ): Promise<{ saved: boolean; conflict: boolean; version?: string }> {
    const { pane } = this.filePane(request);
    if (pane.kind !== "document") throw new Error("Pane has no open file");
    const content = request.content;
    const expectedContent = request.expectedContent;
    if (typeof content !== "string" || typeof expectedContent !== "string") {
      throw new Error("content and expectedContent must be strings");
    }
    const targetPath = await realpath(pane.filePath!);
    const conflict = { saved: false, conflict: true };
    if (request.sourceKey !== undefined && targetPath !== request.sourceKey)
      return conflict;
    const { version } = await this.fileVersion(request);
    if (
      request.expectedVersion !== undefined &&
      version !== request.expectedVersion
    )
      return conflict;
    const current = await readTextFile(targetPath);
    if (current !== expectedContent) return conflict;
    const mode = (await stat(targetPath)).mode;
    const temporary = `${targetPath}.cod-${randomUUID()}.tmp`;
    let replaced = false;
    try {
      await writeFile(temporary, content, "utf8");
      await chmod(temporary, mode);
      if (
        (await this.fileVersion(request)).version !== version ||
        (await realpath(pane.filePath!)) !== targetPath
      )
        return conflict;
      await rename(temporary, targetPath);
      replaced = true;
    } finally {
      if (!replaced) await unlink(temporary).catch(() => undefined);
    }
    // Only the editor supplies a source key and needs the new version for recovery.
    const saved =
      request.sourceKey === undefined ? {} : await this.fileVersion(request);
    const draft = this.store.data.drafts[targetPath];
    if (draft?.content === content && draft.expectedContent === expectedContent)
      delete this.store.data.drafts[targetPath];
    await this.store.persist();
    return { saved: true, conflict: false, ...saved };
  }

  async saveUntitled(
    request: OperationRequest,
  ): Promise<{ saved: boolean; conflict: boolean; path?: string }> {
    const { workspace, pane } = this.filePane(request);
    if (pane.kind !== "untitled")
      throw new Error("Save As requires an untitled file");
    const content = request.content;
    if (typeof content !== "string") throw new Error("content must be text");
    const targetPath = path.resolve(requiredString(request, "path"));
    const directory = await realpath(path.dirname(targetPath));
    let target = path.join(directory, path.basename(targetPath));
    const expected = request.expectedContent;
    if (expected !== undefined && typeof expected !== "string")
      throw new Error("expectedContent must be text");
    let exists = false,
      mode = 0o644;
    try {
      const metadata = await stat(target);
      if (!metadata.isFile())
        throw new Error("Choose a regular text file destination");
      mode = metadata.mode;
      target = await realpath(target);
      exists = true;
      if (expected === undefined || (await readTextFile(target)) !== expected)
        return { saved: false, conflict: true };
      if (
        workspace.panes.some(
          (item) =>
            item.id !== pane.id &&
            item.kind === "document" &&
            item.canonicalPath === target,
        )
      )
        throw new Error(
          "The destination is already open. Save through its tab or choose another file.",
        );
      const destinationDraft = this.store.data.drafts[target];
      if (
        destinationDraft &&
        destinationDraft.content !== destinationDraft.expectedContent
      )
        throw new Error(
          "The destination has unsaved text. Save it first or choose another file.",
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (expected !== undefined) return { saved: false, conflict: true };
    }
    const temporary = path.join(directory, `.cod-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, content, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await chmod(temporary, mode);
      if (exists) {
        if ((await readTextFile(target)) !== expected)
          return { saved: false, conflict: true };
        await rename(temporary, target);
      } else {
        try {
          await link(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST")
            return { saved: false, conflict: true };
          throw error;
        }
      }
    } finally {
      await unlink(temporary).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    const oldKey = documentKey(pane);
    workspace.panes[workspace.panes.indexOf(pane)] = {
      id: pane.id,
      pinned: pane.pinned,
      kind: "document",
      filePath: targetPath,
      canonicalPath: target,
    };
    this.store.data.drafts[target] = { content, expectedContent: content };
    delete this.store.data.drafts[oldKey];
    return { saved: true, conflict: false, path: target };
  }

  async handle(request: OperationRequest, trustedUi = false): Promise<unknown> {
    switch (request.op) {
      case "file.browse":
      case "file.save-choice": {
        if (!trustedUi) throw new Error("Use the file picker in Cod");
        if (request.op === "file.browse") return this.browse(request);
        this.saveDefault(
          requiredString(request, "workspace"),
          requiredString(request, "paneId"),
        );
        const folder = requiredString(request, "path");
        if (!path.isAbsolute(folder))
          throw new Error("Enter an absolute folder path");
        return this.saveChoice(path.join(folder, chooserName(request, "name")));
      }
      case "file.new":
        return this.newFile(request);

      case "file.save-as":
        return this.store.change(() => this.saveUntitled(request));
      case "file.open":
        return this.openFile(request);

      case "project.list":
        return this.projects(request).list(
          typeof request.path === "string" ? request.path : undefined,
        );

      case "project.search":
        return this.projects(request).search({
          query: requiredString(request, "query"),
          maxResults: request.maxResults as number | undefined,
        });

      case "git.repositories":
        return this.projects(request).repositories(request.folders);

      case "git.changes":
        return this.projects(request).changes(
          requiredString(request, "repoRoot"),
        );

      case "git.diff":
        return this.projects(request).diff({
          repoRoot: requiredString(request, "repoRoot"),
          base: request.base as string | undefined,
          head: request.head as string | undefined,
        });

      case "preview.read": {
        const pane = this.store.pane(
          this.store.workspace(requiredString(request, "workspace")),
          requiredString(request, "id"),
        );
        if (pane.kind !== "preview") throw new Error("Not a preview pane");
        const canonical = await realpath(pane.filePath);
        if (pane.format === "image")
          return { image: await readImageFile(canonical) };
        if ((await stat(canonical)).size > 2_000_000)
          throw new Error("Preview exceeds 2 MB limit");
        return {
          content:
            this.store.data.drafts[canonical]?.content ??
            (await readTextFile(canonical)),
        };
      }

      case "preview.open":

      case "diff.open":
        return this.openResourcePane(request);

      case "file.draft":
        return this.store.serialize(() => this.saveDraft(request));

      case "file.lines":
        return this.fileLines(request);

      case "file.image":
        return this.readImage(request);

      case "file.resolve":
        return this.resolveFile(request);

      case "file.version":
        return this.fileVersion(request);

      case "file.read":
        return this.readPaneFile(request);

      case "file.save":
        return this.store.serialize(() => this.savePaneFile(request));

      default:
        throw new Error("Unknown file operation");
    }
  }

  async restoreIdentity(): Promise<void> {
    for (const workspace of this.store.data.workspaces)
      for (const pane of workspace.panes) {
        if (pane.kind === "document" && pane.filePath && !pane.canonicalPath) {
          try {
            pane.canonicalPath = await realpath(pane.filePath);
          } catch {
            /* Missing file drafts retain their saved identity. */
          }
        }
      }
  }
}
