import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  classifyInstallTransaction,
  completeReleaseStartup,
  prepareReleaseUpdate,
  settleInstallTransaction,
} from "../../src/release-update-record.ts";

async function fixture(context: TestContext) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "cod-record-")),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const profile = path.join(root, "profile");
  const storage = path.join(profile, "release-updates");
  const applications = path.join(root, "Applications");
  const installed = path.join(applications, "Cod.app");
  await mkdir(profile, { mode: 0o700 });
  await mkdir(storage, { mode: 0o700 });
  await mkdir(applications, { mode: 0o700 });
  await mkdir(installed, { mode: 0o700 });
  return { root, profile, storage, applications, installed };
}

async function writeRecord(
  storage: string,
  record: Record<string, unknown>,
): Promise<void> {
  await writeFile(
    path.join(storage, "install-transaction.json"),
    JSON.stringify(record),
    { mode: 0o600 },
  );
}

async function identity(target: string) {
  const info = await lstat(target);
  return { device: info.dev, inode: info.ino };
}

test("a profile without a record has no update record state", async (context) => {
  const f = await fixture(context);
  assert.deepEqual(
    await classifyInstallTransaction({
      profile: f.profile,
      installedBundle: f.installed,
    }),
    { state: "none" },
  );
  assert.deepEqual(
    await settleInstallTransaction({
      profile: f.profile,
      installedBundle: f.installed,
    }),
    { state: "none", stagingRemoved: true },
  );
});

test("a record whose candidate is the installed app is a finished installation", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(path.join(f.applications, "Cod.app")),
    candidate: await identity(f.installed),
  });
  const classified = await classifyInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.equal(classified.state, "installed");
  assert.equal(classified.record?.version, "2.0.0");
});

test("a record whose candidate is another app is stale", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  const other = path.join(f.applications, "Other.app");
  await mkdir(other, { mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: await identity(other),
  });
  const classified = await classifyInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.equal(classified.state, "stale");
});

test("a record whose candidate app is gone is stale", async (context) => {
  const f = await fixture(context);
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: path.join(f.applications, ".cod-update-abc123"),
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  const classified = await classifyInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.equal(classified.state, "stale");
});

test("a stale record is removed with its staging directory", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(path.join(staging, "Cod.app"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(staging, "Cod.app", "Info"), "staged");
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  const settled = await settleInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.deepEqual(settled, { state: "stale", stagingRemoved: true });
  await assert.rejects(
    lstat(path.join(f.storage, "install-transaction.json")),
    { code: "ENOENT" },
  );
  await assert.rejects(lstat(staging), { code: "ENOENT" });
});

test("an installed record is completed by discarding the staged backup", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(path.join(staging, "Cod.app"), { recursive: true, mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: await identity(f.installed),
  });
  const settled = await settleInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.deepEqual(settled, { state: "installed", stagingRemoved: true });
  await assert.rejects(
    lstat(path.join(f.storage, "install-transaction.json")),
    { code: "ENOENT" },
  );
  await assert.rejects(lstat(staging), { code: "ENOENT" });
});

test("the removal never follows a link out of the recorded staging path", async (context) => {
  const f = await fixture(context);
  const outside = path.join(f.root, "outside");
  await mkdir(outside, { mode: 0o700 });
  const keeper = path.join(outside, "keeper.txt");
  await writeFile(keeper, "Keep this file");
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await symlink(outside, path.join(staging, "Cod.app"));
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  const settled = await settleInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.equal(settled.state, "stale");
  assert.equal(await readFile(keeper, "utf8"), "Keep this file");
  await assert.rejects(
    lstat(path.join(f.storage, "install-transaction.json")),
    { code: "ENOENT" },
  );
});

test("a staged app that is a link keeps what it points at", async (context) => {
  const f = await fixture(context);
  const outside = path.join(f.root, "outside");
  await mkdir(outside, { mode: 0o700 });
  const keeper = path.join(outside, "keeper.txt");
  await writeFile(keeper, "Keep this file");
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await symlink(outside, path.join(staging, "Cod.app"));
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  const settled = await settleInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.equal(settled.state, "stale");
  assert.equal(await readFile(keeper, "utf8"), "Keep this file");
  await assert.rejects(
    lstat(path.join(f.storage, "install-transaction.json")),
    { code: "ENOENT" },
  );
});

test("a staging path outside the installed bundle is never removed", async (context) => {
  const f = await fixture(context);
  const outside = path.join(f.root, "outside");
  await mkdir(outside, { mode: 0o700 });
  const keeper = path.join(outside, "keeper.txt");
  await writeFile(keeper, "Keep this file");
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: outside,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  const settled = await settleInstallTransaction({
    profile: f.profile,
    installedBundle: f.installed,
  });
  assert.equal(settled.stagingRemoved, false);
  assert.equal(await readFile(keeper, "utf8"), "Keep this file");
  await assert.rejects(
    lstat(path.join(f.storage, "install-transaction.json")),
    { code: "ENOENT" },
  );
});

