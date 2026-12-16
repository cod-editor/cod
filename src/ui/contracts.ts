import type { OperationName } from "../command-catalog";
export type DesktopOperationName =
  | OperationName
  | "agent-integration.workflow"
  | "file.browse"
  | "file.save-choice"
  | "browser.search-suggestions"
  | "browser.continue-certificate"
  | "conversation.messenger-answer"
  | "conversation.messenger-image"
  | "conversation.attachment"
  | "conversation.check-delivery"
  | "conversation.retry-post"
  | "remote.target"
  | "remote.disconnect"
  | "remote.cancel"
  | "remote.reconnect-current"
  | "remote.update-status"
  | "remote.activate-update";

export type Invoke = <T>(
  op: DesktopOperationName,
  values?: Record<string, unknown>,
  options?: { reportError?: boolean },
) => Promise<T>;

/** A decision after the latest accepted snapshot has actually rendered. */
export type WhenRendered = (
  check: () => boolean | undefined,
  signal: AbortSignal,
) => Promise<boolean>;
