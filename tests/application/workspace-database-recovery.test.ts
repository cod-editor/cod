import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkspaceDatabase } from "../../src/application/sqlite-state.ts";
import { ApplicationStateStore } from "../../src/application/state.ts";
import {
  createWorkspaceRecords,
  workspaceDatabaseFile,
  workspaceDatabaseVersion,
} from "../../src/application/sqlite-state-rows.ts";
import { WorkspaceDatabaseLoadError } from "../../src/application/workspace-database-error.ts";
import { preserveWorkspaceDatabase } from "../../src/application/workspace-database-recovery.ts";
import { openWorkspaceState } from "../support/workspace-state.ts";

test("Startup preserves a corrupt SQLite file and its original sidecars", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-db-recovery-"));
  const store = new ApplicationStateStore(directory);
  try {
    const files = [
      workspaceDatabaseFile,
      `${workspaceDatabaseFile}-wal`,
      `${workspaceDatabaseFile}-shm`,
    ];
    const original = files.map((name) => Buffer.from(`Invented ${name} bytes`));
    await Promise.all(
      files.map((name, index) =>
        writeFile(path.join(directory, name), original[index]),
      ),
    );
    const failure = await store.load().catch((error: unknown) => error);
    assert.ok(failure instanceof WorkspaceDatabaseLoadError);
    assert.equal(failure.kind, "corrupt");
    const first = await preserveWorkspaceDatabase(directory, failure);
    assert.deepEqual(
      await Promise.all(files.map((name) => readFile(path.join(first, name)))),
      original,
    );
    await store.load();
    assert.deepEqual(store.data.workspaces, []);
    await store.close();

    await writeFile(
      path.join(directory, workspaceDatabaseFile),
      "Another invented corrupt database",
    );
    const again = await store.load().catch((error: unknown) => error);
    assert.ok(again instanceof WorkspaceDatabaseLoadError);
    await writeFile(
      path.join(directory, workspaceDatabaseFile),
      "Another change while repair was offered",
    );
    await assert.rejects(
      preserveWorkspaceDatabase(directory, again),
      /database files changed/,
    );
    const changed = await store.load().catch((error: unknown) => error);
    assert.ok(changed instanceof WorkspaceDatabaseLoadError);
    const second = await preserveWorkspaceDatabase(directory, changed);
    assert.notEqual(first, second);
    assert.deepEqual(
      await readFile(path.join(first, workspaceDatabaseFile)),
      original[0],
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Malformed committed workspace rows are detected before a writable WAL close", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-db-malformed-"));
  const store = new ApplicationStateStore(directory);
  try {
    const database = path.join(directory, workspaceDatabaseFile);
    execFileSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1]);
      db.exec(process.argv[2]);
      db.exec("PRAGMA journal_mode=WAL; INSERT INTO records VALUES ('meta','state',0,'{}'); INSERT INTO records VALUES ('workspace','invented',0,'null');");
      process.exit(0);
    `,
      database,
      `${createWorkspaceRecords} PRAGMA user_version=${workspaceDatabaseVersion};`,
    ]);
    const sidecars = ["", "-wal", "-shm"].map(
      (suffix) => workspaceDatabaseFile + suffix,
    );
    const before = await Promise.all(
      sidecars.map((name) => readFile(path.join(directory, name))),
    );
    const failure = await store.load().catch((error: unknown) => error);
    assert.ok(failure instanceof WorkspaceDatabaseLoadError);
    assert.equal(failure.kind, "corrupt");
    assert.match(failure.message, /malformed records/);
    const preserved = await preserveWorkspaceDatabase(directory, failure);
    assert.deepEqual(
      await Promise.all(
        sidecars.map((name) => readFile(path.join(preserved, name))),
      ),
      before,
    );
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Recovery fences startup while a partial bundle is staged and never overwrites a different file", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-db-interrupted-"),
  );
  const store = new ApplicationStateStore(directory);
  try {
    const database = path.join(directory, workspaceDatabaseFile);
    const sidecar = database + "-wal";
    const staged = path.join(directory, ".workspace-recovery");
    await mkdir(staged);
    await writeFile(path.join(staged, "recovery-in-progress"), "");
    await writeFile(database, "Original database");
    await writeFile(sidecar, "Original WAL");
    await link(database, path.join(staged, workspaceDatabaseFile));
    const competingWal = path.join(staged, `${workspaceDatabaseFile}-wal`);
    await writeFile(competingWal, "Existing preserved bytes");
    const failure = await store.load().catch((error: unknown) => error);
    assert.ok(failure instanceof WorkspaceDatabaseLoadError);
    assert.equal(failure.kind, "interrupted");
    await assert.rejects(
      preserveWorkspaceDatabase(directory, failure),
      /Both copies were kept/,
    );
    assert.equal(
      await readFile(competingWal, "utf8"),
      "Existing preserved bytes",
    );
    assert.equal(await readFile(sidecar, "utf8"), "Original WAL");
    await assert.rejects(store.load(), { kind: "interrupted" });
    await unlink(competingWal);
    const preserved = await preserveWorkspaceDatabase(directory, failure);
    assert.equal(
      await readFile(path.join(preserved, workspaceDatabaseFile), "utf8"),
      "Original database",
    );
    assert.equal(
      await readFile(
        path.join(preserved, `${workspaceDatabaseFile}-wal`),
        "utf8",
      ),
      "Original WAL",
    );
    await store.load();
    assert.deepEqual(store.data.workspaces, []);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Unsupported schema and locked or inaccessible databases cannot be quarantined", async () => {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-db-unavailable-"),
  );
  const store = new ApplicationStateStore(directory);
  try {
    const file = path.join(directory, workspaceDatabaseFile);
    {
      using db = openWorkspaceState(directory);
      db.exec(`PRAGMA user_version=${workspaceDatabaseVersion + 1};`);
    }
    const before = await readFile(file);
    const future = await store.load().catch((error: unknown) => error);
    assert.ok(future instanceof WorkspaceDatabaseLoadError);
    assert.equal(future.kind, "unsupported");
    await assert.rejects(preserveWorkspaceDatabase(directory, future), {
      kind: "unsupported",
    });
    assert.deepEqual(await readFile(file), before);
    {
      using db = openWorkspaceState(directory);
      db.exec(
        `PRAGMA user_version=${workspaceDatabaseVersion}; BEGIN EXCLUSIVE;`,
      );
      await assert.rejects(store.load(), {
        kind: "unavailable",
        message: /locked/,
      });
      db.exec("ROLLBACK;");
    }
    await unlink(file);
    await mkdir(file);
    await assert.rejects(store.load(), {
      kind: "unavailable",
      message: /regular files/,
    });
    assert.deepEqual(await readdir(directory), [workspaceDatabaseFile]);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("An archive-only record set is not mistaken for a new database", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-db-archive-"));
  const store = new ApplicationStateStore(directory);
  try {
    {
      using db = openWorkspaceState(directory);
      db.exec("INSERT INTO records VALUES ('archive','invented',0,'{}');");
    }
    await assert.rejects(store.load(), {
      kind: "corrupt",
      message: /malformed records/,
    });
    using db = openWorkspaceState(directory, true);
    assert.equal(db.prepare("SELECT kind FROM records").get()?.kind, "archive");
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("growing chats commit before the WAL checkpoint across database page sizes", async () => {
  for (const pageSize of [2048, 8192]) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "cod-wal-"));
    const file = path.join(directory, workspaceDatabaseFile);
    const worker = new WorkspaceDatabase(directory);
    try {
      {
        using db = new DatabaseSync(file);
        db.exec(
          `PRAGMA page_size=${pageSize}; ${createWorkspaceRecords} PRAGMA user_version=${workspaceDatabaseVersion};`,
        );
      }
      const initial = (await stat(file)).size;
      const row = {
        kind: "conversation",
        id: "chat",
        position: 0,
        body: { text: "x".repeat(2 * 1024 * 1024) },
      };
      const append = async () => {
        row.body.text += "!";
        await worker.request({
          operation: "save",
          scope: "partial",
          rows: [row],
        });
      };
      // A separate reader sees the latest commit before the main file is checkpointed.
      for (let i = 0; i < 6; i++) await append();
      {
        using db = openWorkspaceState(directory, true);
        assert.ok(
          db
            .prepare(
              "SELECT 1 FROM records WHERE kind='conversation' AND body=?",
            )
            .get(JSON.stringify(row.body)),
        );
      }
      assert.equal((await stat(file)).size, initial);
      for (let i = 0; i < 3; i++) await append();
      assert.ok((await stat(file)).size > initial);
    } finally {
      await worker.close();
      await rm(directory, { recursive: true, force: true });
    }
  }
});
