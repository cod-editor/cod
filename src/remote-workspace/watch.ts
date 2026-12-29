import type { AppState } from "../types";
import type { WorkspaceHostFrame } from "./protocol";

type Snapshot = Extract<WorkspaceHostFrame, { type: "state" }>;
// A one-element list replaces a value. Objects describe edits to existing
// fields only. An array length or object shape change replaces that subtree.
type Edit = [unknown] | { [key: string]: Edit };
export type StateDelta = {
  type: "state-delta";
  base: number;
  chatBase?: number;
  revision: number;
  changes: Edit;
};

const container = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

// Do not build an edit per leaf for unusually wide or high-churn documents.
// Replacing a whole subtree still lets us send unrelated small edits.
function changes(
  before: unknown,
  after: unknown,
  budget: { fields: number },
  depth = 0,
): Edit | undefined {
  if (before === after) return;
  if (
    depth >= 24 ||
    !container(before) ||
    !container(after) ||
    Array.isArray(before) !== Array.isArray(after)
  )
    return [after];
  if (
    Array.isArray(after) &&
    (after.length > budget.fields || after.length !== before.length)
  )
    return [after];
  const keys = Object.keys(after);
  budget.fields -= keys.length;
  if (budget.fields < 0) return [after];
  const previousKeys = Object.keys(before);
  if (
    keys.length !== previousKeys.length ||
    keys.some((k, i) => previousKeys[i] !== k)
  )
    return [after];
  let result: Record<string, Edit> | undefined;
  for (const key of keys) {
    const change = changes(before[key], after[key], budget, depth + 1);
    if (change) (result ??= Object.create(null))[key] = change;
  }
  return result;
}

function apply(previous: unknown, edit: Edit, depth = 0): unknown {
  if (Array.isArray(edit) && edit.length === 1) return edit[0];
  if (
    depth >= 24 ||
    !container(previous) ||
    !container(edit) ||
    Array.isArray(edit)
  )
    throw new Error("Invalid workspace edit");
  const next = Array.isArray(previous) ? previous.slice() : { ...previous };
  for (const [key, change] of Object.entries(edit)) {
    if (!Object.prototype.propertyIsEnumerable.call(previous, key))
      throw new Error("Unknown workspace field");
    // Only copy an existing own data property, including literal __proto__.
    Object.defineProperty(next, key, {
      value: apply(previous[key], change, depth + 1),
    });
  }
  return next;
}

// Keep at most one recent redacted chat snapshot while looking at a different
// tab. It is a delta base only, never shown to the user as current state.
export function chatBase(frame: Snapshot, prior?: Snapshot) {
  const state = frame.value;
  const workspace = state.workspaces.find(
    (w) => w.id === state.activeWorkspaceId,
  );
  const pane = workspace?.panes.find((p) => p.id === workspace.activePaneId);
  if (pane?.kind === "conversation") return frame;
  if (prior?.value.activeWorkspaceId === workspace?.id) return prior;
}

export function restoreSnapshot(
  previous: Snapshot | undefined,
  delta: StateDelta,
  limit: number,
  chat?: Snapshot,
): Snapshot {
  if (
    !previous?.revision ||
    delta.base !== previous.revision ||
    !Number.isSafeInteger(delta.revision) ||
    delta.revision <= delta.base
  )
    throw new Error("Missing workspace revision");
  if (delta.chatBase !== undefined) {
    if (!chat?.revision || chat.revision !== delta.chatBase)
      throw new Error("Missing chat revision");
    previous = chat;
  }
  const value = apply(previous.value, delta.changes) as AppState;
  if (
    !Array.isArray(value?.workspaces) ||
    Buffer.byteLength(JSON.stringify(value)) > limit
  )
    throw new Error("Invalid workspace state");
  return { type: "state", revision: delta.revision, value };
}

// Keep one shared, redacted wire snapshot. A slow watcher that missed it
// receives a complete frame next time, without retaining its old history.
export class WatchSnapshots {
  private previous?: Snapshot;
  private chat?: Snapshot;
  private revision = 0;

  reset() {
    this.chat = undefined;
    this.previous = undefined;
  }

  encode(
    frame: Snapshot,
    incremental: boolean,
    limit: number,
    allowChat = false,
  ) {
    const previous = this.previous;
    const revision = ++this.revision;
    const full = Buffer.from(JSON.stringify({ ...frame, revision }) + "\n");
    const chat = allowChat && incremental ? this.chat : undefined;
    this.reset();
    if (full.length > limit) return { full, revision };
    // Runtime objects can mutate between emissions and contain undefined.
    const current: Snapshot = JSON.parse(full.toString());
    this.previous = current;
    if (allowChat) this.chat = chatBase(current, chat);
    if (incremental && previous?.revision) {
      const returning =
        chat?.revision &&
        chat !== previous &&
        this.chat === current &&
        current.value.activeWorkspaceId === chat.value.activeWorkspaceId &&
        current.value.workspaces.find(
          (w) => w.id === current.value.activeWorkspaceId,
        )?.activePaneId ===
          chat.value.workspaces.find(
            (w) => w.id === chat.value.activeWorkspaceId,
          )?.activePaneId;
      const delta: StateDelta = {
        ...(returning && { chatBase: chat.revision }),
        type: "state-delta",
        base: previous.revision,
        revision,
        changes:
          changes(returning ? chat.value : previous.value, current.value, {
            fields: 100_000,
          }) ?? {},
      };
      const patch = Buffer.from(JSON.stringify(delta) + "\n");
      if (patch.length < full.length)
        return { full, revision, base: delta.base, patch };
    }
    return { full, revision };
  }
}
