import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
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

const exec = promisify(execFile);

async function run(program, args) {
  return exec(program, args, { timeout: 60_000 });
}

const controller = `
  const { spawn } = require("node:child_process");
  const { createInterface } = require("node:readline");
  const { chmodSync, readFileSync } = require("node:fs");
  const { dirname } = require("node:path");
  const [decision, helper, ...args] = process.argv.slice(1);
  const updater = spawn(helper, args, { detached: true, stdio: ["pipe", "pipe", "inherit"] });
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
    updater.stdin.end("commit\\n", () => process.exit(0));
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

async function staged() {
  return (await readdir(applications)).filter((name) =>
    name.startsWith(".cod-update-"),
  );
}

async function handoff(decision) {
  return run(process.execPath, [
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
  await writeFile(source, "int main(void) { return 0; }\n");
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

  await handoff("quit");
  await waitFor(async () => (await appVersion(installed)) === "2.0.0");
  await run(helper, ["complete", storage, installed, "2.0.0"]);
  assert.deepEqual(await staged(), []);
  await assert.rejects(readFile(receipt, "utf8"), { code: "ENOENT" });
  console.log(
    "PASS native update stage, cancel, permission denial, exchange, rollback and health acknowledgment",
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
