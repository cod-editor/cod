import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, access, mkdtemp, readdir, rm } from "node:fs/promises";
import {
  readReleaseNotes,
  releaseNotesFile,
} from "../../../scripts/release-notes.mjs";
import { bitwardenRelease } from "../../../scripts/bitwarden-release.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";

const execute = promisify(execFile);
const artifact = path.resolve(process.argv[2] ?? "");
if (!process.argv[2] || process.platform !== "darwin")
  throw new Error("Usage on macOS: node check-package.mjs PACKAGE_DIRECTORY");
const bundle = path.join(artifact, "Cod.app");
const app = path.join(bundle, "Contents/Resources/app");
await execute("codesign", ["--verify", "--deep", "--strict", bundle]);
const { stdout: plistJson } = await execute("plutil", [
  "-convert",
  "json",
  "-o",
  "-",
  path.join(bundle, "Contents/Info.plist"),
]);
const plist = JSON.parse(plistJson);
if (plist.CFBundleIdentifier !== "dev.cod.desktop")
  throw new Error("Packaged bundle has the wrong application identity");
if (plist.CFBundleExecutable !== "Cod")
  throw new Error(
    "Packaged macOS executable must not be the Electron launcher",
  );
const executable = path.join(
  bundle,
  "Contents/MacOS",
  plist.CFBundleExecutable,
);
await execute("codesign", [
  "--verify",
  "--strict",
  path.join(bundle, "Contents/MacOS/cod-update-helper"),
]);
const expectedVersion = process.argv[3];
const manifest = JSON.parse(
  await readFile(path.join(app, "package.json"), "utf8"),
);
const modules = path.join(app, "node_modules");
const extension = path.join(app, "extensions/bitwarden");
if (
  "mermaid" in (manifest.dependencies ?? {}) ||
  (await readdir(modules)).includes("mermaid")
)
  throw new Error("Packaged app ships a standalone Mermaid dependency");
for (const directory of [modules, extension]) {
  const entries = await readdir(directory, { recursive: true });
  if (entries.some((entry) => entry.endsWith(".map")))
    throw new Error(`Packaged source map in ${path.relative(app, directory)}`);
}
const extensionManifest = JSON.parse(
  await readFile(path.join(extension, "manifest.json"), "utf8"),
);
const provenance = JSON.parse(
  await readFile(path.join(extension, "COD-PROVENANCE.json"), "utf8"),
);
if (
  extensionManifest.version !== bitwardenRelease.version ||
  provenance.sha256 !== bitwardenRelease.sha256
)
  throw new Error("Packaged Bitwarden release or archive hash differs");
for (const asset of [
  extensionManifest.action.default_popup,
  extensionManifest.background.service_worker,
  ...Object.values(extensionManifest.icons),
])
  await access(path.join(extension, asset));
if (
  expectedVersion &&
  (manifest.version !== expectedVersion ||
    plist.CFBundleShortVersionString !== expectedVersion.split("-")[0] ||
    plist.CFBundleVersion !== expectedVersion.split("-")[0])
)
  throw new Error(
    "Packaged application version does not match the release tag",
  );
if (expectedVersion && expectedVersion !== "0.0.0") {
  const bundled = await readFile(path.join(app, releaseNotesFile), "utf8");
  const expected = await readReleaseNotes(
    new URL("../../../CHANGELOG.md", import.meta.url),
    expectedVersion,
  );
  if (bundled !== expected)
    throw new Error("Packaged notes differ from the tagged changelog");
}
const schemes = (plist.CFBundleURLTypes ?? []).flatMap(
  (entry) => entry.CFBundleURLSchemes ?? [],
);
if (!schemes.includes("http") || !schemes.includes("https"))
  throw new Error("Packaged browser does not declare both web URL schemes");
for (const key of [
  "NSCameraUsageDescription",
  "NSMicrophoneUsageDescription",
  "NSLocationUsageDescription",
])
  if (typeof plist[key] !== "string" || !plist[key].trim())
    throw new Error(`Missing permission description: ${key}`);

const png = await readFile(path.join(app, "dist/cod-icon.png"));
const logoHash = createHash("sha256").update(png).digest("hex");
if (
  logoHash !==
  "bb82c4ce6cc59e896861a6813d114b26c2b1eb9d7735169420017e45997a65f3"
)
  throw new Error(
    "Packaged logo differs from the original Zed-based Cod asset",
  );
await access(path.join(bundle, "Contents/Resources/cod.icns"));
const skill = await readFile(
  path.join(app, "plugins/cod/skills/cod/SKILL.md"),
  "utf8",
);
if (!skill.includes("COD_NODE_PATH"))
  throw new Error("Packaged skill is stale");
