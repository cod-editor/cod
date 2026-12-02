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

export interface ReviewCommitAdmission extends ReviewCommitIntent {
  instructionId: string;
  delivered?: true;
}

export const isExplicitReviewCommit = (text: unknown): boolean =>
  typeof text === "string" &&
  /^(?:(?:ok|okay|ок)[, ]+)?(?:commit|закоммить)[.!]?$/iu.test(text.trim());
