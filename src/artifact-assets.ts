import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";

export const maximumArtifactBytes = 8 * 1024 * 1024;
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
  if (metadata.size > maximumArtifactBytes)
    throw new Error("Choose a workspace preview up to 8 MiB");
  return file;
}

export async function readWorkspaceArtifact(
  folders: string[],
  entry: string,
  reference: string,
) {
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
    (pdf && target !== file)
  )
    throw new Error("Artifact asset is unavailable");
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await handle.stat();
    if (
      !info.isFile() ||
      info.size > maximumArtifactBytes ||
      (await realpath(`/proc/self/fd/${handle.fd}`)) !== target
    )
      throw new Error("Artifact asset is unavailable");
    const buffer = Buffer.alloc(info.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        used,
        buffer.length - used,
        used,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used > info.size)
      throw new Error("Artifact asset changed while reading");
    return {
      data: buffer.subarray(0, used).toString("base64"),
      contentType,
    };
  } finally {
    await handle.close();
  }
}
