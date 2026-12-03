import path from "node:path";
import { open, realpath, stat } from "node:fs/promises";
import type { ImageAttachment } from "../providers/types";

export const maximumWorkspaceImageBytes = 20 * 1024 * 1024;

export async function resolveWorkspaceRelativeFiles(
  folders: readonly string[],
  reference: string,
  directory?: string,
): Promise<Array<{ path: string }>> {
  const matches = new Set<string>();
  for (const folder of folders)
    try {
      const root = await realpath(folder),
        candidate = await realpath(path.resolve(directory || root, reference));
      if (
        candidate.startsWith(root + path.sep) &&
        (await stat(candidate)).isFile()
      )
        matches.add(candidate);
    } catch {
      /* A missing candidate does not authorize another implicit root. */
    }
  return [...matches].map((path) => ({ path }));
}

export async function readImageFile(file: string): Promise<ImageAttachment> {
  const expected = await stat(file);
  if (expected.size > maximumWorkspaceImageBytes)
    throw new Error("Image exceeds 20 MiB");
  const handle = await open(file, "r");
  try {
    const actual = await handle.stat();
    if (
      actual.ino !== expected.ino ||
      actual.dev !== expected.dev ||
      !actual.isFile()
    )
      throw new Error("Image file changed while opening");
    const buffer = Buffer.alloc(
      Math.min(actual.size + 1, maximumWorkspaceImageBytes + 1),
    );
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        length,
        buffer.length - length,
        length,
      );
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > actual.size || length > maximumWorkspaceImageBytes)
      throw new Error("Image grew while reading");
    const bytes = buffer.subarray(0, length);
    const mimeType = bytes
      .subarray(0, 8)
      .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      ? "image/png"
      : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
        ? "image/jpeg"
        : ["GIF87a", "GIF89a"].includes(bytes.subarray(0, 6).toString("ascii"))
          ? "image/gif"
          : bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
              bytes.subarray(8, 12).toString("ascii") === "WEBP"
            ? "image/webp"
            : undefined;
    if (!mimeType) throw new Error("Unsupported or invalid image file");
    return {
      mimeType,
      data: bytes.toString("base64"),
      name: path.basename(file),
    };
  } finally {
    await handle.close();
  }
}
