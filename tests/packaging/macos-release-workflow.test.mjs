import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const workflow = new URL(
  "../../.github/workflows/macos-preview.yml",
  import.meta.url,
);

async function publishScript() {
  const definition = await readFile(workflow, "utf8");
  const publish = definition.split(/^  publish:\n/m)[1];
  const run = publish?.match(/^        run: \|\n((?: {10}[^\n]*\n|\n)+)/m)?.[1];
  assert.ok(run, "Expected the macOS publish job's shell step");
  return run.replace(/^ {10}/gm, "");
}

for (const channel of [
  { version: "1.2.3", flags: ["--latest"], title: "macOS" },
  {
    version: "1.2.3-preview.4",
    flags: ["--prerelease", "--latest=false"],
    title: "macOS preview",
  },
]) {
  test(`${channel.title} release verifies and attaches the disk image and checksum`, async (t) => {
    const directory = await mkdtemp(
      path.join(tmpdir(), "cod-release-workflow-"),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    const binaries = path.join(directory, "bin");
    const scripts = path.join(directory, "scripts");
    await mkdir(binaries);
    await mkdir(scripts);
    await copyFile(
      new URL("../../scripts/release-notes.mjs", import.meta.url),
      path.join(scripts, "release-notes.mjs"),
    );
    await writeFile(
      path.join(binaries, "gh"),
      String.raw`#!/bin/sh
set -eu
case "$1" in
  api) printf '%s\n' "$CHECK_PASSED" ;;
  release) printf '%s\n' "$@" >> "$RELEASE_CALL" ;;
  *) exit 2 ;;
esac
`,
      { mode: 0o755 },
    );
    if (process.platform === "darwin") {
      await writeFile(
        path.join(binaries, "sha256sum"),
        '#!/bin/sh\nexec /usr/bin/shasum -a 256 "$@"\n',
        { mode: 0o755 },
      );
    }
    const versionTag = `v${channel.version}`;
    const diskImage = `Cod-${channel.version}-macOS-arm64.dmg`;
    const checksum = `${diskImage}.sha256`;
    const releaseCall = path.join(directory, "release-call.txt");
    const environment = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GITHUB_REPOSITORY: "invented/cod",
      VERSION_TAG: versionTag,
      DMG: diskImage,
      RELEASE_CALL: releaseCall,
      PATH: binaries + path.delimiter + process.env.PATH,
    };
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: directory,
        env: environment,
        encoding: "utf8",
      }).trim();
    git("init", "--quiet");
    git(
      "-c",
      "user.name=Release Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--quiet",
      "--allow-empty",
      "--no-gpg-sign",
      "-m",
      "Checked fixture",
    );
    const revision = git("rev-parse", "HEAD");
    git("tag", versionTag);
    git("remote", "add", "origin", ".");
    git("update-ref", "refs/remotes/origin/master", revision);
    const notes = "Verified fixture release.\n";
    await writeFile(
      path.join(directory, "CHANGELOG.md"),
      `## ${channel.version}\n\n${notes}`,
    );
    const imageContent = "Invented disk image bytes.\n";
    const digest = createHash("sha256").update(imageContent).digest("hex");
    await writeFile(
      path.join(directory, checksum),
      `${digest}  ${diskImage}\n`,
    );

    const script = await publishScript();
    const publish = (overrides = {}) =>
      spawnSync("bash", ["-c", script], {
        cwd: directory,
        env: {
          ...environment,
          GITHUB_SHA: revision,
          CHECK_PASSED: "true",
          ...overrides,
        },
        encoding: "utf8",
        timeout: 10000,
      });
    const image = path.join(directory, diskImage);
    await writeFile(image, "Tampered fixture image.");
    const rejected = publish();
    assert.equal(rejected.status, 1, rejected.stderr);
    await assert.rejects(readFile(releaseCall), { code: "ENOENT" });

    await writeFile(image, imageContent);
    const checksumFile = path.join(directory, checksum);
    await writeFile(path.join(directory, "unrelated.dmg"), imageContent);
    await writeFile(checksumFile, `${digest}  unrelated.dmg\n`);
    assert.equal(publish().status, 1);
    await assert.rejects(readFile(releaseCall), { code: "ENOENT" });
    await writeFile(checksumFile, `${digest}  ${diskImage}\n`);
    assert.equal(publish({ CHECK_PASSED: "false" }).status, 1);
    await assert.rejects(readFile(releaseCall), { code: "ENOENT" });
    const dryRun = publish({ VERIFY_ONLY: "true", CHECK_PASSED: "false" });
    assert.equal(dryRun.status, 0, dryRun.stderr);
    assert.match(dryRun.stdout, /without publishing/);
    await assert.rejects(readFile(releaseCall), { code: "ENOENT" });
    const result = publish();
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      (await readFile(releaseCall, "utf8")).trimEnd().split("\n"),
      [
        "release",
        "create",
        versionTag,
        diskImage,
        checksum,
        "--verify-tag",
        ...channel.flags,
        "--title",
        `Cod ${channel.version} (${channel.title})`,
        "--notes-file",
        "release-notes.md",
      ],
    );
    assert.equal(
      await readFile(path.join(directory, "release-notes.md"), "utf8"),
      notes,
    );
  });
}
