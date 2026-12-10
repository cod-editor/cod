export type WorkspaceDatabaseFailure =
  "corrupt" | "unsupported" | "unavailable" | "interrupted";

export class WorkspaceDatabaseLoadError extends Error {
  readonly kind: WorkspaceDatabaseFailure;
  readonly originalIndex?: Uint8Array;
  constructor(
    kind: WorkspaceDatabaseFailure,
    message: string,
    originalIndex?: Uint8Array,
  ) {
    super(message);
    this.name = "WorkspaceDatabaseLoadError";
    this.kind = kind;
    this.originalIndex = originalIndex;
  }
}

export function malformedWorkspaceRecords(): WorkspaceDatabaseLoadError {
  return new WorkspaceDatabaseLoadError(
    "corrupt",
    "The workspace database contains malformed records.",
  );
}

export function workspaceDatabaseLoadError(
  error: unknown,
): WorkspaceDatabaseLoadError {
  if (error instanceof WorkspaceDatabaseLoadError) return error;
  const sqlite = error as { errcode?: number } | null;
  // SQLite extended result codes retain the primary code in the low byte.
  const code = (sqlite?.errcode ?? 0) & 255;
  if (code === 11 || code === 26)
    return new WorkspaceDatabaseLoadError(
      "corrupt",
      "SQLite could not read the workspace database because it is corrupt.",
    );
  return new WorkspaceDatabaseLoadError(
    "unavailable",
    error instanceof Error
      ? `Could not open the workspace database. ${error.message}`
      : "Could not open the workspace database.",
  );
}
