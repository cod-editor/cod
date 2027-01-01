import { isDeepStrictEqual } from "node:util";
import type { AppState, ConversationState } from "../types";
import type { WorkspaceHostFrame } from "./protocol";

type Snapshot = Extract<WorkspaceHostFrame, { type: "state" }>;
// A one-element list replaces a value. Objects describe edits to existing
// fields only. An array length or object shape change replaces that subtree.
type Edit = [unknown] | { [key: string]: Edit };
type History = {
  revision: number;
  messages: number;
  tools: number;
  messenger?: number;
};

export type StateDelta = {
  type: "state-delta";
  base: number;
  history?: History;
  // Other visible chats use only the immediately preceding snapshot.
  visibleHistory?: Record<string, History>;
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

type ChatBase = Pick<
  ConversationState,
  "id" | "workspaceId" | "messages" | "tools" | "messengerMessages"
> & { revision: number };

// Remember just the last displayed transcript on this watch. Its previous
// revision is useful for encoding, never a substitute for live workspace state.
export function chatBase(
  frame: Snapshot,
  prior?: ChatBase,
): ChatBase | undefined {
  const { value, revision } = frame;
  const workspace = value.workspaces.find(
    (w) => w.id === value.activeWorkspaceId,
  );
  if (!workspace || !revision) return;
  const visible = value.conversations?.find(
    (c) =>
      c.workspaceId === workspace.id && c.paneId === workspace.activePaneId,
  );
  if (visible) {
    const { id, workspaceId, messages, tools, messengerMessages } = visible;
    return { revision, id, workspaceId, messages, tools, messengerMessages };
  }
  if (
    prior?.workspaceId === workspace.id &&
    value.conversations?.some(
      (c) => c.id === prior.id && c.workspaceId === workspace.id,
    )
  )
    return prior;
}

function commonRows(before: unknown[], after: unknown[]) {
  let index = 0;
  while (
    index < before.length &&
    index < after.length &&
    isDeepStrictEqual(before[index], after[index])
  )
    index++;
  return index;
}

export function restoreSnapshot(
  previous: Snapshot | undefined,
  delta: StateDelta,
  limit: number,
  chat?: ChatBase,
): Snapshot {
  if (
    !previous?.revision ||
    delta.base !== previous.revision ||
    !Number.isSafeInteger(delta.revision) ||
    delta.revision <= delta.base
  )
    throw new Error("Missing workspace revision");
  let value = apply(previous.value, delta.changes) as AppState;
  if (delta.history !== undefined || delta.visibleHistory !== undefined) {
    const rows = value.conversations.slice();
    const restore = (chat: ChatBase | undefined, history: History) => {
      const { revision, messages, tools, messenger } = history;
      if (
        !chat ||
        chat.revision !== revision ||
        !Number.isSafeInteger(messages) ||
        messages < 0 ||
        messages > chat.messages.length ||
        !Number.isSafeInteger(tools) ||
        tools < 0 ||
        tools > chat.tools.length
      )
        throw new Error("Missing chat revision");
      const index = rows.findIndex(
        (c) => c.id === chat.id && c.workspaceId === chat.workspaceId,
      );
      if (index < 0) throw new Error("Unknown chat");
      const row = rows[index];
      rows[index] = {
        ...row,
        messages: chat.messages.slice(0, messages).concat(row.messages),
        tools: chat.tools.slice(0, tools).concat(row.tools),
      };
      if (messenger !== undefined) {
        if (
          !Number.isSafeInteger(messenger) ||
          messenger <= 0 ||
          !Array.isArray(chat.messengerMessages) ||
          messenger > chat.messengerMessages.length ||
          !Array.isArray(row.messengerMessages)
        )
          throw new Error("Missing Messenger history");
        rows[index].messengerMessages = chat.messengerMessages
          .slice(0, messenger)
          .concat(row.messengerMessages);
      }
    };
    if (delta.history !== undefined) restore(chat, delta.history);
    if (delta.visibleHistory !== undefined) {
      if (
        !container(delta.visibleHistory) ||
        Array.isArray(delta.visibleHistory)
      )
        throw new Error("Invalid chat history");
      const byId = new Map(previous.value.conversations.map((c) => [c.id, c]));
      for (const [id, history] of Object.entries(delta.visibleHistory)) {
        const source = byId.get(id);
        if (!source || (delta.history && id === chat?.id))
          throw new Error("Unknown chat");
        restore({ ...source, revision: previous.revision }, history);
      }
    }
    value = { ...value, conversations: rows };
  }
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
  private chat?: ChatBase;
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
    allowVisibleHistory = false,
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
      let value = current.value;
      let history: History | undefined;
      let visibleHistory: StateDelta["visibleHistory"];
      // A focused chat may return after being hidden. For a neighboring split
      // or a focus change, the last frame already contains its visible rows.
      if (allowChat) {
        const base = previous.revision;
        const workspace = value.workspaces.find(
          (w) => w.id === value.activeWorkspaceId,
        );
        const visible = new Set(
          workspace?.groups
            ?.filter((g) => !g.hidden)
            .map((g) => g.activePaneId),
        );
        const conversations = value.conversations.map((c) => {
          const focused =
            this.chat?.revision === revision && this.chat.id === c.id;
          const cached =
            focused && chat?.id === c.id && chat.workspaceId === c.workspaceId
              ? chat
              : undefined;
          const inView =
            allowVisibleHistory &&
            workspace?.id === c.workspaceId &&
            visible.has(c.paneId);
          if (!cached && !inView) return c;
          const before =
            cached ??
            previous.value.conversations.find(
              (p) => p.id === c.id && p.workspaceId === c.workspaceId,
            );
          if (!before) return c;
          const messages = commonRows(before.messages, c.messages);
          const tools = commonRows(before.tools, c.tools);
          const messenger =
            allowVisibleHistory &&
            before.messengerMessages &&
            c.messengerMessages
              ? commonRows(before.messengerMessages, c.messengerMessages)
              : 0;
          if (!messages && !tools && !messenger) return c;
          const lengths: History = {
            revision: cached?.revision ?? base,
            messages,
            tools,
          };
          if (messenger) lengths.messenger = messenger;
          if (cached) history = lengths;
          else (visibleHistory ??= Object.create(null))[c.id] = lengths;
          return {
            ...c,
            messages: c.messages.slice(messages),
            tools: c.tools.slice(tools),
            ...(messenger && {
              messengerMessages: c.messengerMessages?.slice(messenger),
            }),
          };
        });
        value = { ...value, conversations };
      }
      const delta: StateDelta = {
        history,
        visibleHistory,
        type: "state-delta",
        base: previous.revision,
        revision,
        changes:
          changes(previous.value, value, {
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
