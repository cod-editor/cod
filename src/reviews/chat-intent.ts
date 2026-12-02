import type { ReviewApprovalTarget } from "../messenger.ts";
import type { ConversationMessage } from "../types";

type ReviewChatTarget = ReviewApprovalTarget & { nativeId: string };
export type ReviewGitIntent = ReviewChatTarget & {
  branch: string;
  before: string;
} & (
    | { action: "commit" }
    | {
        action: "merge";
        sourceBranch: string;
        reviewedHead: string;
        expectedMergeTree?: string;
      }
  );
export type ReviewChatIntent =
  | (ReviewChatTarget & { action: "approve"; approvedAt: string })
  | ReviewGitIntent;

type ReviewChatAction =
  | { action: "approve" | "commit" }
  | { action: "merge"; source: string; destination: string };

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
): ReviewChatAction | undefined {
  if (typeof text !== "string") return;
  const input = text.trim();
  if (/^(?:(?:ok|okay|ок)[, ]+)?(?:commit|закоммить)[.!]?$/iu.test(input))
    return { action: "commit" };
  if (
    /^(?:(?:ok|okay|ок)[, ]+)?(?:approve (?:(?:this|the) )?review|одобряю (?:это )?ревью)[.!]?$/iu.test(
      input,
    )
  )
    return { action: "approve" };
  const merge =
    /^(?:(?:ok|okay|ок)[, ]+)?merge (\S+) into (\S+)$/iu.exec(input) ??
    /^(?:(?:ok|okay|ок)[, ]+)?влей (\S+) в (\S+)$/iu.exec(input);
  if (merge)
    return { action: "merge", source: merge[1], destination: merge[2] };
}

export function latestUserMessageId(messages: ConversationMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--)
    if (messages[index].role === "user") return messages[index].id;
}
