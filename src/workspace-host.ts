import { isBrowserTabCommand } from "./command-catalog";
import { lstat, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ReviewEditorChecks } from "./application/review-editor-checks";
import { requiredString } from "./application/request";
import { resolveWorkspaceArtifact } from "./artifact-assets";
import { ApplicationOperations } from "./operations";
import type { AppState, OperationRequest, WorkspaceState } from "./types";
import {
  executableAt,
  resolveProviderExecutable,
} from "./provider-executables";
import { claudeSdkAvailable } from "./providers/claude-native";
import { providerIds, type ProviderId } from "./providers/types";
import { startCommandSocket } from "./application/command-socket";
import {
  activateHostUpdate,
  hostEndpointOperation,
  inspectHostEndpoint,
  inspectHostUpdate,
} from "./remote-workspace/host-update";
import {
  workspaceFlag,
  workspacePreparation,
  type PreparedWorkspace,
} from "./application/workspace-preparation";
import { WatchSnapshots } from "./remote-workspace/watch";
import { serveWorkspaceReview } from "./remote-workspace/review-session";
import {
  maximumWorkspaceFrameBytes,
  workspaceBrowserUrl,
  type HostProviderReadiness,
  type WorkspaceHostFrame,
} from "./remote-workspace/protocol";

function watchState(state: AppState): AppState {
  const withoutForms = ({
    artifactForms: _forms,
    ...workspace
  }: WorkspaceState) => workspace;
  return {
    ...state,
    workspaces: state.workspaces.map(withoutForms),
    closedWorkspaces: state.closedWorkspaces?.map((record) => ({
      ...record,
      workspace: withoutForms(record.workspace),
    })),
    reviews: state.reviews?.map((review) => ({
      ...review,
      rounds: review.rounds.map((round) =>
        round.submission
          ? { ...round, submission: { ...round.submission, envelope: "" } }
          : round,
      ),
    })),
  };
}

async function providerReadiness(
  provider: ProviderId,
): Promise<HostProviderReadiness> {
  if (provider === "claude" && !(await claudeSdkAvailable()))
    return "missing-sdk";
  const resolved = await resolveProviderExecutable(provider).catch(
    () => undefined,
  );
  if (!resolved) return "missing-cli";
  const executable = resolved.executable;
  if (path.isAbsolute(executable))
    return (await executableAt(executable)) ? "ready" : "missing-cli";
  // Codex and Kimi can use a command name resolved by the host service PATH.
  if (provider !== "claude" && !executable.includes(path.sep)) {
    const onPath = await Promise.all(
      (process.env.PATH ?? "")
        .split(path.delimiter)
        .filter(Boolean)
        .map((directory) => executableAt(path.join(directory, executable))),
    );
    if (onPath.some(Boolean)) return "ready";
  }
  return "missing-cli";
}

async function assertPrivateProfile(directory: string): Promise<void> {
  const profile = await lstat(directory);
  if (
    !profile.isDirectory() ||
    profile.uid !== process.getuid?.() ||
    (profile.mode & 0o077) !== 0
  )
    throw new Error("Choose a private workspace host profile you own");
}

declare const __COD_HOST_BUILD__: string;

