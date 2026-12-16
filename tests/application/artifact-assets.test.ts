import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, rename, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  maximumArtifactBytes,
  pdfResponse,
  readWorkspaceArtifact,
} from "../../src/artifact-assets.ts";

test(
  "PDF reads respect backpressure, cancellation and document identity",
  { skip: process.platform !== "linux" },
  async (t) => {
    const folder = await mkdtemp(path.join(os.tmpdir(), "cod-pdf-"));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const file = path.join(folder, "example.pdf");
    const bytes = Buffer.alloc(maximumArtifactBytes + 51, 65);
    bytes.write("end of document", bytes.length - 15);
    await writeFile(file, bytes);
    const read = (cursor?: unknown) =>
      readWorkspaceArtifact([folder], file, "example.pdf", cursor);
    const first = await read();
    const chunkBytes = Buffer.byteLength(first.data, "base64");
    assert.ok(chunkBytes > 0 && chunkBytes < maximumArtifactBytes);
    const second = { version: first.pdf!.version, offset: chunkBytes };
    await assert.rejects(read({ ...second, offset: 1 }), /Invalid/);
    await assert.rejects(read({ ...second, offset: Infinity }), /Invalid/);
    await assert.rejects(read({ ...second, version: "wrong" }), /Invalid/);
    const sibling = path.join(folder, "neighbor.html");
    await writeFile(sibling, "<h1>Another document</h1>");
    await assert.rejects(
      readWorkspaceArtifact([folder], file, "neighbor.html"),
      /unavailable/,
    );
    await assert.rejects(
      readWorkspaceArtifact([folder], sibling, "neighbor.html", second),
      /Invalid/,
    );
    let requests = 0;
    const cancelled = pdfResponse(
      first,
      (cursor) => {
        requests++;
        return read(cursor);
      },
      () => true,
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests, 0);
    await cancelled.body!.cancel();
    assert.equal(requests, 0);
    let active = true;
    const closed = pdfResponse(
      first,
      (cursor) => {
        requests++;
        return read(cursor);
      },
      () => active,
    );
    active = false;
    await assert.rejects(closed.arrayBuffer(), /cancelled/);
    assert.equal(requests, 0);
    const complete = pdfResponse(first, read, () => true);
    assert.equal(complete.headers.get("content-length"), String(bytes.length));
    assert.deepEqual(Buffer.from(await complete.arrayBuffer()), bytes);
    const changed = path.join(folder, "changed.pdf");
    await writeFile(changed, bytes);
    await rename(changed, file);
    await assert.rejects(read(second), /changed/);
    await assert.rejects(
      pdfResponse(first, read, () => true).arrayBuffer(),
      /changed/,
    );
    const retry = await read();
    assert.notEqual(retry.pdf!.version, first.pdf!.version);
    await rename(file, changed);
    await symlink(changed, file);
    await assert.rejects(
      read({ ...second, version: retry.pdf!.version }),
      /changed/,
    );
  },
);
