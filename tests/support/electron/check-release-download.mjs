import assert from "node:assert/strict";
import { app } from "electron";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { ReleaseInstaller } from "../../../src/release-install.ts";
import { chromiumReleaseDownload } from "../../../src/release-download.ts";
import { releaseImage } from "../../../src/release-update.ts";

// Verifies the release download in the real Electron main process:
//
//  - the download performs no Node DNS lookup,
//  - a redirect is reported instead of followed,
//  - an abort cancels the download and leaves no partial file.
const body = "An invented Cod update download.";
const version = "0.4.1";
const update = {
  version,
  downloadUrl: releaseImage(version).downloadUrl,
  size: Buffer.byteLength(body),
  sha256: createHash("sha256").update(body).digest("hex"),
};

const desktop = {
  async quarantine() {},
  async open() {},
  async isMounted() {
    return false;
  },
  async eject() {
    return true;
  },
};

async function check() {
  let closed = false;
  const server = createServer((request, response) => {
    if (request.url === "/redirect") {
      response.statusCode = 302;
      response.setHeader("location", "/asset");
      response.end();
      return;
    }
    if (request.url === "/finite") {
      response.setHeader("content-type", "application/octet-stream");
      response.end(body);
      return;
    }
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.write(Buffer.alloc(64, 1));
    const timer = setInterval(() => {
      if (!response.writableEnded) response.write(Buffer.alloc(64, 1));
    }, 20);
    response.on("close", () => {
      closed = true;
      clearInterval(timer);
    });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  const origin = `http://localhost:${server.address().port}`;

  const dns = process.getBuiltinModule("node:dns");
  const originalLookup = dns.lookup;
  let lookups = 0;
  dns.lookup = (...args) => {
    lookups += 1;
    return originalLookup.apply(dns, args);
  };

  const profile = await mkdtemp(path.join(tmpdir(), "cod-download-fixture-"));
  try {
    // A redirect is reported, never followed.
    const download = chromiumReleaseDownload();
    const redirected = await download(origin + "/redirect", {
      signal: new AbortController().signal,
    });
    assert.equal(redirected.status, 302);
    assert.equal(redirected.redirect, origin + "/asset");
    assert.equal(redirected.body, null);

    // A direct download streams the body.
    const direct = await download(origin + "/finite", {
      signal: new AbortController().signal,
    });
    assert.equal(direct.status, 200);
    assert.equal(direct.ok, true);
    assert.ok(direct.body);
    const reader = direct.body.getReader();
    let received = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += new TextDecoder().decode(value);
    }
    assert.equal(received, body);

    // An abort during the body closes the request. Cancelling the reader
    // alone would leave the download running in the background.
    closed = false;
    const during = new AbortController();
    const streaming = await download(origin + "/asset", {
      signal: during.signal,
    });
    const streamingReader = streaming.body.getReader();
    await streamingReader.read();
    during.abort();
    await assert.rejects(streamingReader.read());
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(closed, true);

    // An abort before the request starts rejects it.
    const early = new AbortController();
    early.abort();
    await assert.rejects(
      download(origin + "/asset", { signal: early.signal }),
      (error) => error.name === "AbortError",
    );

    // The installer verifies and caches the downloaded image.
    const installer = new ReleaseInstaller(
      profile,
      desktop,
      async (url, request) =>
        download(
          url === update.downloadUrl ? origin + "/finite" : url,
          request,
        ),
    );
    await installer.open(update, new AbortController().signal);
    assert.equal(await installer.ready(update), true);

    // An aborted download leaves no partial file behind. A separate profile
    // keeps the verified image from being reused instead of downloaded.
    const interrupted = await mkdtemp(
      path.join(tmpdir(), "cod-download-abort-"),
    );
    const aborted = new AbortController();
    let started = false;
    const stalling = new ReleaseInstaller(
      interrupted,
      desktop,
      async (_url, request) => {
        started = true;
        await new Promise((_resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () =>
              reject(new DOMException("The request was aborted", "AbortError")),
            { once: true },
          );
        });
        throw new Error("unreachable");
      },
    );
    const pending = stalling.open(update, aborted.signal);
    while (!started) await new Promise((resolve) => setImmediate(resolve));
    aborted.abort();
    await assert.rejects(pending);
    assert.equal(await stalling.ready(update), false);
    await rm(interrupted, { recursive: true, force: true });

    // No Node DNS lookup served any part of the download.
    assert.equal(lookups, 0);
    process.stdout.write(
      "PASS release download uses the Chromium stack, reports redirects, aborts cleanly and performs no Node DNS\n",
    );
  } finally {
    dns.lookup = originalLookup;
    server.closeAllConnections();
    server.close();
    await rm(profile, { recursive: true, force: true });
  }
  // Give stdout a turn to flush before the runtime is torn down.
  setTimeout(() => app.exit(0), 100);
}

// A top-level await on the ready event would deadlock the Electron entry
// module, so the check is started from the ready event itself.
app.whenReady().then(
  () => check(),
  (error) => {
    process.stderr.write(`FAIL release download check: ${error}\n`);
    app.exit(1);
  },
);
