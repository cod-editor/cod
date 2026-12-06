import { constants } from "node:fs";
import { lstat, open, readdir, realpath, rm, unlink } from "node:fs/promises";
import path from "node:path";

const storageName = "release-updates";
const recordName = "install-transaction.json";
const stagingPrefix = ".cod-update-";

/**
 * The state of the update record the native updater leaves in the profile.
 * `stale` is a record of an update that never finished, `installed` is a
 * record of an update that did finish, and `none` is a profile without a
 * record.
 */
export type InstallRecordState = "none" | "stale" | "installed";

export interface InstallIdentity {
  device: number;
  inode: number;
}

export interface InstallTransaction {
  installedPath: string;
  stagingPath: string;
  version: string;
  previous: InstallIdentity;
  candidate: InstallIdentity;
}

export interface ReleaseRecordOptions {
  profile: string;
  installedBundle: string;
}

export interface ReleaseCleanup {
  cleanup(installed: string, runningExecutable: string): Promise<void>;
}

export interface ReleaseStartupOptions extends ReleaseRecordOptions {
  version: string;
  runningExecutable: string;
  installer: ReleaseCleanup;
  restart?: { complete(profile: string, version: string): Promise<void> };
  /**
   * Complete a record of a finished installation. The native helper keeps the
   * previous bundle so a broken update can still be rolled back. That backup
   * is only discarded once the app confirms a healthy start, so the startup
   * handling that runs before the update path leaves that record alone.
   */
  completeFinished?: boolean;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
function ownedBy(info: { uid: number }): boolean {
  const uid = process.getuid?.();
  return uid === undefined || info.uid === uid;
}
function identityOf(info: { dev: number; ino: number }): InstallIdentity {
  return { device: info.dev, inode: info.ino };
}
function sameIdentity(a: InstallIdentity, b: InstallIdentity): boolean {
  return a.device === b.device && a.inode === b.inode;
}
function isIdentity(value: unknown): value is InstallIdentity {
  const identity = value as InstallIdentity;
  return (
    !!identity &&
    typeof identity === "object" &&
    Number.isSafeInteger(identity.device) &&
    Number.isSafeInteger(identity.inode)
  );
}
function isTransaction(value: unknown): value is InstallTransaction {
  const record = value as InstallTransaction;
  return (
    !!record &&
    typeof record === "object" &&
    typeof record.installedPath === "string" &&
    record.installedPath.length > 0 &&
    typeof record.stagingPath === "string" &&
    record.stagingPath.length > 0 &&
    typeof record.version === "string" &&
    record.version.length > 0 &&
    isIdentity(record.previous) &&
    isIdentity(record.candidate)
  );
}

interface StoredRecord {
  transaction: InstallTransaction;
  identity: InstallIdentity;
}

/**
 * Read the update record the native updater left in the profile. The record
 * is only trusted when it lives in the private update storage of the profile
 * and is an ordinary file that belongs to Cod.
 */
async function readStoredRecord(
  profile: string,
): Promise<StoredRecord | undefined> {
  let root: string;
  try {
    root = await realpath(profile);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
  const storage = path.join(root, storageName);
  const info = await lstat(storage).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!info) return undefined;
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || !ownedBy(info))
    throw new Error("The update record directory is not private.");
  const handle = await open(
    path.join(storage, recordName),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!handle) return undefined;
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 4096 ||
      !ownedBy(stat)
    )
      throw new Error("The update record is invalid.");
    const transaction = JSON.parse(
      await handle.readFile("utf8"),
    ) as InstallTransaction;
    if (!isTransaction(transaction))
      throw new Error("The update record is invalid.");
    return { transaction, identity: identityOf(stat) };
  } finally {
    await handle.close();
  }
}

async function bundleIdentity(
  bundle: string,
): Promise<InstallIdentity | undefined> {
  const info = await lstat(bundle).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!info?.isDirectory()) return undefined;
  return identityOf(info);
}

async function classifyStored(
  stored: StoredRecord,
  installedBundle: string,
): Promise<InstallRecordState> {
  const identity = await bundleIdentity(installedBundle);
  return identity && sameIdentity(identity, stored.transaction.candidate)
    ? "installed"
    : "stale";
}

/**
 * Inspect the update record of the profile for the given installed bundle. A
 * record whose candidate app is the installed app is a finished installation.
 * A record whose candidate app is anything else is a leftover of an update
 * that never completed.
 */
export async function classifyInstallTransaction(
  options: ReleaseRecordOptions,
): Promise<{ state: InstallRecordState; record?: InstallTransaction }> {
  const stored = await readStoredRecord(options.profile);
  if (!stored) return { state: "none" };
  return {
    state: await classifyStored(stored, options.installedBundle),
    record: stored.transaction,
  };
}

/**
 * Remove the staging directory of a record. The directory is a private
 * sibling of the installed bundle, exactly like the one the native updater
 * creates, and holds the staged app. Nothing outside the recorded path is
 * removed and no link is ever followed out of it.
 */
