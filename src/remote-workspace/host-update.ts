import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { workspaceDatabaseFile } from "../application/sqlite-state-rows";
import { invokeCommand } from "../command-client";
import { hasRunningBackground } from "../conversation-actions";
import type { AppState } from "../types";
import { isWorkspaceHostBuild, type WorkspaceHostUpdate } from "./protocol";

export const hostEndpointOperation = "workspace-host.endpoint";
const service = "cod-workspace-host.service";
const endpointTimeoutMs = 1_500;
const execute = promisify(execFile);

export async function inspectHostEndpoint(
  socketPath: string,
  timeoutMs = endpointTimeoutMs,
) {
  const socket = await lstat(socketPath);
  if (
    !socket.isSocket() ||
    socket.uid !== process.getuid?.() ||
    (socket.mode & 0o077) !== 0
  )
    throw new Error("The workspace host socket is not private");
  const reply = (await invokeCommand(
    socketPath,
    { op: hostEndpointOperation },
    { timeoutMs },
  )) as { socketPath?: unknown; build?: unknown } | null;
  if (reply?.socketPath !== socketPath)
    throw new Error("The socket did not identify the workspace host");
  return {
    socketPath,
    ...(isWorkspaceHostBuild(reply.build) && { build: reply.build }),
  };
}

async function present(file: string) {
  return lstat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );
}

export async function inspectHostUpdate(
  directory: string,
  socketPath: string,
  build: string,
): Promise<WorkspaceHostUpdate> {
  const endpoint = await inspectHostEndpoint(socketPath);
  if (endpoint.build === build) return { state: "current", build };
  if (
    (await present(path.join(directory, "state.json"))) &&
    !(await present(path.join(directory, workspaceDatabaseFile)))
  )
    return { state: "legacy-profile" };
  const state = (await invokeCommand(socketPath, { op: "state" })) as AppState;
  return {
    state: "staged",
    build,
    activeBuild: endpoint.build,
    agents: state.conversations.filter(
      (chat) =>
        ["working", "waiting", "starting"].includes(chat.status) ||
        hasRunningBackground(chat),
    ).length,
    terminals: [...state.terminals, ...(state.quickTerminals ?? [])].filter(
      (terminal) => ["running", "starting"].includes(terminal.status),
    ).length,
  };
}

export async function activateHostUpdate(
  directory: string,
  socketPath: string,
  build: string,
  expectedBuild: unknown,
): Promise<WorkspaceHostUpdate> {
  if (expectedBuild !== build)
    throw new Error("The staged host build changed. Review the update again.");
  const options = { timeout: 15_000, maxBuffer: 8_192 };
  const { stdout } = await execute(
    "systemctl",
    ["--user", "show", "--property=FragmentPath", "--value", service],
    options,
  );
  const home = path.resolve(directory, "../../..");
  const managed = path.join(home, ".config/systemd/user", service);
  const info = await lstat(managed);
  const command = 'ExecStart="%h/.local/bin/cod-workspace-host" serve';
  if (
    stdout.trim() !== managed ||
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (await readFile(managed, "utf8"))
      .split("\n")
      .filter((line) => line.trim().startsWith("ExecStart="))
      .map((line) => line.trim())
      .join("\n") !== command
  )
    throw new Error("The systemd user service was not installed by Cod.");
  const update = await inspectHostUpdate(directory, socketPath, build);
  if (update.state !== "staged" || update.agents || update.terminals)
    return update;
  await execute("systemctl", ["--user", "restart", service], options);
  // systemd has started the process, but the workspace and socket can still be initializing.
  const deadline = performance.now() + 12_000;
  for (
    let remaining = deadline - performance.now();
    remaining > 0;
    remaining = deadline - performance.now()
  ) {
    const running = await inspectHostEndpoint(
      socketPath,
      Math.min(remaining, endpointTimeoutMs),
    ).catch(() => undefined);
    if (running?.build === build) return { state: "current", build };
    await delay(Math.max(0, Math.min(250, deadline - performance.now())));
  }
  throw new Error(
    "The staged host build did not become active in time. Reconnect after checking the host service.",
  );
}
