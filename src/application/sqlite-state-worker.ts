import { parentPort, workerData } from "node:worker_threads";
import { existsSync, closeSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  createWorkspaceRecords,
  workspaceDatabaseVersion,
  workspaceRecordKinds,
  type WorkspaceRow,
  type WorkspaceSaveScope,
} from "./sqlite-state-rows.ts";
import {
  malformedWorkspaceRecords,
  workspaceDatabaseLoadError,
  WorkspaceDatabaseLoadError,
} from "./workspace-database-error.ts";

export type WorkspaceDatabaseRequest =
  | { operation: "load" }
  | { operation: "open" }
  | {
      operation: "read";
      kind: "archive" | "closed-chat" | "messenger-image";
      id: string;
    }
  | {
      operation: "save";
      rows: WorkspaceRow[];
      scope: WorkspaceSaveScope | "partial";
    }
  | { operation: "close" };

const file = workerData as string;

function versionOf(db: DatabaseSync) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get()!;
  if (
    (version !== 0 && version !== workspaceDatabaseVersion) ||
    (version === 0 &&
      db
        .prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")
        .get())
  )
    throw new WorkspaceDatabaseLoadError(
      "unsupported",
      `The workspace database format is unsupported (schema version ${version}). Open it with a compatible version of Cod.`,
    );
  return version;
}

function load() {
  if (!existsSync(file)) return [];
  // Validate persisted records before opening a writer, whose clean close
  // can checkpoint and remove the previous WAL.
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=2000;");
    if (versionOf(db) === 0) return [];
    if (
      !db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='records'",
        )
        .get()
    )
      throw malformedWorkspaceRecords();
    const rows = db
      .prepare(
        "SELECT kind, id, position, body FROM records WHERE kind NOT IN ('archive', 'closed-chat', 'messenger-image') ORDER BY kind, position, id",
      )
      .all();
    if (!rows.length && db.prepare("SELECT 1 FROM records LIMIT 1").get())
      throw malformedWorkspaceRecords();
    return rows.map(({ body, ...row }) => {
      try {
        return { ...row, body: JSON.parse(String(body)) };
      } catch {
        throw malformedWorkspaceRecords();
      }
    });
  } finally {
    db.close();
  }
}

function start() {
  // SQLite follows the DB file's permissions for its journal and WAL files.
  if (!existsSync(file)) {
    try {
      closeSync(openSync(file, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=2000;");
    db.exec("BEGIN IMMEDIATE;");
    const version = versionOf(db);
    if (version === 0) {
      db.exec(createWorkspaceRecords);
      db.exec(`PRAGMA user_version=${workspaceDatabaseVersion};`);
    }
    db.exec("COMMIT;");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    // Growing chats rewrite many pages. Let repeated updates share a checkpoint
    // around 16 MiB while each commit still syncs the WAL.
    const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
    db.exec(`PRAGMA wal_autocheckpoint=${(16 * 1024 * 1024) / pageSize};`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function open() {
  const db = start();
  return {
    db,
    read: db.prepare("SELECT body FROM records WHERE kind=? AND id=?"),
    existing: db.prepare("SELECT id FROM records WHERE kind=?"),
    remove: db.prepare("DELETE FROM records WHERE kind=? AND id=?"),
    update: db.prepare(`
  INSERT INTO records(kind, id, position, body) VALUES (?, ?, ?, ?)
  ON CONFLICT(kind,id) DO UPDATE SET position=excluded.position, body=excluded.body
  WHERE records.position <> excluded.position OR records.body <> excluded.body
`),
  };
}

let connection: ReturnType<typeof open> | undefined;

function handle(request: WorkspaceDatabaseRequest) {
  if (request.operation === "close") {
    connection?.db.close();
    connection = undefined;
    return;
  }
  if (request.operation === "load" || request.operation === "open") {
    try {
      if (request.operation === "load") return load();
      connection ??= open();
      return;
    } catch (error) {
      throw workspaceDatabaseLoadError(error);
    }
  }
  const { db, read, existing, remove, update } = (connection ??= open());
  if (request.operation === "read") {
    const row = read.get(request.kind, request.id);
    return row && JSON.parse(String(row.body));
  }
  db.exec("BEGIN IMMEDIATE");
  try {
    const ids = new Map<string, Set<string>>();
    for (const { kind, id, body, position } of request.rows) {
      if (body === undefined) remove.run(kind, id);
      else update.run(kind, id, position, JSON.stringify(body));
      if (request.scope !== "partial") {
        if (!ids.has(kind)) ids.set(kind, new Set());
        ids.get(kind)!.add(id);
      }
    }
    if (request.scope !== "partial") {
      const kinds =
        request.scope === "layout"
          ? ["meta", "workspace"]
          : request.scope === "browser"
            ? ["meta", "workspace", "browser"]
            : workspaceRecordKinds;
      for (const kind of kinds) {
        if (kind === "archive" || kind === "closed-chat") continue;
        if (
          request.scope === "tabs" &&
          (kind === "conversation" || kind === "archive-summary")
        )
          continue;
        const present = ids.get(kind);
        for (const { id } of existing.all(kind)) {
          if (!present?.has(String(id))) {
            remove.run(kind, id);
            if (kind === "archive-summary") remove.run("archive", id);
            if (kind === "closed-tab") remove.run("closed-chat", id);
          }
        }
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

parentPort!.on(
  "message",
  ({ id, request }: { id: number; request: WorkspaceDatabaseRequest }) => {
    try {
      parentPort!.postMessage({ id, value: handle(request) });
    } catch (error) {
      parentPort!.postMessage({
        id,
        error: error instanceof Error ? error.message : String(error),
        failure:
          error instanceof WorkspaceDatabaseLoadError ? error.kind : undefined,
      });
    }
  },
);
