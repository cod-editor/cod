import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { readFile, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  messengerImagePath,
  messengerImageFailure,
} from "../application/messenger-media";
import {
  workspaceDatabaseFile,
  workspaceDatabaseVersion,
} from "../application/sqlite-state-rows";
import {
  maximumWorkspaceImageBytes,
  readImageFile,
  resolveWorkspaceRelativeFiles,
} from "../application/workspace-image";
import type { WorkspaceRow } from "../application/sqlite-state-rows";
import type { DetachedFinalReceipt } from "./detached-messenger";
import type { ImageAttachment } from "./types";

export interface DetachedMedia {
  workspaceId: string;
  images: Array<{ id: string; reference: string }>;
}

type CapturedImage = DetachedMedia["images"][number] & {
  asset: ImageAttachment;
  canonicalPath: string;
};

class DetachedMediaScopeUnavailable extends Error {
  constructor() {
    super("The detached image workspace scope is unavailable");
  }
}

function readDetachedMediaScope(
  profile: string,
  receipt: DetachedFinalReceipt,
): { workspaceId: string; roots: string[] } {
  const db = new DatabaseSync(path.join(profile, workspaceDatabaseFile), {
    readOnly: true,
  });
  try {
    db.exec("PRAGMA busy_timeout=2000");
    if (
      db.prepare("PRAGMA user_version").get()?.user_version !==
      workspaceDatabaseVersion
    )
      throw new DetachedMediaScopeUnavailable();
    const row = db
      .prepare(
        `
      SELECT w.id AS workspaceId, json_extract(w.body, '$.folders') AS folders
      FROM records AS c JOIN records AS w
      ON w.kind = 'workspace' AND w.id = json_extract(c.body, '$.workspaceId')
      WHERE c.kind = 'conversation' AND c.id = ?
      AND json_extract(c.body, '$.provider') = 'codex'
      AND json_extract(c.body, '$.nativeId') = ?
      AND json_extract(c.body, '$.detachedOwner.generation') = ?
      AND json_extract(c.body, '$.turns[#-1].id') = ?
      AND json_extract(c.body, '$.turns[#-1].acceptedInputId') = ?
      AND json_extract(c.body, '$.turns[#-1].finishedAt') IS NULL
    `,
      )
      .get(
        receipt.conversationId,
        receipt.nativeId,
        receipt.generation,
        receipt.turnId,
        receipt.inputId,
      );
    if (typeof row?.workspaceId !== "string" || typeof row.folders !== "string")
      throw new DetachedMediaScopeUnavailable();
    const folders: unknown = JSON.parse(row.folders);
    if (
      !Array.isArray(folders) ||
      !folders.every(
        (folder) => typeof folder === "string" && path.isAbsolute(folder),
      )
    )
      throw new DetachedMediaScopeUnavailable();
    return { workspaceId: row.workspaceId, roots: folders };
  } finally {
    db.close();
  }
}

function mediaFile(profile: string, receipt: DetachedFinalReceipt): string {
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        receipt.conversationId,
        receipt.generation,
        receipt.nativeId,
        receipt.nativeTurnId,
        receipt.turnId,
        receipt.inputId,
        receipt.callId,
        receipt.messageId,
      ]),
    )
    .digest("hex");
  return path.join(profile, "detached-messenger", key + ".images");
}

function manifestDirectory(profile: string, id: string, generation: string) {
  const name = createHash("sha256")
    .update(JSON.stringify([id, generation]))
    .digest("hex");
  return path.join(profile, "detached-messenger", name + ".media");
}

function mediaManifest(profile: string, receipt: DetachedFinalReceipt): string {
  return path.join(
    manifestDirectory(profile, receipt.conversationId, receipt.generation),
    path.basename(mediaFile(profile, receipt)) + ".json",
  );
}

export function checkpointDetachedMedia(
  profile: string,
  receipt: DetachedFinalReceipt,
): void {
  const file = mediaManifest(profile, receipt);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file + ".pending", JSON.stringify(receipt), { mode: 0o600 });
  renameSync(file + ".pending", file);
}

export async function readDetachedMediaFinals(
  profile: string,
  conversationId: string,
  generation: string,
): Promise<DetachedFinalReceipt[]> {
  const directory = manifestDirectory(profile, conversationId, generation);
  const entries = await readdir(directory, { withFileTypes: true }).catch(
    () => [],
  );
  const receipts: DetachedFinalReceipt[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[a-f0-9]{64}\.images\.json$/.test(entry.name))
      continue;
    try {
      const file = path.join(directory, entry.name);
      if ((await stat(file)).size > 1024 * 1024) continue;
      const receipt = JSON.parse(
        await readFile(file, "utf8"),
      ) as DetachedFinalReceipt;
      if (
        receipt?.state === "completed" &&
        receipt.media &&
        receipt.conversationId === conversationId &&
        receipt.generation === generation &&
        typeof receipt.postedAt === "string" &&
        mediaManifest(profile, receipt) === file
      )
        receipts.push(receipt);
    } catch {
      // A malformed or already consumed file has no authority over other finals.
    }
  }
  return receipts.sort((a, b) => a.postedAt.localeCompare(b.postedAt));
}