test("a preparation that fails on a stale record is retried without the record", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  let attempts = 0;
  const prepared = await prepareReleaseUpdate(
    async () => {
      attempts++;
      if (attempts === 1)
        throw new Error("Another Cod update is waiting to finish.");
      return "ready";
    },
    { profile: f.profile, installedBundle: f.installed },
  );
  assert.equal(prepared, "ready");
  assert.equal(attempts, 2);
  await assert.rejects(lstat(staging), { code: "ENOENT" });
});

test("a preparation that fails for another reason keeps its failure", async (context) => {
  const f = await fixture(context);
  let attempts = 0;
  await assert.rejects(
    prepareReleaseUpdate(
      async () => {
        attempts++;
        throw new Error("Applications is not writable.");
      },
      { profile: f.profile, installedBundle: f.installed },
    ),
    /Applications is not writable/,
  );
  assert.equal(attempts, 1);
});

test("the startup before the update path keeps the backup of a finished install", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: await identity(f.installed),
  });
  const state = await completeReleaseStartup({
    profile: f.profile,
    installedBundle: f.installed,
    version: "2.0.0",
    runningExecutable: "/Applications/Cod.app/Contents/MacOS/Cod",
    installer: {
      async cleanup() {},
    },
    restart: {
      async complete() {
        throw new Error("The backup must survive until the app is healthy.");
      },
    },
    completeFinished: false,
  });
  assert.equal(state, "installed");
  // The record and its backup stay in place, so a broken update can still be
  // rolled back.
  assert.equal(
    JSON.parse(
      await readFile(path.join(f.storage, "install-transaction.json"), "utf8"),
    ).version,
    "2.0.0",
  );
  await lstat(staging);
});

test("a finished record is removed even when the native completion fails", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: await identity(f.installed),
  });
  const state = await completeReleaseStartup({
    profile: f.profile,
    installedBundle: f.installed,
    version: "2.0.0",
    runningExecutable: "/Applications/Cod.app/Contents/MacOS/Cod",
    installer: {
      async cleanup() {},
    },
    restart: {
      async complete() {
        throw new Error("The update backup changed.");
      },
    },
  });
  assert.equal(state, "installed");
  await assert.rejects(
    lstat(path.join(f.storage, "install-transaction.json")),
    { code: "ENOENT" },
  );
  await assert.rejects(lstat(staging), { code: "ENOENT" });
});

test("the cached images are cleaned up even when the record handling fails", async (context) => {
  const f = await fixture(context);
  const cleaned: string[] = [];
  await writeFile(
    path.join(f.storage, "install-transaction.json"),
    "not a valid record",
    { mode: 0o600 },
  );
  await assert.rejects(
    completeReleaseStartup({
      profile: f.profile,
      installedBundle: f.installed,
      version: "2.0.0",
      runningExecutable: "/Applications/Cod.app/Contents/MacOS/Cod",
      installer: {
        async cleanup(installed, runningExecutable) {
          cleaned.push(`${installed} ${runningExecutable}`);
        },
      },
    }),
  );
  assert.deepEqual(cleaned, ["2.0.0 /Applications/Cod.app/Contents/MacOS/Cod"]);
});

test("the startup discards a stale record and completes a finished installation", async (context) => {
  const f = await fixture(context);
  const staging = path.join(f.applications, ".cod-update-abc123");
  await mkdir(staging, { mode: 0o700 });
  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: { device: 999999, inode: 999999 },
  });
  const cleaned: string[] = [];
  const state = await completeReleaseStartup({
    profile: f.profile,
    installedBundle: f.installed,
    version: "2.0.0",
    runningExecutable: "/Applications/Cod.app/Contents/MacOS/Cod",
    installer: {
      async cleanup(installed) {
        cleaned.push(installed);
      },
    },
  });
  assert.equal(state, "stale");
  assert.deepEqual(cleaned, ["2.0.0"]);
  await assert.rejects(lstat(staging), { code: "ENOENT" });

  await writeRecord(f.storage, {
    installedPath: f.installed,
    stagingPath: staging,
    version: "2.0.0",
    previous: await identity(f.installed),
    candidate: await identity(f.installed),
  });
  const completed: string[] = [];
  const finished = await completeReleaseStartup({
    profile: f.profile,
    installedBundle: f.installed,
    version: "2.0.0",
    runningExecutable: "/Applications/Cod.app/Contents/MacOS/Cod",
    installer: {
      async cleanup() {
        completed.push("cleaned");
      },
    },
    restart: {
      async complete(profile, version) {
        completed.push(`${profile} ${version}`);
      },
    },
  });
  assert.equal(finished, "installed");
  assert.equal(completed.length, 2);
  assert.match(completed[0], /2\.0\.0$/);
  assert.equal(completed[1], "cleaned");
});
