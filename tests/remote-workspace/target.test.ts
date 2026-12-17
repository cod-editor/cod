import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  readWorkspaceHostRecovery as read,
  saveWorkspaceHostRecovery as save,
  readWorkspaceHostTarget,
  stageWorkspaceHostTarget,
} from "../../src/remote-workspace/target.ts";

const target = {
  alias: "build",
  socketPath: "/tmp/fixture.sock",
  publicKey: "fixture key",
};
const destination = createHash("sha256")
  .update(JSON.stringify(target))
  .digest("hex");
const row = { id: "one", name: "One" };
const offline = { alias: target.alias, enabled: false, workspaces: [] };

function fixture(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cod-recovery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    dir,
    marker: path.join(dir, "workspace-host.resume"),
    file: path.join(dir, "workspace-host-recovery.json"),
  };
}

test("An exact connected-at-quit signal survives interrupted startup and explicit Disconnect wins", async (t) => {
  const { dir, marker, file } = fixture(t);
  writeFileSync(path.join(dir, "workspace-host.json"), JSON.stringify(target));
  const saved = await readWorkspaceHostTarget(dir);
  assert.deepEqual(read(dir, saved), offline);
  assert.equal(existsSync(file), false);
  writeFileSync(marker, destination);
  assert.equal(read(dir, saved)?.enabled, true);
  assert.equal(existsSync(marker), false);
  assert.equal(read(dir, saved)?.enabled, true);
  save(dir, target, false);
  writeFileSync(marker, destination);
  assert.deepEqual(read(dir, saved), offline);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(await readWorkspaceHostTarget(dir), target);
});

test("Only ordered IDs and names persist privately and only on changes", (t) => {
  const { dir, file } = fixture(t);
  const rows = [{ id: "two", name: "Two" }, row];
  save(
    dir,
    target,
    true,
    rows.map((r) => ({ ...r, contents: "private" })),
  );
  const initial = statSync(file);
  assert.equal(initial.mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    destination,
    enabled: true,
    workspaces: rows,
  });
  save(dir, target, true, rows);
  assert.equal(statSync(file).ino, initial.ino);
  save(dir, target, false);
  assert.notEqual(statSync(file).ino, initial.ino);
  assert.deepEqual(read(dir, target), { ...offline, workspaces: rows });
  save(dir, target, true, []);
  assert.deepEqual(read(dir, target), { ...offline, enabled: true });
});

test("Changed destinations and missing targets cannot use previous rows or reconnect signals", (t) => {
  const { dir, marker } = fixture(t);
  for (const replacement of [
    { ...target, alias: "new" },
    { ...target, socketPath: "/tmp/other" },
    { ...target, publicKey: "other" },
    null,
  ]) {
    writeFileSync(marker, destination);
    assert.equal(read(dir, replacement)?.enabled ?? false, false);
    assert.equal(existsSync(marker), false);
  }
  save(dir, target, true, [row]);
  for (const change of [
    { alias: "other" },
    { socketPath: undefined },
    { publicKey: undefined },
  ]) {
    const other = { ...target, ...change };
    assert.deepEqual(read(dir, other), { ...offline, alias: other.alias });
  }
  const other = { ...target, publicKey: "other" };
  save(dir, other, true);
  assert.deepEqual(read(dir, other), { ...offline, enabled: true });
  assert.deepEqual(read(dir, target), offline);
});

test("Invalid preferences fail closed and failed replacement leaves no temporary file", (t) => {
  const { dir, file, marker } = fixture(t);
  for (const data of [
    "{",
    JSON.stringify({ destination, enabled: "yes", workspaces: [] }),
    ...[null, [row, row], [{ id: "one" }], [null]].map((workspaces) =>
      JSON.stringify({ destination, enabled: true, workspaces }),
    ),
  ]) {
    writeFileSync(file, data);
    writeFileSync(marker, destination);
    assert.deepEqual(read(dir, target), offline);
  }
  rmSync(file);
  mkdirSync(file);
  assert.throws(() => save(dir, target, true, [row]));
  assert.deepEqual(readdirSync(dir), [path.basename(file)]);
});

test("A failed host switch never selects the new destination on restart", async (t) => {
  const { dir, file } = fixture(t);
  (await stageWorkspaceHostTarget(dir, target)).commit([row]);
  const replacement = { ...target, alias: "replacement" };
  const failedTarget = await stageWorkspaceHostTarget(dir, replacement);
  await failedTarget.discard();
  assert.throws(() => failedTarget.commit([]));
  assert.deepEqual(await readWorkspaceHostTarget(dir), target);
  assert.deepEqual(read(dir, target), {
    ...offline,
    enabled: true,
    workspaces: [row],
  });

  rmSync(file);
  mkdirSync(file);
  const failedRecovery = await stageWorkspaceHostTarget(dir, replacement);
  assert.throws(() => failedRecovery.commit([]));
  await failedRecovery.discard();
  assert.deepEqual(await readWorkspaceHostTarget(dir), target);
  assert.deepEqual(read(dir, replacement), {
    ...offline,
    alias: replacement.alias,
  });
  assert.equal(readdirSync(dir).length, 2);
});