export async function captureDetachedMedia(
  profile: string,
  receipt: DetachedFinalReceipt,
  references: string[],
  assertCurrentInput: () => void,
  waitForAcceptedInput: boolean,
): Promise<() => void> {
  let scope;
  for (let attempt = 0; ; attempt++) {
    assertCurrentInput();
    try {
      scope = readDetachedMediaScope(profile, receipt);
      break;
    } catch (error) {
      // The provider can request an image on an admitted steer before the
      // desktop event receiver commits that same input to SQLite.
      if (
        !(error instanceof DetachedMediaScopeUnavailable) ||
        attempt >= 20 ||
        !waitForAcceptedInput
      )
        throw error;
      await delay(50);
    }
  }
  const { workspaceId, roots } = scope;
  const captured: CapturedImage[] = [];
  let size = 0;
  for (const reference of references) {
    assertCurrentInput();
    try {
      if (!roots.length) throw new Error("This workspace has no folders");
      const files = await resolveWorkspaceRelativeFiles(
        roots,
        messengerImagePath(reference),
      );
      if (files.length !== 1)
        throw new Error(
          "Image reference must resolve to one file inside workspace folders",
        );
      const canonicalPath = files[0]!.path;
      assertCurrentInput();
      const asset = await readImageFile(canonicalPath);
      size += Buffer.byteLength(asset.data, "base64");
      if (size > maximumWorkspaceImageBytes)
        throw new Error("Attachments exceed 20 MB");
      captured.push({ id: randomUUID(), reference, asset, canonicalPath });
    } catch (error) {
      throw messengerImageFailure(reference, error);
    }
  }
  for (const image of captured) {
    const current = await resolveWorkspaceRelativeFiles(
      roots,
      messengerImagePath(image.reference),
    );
    if (current.length !== 1 || current[0]?.path !== image.canonicalPath)
      throw messengerImageFailure(
        image.reference,
        new Error("Image path changed while preparing attachments"),
      );
  }
  return () => {
    if (!isDeepStrictEqual(scope, readDetachedMediaScope(profile, receipt)))
      throw new Error(
        "Registered image roots changed while preparing attachments",
      );
    const file = mediaFile(profile, receipt);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    receipt.media = {
      workspaceId,
      images: captured.map(({ id, reference }) => ({ id, reference })),
    };
    writeFileSync(
      file + ".pending",
      JSON.stringify(captured.map(({ id, asset }) => ({ id, asset }))),
      { mode: 0o600 },
    );
    renameSync(file + ".pending", file);
  };
}

export async function readDetachedMedia(
  profile: string,
  receipt: DetachedFinalReceipt,
): Promise<WorkspaceRow[]> {
  const images = receipt.media?.images;
  if (!images?.length || images.length > 8)
    throw new DetachedMediaScopeUnavailable();
  const file = mediaFile(profile, receipt);
  const bytes = await stat(file);
  if (!bytes.isFile() || bytes.size > 28 * 1024 * 1024)
    throw new DetachedMediaScopeUnavailable();
  const items = JSON.parse(await readFile(file, "utf8")) as Array<{
    id: string;
    asset: ImageAttachment;
  }>;
  if (!Array.isArray(items) || items.length !== images.length)
    throw new DetachedMediaScopeUnavailable();
  let total = 0;
  return images.map(({ id }, index) => {
    const entry = items[index];
    if (
      entry?.id !== id ||
      typeof entry.asset?.data !== "string" ||
      !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(
        entry.asset.mimeType,
      )
    )
      throw new DetachedMediaScopeUnavailable();
    total += Buffer.byteLength(entry.asset.data, "base64");
    if (total > maximumWorkspaceImageBytes)
      throw new DetachedMediaScopeUnavailable();
    return {
      kind: "messenger-image",
      id: JSON.stringify([receipt.conversationId, receipt.messageId, id]),
      position: 0,
      body: entry.asset,
    };
  });
}

export async function removeDetachedMedia(
  profile: string,
  receipt: DetachedFinalReceipt,
): Promise<void> {
  await unlink(mediaFile(profile, receipt)).catch(() => undefined);
  await unlink(mediaManifest(profile, receipt)).catch(() => undefined);
}
