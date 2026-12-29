import {
  acknowledgedTaskCompletion,
  conversationAcknowledgement,
  hasRunningBackground,
  isNativeApprovalReport,
} from "../conversation-actions.ts";
import type { AppState, ConversationState, ReviewSummary } from "../types";
import { conversationLabel } from "../message-label.ts";
import { browserLabel } from "./browser-label.ts";
import { isBrowserHome } from "../browser/view-state.ts";
import { isReviewFeedbackPending } from "../reviews/delivery.ts";

// Do not block keyboard focus on a host round trip for an unchanged tab.
export function needsAcknowledgement(state: AppState, id: string) {
  const chat = state.conversations.find((chat) => chat.id === id);
  return !chat || !!conversationAcknowledgement(chat);
}

export type NavigationKind =
  "workspace" | "conversation" | "browser" | "terminal" | "review";
/** Navigation metadata only: never retain histories, attachments or page content. */
export interface NavigationItem {
  key: string;
  id: string;
  kind: NavigationKind;
  workspaceId: string;
  parent?: string;
  paneId?: string;
  label: string;
  reviewOrigin?: string;
  search: string;
  iconColor?: string | null;
  status: string;
  context?: string;
  hint?: string;
  active: boolean;
  pinned: boolean;
  closed?: boolean;
  offlineHost?: string;
}
export function reviewLabel(state: AppState, review: ReviewSummary) {
  const target =
    review.target.kind === "document"
      ? review.target.path.split("/").pop() || "Document"
      : review.target.repoRoot.split("/").pop() || review.target.repoRoot;
  const chat = state.conversations.find(
    (c) => c.id === review.originConversationId,
  );
  const reviewOrigin = chat && conversationLabel(chat, state);
  return {
    label: reviewOrigin ? `${reviewOrigin}: ${target}` : target,
    reviewOrigin,
  };
}

export function renderReviewLabel(
  element: HTMLElement,
  label: string,
  origin?: string,
) {
  if (!origin) {
    element.textContent = label;
    return;
  }
  element.classList.add("review-label");
  const chat = document.createElement("span");
  chat.textContent = origin;
  const target = document.createElement("span");
  target.textContent = label.slice(origin.length);
  element.replaceChildren(chat, target);
}