async function printEndpoint(directory: string, socketPath: string) {
  try {
    await assertPrivateProfile(directory);
    console.log(JSON.stringify(await inspectHostEndpoint(socketPath)));
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(
      `No ready Linux workspace host. Check systemctl --user status cod-workspace-host.service. ${reason}`,
    );
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const action = ["--endpoint", "--status", "--activate"].find(
    (option) => option === args[0],
  );
  const [directory, ...rest] = action ? args.slice(1) : args;
  if (process.platform !== "linux")
    throw new Error("The workspace host runs on Linux");
  if (
    !directory ||
    rest.length !== (action === "--activate" ? 1 : 0) ||
    !path.isAbsolute(directory)
  )
    throw new Error(
      "Usage: node dist/workspace-host.cjs [--endpoint|--status|--activate] /absolute/profile [expected-build]",
    );
  const socketPath = path.join(directory, "cod.sock");
  if (action === "--endpoint") return printEndpoint(directory, socketPath);
  if (action) {
    await assertPrivateProfile(directory);
    const update =
      action === "--activate"
        ? await activateHostUpdate(
            directory,
            socketPath,
            __COD_HOST_BUILD__,
            rest[0],
          )
        : await inspectHostUpdate(directory, socketPath, __COD_HOST_BUILD__);
    console.log(JSON.stringify(update));
    return;
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertPrivateProfile(directory);
  process.env.COD_DATA_DIR = directory;
  process.env.COD_SOCKET_PATH = socketPath;
  const runtime = new ApplicationOperations(directory);
  type Watcher = {
    chatDelta: boolean;
    visibleHistoryDelta: boolean;
    browserTabCommands: boolean;
    artifactPresentation: boolean;
    boundArtifactPresentation: boolean;
    reviewEditor?: ReviewEditorChecks;
    review?: ReturnType<typeof serveWorkspaceReview>;
    statePending?: boolean;
    revision?: number;
  };
  const watchers = new Map<Socket, Watcher>();
  const browserRequests = new Map<
    string,
    {
      workspace: string;
      desktop: Socket;
      request: OperationRequest;
      formPath?: string;
      claimed?: boolean;
      complete(error?: Error, result?: unknown): void;
    }
  >();
  const send = (connection: Socket, frame: string | Buffer) => {
    if (!connection.writable) return;
    const bytes = typeof frame === "string" ? Buffer.from(frame) : frame;
    if (connection.writableLength + bytes.length > maximumWorkspaceFrameBytes) {
      console.warn("Workspace watch closed: write limit exceeded", {
        queuedBytes: connection.writableLength,
        frameBytes: bytes.length,
      });
      connection.destroy();
      return;
    }
    connection.write(bytes);
  };
  const snapshots = new WatchSnapshots();
  function sendState(
    frame: Extract<WorkspaceHostFrame, { type: "state" }>,
    only?: Socket,
    periodic = false,
  ) {
    let encoded: ReturnType<WatchSnapshots["encode"]> | undefined;
    let legacy: Buffer | undefined;
    for (const [connection, watcher] of watchers) {
      if (only && only !== connection) continue;
      if (periodic) {
        watcher.statePending = connection.writableNeedDrain;
        if (watcher.statePending) continue;
      }
      if (watcher.revision === undefined) {
        send(
          connection,
          (legacy ??= Buffer.from(JSON.stringify(frame) + "\n")),
        );
        continue;
      }
      encoded ??= snapshots.encode(
        frame,
        periodic,
        maximumWorkspaceFrameBytes,
        watchers.size === 1 && watcher.chatDelta,
        watchers.size === 1 && watcher.visibleHistoryDelta,
      );
      send(
        connection,
        watcher.revision === encoded.base && encoded.patch
          ? encoded.patch
          : encoded.full,
      );
      watcher.revision = encoded.revision;
    }
  }
  const broadcast = (update: WorkspaceHostFrame) => {
    if (!watchers.size) return;
    const frame = JSON.stringify(update) + "\n";
    for (const connection of watchers.keys()) send(connection, frame);
  };
  let newestState: ReturnType<typeof runtime.snapshot>;
  let stateTimer: ReturnType<typeof setTimeout> | undefined;
  runtime.onDidChange = (value) => {
    if (!watchers.size) return;
    newestState = value;
    stateTimer ??= setTimeout(() => {
      stateTimer = undefined;
      // Only periodic snapshots are replaceable. Terminal events, commands,
      // replies and state with focus or follow instructions stay ordered.
      sendState(
        { type: "state", value: watchState(newestState) },
        undefined,
        true,
      );
    }, 50);
    stateTimer.unref();
  };
  runtime.onDidTerminal = (value) => broadcast({ type: "terminal", value });
  let ready: Promise<void> | undefined;
  const requireReady = () => {
    if (!ready) throw new Error("The workspace host is starting");
    return ready;
  };
  const pairedDesktop = async () => {
    const candidates = [...watchers].filter(
      ([connection]) => !connection.destroyed,
    );
    if (!candidates.length)
      throw new Error("Connect a Cod desktop to this Linux host");
    const eligible = (
      await Promise.all(
        candidates.map(async ([connection, capabilities]) =>
          (await capabilities.review?.hasAccess()) ? connection : undefined,
        ),
      )
    ).filter(
      (connection): connection is Socket =>
        !!connection && !connection.destroyed,
    );
    if (!eligible.length)
      throw new Error("Pair this Linux workspace with a Cod desktop");
    if (eligible.length > 1)
      throw new Error(
        "More than one paired desktop is connected. Disconnect the other desktop before continuing",
      );
    return eligible[0];
  };
  // Only the desktop can decide whether it is displaying this chat. Keep
  // the destination's selection until that desktop accepts the follow.
  const moveChat = async (
    id: string,
    workspace: string,
    follow: boolean,
    sourceConversation: unknown,
  ) => {
    const origin = runtime.conversationWorkspace(id);
    const activePane = origin.activePaneId;
    const moved = (await runtime.dispatch({
      op: "conversation.move",
      id,
      workspace,
      follow: false,
    })) as { paneId: string };
    if (
      follow &&
      (!sourceConversation || sourceConversation === id) &&
      activePane === moved.paneId
    )
      sendState({
        type: "state",
        value: watchState(runtime.snapshot(true)),
        follow: { fromWorkspace: origin.id, workspace, conversation: id },
      });
    return moved;
  };
  const dispatch = async (request: OperationRequest): Promise<unknown> => {
    await requireReady();
    if (request?.op === hostEndpointOperation)
      return { socketPath, build: __COD_HOST_BUILD__ };
    if (request?.op === "conversation.transfer")
      throw new Error(
        "Run conversation transfer on the desktop to move a saved Codex chat to Linux. Transfers from Linux are unavailable.",
      );
    if (request?.op === "review.close") {
      const id = requiredString(request, "id");
      const desktop = await pairedDesktop();
      const editor = watchers.get(desktop)?.reviewEditor;
      if (!editor)
        throw new Error(
          "Update the paired Cod desktop to check the Review editor",
        );
      return editor.request(
        id,
        (question) =>
          send(
            desktop,
            JSON.stringify({
              type: "review-editor-check",
              ...question,
            } satisfies WorkspaceHostFrame) + "\n",
          ),
        (held) => runtime.closeReview(id, held),
      );
    }
    const tabCommand = isBrowserTabCommand(request?.op);
    if (
      tabCommand ||
      request?.op === "browser.open" ||
      request?.op === "page.open"
    ) {
      const bound = request.op === "page.open";
      const conversation = bound
        ? requiredString(request, "conversation")
        : undefined;
      const refresh =
        bound && (request.refresh === true || request.refresh === "true");
      if (
        bound &&
        request.refresh !== undefined &&
        ![true, false, "true", "false"].includes(request.refresh as boolean)
      )
        throw new Error("refresh must be true or false");
      if (typeof request.url === "string" && request.url.length > 16_384)
        throw new Error("Browser address is too long");
      const fileUrl =
        !tabCommand &&
        typeof request.url === "string" &&
        /^file:/i.test(request.url)
          ? new URL(request.url)
          : undefined;
      if (fileUrl && (fileUrl.host || fileUrl.search || fileUrl.hash))
        throw new Error("Choose an HTML or PDF file in the workspace");
      const url =
        tabCommand || bound || fileUrl
          ? undefined
          : workspaceBrowserUrl(request.url);
      const workspace = runtime
        .snapshot(true)
        .workspaces.find((item) =>
          tabCommand
            ? item.panes.some(
                (pane) =>
                  pane.kind === "browser" && pane.browserId === request.id,
              )
            : item.id === request.workspace,
        );
      if (tabCommand && !workspace)
        throw new Error(`Unknown browser: ${request.id}`);
      if (!workspace)
        throw new Error("Choose an open Linux workspace for this page");
      if (typeof request.conversation === "string") {
        const origin = (await runtime.dispatch({
          op: "context",
          conversation: request.conversation,
        })) as { workspace: { id: string } };
        if (origin.workspace.id !== workspace.id)
          throw new Error(
            "Open the page in the conversation’s Linux workspace",
          );
      }
      const desktop = await pairedDesktop();
      const capabilities = watchers.get(desktop);
      if (
        !(bound
          ? capabilities?.boundArtifactPresentation
          : fileUrl
            ? capabilities?.artifactPresentation
            : capabilities?.browserTabCommands)
      )
        throw new Error(
          "Update and reconnect the paired Cod desktop to use browser commands",
        );
      const artifactPath = bound
        ? requiredString(request, "path")
        : fileUrl
          ? fileURLToPath(fileUrl)
          : undefined;
      const artifact = artifactPath
        ? await resolveWorkspaceArtifact(
            workspace.folders,
            artifactPath,
            bound ? "page" : "preview",
          )
        : undefined;
      if (browserRequests.size >= 16)
        throw new Error(
          "The paired desktop has too many pending browser requests",
        );
      if (
        request.focus !== undefined &&
        ![true, false, "true", "false"].includes(request.focus as boolean)
      )
        throw new Error("focus must be true or false");
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const complete = (error?: Error, result?: unknown) => {
          clearTimeout(timer);
          browserRequests.delete(id);
          if (error) reject(error);
          else resolve(result);
        };
        const timer = setTimeout(
          () =>
            complete(
              new Error("The paired desktop did not confirm the browser tab"),
            ),
          29_000,
        );
        browserRequests.set(id, {
          workspace: workspace.id,
          desktop,
          request,
          formPath: bound ? artifact : undefined,
          complete,
        });
        send(
          desktop,
          JSON.stringify(
            tabCommand
              ? ({
                  type: "browser-command",
                  id,
                  workspace: workspace.id,
                  request,
                } satisfies WorkspaceHostFrame)
              : ({
                  type: "browser-presentation",
                  id,
                  workspace: workspace.id,
                  ...(artifact
                    ? { artifact, conversation, refresh: refresh || undefined }
                    : { url: url! }),
                } satisfies WorkspaceHostFrame),
          ) + "\n",
        );
      });
    }
    if (request?.op === "workspace-host.browser-reply") {
      const pending = browserRequests.get(String(request.id));
      if (!pending || pending.desktop.destroyed || pending.claimed)
        throw new Error("The desktop browser request has expired");
      pending.claimed = true;
      if (!(await watchers.get(pending.desktop)?.review?.hasAccess())) {
        const error = new Error("Browser presentation pairing was revoked");
        pending.complete(error);
        throw error;
      }
      if (request.accepted !== true) {
        pending.complete(
          new Error(
            typeof request.error === "string"
              ? request.error
              : "The paired desktop could not open the browser tab",
          ),
        );
        return null;
      }
      if (isBrowserTabCommand(pending.request.op)) {
        pending.complete(undefined, request.result);
        return null;
      }
      try {
        const result = await runtime.placeDesktopBrowser(
          {
            ...pending.request,
            browserId: request.browserId,
            paneId: request.paneId,
            workspace: pending.workspace,
            focus:
              request.focus === true &&
              (pending.request.focus === undefined
                ? pending.request.besideConversation === undefined
                : pending.request.focus === true ||
                  pending.request.focus === "true"),
          },
          pending.formPath,
        );
        // The next command can inspect or close the tab immediately. Send the
        // new ownership snapshot first on the same watch stream.
        sendState(
          {
            type: "state",
            value: watchState(runtime.snapshot(true)),
            focusBrowser:
              request.focus === true &&
              (pending.request.focus === true ||
                pending.request.focus === "true")
                ? result.id
                : undefined,
          },
          pending.desktop,
        );
        pending.complete(undefined, {
          ...(request.browser as object),
          ...result,
        });
        return result;
      } catch (error) {
        pending.complete(
          error instanceof Error
            ? error
            : new Error("Could not attach the browser tab"),
        );
        throw error;
      }
    }
    if (request?.op === "workspace-host.browser-pane") {
      const pane = runtime
        .snapshot(true)
        .workspaces.find((item) => item.id === request.workspace)
        ?.panes.find((item) => item.id === request.id);
      if (pane?.kind !== "browser" || pane.browserId !== request.browserId)
        throw new Error(`Unknown browser: ${request.browserId}`);
      return pane;
    }
    if (request?.op === "workspace-host.browser-place")
      return runtime.placeDesktopBrowser(request);
    if (request?.op === "conversation.move" && request.sourceConversation)
      return moveChat(
        requiredString(request, "id"),
        requiredString(request, "workspace"),
        workspaceFlag(request, "follow") ?? true,
        request.sourceConversation,
      );
    const mayFocus = () =>
      !request.sourceConversation ||
      request.sourceConversation === runtime.activeConversationId;
    if (request?.op === "workspace.create" && !mayFocus())
      return runtime.dispatch({ ...request, focus: false });
    if (request?.op !== "workspace.prepare") return runtime.dispatch(request);
    const task = workspacePreparation(request, "linux");
    if (task.location !== "linux")
      throw new Error("This command runs on the Linux workspace host");

    const origin = task.conversation
      ? runtime.conversationWorkspace(task.conversation)
      : undefined;
    const activePane = origin?.activePaneId;
    const focus = task.focus && mayFocus();
    const prepared = (await runtime.dispatch({
      op: "workspace.prepare",
      ...task,
    })) as PreparedWorkspace;
    if (origin && task.conversation) {
      await moveChat(
        task.conversation,
        prepared.id,
        task.focus !== false && activePane === origin.activePaneId,
        request.sourceConversation,
      );
    } else if ((focus && mayFocus()) || !runtime.activeWorkspaceId) {
      await runtime.dispatch({ op: "workspace.focus", id: prepared.id });
    }
    return { ...prepared, location: task.location };
  };
  runtime.openDesktopBrowser = dispatch;
  const server = await startCommandSocket(
    socketPath,
    dispatch,
    async (connection, request) => {
      await requireReady();
      if (connection.destroyed) return;
      const providers = Object.fromEntries(
        await Promise.all(
          providerIds.map(
            async (id) => [id, await providerReadiness(id)] as const,
          ),
        ),
      );
      if (connection.destroyed) return;
      const capabilities: Watcher = {
        chatDelta: request.chatDelta === true,
        visibleHistoryDelta: request.visibleHistoryDelta === true,
        revision: request.stateDelta === true ? 0 : undefined,
        browserTabCommands: request.browserTabCommands === true,
        artifactPresentation: request.artifactPresentation === true,
        boundArtifactPresentation: request.boundArtifactPresentation === true,
      };
      watchers.set(connection, capabilities);
      connection.on("drain", () => {
        if (!capabilities.statePending) return;
        capabilities.statePending = false;
        // A scheduled broadcast will already include newer changes.
        if (!stateTimer && connection.writable)
          sendState(
            { type: "state", value: watchState(runtime.snapshot(true)) },
            connection,
            true,
          );
      });
      connection.once("close", () => {
        watchers.delete(connection);
        if (!watchers.size) snapshots.reset();
        capabilities.reviewEditor?.disconnect();
        for (const pending of browserRequests.values())
          if (pending.desktop === connection)
            pending.complete(
              new Error(
                "The paired desktop disconnected before confirming the page",
              ),
            );
      });
      newestState = runtime.snapshot(true);
      sendState(
        {
          type: "state",
          value: watchState(newestState),
          providers,
          explicitChatTurns: true,
          replaceBrowserLauncher: true,
          workspacePins: true,
        },
        connection,
      );
      if (request.review === true) {
        if (request.reviewEditor === true)
          capabilities.reviewEditor = new ReviewEditorChecks();
        capabilities.review = serveWorkspaceReview(
          connection,
          directory,
          (frame) => send(connection, JSON.stringify(frame) + "\n"),
          async (operation) => {
            if (
              operation.op === "workspace-host.review-editor-ready" &&
              capabilities.reviewEditor
            )
              return capabilities.reviewEditor.acknowledge(
                requiredString(operation, "challenge"),
                operation.ready === true,
                () => !connection.destroyed,
              );
            if (
              operation.op === "workspace-host.artifact-submit" ||
              operation.op === "workspace-host.artifact-status"
            )
              return runtime.hostArtifactResponse(operation);
            if (operation.op !== "workspace-host.artifact-read")
              return runtime.dispatch(operation, true);
            if (
              typeof operation.workspace !== "string" ||
              typeof operation.entry !== "string" ||
              typeof operation.reference !== "string"
            )
              throw new Error("Artifact asset is unavailable");
            return runtime.readWorkspaceArtifact(
              operation.workspace,
              operation.entry,
              operation.reference,
              operation.cursor,
            );
          },
        );
      }
    },
  );
  ready = runtime.initialize();

  const shutdown = async () => {
    for (const connection of watchers.keys()) connection.end();
    server.close();
    await ready;
    await runtime.shutdown();
  };
  try {
    await ready;
  } catch (error) {
    server.close();
    throw error;
  }

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void shutdown().catch(report);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function report(error: unknown): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(message + "\n", () => process.exit(1));
});
