import { createHash, randomUUID } from "node:crypto";
import { attentionIcon } from "../../plugins/cod/attention.ts";
import {
  acknowledgedTaskCompletion,
  hasRunningBackground,
  isNativeClaudeApprovalReport,
} from "../conversation-actions.ts";
import type { AppState, ConversationState } from "../types";

// Per-owner only. A replacement conversation, even with a reused ID, cannot
// inherit the last writer's color or accept a stale conditional write.
const icons = new WeakMap<
  ConversationState,
  { epoch: string; color?: string | null }
>();

function facts(state: Pick<AppState, "reviews">, chat: ConversationState) {
  return {
    id: chat.id,
    pendingApprovals: chat.pendingPermissions.length,
    state: chat.status,
    failed: !!chat.error || chat.status === "failed",
    reviewRequested: !!state.reviews?.some(
      (review) =>
        review.originConversationId === chat.id &&
        review.rounds.some(
          (round) =>
            round.id === review.currentRoundId && round.status === "draft",
        ),
    ),
    backgroundRunning: hasRunningBackground(chat),
    completionUnseen:
      (chat.completionRevision ?? 0) >
      (chat.acknowledgedCompletionRevision ?? 0),
    report:
      acknowledgedTaskCompletion(chat) ||
      (chat.taskStatusSource !== "explicit" &&
        isNativeClaudeApprovalReport(
          chat,
          chat.taskStatus,
          chat.taskStatusContext,
        ))
        ? null
        : (chat.taskStatus ?? null),
  };
}
export type ConversationFacts = ReturnType<typeof facts>;

export function conversationEvents(
  state: Pick<AppState, "reviews">,
  chat: ConversationState,
) {
  if (!icons.has(chat)) icons.set(chat, { epoch: randomUUID() });
  const turn = chat.turns?.at(-1);
  const tool = chat.tools.at(-1);
  const current = facts(state, chat);
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        icons.get(chat)?.epoch,
        current,
        chat.nativeId,
        chat.pendingPermissions.map(({ id }) => id),
        turn?.id,
        turn?.outcome,
        tool?.id,
        tool?.phase,
      ]),
    )
    .digest("hex");
  return { ...current, revision };
}

export function conversationIcon(
  state: Pick<AppState, "reviews">,
  chat: ConversationState,
  bundled: boolean,
  request?: Record<string, unknown>,
) {
  const write = request?.color !== undefined || request?.clear !== undefined;
  const override = icons.get(chat)?.color;
  if (!write && override !== undefined) return override;
  if (!write && !bundled) return null;
  const { color, clear, ifRevision }: Record<string, unknown> =
    write && request ? request : attentionIcon(facts(state, chat));
  if (
    clear !== undefined
      ? clear !== "true" || color !== undefined
      : typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)
  )
    throw new Error("Provide either --color #rrggbb or --clear true");
  if (
    ifRevision !== undefined &&
    ifRevision !== conversationEvents(state, chat).revision
  )
    throw new Error(
      "Conversation changed. Read the current events before setting the icon.",
    );
  const value = typeof color === "string" ? color : null;
  if (write)
    icons.set(chat, {
      epoch: icons.get(chat)?.epoch ?? randomUUID(),
      color: value,
    });
  return value;
}
