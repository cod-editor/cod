import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createReviewEditorFence,
  reviewEditorPreference,
} from "../../src/ui/review-editor-fence.ts";

test("Review editor fence preserves unsaved drafts and holds until completion settles", async () => {
  const records = new Map<string, string>();
  const id = "example-review";
  const key = `cod.ui.${reviewEditorPreference(id)}`;
  const unsaved = new Set<string>();
  const fence = createReviewEditorFence(
    { getItem: (name) => records.get(name) ?? null },
    (reviewId) => unsaved.has(reviewId),
  );
  const draft = JSON.stringify({ body: "An unfinished note" });
  const attempt = async () => assert.fail("Draft must block completion");
  records.set(key, draft);
  await assert.rejects(fence.withClearDraft(id, attempt), /unfinished/);
  assert.equal(records.get(key), draft);
  records.set(key, "unreadable");
  await assert.rejects(fence.withClearDraft(id, attempt), /unfinished/);
  records.set(key, "null");
  unsaved.add(id);
  await assert.rejects(fence.withClearDraft(id, attempt), /unfinished/);
  unsaved.delete(id);
  let release!: (receipt: string) => void;
  const pending = new Promise<string>((resolve) => {
    release = resolve;
  });
  const completing = fence.withClearDraft(id, () => pending);
  assert.equal(fence.isActive(id), true);
  assert.equal(fence.isActive("other-review"), false);
  await assert.rejects(fence.withClearDraft(id, attempt), /already completing/);
  release("review completion receipt");
  assert.equal(await completing, "review completion receipt");
  assert.equal(fence.isActive(id), false);
  await assert.rejects(
    fence.withClearDraft(id, async () => {
      throw new Error("Expected commit failure");
    }),
  );
  assert.equal(fence.isActive(id), false);
});
