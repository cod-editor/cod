import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderId } from "./providers/types";
import { providerEnvironment } from "./provider-environment.ts";

function overrideArguments(provider: ProviderId): string[] | undefined {
  const value = process.env[`COD_${provider.toUpperCase()}_ARGS`];
  if (!value) return undefined;
  try {
    const args = JSON.parse(value) as unknown;
    if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
      throw new Error("not an array");
    }
    return args;
  } catch {
    throw new Error(
      `COD_${provider.toUpperCase()}_ARGS must be a JSON array of strings`,
    );
  }
}

export async function executableAt(candidate: string): Promise<boolean> {
  try {
    await access(candidate, constants.X_OK);
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function resolveExecutable(
  provider: ProviderId,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const prefix = `COD_${provider.toUpperCase()}`;
  const override = process.env[`${prefix}_EXECUTABLE`];
  if (override) return override;

  const standard = [
    `/opt/homebrew/bin/${provider}`,
    `/usr/local/bin/${provider}`,
  ];
  const installed =
    provider === "kimi"
      ? [path.join(os.homedir(), ".kimi-code", "bin", "kimi"), ...standard]
      : [...standard, path.join(os.homedir(), ".local", "bin", provider)];
  const onPath = (env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .map((dir) => path.join(dir, provider));
  for (const candidate of [...onPath, ...installed]) {
    if (await executableAt(candidate)) return candidate;
  }
  throw new Error(
    `${provider} CLI was not found on PATH or in its standard install location. Install it or set ${prefix}_EXECUTABLE.`,
  );
}

export async function resolveProviderExecutable(provider: ProviderId) {
  const args = overrideArguments(provider);
  const env = await providerEnvironment();
  return { executable: await resolveExecutable(provider, env), args, env };
}

export async function codexExecutableAvailable(cwd: string): Promise<boolean> {
  const env = await providerEnvironment();
  const executable = await resolveExecutable("codex", env).catch(
    () => undefined,
  );
  if (!executable) return false;
  if (executable.includes(path.sep))
    return executableAt(path.resolve(cwd, executable));
  // An override can be an executable name instead of a path. Match spawn's PATH lookup.
  const candidates = (env.PATH ?? "/usr/bin:/bin").split(path.delimiter);
  return (
    await Promise.all(
      candidates.map((directory) =>
        executableAt(path.resolve(cwd, directory, executable)),
      ),
    )
  ).some(Boolean);
}
