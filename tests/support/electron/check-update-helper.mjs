import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  macReleaseDesktop,
  macReleaseRestart,
} from "../../../src/release-update-macos.ts";
import {
  classifyInstallTransaction,
  prepareReleaseUpdate,
  settleInstallTransaction,
} from "../../../src/release-update-record.ts";

const exec = promisify(execFile);

async function run(program, args) {
  return exec(program, args, { timeout: 60_000 });
}

const controller = `
  const { spawn } = require("node:child_process");
  const { createInterface } = require("node:readline");
  const { chmodSync, closeSync, openSync, readFileSync, writeFileSync } = require("node:fs");
  const { dirname, join } = require("node:path");
  const [decision, helper, ...args] = process.argv.slice(1);
  const unauthenticated = decision === "stall-without-peer";
  let input = "pipe";
  if (unauthenticated) {
    const file = join(args[1], "commit-fixture");
    writeFileSync(file, "commit\\n", { flag: "wx" });
    input = openSync(file, "r");
  }
  const updater = spawn(helper, args, { detached: true, stdio: [input, "pipe", "inherit"] });
  if (unauthenticated) closeSync(input);
  const output = createInterface({ input: updater.stdout });
  let ready = false;
  updater.on("error", (error) => { throw error; });
  updater.on("exit", (code) => { if (code !== 0 || !ready) process.exitCode = 1; });
  output.once("line", (line) => {
    if (line !== "ready") throw new Error("Expected a ready helper");
    const installed = readFileSync(args[2] + "/Contents/Resources/app/package.json", "utf8");
    if (JSON.parse(installed).version !== "1.0.0") throw new Error("Exchanged before quit");
    ready = true;
    console.log(line);
    if (decision === "cancel") {
      updater.stdin.end();
      return;
    }
    if (decision === "deny") chmodSync(dirname(args[2]), 0o500);
    if (unauthenticated) return;
    updater.stdin.end("commit\\n", () => {
      if (decision !== "stall") process.exit(0);
    });
  });
`;

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("The native updater did not finish");
}

const directory = await realpath(
  await mkdtemp(path.join(tmpdir(), "cod-update-fixture-")),
);
const applications = path.join(directory, "Applications");
const installed = path.join(applications, "Cod.app");
const imageRoot = path.join(directory, "image");
const storage = path.join(directory, "release-updates");
const receipt = path.join(storage, "install-transaction.json");
const cache = path.join(storage, "v2.0.0-fixture");
const image = path.join(cache, "CodFixture.dmg");
const helper = path.join(directory, "update-helper");
const binary = (bundle) => path.join(bundle, "Contents/MacOS/Cod");
const manifest = (bundle) =>
  path.join(bundle, "Contents/Resources/app/package.json");

async function appVersion(bundle) {
  return JSON.parse(await readFile(manifest(bundle), "utf8")).version;
}

async function fileIdentity(target) {
  const info = await lstat(target);
  return { device: info.dev, inode: info.ino };
}

async function staged() {
  return (await readdir(applications)).filter((name) =>
    name.startsWith(".cod-update-"),
  );
}

async function handoff(decision, executable = process.execPath) {
  return run(executable, [
    "-e",
    controller,
    decision,
    helper,
    "install",
    storage,
    installed,
    "1.0.0",
    "2.0.0",
    image,
  ]);
}

async function createBundle(bundle, source, version) {
  await mkdir(path.dirname(binary(bundle)), { recursive: true });
  await mkdir(path.dirname(manifest(bundle)), { recursive: true });
  await writeFile(manifest(bundle), JSON.stringify({ version }));
  await writeFile(
    path.join(bundle, "Contents/Info.plist"),
    `
    <?xml version="1.0" encoding="UTF-8"?>
    <plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>dev.cod.desktop</string>
      <key>CFBundleExecutable</key><string>Cod</string>
      <key>CFBundlePackageType</key><string>APPL</string>
    </dict></plist>`.trim(),
  );
  await run("/usr/bin/xcrun", ["clang", source, "-o", binary(bundle)]);
  await run("/usr/bin/codesign", ["--force", "--sign", "-", bundle]);
}

