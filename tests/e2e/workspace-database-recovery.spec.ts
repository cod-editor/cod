import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { test, expect, type TestInfo } from "@playwright/test";
import { WorkspaceApp } from "./helpers/workspace-app";
import {
  workspaceDatabaseFile,
  workspaceDatabaseVersion,
} from "../../src/application/sqlite-state-rows";
import { openWorkspaceState } from "../support/workspace-state";

const execute = promisify(execFile);

test.skip(
  process.platform !== "linux",
  "Native startup dialogs are exercised in isolated X11",
);

async function windowNamed(title: string) {
  let windowId = "";
  await expect
    .poll(async () => {
      windowId =
        (await execute("xdotool", [
          "search",
          "--onlyvisible",
          "--name",
          `^${title}$`,
        ]).then(
          ({ stdout }) => stdout.trim().split("\n")[0],
          () => "",
        )) ?? "";
      return !!windowId;
    })
    .toBe(true);
  return windowId;
}

async function key(windowId: string, ...keys: string[]) {
  await execute("xdotool", ["windowfocus", "--sync", windowId]);
  await execute("xdotool", ["key", "--clearmodifiers", ...keys]);
}

async function capture(app: WorkspaceApp, info: TestInfo, file: string) {
  const png = await app.app!.evaluate(async ({ desktopCapturer }) => {
    const [screen] = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 1280, height: 1024 },
    });
    return screen?.thumbnail.toPNG().toString("base64");
  });
  expect(png).toBeTruthy();
  await writeFile(info.outputPath(file), Buffer.from(png!, "base64"));
}

test("Desktop offers to preserve a corrupt workspace bundle and opens a fresh work area", async ({}, info) => {
  const app = new WorkspaceApp();
  await app.prepare();
  try {
    await mkdir(app.data, { mode: 0o700 });
    const files = [
      workspaceDatabaseFile,
      `${workspaceDatabaseFile}-wal`,
      `${workspaceDatabaseFile}-shm`,
    ];
    const bytes = files.map((name) => Buffer.from(`Invented bad ${name}`));
    await Promise.all(
      files.map((name, index) =>
        writeFile(path.join(app.data, name), bytes[index]),
      ),
    );

    const cancelled = (await app.launch()).process();
    const first = await windowNamed("Workspace database recovery");
    await capture(app, info, "workspace-corruption-choice.png");
    await key(first, "Return");
    await expect.poll(() => cancelled.exitCode).toBe(1);
    app.app = undefined;
    expect(
      await Promise.all(
        files.slice(0, 2).map((name) => readFile(path.join(app.data, name))),
      ),
    ).toEqual(bytes.slice(0, 2));
    expect(
      (await readdir(app.data)).filter((name) =>
        name.includes("workspace-recovery"),
      ),
    ).toEqual([]);

    // A read-only SQLite connection may rebuild its transient shared index.
    // Restore the synthetic index to prove the recovery preserves pre-read bytes.
    await writeFile(path.join(app.data, files[2]), bytes[2]);
    const startup = app.start();
    void startup.catch(() => undefined);
    const offer = await windowNamed("Workspace database recovery");
    await key(offer, "Tab", "Return");
    const preserved = await windowNamed("Workspace database preserved");
    await capture(app, info, "workspace-corruption-preserved.png");
    await key(preserved, "Return");
    await startup;
    expect((await app.state()).workspaces.map(({ name }) => name)).toEqual([
      "Untitled",
    ]);
    const backups = (await readdir(app.data)).filter((name) =>
      name.startsWith("workspace-recovery-"),
    );
    expect(backups).toHaveLength(1);
    const backup = path.join(app.data, backups[0]);
    expect(
      await Promise.all(files.map((name) => readFile(path.join(backup, name)))),
    ).toEqual(bytes);

    const fresh = await app.create("Invented recovered workspace");
    await app.stop();
    await app.start();
    expect((await app.workspace(fresh)).name).toBe(
      "Invented recovered workspace",
    );
    expect(
      (await readdir(app.data)).filter((name) =>
        name.startsWith("workspace-recovery-"),
      ),
    ).toEqual(backups);
  } finally {
    await app.cleanup();
  }
});

test("Desktop distinguishes an unsupported database format without offering recovery", async ({}, info) => {
  const app = new WorkspaceApp();
  await app.prepare();
  try {
    await mkdir(app.data, { mode: 0o700 });
    {
      using db = openWorkspaceState(app.data);
      db.exec(`PRAGMA user_version=${workspaceDatabaseVersion + 1};`);
    }
    const file = path.join(app.data, workspaceDatabaseFile);
    const before = await readFile(file);
    const desktop = (await app.launch()).process();
    const unavailable = await windowNamed("Workspace database unavailable");
    await capture(app, info, "workspace-schema-unsupported.png");
    await key(unavailable, "Return");
    await expect.poll(() => desktop.exitCode).toBe(1);
    app.app = undefined;
    expect(await readFile(file)).toEqual(before);
    expect(
      (await readdir(app.data)).filter((name) =>
        name.includes("workspace-recovery"),
      ),
    ).toEqual([]);
  } finally {
    await app.cleanup();
  }
});

test("Headless workspace host reports malformed persisted workspace data without changing it", async () => {
  const app = new WorkspaceApp();
  await app.prepare();
  try {
    await mkdir(app.data, { mode: 0o700 });
    {
      using db = openWorkspaceState(app.data);
      db.exec(
        "INSERT INTO records VALUES ('meta','state',0,'{}'); INSERT INTO records VALUES ('workspace','invented',0,'not JSON');",
      );
    }
    const file = path.join(app.data, workspaceDatabaseFile);
    const before = await readFile(file);
    const result = await execute(
      process.execPath,
      ["dist/workspace-host.cjs", app.data],
      {
        env: app.environment,
        timeout: 10_000,
      },
    ).then(
      () => null,
      (error) => ({ code: error.code, stderr: error.stderr }),
    );
    expect(result).toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        "The workspace database contains malformed records.",
      ),
    });
    expect(await readFile(file)).toEqual(before);
    expect(
      (await readdir(app.data)).filter((name) =>
        name.includes("workspace-recovery"),
      ),
    ).toEqual([]);
  } finally {
    await app.cleanup();
  }
});