export function describeNavigationStatus(
  status: string,
  context?: string,
): string {
  const label: Record<string, string> = {
    working: "Working",
    background: "In background",
    waiting: "Needs attention",
    review: "Review requested",
    cancelled: "Cancelled",
    ready: "Completed",
    failed: "Error",
    starting: "Starting",
    running: "Running",
    exited: "Exited",
  };
  const text = label[status] ?? "Idle";
  return context ? `${text}: ${context}` : text;
}
function obsoleteApprovalReport(conversation: ConversationState): boolean {
  return (
    conversation.taskStatusSource !== "explicit" &&
    isNativeApprovalReport(
      conversation,
      conversation.taskStatus,
      conversation.taskStatusContext,
    )
  );
}
export function conversationAttention(
  state: AppState,
  conversation: ConversationState,
): string {
  if (conversation.status === "failed" || conversation.error) return "failed";
  if (
    conversation.pendingPermissions.length ||
    conversation.status === "waiting"
  )
    return "waiting";
  if (
    state.reviews?.some(
      (r) =>
        r.originConversationId === conversation.id &&
        r.rounds.some(
          (round) => round.id === r.currentRoundId && round.status === "draft",
        ),
    )
  )
    return "review";
  const taskStatus = obsoleteApprovalReport(conversation)
    ? undefined
    : conversation.taskStatus;
  if (
    taskStatus === "failed" ||
    taskStatus === "waiting" ||
    taskStatus === "review"
  )
    return taskStatus;
  if (conversation.status === "working") return "working";
  if (hasRunningBackground(conversation)) return "background";
  const acknowledged = acknowledgedTaskCompletion(conversation);
  if (taskStatus && !acknowledged) return taskStatus;
  if (conversation.status === "ready")
    return (conversation.completionRevision ?? 0) >
      (conversation.acknowledgedCompletionRevision ?? 0)
      ? "ready"
      : "";
  return acknowledged ? "" : conversation.status;
}
export function projectNavigation(
  state: AppState,
  includeClosed = false,
): NavigationItem[] {
  const result: NavigationItem[] = [];
  const orderedWorkspaces = [...state.workspaces].sort(
    (a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned) ||
      (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0),
  );
  function offline(id: string, name: string, alias: string, pinned = false) {
    result.push({
      key: `workspace:${id}`,
      id,
      kind: "workspace",
      workspaceId: id,
      label: name,
      search: `${name} ${alias}`.toLowerCase(),
      status: "",
      active: state.activeWorkspaceId === id,
      offlineHost: alias,
      pinned,
    });
  }
  const host = state.remoteWorkspace;
  for (const workspace of orderedWorkspaces) {
    const alias = host?.ids.includes(workspace.id) ? host.alias : undefined;
    if (alias && !host?.connected) {
      offline(workspace.id, workspace.name, alias, workspace.pinned);
      continue;
    }
    const root = `workspace:${workspace.id}`;
    const conversations = state.conversations.filter(
      (c) => c.workspaceId === workspace.id,
    );
    // The desktop retains closed Linux pages so their tabs can be reopened.
    const browsers = state.browsers.filter(
      (browser) =>
        browser.workspaceId === workspace.id &&
        workspace.panes.some(
          (pane) =>
            pane.kind === "browser" &&
            pane.id === browser.paneId &&
            pane.browserId === browser.id,
        ),
    );
    const reviews = (state.reviews ?? []).filter(
      (review) =>
        review.workspaceId === workspace.id &&
        (review.status === "draft" ||
          includeClosed ||
          (review.status !== "completed" &&
            workspace.panes.some(
              (pane) => pane.kind === "review" && pane.reviewId === review.id,
            )) ||
          review.rounds.some((round) =>
            isReviewFeedbackPending(round.submission?.delivery.status),
          )),
    );
    const hasActiveChild =
      conversations.some((c) => c.paneId === workspace.activePaneId) ||
      browsers.some((browser) => browser.paneId === workspace.activePaneId) ||
      state.terminals.some(
        (terminal) =>
          terminal.workspaceId === workspace.id &&
          terminal.paneId === workspace.activePaneId,
      ) ||
      workspace.panes.some(
        (pane) =>
          pane.id === workspace.activePaneId &&
          pane.kind === "review" &&
          reviews.some((review) => review.id === pane.reviewId),
      );
    const attention = conversations.map((conversation) => {
      const status = conversationAttention(state, conversation);
      const historicalContext =
        conversation.taskStatus === "ready" &&
        (status !== "ready" || acknowledgedTaskCompletion(conversation));
      return {
        status,
        context:
          historicalContext || obsoleteApprovalReport(conversation)
            ? undefined
            : conversation.taskStatusContext,
      };
    });
    const status =
      ["failed", "waiting", "review", "background", "ready", "working"].find(
        (status) => attention.some((item) => item.status === status),
      ) ?? "";
    const context = attention.find(
      (item) => status && item.status === status,
    )?.context;
    const item = (
      kind: NavigationKind,
      id: string,
      label: string,
      parent?: string,
      paneId?: string,
      attention = "",
      detail?: string,
      extra = "",
    ): NavigationItem => ({
      key: `${kind}:${id}`,
      id,
      kind,
      workspaceId: workspace.id,
      parent,
      paneId,
      label,
      search:
        `${workspace.name} ${label} ${extra}${alias ? " " + alias : ""}`.toLowerCase(),
      status: attention,
      context: detail,
      active:
        state.activeWorkspaceId === workspace.id &&
        (kind === "workspace"
          ? !hasActiveChild
          : paneId === workspace.activePaneId),
      pinned:
        kind === "workspace"
          ? !!workspace.pinned
          : !!workspace.panes.find((p) => p.id === paneId)?.pinned,
    });
    result.push(
      item(
        "workspace",
        workspace.id,
        workspace.name,
        undefined,
        undefined,
        status,
        context,
      ),
    );
    const reviewItem = (review: (typeof reviews)[number]) => {
      const { label, reviewOrigin } = reviewLabel(state, review);
      return {
        ...item(
          "review",
          review.id,
          label,
          root,
          workspace.panes.find(
            (p) => p.kind === "review" && p.reviewId === review.id,
          )?.id,
          review.status === "draft"
            ? "review"
            : review.status === "cancelled"
              ? "cancelled"
              : "",
        ),
        reviewOrigin,
      };
    };
    conversations.forEach((conversation, index) => {
      const row = item(
        "conversation",
        conversation.id,
        conversationLabel(conversation, state),
        root,
        conversation.paneId,
        attention[index].status,
        attention[index].context,
      );
      row.iconColor = conversation.iconColor;
      result.push(row);
    });
    for (const browser of browsers) {
      const address = isBrowserHome(browser) ? "" : browser.url;
      const row = item(
        "browser",
        browser.id,
        browserLabel(browser),
        root,
        browser.paneId,
        "",
        undefined,
        address,
      );
      row.hint = browser.error ? `${row.label} - ${browser.error}` : address;
      result.push(row);
    }
    for (const terminal of state.terminals.filter(
      (terminal) =>
        terminal.workspaceId === workspace.id &&
        workspace.panes.some(
          (pane) => pane.kind === "terminal" && pane.terminalId === terminal.id,
        ),
    )) {
      const directory =
        terminal.cwd.split(/[\\/]/).filter(Boolean).at(-1) || terminal.cwd;
      const row = item(
        "terminal",
        terminal.id,
        directory ? `Terminal: ${directory}` : "Terminal",
        root,
        terminal.paneId,
        terminal.status,
        terminal.error ??
          (terminal.exitCode === undefined
            ? undefined
            : `Exit code ${terminal.exitCode}`),
        terminal.cwd,
      );
      row.hint = terminal.cwd;
      result.push(row);
    }
    result.push(...reviews.map(reviewItem));
  }
  const saved = state.workspaceHostRecovery;
  if (!host && saved?.workspaces) {
    const ids = new Set(
      [
        ...state.workspaces,
        ...(state.closedWorkspaces ?? []).map((row) => row.workspace),
      ].map((row) => row.id),
    );
    for (const { id, name } of saved.workspaces) {
      if (!ids.has(id)) offline(id, name, saved.alias);
      ids.add(id);
    }
  }
  if (includeClosed) {
    for (const { workspace } of [...(state.closedWorkspaces ?? [])].reverse())
      result.push({
        key: `closed-workspace:${workspace.id}`,
        id: workspace.id,
        kind: "workspace",
        workspaceId: workspace.id,
        label: workspace.name,
        search: workspace.name.toLowerCase(),
        status: "",
        active: false,
        pinned: !!workspace.pinned,
        closed: true,
      });
  }
  return result;
}

/** Ancestors remain visible during search; browsing never changes application state. */
export function visibleNavigation(
  items: NavigationItem[],
  query: string,
  retainedKey?: string,
): NavigationItem[] {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const byKey = new Map(items.map((item) => [item.key, item]));
  if (tokens.length) {
    const keep = new Set<string>();
    for (const item of items)
      if (
        item.key === retainedKey ||
        tokens.every((token) => item.search.includes(token))
      ) {
        let current: NavigationItem | undefined = item;
        while (current) {
          keep.add(current.key);
          current = current.parent ? byKey.get(current.parent) : undefined;
        }
      }
    return items.filter((item) => keep.has(item.key));
  }
  return items;
}
