import { createHash, randomUUID } from "node:crypto";
import {
  linkSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceHostSelection } from "./protocol";

export function workspaceHostSelection(raw: unknown): WorkspaceHostSelection {
  const { alias, socketPath, publicKey } = (raw ??
    {}) as Partial<WorkspaceHostSelection>;
  if (
    typeof alias !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(alias)
  )
    throw new Error("Enter an OpenSSH host alias");
  if (socketPath !== undefined && !validWorkspaceSocket(socketPath))
    throw new Error("Enter a valid absolute Linux workspace socket path");
  if (
    publicKey !== undefined &&
    (typeof publicKey !== "string" || Buffer.byteLength(publicKey) > 8192)
  )
    throw new Error("Enter a valid SSH public key for private review");
  return { alias, socketPath, publicKey: publicKey || undefined };
}

export function validWorkspaceSocket(value: unknown): value is string {
  return (
    typeof value === "string" &&
    path.posix.isAbsolute(value) &&
    !/[:\u0000-\u001f\u007f]/.test(value) &&
    Buffer.byteLength(value) <= 107
  );
}

export async function readWorkspaceHostTarget(profile: string) {
  try {
    const saved = await readFile(
      path.join(profile, "workspace-host.json"),
      "utf8",
    );
    if (saved.length > 16384)
      throw new Error("Linux workspace target is too large");
    return workspaceHostSelection(JSON.parse(saved));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(
      "The saved Linux workspace configuration is invalid. Connect from Commands to replace it.",
    );
  }
}

export async function stageWorkspaceHostTarget(
  profile: string,
  target: WorkspaceHostSelection,
) {
  const file = path.join(profile, "workspace-host.json");
  const temporary = `${file}.${randomUUID()}.tmp`;
  const discard = () => unlink(temporary).catch(() => undefined);
  try {
    await writeFile(temporary, JSON.stringify(target) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    await discard();
    throw error;
  }
  function commit(workspaces: readonly WorkspaceRow[]) {
    // Publish the destination last. Recovery is keyed to that exact target,
    // so an interruption between renames cannot authorize another host.
    const recovery = recoveryFile(profile);
    const backup = temporary + ".previous";
    let prior = false;
    try {
      linkSync(recovery, backup);
      prior = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    try {
      saveWorkspaceHostRecovery(profile, target, true, workspaces);
      try {
        renameSync(temporary, file);
      } catch (error) {
        if (prior) renameSync(backup, recovery);
        else rmSync(recovery, { force: true });
        throw error;
      }
    } finally {
      if (prior) {
        try {
          rmSync(backup, { force: true });
        } catch {
          console.warn(
            "Could not remove the previous workspace recovery record",
          );
        }
      }
    }
  }
  return { commit, discard };
}

// The same destination key as the one-shot connected-at-quit signal.
export function resumeKey(target: WorkspaceHostSelection) {
  return createHash("sha256").update(JSON.stringify(target)).digest("hex");
}

type WorkspaceRow = { id: string; name: string };

function recoveryFile(profile: string) {
  return path.join(profile, "workspace-host-recovery.json");
}

function readRecovery(profile: string, target: WorkspaceHostSelection) {
  try {
    const { destination, enabled, workspaces } = JSON.parse(
      readFileSync(recoveryFile(profile), "utf8"),
    );
    if (
      destination === resumeKey(target) &&
      typeof enabled === "boolean" &&
      Array.isArray(workspaces) &&
      workspaces.every(
        (row) =>
          typeof row?.id === "string" &&
          row.id &&
          typeof row.name === "string" &&
          row.name,
      ) &&
      new Set(workspaces.map((row) => row.id)).size === workspaces.length
    )
      return {
        enabled,
        workspaces: workspaces.map(({ id, name }): WorkspaceRow => ({
          id,
          name,
        })),
      };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
  }
  // An invalid or mismatched record must never authorize SSH.
  return undefined;
}

export function saveWorkspaceHostRecovery(
  profile: string,
  target: WorkspaceHostSelection,
  enabled: boolean,
  workspaces?: readonly WorkspaceRow[],
) {
  const prior = readRecovery(profile, target);
  const rows =
    workspaces?.map(({ id, name }) => ({ id, name })) ??
    prior?.workspaces ??
    [];
  if (
    prior?.enabled === enabled &&
    JSON.stringify(prior.workspaces) === JSON.stringify(rows)
  )
    return;
  const file = recoveryFile(profile);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      JSON.stringify({
        destination: resumeKey(target),
        enabled,
        workspaces: rows,
      }) + "\n",
      { mode: 0o600, flag: "wx", flush: true },
    );
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function readWorkspaceHostRecovery(
  profile: string,
  target: WorkspaceHostSelection | null,
) {
  let saved = target && readRecovery(profile, target);
  const marker = path.join(profile, "workspace-host.resume");
  try {
    // Persist before consuming the signal so an interrupted startup can retry.
    if (
      target &&
      saved === null &&
      readFileSync(marker, "utf8") === resumeKey(target)
    ) {
      saved = { enabled: true, workspaces: [] };
      saveWorkspaceHostRecovery(profile, target, true, []);
    }
    unlinkSync(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.error(error);
  }
  return (
    target && {
      alias: target.alias,
      ...(saved ?? { enabled: false, workspaces: [] }),
    }
  );
}
