import type { ImageAttachment } from "./providers/types";
import type { AppState, ConversationState } from "./types";
export function structuredMessage(text: string, state: AppState) {
  if (!text.trimStart().startsWith("{")) return;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    if (typeof value.submissionId !== "string") return;
    if (typeof value.pageId === "string" && "response" in value) {
      const page = state.browsers.find(
        (b) => b.id === value.pageId && b.agentPage,
      );
      if (page)
        return {
          value,
          label: `Response to ${page.title || page.agentPage!.path.split("/").pop() || "agent page"}`,
        };
    }
    if (typeof value.reviewId === "string" && Array.isArray(value.comments)) {
      const review = state.reviews?.find((r) => r.id === value.reviewId);
      if (review) {
        const name =
          review.target.kind === "document"
            ? review.target.path.split("/").pop()
            : review.target.repoRoot.split("/").pop();
        const count = value.comments.length;
        return {
          value,
          target: review.target,
          label: count
            ? `Review feedback: ${name} (${count} ${count === 1 ? "comment" : "comments"})`
            : `Approved: ${name}`,
        };
      }
    }
  } catch {
    /* Ordinary conversation text is rendered without interpretation. */
  }
}
export const trailingImageMarker = /\[Image (\d+)\]$/;

export function claudeNativeCommandText(value: string): string {
  const command =
    /^<command-message>([\w.:-]+)<\/command-message>\r?\n<command-name>(\/\1)<\/command-name>(?:\r?\n<command-args>([\s\S]*)<\/command-args>)?$/.exec(
      value,
    );
  if (!command || command[0] !== value) return value;
  const [, , name, args] = command;
  return args ? `${name} ${args}` : name;
}

export function claudePromptText(
  text: string,
  images: readonly Pick<ImageAttachment, "reference">[] = [],
): string {
  if (!images.length) return text;
  const references = new Set(
    images.map(({ reference }, index) => reference ?? index + 1),
  );
  while (references.size) {
    const trimmed = text.trimEnd();
    const suffix = trailingImageMarker.exec(trimmed);
    if (!suffix || !references.delete(Number(suffix[1]))) break;
    text = trimmed.slice(0, suffix.index).trimEnd();
  }
  return text;
}

export function conversationLabel(
  conversation: ConversationState,
  state: AppState,
): string {
  if (conversation.displayName) return conversation.displayName;
  const first = conversation.messages.find(
    (message) => message.role === "user",
  );
  const text =
    first &&
    (conversation.provider === "claude"
      ? claudePromptText(first.text, first.images)
      : first.text);
  return (
    (first &&
      (structuredMessage(first.text, state)?.label ||
        text?.trim().split("\n")[0] ||
        first.images?.[0]?.name)) ||
    (conversation.provider === "codex"
      ? "Codex"
      : conversation.provider === "kimi"
        ? "Kimi"
        : "Claude Code")
  );
}
