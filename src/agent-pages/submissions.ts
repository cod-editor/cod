import type { AppState } from "../types";

export function* registeredPageRecords({
  browsers,
  workspaces,
}: Pick<AppState, "browsers" | "workspaces">) {
  for (const browser of browsers) if (browser.agentPage) yield browser;
  for (const workspace of workspaces)
    for (const { browser } of workspace.closedTabs ?? [])
      if (browser?.agentPage) yield browser;
}

export function suspendPageResponses(
  state: Pick<AppState, "browsers" | "workspaces" | "conversations">,
): void {
  for (const chat of state.conversations) {
    if (!chat.queuedMessages?.some((message) => message.pageId)) continue;
    chat.queuePaused = true;
    // The page receipt records uncertainty; only undispatched copies remain queued.
    chat.queuedMessages = chat.queuedMessages.filter(
      (message) => !message.pageId || message.status === "queued",
    );
  }
  for (const workspace of state.workspaces)
    for (const form of Object.values(workspace.artifactForms ?? {}))
      if (form.submission?.status === "sending")
        form.submission.status = "uncertain";
  for (const browser of registeredPageRecords(state))
    if (browser.agentPage?.submission?.status === "sending")
      browser.agentPage.submission.status = "uncertain";
}