async function removeStaging(
  staging: string,
  installedBundle: string,
): Promise<boolean> {
  const info = await lstat(staging).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (!info) return true;
  // A link is not a directory for lstat, so a staged path that points
  // somewhere else is never removed and never followed.
  if (!info.isDirectory() || (info.mode & 0o077) !== 0 || !ownedBy(info))
    return false;
  const parent = await realpath(path.dirname(staging)).catch(() => undefined);
  const expected = await realpath(path.dirname(installedBundle)).catch(
    () => undefined,
  );
  if (!parent || !expected || parent !== expected) return false;
  const entries = await readdir(staging);
  // A staging directory that holds anything but the staged app is left in
  // place. A mounted disk image lives there while an update runs.
  if (entries.some((name) => name !== "Cod.app")) return false;
  const staged = path.join(staging, "Cod.app");
  const stagedInfo = await lstat(staged).catch((error) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  // The staged app is neither a directory nor a link, so the directory is
  // left alone.
  if (stagedInfo && !stagedInfo.isDirectory() && !stagedInfo.isSymbolicLink())
    return false;
  // Removing a directory never follows a link out of it, so a staged app
  // that points somewhere else keeps what it points at.
  await rm(staging, { recursive: true, force: true });
  return true;
}

async function removeRecord(
  profile: string,
  stored: StoredRecord,
): Promise<void> {
  const file = path.join(await realpath(profile), storageName, recordName);
  const info = await lstat(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    !ownedBy(info) ||
    !sameIdentity(identityOf(info), stored.identity)
  )
    throw new Error("The update record changed.");
  await unlink(file);
}

/**
 * Drop a record that belongs to the installed bundle. The record is always
 * removed, so a leftover directory can never block a later update. The
 * staging directory is removed as well when it is the private directory the
 * native updater created.
 */
async function removeInstallTransaction(
  options: ReleaseRecordOptions,
  stored: StoredRecord,
): Promise<boolean> {
  const installed = path.resolve(options.installedBundle);
  const staging = path.resolve(stored.transaction.stagingPath);
  const recorded = await realpath(stored.transaction.installedPath).catch(
    () => stored.transaction.installedPath,
  );
  const belongs =
    path.resolve(recorded) === installed &&
    path.dirname(staging) === path.dirname(installed) &&
    path.basename(staging).startsWith(stagingPrefix);
  const removed = belongs
    ? await removeStaging(staging, options.installedBundle)
    : false;
  await removeRecord(options.profile, stored);
  return removed;
}

/**
 * Resolve the update record of the profile for the given installed bundle. A
 * finished installation discards the staged backup, a leftover record of an
 * update that never finished is discarded as well. Both leave the profile
 * ready for the next update.
 */
export async function settleInstallTransaction(
  options: ReleaseRecordOptions,
): Promise<{ state: InstallRecordState; stagingRemoved: boolean }> {
  const stored = await readStoredRecord(options.profile);
  if (!stored) return { state: "none", stagingRemoved: true };
  const state = await classifyStored(stored, options.installedBundle);
  const stagingRemoved = await removeInstallTransaction(options, stored);
  return { state, stagingRemoved };
}

/**
 * The native helper refuses to install while an update record exists. A
 * preparation that fails for that reason is retried once the record is gone.
 */
export function blockedByInstallRecord(error: unknown): boolean {
  return error instanceof Error && /waiting to finish/i.test(error.message);
}

/**
 * Prepare an update through the native helper. A record that blocks the
 * preparation is discarded first and the preparation is retried, so a
 * leftover record never forces the manual fallback. A preparation that fails
 * for any other reason keeps its failure, so the notice can name it.
 */
export async function prepareReleaseUpdate<T>(
  prepare: () => Promise<T>,
  options?: ReleaseRecordOptions,
): Promise<T> {
  try {
    return await prepare();
  } catch (error) {
    if (!options || !blockedByInstallRecord(error)) throw error;
    const { state } = await settleInstallTransaction(options);
    if (state === "none") throw error;
    return await prepare();
  }
}

/**
 * Startup handling of the update record. A leftover record of an update that
 * never finished is discarded, a finished installation is completed once the
 * app confirms a healthy start, and the cached disk images are always cleaned
 * up afterwards, even when the record handling fails.
 */
export async function completeReleaseStartup(
  options: ReleaseStartupOptions,
): Promise<InstallRecordState> {
  let state: InstallRecordState = "none";
  try {
    state = (await classifyInstallTransaction(options)).state;
    if (state === "stale") {
      await settleInstallTransaction(options);
    } else if (state === "installed" && options.completeFinished !== false) {
      try {
        await options.restart?.complete(options.profile, options.version);
      } catch {
        // The native completion cannot finish a record whose staging
        // directory changed. The record itself is still ours to remove.
        await settleInstallTransaction(options);
      }
    }
  } finally {
    await options.installer.cleanup(options.version, options.runningExecutable);
  }
  return state;
}
