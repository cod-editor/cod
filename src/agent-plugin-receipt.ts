import { createHash } from "node:crypto";
import { constants } from "node:fs";
import os from "node:os";
import { lstat, open, readFile } from "node:fs/promises";
import path from "node:path";

type IntegrationAsset =
  "plugins/cod/hooks/status-hook.mjs" | "plugins/cod/skills/cod/SKILL.md";
declare const __COD_HOST_INTEGRATION_ASSETS__:
  Record<IntegrationAsset, string> | undefined;

export function readIntegrationAsset(
  asset: IntegrationAsset,
  bundleRoot?: string,
): Promise<string> {
  if (!bundleRoot && typeof __COD_HOST_INTEGRATION_ASSETS__ !== "undefined")
    return Promise.resolve(__COD_HOST_INTEGRATION_ASSETS__[asset]);
  return readFile(
    path.join(bundleRoot ?? path.resolve(__dirname, ".."), asset),
    "utf8",
  );
}

export const hash = (contents: string | Buffer) =>
  createHash("sha256").update(contents).digest("hex");
const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
export const runnerCommand = (
  provider: string,
  nodePath: string,
  runnerPath: string,
) =>
  `ELECTRON_RUN_AS_NODE=1 ${quote(nodePath)} ${quote(runnerPath)} ${quote(provider)}`;
export const managedStopCommand = (command: string) =>
  `${command} messenger-stop-v1`;
export const unstableMacApplicationRecovery =
  "Quit Cod, move Cod.app to Applications, and reopen it before reviewing the agent integration. The current temporary app location changes across launches, so Keychain access and managed hooks cannot stay valid.";
export function hasUnstableMacApplicationPath(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "darwin") return false;
  const normalized = executable.replaceAll("\\", "/");
  return (
    normalized.includes("/AppTranslocation/") ||
    /^\/Volumes\/[^/]+\/[^/]+\.app\/Contents\/MacOS\//.test(normalized)
  );
}
export async function read(file: string): Promise<string | null> {
  try {
    if ((await lstat(file)).isSymbolicLink())
      throw new Error(`Refusing symlink: ${file}`);
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export async function safeAncestors(file: string) {
  let current = path.resolve(file);
  while (current !== path.dirname(current)) {
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error(`Refusing symlink: ${current}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    current = path.dirname(current);
  }
}
export type ManagedProvider = "codex" | "claude";
export type AgentWorkflow = "bundled" | "native";
export function ownerProfile(provider: ManagedProvider) {
  const variable = provider === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  const profile =
    process.env[variable] || path.join(os.homedir(), "." + provider);
  if (!path.isAbsolute(profile))
    throw new Error("The agent profile must be an absolute owner path");
  return path.resolve(profile);
}
export const nativeMarker = (provider: ManagedProvider, profilePath: string) =>
  path.join(profilePath, "cod-integration", provider + "-native");

// Resolve this in the owner process, never from a project or provider launch environment.
export async function readAgentWorkflow(
  provider: ManagedProvider,
  profilePath = ownerProfile(provider),
): Promise<AgentWorkflow> {
  const marker = nativeMarker(provider, profilePath);
  const info = await lstat(marker).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return "bundled";
  await safeAncestors(marker);
  const invalid = new Error(
    "The native workflow preference is not a private owner file. Review agent setup.",
  );
  if (
    !info.isFile() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o777) !== 0o600 ||
    info.nlink !== 1 ||
    info.size !== 7
  )
    throw invalid;
  const file = await open(
    marker,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      info.dev !== stat.dev ||
      info.ino !== stat.ino ||
      info.ctimeMs !== stat.ctimeMs ||
      (await file.readFile("utf8")) !== "native\n"
    )
      throw invalid;
    return "native";
  } finally {
    await file.close();
  }
}

export type Manifest = {
  hashes: Record<string, string>;
  command: string;
  stopCommand?: string;
  block?: string;
  linkedCommands?: string[];
};

export async function inspectManagedCodexMessaging(options: {
  profilePath: string;
  bundleRoot?: string;
  nodePath?: string;
  platform?: NodeJS.Platform;
}): Promise<{
  managed: boolean;
  stop?: { sourcePath: string; command: string };
}> {
  const nodePath = options.nodePath ?? process.execPath;
  if (hasUnstableMacApplicationPath(nodePath, options.platform))
    throw new Error(unstableMacApplicationRecovery);
  if (!path.isAbsolute(options.profilePath)) return { managed: false };
  const profile = path.resolve(options.profilePath);
  const directory = path.join(profile, "cod-integration");
  const runnerPath = path.join(directory, "status-hook.mjs");
  const command = runnerCommand("codex", nodePath, runnerPath);
  const stop = managedStopCommand(command);
  let managed = false;
  try {
    await safeAncestors(directory);
    const manifest: Manifest | null = JSON.parse(
      (await read(path.join(directory, "manifest.json"))) ?? "null",
    );
    managed =
      typeof manifest?.stopCommand === "string" &&
      manifest.stopCommand.endsWith(" messenger-stop-v1");
    if (!managed) return { managed };
    const [installedRunner, bundledRunner] = await Promise.all([
      read(runnerPath),
      readIntegrationAsset(
        "plugins/cod/hooks/status-hook.mjs",
        options.bundleRoot,
      ),
    ]);
    if (
      installedRunner === bundledRunner &&
      manifest?.command === command &&
      manifest.stopCommand === stop &&
      manifest.hashes?.["status-hook.mjs"] === hash(bundledRunner)
    )
      return {
        managed,
        stop: { sourcePath: path.join(profile, "hooks.json"), command: stop },
      };
  } catch {
    // Managed files that are missing, malformed, or substituted are not usable.
  }
  return { managed };
}
