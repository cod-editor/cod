import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const maximumArtifactBytes = 8 * 1024 * 1024;
const pdfChunkBytes = 1024 * 1024;
interface PdfCursor {
  offset: number;
  version: string;
}
interface ArtifactAsset {
  contentType: string;
  data: string;
  pdf?: { size: number; version: string };
}
export type ArtifactReader = (
  reference: string,
  cursor?: PdfCursor,
) => Promise<ArtifactAsset>;

function pdfVersion(info: BigIntStats) {
  return createHash("sha256")
    .update(
      [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":"),
    )
    .digest("hex");
}

export const artifactTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".jsonl": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export function artifactPathInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return (
    relative !== ".." &&
    !relative.startsWith(".." + path.sep) &&
    !path.isAbsolute(relative)
  );
}

export function validArtifactReference(reference: string): boolean {
  return (
    reference.length > 0 &&
    reference.length <= 16_384 &&
    !reference.includes("\\") &&
    !reference.includes("\0") &&
    !/%(?:2e|2f|5c|00)/i.test(reference) &&
    reference.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

export async function resolveWorkspaceArtifact(
  folders: string[],
  entry: string,
  kind: "page" | "preview",
) {
  const pdf = kind === "preview" && /\.pdf$/i.test(entry);
  const extension = pdf ? /\.pdf$/i : /\.html?$/i;
  const description = pdf ? "a PDF" : "an HTML artifact";
  if (
    entry.length > 16_384 ||
    !path.isAbsolute(entry) ||
    !extension.test(entry)
  )
    throw new Error(`Choose ${description} inside the workspace folders`);
  const file = await realpath(entry);
  const roots = await Promise.all(
    folders.map((folder) => realpath(folder).catch(() => undefined)),
  );
  const metadata = await stat(file);
  if (
    !extension.test(file) ||
    !roots.some((root) => root && artifactPathInside(root, file)) ||
    !metadata.isFile()
  )
    throw new Error(`Choose ${description} inside the workspace folders`);
  if (!pdf && metadata.size > maximumArtifactBytes)
    throw new Error("Choose a workspace preview up to 8 MiB");
  return file;
}

export async function readWorkspaceArtifact(
  folders: string[],
  entry: string,
  reference: string,
  cursor?: unknown,
): Promise<ArtifactAsset> {
  if (!validArtifactReference(reference))
    throw new Error("Artifact asset is unavailable");
  const file = await resolveWorkspaceArtifact(folders, entry, "preview");
  if (file !== entry) throw new Error("Artifact entry has changed");
  const directory = path.dirname(file);
  const requested = path.join(directory, reference);
  const target = await realpath(requested);
  const pdf = /\.pdf$/i.test(file);
  const contentType = pdf
    ? "application/pdf"
    : artifactTypes[path.extname(target).toLowerCase()];
  if (
    !artifactPathInside(directory, target) ||
    !contentType ||
    (pdf && (target !== file || requested !== file))
  )
    throw new Error("Artifact asset is unavailable");
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat({ bigint: true });
    const size = Number(info.size);
    if (
      !info.isFile() ||
      !Number.isSafeInteger(size) ||
      (!pdf && size > maximumArtifactBytes) ||
      (await realpath(`/proc/self/fd/${handle.fd}`)) !== target
    )
      throw new Error("Artifact asset is unavailable");
    const document = pdf ? { size, version: pdfVersion(info) } : undefined;
    let offset = 0;
    if (cursor !== undefined) {
      if (
        !document ||
        !cursor ||
        typeof cursor !== "object" ||
        !("version" in cursor) ||
        cursor.version !== document.version ||
        !("offset" in cursor) ||
        typeof cursor.offset !== "number" ||
        !Number.isSafeInteger(cursor.offset) ||
        cursor.offset <= 0 ||
        cursor.offset >= size ||
        cursor.offset % pdfChunkBytes !== 0
      )
        throw new Error("Invalid or changed PDF continuation");
      offset = cursor.offset;
    }
    const length = pdf ? Math.min(size - offset, pdfChunkBytes) : size;
    const buffer = Buffer.alloc(length);
    let used = 0;
    while (used < length) {
      const { bytesRead } = await handle.read(
        buffer,
        used,
        length - used,
        offset + used,
      );
      if (!bytesRead) throw new Error("Artifact asset changed while reading");
      used += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (
      after.size !== info.size ||
      after.mtimeNs !== info.mtimeNs ||
      after.ctimeNs !== info.ctimeNs
    )
      throw new Error("Artifact asset changed while reading");
    return { data: buffer.toString("base64"), contentType, pdf: document };
  } finally {
    await handle.close();
  }
}

// Read at most one authenticated chunk per pull. Closing the document stops
// subsequent reads without keeping an open file descriptor on the host.
export function pdfResponse(
  first: ArtifactAsset,
  next: (cursor: PdfCursor) => Promise<ArtifactAsset>,
  active: () => boolean,
) {
  const { size, version } = first.pdf ?? {};
  if (
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0 ||
    typeof version !== "string" ||
    !/^[a-f0-9]{64}$/.test(version)
  )
    throw new Error("Invalid PDF metadata");
  let offset = 0;
  const enqueue = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    asset: ArtifactAsset,
  ) => {
    if (!active() || controller.desiredSize === null)
      throw new Error("PDF read cancelled");
    const length = Math.min(size - offset, pdfChunkBytes);
    if (
      asset.contentType !== "application/pdf" ||
      asset.pdf?.size !== size ||
      asset.pdf?.version !== version ||
      typeof asset.data !== "string" ||
      asset.data.length !== Math.ceil(length / 3) * 4
    )
      throw new Error("Invalid PDF response");
    const bytes = Buffer.from(asset.data, "base64");
    if (bytes.length !== length) throw new Error("Invalid PDF chunk length");
    if (bytes.length) controller.enqueue(bytes);
    offset += length;
    if (offset === size) controller.close();
  };
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        enqueue(controller, first);
      },
      async pull(controller) {
        if (!active()) throw new Error("PDF read cancelled");
        enqueue(controller, await next({ offset, version }));
      },
    }),
    {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Length": String(size),
        "X-Content-Type-Options": "nosniff",
      },
    },
  );
}
