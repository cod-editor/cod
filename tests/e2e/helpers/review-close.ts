import { expect } from "@playwright/test";
import type { ReviewSummary } from "../../../src/types";
import type { ChatApp } from "./chat-fixture/harness";
import { modifier } from "./workspace-app";

export async function checkAgentReviewClose(
  shell: ChatApp,
  desktop: ChatApp,
  target: ReviewSummary & { paneId: string },
  other: ReviewSummary,
  reconnect: () => Promise<void>,
  interruptClose?: (command: string[]) => Promise<void>,
) {
  const { workspaceId: workspace, originConversationId: chatId } = target;
  if (!chatId) throw new Error("Missing originating conversation");
  const inspect = (id: string) =>
    shell.cli<ReviewSummary>("review", "inspect", "--id", id);
  const showTarget = async () =>
    desktop.pane(
      (await shell.cli<{ paneId: string }>("review", "show", "--id", target.id))
        .paneId,
    );
  const close = ["review", "close", "--id", target.id];
  await shell.cli(
    "pane",
    "pin",
    "--workspace",
    workspace,
    "--id",
    target.paneId,
    "--pinned",
    "true",
  );
  expect((await shell.raw(...close)).stderr).toContain("Unpin the Review");
  await shell.cli(
    "pane",
    "pin",
    "--workspace",
    workspace,
    "--id",
    target.paneId,
    "--pinned",
    "false",
  );
  let review = await showTarget();
  const startComment = async () => {
    await review.locator(".review-line[data-diff-kind=added]").first().focus();
    await desktop.page.keyboard.press(`${modifier}+Shift+M`);
    return review.getByRole("textbox", { name: "Comment", exact: true });
  };
  await (await startComment()).fill("A saved private note");
  await review
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  await expect
    .poll(async () => (await inspect(target.id)).rounds[0].commentCount)
    .toBe(1);
  await (await startComment()).fill("An unfinished private note");
  expect((await shell.raw(...close)).stderr).toContain(
    "unfinished Review comment",
  );
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    target.paneId,
  );
  await reconnect();
  expect((await shell.raw(...close)).stderr).toContain(
    "unfinished Review comment",
  );
  expect((await inspect(target.id)).status).toBe("draft");

  review = await showTarget();
  await expect(
    review.getByRole("textbox", { name: "Comment", exact: true }),
  ).toHaveValue("An unfinished private note");
  await review
    .getByRole("button", { name: "Cancel comment", exact: true })
    .click();
  await interruptClose?.(close);
  const messages = (await shell.inspect(chatId)).messages;
  const receipt = { reviewId: target.id, closed: true };
  expect(await shell.cli(...close)).toEqual(receipt);
  expect(await shell.cli(...close)).toEqual(receipt);
  await expect(review).toHaveCount(0);
  const cancelled = await inspect(target.id);
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.rounds[0]).toMatchObject({ commentCount: 1 });
  expect(cancelled.rounds[0].submission).toBeUndefined();
  expect((await inspect(other.id)).status).toBe("draft");
  expect((await shell.inspect(chatId)).messages).toEqual(messages);
  await shell.send(chatId, "[hold] keep the other review feedback pending");
  await expect
    .poll(async () => (await shell.inspect(chatId)).status)
    .toBe("working");
  await shell.cli(
    "review",
    "submit",
    "--id",
    other.id,
    "--round",
    other.currentRoundId,
    "--request-id",
    "invented-close-review-pending",
  );
  expect(
    (await shell.raw("review", "close", "--id", other.id)).stderr,
  ).toContain("Resolve pending feedback");
  expect((await inspect(other.id)).rounds[0].submission?.delivery.status).toBe(
    "queued",
  );
  await shell.cli("conversation", "interrupt", "--id", chatId);
}
