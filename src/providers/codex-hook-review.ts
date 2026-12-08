import path from "node:path";
import { realpath } from "node:fs/promises";
import { resolveProviderExecutable } from "../provider-executables.ts";
import { object, RpcTransport, string } from "./transport.ts";

export interface CodexHook {
  key: string;
  hash: string;
  event: string;
  source: string;
  path: string;
  handler: string;
  target: string;
  matcher?: string;
  status: string;
  enabled: boolean;
  managed: boolean;
}

export interface CodexHookReviewRow extends Omit<CodexHook, "key" | "hash"> {
  approval?: string;
}

export interface CodexHookReviewView {
  rows: CodexHookReviewRow[];
  notice?: string;
}

export function codexHookInventory(value: unknown, cwd: string): CodexHook[] {
  const { data } = object(value);
  if (!Array.isArray(data) || data.length !== 1)
    throw new Error("Codex did not return this project's hook inventory.");
  const entry = object(data[0]);
  if (entry.cwd !== cwd || !Array.isArray(entry.hooks))
    throw new Error("Codex returned hooks for a different directory.");
  if (Array.isArray(entry.errors) && entry.errors.length)
    throw new Error("Codex could not read this project's hook configuration.");
  return entry.hooks.map((item) => {
    const hook = object(item);
    const handler = string(hook.handlerType) ?? "Unknown";
    const server = string(hook.server);
    const tool = string(hook.tool);
    return {
      key: string(hook.key) ?? "",
      hash: string(hook.currentHash) ?? "",
      event: string(hook.eventName) || "Unknown event",
      source: string(hook.source) || "Unknown source",
      path: string(hook.sourcePath) ?? "",
      handler,
      target:
        handler === "command"
          ? (string(hook.command) ?? "")
          : handler === "mcpTool" && server && tool
            ? `${server} / ${tool}`
            : "",
      matcher: string(hook.matcher),
      status: string(hook.trustStatus) ?? "unknown",
      enabled: hook.enabled === true,
      managed: hook.isManaged !== false,
    };
  });
}

export function canApproveCodexHook(hook: CodexHook) {
  return (
    hook.enabled &&
    !hook.managed &&
    (hook.status === "untrusted" || hook.status === "modified") &&
    !!(hook.key && hook.path && hook.target) &&
    /^[a-f0-9]{64}$/.test(hook.hash.replace(/^sha256:/, ""))
  );
}

export function verifyCodexHookReview(
  reviewed: CodexHook,
  inventory: CodexHook[],
) {
  const matches = inventory.filter(({ key }) => key === reviewed.key);
  if (
    matches.length !== 1 ||
    !canApproveCodexHook(matches[0]) ||
    JSON.stringify(matches[0]) !== JSON.stringify(reviewed)
  )
    throw new Error(
      "This hook changed. Review the current details before approving it.",
    );
}

export function codexHookDisplay(value: string) {
  return value.replace(
    /[\p{Cf}\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (character) => `\\u{${character.codePointAt(0)!.toString(16)}}`,
  );
}

export async function codexHookUserConfig(rpc: RpcTransport, cwd: string) {
  const { layers } = object(
    await rpc.request(
      "config/read",
      { cwd, includeLayers: true },
      5_000,
      "read-only",
    ),
  );
  const users = Array.isArray(layers)
    ? layers.map(object).filter(({ name }) => {
        const layer = object(name);
        return layer.type === "user" && layer.profile == null;
      })
    : [];
  const user = users.length === 1 ? users[0] : undefined;
  const file = string(object(user?.name).file);
  const version = string(user?.version);
  if (!file || !path.isAbsolute(file) || !version)
    throw new Error("Codex could not verify its user configuration.");
  const canonicalFile = await realpath(file).catch(async (error) => {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return path.join(await realpath(path.dirname(file)), path.basename(file));
  });
  return { file: canonicalFile, version };
}

export async function withCodexHookConfig<T>(
  directory: string,
  action: (config: {
    list(): Promise<CodexHook[]>;
    userConfigPath(): Promise<string>;
    trust(
      hook: CodexHook,
      configPath: string,
      verifyTarget: () => void,
    ): Promise<void>;
  }) => Promise<T>,
): Promise<T> {
  const cwd = await realpath(directory);
  const options = { cwd, ...(await resolveProviderExecutable("codex")) };
  const rpc = new RpcTransport(
    options,
    options.executable,
    ["app-server", "--stdio"],
    () => {},
    () => {},
    () => {},
  );
  const list = async () =>
    codexHookInventory(
      await rpc.request("hooks/list", { cwds: [cwd] }, 5_000, "read-only"),
      cwd,
    );
  try {
    await rpc.request("initialize", {
      clientInfo: { name: "cod", version: "0.0.0" },
      capabilities: { experimentalApi: true },
    });
    rpc.notify("initialized", {});
    return await action({
      list,
      async userConfigPath() {
        return (await codexHookUserConfig(rpc, cwd)).file;
      },
      async trust(hook, configPath, verifyTarget) {
        verifyCodexHookReview(hook, await list());
        const { file, version } = await codexHookUserConfig(rpc, cwd);
        if (file !== configPath)
          throw new Error(
            "The Codex profile changed. Open Review hooks again.",
          );
        verifyTarget();
        await rpc.request(
          "config/batchWrite",
          {
            edits: [
              {
                keyPath: "hooks.state",
                value: { [hook.key]: { trusted_hash: hook.hash } },
                mergeStrategy: "upsert",
              },
            ],
            expectedVersion: version,
            reloadUserConfig: true,
          },
          5_000,
          "reconcile",
        );
        const confirmed = (await list()).filter(({ key }) => key === hook.key);
        if (
          confirmed.length !== 1 ||
          confirmed[0].hash !== hook.hash ||
          confirmed[0].status !== "trusted"
        )
          throw new Error(
            "Codex did not confirm this hook. Review the current inventory before trying again.",
          );
      },
    });
  } finally {
    await rpc.close();
  }
}
