import assert from "node:assert/strict";
import { test } from "node:test";
import { ReviewEditorChecks } from "../../src/application/review-editor-checks.ts";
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

test("desktop accepts one editor response and waits for the completion transaction", async () => {
  const checks = new ReviewEditorChecks();
  const id = "example-review";
  const fence = createReviewEditorFence({ getItem: () => null }, () => false);
  let release!: () => void;
  const mutation = new Promise<void>((resolve) => {
    release = resolve;
  });
  let challenge = "";
  let reply: Promise<void> | undefined;
  const completing = checks.request(
    id,
    (request) => {
      assert.equal(request.reviewId, id);
      challenge = request.challenge;
      reply = fence.withClearDraft(id, () =>
        checks.acknowledge(challenge, true, () => fence.isActive(id)),
      );
    },
    async (held) => {
      assert.equal(held(), true);
      await mutation;
      assert.equal(held(), true);
      return {
        status: "completed",
        reason: "approved-in-chat",
        reviewId: id,
        snapshotId: "example-snapshot",
        roundId: "example-round",
        questionId: "example-question",
        approvedAt: "2026-01-01T10:00:00.000Z",
      };
    },
  );
  assert.equal(fence.isActive(id), true);
  await assert.rejects(
    checks.acknowledge(challenge, true, () => true),
    /ended/,
  );
  release();
  assert.equal((await completing).reviewId, id);
  await reply;
  assert.equal(fence.isActive(id), false);
});
