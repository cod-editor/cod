import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { CommandSocketError, invokeCommand } from "../command-client";
import type { AppState, OperationRequest } from "../types";
import { providerIds } from "../providers/types";
import {
  canUsePairedDesktop,
  isWorkspaceHostBuild,
  maximumWorkspaceFrameBytes,
  unconfirmedRemoteSend,
  workspaceBrowserUrl,
  isWorkspaceArtifactPath,
  type HostProviders,
  type WorkspaceHostFrame,
  type WorkspaceHostUpdate,
  type WorkspaceHostSelection,
  type WorkspaceHostTarget,
} from "./protocol";
import { WorkspaceHostError, workspaceSshError } from "./recovery-error";
import { chatBase, restoreSnapshot, type StateDelta } from "./watch";
import { signWorkspaceReview } from "./review-signature";
import { validWorkspaceSocket } from "./target";

const sshOptions = [
  "-T",
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=yes",
  "-o",
  "ForwardAgent=no",
  "-o",
  "ForwardX11=no",
  "-o",
  "ControlMaster=no",
  "-o",
  "ControlPath=none",
  "-o",
  "PermitLocalCommand=no",
  "-o",
  "ConnectTimeout=10",
];

async function discoverWorkspaceSocket(
  alias: string,
  signal?: AbortSignal,
): Promise<string> {
  let output: string;
  try {
    const result = await promisify(execFile)(
      "/usr/bin/ssh",
      [
        ...sshOptions,
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "RemoteCommand=none",
        alias,
        'exec "$HOME/.local/bin/cod-workspace-host" endpoint',
      ],
      { signal, timeout: 12_000, maxBuffer: 4_096, killSignal: "SIGKILL" },
    );
    output = result.stdout;
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as { code?: unknown; stderr?: string };
    if (failure.code === 127)
      throw new Error(
        `Set up the Cod workspace host on "${alias}" first. See the Linux workspace host setup in the Cod guide.`,
      );
    throw workspaceSshError("discovery", failure);
  }
  let response: { socketPath?: unknown } | null;
  try {
    response = JSON.parse(output);
  } catch {
    response = null;
  }
  if (!validWorkspaceSocket(response?.socketPath))
    throw new WorkspaceHostError(
      "The Linux workspace host returned an invalid endpoint. Check the service before reconnecting.",
    );
  return response.socketPath;
}

export async function workspaceHostUpdate(
  selection: WorkspaceHostSelection,
  expectedBuild?: unknown,
): Promise<WorkspaceHostUpdate> {
  // Management applies only to the default user service, not a custom socket.
  if (selection.socketPath) return { state: "installer-required" };
  if (expectedBuild !== undefined && !isWorkspaceHostBuild(expectedBuild))
    throw new Error("Review the staged host build before restarting.");
  const command =
    'exec "$HOME/.local/bin/cod-workspace-host" ' +
    (expectedBuild === undefined ? "status" : "activate " + expectedBuild);
  const result = await promisify(execFile)(
    "/usr/bin/ssh",
    [
      ...sshOptions,
      "-o",
      "ClearAllForwardings=yes",
      "-o",
      "RemoteCommand=none",
      selection.alias,
      command,
    ],
    { timeout: 30_000, maxBuffer: 8_192, killSignal: "SIGKILL" },
  ).catch((error: { code?: unknown; stderr?: string }) => {
    if (expectedBuild === undefined && (error.code === 2 || error.code === 127))
      return undefined;
    throw workspaceSshError(
      expectedBuild === undefined ? "update-check" : "update-restart",
      error,
    );
  });
  if (!result) return { state: "installer-required" };
  let value: WorkspaceHostUpdate | undefined;
  try {
    value = JSON.parse(result.stdout);
  } catch {
    // Invalid output follows the same recovery path as an unsupported response.
  }
  if (value?.state === "legacy-profile") return { state: value.state };
  if (value?.state === "current" && isWorkspaceHostBuild(value.build))
    return { state: value.state, build: value.build };
  if (
    value?.state === "staged" &&
    isWorkspaceHostBuild(value.build) &&
    (value.activeBuild === undefined ||
      isWorkspaceHostBuild(value.activeBuild)) &&
    Number.isSafeInteger(value.agents) &&
    value.agents >= 0 &&
    Number.isSafeInteger(value.terminals) &&
    value.terminals >= 0
  )
    return {
      state: value.state,
      build: value.build,
      activeBuild: value.activeBuild,
      agents: value.agents,
      terminals: value.terminals,
    };
  throw new WorkspaceHostError(
    "Cod could not read the Linux host update status. Check the host version and try again.",
  );
}

