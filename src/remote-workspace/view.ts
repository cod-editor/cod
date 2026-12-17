import type { AppState, OperationRequest } from "../types";
import {
  isProviderId,
  providerLabels,
  type ProviderId,
} from "../providers/types";
import type { RemoteWorkspaceView } from "./protocol";

const workspaceOperations = new Set([
  "workspace.focus",
  "workspace.rename",
  "workspace.pin",
  "workspace.add-folder",
  "workspace.remove-folder",
  "workspace.settings",
  "workspace.close",
  "workspace.reopen",
]);
const groupOperations = new Set([
  "group.ensure",
  "group.split",
  "group.focus",
  "group.visibility",
  "group.toggle-split",
  "group.resize",
]);
const paneOperations = new Set([
  "pane.new",
  "pane.split",
  "pane.resize",
  "pane.move",
  "pane.focus",
  "pane.reopen",
  "pane.pin",
  "pane.close",
  "pane.close-many",
]);
const fileOperations = new Set([
  "file.new",
  "file.open",
  "file.read",
  "file.save",
  "file.save-as",
  "file.draft",
  "file.lines",
  "file.version",
  "file.resolve",
  "project.list",
  "project.search",
  "git.repositories",
  "git.changes",
]);
const filePresentationOperations = new Set([
  "preview.open",
  "preview.read",
  "diff.open",
  "git.diff",
  "file.image",
]);

const terminalOperations = new Set([
  "terminal.open",
  "terminal.quick-open",
  "terminal.inspect",
  "terminal.write",
  "terminal.resize",
  "terminal.close",
]);
const chatOperations = new Set([
  "context",
  "conversation.move",
  "conversation.handoff",
  "conversation.reclaim",
  "conversation.remove",
  "conversation.native-inspect",
  "conversation.draft",
  "conversation.composer",
  "conversation.discover",
  "conversation.start",
  "conversation.create",
  "conversation.resume",
  "conversation.show",
  "conversation.draft-options",
  "conversation.draft-option",
  "conversation.options",
  "conversation.option",
  "conversation.icon",
  "conversation.events",
  "conversation.send",
  "conversation.check-delivery",
  "conversation.retry-post",
  "conversation.interrupt",
  "conversation.queue-edit",
  "conversation.queue-remove",
  "conversation.queue-resume",
  "conversation.rename",
  "conversation.acknowledge",
  "conversation.inspect",
  "conversation.earlier-history",
  "conversation.history-output",
]);

export function requestBelongsToHost(
  state: AppState,
  request: OperationRequest,
): boolean {
  if (request.op === "agent-integration.workflow")
    return request.location === "linux";
  if (request.op === "workspace.reopen")
    return (
      state.closedWorkspaces?.some(
        ({ workspace }) => workspace.id === request.id,
      ) ?? false
    );
  if (request.op === "context" || request.op === "conversation.move")
    return state.conversations.some(
      (chat) =>
        chat.id ===
        (request.op === "context" ? request.conversation : request.id),
    );
  if (typeof request.workspace === "string")
    return state.workspaces.some(
      (workspace) => workspace.id === request.workspace,
    );
  if (request.op.startsWith("workspace."))
    return state.workspaces.some((workspace) => workspace.id === request.id);
  if (request.op.startsWith("terminal."))
    return [...state.terminals, ...(state.quickTerminals ?? [])].some(
      (terminal) => terminal.id === request.id,
    );
  if (request.op.startsWith("conversation."))
    return state.conversations.some((chat) => chat.id === request.id);
  if (request.op.startsWith("review."))
    return state.reviews?.some((review) => review.id === request.id) ?? false;
  return false;
}

export function hostProviderProblem(
  { alias, providers }: Pick<RemoteWorkspaceView, "alias" | "providers">,
  provider: ProviderId,
): string | undefined {
  const label = providerLabels[provider];
  switch (providers[provider]) {
    case "ready":
      return;
    case "missing-sdk":
      return `The ${label} runtime on "${alias}" is incomplete. Reinstall the Cod workspace host there.`;
    case "missing-cli":
      return `${label} on "${alias}" needs an executable available to the workspace host service.`;
    default:
      if (provider === "codex") return; // Early Linux hosts already supported Codex.
      return `The workspace host on "${alias}" has not reported ${label} support. Update the host and reconnect.`;
  }
}

export function validateRemoteRequest(
  request: OperationRequest,
  host: Pick<RemoteWorkspaceView, "alias" | "providers">,
): void {
  if (
    ![
      workspaceOperations,
      groupOperations,
      paneOperations,
      fileOperations,
      filePresentationOperations,
      terminalOperations,
      chatOperations,
    ].some((operations) => operations.has(request.op))
  )
    throw new Error("This action is unavailable in a Linux workspace");
  if (!request.op.startsWith("conversation.")) return;
  const provider = request.provider ?? request.expectedProvider;
  if (typeof provider !== "string") return;
  if (!isProviderId(provider)) throw new Error("Choose a supported provider");
  // Composer saves only preserve the draft. They must work even when its CLI is unavailable.
  if (request.op === "conversation.composer") return;
  const unavailable = hostProviderProblem(host, provider);
  if (unavailable) throw new Error(unavailable);
}

export function combineWorkspaces(
  local: AppState,
  host: {
    state: AppState;
    alias: string;
    connection?: RemoteWorkspaceView["connection"];
    connected: boolean;
    reviewAccess: boolean;
    providers: RemoteWorkspaceView["providers"];
    workspacePins?: true;
    chatReady?: boolean;
    viewing?: string;
  },
): AppState {
  const { state, alias, connected, reviewAccess, providers, viewing } = host;
  const localIds = new Set([
    ...local.workspaces.map(({ id }) => id),
    ...(local.closedWorkspaces ?? []).map(({ workspace }) => workspace.id),
  ]);
  if (
    state.workspaces.some(({ id }) => localIds.has(id)) ||
    state.closedWorkspaces?.some(({ workspace }) => localIds.has(workspace.id))
  )
    throw new Error("This host contains a workspace already present locally");
  return {
    ...local,
    workspaces: [...local.workspaces, ...state.workspaces],
    closedWorkspaces: [
      ...(local.closedWorkspaces ?? []),
      ...(state.closedWorkspaces ?? []),
    ],
    activeWorkspaceId:
      viewing && state.workspaces.some((workspace) => workspace.id === viewing)
        ? viewing
        : local.activeWorkspaceId,
    conversations: [...local.conversations, ...state.conversations],
    terminals: [...local.terminals, ...state.terminals],
    quickTerminals: [
      ...(local.quickTerminals ?? []),
      ...(state.quickTerminals ?? []),
    ],
    reviews: [...(local.reviews ?? []), ...(state.reviews ?? [])],
    reviewPresentation: viewing
      ? state.reviewPresentation
      : local.reviewPresentation,
    remoteWorkspace: {
      connection: host.connection,
      alias,
      connected,
      reviewAccess,
      providers,
      workspacePins: host.workspacePins,
      chatReady: host.chatReady,
      ids: state.workspaces.map((workspace) => workspace.id),
    },
  };
}
