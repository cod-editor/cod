import {
  messengerServerName,
  messengerTokenVariable,
  messengerToolName,
  type MessengerMcpConfig,
} from "../messenger.ts";
import { object } from "./transport.ts";

export type ManagedCodexStop = {
  sourcePath: string;
  command: string;
};

export type CodexMessengerReadiness =
  | "ready"
  | "tool-unavailable"
  | "stop-unavailable"
  | "stop-untrusted"
  | "stop-stale";

export class StaleCodexMessengerStopError extends Error {}

const exactList = (value: unknown, expected: readonly string[]) =>
  Array.isArray(value) &&
  value.length === expected.length &&
  value.every((part, index) => part === expected[index]);

export function codexMessengerReadiness(
  configReply: unknown,
  inventoryReply: unknown,
  hooksReply: unknown,
  cwd: string,
  mcp: MessengerMcpConfig,
  stop: ManagedCodexStop,
): CodexMessengerReadiness {
  const resolved = object(
    object(object(object(configReply).config).mcp_servers)[messengerServerName],
  );
  const env = object(resolved.env);
  if (
    resolved.enabled === false ||
    resolved.url != null ||
    resolved.command !== mcp.command ||
    !exactList(resolved.args, mcp.args) ||
    !exactList(resolved.env_vars, [messengerTokenVariable]) ||
    Object.keys(env).length !== 2 ||
    env.ELECTRON_RUN_AS_NODE !== "1" ||
    env.COD_SOCKET_PATH !== mcp.env.COD_SOCKET_PATH ||
    !exactList(resolved.enabled_tools, [messengerToolName]) ||
    object(object(resolved.tools)[messengerToolName]).approval_mode !==
      "approve"
  )
    return "tool-unavailable";

  const inventory = object(inventoryReply);
  const servers = Array.isArray(inventory.data)
    ? inventory.data
        .map(object)
        .filter(({ name }) => name === messengerServerName)
    : [];
  const server = servers[0];
  if (
    servers.length !== 1 ||
    !server ||
    inventory.nextCursor ||
    server.runtimeStatus !== "connected" ||
    server.environmentId != null ||
    server.pluginId != null ||
    server.httpOrigin != null ||
    server.toolsError ||
    object(object(server.tools)[messengerToolName]).name !== messengerToolName
  )
    return "tool-unavailable";

  const byWorkspace = object(hooksReply).data;
  const entries = Array.isArray(byWorkspace)
    ? byWorkspace.map(object).filter((entry) => entry.cwd === cwd)
    : [];
  const entry = entries[0];
  if (
    entries.length !== 1 ||
    !entry ||
    !Array.isArray(entry.errors) ||
    entry.errors.length ||
    !Array.isArray(entry.hooks)
  )
    return "stop-unavailable";
  const hooks = entry.hooks
    .map(object)
    .filter(
      (hook) =>
        hook.eventName === "stop" &&
        hook.handlerType === "command" &&
        hook.command === stop.command &&
        hook.sourcePath === stop.sourcePath &&
        hook.matcher === null &&
        hook.async === false &&
        hook.enabled === true,
    );
  const hook = hooks[0];
  if (hooks.length !== 1 || !hook) return "stop-unavailable";
  return hook.trustStatus === "trusted" &&
    typeof hook.currentHash === "string" &&
    /^sha256:[a-f0-9]{64}$/.test(hook.currentHash)
    ? "ready"
    : "stop-untrusted";
}