function readHostProviders(value: unknown): HostProviders {
  const providers: HostProviders = {};
  if (!value || typeof value !== "object") return providers;
  const reported = value as Record<string, unknown>;
  for (const id of providerIds) {
    const readiness = reported[id];
    if (
      readiness === "ready" ||
      readiness === "missing-cli" ||
      readiness === "missing-sdk"
    )
      providers[id] = readiness;
  }
  return providers;
}

const startsHostChat = new Set([
  "conversation.start",
  "conversation.create",
  "conversation.send",
  "conversation.retry-post",
  "conversation.queue-resume",
  "review.submit",
  "review.deliver",
  "workspace-host.artifact-submit",
]);

export interface HostLink {
  selection: WorkspaceHostSelection;
  // Shared with the watch decoder. Local selection and edits belong in the desktop view.
  state: Readonly<AppState>;
  connected: boolean;
  reviewAccess: boolean;
  replaceBrowserLauncher?: true;
  workspacePins?: true;
  providers: HostProviders;
  chatReady: boolean;
  invoke(request: OperationRequest): Promise<unknown>;
  close(): void;
}

export async function attachWorkspaceHost(
  selection: WorkspaceHostSelection,
  update: (
    link: HostLink,
    frame?: WorkspaceHostFrame,
    previous?: AppState,
    failure?: WorkspaceHostError,
  ) => void,
  signal?: AbortSignal,
): Promise<HostLink> {
  signal?.throwIfAborted();
  const target: WorkspaceHostTarget = {
    ...selection,
    socketPath:
      selection.socketPath ??
      (await discoverWorkspaceSocket(selection.alias, signal)),
  };
  signal?.throwIfAborted();
  // A short private directory also leaves room in the Unix socket path limit.
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-ssh-"));
  const socketPath = path.join(directory, "s");
  const ssh = spawn(
    "/usr/bin/ssh",
    [
      "-N",
      "-C",
      ...sshOptions,
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=2",
      "-L",
      socketPath + ":" + target.socketPath,
      target.alias,
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let diagnostics = "";
  ssh.stderr.setEncoding("utf8").on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-2048);
  });
  let stream: Socket | undefined;
  let link: HostLink | undefined;
  let stopped = false;
  let rejectInitial: ((error: Error) => void) | undefined;
  let pendingReview:
    | {
        id: number;
        complete(
          frame: Extract<WorkspaceHostFrame, { type: "review-reply" }>,
        ): void;
        unconfirmed(): void;
      }
    | undefined;
  const close = () => {
    if (stopped) return;
    stopped = true;
    pendingReview?.unconfirmed();
    stream?.destroy();
    if (ssh.pid && ssh.exitCode === null && ssh.signalCode === null)
      ssh.kill("SIGTERM");
    void rm(directory, { recursive: true, force: true }).catch(() => {});
  };
  let initialFailure: WorkspaceHostError | undefined;
  const fail = (error: string | WorkspaceHostError, retryable = false) => {
    if (stopped) return;
    initialFailure =
      typeof error === "string"
        ? new WorkspaceHostError(error, undefined, retryable)
        : error;
    close();
    rejectInitial?.(initialFailure);
    if (link) {
      // SSH details can include private aliases and paths. Log only the
      // fixed failure category or the local protocol error.
      console.warn(
        "Linux workspace disconnected:",
        typeof error === "string" ? error : "SSH tunnel failed",
      );
      link.connected = false;
      update(link, undefined, undefined, initialFailure);
    }
  };
  const cancel = () => fail("Connection canceled");
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  ssh.once("error", (error) =>
    fail(workspaceSshError("tunnel", error as NodeJS.ErrnoException)),
  );
  ssh.once("close", (code, signal) =>
    fail(workspaceSshError("tunnel", { code, signal, stderr: diagnostics })),
  );

  const deadline = Date.now() + 12000;
  try {
    while (true) {
      signal?.throwIfAborted();
      if (initialFailure) throw initialFailure;
      const ready = await lstat(socketPath)
        .then((entry) => entry.isSocket())
        .catch((error) => {
          if (error.code === "ENOENT") return false;
          throw error;
        });
      signal?.throwIfAborted();
      if (initialFailure) throw initialFailure;
      if (ready) break;
      if (Date.now() >= deadline)
        throw workspaceSshError("tunnel", {
          code: "ETIMEDOUT",
          stderr: diagnostics,
        });
      await delay(40);
    }
    return await new Promise<HostLink>((resolve, reject) => {
      rejectInitial = reject;
      const timeout = setTimeout(
        () =>
          fail(
            "SSH connected, but the Linux workspace did not respond. Check the host service and reconnect.",
            true,
          ),
        12_000,
      );
      const connection = connect(socketPath);
      stream = connection;
      connection.setEncoding("utf8");
      let chunks: string[] = [];
      let bytes = 0;
      let snapshot: Extract<WorkspaceHostFrame, { type: "state" }> | undefined;
      let chat: ReturnType<typeof chatBase>;
      let nextReviewId = 0;
      let reviewQueue: Promise<unknown> = Promise.resolve();
      let reviewNegotiation: ReturnType<typeof setTimeout> | undefined;
      const accept = () => {
        if (link && rejectInitial) {
          clearTimeout(reviewNegotiation);
          rejectInitial = undefined;
          resolve(link);
        }
      };
      const invokeReview = (request: OperationRequest) => {
        const next = reviewQueue
          .catch(() => undefined)
          .then(() => {
            if (stopped || !link?.connected)
              throw new Error("Reconnect to the Linux workspace first");
            if (!link.reviewAccess)
              throw new Error(
                request.op.startsWith("file.")
                  ? "Pair this desktop to browse files on the Linux host."
                  : "Pair this desktop to use remote review and approvals",
              );
            return new Promise<unknown>((resolve, reject) => {
              const id = ++nextReviewId;
              const unconfirmed = () => {
                clearTimeout(deadline);
                pendingReview = undefined;
                reject(
                  new CommandSocketError(
                    request.op === "conversation.send"
                      ? unconfirmedRemoteSend
                      : "The host did not confirm this operation. Check the host state before retrying.",
                    true,
                  ),
                );
              };
              const deadline = setTimeout(
                () => {
                  unconfirmed();
                  fail(
                    "The Linux workspace stopped responding to review requests",
                  );
                },
                request.op === "conversation.accept-transfer" &&
                  request.phase === undefined &&
                  request.transferId !== undefined
                  ? 120_000
                  : 30_000,
              );
              pendingReview = {
                id,
                unconfirmed,
                complete(frame) {
                  clearTimeout(deadline);
                  pendingReview = undefined;
                  if (typeof frame.error === "string")
                    reject(new Error(frame.error));
                  else resolve(frame.result);
                },
              };
              connection.write(
                JSON.stringify({ type: "review-command", id, request }) + "\n",
              );
            });
          });
        reviewQueue = next;
        return next;
      };
      connection.on("connect", () =>
        connection.write(
          JSON.stringify({
            op: "workspace.watch",
            stateDelta: true,
            chatDelta: true,
            visibleHistoryDelta: true,
            browserPresentation: true,
            browserTabCommands: true,
            artifactPresentation: true,
            boundArtifactPresentation: true,
            ...(target.publicKey ? { review: true, reviewEditor: true } : {}),
          }) + "\n",
        ),
      );
      connection.on("data", (chunk: string) => {
        // A large initial snapshot can take longer than the SSH handshake.
        if (!link) timeout.refresh();
        for (let start = 0; start < chunk.length;) {
          const end = chunk.indexOf("\n", start);
          const part = chunk.slice(start, end < 0 ? undefined : end);
          bytes += Buffer.byteLength(part);
          if (bytes > maximumWorkspaceFrameBytes) {
            fail("The remote workspace state exceeds the allowed size");
            return;
          }
          chunks.push(part);
          if (end < 0) return;
          let frame: WorkspaceHostFrame | StateDelta;
          try {
            frame = JSON.parse(chunks.join(""));
          } catch {
            fail("The Linux workspace sent an invalid state frame");
            return;
          }
          start = end + 1;
          chunks = [];
          bytes = 0;
          if (frame?.type === "state-delta") {
            try {
              frame = restoreSnapshot(
                snapshot,
                frame,
                maximumWorkspaceFrameBytes,
                chat,
              );
            } catch {
              fail("The Linux workspace needs a fresh snapshot.", true);
              return;
            }
          }
          if (
            frame?.type === "state" &&
            Array.isArray(frame.value?.workspaces)
          ) {
            snapshot = frame;
            chat = chatBase(frame, chat);
            if (link) {
              const previous = link.state;
              link.state = frame.value;
              update(link, frame, previous);
            } else {
              clearTimeout(timeout);
              const explicitChatTurns = frame.explicitChatTurns === true;
              link = {
                selection,
                state: frame.value,
                connected: true,
                reviewAccess: false,
                replaceBrowserLauncher:
                  frame.replaceBrowserLauncher === true ? true : undefined,
                workspacePins: frame.workspacePins === true ? true : undefined,
                providers: readHostProviders(frame.providers),
                chatReady: explicitChatTurns,
                close,
                async invoke(request) {
                  if (
                    this.connected &&
                    !this.chatReady &&
                    startsHostChat.has(request.op)
                  )
                    throw new Error(
                      `Update the Cod workspace host on "${selection.alias}" and reconnect to send new chat messages.`,
                    );
                  if (
                    canUsePairedDesktop(request) &&
                    (request.op !== "conversation.send" || this.reviewAccess)
                  )
                    return invokeReview(request);
                  if (!this.connected || stopped)
                    throw new Error("Reconnect to the Linux workspace first");
                  try {
                    return await invokeCommand(socketPath, request);
                  } catch (error) {
                    if (request.op.startsWith("workspace-host.browser-"))
                      throw error;
                    if (error instanceof CommandSocketError && error.sent)
                      throw new Error(
                        request.op === "conversation.send"
                          ? unconfirmedRemoteSend
                          : "The host did not confirm this operation. Check its state before retrying.",
                      );
                    throw error;
                  }
                },
              };
              if (target.publicKey)
                reviewNegotiation = setTimeout(accept, 9000);
              else accept();
            }
          } else if (frame?.type === "terminal" && link) update(link, frame);
          else if (
            frame?.type === "browser-command" &&
            link &&
            link.reviewAccess &&
            typeof frame.id === "string" &&
            typeof frame.workspace === "string"
          )
            update(link, frame);
          else if (frame?.type === "browser-presentation" && link) {
            if (!link.reviewAccess) continue;
            if (
              typeof frame.id !== "string" ||
              typeof frame.workspace !== "string"
            )
              continue;
            try {
              if (frame.artifact !== undefined) {
                if (
                  !isWorkspaceArtifactPath(frame.artifact) ||
                  frame.url !== undefined ||
                  (frame.conversation !== undefined &&
                    (!/\.html?$/i.test(frame.artifact) ||
                      typeof frame.conversation !== "string" ||
                      !frame.conversation ||
                      frame.conversation.length > 256)) ||
                  (frame.refresh !== undefined &&
                    (typeof frame.refresh !== "boolean" || !frame.conversation))
                )
                  continue;
              } else {
                if (
                  frame.conversation !== undefined ||
                  frame.refresh !== undefined
                )
                  continue;
                frame.url = workspaceBrowserUrl(frame.url);
              }
            } catch {
              continue;
            }
            update(link, frame);
          } else if (
            frame?.type === "review-editor-check" &&
            link?.reviewAccess &&
            typeof frame.challenge === "string" &&
            typeof frame.reviewId === "string"
          ) {
            update(link, frame);
          } else if (
            frame?.type === "review-challenge" &&
            link &&
            target.publicKey &&
            rejectInitial
          ) {
            void signWorkspaceReview(target.publicKey, frame.value).then(
              (signature) => {
                if (!stopped && rejectInitial)
                  connection.write(
                    JSON.stringify({ type: "review-proof", signature }) + "\n",
                  );
              },
              accept,
            );
          } else if (frame?.type === "review-access" && link) {
            link.reviewAccess = frame.value === true;
            accept();
            update(link, frame);
          } else if (
            frame?.type === "review-reply" &&
            pendingReview?.id === frame.id
          ) {
            pendingReview.complete(frame);
          } else {
            fail(
              "This socket is not a compatible Cod workspace host. Check the socket and host version, then reconnect.",
            );
            return;
          }
        }
      });
      connection.once("error", () =>
        fail(
          "SSH connected, but Cod could not reach the workspace service. Check the service and its socket, then reconnect.",
          true,
        ),
      );
      connection.once("close", () => {
        clearTimeout(timeout);
        clearTimeout(reviewNegotiation);
        fail("The workspace connection closed", true);
      });
    });
  } catch (error) {
    close();
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }
}