await access(path.join(app, "plugins/cod/hooks/status-hook.mjs"));
const mode = process.env.COD_VERIFY_PACKAGE_MODE;
const verifyRuntime = mode !== "release-integrity";
if (verifyRuntime) {
  const { stdout: help } = await execute(
    path.join(artifact, "codctl"),
    ["--help"],
    {
      timeout: 10000,
    },
  );
  if (!help.includes("conversation handoff") || !help.includes("page open"))
    throw new Error("Packaged CLI misses implemented commands");
  const ptyScript = `
const pty = require(${JSON.stringify(path.join(app, "node_modules/@homebridge/node-pty-prebuilt-multiarch"))});
const terminal = pty.spawn('/bin/sh', ['-c', 'test -t 0 && test -t 1 && test -t 2 && printf COD_PACKAGE_PTY_OK'], { cols: 80, rows: 24, env: process.env });
let text = '';
const timer = setTimeout(() => { terminal.kill(); process.exit(2); }, 5000);
terminal.onData(chunk => { text += chunk; });
terminal.onExit(() => { clearTimeout(timer); if (!text.includes('COD_PACKAGE_PTY_OK')) process.exit(3); console.log('PASS native PTY'); });
`;
  await execute(executable, ["-e", ptyScript], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 10000,
  });
  const profile = await mkdtemp(path.join(tmpdir(), "cod-package-state-"));
  try {
    const file = path.join(profile, "workspace.sqlite");
    const worker = path.join(app, "dist/sqlite-state-worker.cjs");
    const sqliteScript = `
const { existsSync } = require('node:fs');
const { Worker } = require('node:worker_threads');
const file = ${JSON.stringify(file)};
const db = new Worker(${JSON.stringify(worker)}, { workerData: file });
db.postMessage({ id: 1, request: { operation: 'load' } });
db.on('message', ({ id, value, error }) => {
  if (error) throw new Error(error);
  if (id === 1) {
    if (!Array.isArray(value) || value.length || existsSync(file)) throw new Error('Invalid read-only state');
    db.postMessage({ id: 2, request: { operation: 'open' } });
  } else if (id === 2) {
    db.postMessage({ id: 3, request: { operation: 'close' } });
  } else {
    void db.terminate();
  }
});
`;
    await execute(executable, ["-e", sqliteScript], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 10000,
    });
    if (
      (await readFile(file)).subarray(0, 16).toString() !== "SQLite format 3\0"
    )
      throw new Error(
        "Packaged workspace worker did not create a SQLite database",
      );
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
}
const verifyLaunch = mode === "hosted-product";
if (verifyLaunch) {
  if (
    process.env.GITHUB_ACTIONS !== "true" ||
    process.env.RUNNER_ENVIRONMENT !== "github-hosted"
  )
    throw new Error(
      "Packaged GUI verification requires the hosted macOS runner",
    );
  await execute(
    process.execPath,
    ["--test", "tests/providers/provider-environment.test.ts"],
    { timeout: 30_000 },
  );
  const { _electron } = await import("@playwright/test");
  const data = await mkdtemp(path.join(tmpdir(), "cod-installed-launch-"));
  try {
    for (const stall of [true, false]) {
      const app = await _electron.launch({
        executablePath: executable,
        args: [`--user-data-dir=${path.join(data, "chromium")}`],
        env: { ...process.env, COD_DATA_DIR: data },
        chromiumSandbox: true,
        timeout: 30_000,
      });
      const desktop = app.process();
      try {
        const window = await app.firstWindow({ timeout: 30_000 });
        await window
          .locator("[data-pane-id]")
          .first()
          .waitFor({ timeout: 15_000 });
        if (await app.evaluate(({ app }) => !app.isPackaged))
          throw new Error(
            "Verification launched an unpackaged Electron instance",
          );
        if (stall) {
          // Block JS after the final quit notification, as native teardown would.
          await app.evaluate(({ app }) => {
            app.once("will-quit", () => {
              app.once("quit", () => {
                Atomics.wait(
                  new Int32Array(new SharedArrayBuffer(4)),
                  0,
                  0,
                  15_000,
                );
              });
            });
          });
        }
      } finally {
        await app.close();
      }
      const marker = JSON.parse(
        await readFile(path.join(data, "diagnostics/session.json"), "utf8"),
      );
      if (!marker.clean || marker.pid !== desktop.pid)
        throw new Error(
          "Packaged Cod did not commit shutdown for the original process",
        );
      if (stall ? desktop.signalCode !== "SIGKILL" : desktop.exitCode !== 0)
        throw new Error("Unexpected packaged Cod exit after quit");
    }
  } finally {
    await rm(data, { recursive: true, force: true });
  }
}
console.log(
  JSON.stringify(
    {
      artifact,
      signature: "PASS local ad-hoc codesign --verify --deep --strict",
      updateHelper: "PASS packaged native update helper signature",
      ...(verifyRuntime
        ? {
            cli: "PASS real packaged Electron-as-Node CLI help",
            pty: "PASS packaged native PTY with three TTY descriptors",
            workspaceState:
              "PASS packaged SQLite worker opens a workspace profile",
          }
        : {}),
      originalLogoSha256: logoHash,
      agentPlugin: "PASS included",
      runtimeAssets:
        "PASS no standalone Mermaid or source maps, pinned Bitwarden assets present",
      ...(expectedVersion && expectedVersion !== "0.0.0"
        ? { releaseNotes: "PASS exact tagged changelog section" }
        : {}),
      ...(verifyLaunch
        ? {
            macOSGui:
              "PASS installed package launch, stalled quit recovery and normal quit after restart on hosted macOS",
          }
        : {}),
      notarization: "NOT_PERFORMED",
    },
    null,
    2,
  ),
);
