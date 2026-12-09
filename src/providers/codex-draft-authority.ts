import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { resolveProviderExecutable } from "../provider-executables";
import {
  codexDraftAuthorityChanged,
  ProviderOptionError,
} from "./option-error.ts";

type CodexLaunch = Awaited<ReturnType<typeof resolveProviderExecutable>>;

async function fileGeneration(file: string) {
  const entry = await stat(file, { bigint: true });
  if (!entry.isFile()) throw new Error("Expected a regular provider file");
  return [entry.dev, entry.ino, entry.ctimeNs, entry.mtimeNs, entry.size].map(
    String,
  );
}

export async function codexDraftLaunchGeneration(
  cwd: string,
  { executable, args, env }: CodexLaunch,
): Promise<string | undefined> {
  const home = env.CODEX_HOME ?? (env.HOME && path.join(env.HOME, ".codex"));
  if (!home || !path.isAbsolute(home) || !path.isAbsolute(executable)) return;
  try {
    const [directory, profile, binary] = await Promise.all([
      realpath(cwd),
      realpath(home),
      realpath(executable),
    ]);
    const [executableIdentity, auth] = await Promise.all([
      fileGeneration(binary),
      fileGeneration(path.join(profile, "auth.json")).catch(
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
          throw error;
        },
      ),
    ]);
    // Neither the launch environment nor file identities leave this owner.
    return createHash("sha256")
      .update(
        JSON.stringify([
          directory,
          profile,
          binary,
          executableIdentity,
          args,
          Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
          auth,
        ]),
      )
      .digest("hex");
  } catch {
    return;
  }
}

export function codexDraftConfigGeneration(config: Record<string, unknown>) {
  if (
    config.cli_auth_credentials_store !== "file" ||
    config.model_catalog_json != null ||
    (config.model_provider != null && config.model_provider !== "openai")
  )
    return;
  // The app server can emit equal effective config maps in different orders.
  // Object order has no meaning here. Arrays and all values remain exact.
  const canonical = JSON.stringify(config, (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return createHash("sha256").update(canonical).digest("hex");
}

export async function assertCodexDraftAuthority(
  cwd: string,
  launchOptions: CodexLaunch,
  expected: { launch: string; config: string },
  readConfig: () => Promise<Record<string, unknown>>,
) {
  const [config, launch] = await Promise.all([
    readConfig()
      .then(codexDraftConfigGeneration)
      .catch(() => undefined),
    codexDraftLaunchGeneration(cwd, launchOptions),
  ]);
  if (config !== expected.config || launch !== expected.launch)
    throw new ProviderOptionError("not-ready", codexDraftAuthorityChanged);
}
