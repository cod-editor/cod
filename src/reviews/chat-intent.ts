import type { ReviewApprovalTarget } from "../messenger.ts";
import type { ConversationMessage } from "../types";

export type ReviewChatIntent = ReviewApprovalTarget & { nativeId: string } & (
    | { action: "approve"; approvedAt: string }
    | { action: "commit"; branch: string; before: string }
  );
export type ReviewCommitIntent = Extract<
  ReviewChatIntent,
  { action: "commit" }
>;

export type ReviewChatAdmission = ReviewChatIntent & {
  instructionId: string;
  delivered?: true;
};

export const reviewApprovalQuestionVariable =
  "COD_EXPERIMENTAL_REVIEW_APPROVAL_QUESTION";
export const reviewApprovalQuestionEnabled = () =>
  process.env[reviewApprovalQuestionVariable] === "1";

export function explicitReviewAction(
  text: unknown,
): ReviewChatIntent["action"] | undefined {
  if (typeof text !== "string") return;
  const input = text.trim();
  if (/^(?:(?:ok|okay|ок)[, ]+)?(?:commit|закоммить)[.!]?$/iu.test(input))
    return "commit";
  if (
    /^(?:(?:ok|okay|ок)[, ]+)?(?:approve (?:(?:this|the) )?review|одобряю (?:это )?ревью)[.!]?$/iu.test(
      input,
    )
  )
    return "approve";
}

export function latestUserMessageId(messages: ConversationMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--)
    if (messages[index].role === "user") return messages[index].id;
}
