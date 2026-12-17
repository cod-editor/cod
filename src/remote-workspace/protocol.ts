import { trustedReviewOperations } from "../command-catalog";
import { webUrl } from "../browser/address";
import type { WorkspaceFollow } from "../application/workspace-preparation";
import type { AppState, OperationRequest, TerminalUiEvent } from "../types";
import type { ProviderId } from "../providers/types";

export const unconfirmedRemoteSend =
  "The Linux host did not confirm this message.";
export const maximumWorkspaceFrameBytes = 32 * 1024 * 1024;

export interface WorkspaceHostSelection {
  alias: string;
  socketPath?: string;
  publicKey?: string;
}

export interface WorkspaceHostTarget extends WorkspaceHostSelection {
  socketPath: string;
}

export type HostProviderReadiness = "ready" | "missing-cli" | "missing-sdk";
export type HostProviders = Partial<Record<ProviderId, HostProviderReadiness>>;

export type WorkspaceHostUpdate =
  | { state: "current"; build: string }
  | {
      state: "staged";
      build: string;
      activeBuild?: string;
      agents: number;
      terminals: number;
    }
  | { state: "legacy-profile" }
  | { state: "installer-required" };

export function isWorkspaceHostBuild(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export type WorkspaceHostFrame =
  | {
      type: "state";
      revision?: number;
      value: AppState;
      follow?: WorkspaceFollow;
      focusBrowser?: string;
      providers?: HostProviders;
      explicitChatTurns?: true;
      replaceBrowserLauncher?: true;
      workspacePins?: true;
    }
  | { type: "terminal"; value: TerminalUiEvent }
  | {
      type: "browser-command";
      id: string;
      workspace: string;
      request: OperationRequest;
    }
  | ({
      type: "browser-presentation";
      id: string;
      workspace: string;
    } & (
      | { url: string; artifact?: never; conversation?: never; refresh?: never }
      | {
          artifact: string;
          url?: never;
          conversation?: string;
          refresh?: boolean;
        }
    ))
  | { type: "review-editor-check"; challenge: string; reviewId: string }
  | { type: "review-challenge"; value: string }
  | { type: "review-access"; value: boolean }
  | { type: "review-reply"; id: number; result?: unknown; error?: string };

export function workspaceBrowserUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > 16_384)
    throw new Error("Choose an HTTP or HTTPS page for desktop presentation");
  if (value === "about:blank") return value;
  let url: URL;
  try {
    url = new URL(webUrl(value));
  } catch {
    throw new Error("Choose an HTTP or HTTPS page for desktop presentation");
  }
  if (url.username || url.password)
    throw new Error("Remove credentials from the browser address");
  return url.href;
}

const pairedDesktopOperations = new Set<string>([
  ...trustedReviewOperations,
  "agent-integration.workflow",
  "file.browse",
  "file.save-choice",
  "review.show",
  "review.open-diff",
  "review.open-document",
  "review.inspect",
  "review.refresh",
  "review.submit",
  "review.deliver",
  "conversation.permission",
  "conversation.answer-question",
  "conversation.messenger-answer",
  "conversation.messenger-image",
  "conversation.attachment",
  "conversation.send",
  "conversation.check-steer",
  "conversation.check-delivery",
  "conversation.retry-post",
  "conversation.accept-transfer",
  "workspace-host.review-editor-ready",
  "workspace-host.artifact-read",
  "workspace-host.artifact-submit",
  "workspace-host.artifact-status",
]);

export function isWorkspaceArtifactPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith("/") &&
    value.length <= 16_384 &&
    /\.(?:html?|pdf)$/i.test(value) &&
    !value.includes("\0")
  );
}

export function canUsePairedDesktop(request: OperationRequest): boolean {
  return (
    pairedDesktopOperations.has(request?.op) ||
    (request?.op === "conversation.composer" &&
      request.parkSubmitted !== undefined)
  );
}

export interface RemoteWorkspaceView {
  connection?: { destination: string; serial: number };
  alias: string;
  connected: boolean;
  reviewAccess: boolean;
  ids: string[];
  providers: HostProviders;
  workspacePins?: true;
  chatReady?: boolean;
}
