import { trustedReviewOperations } from "../command-catalog";
import { randomUUID } from "node:crypto";
import { ReviewService } from "../reviews";
import { isReviewFeedbackPending } from "../reviews/delivery";
import type { OperationRequest } from "../types";
import { ApplicationStateStore } from "./state";
import type { ConversationApplicationService } from "./conversation-service";
import { requiredString } from "./request";
import { normalizeGroups } from "../workspace-layout";

const queuedFeedbackError = "Feedback remains queued: ";

type ReviewConversationPort = Pick<
  ConversationApplicationService,
  | "isActive"
  | "reviewTurn"
  | "isResumingIdleClaude"
  | "reserve"
  | "release"
  | "findFreshUserMessage"
  | "ensureReady"
  | "assertCurrent"
  | "sendReserved"
  | "isCurrent"
>;
export class ReviewApplicationService {
  private readonly reviews: ReviewService;
  private readonly reviewDispatches = new Set<string>();
  private readonly reviewJobs = new Set<Promise<unknown>>();
  constructor(
    private readonly store: ApplicationStateStore,
    private readonly conversations: ReviewConversationPort,
  ) {
    this.reviews = new ReviewService({
      dataDirectory: store.directory,
      workspaceFolders: async (id) => store.workspace(id).folders,
      conversationWorkspace: async (id) =>
        store.data.conversations.find((c) => c.id === id)?.workspaceId,
    });
  }
  inspect(id: string) {
    return this.reviews.inspect(id);
  }
  list(workspace?: string) {
    return this.reviews.list(workspace);
  }
  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.reviewJobs]);
  }
  async relocateOrigin(
    conversationId: string,
    workspaceId: string,
  ): Promise<void> {
    await this.reviews.relocateOrigin(conversationId, workspaceId);
    this.store.data.reviews = await this.reviews.list();
  }
  async reconcileOrigins(): Promise<void> {
    await this.reviews.reconcileOrigins();
    this.store.data.reviews = await this.reviews.list();
  }
  async refreshReviews(finishedOrigin?: string): Promise<void> {
    const reviews = await this.reviews.list();
    this.store.data.reviews = reviews;
    const origin = finishedOrigin
      ? this.store.data.conversations.find(
          (conversation) => conversation.id === finishedOrigin,
        )
      : undefined;
    if (
      origin?.taskStatus === "review" &&
      !reviews.some(
        (review) =>
          review.originConversationId === origin.id &&
          review.status === "draft",
      )
    ) {
      origin.taskStatus = undefined;
      origin.taskStatusContext = undefined;
      this.store.schedulePersist(true);
    }
    this.store.notify();
  }
  async reviewOperation(
    request: OperationRequest,
    trusted: boolean,
    explicitLocalSend = false,
  ): Promise<unknown> {
    if (request.op === "review.close")
      throw new Error("Closing a Review requires its trusted desktop editor");
    const privateOps: readonly string[] = trustedReviewOperations;
    if (privateOps.includes(request.op) && !trusted)
      throw new Error("Review draft access requires the trusted desktop UI");
    if (
      request.op === "review.open-document" ||
      request.op === "review.open-diff"
    ) {
      return this.store.serialize(async () => {
        const workspace = this.store.workspace(
          requiredString(request, "workspace"),
        );
        const active = workspace.panes.find(
          (pane) => pane.id === workspace.activePaneId,
        );
        const originConversationId =
          typeof request.conversation === "string"
            ? request.conversation
            : active?.kind === "conversation"
              ? active.conversationId
              : this.store.data.conversations.filter(
                    (item) => item.workspaceId === workspace.id,
                  ).length === 1
                ? this.store.data.conversations.find(
                    (item) => item.workspaceId === workspace.id,
                  )?.id
                : undefined;
        const resolvedOrigin =
          originConversationId ?? workspace.lastConversationId;
        if (!resolvedOrigin)
          throw new Error(
            "Open the review from a conversation or provide its conversation ID",
          );
        const summary =
          request.op === "review.open-document"
            ? await this.reviews.openDocument({
                workspaceId: workspace.id,
                originConversationId: resolvedOrigin,
                path: requiredString(request, "path"),
              })
            : await this.reviews.openDiff({
                workspaceId: workspace.id,
                originConversationId: resolvedOrigin,
                repoRoot: requiredString(request, "repoRoot"),
                base: request.base as string | undefined,
                head: request.head as string | undefined,
              });
        const paneId = randomUUID();
        workspace.panes.push({
          id: paneId,
          kind: "review",
          reviewId: summary.id,
        });
        workspace.activePaneId = paneId;
        normalizeGroups(workspace);
        await this.store.persist();
        await this.refreshReviews();
        return {
          ...summary,
          reviewId: summary.id,
          roundId: summary.currentRoundId,
          paneId,
        };
      });
    }
    const id = requiredString(request, "id");
    if (request.op === "review.show") {
      const presentation = await this.store.change(
        async () => {
          const summary = await this.reviews.inspect(id),
            workspace = this.store.workspace(summary.workspaceId);
          let pane = workspace.panes.find(
            (p) => p.kind === "review" && p.reviewId === id,
          );
          if (!pane) {
            const paneId = randomUUID();
            pane = { id: paneId, kind: "review", reviewId: id };
            workspace.panes.push(pane);
          }
          workspace.activePaneId = pane.id;
          return {
            reviewId: id,
            paneId: pane.id,
            roundId: summary.currentRoundId,
            snapshotId: summary.snapshotId,
            version: summary.version,
          };
        },
        { notify: false },
      );
      this.store.presentReview(presentation.paneId);
      return presentation;
    }
    if (request.op === "review.inspect") return this.inspect(id);
    if (request.op === "review.detail") return this.reviews.detail(id);
    if (request.op === "review.file-tree")
      return this.reviews.fileTree(
        id,
        requiredString(request, "roundId"),
        requiredString(request, "path"),
      );
    if (request.op === "review.file-source")
      return this.reviews.fileSource(
        id,
        requiredString(request, "roundId"),
        requiredString(request, "path"),
      );
    if (request.op === "review.changed")
      return this.reviews.changed(
        id,
        request.roundId === undefined
          ? undefined
          : requiredString(request, "roundId"),
      );
    if (request.op === "review.deliver")
      return this.deliverReview(
        id,
        requiredString(request, "round"),
        explicitLocalSend,
      );
    const summary = await this.reviews.inspect(id);
    this.store.workspace(summary.workspaceId);
    const expectedVersion =
      request.expectedVersion === undefined
        ? summary.version
        : Number(request.expectedVersion);
    let result: unknown;
    if (request.op === "review.refresh")
      result = await this.reviews.refresh({
        id,
        expectedRoundId: requiredString(request, "expectedRound"),
        expectedVersion,
      });
    else if (request.op === "review.submit") {
      if (
        request.conversation &&
        summary.originConversationId &&
        request.conversation !== summary.originConversationId
      )
        throw new Error("Feedback must return to originating conversation");
      const conversationId =
        summary.originConversationId ?? requiredString(request, "conversation");
      const roundId = requiredString(request, "round");
      const busyTurn = this.conversations.reviewTurn(conversationId);
      const submission = await this.reviews.submit({
        id,
        roundId,
        expectedVersion,
        conversationId,
        requestId: requiredString(request, "requestId"),
      });
      await this.refreshReviews(summary.originConversationId);
      // Submission is durable before delivery starts; waiters never wait for a model turn.
      if (!summary.rounds.find((round) => round.id === roundId)?.submission) {
        const dispatch = (eligible?: () => boolean) =>
          this.deliverReview(id, roundId, explicitLocalSend, eligible).catch(
            () => undefined,
          );
        if (busyTurn) busyTurn(dispatch);
        else void dispatch();
      }
      return submission;
    } else {
      if (!trusted || !privateOps.includes(request.op))
        throw new Error("Unknown review operation");
      if (!Number.isInteger(request.expectedVersion))
        throw new Error("An expected review version is required");
      if (request.op === "review.cancel-queued") {
        const cancelled = await this.reviews.cancelQueued(id, expectedVersion);
        await this.refreshReviews();
        return cancelled;
      }
      const mutation = {
        id,
        roundId: requiredString(request, "roundId"),
        expectedVersion,
      };
      const range = request.range as import("../reviews/snapshots").Range;
      switch (request.op) {
        case "review.cancel": {
          const cancelled = await this.reviews.cancel(mutation);
          await this.refreshReviews(cancelled.originConversationId);
          return cancelled;
        }
        case "review.comment-add":
          result = await this.reviews.addComment({
            ...mutation,
            body: requiredString(request, "body"),
            range,
          });
          break;
        case "review.comment-edit":
          result = await this.reviews.editComment({
            ...mutation,
            commentId: requiredString(request, "commentId"),
            body: requiredString(request, "body"),
          });
          break;
        case "review.comment-delete":
          result = await this.reviews.deleteComment({
            ...mutation,
            commentId: requiredString(request, "commentId"),
          });
          break;
        case "review.comment-reanchor":
          result = await this.reviews.reanchorComment({
            ...mutation,
            commentId: requiredString(request, "commentId"),
            range,
          });
          break;
        default:
          throw new Error("Unknown review operation");
      }
    }
    await this.refreshReviews();
    return result;
  }
  deliverReview(
    id: string,
    roundId: string,
    explicitLocalSend: boolean,
    eligible?: () => boolean,
  ): Promise<unknown> {
    const job = this.performReviewDelivery(
      id,
      roundId,
      explicitLocalSend,
      eligible,
    );
    this.reviewJobs.add(job);
    void job.finally(() => this.reviewJobs.delete(job)).catch(() => undefined);
    return job;
  }
  async performReviewDelivery(
    id: string,
    roundId: string,
    explicitLocalSend: boolean,
    eligible?: () => boolean,
  ): Promise<unknown> {
    if (this.store.closing)
      throw new Error("Cod is shutting down; feedback remains queued");
    const summary = await this.reviews.inspect(id);
    const submission = summary.rounds.find((r) => r.id === roundId)?.submission;
    if (!submission) throw new Error("Round is not submitted");
    if (
      (eligible && (submission.delivery.status !== "queued" || !eligible())) ||
      !isReviewFeedbackPending(submission.delivery.status) ||
      this.reviewDispatches.has(submission.id)
    )
      return submission;
    const conversation = this.store.conversation(submission.conversationId);
    if (
      summary.originConversationId
        ? summary.originConversationId !== conversation.id
        : conversation.workspaceId !== summary.workspaceId
    )
      throw new Error("Review destination no longer belongs to workspace");
    if (this.conversations.isActive(conversation.id)) return submission;
    if (submission.delivery.status === "queued") {
      // ensureReady joins the model picker's existing resume under the reservation.
      if (
        conversation.status !== "ready" &&
        !this.conversations.isResumingIdleClaude(conversation)
      )
        return submission;
    } else if (["working", "waiting", "starting"].includes(conversation.status))
      return submission;
    this.conversations.reserve(conversation.id);
    this.reviewDispatches.add(submission.id);
    const target = { id, roundId, submissionId: submission.id };
    let dispatchMarked = false;
    try {
      if (submission.delivery.status === "uncertain") {
        const found = await this.conversations.findFreshUserMessage(
          conversation,
          submission.envelope,
        );
        if (found)
          await this.reviews.acknowledge({
            ...target,
            receipt: {
              nativeId: conversation.nativeId,
              nativeMessageId: found.id,
              evidence: "fresh-native-history",
            },
          });
        else
          throw new Error(
            "Delivery remains uncertain. Inspect the frozen feedback and native history; do not resend automatically.",
          );
      } else if (submission.delivery.status === "queued") {
        await this.conversations.ensureReady(conversation, explicitLocalSend);
        if (eligible && !eligible()) return submission;
        try {
          const sent = await this.conversations.sendReserved(
            conversation,
            submission.envelope,
            submission.id,
            async () => {
              const dispatch = await this.reviews.markDispatching(target);
              if (dispatch.delivery.status === "cancelled") return false;
              dispatchMarked = true;
              if (conversation.error?.startsWith(queuedFeedbackError))
                delete conversation.error;
              await this.refreshReviews();
              return true;
            },
          );
          if (sent)
            await this.reviews.acknowledge({
              ...target,
              receipt: {
                nativeId: conversation.nativeId,
                evidence: "native-turn-completed",
                submissionId: submission.id,
              },
            });
        } catch (error) {
          if (!dispatchMarked) throw error;
          await this.reviews.markUncertain({
            ...target,
            reason:
              "Native turn did not complete; it may have accepted the feedback. Reconcile native history before any resend.",
          });
        }
      }
      return (await this.reviews.inspect(id)).rounds.find(
        (r) => r.id === roundId,
      )!.submission;
    } catch (error) {
      if (submission.delivery.status === "queued") {
        const current = (await this.reviews.inspect(id)).rounds.find(
          (round) => round.id === roundId,
        )?.submission;
        if (current?.delivery.status === "cancelled") return current;
        if (this.conversations.isCurrent(conversation)) {
          if (dispatchMarked) conversation.status = "failed";
          conversation.error = `${queuedFeedbackError}${error instanceof Error ? error.message : String(error)}`;
        }
      }
      throw error;
    } finally {
      this.conversations.release(conversation.id);
      this.reviewDispatches.delete(submission.id);
      await this.refreshReviews();
      this.store.schedulePersist(true);
    }
  }

  handle(
    request: OperationRequest,
    trustedUi: boolean,
    explicitLocalSend: boolean,
  ): Promise<unknown> {
    const mutation = [
      "review.refresh",
      "review.submit",
      "review.cancel",
      "review.cancel-queued",
      "review.comment-add",
      "review.comment-edit",
      "review.comment-delete",
      "review.comment-reanchor",
    ].includes(request.op);
    return mutation
      ? this.store.serialize(() =>
          this.reviewOperation(request, trustedUi, explicitLocalSend),
        )
      : this.reviewOperation(request, trustedUi, explicitLocalSend);
  }
}
