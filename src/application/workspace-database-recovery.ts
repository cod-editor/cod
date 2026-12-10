import {
  link,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { workspaceDatabaseFile } from "./sqlite-state-rows.ts";
import { WorkspaceDatabaseLoadError } from "./workspace-database-error.ts";

const sharedIndex = `${workspaceDatabaseFile}-shm`;
const recoveryIntent = "recovery-in-progress";
const bundle = [
  workspaceDatabaseFile,
  `${workspaceDatabaseFile}-wal`,
  sharedIndex,
  `${workspaceDatabaseFile}-journal`,
];

async function entry(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function stagedBundle(directory: string) {
  return path.join(directory, ".workspace-recovery");
}

export async function inspectWorkspaceRecovery(directory: string) {
  const staged = stagedBundle(directory);
  const state = await entry(staged);
  if (state) {
    if (
      !state.isDirectory() ||
      !(await entry(path.join(staged, recoveryIntent)))?.isFile()
    )
      throw new Error(
        "The workspace recovery folder has an unexpected layout.",
      );
    throw new WorkspaceDatabaseLoadError(
      "interrupted",
      `Workspace database recovery was interrupted. The preserved files are in ${staged}.`,
    );
  }
  for (const name of bundle) {
    const state = await entry(path.join(directory, name));
    if (state && !state.isFile())
      throw new Error(
        "The workspace database and its related files must be regular files.",
      );
  }
  // SQLite can update the transient WAL index even on a read-only connection.
  const index = path.join(directory, sharedIndex);
  return (await entry(index)) ? readFile(index) : undefined;
}

export async function workspaceRecoverySignature(
  directory: string,
): Promise<string> {
  return JSON.stringify(
    await Promise.all(
      bundle.map(async (name) => {
        const state = await entry(path.join(directory, name));
        return state && [state.dev, state.ino, state.size, state.mtimeMs];
      }),
    ),
  );
}

export async function preserveWorkspaceDatabase(
  directory: string,
  failure: WorkspaceDatabaseLoadError,
) {
  if (failure.kind !== "corrupt" && failure.kind !== "interrupted")
    throw failure;
  const staged = stagedBundle(directory);
  if (failure.kind === "corrupt") {
    if (
      !failure.recovery ||
      failure.recovery.signature !==
        (await workspaceRecoverySignature(directory))
    )
      throw new Error(
        "The workspace database files changed. Reopen Cod to check them again.",
      );
    const prepared = await mkdtemp(
      path.join(directory, ".workspace-recovery-preparing-"),
    );
    try {
      if (failure.recovery.originalIndex)
        await writeFile(
          path.join(prepared, sharedIndex),
          failure.recovery.originalIndex,
          { flag: "wx", mode: 0o600 },
        );
      await writeFile(path.join(prepared, recoveryIntent), "", {
        flag: "wx",
        mode: 0o600,
      });
      if (await entry(staged))
        throw new Error("A workspace recovery is already in progress.");
      await rename(prepared, staged);
    } finally {
      await rm(prepared, { recursive: true, force: true });
    }
  } else if (
    !(await entry(staged))?.isDirectory() ||
    !(await entry(path.join(staged, recoveryIntent)))?.isFile()
  ) {
    throw new Error("The workspace recovery directory is unavailable.");
  }

  for (const name of bundle) {
    const source = path.join(directory, name);
    const destination = path.join(
      staged,
      name === sharedIndex ? `${name}-after-read` : name,
    );
    const before = await entry(source);
    const saved = await entry(destination);
    if ((before && !before.isFile()) || (saved && !saved.isFile()))
      throw new Error("A workspace recovery file is not a regular file.");
    if (!before) continue;
    if (saved) {
      if (saved.dev !== before.dev || saved.ino !== before.ino)
        throw new Error(
          "A workspace recovery file already exists. Both copies were kept.",
        );
    } else {
      // Link exclusively before removing the live name. On interruption the
      // presence of the staging directory fences startup; matching links can resume.
      await link(source, destination);
    }
    await unlink(source);
  }
  if (!(await entry(path.join(staged, workspaceDatabaseFile)))?.isFile())
    throw new Error("The previous workspace database could not be preserved.");
  const backup = await mkdtemp(path.join(directory, "workspace-recovery-"));
  await rename(staged, backup);
  return backup;
}
