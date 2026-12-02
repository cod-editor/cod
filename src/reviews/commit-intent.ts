import type { ConversationMessage } from "../types";

export interface ReviewCommitIntent {
  workspaceId: string;
  conversationId: string;
  nativeId: string;
  reviewId: string;
  roundId: string;
  snapshotId: string;
  branch: string;
  before: string;
}

export const reviewApprovalQuestionVariable =
  "COD_EXPERIMENTAL_REVIEW_APPROVAL_QUESTION";
export const reviewApprovalQuestionEnabled = () =>
  process.env[reviewApprovalQuestionVariable] === "1";

export interface ReviewCommitAdmission extends ReviewCommitIntent {
  instructionId: string;
  delivered?: true;
}

export const isExplicitReviewCommit = (text: unknown): boolean =>
  typeof text === "string" &&
  /^(?:(?:ok|okay|ок)[, ]+)?(?:commit|закоммить)[.!]?$/iu.test(text.trim());

export function latestUserMessageId(messages: ConversationMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--)
    if (messages[index].role === "user") return messages[index].id;
}
