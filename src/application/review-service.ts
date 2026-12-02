import { trustedReviewOperations } from "../command-catalog";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ReviewService } from "../reviews";
import { isReviewFeedbackPending } from "../reviews/delivery";
import type { OperationRequest } from "../types";
import type { MessengerQuestion, ReviewApprovalTarget } from "../messenger";
import {
  explicitReviewAction,
  latestUserMessageId,
  type ReviewChatIntent,
} from "../reviews/chat-intent";
import { ApplicationStateStore } from "./state";
import type { ConversationApplicationService } from "./conversation-service";
import { requiredString } from "./request";
import { normalizeGroups } from "../workspace-layout";

type ReviewConversationPort = Pick<
  ConversationApplicationService,
  | "isActive"
  | "reserve"
  | "release"
  | "findFreshUserMessage"
  | "ensureReady"
  | "assertCurrent"
  | "sendReserved"
  | "isCurrent"
  | "requireReviewApproval"
>;
export class ReviewApplicationService {
  private readonly reviews: ReviewService;
  private readonly reviewDispatches = new Set<string>();
  private readonly reviewJobs = new Set<Promise<unknown>>();
  private readonly rendered = new Map<
    string,
    {
      anchor?: string;
      nativeId: string;
      workspaceId: string;
      snapshots: Map<string, ReviewApprovalTarget>;
    }
  >();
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
  async recordRendered(request: OperationRequest) {
    await this.store.serialize(async () => {
      const review = await this.reviews.inspect(requiredString(request, "id"));
      const workspace = this.store.workspace(review.workspaceId);
      const pane = workspace.panes.find(({ id }) => id === request.paneId);
      if (
        review.target.kind !== "diff" ||
        !review.originConversationId ||
        this.store.data.activeWorkspaceId !== workspace.id ||
        pane?.kind !== "review" ||
        pane.reviewId !== review.id ||
        !workspace.groups.some(
          (group) => !group.hidden && group.activePaneId === pane.id,
        )
      )
        return;
      const conversation = this.store.conversation(review.originConversationId);
      if (!conversation.nativeId || conversation.workspaceId !== workspace.id)
        return;
      if (
        review.status !== "draft" ||
        review.currentRoundId !== request.round ||
        review.snapshotId !== request.snapshot
      ) {
        this.rendered.delete(conversation.id);
        return;
      }
      const anchor = latestUserMessageId(conversation.messages);
      let context = this.rendered.get(conversation.id);
      if (
        !context ||
        context.anchor !== anchor ||
        context.nativeId !== conversation.nativeId ||
        context.workspaceId !== workspace.id
      ) {
        context = {
          anchor,
          nativeId: conversation.nativeId,
          workspaceId: workspace.id,
          snapshots: new Map(),
        };
        this.rendered.set(conversation.id, context);
      }
      if (context.snapshots.size >= 2 && !context.snapshots.has(review.id))
        return;
      context.snapshots.set(review.id, {
        workspaceId: workspace.id,
        conversationId: conversation.id,
        reviewId: review.id,
        roundId: review.currentRoundId,
        snapshotId: review.snapshotId,
      });
    });
  }
  async takeChatIntent(
    request: OperationRequest,
  ): Promise<ReviewChatIntent | undefined> {
    const id = requiredString(request, "id");
    const requestAction = explicitReviewAction(request.text);
    if (!requestAction) {
      this.rendered.delete(id);
      return;
    }
    return this.store.serialize(async () => {
      const conversation = this.store.conversation(id);
      const context = this.rendered.get(conversation.id);
      this.rendered.delete(conversation.id);
      if (
        (Array.isArray(request.images) && request.images.length > 0) ||
        (Array.isArray(request.skills) && request.skills.length > 0) ||
        !context ||
        context.snapshots.size !== 1 ||
        context.nativeId !== conversation.nativeId ||
        context.workspaceId !== conversation.workspaceId ||
        this.store.data.activeWorkspaceId !== conversation.workspaceId ||
        context.anchor !== latestUserMessageId(conversation.messages) ||
        conversation.provider !== "codex" ||
        this.conversations.isActive(conversation.id) ||
        conversation.queuedMessages?.length ||
        conversation.transfer ||
        conversation.handoffTerminalId
      )
        return;
      const target = context.snapshots.values().next().value!;
      const intent = { ...target, nativeId: context.nativeId };
      try {
        const { action } = requestAction;
        if (action === "approve") {
          const review = await this.reviews.inspect(target.reviewId);
          if (
            review.status !== "draft" ||
            review.currentRoundId !== target.roundId ||
            review.snapshotId !== target.snapshotId ||
            review.originConversationId !== conversation.id ||
            review.workspaceId !== conversation.workspaceId
          )
            return;
          return { ...intent, action, approvedAt: new Date().toISOString() };
        }
        if (action === "merge") {
          return {
            ...intent,
            action,
            ...(await this.reviews.localFastForwardIntent(
              target.reviewId,
              target.roundId,
              target.snapshotId,
              requestAction.source,
              requestAction.destination,
            )),
          };
        }
        return {
          ...intent,
          action,
          ...(await this.reviews.localCommitIntent(
            target.reviewId,
            target.roundId,
            target.snapshotId,
          )),
        };
      } catch {
        return undefined;
      }
    });
  }
  async approvalQuestion(
    conversationId: string,
    values: Record<string, unknown>,
  ): Promise<{
    target: ReviewApprovalTarget;
    input: { question: MessengerQuestion };
  }> {
    const request = { ...values, op: "review.approval-question" };
    const review = await this.reviews.inspect(requiredString(request, "id"));
    const conversation = this.store.conversation(conversationId);
    if (
      review.target.kind !== "diff" ||
      review.workspaceId !== conversation.workspaceId ||
      review.originConversationId !== conversation.id ||
      review.currentRoundId !== requiredString(request, "round") ||
      review.snapshotId !== requiredString(request, "snapshot") ||
      review.status !== "draft"
    )
      throw new Error(
        "This approval must target the current Git Review round in this chat",
      );
    const round = review.rounds.find(({ id }) => id === review.currentRoundId)!;
    return {
      target: {
        workspaceId: review.workspaceId,
        conversationId: conversation.id,
        reviewId: review.id,
        roundId: review.currentRoundId,
        snapshotId: review.snapshotId,
      },
      input: {
        question: {
          kind: "single",
          prompt: `Approve ${path.basename(review.target.repoRoot)} changes (round ${round.number})?`,
          allowOther: false,
          options: [
            { id: "approve", label: "Approve" },
            { id: "keep-open", label: "Keep open" },
          ],
        },
      },
    };
  }
  async completeFromChat(
    id: string,
    roundId: string,
    snapshotId: string,
    questionId: string | undefined,
    instructionId: string | undefined,
    editorFenceHeld: () => boolean,
  ) {
    const { result, conversationId } = await this.store.serialize(async () => {
      const review = await this.reviews.inspect(id);
      if (!review.originConversationId)
        throw new Error("This Review has no originating conversation");
      if (instructionId !== undefined) {
        const chat = this.store.conversation(review.originConversationId);
        const previous = review.rounds.find(
          ({ id }) => id === roundId,
        )?.completion;
        if (
          previous &&
          "instructionId" in previous &&
          previous.instructionId === instructionId &&
          previous.snapshotId === snapshotId
        )
          return { result: previous, conversationId: chat.id };
        const intent = chat.reviewInstruction;
        if (
          !intent?.delivered ||
          intent.instructionId !== instructionId ||
          intent.nativeId !== chat.nativeId ||
          intent.workspaceId !== chat.workspaceId ||
          intent.reviewId !== id ||
          intent.roundId !== roundId ||
          intent.snapshotId !== snapshotId ||
          chat.transfer ||
          chat.handoffTerminalId ||
          chat.queuedMessages?.length
        )
          throw new Error(
            "No trusted chat instruction for this Review snapshot",
          );
        const result =
          intent.action === "approve"
            ? await this.reviews.completeApprovedRound(intent, editorFenceHeld)
            : await this.reviews.completeGitRound(
                intent,
                instructionId,
                editorFenceHeld,
              );
        return { result, conversationId: chat.id };
      }
      if (questionId === undefined)
        throw new Error(
          "An exact approval, commit or merge instruction is required",
        );
      const proof = await this.conversations.requireReviewApproval(
        {
          workspaceId: review.workspaceId,
          conversationId: review.originConversationId,
          reviewId: id,
          roundId,
          snapshotId,
        },
        questionId,
      );
      const result = await this.reviews.completeApprovedRound(
        proof,
        editorFenceHeld,
      );
      return { result, conversationId: review.originConversationId };
    });
    await this.refreshReviews(conversationId);
    return result;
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
  ): Promise<unknown> {
    if (request.op === "review.finish")
      throw new Error(
        "Completing a Review requires its trusted desktop editor",
      );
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
    if (request.op === "review.inspect") return this.reviews.inspect(id);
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
    if (request.op === "review.changed") return this.reviews.changed(id);
    if (request.op === "review.changes")
      return this.reviews.documentChanges(id);
    if (request.op === "review.deliver")
      return this.deliverReview(id, requiredString(request, "round"));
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
      result = await this.reviews.submit({
        id,
        roundId: requiredString(request, "round"),
        expectedVersion,
        conversationId:
          summary.originConversationId ??
          requiredString(request, "conversation"),
        requestId: requiredString(request, "requestId"),
      });
      await this.refreshReviews(summary.originConversationId);
      // Submission is durable before delivery starts; waiters never wait for a model turn.
      void this.deliverReview(id, requiredString(request, "round")).catch(
        () => undefined,
      );
      return result;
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
  deliverReview(id: string, roundId: string): Promise<unknown> {
    const job = this.performReviewDelivery(id, roundId);
    this.reviewJobs.add(job);
    void job.finally(() => this.reviewJobs.delete(job)).catch(() => undefined);
    return job;
  }
  async performReviewDelivery(id: string, roundId: string): Promise<unknown> {
    if (this.store.closing)
      throw new Error("Cod is shutting down; feedback remains queued");
    const summary = await this.reviews.inspect(id);
    const submission = summary.rounds.find((r) => r.id === roundId)?.submission;
    if (!submission) throw new Error("Round is not submitted");
    if (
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
    if (
      this.conversations.isActive(conversation.id) ||
      ["working", "waiting", "starting"].includes(conversation.status)
    )
      return submission;
    if (
      submission.delivery.status === "queued" &&
      conversation.status !== "ready"
    )
      return submission;
    this.conversations.reserve(conversation.id);
    this.reviewDispatches.add(submission.id);
    const target = { id, roundId, submissionId: submission.id };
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
        await this.conversations.ensureReady(conversation);
        this.conversations.assertCurrent(conversation);
        const dispatch = await this.reviews.markDispatching(target);
        if (dispatch.delivery.status === "cancelled") return dispatch;
        await this.refreshReviews();
        try {
          this.conversations.assertCurrent(conversation);
          if (this.store.closing) throw new Error("Cod is shutting down");
          await this.conversations.sendReserved(
            conversation,
            submission.envelope,
            submission.id,
          );
          await this.reviews.acknowledge({
            ...target,
            receipt: {
              nativeId: conversation.nativeId,
              evidence: "native-turn-completed",
              submissionId: submission.id,
            },
          });
        } catch {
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
          conversation.status = "failed";
          conversation.error = `Feedback remains queued: ${error instanceof Error ? error.message : String(error)}`;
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

  handle(request: OperationRequest, trustedUi: boolean): Promise<unknown> {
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
      ? this.store.serialize(() => this.reviewOperation(request, trustedUi))
      : this.reviewOperation(request, trustedUi);
  }
}