try {
  await mkdir(storage, { mode: 0o700 });
  await mkdir(cache);
  const source = path.join(directory, "fixture.c");
  await writeFile(
    source,
    `
#include <unistd.h>
int main(int argc, char **argv) {
  if (argc > 1) pause();
  return 0;
}
`,
  );
  await createBundle(installed, source, "1.0.0");
  await createBundle(path.join(imageRoot, "Cod.app"), source, "2.0.0");
  await run("/usr/bin/xcrun", [
    "swiftc",
    "-O",
    "-D",
    "COD_UPDATE_FIXTURE",
    "src/macos/release-helper.swift",
    "-o",
    helper,
  ]);
  const launchPolicy = async (pid) =>
    JSON.parse(
      (await run(helper, ["launch-policy", installed, String(pid)])).stdout,
    );
  const launchPolicyWithoutInstalledProcess = {
    freshReplacement: true,
    replacementPrompts: false,
    ordinaryPrompts: true,
    ordinaryFresh: false,
    matchesInstalledExecutable: false,
  };
  const existing = spawn(binary(installed), ["hold"], { stdio: "ignore" });
  const launched = once(existing, "spawn");
  const exited = once(existing, "exit");
  try {
    await launched;
    assert.deepEqual(await launchPolicy(existing.pid), {
      ...launchPolicyWithoutInstalledProcess,
      matchesInstalledExecutable: true,
    });
    assert.deepEqual(
      await launchPolicy(process.pid),
      launchPolicyWithoutInstalledProcess,
    );
    const previousExecutable = path.join(directory, "previous-executable");
    await rename(binary(installed), previousExecutable);
    try {
      await copyFile(previousExecutable, binary(installed));
      assert.deepEqual(
        await launchPolicy(existing.pid),
        launchPolicyWithoutInstalledProcess,
      );
    } finally {
      await rename(previousExecutable, binary(installed));
    }
  } finally {
    existing.kill();
    await exited;
  }
  assert.deepEqual(
    await launchPolicy(existing.pid),
    launchPolicyWithoutInstalledProcess,
  );
  console.log(
    "PASS fresh replacement launch, helper-owned errors and exact live executable identity",
  );

  const installedHelper = path.join(
    path.dirname(binary(installed)),
    "cod-update-helper",
  );
  await copyFile(helper, installedHelper);
  await chmod(installedHelper, 0o700);
  await run("/usr/bin/hdiutil", [
    "create",
    "-volname",
    "Cod Update Fixture",
    "-srcfolder",
    imageRoot,
    "-fs",
    "HFS+",
    "-format",
    "UDZO",
    image,
  ]);
  await macReleaseDesktop(async () => {
    throw new Error("The fixture must not open a desktop app or disk image.");
  }).quarantine(image, "https://example.invalid/cod-update-fixture.dmg");

  const installer = await macReleaseRestart(binary(installed), directory);
  assert(installer);
  const restart = await installer.prepare(image, "1.0.0", "2.0.0");
  assert.equal(await appVersion(installed), "1.0.0");
  assert.equal((await staged()).length, 1);
  restart.cancel();
  await waitFor(async () => (await staged()).length === 0);
  assert.equal(await appVersion(installed), "1.0.0");
  assert.deepEqual(await staged(), []);

  await chmod(applications, 0o500);
  try {
    await assert.rejects(handoff("quit"));
    assert.equal(await appVersion(installed), "1.0.0");
  } finally {
    await chmod(applications, 0o700);
  }
  const damagedRoot = path.join(directory, "incomplete-image");
  const damagedImage = path.join(directory, "Incomplete.dmg");
  await mkdir(damagedRoot);
  await writeFile(
    path.join(damagedRoot, "fixture.txt"),
    "There is no app here.",
  );
  await run("/usr/bin/hdiutil", [
    "create",
    "-volname",
    "Incomplete Fixture",
    "-srcfolder",
    damagedRoot,
    "-fs",
    "HFS+",
    "-format",
    "UDZO",
    damagedImage,
  ]);
  await macReleaseDesktop(async () => {
    throw new Error("The fixture must not open a desktop app or disk image.");
  }).quarantine(damagedImage, "https://example.invalid/incomplete.dmg");
  await assert.rejects(
    run(helper, [
      "install",
      storage,
      installed,
      "1.0.0",
      "2.0.0",
      damagedImage,
    ]),
    /Could not copy Cod from the verified disk image/,
  );
  assert.equal(await appVersion(installed), "1.0.0");
  assert.deepEqual(await staged(), []);

  try {
    const denied = await handoff("deny");
    assert.match(
      denied.stderr,
      /Permission denied|operation couldn.t be completed/i,
    );
    assert.equal(await appVersion(installed), "1.0.0");
    await assert.rejects(readFile(receipt, "utf8"), { code: "ENOENT" });
  } finally {
    await chmod(applications, 0o700);
    for (const name of await staged())
      await rm(path.join(applications, name), { recursive: true });
  }

  await handoff("quit");
  await waitFor(async () => (await appVersion(installed)) === "2.0.0");
  const stagedNames = await staged();
  assert.equal(stagedNames.length, 1);
  const backup = path.join(applications, stagedNames[0], "Cod.app");
  assert.equal(await appVersion(backup), "1.0.0");
  await run("/usr/bin/codesign", ["--verify", "--strict", installed]);
  await assert.rejects(
    run("/usr/bin/xattr", ["-p", "com.apple.quarantine", installed]),
  );
  await assert.rejects(
    run("/usr/bin/xattr", ["-p", "com.apple.quarantine", binary(installed)]),
  );
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).version, "2.0.0");
  await assert.rejects(run(helper, ["complete", storage, installed, "1.0.0"]));
  assert.equal(await appVersion(backup), "1.0.0");

  await run(helper, ["restore", storage, installed, "2.0.0"]);
  assert.equal(await appVersion(installed), "1.0.0");
  assert.equal(await appVersion(backup), "2.0.0");
  await run(helper, ["complete", storage, installed, "1.0.0"]);
  assert.deepEqual(await staged(), []);

  // Use the installed executable as the updater's direct parent. A real
  // socketpair proves its process identity even when it stalls after commit.
  await copyFile(process.execPath, binary(installed));
  await run("/usr/bin/codesign", ["--force", "--sign", "-", installed]);
  const watchQuit = `
    const { prepareMacQuit } = require("./src/release-update-macos.ts");
    prepareMacQuit().then(guard => {
      const wait = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
      wait();
      if (process.argv[1] === "cancel") return guard.cancel();
      void guard.commit();
      if (process.argv[1] === "stall") wait();
    });
  `;
  await run(binary(installed), ["-e", watchQuit, "cancel"]);
  await run(binary(installed), ["-e", watchQuit, "exit"]);
  await assert.rejects(run(binary(installed), ["-e", watchQuit, "stall"]), {
    signal: "SIGKILL",
  });
  console.log("PASS ordinary quit guards only committed, stalled desktop exit");
  await assert.rejects(handoff("stall-without-peer", binary(installed)), {
    code: 1,
    signal: null,
    stderr: "Cod did not finish quitting.\n",
  });
  assert.equal(await appVersion(installed), "1.0.0");
  assert.deepEqual(await staged(), []);
  await assert.rejects(readFile(receipt, "utf8"), { code: "ENOENT" });

  await assert.rejects(handoff("stall", binary(installed)), {
    signal: "SIGKILL",
  });
  await waitFor(async () => (await appVersion(installed)) === "2.0.0");
  await run(helper, ["restore", storage, installed, "2.0.0"]);
  await run(helper, ["complete", storage, installed, "1.0.0"]);
  assert.deepEqual(await staged(), []);
  console.log(
    "PASS committed quit recovers only the authenticated updater parent",
  );

  // A record of an update that never finished keeps the native helper from
  // installing anything. It can neither be completed nor restored, so the
  // app discards it and its staging directory itself.
  const staleStaging = path.join(applications, ".cod-update-stale");
  await mkdir(path.join(staleStaging, "Cod.app"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    receipt,
    JSON.stringify({
      installedPath: installed,
      stagingPath: staleStaging,
      version: "2.0.0",
      previous: { device: 0, inode: 0 },
      candidate: { device: 1, inode: 1 },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    run(helper, ["complete", storage, installed, "1.0.0"]),
    /stale/i,
  );
  await assert.rejects(
    run(helper, ["restore", storage, installed, "1.0.0"]),
    /stale/i,
  );
  await assert.rejects(
    run(helper, ["install", storage, installed, "1.0.0", "2.0.0", image]),
    /Another Cod update is waiting to finish/,
  );
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).version, "2.0.0");

  // The app removes the record and the staging directory, and the update
  // then installs without the manual fallback.
  const classified = await classifyInstallTransaction({
    profile: directory,
    installedBundle: installed,
  });
  assert.equal(classified.state, "stale");
  const settled = await settleInstallTransaction({
    profile: directory,
    installedBundle: installed,
  });
  assert.equal(settled.state, "stale");
  assert.equal(settled.stagingRemoved, true);
  await assert.rejects(readFile(receipt, "utf8"), { code: "ENOENT" });
  await assert.rejects(lstat(staleStaging), { code: "ENOENT" });

  // The end to end path: a profile with a stale record prepares the update,
  // the record is discarded when the helper refuses it, and the update
  // installs without the manual fallback.
  await writeFile(
    receipt,
    JSON.stringify({
      installedPath: installed,
      stagingPath: staleStaging,
      version: "2.0.0",
      previous: { device: 0, inode: 0 },
      candidate: { device: 1, inode: 1 },
    }),
    { mode: 0o600 },
  );
  await prepareReleaseUpdate(() => handoff("quit"), {
    profile: directory,
    installedBundle: installed,
  });
  await waitFor(async () => (await appVersion(installed)) === "2.0.0");
  // The retry replaced the stale record with the record of the install that
  // did finish.
  assert.equal(JSON.parse(await readFile(receipt, "utf8")).version, "2.0.0");
  await run(helper, ["complete", storage, installed, "2.0.0"]);
  await assert.rejects(readFile(receipt, "utf8"), { code: "ENOENT" });
  assert.deepEqual(await staged(), []);

  // A record whose candidate is the installed app is a finished installation.
  // The native helper completes it by discarding the staged backup.
  const finishedStaging = path.join(applications, ".cod-update-finished");
  await mkdir(finishedStaging, { recursive: true, mode: 0o700 });
  await createBundle(path.join(finishedStaging, "Cod.app"), source, "1.0.0");
  await writeFile(
    receipt,
    JSON.stringify({
      installedPath: installed,
      stagingPath: finishedStaging,
      version: "2.0.0",
      previous: await fileIdentity(path.join(finishedStaging, "Cod.app")),
      candidate: await fileIdentity(installed),
    }),
    { mode: 0o600 },
  );
  const finished = await classifyInstallTransaction({
    profile: directory,
    installedBundle: installed,
  });
  assert.equal(finished.state, "installed");
  await run(helper, ["complete", storage, installed, "2.0.0"]);
  await assert.rejects(readFile(receipt, "utf8"), { code: "ENOENT" });
  await assert.rejects(lstat(finishedStaging), { code: "ENOENT" });

  console.log(
    "PASS native update stage, cancel, permission denial, exchange, rollback, stale record, finished record and health acknowledgment",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
