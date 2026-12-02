export const reviewEditorPreference = (reviewId: string) =>
  `review-editor.${reviewId}`;

export function createReviewEditorFence(
  storage: Pick<Storage, "getItem">,
  hasOpenDraft: (reviewId: string) => boolean,
) {
  const active = new Set<string>();

  return {
    isActive: (reviewId: string) => active.has(reviewId),
    async withClearDraft<T>(reviewId: string, complete: () => Promise<T>) {
      if (active.has(reviewId)) throw new Error("Review is already completing");
      // Check the renderer-owned record before engaging the same-renderer lock.
      // Do not recover unreadable storage as an empty draft for this decision.
      const saved = storage.getItem(
        `cod.ui.${reviewEditorPreference(reviewId)}`,
      );
      if (hasOpenDraft(reviewId) || (saved !== null && saved !== "null"))
        throw new Error("Save or cancel the unfinished Review comment first");
      active.add(reviewId);
      try {
        return await complete();
      } finally {
        active.delete(reviewId);
      }
    },
  };
}
