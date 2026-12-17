import type { AppState } from "../types";
import type { WorkspaceHostFrame } from "./protocol";

type Snapshot = Extract<WorkspaceHostFrame, { type: "state" }>;
// A one-element list replaces a value. Objects describe edits to existing
// fields only. An array length or object shape change replaces that subtree.
type Edit = [unknown] | { [key: string]: Edit };
export type StateDelta = {
  type: "state-delta";
  base: number;
  revision: number;
  changes: Edit;
};

const container = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

function changes(before: unknown, after: unknown, depth = 0): Edit | undefined {
  if (before === after) return;
  if (depth >= 24 || !container(before) || !container(after) ||
    Array.isArray(before) !== Array.isArray(after)) return [after];
  const keys = Object.keys(after);
  if (keys.length !== Object.keys(before).length || keys.some(k => !Object.hasOwn(before,k)))
    return [after];
  let result: Record<string, Edit> | undefined;
  for (const key of keys) {
    const change = changes(before[key],after[key],depth+1);
    if (change) (result ??= Object.create(null))[key] = change;
  }
  return result;
}

function apply(previous: unknown, edit: Edit, depth = 0): unknown {
  if (Array.isArray(edit) && edit.length === 1) return edit[0];
  if (depth >= 24 || !container(previous) || !container(edit) || Array.isArray(edit))
    throw new Error("Invalid workspace edit");
  const next = Array.isArray(previous) ? previous.slice() : {...previous};
  for (const [key, change] of Object.entries(edit)) {
    if (!Object.prototype.propertyIsEnumerable.call(previous,key))
      throw new Error("Unknown workspace field");
    // Only copy an existing own data property, including literal __proto__.
    Object.defineProperty(next,key,{value:apply(previous[key], change, depth+1)});
  }
  return next;
}

export function restoreSnapshot(previous: Snapshot | undefined, delta: StateDelta, limit: number): Snapshot {
  if (!previous?.revision || delta.base !== previous.revision ||
    !Number.isSafeInteger(delta.revision) || delta.revision <= delta.base)
    throw new Error("Missing workspace revision");
  const value = apply(previous.value,delta.changes) as AppState;
  if (!Array.isArray(value?.workspaces) || Buffer.byteLength(JSON.stringify(value)) > limit)
    throw new Error("Invalid workspace state");
  return {type:"state",revision:delta.revision,value};
}

// Keep one shared, redacted wire snapshot. A slow watcher that missed it
// receives a complete frame next time, without retaining its old history.
export class WatchSnapshots {
  private previous?: Snapshot;
  private revision = 0;

  reset() {
    this.previous = undefined;
  }

  encode(frame: Snapshot, incremental: boolean, limit:number) {
    const previous = this.previous;
    const revision = ++this.revision;
    const full = Buffer.from(JSON.stringify({...frame,revision}) + "\n");
    this.previous = undefined;
    if (full.length > limit) return { full,revision };
    // Runtime objects can mutate between emissions and contain undefined.
    const current:Snapshot = JSON.parse(full.toString());
    this.previous = current;
    if (incremental && previous?.revision) {
      const delta:StateDelta = {type:"state-delta",base:previous.revision,revision,
        changes:changes(previous.value,current.value) ?? {}};
      const patch = Buffer.from(JSON.stringify(delta)+"\n");
      if (patch.length < full.length)
        return {full,revision,base:delta.base,patch};
    }
    return {full,revision};
  }
}
