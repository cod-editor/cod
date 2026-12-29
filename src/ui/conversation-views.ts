import { reconnectWhilePending } from "./remote-workspace";
import { parseProviderCommand } from "../provider-commands";
import {
  claudeDraftAuthorityChanged,
  codexDraftAuthorityChanged,
  gatewayChoiceChanged,
} from "../providers/option-error";
import {
  questionAnswers,
  questionHistory,
  questionTranscriptText,
} from "../codex-questions";
import { createAsyncQuestions } from "./async-questions";
import {
  codexMessengerQuestionEnded,
  messengerSavedAnswerPrompt,
} from "../messenger";
import {
  activityTrigger,
  backgroundActivity,
  dismissBackgroundActivity,
  isRunningActivity,
} from "./background-activity";
import {
  hasOnlyCodexPosts,
  isCodexPost,
  queuedDelivery,
  canStopResponse,
  maximumMessageLength,
} from "../conversation-actions";
import { isPlainEscape } from "../keyboard";
import { shortcutTitle } from "./keyboard-ui";
import { webLinkMenu } from "./web-links";
import {
  actionRow,
  choiceTrigger,
  dismissOnOutsideClick,
  notice,
  setChoiceTriggerCaption,
  uiButton,
  icon,
  iconButton,
  textField,
} from "../ui-kit";
import { showActionError } from "./action-feedback";
import {
  ChatImageGallery,
  chatAttachmentImage,
  showChatImageViewer,
} from "./chat-images";
import { permissionContent } from "./permission-content";
import { kimiToolRequestsAnswer, toolFailed } from "../providers/tool-activity";
import {
  commandHistoryList,
  groupTurnActivity,
  toolCaption,
  compactToolCaption,
  currentKimiCalls,
  currentWorkHistory,
  turnWorkHistory,
  turnWorkStatus,
} from "./turn-activity";
import {
  routeProviderCommand,
  showProviderCommands,
} from "./provider-commands";
import { createIntegrationSetup } from "./integration";
import { reconcileView } from "./view-reconcile";
import { chatMarkdown, visualizationStart } from "./chat-markdown";
import DOMPurify from "dompurify";
import { structuredMessage } from "../message-label";
import { menu } from "./controls";
import { codexItemsCursor } from "../conversation-history-cursor";
import { unconfirmedRemoteSend } from "../remote-workspace/protocol";
import {
  hostUpdateRequired,
  linuxHostUpdateButton,
  needsLinuxHostUpdate,
} from "./remote-host-update";
import { hostProviderProblem } from "../remote-workspace/view";
import {
  isProviderId,
  kimiChatPaused,
  providerIds,
  providerLabels,
  type ProviderId,
} from "../providers/types";
import { readPreference, writePreference } from "./preferences";
import { confirmAction } from "./dialogs";
import { claudeModelName } from "../providers/claude-model-label";
import type {
  AppState,
  ConversationMessage,
  ConversationState,
  PaneState,
  QueuedMessage,
  WorkspaceState,
} from "../types";
import type { Invoke, WhenRendered } from "./contracts";
import type {
  BackgroundActivity,
  DraftOptionChange,
  NativeChoice,
  ProviderOptions,
} from "../providers/types";

function structuredPayload({
  value,
  target,
}: NonNullable<ReturnType<typeof structuredMessage>>) {
  const { comments } = value;
  if (
    target &&
    Array.isArray(comments) &&
    comments.every(
      (comment) =>
        typeof comment?.body === "string" &&
        typeof comment.quote === "string" &&
        typeof comment.anchor?.path === "string" &&
        Number.isInteger(comment.anchor.startLine) &&
        Number.isInteger(comment.anchor.endLine),
    )
  ) {
    if (!comments.length) {
      const approval = document.createElement("div");
      approval.textContent = "Approved without comments.";
      return approval;
    }
    const list = document.createElement("ol");
    list.className = "review-feedback";
    for (const { anchor, body, quote, outdated } of comments) {
      const row = document.createElement("li");
      const location = document.createElement("div");
      const { path, startLine, endLine, side } = anchor;
      const root = target.kind === "diff" ? target.repoRoot + "/" : "";
      const file =
        root && path.startsWith(root)
          ? path.slice(root.length)
          : path.split("/").pop();
      const lines =
        startLine === endLine ? startLine : `${startLine}–${endLine}`;
      location.textContent = [
        `${file}:${lines}`,
        side === "old" ? "Old" : side === "new" ? "New" : "",
        outdated && "Outdated",
      ]
        .filter(Boolean)
        .join(" · ");
      row.append(location);
      if (quote) {
        const excerpt = document.createElement("blockquote");
        excerpt.textContent = quote;
        row.append(excerpt);
      }
      row.append(body);
      list.append(row);
    }
    return list;
  }
  const payload = document.createElement("pre");
  payload.textContent = JSON.stringify(value, null, 2);
  return payload;
}

function optionLabel(
  option: DraftOptionChange["option"],
  choice: NativeChoice,
) {
  if (option === "model") return choice.label.split(/\n| — /)[0];
  return (
    (
      {
        xhigh: "Extra high",
        minimal: "Minimal",
        low: "Low",
        medium: "Medium",
        high: "High",
        none: "None",
        max: "Max",
      } as Record<string, string>
    )[choice.value] ??
    choice.value.replace(/[_-]/g, " ").replace(/^./, (c) => c.toUpperCase())
  );
}

function optionButton(
  option: DraftOptionChange["option"],
  key: string,
  caption: string,
) {
  const button = choiceTrigger(caption);
  button.classList.add(`composer-choice-${option}`);
  button.dataset.focusKey = `option:${key}`;
  button.setAttribute(
    "aria-label",
    option === "model" ? "Model" : "Reasoning effort",
  );
  return button;
}

interface ChatDependencies {
  getState: () => AppState;
  hourCycle: () => Intl.DateTimeFormatOptions["hourCycle"];
  invoke: Invoke;
  host: HTMLElement;
  invalidate: () => void;
  whenRendered: WhenRendered;
  report: (message: string) => void;
  openReference: (
    workspace: string,
    reference: string,
    conversation: string,
    kind?: "visualization",
  ) => Promise<void>;
  actionButton: (
    label: string,
    action: () => Promise<unknown>,
  ) => HTMLButtonElement;
}
export function createConversationViews({
  getState,
  hourCycle,
  invoke,
  host: panes,
  invalidate,
  whenRendered,
  report: setStatus,
  openReference,
  actionButton: paneButton,
}: ChatDependencies) {
  const composerDrafts = new Map<string, string>();
  const skillDrafts = new Map<string, Array<{ name: string; path: string }>>();
  function selectedSkills(key: string) {
    const names = new Set(
      (composerDrafts.get(key) ?? "").match(/\$[\w.-]+/g) ?? [],
    );
    const skills = (skillDrafts.get(key) ?? []).filter((skill) =>
      names.has(`$${skill.name}`),
    );
    skillDrafts.set(key, skills);
    return skills;
  }
  const queueEdits = new Map<string, string>();
  const pendingSends = new Set<string>();
  type PendingText = {
    id: string;
    text: string;
    next?: string;
    version?: string;
    sendNext?: boolean;
    accepted?: boolean;
    messageId?: string;
  };
  const pendingTexts = new Map<string, PendingText>();
  // Replies can overtake display snapshots. These rows no longer own the
  // composer and must not hold up the next Enter.
  const admittedTexts = new Map<string, PendingText[]>();
  const pendingStarts = new Set<string>();
  const loadingImages = new Map<string, "decoding" | "saving">();
  const sendErrors = new Map<string, string>();
  const missingCodex =
    "Codex CLI is unavailable. Restore its executable, then check again.";
  interface CodexReadiness {
    workspace: string;
    cwd?: string;
    available?: boolean | null;
    request?: Promise<boolean | null>;
  }
  const codexReadiness = new Map<string, CodexReadiness>();
  const currentCodex = (workspace: string, paneId: string, cwd?: string) => {
    let state = codexReadiness.get(paneId);
    if (state?.workspace !== workspace || state.cwd !== cwd) {
      state = { workspace, cwd };
      codexReadiness.set(paneId, state);
    }
    if (state.available === undefined) void refreshCodex(paneId, state);
    return state;
  };
  function refreshCodex(paneId: string, state: CodexReadiness) {
    state.request ??= invoke<{ available: boolean }>(
      "conversation.codex-readiness",
      { workspace: state.workspace, paneId },
      { reportError: false },
    )
      .then(({ available }) => available)
      .catch(() => null)
      .then((available) => {
        state.request = undefined;
        const previous = state.available;
        if (previous === available) return available;
        state.available = available;
        if (codexReadiness.get(paneId) !== state) return available;
        if (previous === false && available === true) {
          const draft = draftModels.get(paneId);
          if (
            draft?.target.workspace === state.workspace &&
            draft.target.expectedProvider === "codex"
          ) {
            // A probe that ran before CLI recovery must not block a fresh one.
            discardDraftOptions(draft);
            draftModels.delete(paneId);
          }
        }
        invalidate();
        return available;
      });
    return state.request;
  }
  function appendCodexRecheck(
    status: ReturnType<typeof notice>,
    paneId: string,
    local: CodexReadiness,
  ) {
    status.element.dataset.tone = "warning";
    status.message.textContent = missingCodex;
    const retry = paneButton("Check again", async () => {
      if ((await refreshCodex(paneId, local)) !== true) return;
      requestAnimationFrame(() => {
        if (document.activeElement === document.body)
          panes
            .querySelector<HTMLTextAreaElement>(
              `[data-pane-id="${paneId}"] .composer textarea`,
            )
            ?.focus({ preventScroll: true });
      });
    });
    retry.dataset.focusKey = `codex-recheck:${paneId}`;
    status.element.append(retry);
  }
  const expandedTools = new Set<string>();
  const integration = createIntegrationSetup(
    invoke,
    invalidate,
    () => getState().remoteWorkspace,
  );
  function providerLabel(provider: string): string {
    return isProviderId(provider)
      ? providerLabels[provider]
      : providerLabels.claude;
  }
  const hydratedComposers = new Set<string>();
  type ComposerDraft = NonNullable<WorkspaceState["chatDrafts"]>[string];
  const writer = crypto.randomUUID();
  const versions = new Map<string, string>();
  const seenVersions = new Map<string, string>();
  const dirtyComposers = new Set<string>();
  type PairedSave = {
    workspace: string;
    paneId: string;
    destination: string;
    serial: number;
  };
  const failedComposerSaves = new Map<string, PairedSave | undefined>();
  const editedPanes = new Map<
    string,
    {
      workspace: string;
      destination?: string;
      provider: ProviderId;
      cwd?: string;
    }
  >();
  const composerConflicts = new Map<string, ComposerDraft>();
  let openComposers = new Set<string | undefined>();
  type ComposerSaveResult = {
    version?: string;
    conflict?: boolean;
    conflictSaved?: boolean;
    draft?: ComposerDraft;
  };
  type ComposerSave = {
    rekey(id: string): void;
    again: boolean;
    revision: number;
    textOnly: boolean;
    displaced?: PendingText;
    promise: Promise<void>;
    awaitingCommit?: {
      text: string;
      previousVersion: string;
      confirm: (result: ComposerSaveResult) => void;
    };
  };
  const saves = new Map<string, ComposerSave>();
  function acceptDraft(key: string, paneId: string, draft: ComposerDraft) {
    versions.set(key, draft.version ?? "");
    composerDrafts.set(key, draft.text);
    skillDrafts.set(key, draft.skills ?? []);
    attachmentDrafts.set(key, draft.images ?? []);
    if (draft.provider) draftProviders.set(paneId, draft.provider);
    else draftProviders.delete(paneId);
    dirtyComposers.delete(key);
    failedComposerSaves.delete(key);
    composerConflicts.delete(key);
  }
  // Recover the existing transport only. Receipt checks and draft saves
  // share this operation, but neither can repeat conversation.send.
  async function reconnectForSend(
    workspace: string,
    alias: string,
    pending: () => boolean,
  ) {
    await reconnectWhilePending(invoke, workspace, alias, () => {
      const host = getState().remoteWorkspace;
      return !!(
        pending() &&
        host?.ids.includes(workspace) &&
        host.alias === alias &&
        !host.connected
      );
    });
  }

  // A retry here can only save a draft. Provider admission stays on the
  // ordinary send path, after the original target and draft are rechecked.
  const recoveringSends = new Map<string, () => boolean>();
  async function prepareSend(
    key: string,
    workspace: string,
    paneId: string,
    queuedAfter?: string,
  ) {
    const text = composerDrafts.get(key) ?? "";
    if (
      recoveringSends.has(key) ||
      composerConflicts.has(key) ||
      text.length > maximumMessageLength
    )
      return false;
    const original = getState().conversations.find((item) => item.id === key);
    const queuedPermissions = queuedAfter
      ? original?.pendingPermissions
      : undefined;
    const starting = original?.status === "starting";
    let nativeId = original?.nativeId;
    const target = () => {
      const state = getState();
      const host = state.remoteWorkspace;
      const owner = state.workspaces.find((item) => item.id === workspace);
      const pane = owner?.panes.find((item) => item.id === paneId);
      if (!pane) return;
      const chat = state.conversations.find((item) => item.id === key);
      if (chat && (chat.handoffTerminalId || chat.transfer)) return;
      // The pane can arrive before the first provider ID. Pin that first
      // assignment across retries, even when it arrives on reconnect.
      if (starting && nativeId === "" && chat?.nativeId)
        nativeId = chat.nativeId;
      if (chat?.nativeId !== nativeId) return;
      return JSON.stringify([
        host?.ids.includes(workspace) ? host.alias : null,
        pane.kind,
        pane.kind === "conversation" && pane.conversationId,
        chat?.provider ?? draftProviders.get(paneId) ?? "codex",
        chat?.claudePermissionMode,
        // Answering an earlier queued post's permission leaves the same
        // text follow-up valid. A new request still changes its target.
        chat?.pendingPermissions
          .filter((p) => !queuedPermissions?.some((prior) => prior.id === p.id))
          .map((p) => p.id),
        // Unpaired desktops only submit to idle chats. Let the host explain
        // a busy rejection even if its activity snapshot arrived during save.
        (host?.ids.includes(workspace) && !host.reviewAccess) ||
        (queuedAfter &&
          chat?.queuedMessages?.some((item) => item.id === queuedAfter))
          ? undefined
          : chat?.turns?.at(-1)?.id,
        skillDrafts.get(key) ?? [],
      ]);
    };
    const hostForSend = () => {
      const host = getState().remoteWorkspace;
      return host?.ids.includes(workspace) ? host : undefined;
    };
    const initial = target();
    const paired = hostForSend()?.reviewAccess;
    const validatingImage =
      key !== paneId && loadingImages.get(key) === "saving";
    const images = [...(attachmentDrafts.get(key) ?? [])];
    const current = () => {
      const latest = pendingTexts.has(key)
        ? images
        : (attachmentDrafts.get(key) ?? []);
      return (
        initial !== undefined &&
        initial === target() &&
        !composerConflicts.has(key) &&
        text === (composerDrafts.get(key) ?? "") &&
        images.length === latest.length &&
        images.every((image, i) => latest[i] === image)
      );
    };
    await saves.get(key)?.promise;
    if (!failedComposerSaves.has(key) && hostForSend()?.connected !== false)
      // Existing chats report specific changes after an image save below.
      return (
        (validatingImage || current()) &&
        !composerConflicts.has(key) &&
        !dirtyComposers.has(key)
      );
    if (!current() || recoveringSends.has(key)) return false;
    recoveringSends.set(key, current);
    invalidate();
    const pending = () => recoveringSends.get(key) === current && current();
    try {
      let delay = 500;
      while (pending()) {
        const host = hostForSend();
        if (host && !host.connected) {
          try {
            await reconnectForSend(workspace, host.alias, pending);
          } catch (error) {
            if (pending())
              setStatus(error instanceof Error ? error.message : String(error));
            return false;
          }
          if (!pending()) return false;
        }
        const connected = hostForSend();
        if (!connected || connected.connected) {
          if (paired && !connected?.reviewAccess) return false;
          if (failedComposerSaves.has(key)) await persistComposer(key);
          if (!pending()) return false;
          if (!dirtyComposers.has(key)) return true;
        }
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 5000);
      }
      return false;
    } finally {
      if (recoveringSends.get(key) === current) {
        recoveringSends.delete(key);
        invalidate();
      }
    }
  }

  function draftRecovery(
    key: string,
    paneId: string,
    workspaceId: string,
  ): HTMLElement | undefined {
    const conflict = composerConflicts.has(key);
    const recovering = recoveringSends.has(key);
    if (!conflict && !failedComposerSaves.has(key) && !recovering) return;
    const { element: panel, message } = notice(
      "",
      recovering ? "info" : conflict ? "warning" : "error",
    );
    panel.classList.add("conversation-status");
    panel.setAttribute("role", "region");
    const focusComposer = () =>
      panes
        .querySelector<HTMLTextAreaElement>(
          `[data-pane-id="${CSS.escape(paneId)}"] .composer textarea`,
        )
        ?.focus({ preventScroll: true });
    if (!conflict) {
      panel.setAttribute("aria-label", "Draft save problem");
      const offline = () => {
        const host = getState().remoteWorkspace;
        return host?.ids.includes(workspaceId) && !host.connected;
      };
      if ((composerDrafts.get(key)?.length ?? 0) > maximumMessageLength) {
        message.textContent =
          "The message is too long. Shorten it before sending.";
        return panel;
      }
      if (recovering) {
        message.textContent = offline()
          ? "Reconnecting to send…"
          : "Saving before sending…";
        const cancel = uiButton("Cancel send");
        cancel.onclick = () => {
          recoveringSends.delete(key);
          focusComposer();
          invalidate();
        };
        panel.append(cancel);
        return panel;
      }
      message.textContent = offline()
        ? "Couldn’t confirm the save. Sending will reconnect and retry."
        : "Couldn’t confirm the save. Sending will retry it.";
      const retry = paneButton("Retry save", async () => {
        focusComposer();
        if (offline())
          await invoke("remote.reconnect-current", {}, { reportError: false });
        if (!saves.has(key) && failedComposerSaves.has(key))
          await persistComposer(key);
      });
      panel.append(retry);
      return panel;
    }
    panel.setAttribute("aria-label", "Draft conflict");
    message.textContent = "Choose which draft to keep before sending.";
    const keep = uiButton("Keep my message");
    keep.onclick = async () => {
      focusComposer();
      await saves.get(key)?.promise;
      const remote = composerConflicts.get(key);
      if (!remote) return;
      versions.set(key, remote.version ?? "");
      composerConflicts.delete(key);
      void persistComposer(key).then(invalidate);
    };
    const use = uiButton("Use saved version");
    use.onclick = async () => {
      focusComposer();
      await saves.get(key)?.promise;
      const remote = composerConflicts.get(key);
      if (!remote) return;
      acceptDraft(key, paneId, remote);
      await persistComposer(key);
      invalidate();
    };
    panel.append(keep, use);
    return panel;
  }
  function persistComposer(
    key: string,
    textOnly = false,
    displaced?: PendingText,
  ): Promise<void> {
    dirtyComposers.add(key);
    const pending = saves.get(key);
    if (pending) {
      pending.again = true;
      pending.revision++;
      pending.textOnly &&= textOnly;
      pending.displaced ??= displaced;
      return pending.promise;
    }
    const entry: ComposerSave = {
      rekey(id) {
        key = id;
      },
      displaced,
      again: true,
      revision: 0,
      // A failed attachment write must also be retried on the next keystroke.
      textOnly: textOnly && !failedComposerSaves.has(key),
      promise: Promise.resolve(),
    };
    saves.set(key, entry);
    let attempt = failedComposerSaves.get(key);
    entry.promise = (async () => {
      while (entry.again) {
        const conversation = getState().conversations.find((c) => c.id === key);
        const paneId = conversation?.paneId ?? key;
        const workspace = getState().workspaces.find((w) =>
          w.panes.some((p) => p.id === paneId),
        );
        if (!workspace) throw new Error("Chat closed");
        const host = getState().remoteWorkspace;
        const connection =
          host?.ids.includes(workspace.id) && host.reviewAccess
            ? host.connection
            : undefined;
        if (
          attempt &&
          (attempt.destination !== connection?.destination ||
            attempt.workspace !== workspace.id ||
            attempt.paneId !== paneId)
        )
          throw new Error("The Linux workspace changed.");
        const retryConnection = attempt && connection?.serial;
        attempt = connection && {
          ...connection,
          workspace: workspace.id,
          paneId,
        };
        const onlyText = entry.textOnly;
        entry.again = false;
        entry.textOnly = true;
        const preview = pendingTexts.get(key);
        const following = !composerConflicts.has(key) && preview?.version;
        const restored = composerConflicts.has(key) && remoteSend(key);
        const request = {
          workspace: workspace.id,
          paneId,
          retryConnection,
          text: composerDrafts.get(key) ?? "",
          skills: selectedSkills(key),
          ...(draftProviders.has(paneId)
            ? { provider: draftProviders.get(paneId) }
            : {}),
          expectedVersion: versions.get(key) ?? "",
          saveConflict: composerConflicts.has(key),
          ...(restored &&
            restored.version === versions.get(key) && {
              followingWriter: restored.writer,
            }),
          ...(entry.displaced && {
            parkSubmitted: entry.displaced.text,
            submittedId: entry.displaced.id,
            submittedVersion: entry.displaced.version,
          }),
          ...(following &&
            following === versions.get(key) && {
              following,
              saveConflict: true,
            }),
          writer,
        };
        const images = onlyText
          ? undefined
          : await resolveImages(
              preview && !preview.version
                ? []
                : (attachmentDrafts.get(key) ?? []),
            );
        const writing = invoke<ComposerSaveResult>(
          "conversation.composer",
          {
            ...request,
            ...(images && { images }),
          },
          { reportError: false },
        );
        const confirmation =
          onlyText && conversation && !request.saveConflict
            ? new Promise<ComposerSaveResult>((confirm) => {
                entry.awaitingCommit = {
                  text: request.text,
                  previousVersion: request.expectedVersion,
                  confirm,
                };
              })
            : undefined;
        const result = confirmation
          ? await Promise.race([writing, confirmation])
          : await writing;
        delete entry.awaitingCommit;
        if (result.conflict && result.draft) {
          // A lost reply can leave our own last write on disk. A retry can
          // build on that version, but must still compare against later edits.
          if (
            failedComposerSaves.has(key) &&
            result.draft.writer === writer &&
            result.draft.version &&
            !result.draft.localDraft &&
            result.draft.clearedFromVersion === undefined
          ) {
            versions.set(key, result.draft.version);
          } else {
            composerConflicts.set(key, result.draft);
            invalidate();
          }
          entry.again = true;
          entry.textOnly = false;
          continue;
        }
        if (request.parkSubmitted !== undefined) delete entry.displaced;
        // Saving a second draft does not advance the submitted version.
        // Its late reply must not roll back an already observed receipt.
        if (!result.conflictSaved && !composerConflicts.has(key))
          versions.set(key, result.version ?? "");
        if (!entry.again) {
          dirtyComposers.delete(key);
          if (failedComposerSaves.delete(key)) invalidate();
        }
      }
    })()
      .catch(() => {
        failedComposerSaves.set(key, attempt);
        invalidate();
      })
      .finally(() => {
        saves.delete(key);
        releaseClosedDraft(key);
      });
    return entry.promise;
  }

  const draftProviders = new Map<string, ProviderId>();
  interface LoadedDraftOptions {
    location: string;
    selection: string;
    options: ProviderOptions;
    preview?: {
      authorityId: string;
      invalidated?: boolean;
      closeMenu?: () => void;
    };
  }
  const cachedDraftOptions = new Map<
    string,
    Map<"codex" | "claude", LoadedDraftOptions>
  >();
  interface DraftModelState {
    location: string;
    target: {
      workspace: string;
      paneId: string;
      expectedProvider: "codex" | "claude";
    };
    attempted?: string;
    read?: Promise<ProviderOptions>;
    loaded?: LoadedDraftOptions;
    loading?: { trigger: HTMLButtonElement; canceled: boolean };
    saving?: Promise<boolean>;
    failedProbe?: string;
    error?: string;
  }
  const draftModels = new Map<string, DraftModelState>();
  function rememberDraftOptions(
    state: DraftModelState,
    selection: string,
    options: ProviderOptions,
  ) {
    const { paneId, expectedProvider } = state.target;
    if (draftModels.get(paneId) !== state) return;
    const loaded = { location: state.location, selection, options };
    state.loaded = loaded;
    state.failedProbe = undefined;
    state.error = options.warning;
    const choices = cachedDraftOptions.get(paneId) ?? new Map();
    choices.set(expectedProvider, loaded);
    cachedDraftOptions.set(paneId, choices);
  }
  const isDraftAuthorityChange = (cause: unknown) =>
    cause instanceof Error &&
    (cause.message.endsWith(codexDraftAuthorityChanged) ||
      cause.message.endsWith(claudeDraftAuthorityChanged));
  function discardDraftOptions(state: DraftModelState) {
    const loaded = state.loaded;
    if (!loaded) return false;
    state.loaded = undefined;
    const { paneId, expectedProvider } = state.target;
    const cached = cachedDraftOptions.get(paneId);
    if (cached?.get(expectedProvider) === loaded)
      cached.delete(expectedProvider);
    if (loaded.preview) {
      loaded.preview.invalidated = true;
      loaded.preview.closeMenu?.();
    }
    return true;
  }
  function draftChoiceFailure(
    state: DraftModelState,
    selection: string,
    cause: unknown,
  ) {
    const authorityChanged = isDraftAuthorityChange(cause);
    if (
      authorityChanged &&
      (state.target.expectedProvider === "codex" || state.loaded?.preview)
    )
      discardDraftOptions(state);
    if (state.loaded?.selection === selection && !authorityChanged) return;
    state.failedProbe = selection;
    state.error = authorityChanged
      ? state.target.expectedProvider === "claude"
        ? claudeDraftAuthorityChanged
        : codexDraftAuthorityChanged
      : `Could not load ${providerLabel(state.target.expectedProvider)} choices. Reopen the menu to retry.`;
  }
  function draftProviderSelection(
    draft: ComposerDraft | undefined,
    provider: "codex" | "claude",
  ) {
    return (draft?.provider ?? "codex") === provider
      ? draft?.initialSelection
      : draft?.inactiveSelections?.[provider];
  }
  const draftSelectionKey = (selection?: ProviderOptions["current"]) =>
    JSON.stringify([
      selection?.model,
      selection?.reasoning,
      selection?.claudeGateway,
    ]);
  function readDraftOptions(state: DraftModelState, selection: string) {
    const target = state.target;
    const canRead = () =>
      draftModels.get(target.paneId) === state &&
      !pendingStarts.has(target.paneId);
    const sameDraft = () => {
      const { workspaces, remoteWorkspace } = getState();
      const workspace = workspaces.find(({ id }) => id === target.workspace);
      const draft = workspace?.chatDrafts?.[target.paneId];
      return (
        !!workspace &&
        canRead() &&
        !remoteWorkspace?.ids.includes(target.workspace) &&
        (draft?.provider ?? "codex") === target.expectedProvider &&
        draftSelectionKey(draft?.initialSelection) === selection
      );
    };
    state.read ??= Promise.resolve()
      .then(async () => {
        await saves.get(target.paneId)?.promise;
        if (!canRead()) throw new Error("This draft setup changed");
        const preview =
          target.expectedProvider === "claude"
            ? state.loaded?.preview
            : undefined;
        const read = () =>
          invoke<ProviderOptions>(
            "conversation.draft-options",
            {
              ...target,
              ...(preview && { expectedDraftAuthority: preview.authorityId }),
            },
            { reportError: false },
          );
        try {
          return await read();
        } catch (cause) {
          if (
            target.expectedProvider !== "codex" ||
            !isDraftAuthorityChange(cause) ||
            state.saving ||
            !sameDraft()
          )
            throw cause;
          // A fresh read may recover after the account or config settles.
          // Never reuse the old rows or repeat a selection against them.
          if (discardDraftOptions(state)) {
            state.failedProbe = selection;
            invalidate();
          }
          return read();
        }
      })
      .finally(() => {
        state.read = undefined;
      });
    return state.read;
  }
  function draftModelChoices(
    workspace: WorkspaceState,
    pane: PaneState,
    provider: "codex" | "claude",
    codex?: CodexReadiness,
  ) {
    const draft = workspace.chatDrafts?.[pane.id];
    const saved = draftProviderSelection(draft, provider);
    const target = {
      workspace: workspace.id,
      paneId: pane.id,
      expectedProvider: provider,
    };
    const app = getState();
    const remote = app.remoteWorkspace;
    const owner = remote?.ids.includes(workspace.id) ? remote : undefined;
    const location = JSON.stringify([
      workspace.id,
      provider,
      owner ? [owner.alias, owner.connected] : null,
      draft?.cwd ?? workspace.folders[0],
    ]);
    const selection = draftSelectionKey(saved);
    let current = draftModels.get(pane.id);
    if (current?.location !== location) {
      current?.loaded?.preview?.closeMenu?.();
      const loaded = cachedDraftOptions.get(pane.id)?.get(provider);
      const candidate = app.localDraftOptionsSeed;
      const seed =
        !owner &&
        candidate?.provider === provider &&
        candidate?.workspaceId === workspace.id &&
        candidate.paneId === pane.id &&
        (provider === "codex"
          ? !saved?.model && !saved?.reasoning
          : selection === draftSelectionKey(candidate.options.pending))
          ? candidate
          : undefined;
      current = {
        location,
        target,
        loaded:
          loaded?.location === location
            ? loaded
            : seed && {
                location,
                selection,
                options: seed.options,
                preview: { authorityId: seed.authorityId },
              },
      };
      draftModels.set(pane.id, current);
    }
    const state = current;
    const options =
      state.loaded?.selection === selection ? state.loaded.options : undefined;
    if (
      state.attempted !== selection &&
      !state.loading &&
      !state.saving &&
      !state.read &&
      !pendingStarts.has(pane.id) &&
      (!owner || owner.connected)
    ) {
      state.attempted = selection;
      void readDraftOptions(state, selection)
        .then((result) => {
          if (state.attempted === selection && !state.saving)
            rememberDraftOptions(state, selection, result);
        })
        .catch((cause: unknown) => {
          if (
            draftModels.get(pane.id) === state &&
            state.attempted === selection &&
            (!state.saving || isDraftAuthorityChange(cause))
          )
            draftChoiceFailure(state, selection, cause);
        })
        .finally(() => {
          if (draftModels.get(pane.id) === state) invalidate();
        });
    }
    const host = document.createElement("span");
    host.className = "model-choices";
    if (!options && state.failedProbe !== selection) return host;

    for (const option of ["model", "reasoning"] as const) {
      const choices = option === "model" ? options?.models : options?.reasoning;
      if (provider === "claude" && option === "reasoning" && !choices?.length)
        continue;
      const stored = saved?.[option];
      const value = options
        ? provider === "claude"
          ? (options.current[option] ?? options.pending?.[option])
          : (options.pending?.[option] ?? options.current[option])
        : stored;
      const choice =
        choices?.find((entry) => entry.value === value) ??
        (value
          ? {
              value,
              label:
                provider === "claude" && option === "model"
                  ? (claudeModelName(value) ?? value)
                  : value,
            }
          : undefined);
      const caption =
        provider === "claude" && options
          ? option === "model"
            ? "Default model"
            : "Default effort"
          : option === "model"
            ? "Model"
            : "Effort";
      const button = optionButton(
        option,
        `draft:${pane.id}:${provider}:${option}`,
        choice
          ? provider === "claude" && option === "model"
            ? (choice.menuLabel ?? optionLabel(option, choice))
            : optionLabel(option, choice)
          : caption,
      );
      if (value) button.setAttribute("aria-description", button.title);
      button.disabled = pendingStarts.has(pane.id);
      button.setAttribute(
        "aria-busy",
        String(
          (state.loading?.trigger.dataset.focusKey ===
            button.dataset.focusKey &&
            !state.loading?.canceled) ||
            !!state.saving,
        ),
      );
      button.onkeydown = (event) => {
        const loading = draftModels.get(pane.id)?.loading;
        if (
          isPlainEscape(event) &&
          !event.repeat &&
          loading?.trigger === event.currentTarget
        ) {
          loading.canceled = true;
          loading.trigger.setAttribute("aria-busy", "false");
          event.preventDefault();
        }
      };
      button.onclick = async (event) => {
        const trigger = event.currentTarget as HTMLButtonElement;
        const state = draftModels.get(pane.id);
        if (
          !state ||
          state.target.expectedProvider !== provider ||
          state.loading ||
          state.saving ||
          pendingStarts.has(pane.id)
        )
          return;
        const target = state.target;
        const currentDraft = getState().workspaces.find(
          (entry) => entry.id === target.workspace,
        )?.chatDrafts?.[pane.id];
        const selection = draftSelectionKey(
          draftProviderSelection(currentDraft, provider),
        );
        const retained =
          state.loaded?.selection === selection ? state.loaded : undefined;
        const preview = retained?.preview;
        trigger.focus({ preventScroll: true });
        trigger.setAttribute("aria-busy", "true");
        const loading = { trigger, canceled: false };
        state.loading = loading;
        state.error = undefined;
        const active = () =>
          trigger.isConnected &&
          !!trigger.getClientRects().length &&
          draftModels.get(pane.id) === state;
        let opened = false;
        try {
          const knownRevision = retained?.options.claudeCatalogRevision;
          const refreshed =
            provider === "claude" && !preview && knownRevision !== undefined
              ? await invoke<ProviderOptions | null>(
                  "conversation.draft-options",
                  { ...target, claudeCatalogRevision: knownRevision },
                  { reportError: false },
                )
              : null;
          const loaded =
            refreshed ??
            retained?.options ??
            (codex && (await refreshCodex(pane.id, codex)) === false
              ? undefined
              : await readDraftOptions(state, selection));
          if (
            !loaded ||
            !active() ||
            loading.canceled ||
            pendingStarts.has(pane.id) ||
            document.activeElement !== trigger
          )
            return;
          if (!preview) rememberDraftOptions(state, selection, loaded);
          const currentValue = loaded.pending?.[option];
          const available =
            option === "model" ? loaded.models : loaded.reasoning;
          const apply = (value?: string) => {
            trigger.focus({ preventScroll: true });
            if (
              preview?.invalidated ||
              value === currentValue ||
              state.saving ||
              !active()
            )
              return;
            state.error = undefined;
            state.saving = invoke<ProviderOptions>(
              "conversation.draft-option",
              {
                ...target,
                option,
                value,
                ...(preview && { expectedDraftAuthority: preview.authorityId }),
                ...(loaded.claudeCatalogRevision === undefined
                  ? {}
                  : { claudeCatalogRevision: loaded.claudeCatalogRevision }),
              },
              { reportError: false },
            )
              .then((result) => {
                const savedSelection = draftSelectionKey(result.pending);
                state.attempted = savedSelection;
                rememberDraftOptions(state, savedSelection, result);
                return true;
              })
              .catch((error: unknown) => {
                if (isDraftAuthorityChange(error))
                  draftChoiceFailure(state, selection, error);
                else
                  state.error =
                    error instanceof Error ? error.message : String(error);
                return false;
              })
              .finally(() => {
                state.saving = undefined;
                invalidate();
              });
            invalidate();
          };
          if (!available.length && !currentValue && option === "reasoning") {
            state.error = `Choose a ${providerLabel(provider)} model that offers reasoning effort.`;
            return;
          }
          invalidate();
          if (!active()) return;
          const dismiss = menu(trigger, [
            {
              label: "Use provider default",
              selected: currentValue === undefined,
              run: () => apply(),
            },
            ...available.map((entry) => ({
              label: entry.menuLabel ?? optionLabel(option, entry),
              selected: currentValue === entry.value,
              run: () => apply(entry.value),
            })),
          ]);
          if (preview) preview.closeMenu = dismiss;
          opened = true;
        } catch (cause) {
          if (active() && !loading.canceled)
            draftChoiceFailure(state, selection, cause);
        } finally {
          state.loading = undefined;
          trigger.setAttribute("aria-busy", "false");
          if (!opened) invalidate();
        }
      };
      host.append(button);
    }
    return host;
  }
  function appendHostUpdateAction(
    status: ReturnType<typeof notice>,
    alias: string,
    key: string,
    paneId: string,
  ) {
    status.element.dataset.tone = "warning";
    status.message.textContent = hostUpdateRequired;
    const review = linuxHostUpdateButton(
      alias,
      invoke,
      async () => {
        await persistComposer(key);
        if (dirtyComposers.has(key) || composerConflicts.has(key))
          throw new Error(
            "Save the unsent message before restarting the Linux host.",
          );
      },
      () => {
        panes
          .querySelector<HTMLTextAreaElement>(
            `[data-pane-id="${paneId}"] .composer textarea`,
          )
          ?.focus({ preventScroll: true });
      },
    );
    status.element.append(review);
  }

  function renderDraftChat(
    workspace: WorkspaceState,
    pane: PaneState,
    retained: Map<Node, Node>,
  ): HTMLElement {
    const body = document.createElement("div");
    body.className = "pane-body chat-body";
    const transcript = document.createElement("div");
    transcript.className = "transcript";
    body.append(transcript);
    const hostForDraft = () => {
      const host = getState().remoteWorkspace;
      return host?.ids.includes(workspace.id) ? host : undefined;
    };
    const remote = hostForDraft();
    const setup = remote
      ? null
      : integration.offer(draftProviders.get(pane.id) ?? "codex");
    if (setup) transcript.append(setup);
    const composer = document.createElement("div");
    composer.className = "composer";
    const input = textField("textarea");
    input.setAttribute("aria-label", "Message");
    const selected = draftProviders.get(pane.id) ?? "codex";
    const codex =
      !remote && selected === "codex"
        ? currentCodex(
            workspace.id,
            pane.id,
            workspace.chatDrafts?.[pane.id]?.cwd ?? workspace.folders[0],
          )
        : undefined;
    const providerProblem = remote && hostProviderProblem(remote, selected);
    input.placeholder = `Message ${providerLabel(selected)}...`;
    input.value = composerDrafts.get(pane.id) ?? "";
    input.oninput = () => {
      const current = getState().workspaces.find((w) => w.id === workspace.id);
      editedPanes.set(pane.id, {
        cwd: current?.chatDrafts?.[pane.id]?.cwd ?? current?.folders[0],
        workspace: workspace.id,
        destination: hostForDraft()?.connection?.destination,
        provider: draftProviders.get(pane.id) ?? "codex",
      });
      composerDrafts.set(pane.id, input.value);
      persistComposer(pane.id, true);
    };
    input.disabled = pendingStarts.has(pane.id);
    const feedback = notice("", sendErrors.has(pane.id) ? "error" : "info");
    feedback.element.classList.add("conversation-status");
    feedback.message.textContent =
      sendErrors.get(pane.id) ??
      (selected === "kimi"
        ? "Choose Codex or Claude Code to send this draft."
        : undefined) ??
      providerProblem ??
      draftModels.get(pane.id)?.error ??
      (pendingStarts.has(pane.id)
        ? `Starting ${providerLabel(selected)}...`
        : "");
    if (codex?.available === false)
      appendCodexRecheck(feedback, pane.id, codex);
    if (remote && needsLinuxHostUpdate(remote))
      appendHostUpdateAction(feedback, remote.alias, pane.id, pane.id);
    feedback.element.hidden = !feedback.message.textContent;
    body.append(feedback.element);
    const send = async () => {
      if (needsLinuxHostUpdate(hostForDraft())) return;
      if (loadingImages.get(pane.id) === "decoding") {
        setStatus("Wait for the image to finish loading");
        return;
      }
      const text = input.value;
      const images = attachmentDrafts.get(pane.id) ?? [];
      const choiceSave = draftModels.get(pane.id)?.saving;
      if (choiceSave && !(await choiceSave)) return;
      if (text !== input.value || (!text.trim() && !images.length)) return;
      if (!(await prepareSend(pane.id, workspace.id, pane.id))) return;
      const currentProvider = draftProviders.get(pane.id) ?? "codex";
      const owner = hostForDraft();
      if (!owner && currentProvider === "codex") {
        const local = currentCodex(
          workspace.id,
          pane.id,
          workspace.chatDrafts?.[pane.id]?.cwd ?? workspace.folders[0],
        );
        if (
          (await refreshCodex(pane.id, local)) === false ||
          (draftProviders.get(pane.id) ?? "codex") !== currentProvider ||
          !input.isConnected
        )
          return;
      }
      const unavailable =
        currentProvider === "kimi"
          ? kimiChatPaused
          : owner && hostProviderProblem(owner, currentProvider);
      if (unavailable) {
        setStatus(unavailable);
        return;
      }
      const latest = attachmentDrafts.get(pane.id) ?? [];
      if (
        text !== input.value ||
        images.length !== latest.length ||
        images.some((image, i) => image !== latest[i]) ||
        pendingStarts.has(pane.id)
      )
        return;
      editedPanes.delete(pane.id);
      pendingStarts.add(pane.id);
      sendErrors.delete(pane.id);
      input.disabled = true;
      invalidate();
      try {
        const submittedImages = await resolveImages(images);
        const result = await invoke<{ id: string; paneId: string }>(
          "conversation.start",
          {
            workspace: workspace.id,
            paneId: pane.id,
            provider: currentProvider,
          },
          { reportError: false },
        );
        composerDrafts.set(result.id, text);
        attachmentDrafts.set(result.id, submittedImages);
        skillDrafts.set(result.id, selectedSkills(pane.id));
        await sendMessage(result.id, {
          workspace: workspace.id,
          paneId: result.paneId,
          provider: currentProvider,
          version: versions.get(pane.id),
        });
        composerDrafts.delete(pane.id);
        attachmentDrafts.delete(pane.id);
        skillDrafts.delete(pane.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        sendErrors.set(
          pane.id,
          message.endsWith(gatewayChoiceChanged)
            ? gatewayChoiceChanged
            : `Could not start ${providerLabel(draftProviders.get(pane.id) ?? "codex")}: ${message}`,
        );
      } finally {
        pendingStarts.delete(pane.id);
        invalidate();
      }
    };
    input.addEventListener("cod:send-message", () => void send());
    composer.oncontextmenu = (e) => {
      if (e.target === input) return;
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, [
        {
          label: "Send message",
          command: "chat.send",
          surface: "composer",
          disabled: needsLinuxHostUpdate(hostForDraft()),
          run: () => void send(),
        },
      ]);
    };
    const actions = document.createElement("div");
    actions.className = "composer-actions";
    const provider = choiceTrigger(providerLabel(selected));
    provider.dataset.focusKey = `provider:${pane.id}`;
    provider.setAttribute("aria-label", "Provider");
    provider.disabled =
      (remote && !remote.connected) ||
      pendingStarts.has(pane.id) ||
      !!draftModels.get(pane.id)?.saving;
    provider.onclick = async () => {
      const owner = hostForDraft();
      const local = owner
        ? undefined
        : currentCodex(
            workspace.id,
            pane.id,
            workspace.chatDrafts?.[pane.id]?.cwd ?? workspace.folders[0],
          );
      if (local) await refreshCodex(pane.id, local);
      if (!provider.isConnected) return;
      menu(
        provider,
        providerIds.map((id) => {
          const unavailable =
            id === "kimi"
              ? kimiChatPaused
              : owner
                ? hostProviderProblem(owner, id)
                : id === "codex" && local?.available === false
                  ? missingCodex
                  : undefined;
          return {
            label: providerLabels[id],
            ...(unavailable && { disabled: true, title: unavailable }),
            selected: id === (draftProviders.get(pane.id) ?? "codex"),
            run: () => {
              if (id !== (draftProviders.get(pane.id) ?? "codex"))
                draftModels.delete(pane.id);
              draftProviders.set(pane.id, id);
              void persistComposer(pane.id);
              setChoiceTriggerCaption(provider, providerLabels[id]);
              input.placeholder = `Message ${providerLabels[id]}...`;
              invalidate();
            },
          };
        }),
      );
    };
    actions.append(provider);
    if (
      (selected === "codex" || selected === "claude") &&
      !providerProblem &&
      codex?.available !== false
    )
      actions.append(draftModelChoices(workspace, pane, selected, codex));
    composer.append(input, actions);
    bindImages(composer, input, pane.id, retained);
    const recovery = draftRecovery(pane.id, pane.id, workspace.id);
    if (recovery) body.append(recovery);
    body.append(composer);
    return body;
  }

  const artifactImages = new Map<string, Promise<ChatImage>>();
  function appendChatReferences(
    target: HTMLElement,
    source: string,
    workspace: string,
    messageId: string,
    conversationId: string,
    assistant: boolean,
    savedImages?: import("../messenger").MessengerMessage["images"],
  ): void {
    target.classList.add("markdown-message");
    const imageReferences = new Set<string>();
    if (!savedImages)
      source = source.replace(
        /!\[([^\]]*)\]\(([^)]+)\)/g,
        (_match, label: string, reference: string) => {
          if (!/^[a-z]+:/i.test(reference) || reference.startsWith("file:"))
            imageReferences.add(reference);
          return `[${label || reference}](${reference})`;
        },
      );
    const savedSlots: Array<{ href: string; label: string }> = [];
    const { html, visualizations } = chatMarkdown(
      source,
      assistant,
      savedImages &&
        (({ href, text }) => {
          const index = savedSlots.push({ href, label: text || href }) - 1;
          return `<span data-cod-messenger-image="${index}"></span>`;
        }),
    );
    target.innerHTML = DOMPurify.sanitize(html, {
      FORBID_TAGS: ["img", "iframe", "style", "form", "input", "button"],
      FORBID_ATTR: ["style"],
    });
    for (const slot of target.querySelectorAll<HTMLElement>(
      "[data-cod-messenger-image]",
    )) {
      const saved = savedSlots[Number(slot.dataset.codMessengerImage)];
      slot.removeAttribute("data-cod-messenger-image");
      if (!saved) continue;
      slot.textContent = saved.label;
      const image = savedImages?.find(
        ({ reference }) => reference === saved.href,
      );
      if (!image) continue;
      void invoke<ChatImage>(
        "conversation.messenger-image",
        { id: conversationId, message: messageId, image: image.id },
        { reportError: false },
      ).then(
        (value) => {
          if (slot.isConnected)
            slot.replaceWith(
              imageStrip(
                [{ ...value, name: saved.label }],
                undefined,
                saved.label,
              ),
            );
        },
        () => {
          slot.title = "Image unavailable";
        },
      );
    }
    const ownerWorkspace = () =>
      getState().conversations.find((item) => item.id === conversationId)
        ?.workspaceId ?? workspace;
    for (const slot of target.querySelectorAll<HTMLElement>(
      "[data-cod-visualization]",
    )) {
      const index = Number(slot.dataset.codVisualization);
      const reference = visualizations[index];
      slot.removeAttribute("data-cod-visualization");
      if (!reference) continue;
      if (slot.closest("blockquote, li")) {
        slot.textContent = reference.raw;
        continue;
      }
      const label = reference.title
        ? `Open ${reference.title}`
        : "Open visualization";
      const button = paneButton(label, () =>
        openReference(
          ownerWorkspace(),
          reference.path,
          conversationId,
          "visualization",
        ),
      );
      button.dataset.focusKey = JSON.stringify([
        "visualization",
        messageId,
        index,
      ]);
      slot.replaceChildren(button);
    }
    let occurrence = 0;
    const link = (element: HTMLElement, reference: string) => {
      element.dataset.focusKey = JSON.stringify([
        "reference",
        messageId,
        occurrence++,
        reference,
      ]);
      element.oncontextmenu = (event) => {
        const owner = ownerWorkspace();
        if (
          webLinkMenu(
            { x: event.clientX, y: event.clientY },
            reference,
            owner,
            invoke,
            undefined,
            (url) =>
              void openReference(owner, url, conversationId).catch(
                () => undefined,
              ),
          )
        )
          event.preventDefault();
      };
      element.onclick = (event) => {
        event.preventDefault();
        const owner = ownerWorkspace();
        if (/^https?:\/\//i.test(reference) || !/^[a-z]+:/i.test(reference))
          void openReference(owner, reference, conversationId).catch(
            () => undefined,
          );
      };
    };
    for (const anchor of target.querySelectorAll<HTMLAnchorElement>("a")) {
      const reference = anchor.getAttribute("href") ?? "";
      link(anchor, reference);
      if (imageReferences.has(reference) && !/^file:/i.test(reference)) {
        const key = JSON.stringify([workspace, messageId, reference]);
        let image = artifactImages.get(key);
        if (!image) {
          image = invoke<ChatImage>(
            "file.image",
            { workspace, path: reference },
            { reportError: false },
          );
          artifactImages.set(key, image);
          if (artifactImages.size > 30)
            artifactImages.delete(artifactImages.keys().next().value!);
        }
        void image
          .then((value) => {
            if (anchor.isConnected) anchor.replaceWith(imageStrip([value]));
          })
          .catch(() => {
            anchor.title = "Image unavailable; open file reference";
          });
      }
    }
    for (const code of target.querySelectorAll<HTMLElement>("code")) {
      if (code.closest("pre")) continue;
      const reference = code.textContent ?? "";
      if (
        !reference.includes(visualizationStart) &&
        !/^[a-z]+:/i.test(reference) &&
        /[./\\]/.test(reference)
      ) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "file-reference";
        button.textContent = reference;
        link(button, reference);
        code.replaceWith(button);
      }
    }
  }

  type ChatImage = import("../providers/types").ImageAttachment;
  const attachmentDrafts = new Map<string, ChatImage[]>();
  const composerImageStrips = new Map<string, StoredImageStrip>();
  const imageReads = new WeakMap<ChatImage, Promise<string>>();
  function readAttachment(image: ChatImage): Promise<string> {
    if (!image.read) return Promise.resolve(image.data);
    let pending = imageReads.get(image);
    if (!pending) {
      pending = invoke<string>("conversation.attachment", image.read, {
        reportError: false,
      }).catch((error) => {
        imageReads.delete(image);
        throw error;
      });
      imageReads.set(image, pending);
    }
    return pending;
  }
  function resolveImages(images: readonly ChatImage[]): Promise<ChatImage[]> {
    return Promise.all(
      images.map(async (image) => {
        if (!image.read) return image;
        const { read: _read, ...metadata } = image;
        return { ...metadata, data: await readAttachment(image) };
      }),
    );
  }
  const providerOptions = new Map<
    string,
    import("../providers/types").ProviderOptions
  >();
  const optionsLoading = new Set<string>();
  const pendingOptions = new Map<string, string>();
  let imageStripSequence = 0;
  function imageStrip(
    images: ChatImage[],
    remove?: (index: number) => void,
    captionText?: string,
  ): HTMLElement {
    const strip = document.createElement("div");
    strip.className = remove ? "composer-images" : "message-images";
    strip.dataset.focusKey = `chat-image-strip:${++imageStripSequence}`;
    const imagesForViewer = images.map((image) =>
      chatAttachmentImage(image, readAttachment),
    );
    images.forEach((image, index) => {
      const item = document.createElement("div");
      const img = imagesForViewer[index];
      const preview = document.createElement("button");
      preview.type = "button";
      preview.className = "image-preview";
      preview.setAttribute("aria-label", `View ${img.alt}`);
      preview.onclick = () =>
        showChatImageViewer(imagesForViewer, index, preview);
      const caption = document.createElement("span");
      caption.className = "image-reference";
      caption.textContent =
        captionText ?? `[Image ${image.reference ?? index + 1}]`;
      preview.append(img, caption);
      item.append(preview);
      if (remove) {
        const close = iconButton("close", "Remove image", () => remove(index));
        close.classList.add("compact");
        item.append(close);
      }
      strip.append(item);
    });
    return strip;
  }
  function editText(key: string, text: string) {
    const pending = pendingTexts.get(key);
    if (pending) {
      pending.next = text;
      pending.sendNext = false;
      if (!pending.version) return false;
    }
    composerDrafts.set(key, text);
    return true;
  }
  function bindImages(
    composer: HTMLElement,
    input: HTMLTextAreaElement,
    key: string,
    retained: Map<Node, Node>,
  ): void {
    const images = attachmentDrafts.get(key) ?? [];
    if (images.length) {
      let strip = composerImageStrips.get(key);
      if (
        !strip ||
        strip.images.length !== images.length ||
        images.some((image, index) => strip?.images[index] !== image)
      ) {
        // Keep the visible draft's original bytes available for conflict recovery.
        for (const image of images)
          if (image.read) void readAttachment(image).catch(() => {});
        const shown = [...images];
        strip = {
          images: shown,
          element: imageStrip(shown, (index) => {
            const current = attachmentDrafts.get(key);
            const view = views.get("chat:" + key) ?? views.get("draft:" + key);
            const field =
              view?.querySelector<HTMLTextAreaElement>(".composer textarea");
            if (!field || current?.[index] !== shown[index]) return;
            const marker = `[Image ${current[index].reference ?? index + 1}]`;
            const position = field.value.indexOf(marker);
            if (position >= 0)
              field.setRangeText(
                "",
                position,
                position + marker.length,
                "preserve",
              );
            current.splice(index, 1);
            if (editText(key, field.value)) void persistComposer(key);
            invalidate();
          }),
        };
        composerImageStrips.set(key, strip);
      }
      composer.prepend(retainImageStrip(strip.element, retained));
    } else composerImageStrips.delete(key);
    const add = async (files: File[]) => {
      if (loadingImages.has(key)) {
        setStatus("Wait for the image to finish loading");
        return;
      }
      loadingImages.set(key, "decoding");
      let unfinishedMarker: string | undefined;
      try {
        const images = attachmentDrafts.get(key) ?? [];
        attachmentDrafts.set(key, images);
        for (const file of files) {
          if (
            !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(
              file.type,
            )
          )
            continue;
          if (
            images.length >= 8 ||
            images.reduce(
              (total, image) =>
                total +
                Math.ceil(
                  ((image.read?.encodedLength ?? image.data.length) * 3) / 4,
                ),
              0,
            ) +
              file.size >
              20 * 1024 * 1024
          ) {
            setStatus("Use at most 8 images, up to 20 MB total");
            break;
          }
          const reference =
            Math.max(
              0,
              ...images.map((image, index) => image.reference ?? index + 1),
              ...[...input.value.matchAll(/\[Image (\d+)\]/g)].map((match) =>
                Number(match[1]),
              ),
            ) + 1;
          const marker = `[Image ${reference}]`;
          unfinishedMarker = marker;
          input.setRangeText(
            marker,
            input.selectionStart,
            input.selectionEnd,
            "end",
          );
          editText(key, input.value);
          const data = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1]);
            reader.onerror = reject;
            reader.readAsDataURL(file);
          });
          images.push({
            reference,
            mimeType: file.type as ChatImage["mimeType"],
            data,
            name: file.name,
          });
          unfinishedMarker = undefined;
        }
        attachmentDrafts.set(key, images);
        // A state snapshot can render the decoded image before this save replies.
        loadingImages.set(key, "saving");
        if (editText(key, input.value)) await persistComposer(key);
      } catch (error) {
        if (unfinishedMarker) {
          input.value = input.value.replace(unfinishedMarker, "");
        }
        if (editText(key, input.value)) await persistComposer(key);
        invalidate();
        setStatus(`Could not attach image: ${String(error)}`);
      } finally {
        loadingImages.delete(key);
        invalidate();
        releaseClosedDraft(key);
      }
    };
    input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.some((f) => f.type.startsWith("image/"))) {
        e.preventDefault();
        void add(files);
      }
    });
    composer.ondragover = (e) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    composer.ondrop = (e) => {
      e.preventDefault();
      void add([...(e.dataTransfer?.files ?? [])]);
    };
  }
  function modelChoices(
    conversation: import("../types").ConversationState,
  ): HTMLElement {
    const host = document.createElement("span");
    host.className = "model-choices";
    host.dataset.conversationId = conversation.id;
    const options = providerOptions.get(conversation.id);
    if (
      !options &&
      !optionsLoading.has(conversation.id) &&
      conversation.status === "ready" &&
      !conversation.handoffTerminalId
    ) {
      optionsLoading.add(conversation.id);
      void invoke<import("../providers/types").ProviderOptions>(
        "conversation.options",
        { id: conversation.id },
        { reportError: false },
      )
        .then((result) => {
          providerOptions.set(conversation.id, result);
          for (const current of panes.querySelectorAll<HTMLElement>(
            `.model-choices[data-conversation-id="${conversation.id}"]`,
          )) {
            if (result.warning && result.warning !== gatewayChoiceChanged)
              showActionError(
                new Error(result.warning),
                current.closest(".chat-body") ?? current,
              );
            reconcileView(
              current,
              modelChoices(
                getState().conversations.find(
                  (c) => c.id === conversation.id,
                ) ?? conversation,
              ),
            );
          }
          if (result.warning === gatewayChoiceChanged) invalidate();
        })
        .catch(() => undefined)
        .finally(() => {
          optionsLoading.delete(conversation.id);
        });
    }
    if (options)
      for (const [option, choices] of [
        ["model", options.models],
        ["reasoning", options.reasoning],
      ] as const) {
        if (!choices.length) continue;
        const choiceLabel = (choice: NativeChoice) =>
          optionLabel(option, choice);
        const optionKey = `${conversation.id}:${option}`;
        const value =
          pendingOptions.get(optionKey) ??
          options.pending?.[option] ??
          options.current[option] ??
          choices[0].value;
        const button = optionButton(
          option,
          optionKey,
          choiceLabel(
            choices.find((choice) => choice.value === value) ??
              (conversation.provider === "claude" && options.current[option]
                ? {
                    value,
                    label:
                      option === "model"
                        ? (claudeModelName(value) ?? value)
                        : value,
                  }
                : choices[0]),
          ),
        );
        button.disabled = conversation.status !== "ready";
        button.setAttribute("aria-busy", String(pendingOptions.has(optionKey)));
        button.onclick = () => {
          if (pendingOptions.has(optionKey)) return;
          const remote = getState().remoteWorkspace?.ids.includes(
            conversation.workspaceId,
          );
          if (!remote && conversation.provider === "codex") {
            const local = currentCodex(
              conversation.workspaceId,
              conversation.paneId,
              conversation.cwd,
            );
            if (local.available === false) return;
          }
          const latest = providerOptions.get(conversation.id);
          if (
            !latest ||
            getState().conversations.find((c) => c.id === conversation.id)
              ?.status !== "ready"
          )
            return;
          const currentValue =
            latest.pending?.[option] ?? latest.current[option];
          const currentChoices =
            option === "model" ? latest.models : latest.reasoning;
          const needsGatewayChoice = latest.warning === gatewayChoiceChanged;
          menu(
            button,
            currentChoices.map((choice) => ({
              label: choice.menuLabel ?? choiceLabel(choice),
              selected: !needsGatewayChoice && choice.value === currentValue,
              run: () => {
                button.focus({ preventScroll: true });
                if (
                  (!needsGatewayChoice && choice.value === currentValue) ||
                  pendingOptions.has(optionKey)
                )
                  return;
                pendingOptions.set(optionKey, choice.value);
                setChoiceTriggerCaption(button, choiceLabel(choice));
                button.setAttribute("aria-busy", "true");
                void invoke<import("../providers/types").ProviderOptions>(
                  "conversation.option",
                  { id: conversation.id, option, value: choice.value },
                  { reportError: false },
                )
                  .then((result) => {
                    providerOptions.set(conversation.id, result);
                    if (
                      !result.warning &&
                      (needsGatewayChoice ||
                        sendErrors.get(conversation.id) ===
                          gatewayChoiceChanged)
                    ) {
                      sendErrors.delete(conversation.id);
                      invalidate();
                    }
                  })
                  .catch((error) =>
                    showActionError(
                      error,
                      button.closest(".chat-body") ?? host,
                    ),
                  )
                  .finally(() => {
                    pendingOptions.delete(optionKey);
                    const current =
                      button.closest<HTMLElement>(".model-choices");
                    if (current)
                      reconcileView(
                        current,
                        modelChoices(
                          getState().conversations.find(
                            (c) => c.id === conversation.id,
                          ) ?? conversation,
                        ),
                      );
                  });
              },
            })),
          );
        };
        host.append(button);
      }
    return host;
  }

  const { renderQuestion, renderMessengerQuestion } = createAsyncQuestions(
    invoke,
    invalidate,
    whenRendered,
  );
  const historyCounts = new Map<string, number>();
  type HistoryRequest = { loading: true } | { error: string };
  const historyRequests = new Map<string, HistoryRequest>();
  const earlierThreshold = 100;
  function presentsPendingPost(message: QueuedMessage): boolean {
    return (
      !!message.post &&
      (message.presentPost === undefined
        ? window.cod.messengerPostsFixture
        : message.presentPost || message.status === "uncertain")
    );
  }
  function messengerOutputTurns(conversation: ConversationState): Set<string> {
    const turns = new Set(
      (conversation.turns ?? [])
        .filter(({ messengerOutput }) => messengerOutput)
        .map(({ id }) => id),
    );
    // Claude can accept a follow-up as a separate native response after the
    // earlier turn ends. Its posted final has the turn identity even when that
    // response started without the Messenger output marker.
    if (conversation.provider === "claude")
      for (const {
        final,
        nativeId,
        turnId,
      } of conversation.messengerMessages ?? [])
        if (final && nativeId === conversation.nativeId && turnId)
          turns.add(turnId);
    return turns;
  }
  function draftCleared(conversation: ConversationState, pending: PendingText) {
    const current = getState().workspaces.find(
      (w) => w.id === conversation.workspaceId,
    )?.chatDrafts?.[conversation.paneId];
    return (
      !!pending.version &&
      current?.clearedFromVersion === pending.version &&
      current.writer === writer
    );
  }
  function visibleMessagesFor(conversation: ConversationState) {
    const explicit = messengerOutputTurns(conversation);
    const callbacks = new Set(
      (conversation.turns ?? [])
        .filter(({ agentCallback }) => agentCallback)
        .map(({ id }) => id),
    );
    const nativeMessages = conversation.messages.filter((message) => {
      if (message.role !== "assistant") return true;
      if (
        !message.text.trim() &&
        !message.images?.length &&
        !message.questions?.length
      )
        return false;
      const turnId = message.turnId ?? "";
      return (
        message.interactive ||
        message.questions?.length ||
        (!explicit.has(turnId) &&
          (!callbacks.has(turnId) || message.delivery === "async"))
      );
    });
    const pendingPosts = (conversation.queuedMessages ?? []).filter(
      presentsPendingPost,
    );
    const messages = pendingPosts.length
      ? nativeMessages.slice()
      : nativeMessages;
    if (pendingPosts.length) {
      const admitted = new Set(messages.map(({ post }) => post?.id));
      for (const { post, text, images, steering } of pendingPosts)
        if (post && !admitted.has(post.id))
          messages.push({
            id: post.id,
            role: "user",
            text,
            images,
            post,
            order: post.order,
            turnId: steering?.localTurnId,
          });
    }
    const pending = pendingTexts.get(conversation.id);
    const previews = admittedTexts.get(conversation.id) ?? [];
    for (const row of pending ? [...previews, pending] : previews) {
      if (!draftCleared(conversation, row))
        messages.push({
          id: row.id,
          role: "user",
          text: row.text,
          order: Number.MAX_SAFE_INTEGER,
        });
    }
    const messenger = conversation.messengerMessages;
    if (!messenger?.length) return messages;
    const answerPrompts = new Set(messenger.map(messengerSavedAnswerPrompt));
    return messages.filter(
      (message) => message.role !== "user" || !answerPrompts.has(message.text),
    );
  }
  function projectedTools(conversation: ConversationState) {
    if (conversation.provider !== "kimi") return { work: [], transcript: [] };
    const { tools } = conversation;
    const work = canStopResponse(conversation)
      ? currentKimiCalls(conversation, tools)
      : [];
    if (!work.length) return { work, transcript: tools };
    const workIds = new Set(work.map(({ id }) => id));
    return { work, transcript: tools.filter(({ id }) => !workIds.has(id)) };
  }
  function timelineSize(conversation: ConversationState) {
    return (
      visibleMessagesFor(conversation).length +
      projectedTools(conversation).transcript.length +
      (conversation.messengerMessages?.length ?? 0)
    );
  }
  function timelineFor(
    conversation: ConversationState,
    tools: ReturnType<typeof projectedTools>["transcript"],
  ) {
    const messenger = conversation.messengerMessages ?? [];
    const toolOrder = messenger.length
      ? new Map(
          conversation.tools.map((tool) => [
            tool.id.split("/").at(-1),
            tool.order,
          ]),
        )
      : undefined;
    return [
      ...visibleMessagesFor(conversation).map((message) => ({
        type: "message" as const,
        order: message.order,
        message,
      })),
      ...tools.map((tool) => ({
        type: "tool" as const,
        order: tool.order,
        tool,
      })),
      ...messenger.map((message) => ({
        type: "messenger" as const,
        order: toolOrder?.get(message.callId) ?? message.order,
        message,
      })),
    ].sort((a, b) => a.order - b.order);
  }
  function timelineEntryId(entry: ReturnType<typeof timelineFor>[number]) {
    const id = entry.type === "tool" ? entry.tool.id : entry.message.id;
    return `${entry.type}:${id}`;
  }
  function recentCount(entries: ReturnType<typeof timelineFor>): number {
    let characters = 0,
      count = 0;
    for (let index = entries.length - 1; index >= 0 && count < 60; index--) {
      const entry = entries[index];
      const size = entry.type === "tool" ? 0 : entry.message.text.length;
      if (count && characters + size > 256 * 1024) break;
      characters += size;
      count++;
    }
    return count;
  }

  function renderHistoryUpdate(id: string) {
    const transcript = views
      .get("chat:" + id)
      ?.querySelector<HTMLElement>(".transcript");
    if (!transcript?.isConnected) return;
    const { top: viewportTop, bottom: viewportBottom } =
      transcript.getBoundingClientRect();
    const anchorRow = [...transcript.children].find((row) => {
      if (!row.matches(".chat-message,.tool-activity,.turn-activity"))
        return false;
      const { top, bottom, height } = row.getBoundingClientRect();
      return height > 0 && bottom > viewportTop && top < viewportBottom;
    });
    const anchor = anchorRow?.querySelector(".message-text") ?? anchorRow;
    const offset = anchor?.getBoundingClientRect().top ?? 0;
    const top = transcript.scrollTop;
    const height = transcript.scrollHeight;
    const active = document.activeElement;
    const retryFocused =
      active?.hasAttribute("data-history-navigation") &&
      transcript.parentElement?.contains(active);
    invalidate();
    if (!transcript.isConnected) return;
    transcript.scrollTop = anchor?.isConnected
      ? transcript.scrollTop + anchor.getBoundingClientRect().top - offset
      : top + transcript.scrollHeight - height;
    transcript.dispatchEvent(new Event("cod:transcript-scroll-restored"));
    if (retryFocused && document.activeElement === document.body)
      transcript.focus({ preventScroll: true });
  }

  function loadEarlier(id: string, retry = false): boolean {
    const current = getState().conversations.find((item) => item.id === id);
    const request = historyRequests.get(id);
    if (!current || (request && "loading" in request)) return false;
    const timeline = timelineFor(current, projectedTools(current).transcript);
    const visible = historyCounts.get(id) ?? 0;
    if (visible < timeline.length) {
      const prefix = timeline.slice(0, timeline.length - visible);
      historyCounts.set(id, visible + recentCount(prefix));
      if (retry) historyRequests.delete(id);
      renderHistoryUpdate(id);
      return true;
    }
    const cursor = current.historyPartial && codexItemsCursor(current.metadata);
    if (!cursor || (request && !retry)) return false;
    const pending = { loading: true } as const;
    historyRequests.set(id, pending);
    renderHistoryUpdate(id);
    void (async () => {
      try {
        const { added } = await invoke<{ added: number }>(
          "conversation.earlier-history",
          { id },
          { reportError: false },
        );
        if (historyRequests.get(id) !== pending) return;
        const advanced = () => {
          const latest = getState().conversations.find(
            (item) => item.id === id,
          );
          return !latest || codexItemsCursor(latest.metadata) !== cursor
            ? true
            : undefined;
        };
        // On a remote host the state frame can follow the command response.
        // Advance the window when the earlier rows are available to render.
        if (
          added > 0 &&
          !advanced() &&
          !(await whenRendered(advanced, AbortSignal.timeout(5000)))
        )
          throw new Error("The host has not sent the updated history yet.");
        if (historyRequests.get(id) !== pending) return;
        // The provider saves the page even when this pane is offscreen. Reveal
        // the saved rows on the next upward scroll if the reader switched away.
        if (views.get("chat:" + id)?.isConnected) {
          const latest = getState().conversations.find(
            (item) => item.id === id,
          );
          if (latest) {
            const updated = timelineFor(
              latest,
              projectedTools(latest).transcript,
            );
            const first = timeline[0] && timelineEntryId(timeline[0]);
            const previousStart = first
              ? updated.findIndex((entry) => timelineEntryId(entry) === first)
              : updated.length;
            // Native pages count tool rows too, including routine calls hidden
            // from the transcript. Reserve space only for visible earlier rows.
            const revealed = Math.min(
              added,
              previousStart < 0
                ? Math.max(0, updated.length - timeline.length)
                : previousStart,
            );
            historyCounts.set(
              id,
              Math.max(historyCounts.get(id) ?? 0, visible + revealed),
            );
          }
        }
        historyRequests.delete(id);
      } catch (error) {
        if (historyRequests.get(id) !== pending) return;
        historyRequests.set(id, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      renderHistoryUpdate(id);
    })();
    return true;
  }

  function bindHistoryNavigation(transcript: HTMLElement, id: string) {
    let lastTop = 0;
    transcript.addEventListener("cod:transcript-scroll-restored", () => {
      lastTop = transcript.scrollTop;
    });
    transcript.onscroll = () => {
      positionReplyHistory(transcript);
      const top = transcript.scrollTop;
      const upward = top < lastTop;
      lastTop = top;
      if (upward && top < earlierThreshold) loadEarlier(id);
    };
    transcript.addEventListener(
      "wheel",
      (event) => {
        // At the top (or with a viewport taller than the page), upward input
        // has no scroll event to observe.
        if (
          event.deltaY < 0 &&
          !event.ctrlKey &&
          !event.shiftKey &&
          transcript.scrollTop <= 0 &&
          loadEarlier(id)
        )
          event.preventDefault();
      },
      { passive: false },
    );
    transcript.onkeydown = (event) => {
      if (
        event.defaultPrevented ||
        event.target !== transcript ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing ||
        (event.shiftKey && event.key !== " ")
      )
        return;
      if (event.key === "Home") {
        event.preventDefault();
        transcript.scrollTop = 0;
        lastTop = transcript.scrollTop;
        loadEarlier(id);
        return;
      }
      const upward =
        ["ArrowUp", "PageUp"].includes(event.key) ||
        (event.key === " " && event.shiftKey);
      if (upward && transcript.scrollTop <= 0 && loadEarlier(id))
        event.preventDefault();
    };
    transcript.addEventListener("cod:show-complete-history", () => {
      const current = getState().conversations.find((item) => item.id === id);
      if (!current) return;
      const count = timelineSize(current);
      if ((historyCounts.get(id) ?? 0) >= count) return;
      historyCounts.set(id, count);
      invalidate();
    });
  }

  type MessageContent = {
    source: string;
    label: string | undefined;
    messengerImagesAvailable?: boolean;
    imageGallery?: ChatImageGallery;
  };
  let imageGallerySequence = 0;
  type StoredImageStrip = { element: HTMLElement; images: ChatImage[] };
  function retainImageStrip(element: HTMLElement, retained: Map<Node, Node>) {
    if (!element.isConnected) return element;
    const placement = element.cloneNode(false);
    retained.set(placement, element);
    return placement;
  }

  const renderedMessages = new WeakMap<
    HTMLElement,
    {
      workspace: string;
      contents: ReadonlyMap<string, MessageContent>;
      imageStrips: ReadonlyMap<string, StoredImageStrip>;
    }
  >();

  type ActivityKind = BackgroundActivity["kind"] | "calls" | "reply";
  let expandedActivity:
    | {
        conversationId: string;
        kind: ActivityKind;
        replyId?: string;
        openShellOutputs?: Set<string>;
      }
    | undefined;
  const activityEvents = new AbortController();
  dismissOnOutsideClick(
    () => expandedActivity,
    ({ conversationId }) => {
      const trigger = views
        .get("chat:" + conversationId)
        ?.querySelector(
          ':is(.composer-background-trigger, .chat-work-calls-trigger)[aria-expanded="true"][aria-controls]',
        );
      const controls = trigger?.getAttribute("aria-controls");
      return [trigger, controls ? document.getElementById(controls) : null];
    },
    () => {
      expandedActivity = undefined;
      invalidate();
    },
    activityEvents.signal,
  );

  window.addEventListener(
    "resize",
    () => {
      if (expandedActivity?.kind !== "reply") return;
      const transcript = views
        .get("chat:" + expandedActivity.conversationId)
        ?.querySelector<HTMLElement>(".transcript");
      if (transcript) positionReplyHistory(transcript);
    },
    { signal: activityEvents.signal },
  );

  function positionReplyHistory(transcript: HTMLElement) {
    const list = transcript.querySelector<HTMLElement>(".reply-command-list");
    const trigger = list?.previousElementSibling;
    const reply = trigger?.closest(".chat-message");
    if (!list || !trigger || !reply) return;
    const bounds = transcript.getBoundingClientRect();
    const anchor = trigger.getBoundingClientRect();
    const bottom = bounds.top + transcript.clientHeight;
    list.style.visibility =
      anchor.bottom <= bounds.top || anchor.top >= bottom ? "hidden" : "";
    const edge = bounds.left + transcript.clientWidth;
    const width = Math.min(320, Math.max(0, transcript.clientWidth - 16));
    list.style.width = `${width}px`;
    list.style.left = `${Math.max(bounds.left + 4, Math.min(anchor.left, edge - width - 4))}px`;
    const above = anchor.top - bounds.top - 4;
    const belowTop = reply.getBoundingClientRect().bottom + 4;
    const below = bottom - belowTop;
    const preferredHeight = Math.min(
      list.scrollHeight + 2,
      240,
      innerHeight * 0.35,
    );
    const placeAbove =
      above >= preferredHeight || (below < preferredHeight && above > below);
    list.style.maxHeight = `${Math.max(0, Math.min(preferredHeight, placeAbove ? above : below))}px`;
    list.style.top = `${placeAbove ? anchor.top - list.offsetHeight - 4 : belowTop}px`;
  }

  async function stopResponse(id: string) {
    if (
      canStopResponse(getState().conversations.find((item) => item.id === id))
    )
      await invoke("conversation.interrupt", { id });
  }

  function postRecoveryButton(
    label: string,
    key: string,
    action: () => Promise<unknown>,
  ) {
    let focusPane: HTMLElement | null = null;
    const button = paneButton(label, async () => {
      const pane = focusPane;
      try {
        await action();
      } finally {
        if (pane)
          requestAnimationFrame(() => {
            if (
              !pane.isConnected ||
              pane.dataset.active !== "true" ||
              document.activeElement !== document.body
            )
              return;
            const next = pane.querySelector<HTMLButtonElement>(
              `[data-focus-key="${CSS.escape(key)}"]`,
            );
            (
              next ??
              pane.querySelector<HTMLTextAreaElement>(".composer textarea")
            )?.focus({
              preventScroll: true,
            });
          });
      }
    });
    button.dataset.focusKey = key;
    button.setAttribute("data-post-recovery-action", "");
    button.addEventListener(
      "click",
      () => {
        // The shared action button disables itself and blurs before awaiting work.
        focusPane =
          document.activeElement === button
            ? button.closest<HTMLElement>("[data-pane-id]")
            : null;
      },
      { capture: true },
    );
    return button;
  }

  function renderConversation(
    conversation: import("../types").ConversationState,
    previous?: HTMLElement,
  ) {
    const old = previous && renderedMessages.get(previous);
    const oldText = new Map<string, HTMLElement>();
    if (previous && old?.workspace === conversation.workspaceId)
      for (const text of previous.querySelectorAll<HTMLElement>(
        ".chat-message > .message-text, .chat-user-bubble > .message-text",
      )) {
        const id =
          text.closest<HTMLElement>(".chat-message")?.dataset.messageId;
        if (id) oldText.set(id, text);
      }
    const contents = new Map<string, MessageContent>();
    const retained = new Map<Node, Node>();
    const imageStrips = new Map<string, StoredImageStrip>();
    function appendStoredImages(
      row: HTMLElement,
      key: string,
      images?: ChatImage[],
    ) {
      if (!images?.length) return;
      const prior =
        old?.workspace === conversation.workspaceId
          ? old.imageStrips.get(key)
          : undefined;
      const strip =
        prior &&
        images.length === prior.images.length &&
        images.every(
          ({ read }, index) =>
            read && read.token === prior.images[index].read?.token,
        )
          ? prior
          : { element: imageStrip(images), images };
      imageStrips.set(key, strip);
      row.append(retainImageStrip(strip.element, retained));
    }
    const body = document.createElement("div");
    body.className = "pane-body chat-body";
    const transcript = document.createElement("div");
    transcript.className = "transcript";
    transcript.setAttribute("role", "region");
    transcript.setAttribute("aria-label", "Conversation transcript");
    transcript.tabIndex = 0;
    const responding = canStopResponse(conversation);
    const activeTurnId = responding
      ? conversation.turns?.at(-1)?.id
      : undefined;
    const tools = projectedTools(conversation);
    const historyByTurn = turnWorkHistory(conversation);
    const workTurn = conversation.turns?.at(-1);
    const selection =
      expandedActivity?.conversationId === conversation.id
        ? expandedActivity
        : undefined;
    const chooseActivity = (kind?: ActivityKind, replyId?: string) => {
      expandedActivity = kind
        ? {
            conversationId: conversation.id,
            kind,
            replyId,
            openShellOutputs: kind === "command" ? new Set() : undefined,
          }
        : undefined;
      invalidate();
    };
    const timeline = timelineFor(conversation, tools.transcript);
    const lastNativeReply = new Map<string, string>();
    for (const entry of timeline) {
      if (entry.type !== "message") continue;
      const { id, role, phase, turnId, interactive } = entry.message;
      if (
        turnId &&
        role === "assistant" &&
        !interactive &&
        (conversation.provider === "claude" ||
          phase == null ||
          phase === "final")
      )
        lastNativeReply.set(turnId, id);
    }
    const postRows = new Map<string, HTMLElement>();
    const count = Math.max(
      historyCounts.get(conversation.id) ?? 0,
      recentCount(timeline),
    );
    historyCounts.set(conversation.id, count);
    const start = Math.max(0, timeline.length - count);
    const questions = conversation.messages.some(
      (message) => message.questions?.length,
    )
      ? questionHistory(conversation)
      : undefined;
    const hosting = getState().remoteWorkspace;
    const questionUnavailable = hosting?.ids.includes(conversation.workspaceId)
      ? !hosting.connected
        ? "Reconnect to answer this question."
        : !hosting.reviewAccess
          ? "Pair this desktop to answer this question."
          : undefined
      : undefined;
    const canAnswer =
      conversation.provider === "codex" &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      !questionUnavailable;
    bindHistoryNavigation(transcript, conversation.id);
    const request = historyRequests.get(conversation.id);
    const unavailable =
      conversation.historyPartial && !codexItemsCursor(conversation.metadata);
    const needsFeedback =
      request &&
      ("loading" in request ||
        start > 0 ||
        (conversation.historyPartial && !unavailable));
    if (request && !needsFeedback) historyRequests.delete(conversation.id);
    if (conversation.historyPartial || needsFeedback) {
      const feedback = document.createElement("div");
      feedback.className = "history-feedback";
      feedback.dataset.historyNavigation = "true";
      if (needsFeedback || unavailable) {
        const text = document.createElement("span");
        if (!needsFeedback || "loading" in request) {
          text.setAttribute("role", "status");
          text.textContent = needsFeedback
            ? "Loading earlier messages…"
            : "Earlier messages are unavailable.";
        } else {
          text.setAttribute("role", "alert");
          text.textContent = `Couldn’t load earlier messages. ${request.error}`;
          text.title = text.textContent;
          const retry = uiButton("Retry");
          retry.setAttribute("aria-label", "Retry earlier messages");
          retry.dataset.historyNavigation = "true";
          retry.dataset.focusKey = "earlier-history-retry";
          retry.onclick = () => loadEarlier(conversation.id, true);
          feedback.append(retry);
        }
        feedback.prepend(text);
      }
      body.append(feedback);
    }
    let previousDay: string | undefined;
    let previousClock:
      { minute: number; author: ConversationMessage["role"] } | undefined;
    const today = new Date();
    const dayFormats = new Map<string, Intl.DateTimeFormat>();
    let clockFormat: Intl.DateTimeFormat | undefined;
    const messageTime = (
      postedAt: string | undefined,
      key: string,
      author: ConversationMessage["role"],
    ) => {
      const date = postedAt ? new Date(postedAt) : undefined;
      if (!date || !postedAt || !Number.isFinite(date.getTime())) {
        previousClock = undefined;
        return;
      }
      const day = date.toDateString();
      if (day !== previousDay) {
        const otherYear = date.getFullYear() !== today.getFullYear();
        const otherMonth = otherYear || date.getMonth() !== today.getMonth();
        const precision = otherYear ? "year" : otherMonth ? "month" : "day";
        let dayFormat = dayFormats.get(precision);
        if (!dayFormat) {
          dayFormat = new Intl.DateTimeFormat(undefined, {
            weekday: "long",
            day: "numeric",
            month: otherMonth ? "long" : undefined,
            year: otherYear ? "numeric" : undefined,
          });
          dayFormats.set(precision, dayFormat);
        }
        const divider = document.createElement("div");
        divider.className = "chat-day-divider";
        divider.dataset.focusKey = `chat-day:${key}`;
        divider.textContent = dayFormat.format(date);
        divider.setAttribute("role", "separator");
        divider.setAttribute("aria-label", divider.textContent);
        transcript.append(divider);
        previousDay = day;
      }
      const minute = Math.floor(date.getTime() / 60_000);
      clockFormat ??= new Intl.DateTimeFormat(undefined, {
        hourCycle: hourCycle(),
        hour: "2-digit",
        minute: "2-digit",
      });
      const time = document.createElement("time");
      time.dateTime = postedAt;
      time.hidden =
        previousClock?.minute === minute && previousClock.author === author;
      time.textContent = clockFormat.format(date);
      previousClock = { minute, author };
      return time;
    };
    const assistantRole = (
      time: HTMLTimeElement | undefined,
      messageId: string,
      turnId?: string,
    ) => {
      const role = document.createElement("div");
      role.className = "message-role";
      const author = providerLabel(conversation.provider);
      const settledTurnId =
        turnId &&
        (!responding || turnId !== activeTurnId || workTurn?.finishedAt)
          ? turnId
          : undefined;
      const history = historyByTurn.get(settledTurnId ?? "") ?? [];
      if (!history.length) {
        if (time) {
          role.append(author);
          if (!time.hidden) role.append(" · ");
          role.append(time);
        }
        return time ? role : undefined;
      }
      const id = `reply-commands-${conversation.id}-${messageId}`;
      const expanded =
        selection?.kind === "reply" && selection.replyId === messageId;
      const trigger = activityTrigger("", id, expanded, () =>
        trigger.getAttribute("aria-expanded") === "true"
          ? chooseActivity()
          : chooseActivity("reply", messageId),
      );
      trigger.classList.add("reply-command-trigger");
      trigger.dataset.focusKey = `reply-commands:${messageId}`;
      const label = time ? `${author} · ${time.textContent}` : author;
      trigger.setAttribute("aria-label", `${label} command history`);
      trigger.append(author);
      if (time) {
        if (!time.hidden) trigger.append(" · ");
        trigger.append(time);
      }
      role.append(trigger);
      if (expanded) {
        const list = commandHistoryList(id, `Commands for ${label}`, history);
        list.classList.add("reply-command-list");
        role.append(list);
      }
      return role;
    };
    for (const entry of timeline.slice(start)) {
      if (entry.type === "messenger") {
        const { message } = entry;
        const question = message.question || message.questions;
        const row = document.createElement("div");
        row.className = "chat-message assistant";
        row.dataset.messageId = message.id;
        if (message.turnId) row.dataset.turnId = message.turnId;
        if (question && !message.answer) row.dataset.actionRequired = "true";
        const header = assistantRole(
          messageTime(message.postedAt, `messenger:${message.id}`, "assistant"),
          message.id,
          message.final && !question ? message.turnId : undefined,
        );
        if (header) row.append(header);
        if (message.text) {
          const text = document.createElement("div");
          text.className = "message-text";
          const existing = oldText.get(message.id);
          const messengerImagesAvailable = message.images?.length
            ? !questionUnavailable
            : undefined;
          const previousContent = old?.contents.get(message.id);
          contents.set(message.id, {
            source: message.text,
            label: undefined,
            messengerImagesAvailable,
          });
          if (
            existing &&
            previousContent?.source === message.text &&
            previousContent.messengerImagesAvailable ===
              messengerImagesAvailable
          ) {
            text.textContent = existing.textContent;
            retained.set(text, existing);
          } else {
            // The async image lookup owns the freshly rendered slots.
            if (existing) retained.set(text, text);
            appendChatReferences(
              text,
              message.text,
              conversation.workspaceId,
              message.id,
              conversation.id,
              true,
              messengerImagesAvailable === false ? [] : message.images,
            );
          }
          row.append(text);
        }
        if (question) {
          const enabled =
            !conversation.handoffTerminalId &&
            !conversation.transfer &&
            !questionUnavailable;
          row.append(
            renderMessengerQuestion(
              conversation.id,
              message,
              enabled,
              enabled &&
                !["starting", "working", "waiting"].includes(
                  conversation.status,
                ) &&
                !conversation.queuedMessages?.length,
              questionUnavailable,
              codexMessengerQuestionEnded(conversation, message),
            ),
          );
        }
        transcript.append(row);
      } else if (entry.type === "message") {
        if (
          entry.message.role === "system" &&
          conversation.error &&
          entry.message.text.includes(conversation.error)
        )
          continue;
        const row = document.createElement("div");
        row.className = `chat-message ${entry.message.role}`;
        const post =
          entry.message.role === "user" ? entry.message.post : undefined;
        const messageId = post?.id ?? entry.message.id;
        const time = messageTime(
          entry.message.role === "system"
            ? undefined
            : (post?.postedAt ?? entry.message.postedAt),
          `message:${messageId}`,
          entry.message.role,
        );
        row.dataset.messageId = messageId;
        if (entry.message.turnId) row.dataset.turnId = entry.message.turnId;
        if (entry.message.interactive) row.dataset.actionRequired = "true";
        const role = document.createElement("div");
        role.className = "message-role";
        role.textContent =
          entry.message.role === "assistant"
            ? providerLabel(conversation.provider)
            : entry.message.role;
        const text = document.createElement("div");
        text.className = "message-text";
        const source = questionTranscriptText(entry.message);
        const answers =
          entry.message.role === "user" && conversation.provider === "codex"
            ? questionAnswers(source)
            : [];
        const structured = answers.length
          ? undefined
          : structuredMessage(source, getState());
        const prior = old?.contents.get(messageId);
        const existing = oldText.get(messageId);
        const images = entry.message.images;
        const imageGallery =
          entry.message.role === "user" && images?.length
            ? prior?.imageGallery?.matches(images)
              ? prior.imageGallery
              : new ChatImageGallery(
                  images,
                  `chat-images:${++imageGallerySequence}`,
                  readAttachment,
                )
            : undefined;
        contents.set(messageId, {
          source,
          label: structured?.label,
          imageGallery,
        });
        if (imageGallery) text.dataset.focusKey = imageGallery.key + ":caption";
        if (
          existing &&
          prior?.source === source &&
          prior.label === structured?.label &&
          prior.imageGallery === imageGallery
        ) {
          // Grouping inspects whether an assistant row contains visible text.
          // Keep that result available without recreating its Markdown DOM.
          text.textContent = existing.textContent;
          retained.set(text, existing);
        } else if (structured) {
          const details = document.createElement("details");
          details.className = "structured-message";
          const label = document.createElement("summary");
          label.textContent = structured.label;
          details.append(label, structuredPayload(structured));
          text.append(details);
        } else if (answers.length) {
          for (const answer of answers) {
            const prompt = document.createElement("blockquote");
            prompt.textContent = answer.question;
            const reply = document.createElement("p");
            reply.textContent = answer.answer;
            text.append(prompt, reply);
          }
        } else {
          appendChatReferences(
            text,
            source,
            conversation.workspaceId,
            messageId,
            conversation.id,
            entry.message.role === "assistant",
          );
          imageGallery?.linkReferences(text);
        }
        if (entry.message.role === "system") row.append(role);
        if (entry.message.role === "assistant") {
          const { id, turnId } = entry.message;
          const header = assistantRole(
            time,
            id,
            turnId && lastNativeReply.get(turnId) === id ? turnId : undefined,
          );
          if (header) row.append(header);
        }
        let content = row;
        if (entry.message.role === "user") {
          if (time) {
            time.className = "chat-post-time";
            row.append(time);
          }
          content = document.createElement("div");
          content.className = "chat-user-bubble";
          row.append(content);
          if (post) postRows.set(post.id, content);
        }
        if (imageGallery) {
          const gallery = imageGallery.element;
          const previousGallery =
            prior?.imageGallery === imageGallery && gallery.isConnected;
          const placement = previousGallery
            ? gallery.cloneNode(false)
            : gallery;
          if (previousGallery) retained.set(placement, gallery);
          content.append(placement);
        }
        content.append(text);
        if (pendingTexts.get(conversation.id)?.id === messageId) {
          const status = document.createElement("div");
          status.className = "chat-send-status";
          status.setAttribute("role", "status");
          status.textContent = "Sending…";
          content.after(status);
        }
        for (const question of entry.message.questions ?? []) {
          const status = questions?.wasAnswered(question)
            ? "Answered"
            : conversation.reservedQuestionAnswers?.includes(question.id)
              ? "Answer delivery unconfirmed"
              : entry.message.order < (questions?.latestPrompt ?? -1)
                ? "Question closed"
                : "";
          content.append(
            renderQuestion(
              conversation.id,
              question,
              status,
              canAnswer,
              questionUnavailable,
            ),
          );
        }
        if (!imageGallery)
          appendStoredImages(content, `message:${messageId}`, images);
        transcript.append(row);
      } else {
        const tool = document.createElement("details");
        tool.className = "tool-activity";
        tool.dataset.toolId = entry.tool.id;
        if (entry.tool.turnId) tool.dataset.turnId = entry.tool.turnId;
        const label = document.createElement("summary");
        const info = entry.tool.details as Record<string, unknown> | null;
        tool.dataset.toolPhase = entry.tool.phase;
        const failed = toolFailed(info);
        label.textContent =
          compactToolCaption(info) + (failed ? " · failed" : "");
        if (failed && activeTurnId && entry.tool.turnId === activeTurnId)
          tool.dataset.liveToolFailure = "true";
        label.title = toolCaption(info);
        const actionable = kimiToolRequestsAnswer(info);
        if (actionable) {
          tool.dataset.actionRequired = "true";
        }
        const expansionKey = `${conversation.id}:${entry.tool.id}`;
        tool.open = actionable || expandedTools.has(expansionKey);
        tool.append(label);
        if (tool.open) {
          const details = document.createElement("pre");
          details.textContent =
            JSON.stringify(entry.tool.details, null, 2) ??
            String(entry.tool.details);
          tool.append(details);
        }
        tool.ontoggle = (event) => {
          const current = event.currentTarget as HTMLDetailsElement;
          if (!current.isConnected || actionable) return;
          if (current.open === expandedTools.has(expansionKey)) return;
          if (current.open) {
            expandedTools.add(expansionKey);
          } else {
            expandedTools.delete(expansionKey);
          }
          invalidate();
        };
        transcript.append(tool);
      }
    }
    if (conversation.provider === "kimi") groupTurnActivity(transcript);
    const remoteHost = getState().remoteWorkspace;
    const remote = remoteHost?.ids.includes(conversation.workspaceId);
    const codex =
      !remote &&
      !responding &&
      !conversation.transfer &&
      !conversation.handoffTerminalId &&
      conversation.provider === "codex"
        ? currentCodex(
            conversation.workspaceId,
            conversation.paneId,
            conversation.cwd,
          )
        : undefined;
    const needsCodexSetup =
      !remote &&
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      conversation.provider === "codex" &&
      conversation.messengerToolStatus === "setup-required";
    const setup =
      remote || needsCodexSetup
        ? null
        : integration.offer(conversation.provider);
    if (setup && !conversation.messages.length && !conversation.error)
      transcript.append(setup);
    body.append(transcript);
    const privateActions =
      !remote || (remoteHost?.connected && remoteHost.reviewAccess);
    for (const permission of conversation.pendingPermissions) {
      const card = document.createElement("div");
      card.className = "permission-card";
      card.dataset.focusKey = `permission-card:${permission.id}`;
      const title = document.createElement("div");
      title.className = "permission-title";
      title.textContent = "Approval requested";
      card.append(title);
      card.append(permissionContent(permission.details));
      if (!privateActions) {
        const note = document.createElement("p");
        note.textContent = remoteHost?.connected
          ? "Pair this desktop to respond to the approval."
          : "Reconnect to respond to the approval.";
        card.append(note);
      }
      for (const option of privateActions ? permission.options : []) {
        const permissionButton = paneButton(option.label, () =>
          invoke("conversation.permission", {
            id: conversation.id,
            requestId: permission.id,
            optionId: option.id,
          }),
        );
        permissionButton.dataset.focusKey = JSON.stringify([
          "permission",
          permission.id,
          option.id,
        ]);
        card.append(permissionButton);
      }
      body.append(card);
    }
    const feedback = notice(
      "",
      sendErrors.has(conversation.id) || conversation.error ? "error" : "info",
    );
    feedback.element.classList.add("conversation-status");
    const currentStatus = feedback.message;
    currentStatus.setAttribute("aria-label", "Conversation status");
    currentStatus.textContent =
      sendErrors.get(conversation.id) ??
      (providerOptions.get(conversation.id)?.warning === gatewayChoiceChanged
        ? gatewayChoiceChanged
        : undefined) ??
      (remote && remoteHost
        ? hostProviderProblem(remoteHost, conversation.provider)
        : undefined) ??
      (conversation.provider === "kimi" && !conversation.handoffTerminalId
        ? `${kimiChatPaused} ${remote ? "Use Kimi on the Linux host to continue." : "Use Continue in CLI to send a message."}`
        : undefined) ??
      (conversation.error
        ? `Provider failed${remote ? ` on "${remoteHost?.alias}"` : ""}: ${conversation.error}`
        : conversation.status === "starting"
          ? `Starting ${providerLabel(conversation.provider)}...`
          : needsCodexSetup
            ? "Codex messaging setup needs review."
            : conversation.messengerToolStatus === "unavailable"
              ? "Cod messaging is unavailable."
              : "");
    if (conversation.handoffTerminalId)
      currentStatus.textContent =
        "Open in the CLI terminal. Exit the CLI before returning to chat.";
    if (conversation.transfer)
      currentStatus.textContent = `Move to ${conversation.transfer.host} pending. Retry from Move to workspace.`;
    const unconfirmed = remoteSend(conversation.id);
    if (unconfirmed && !pendingSends.has(conversation.id)) {
      currentStatus.textContent = unconfirmedRemoteSend;
      feedback.element.dataset.tone = "warning";
      feedback.element.append(
        paneButton("Discard unconfirmed draft", async () => {
          confirmAction(
            "Discard the unconfirmed draft?",
            "Already accepted messages remain in the Linux chat.",
            "Discard draft",
            () => settleRemoteSend(conversation.id, unconfirmed, true),
            "Discard unconfirmed draft",
          );
        }),
      );
    }
    if (codex?.available === false && !unconfirmed) {
      appendCodexRecheck(feedback, conversation.paneId, codex);
    } else if (needsCodexSetup && !unconfirmed) {
      feedback.element.dataset.tone = "warning";
      const review = paneButton("Review integration", async () =>
        integration.open("codex"),
      );
      review.dataset.focusKey = "conversation-review-integration";
      feedback.element.append(review);
    }
    if (
      remote &&
      remoteHost &&
      needsLinuxHostUpdate(remoteHost) &&
      !unconfirmed &&
      !conversation.transfer &&
      !conversation.handoffTerminalId
    )
      appendHostUpdateAction(
        feedback,
        remoteHost.alias,
        conversation.id,
        conversation.paneId,
      );
    body.append(feedback.element);

    const queueMessages = conversation.queuedMessages ?? [];
    const claudeQueue = conversation.provider === "claude";
    const managedHistory = conversation.turns?.some(
      ({ messengerOutput }) => messengerOutput,
    );
    const inlineRecovery = (message: QueuedMessage) =>
      !message.pageId &&
      message.presentPost !== undefined &&
      presentsPendingPost(message) &&
      (managedHistory ||
        (conversation.provider === "codex" && !message.steering));
    const waiting = queueMessages.filter(
      (m) =>
        !(m.presentPost === false && m.status === "sending") &&
        (isCodexPost(conversation, m) ||
          !presentsPendingPost(m) ||
          (m.presentPost !== undefined &&
            (m.status === "uncertain" ||
              conversation.queuePaused ||
              (inlineRecovery(m) && m.editing)))) &&
        (claudeQueue ||
          isCodexPost(conversation, m) ||
          m.status !== "sending" ||
          m.steering),
    );
    if (waiting.length) {
      const queue = document.createElement("section");
      queue.className = "message-queue";
      const legacyWaiting = waiting.filter(
        (message) => !inlineRecovery(message),
      );
      const hasQueue = legacyWaiting.some((message) => !message.steering);
      queue.setAttribute(
        "aria-label",
        hasQueue ? "Queued messages" : "Pending follow-ups",
      );
      if (hasQueue) {
        const heading = document.createElement("div");
        heading.className = "queue-heading";
        heading.textContent = conversation.queuePaused
          ? "Queue paused"
          : claudeQueue &&
              legacyWaiting.some((message) => message.status === "queued")
            ? conversation.pendingPermissions.length
              ? "Queued · Waiting for approval"
              : conversation.status === "working"
                ? "Queued · Waiting for the current response"
                : "Queued"
            : "Queued";
        queue.append(heading);
      }
      const resumeCandidates =
        legacyWaiting.length === waiting.length ? waiting : queueMessages;
      if (
        conversation.queuePaused &&
        !hasOnlyCodexPosts(conversation) &&
        resumeCandidates.every((m) => m.status === "queued")
      ) {
        const resumeSending = () =>
          invoke("conversation.queue-resume", { id: conversation.id });
        const resume = legacyWaiting.length
          ? paneButton("Continue queue", resumeSending)
          : postRecoveryButton("Resume sending", "resume-posts", resumeSending);
        resume.classList.add("quiet");
        if (legacyWaiting.length) queue.append(resume);
        else {
          if (!currentStatus.textContent)
            currentStatus.textContent = "Sending paused";
          feedback.element.append(resume);
        }
      }
      for (const message of waiting) {
        const inline = inlineRecovery(message);
        const post = inline ? postRows.get(message.id) : undefined;
        const target = post ?? (inline ? currentStatus : queue);
        const row = document.createElement("div");
        row.className = inline
          ? "queued-message chat-post-recovery"
          : "queued-message";
        row.dataset.focusKey = `queued:${message.id}`;
        if (message.pageId) {
          row.textContent =
            structuredMessage(message.text, getState())?.label ??
            "Page response";
          target.append(row);
          continue;
        }
        const delivery = queuedDelivery(
          conversation,
          message,
          !!privateActions,
        );
        const { action } = delivery;
        const operation = { id: conversation.id, messageId: message.id };
        if (delivery.recoverPost && post) {
          const status = document.createElement("span");
          status.setAttribute("role", "status");
          status.textContent = delivery.paused ? "Paused" : "Not sent";
          const actions = actionRow();
          if (action)
            actions.append(
              postRecoveryButton("Retry", `retry-post:${message.id}`, () =>
                invoke(action, operation),
              ),
            );
          const cancel = postRecoveryButton(
            "Cancel",
            `remove-post:${message.id}`,
            () => invoke("conversation.queue-remove", operation),
          );
          cancel.classList.add("quiet");
          actions.append(cancel);
          row.className = "chat-post-footer";
          row.append(status, actions);
          post.parentElement!.after(row);
          continue;
        }
        if (delivery.showPostStatus) {
          const status = document.createElement("div");
          status.setAttribute("role", "status");
          status.textContent =
            message.status === "uncertain"
              ? delivery.absent
                ? "Waiting to send"
                : "Delivery unconfirmed"
              : message.status === "sending"
                ? "Sending…"
                : "Waiting to send";
          if (post) {
            status.className = "chat-send-status";
            post.after(status);
          } else {
            row.append(status);
            target.append(row);
          }
          continue;
        }
        if (message.steering || message.status === "sending") {
          if (!presentsPendingPost(message)) {
            const preview = document.createElement("div");
            preview.className = "queued-message-text";
            const answers = questionAnswers(message.text);
            preview.textContent = answers.length
              ? answers.map(({ answer }) => answer).join("\n")
              : message.text || "Image attachment";
            row.append(preview);
            appendStoredImages(row, `queue:${message.id}`, message.images);
          }
          const status = document.createElement("div");
          status.setAttribute("role", "status");
          status.textContent = !message.steering
            ? "Sending to Claude Code…"
            : message.status === "uncertain"
              ? claudeQueue
                ? "Delivery hasn’t been confirmed. Your message is saved."
                : "Follow-up delivery uncertain"
              : claudeQueue
                ? "Claude Code will read this when its current tools finish or its next response starts"
                : "Waiting for the current turn to take this follow-up";
          if (post && !message.steering) {
            status.className = "chat-send-status";
            post.after(status);
            continue;
          }
          row.append(status);
          if (action) {
            const check = postRecoveryButton(
              "Check delivery",
              `check-post:${message.id}`,
              () => invoke(action, operation),
            );
            row.append(actionRow(check));
          }
          target.append(row);
          continue;
        }
        if (delivery.submitted) {
          if (!presentsPendingPost(message)) {
            const preview = document.createElement("div");
            preview.className = "queued-message-text";
            preview.textContent = message.text || "Image attachment";
            row.append(preview);
            appendStoredImages(row, `queue:${message.id}`, message.images);
          }
          const status = document.createElement("div");
          status.setAttribute("role", "status");
          status.textContent = delivery.absent
            ? "Not sent"
            : "Delivery hasn’t been confirmed";
          const actions = actionRow();
          if (action)
            actions.append(
              postRecoveryButton(
                delivery.absent ? "Retry" : "Check again",
                `check-post:${message.id}`,
                () => invoke(action, operation),
              ),
            );
          if (delivery.absent) {
            const discard = postRecoveryButton(
              "Discard",
              `discard-post:${message.id}`,
              () =>
                invoke("conversation.queue-remove", {
                  id: conversation.id,
                  messageId: message.id,
                }),
            );
            discard.classList.add("quiet");
            actions.append(discard);
          }
          row.append(status);
          if (actions.childElementCount) row.append(actions);
          target.append(row);
          continue;
        }
        if (message.editing && !queueEdits.has(message.id))
          queueEdits.set(message.id, message.text);
        const editLabel = inline ? "Edit message" : "Edit queued message";
        if (queueEdits.has(message.id)) {
          const field = textField("textarea");
          field.setAttribute("aria-label", editLabel);
          field.value = queueEdits.get(message.id)!;
          field.oninput = () => queueEdits.set(message.id, field.value);
          const save = paneButton("Save", async () => {
            await invoke("conversation.queue-edit", {
              id: conversation.id,
              messageId: message.id,
              text: queueEdits.get(message.id),
            });
            queueEdits.delete(message.id);
            invalidate();
          });
          let cancelOrigin: EventTarget | null = null;
          const cancel = paneButton("Cancel", async () => {
            const origin = cancelOrigin ?? document.activeElement;
            cancelOrigin = null;
            const inEditedRow = (element: EventTarget | null) =>
              element instanceof Element &&
              element.closest<HTMLElement>(".queued-message")?.dataset
                .focusKey === row.dataset.focusKey;
            const focusedRow = inEditedRow(origin);
            const pane =
              inline && origin instanceof HTMLElement
                ? origin.closest<HTMLElement>("[data-pane-id]")
                : undefined;
            await invoke("conversation.queue-edit", {
              id: conversation.id,
              messageId: message.id,
            });
            queueEdits.delete(message.id);
            const returnFocus =
              focusedRow &&
              (inEditedRow(document.activeElement) ||
                document.activeElement === document.body);
            invalidate();
            if (!returnFocus) return;
            const selector = `[data-focus-key="queued:${message.id}"] button[aria-label="${editLabel}"]`;
            if (inline) {
              if (pane?.isConnected && pane.dataset.active === "true")
                pane
                  .querySelector<HTMLButtonElement>(selector)
                  ?.focus({ preventScroll: true });
              return;
            }
            requestAnimationFrame(() => {
              if (
                document.hasFocus() &&
                document.activeElement === document.body
              )
                panes.querySelector<HTMLButtonElement>(selector)?.focus();
            });
          });
          if (inline)
            cancel.addEventListener(
              "click",
              () => {
                cancelOrigin ??= document.activeElement;
              },
              { capture: true },
            );
          cancel.dataset.focusKey = `queue-edit-cancel:${message.id}`;
          cancel.classList.add("quiet");
          const cancelOnEscape = (event: KeyboardEvent) => {
            if (!isPlainEscape(event)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.repeat) return;
            cancelOrigin = event.currentTarget;
            cancel.click();
            cancelOrigin = null;
          };
          field.onkeydown = cancelOnEscape;
          save.onkeydown = cancelOnEscape;
          cancel.onkeydown = cancelOnEscape;
          row.append(field, actionRow(cancel, save));
        } else {
          if (!presentsPendingPost(message)) {
            const preview = document.createElement("div");
            preview.className = "queued-message-text";
            preview.textContent = message.text || "Image attachment";
            row.append(preview);
            appendStoredImages(row, `queue:${message.id}`, message.images);
          }
          if (isCodexPost(conversation, message) && conversation.queueStopped) {
            const status = document.createElement("div");
            status.setAttribute("role", "status");
            status.textContent = "Paused";
            row.append(status);
          }
          const actions = actionRow();
          if (message.status === "queued") {
            const edit = paneButton("Edit", async () => {
              await invoke("conversation.queue-edit", {
                id: conversation.id,
                messageId: message.id,
                editing: true,
              });
              queueEdits.set(message.id, message.text);
              invalidate();
              requestAnimationFrame(() => {
                const field = panes.querySelector<HTMLTextAreaElement>(
                  `[data-focus-key="queued:${message.id}"] textarea`,
                );
                field?.focus();
              });
            });
            edit.classList.add("quiet");
            edit.setAttribute("aria-label", editLabel);
            actions.append(edit);
          } else {
            const warning = document.createElement("span");
            warning.textContent =
              "Delivery uncertain. Check the conversation before resending.";
            row.append(warning);
          }
          const removeLabel =
            message.status === "uncertain" ? "Dismiss" : "Cancel";
          const removeMessage = () =>
            invoke("conversation.queue-remove", {
              id: conversation.id,
              messageId: message.id,
            });
          const remove = inline
            ? postRecoveryButton(
                removeLabel,
                `remove-post:${message.id}`,
                removeMessage,
              )
            : paneButton(removeLabel, removeMessage);
          remove.classList.add("quiet");
          remove.setAttribute(
            "aria-label",
            inline
              ? message.status === "uncertain"
                ? "Dismiss delivery warning"
                : "Cancel message"
              : "Cancel queued message",
          );
          actions.append(remove);
          row.append(actions);
        }
        target.append(row);
      }
      if (legacyWaiting.length) body.append(queue);
    }
    feedback.element.hidden = !currentStatus.textContent;

    const composer = document.createElement("div");
    composer.className = "composer";
    const input = textField("textarea");
    input.setAttribute("aria-label", "Message");
    input.placeholder = `Message ${providerLabel(conversation.provider)}...`;
    input.readOnly = !!conversation.transfer;
    const pendingText = pendingTexts.get(conversation.id);
    input.value =
      (pendingText && !pendingText.version
        ? pendingText.next
        : composerDrafts.get(conversation.id)) ?? "";
    input.addEventListener("input", () => {
      if (editText(conversation.id, input.value))
        persistComposer(conversation.id, true);
    });
    const actions = document.createElement("div");
    actions.className = "composer-actions";
    const provider = document.createElement("span");
    provider.textContent = providerLabel(conversation.provider);
    actions.append(provider);
    if (
      !conversation.handoffTerminalId &&
      !conversation.transfer &&
      (!codex || (codex.available !== undefined && codex.available !== false))
    )
      actions.append(modelChoices(conversation));
    const end = document.createElement("span");
    end.className = "composer-end";
    const activityKind = selection?.kind;
    const activity = backgroundActivity(
      conversation.id,
      conversation.backgroundActivities,
      activityKind === "calls" || activityKind === "reply"
        ? undefined
        : activityKind,
      chooseActivity,
      selection?.openShellOutputs,
    );
    if (responding) {
      const stop = iconButton("stop", "Stop", () => {
        void stopResponse(conversation.id).catch(() => undefined);
      });
      stop.classList.add("embedded");
      stop.dataset.focusKey = "conversation-stop";
      stop.title = shortcutTitle("chat.stop");
      end.append(stop);
    }
    if (end.childElementCount) actions.append(end);
    composer.oncontextmenu = (e) => {
      if (e.target === input) return;
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, [
        {
          label: "Send message",
          command: "chat.send",
          surface: "composer",
          disabled: !!remote && needsLinuxHostUpdate(remoteHost),
          run: () => void sendMessage(conversation.id),
        },
        {
          label: "Session info...",
          run: () =>
            showProviderCommands({ id: conversation.id, invoke }, "status"),
        },
        {
          label: "Session commands...",
          run: () => showProviderCommands({ id: conversation.id, invoke }),
        },
      ]);
    };
    composer.append(input, actions);
    bindImages(composer, input, conversation.id, retained);
    const recovery = draftRecovery(
      conversation.id,
      conversation.paneId,
      conversation.workspaceId,
    );
    if (recovery) body.append(recovery);
    if (responding || activity) {
      const workRow = document.createElement("div");
      workRow.className = "chat-work-row";
      if (responding)
        workRow.append(
          turnWorkStatus(
            conversation,
            tools.work,
            activityKind === "calls",
            (open) => {
              chooseActivity(open ? "calls" : undefined);
            },
            conversation.provider === "kimi"
              ? undefined
              : activityKind === "calls"
                ? currentWorkHistory(
                    conversation,
                    historyByTurn.get(workTurn?.id ?? "") ?? [],
                  )
                : [],
          ),
        );
      if (activity) workRow.append(activity);
      body.append(workRow);
    }
    body.append(composer);
    return { body, contents, retained, imageStrips };
  }

  type RemoteSend = { writer: string; version: string; fingerprint: string };
  const remoteSends = new Map<string, RemoteSend | null>();
  const checkingRemoteSends = new Set<string>();
  function remoteSend(id: string): RemoteSend | null {
    if (!remoteSends.has(id))
      remoteSends.set(
        id,
        readPreference<RemoteSend | null>(`remote-send.${id}`, null),
      );
    return remoteSends.get(id) ?? null;
  }
  function rememberRemoteSend(id: string, pending: RemoteSend | null): void {
    remoteSends.set(id, pending);
    writePreference(`remote-send.${id}`, pending);
  }
  async function messageFingerprint(
    text: string,
    images: readonly ChatImage[],
    skills: ReturnType<typeof selectedSkills>,
  ): Promise<string> {
    const content = JSON.stringify({
      text,
      images: images.map(({ data, mimeType, reference }) => ({
        data,
        mimeType,
        reference,
      })),
      skills,
    });
    const hash = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(content),
    );
    return Array.from(new Uint8Array(hash), (value) =>
      value.toString(16).padStart(2, "0"),
    ).join("");
  }
  async function settleRemoteSend(
    id: string,
    pending: RemoteSend,
    discard: boolean,
    receipt?: ComposerDraft,
  ): Promise<void> {
    if (checkingRemoteSends.has(id)) return;
    checkingRemoteSends.add(id);
    try {
      const text = composerDrafts.get(id) ?? "";
      const images = attachmentDrafts.get(id) ?? [];
      const skills = selectedSkills(id);
      const fingerprint = await messageFingerprint(
        text,
        await resolveImages(images),
        skills,
      );
      if (remoteSend(id) !== pending) return;
      if (
        // An offline edit can recreate the submitted text exactly.
        !dirtyComposers.has(id) &&
        // A nonempty clear is the next saved draft, even for identical text.
        !receipt?.text &&
        !receipt?.images?.length &&
        !receipt?.skills?.length &&
        fingerprint === pending.fingerprint &&
        text === (composerDrafts.get(id) ?? "") &&
        images === (attachmentDrafts.get(id) ?? images) &&
        JSON.stringify(skills) === JSON.stringify(selectedSkills(id))
      ) {
        composerDrafts.delete(id);
        attachmentDrafts.delete(id);
        skillDrafts.delete(id);
        if (discard) await persistComposer(id);
      }
      if (
        !discard &&
        dirtyComposers.has(id) &&
        getState().remoteWorkspace?.connected
      )
        await persistComposer(id);
      rememberRemoteSend(id, null);
      sendErrors.delete(id);
      invalidate();
    } finally {
      checkingRemoteSends.delete(id);
    }
  }

  type StartedChat = {
    workspace: string;
    paneId: string;
    provider: ProviderId;
    version?: string;
  };
  async function sendMessage(id: string, started?: StartedChat): Promise<void> {
    const previous = pendingTexts.get(id);
    if (previous) {
      if (previous.next?.trim()) previous.sendNext = true;
      return;
    }
    if (pendingSends.has(id)) return;
    if (remoteSend(id)) {
      setStatus("Wait for confirmation or discard the unconfirmed draft.");
      return;
    }
    const state = getState();
    const conversation = state.conversations.find((item) => item.id === id);
    const host = state.remoteWorkspace;
    const remote = conversation && host?.ids.includes(conversation.workspaceId);
    const provider = conversation?.provider;
    const text = composerDrafts.get(id) ?? "";
    const images = attachmentDrafts.get(id) ?? [];
    const skills = selectedSkills(id);
    const imagePhase = loadingImages.get(id);
    const preview: PendingText | undefined =
      conversation &&
      text.trim() &&
      !started &&
      !images.length &&
      !skills.length &&
      !imagePhase &&
      !conversation.transfer &&
      !conversation.handoffTerminalId &&
      provider !== "kimi" &&
      !composerConflicts.has(id) &&
      !failedComposerSaves.has(id) &&
      !recoveringSends.has(id) &&
      text.length <= maximumMessageLength &&
      !parseProviderCommand(text, provider) &&
      (!remote || host?.reviewAccess)
        ? { id: crypto.randomUUID(), text }
        : undefined;
    const field = views
      .get("chat:" + id)
      ?.querySelector<HTMLTextAreaElement>(".composer textarea");
    const selection =
      field && ([field.selectionStart, field.selectionEnd] as const);
    if (preview) {
      pendingTexts.set(id, preview);
      sendErrors.delete(id);
      invalidate();
    }
    try {
      await admitMessage(id, started, preview);
      if (
        preview?.accepted &&
        conversation &&
        !draftCleared(conversation, preview)
      )
        admittedTexts.set(id, [...(admittedTexts.get(id) ?? []), preview]);
    } finally {
      if (preview && conversation) {
        pendingTexts.delete(id);
        if (!preview.accepted && !draftCleared(conversation, preview)) {
          if (preview.next === undefined) {
            composerDrafts.set(id, text);
            // Restore selection before the next render snapshots focus.
            if (field && selection && !field.value) {
              field.value = text;
              field.setSelectionRange(...selection);
            }
          } else if (!remoteSend(id)) {
            const conflict = composerConflicts.get(id);
            composerDrafts.set(id, preview.next);
            // The renderer snapshot can still describe the draft from before
            // Enter. Offer the exact rejected text and its saved version.
            composerConflicts.set(
              id,
              conflict ?? {
                text,
                version: preview.version ?? versions.get(id),
              },
            );
            void persistComposer(
              id,
              false,
              conflict || preview.version ? preview : undefined,
            );
          }
        }
        invalidate();
        // Preserve a second Enter while the first save or admission is in flight.
        // Never submit an edit made after that second Enter.
        if (
          preview.accepted &&
          preview.sendNext &&
          preview.next === composerDrafts.get(id) &&
          !attachmentDrafts.get(id)?.length &&
          openComposers.has(id)
        )
          void sendMessage(id);
      }
    }
  }

  async function admitMessage(
    id: string,
    started?: StartedChat,
    preview?: PendingText,
  ): Promise<void> {
    const state = getState();
    const conversation = state.conversations.find((item) => item.id === id);
    // The start reply can arrive before the first host snapshot for this chat.
    const owner = started?.workspace ?? conversation?.workspaceId;
    const host = state.remoteWorkspace;
    const remote = owner && host?.ids.includes(owner);
    const provider = conversation?.provider ?? started?.provider;
    if (provider === "kimi" || (remote && needsLinuxHostUpdate(host))) return;
    if (remote && host && provider && hostProviderProblem(host, provider))
      return;
    const turn = conversation?.turns?.at(-1);
    const expectedTurn = turn && !turn.finishedAt ? turn.id : undefined;
    const queuedAfter =
      preview && expectedTurn && provider === "codex"
        ? conversation?.queuedMessages?.at(-1)?.id
        : undefined;
    const imagePhase = loadingImages.get(id);
    if (imagePhase === "decoding") {
      setStatus("Wait for the image to finish loading");
      return;
    }
    if (getState().conversations.find((c) => c.id === id)?.handoffTerminalId) {
      setStatus("Exit the CLI and use Return to chat before sending.");
      return;
    }
    const text = composerDrafts.get(id) ?? "";
    const images = [...(attachmentDrafts.get(id) ?? [])];
    const skills = selectedSkills(id);
    if (!text.trim() && !images.length) return;
    if (
      conversation &&
      owner === state.activeWorkspaceId &&
      state.workspaces.find(({ id }) => id === owner)?.activePaneId ===
        conversation.paneId
    )
      views
        .get("chat:" + id)
        ?.querySelector<HTMLTextAreaElement>(".composer textarea")
        ?.focus({ preventScroll: true });
    const save = saves.get(id);
    const draftRevision = save?.revision;
    const pending = save?.awaitingCommit;
    if (
      pending?.text === text &&
      !save?.again &&
      conversation &&
      !started &&
      !remote &&
      !imagePhase &&
      !images.length &&
      !skills.length
    )
      // A late autosave reply can hold Enter after the write has finished.
      // Let the exact written version complete that same save.
      void invoke<ComposerSaveResult | null>(
        "conversation.composer",
        {
          workspace: conversation.workspaceId,
          paneId: conversation.paneId,
          text,
          writer,
          expectedVersion: pending.previousVersion,
          confirmCommittedDraft: true,
        },
        { reportError: false },
      ).then(
        (committed) => {
          if (committed?.version && save?.awaitingCommit === pending)
            pending.confirm(committed);
        },
        () => {},
      );
    if (
      conversation &&
      !started &&
      !(await prepareSend(
        id,
        conversation.workspaceId,
        conversation.paneId,
        queuedAfter,
      ))
    )
      return;
    if (pendingSends.has(id)) return;
    if (imagePhase === "saving") {
      const latest = getState();
      const target = latest.conversations.find((item) => item.id === id);
      const latestTurn = target?.turns?.at(-1);
      const targetTurn =
        latestTurn && !latestTurn.finishedAt ? latestTurn.id : undefined;
      if (
        !conversation ||
        !target ||
        target.nativeId !== conversation.nativeId ||
        target.provider !== conversation.provider ||
        target.workspaceId !== conversation.workspaceId ||
        target.paneId !== conversation.paneId ||
        !!latest.remoteWorkspace?.ids.includes(target.workspaceId) !==
          !!remote ||
        target.transfer ||
        target.handoffTerminalId ||
        !latest.workspaces
          .find((item) => item.id === target.workspaceId)
          ?.panes.some((pane) => pane.id === target.paneId)
      ) {
        setStatus(
          "The conversation changed while saving the image. Your message was not sent.",
        );
        return;
      }
      if (
        target.claudePermissionMode !== conversation.claudePermissionMode ||
        target.pendingPermissions.length !==
          conversation.pendingPermissions.length ||
        target.pendingPermissions.some(
          (permission, index) =>
            permission.id !== conversation.pendingPermissions[index].id,
        )
      ) {
        setStatus(
          "Permissions changed while saving the image. Your message was not sent.",
        );
        return;
      }
      if (targetTurn !== expectedTurn) {
        setStatus(
          "The active turn changed while saving the image. Your message was not sent.",
        );
        return;
      }
      const latestImages = attachmentDrafts.get(id) ?? [];
      if (
        save?.revision !== draftRevision ||
        saves.has(id) ||
        loadingImages.get(id) === "decoding" ||
        text !== (composerDrafts.get(id) ?? "") ||
        latestImages.length !== images.length ||
        latestImages.some((image, index) => image !== images[index]) ||
        JSON.stringify(selectedSkills(id)) !== JSON.stringify(skills)
      ) {
        setStatus(
          "The draft changed while saving the image. Send the updated message again.",
        );
        return;
      }
    }
    if (composerConflicts.has(id) || dirtyComposers.has(id)) return;
    const submittedVersion = started?.version ?? versions.get(id) ?? "";
    if (preview) {
      preview.version = submittedVersion;
      composerDrafts.set(id, preview.next ?? "");
      if (preview.next !== undefined)
        void persistComposer(id, !attachmentDrafts.get(id)?.length);
    }
    const loadingSavedImages = images.some((image) => image.read);
    sendErrors.delete(id);
    hydratedComposers.add(id);
    pendingSends.add(id);
    try {
      if (routeProviderCommand(text, provider, { id, invoke })) {
        if (composerDrafts.get(id) === text) {
          composerDrafts.delete(id);
          skillDrafts.delete(id);
        }
        await persistComposer(id);
        invalidate();
        return;
      }
      if (
        !remote &&
        !started &&
        !expectedTurn &&
        conversation?.provider === "codex"
      ) {
        const local = currentCodex(
          conversation.workspaceId,
          conversation.paneId,
          conversation.cwd,
        );
        if ((await refreshCodex(conversation.paneId, local)) === false) return;
      }
      const submittedImages = await resolveImages(images);
      if (loadingSavedImages) {
        const latest = attachmentDrafts.get(id) ?? [];
        if (
          versions.get(id) !== submittedVersion ||
          composerConflicts.has(id) ||
          dirtyComposers.has(id) ||
          text !== (composerDrafts.get(id) ?? "") ||
          images.length !== latest.length ||
          latest.some((image, index) => image !== images[index]) ||
          JSON.stringify(skills) !== JSON.stringify(selectedSkills(id))
        )
          throw new Error(
            "The draft changed while loading the image. Send the updated message again.",
          );
      }
      if (remote) {
        rememberRemoteSend(id, {
          writer,
          version: submittedVersion,
          fingerprint: await messageFingerprint(text, submittedImages, skills),
        });
      }
      const imageAdmission = (imagePhase === "saving" ||
        loadingSavedImages) && {
        // A saved image has already passed the renderer's hydration check.
        // The next unsent draft may advance while this send is being admitted.
        ...(imagePhase === "saving" && {
          expectedImageDraftVersion: submittedVersion,
        }),
        ...(conversation?.provider === "claude" && {
          expectedClaudePermissionMode:
            conversation.claudePermissionMode ?? null,
        }),
      };
      const receipt = await invoke<{
        promotedDraftVersion?: string;
        messageId?: string;
      }>(
        "conversation.send",
        {
          id,
          ...(started && { workspace: started.workspace }),
          text,
          images: submittedImages,
          skills,
          writer,
          draftVersion: submittedVersion,
          ...imageAdmission,
          ...(queuedAfter && { queuedAfter }),
          ...((expectedTurn || imageAdmission) && {
            expectedTurn: expectedTurn ?? null,
          }),
        },
        { reportError: false },
      );
      if (preview) {
        preview.accepted = true;
        preview.messageId = receipt?.messageId;
        // A newer save or snapshot already has authority over the next draft.
        if (
          receipt?.promotedDraftVersion &&
          versions.get(id) === submittedVersion
        )
          versions.set(id, receipt.promotedDraftVersion);
      }
      if (remote) rememberRemoteSend(id, null);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (remote && !message.includes(unconfirmedRemoteSend))
        rememberRemoteSend(id, null);
      else if (remote && owner && host?.reviewAccess) {
        const receipt = remoteSend(id);
        if (receipt)
          void reconnectForSend(
            owner,
            host.alias,
            () => remoteSend(id) === receipt && openComposers.has(id),
          ).catch(() => {
            // Keep the unconfirmed receipt and original send error for manual recovery.
          });
      }
      sendErrors.set(
        id,
        message.endsWith(gatewayChoiceChanged) ? gatewayChoiceChanged : message,
      );
      invalidate();
      return;
    } finally {
      pendingSends.delete(id);
    }

    const currentVersion =
      versions.get(id) ?? (started ? submittedVersion : "");
    const paneId = conversation?.paneId ?? started?.paneId;
    const draft = paneId
      ? getState().workspaces.find(({ id }) => id === owner)?.chatDrafts?.[
          paneId
        ]
      : undefined;
    const draftChanged =
      currentVersion !== submittedVersion &&
      !(
        draft?.version === currentVersion &&
        draft.clearedFromVersion === submittedVersion
      );
    const draftSaving = dirtyComposers.has(id);
    if (
      composerConflicts.has(id) ||
      (provider === "claude" && (draftChanged || draftSaving)) ||
      (draftChanged &&
        draft?.version === currentVersion &&
        draft.writer !== writer)
    ) {
      invalidate();
      return;
    }
    if (
      !preview &&
      !draftChanged &&
      !draftSaving &&
      composerDrafts.get(id) === text
    ) {
      composerDrafts.delete(id);
      skillDrafts.delete(id);
    }
    const remaining = attachmentDrafts.get(id) ?? [];
    const unsentImages = remaining.filter((image) => !images.includes(image));
    if (unsentImages.length !== remaining.length) {
      if (unsentImages.length) attachmentDrafts.set(id, unsentImages);
      else attachmentDrafts.delete(id);
      // Preserve attachments added during admission, removing only the ones
      // already admitted with the submitted text from the next unsent message.
      if (composerDrafts.has(id) || unsentImages.length)
        await persistComposer(id);
    }
    // The backend retains the submitted version's empty transition. A delayed
    // snapshot must not reset our acknowledged version before the next save.
    invalidate();
  }

  function releaseClosedDraft(key: string) {
    if (
      openComposers.has(key) ||
      dirtyComposers.has(key) ||
      saves.has(key) ||
      loadingImages.has(key) ||
      pendingSends.has(key) ||
      pendingTexts.has(key) ||
      pendingStarts.has(key) ||
      checkingRemoteSends.has(key)
    )
      return;
    // Closed panes restore their saved drafts. Clear the cached payload and
    // its version markers together so reopening hydrates it again.
    editedPanes.delete(key);
    attachmentDrafts.delete(key);
    composerDrafts.delete(key);
    skillDrafts.delete(key);
    composerConflicts.delete(key);
    hydratedComposers.delete(key);
    versions.delete(key);
    seenVersions.delete(key);
  }

  // An owner can create a chat in a New conversation pane while its desktop
  // is still editing that same pane. Text-only saves need not publish a snapshot.
  function adoptPaneEdit(state: AppState, chat: ConversationState) {
    const { paneId, id, workspaceId } = chat;
    const source = editedPanes.get(paneId);
    if (!source) return;
    const host = state.remoteWorkspace;
    const target = host?.ids.includes(workspaceId) ? host : undefined;
    const workspace = state.workspaces.find((w) => w.id === workspaceId);
    const draft = workspace?.chatDrafts?.[paneId];
    if (
      !workspace?.panes.some(
        (p) =>
          p.id === paneId &&
          p.kind === "conversation" &&
          p.conversationId === id,
      )
    )
      return;
    editedPanes.delete(paneId);
    if (
      (source.cwd && source.cwd !== chat.cwd) ||
      source.workspace !== workspaceId ||
      source.provider !== chat.provider ||
      source.destination !== target?.connection?.destination ||
      (target && !target.reviewAccess) ||
      !openComposers.has(paneId) ||
      composerDrafts.has(id) ||
      pendingStarts.has(paneId) ||
      chat.handoffTerminalId ||
      chat.transfer ||
      chat.historyPartial ||
      (chat.status === "starting" && chat.nativeId) ||
      chat.messages.length ||
      chat.turns?.length ||
      chat.queuedMessages?.length ||
      draft?.clearedFromVersion ||
      loadingImages.has(paneId)
    )
      return;
    function move<T>(map: Map<string, T>) {
      if (map.has(paneId)) {
        map.set(id, map.get(paneId)!);
        map.delete(paneId);
      }
    }
    move(composerDrafts);
    move(attachmentDrafts);
    move(skillDrafts);
    move(versions);
    move(seenVersions);
    move(composerConflicts);
    move(failedComposerSaves);
    if (dirtyComposers.delete(paneId)) dirtyComposers.add(id);
    // A partial save can be acknowledged before the first snapshot. Never
    // adopt another writer's version as the base for our older text.
    if (hydratedComposers.delete(paneId) || versions.has(id)) {
      hydratedComposers.add(id);
      if (!seenVersions.has(id)) seenVersions.set(id, "");
    }
    saves.get(paneId)?.rekey(id);
    move(saves);
  }

  function reconcile() {
    const state = getState();
    if (editedPanes.size)
      for (const chat of state.conversations) adoptPaneEdit(state, chat);
    openComposers = new Set(
      state.workspaces.flatMap((workspace) =>
        workspace.panes.map((pane) =>
          pane.kind === "conversation" ? pane.conversationId : pane.id,
        ),
      ),
    );
    for (const [id, rows] of admittedTexts) {
      const chat = state.conversations.find((item) => item.id === id);
      if (!chat) {
        admittedTexts.delete(id);
        continue;
      }
      // A later matching receipt also covers earlier admissions in this
      // composer if intermediate snapshots were coalesced.
      const last = [...rows]
        .reverse()
        .findIndex(
          (row) =>
            draftCleared(chat, row) ||
            (row.messageId &&
              (chat.messages.some(
                ({ id, post }) =>
                  id === row.messageId || post?.id === row.messageId,
              ) ||
                chat.queuedMessages?.some(({ id }) => id === row.messageId))),
        );
      if (last === 0) admittedTexts.delete(id);
      else if (last > 0) rows.splice(0, rows.length - last);
    }
    for (const workspace of state.workspaces)
      for (const [paneId, draft] of Object.entries(
        workspace.chatDrafts ?? {},
      )) {
        const conversation = state.conversations.find(
          (c) => c.paneId === paneId,
        );
        const key = conversation?.id ?? paneId;
        if (!openComposers.has(key)) continue;
        const version = draft.version ?? "";
        const unconfirmed = remoteSend(key);
        if (
          unconfirmed &&
          !pendingSends.has(key) &&
          draft.writer === unconfirmed.writer &&
          draft.clearedFromVersion === unconfirmed.version
        )
          void settleRemoteSend(key, unconfirmed, false, draft).catch(() => {});
        // If the first write failed, a different writer can create the first
        // saved version. It isn't the base version of our unsaved edits.
        const hydrated =
          hydratedComposers.has(key) ||
          (dirtyComposers.has(key) && version !== "");
        if (hydrated && version === seenVersions.get(key)) {
          // A paired reload can first hydrate the cached conflict, then
          // receive a newer local edit under the same primary version.
          const restored = composerConflicts.get(key)?.localDraft;
          if (
            restored &&
            draft.localDraft &&
            restored.text !== draft.localDraft.text &&
            composerDrafts.get(key) === restored.text &&
            !dirtyComposers.has(key) &&
            !loadingImages.has(key)
          ) {
            acceptDraft(key, paneId, draft.localDraft);
            versions.set(key, version);
            composerConflicts.set(key, draft);
          }
          continue;
        }
        hydratedComposers.add(key);
        seenVersions.set(key, version);
        const restored = composerConflicts.get(key);
        if (
          restored?.localDraft &&
          draft.clearedFromVersion &&
          draft.clearedFromVersion === restored.version &&
          draft.writer === restored.writer &&
          draft.text === composerDrafts.get(key) &&
          !dirtyComposers.has(key) &&
          !loadingImages.has(key)
        ) {
          // A reload between dispatch and admission temporarily restores
          // both drafts. The original writer's receipt promotes the second.
          acceptDraft(key, paneId, draft);
        } else if (draft.writer === writer && (hydrated || versions.has(key))) {
          const acknowledged = versions.get(key);
          // An autosave reply can overtake rendering an older own snapshot.
          // Only a clear rooted at the current acknowledgement may advance it.
          if (acknowledged === undefined) versions.set(key, version);
          else if (draft.clearedFromVersion === acknowledged) {
            versions.set(key, version);
            if (
              !dirtyComposers.has(key) &&
              !composerConflicts.has(key) &&
              !loadingImages.has(key)
            )
              acceptDraft(key, paneId, draft);
          }
        } else if (
          !hydrated &&
          (composerDrafts.has(key) || dirtyComposers.has(key))
        ) {
          versions.set(key, version);
        } else if (
          composerConflicts.has(key) ||
          dirtyComposers.has(key) ||
          loadingImages.has(key)
        ) {
          composerConflicts.set(key, draft);
          void persistComposer(key);
        } else {
          // A separate writer can replace the primary draft while the
          // following local edit is already saved. Surface both on arrival.
          acceptDraft(key, paneId, draft.localDraft ?? draft);
          versions.set(key, version);
          if (draft.localDraft) composerConflicts.set(key, draft);
        }
      }
    // A replacement connection can arrive before the old write rejects. Retry
    // once per verified connection, through the ordinary versioned save only.
    const host = state.remoteWorkspace;
    if (host?.connected && host.reviewAccess && host.connection)
      for (const [key, failed] of failedComposerSaves) {
        if (
          !failed ||
          failed.destination !== host.connection.destination ||
          failed.serial === host.connection.serial ||
          !host.ids.includes(failed.workspace) ||
          !state.workspaces.some(
            (w) =>
              w.id === failed.workspace &&
              w.panes.some(
                (p) =>
                  p.id === failed.paneId &&
                  (p.kind === "conversation" ? p.conversationId : p.id) === key,
              ),
          ) ||
          saves.has(key) ||
          recoveringSends.has(key) ||
          pendingSends.has(key) ||
          remoteSend(key)
        )
          continue;
        void persistComposer(key);
      }
    for (const [key, current] of recoveringSends)
      if (!current()) recoveringSends.delete(key);
    for (const key of attachmentDrafts.keys()) releaseClosedDraft(key);
  }
  const views = new Map<string, HTMLElement>();
  function stable(
    id: string,
    next: HTMLElement,
    retained?: ReadonlyMap<Node, Node>,
  ) {
    const previous = views.get(id);
    if (previous) {
      reconcileView(previous, next, retained);
      return previous;
    }
    views.set(id, next);
    return next;
  }
  return {
    draft: (workspace: WorkspaceState, pane: PaneState) => {
      const retained = new Map<Node, Node>();
      return stable(
        "draft:" + pane.id,
        renderDraftChat(workspace, pane, retained),
        retained,
      );
    },
    conversation: (conversation: import("../types").ConversationState) => {
      const id = "chat:" + conversation.id;
      const previous = views.get(id);
      const active = document.activeElement;
      const focused =
        document.hasFocus() &&
        active instanceof HTMLElement &&
        previous?.contains(active)
          ? active
          : undefined;
      const focusedActivity = focused?.closest<HTMLElement>(
        "[data-activity-kind]",
      )?.dataset.activityKind;
      const focusedPostRecovery = focused?.hasAttribute(
        "data-post-recovery-action",
      )
        ? focused.dataset.focusKey
        : undefined;
      const { body, contents, retained, imageStrips } = renderConversation(
        conversation,
        previous,
      );
      const view = stable(id, body, retained);
      const transcript = view.querySelector<HTMLElement>(".transcript");
      if (transcript) positionReplyHistory(transcript);
      if (
        document.activeElement === document.body &&
        ((focusedActivity &&
          !view.querySelector(`[data-activity-kind="${focusedActivity}"]`)) ||
          (focusedPostRecovery &&
            !view.querySelector(`[data-focus-key="${focusedPostRecovery}"]`)))
      )
        view.querySelector<HTMLTextAreaElement>(".composer textarea")?.focus({
          preventScroll: true,
        });
      renderedMessages.set(view, {
        workspace: conversation.workspaceId,
        contents,
        imageStrips,
      });
      return view;
    },
    integration: (provider?: string, paneId?: string, linux?: boolean) =>
      integration.open(
        provider ?? (paneId && draftProviders.get(paneId)),
        linux,
      ),
    send: sendMessage,
    async draftsSaved() {
      await Promise.all([...saves.values()].map(({ promise }) => promise));
      return !dirtyComposers.size && !loadingImages.size;
    },
    async waitForDraftSave(id: string) {
      await saves.get(id)?.promise;
      if (dirtyComposers.has(id))
        throw new Error("Save the unsent message before removing this chat.");
    },
    stop: stopResponse,
    dismissBackground: dismissBackgroundActivity,
    dispose: () => activityEvents.abort(),
    reconcile() {
      integration.reconcile();
      reconcile();
      if (
        expandedActivity &&
        !getState().conversations.some(
          (item) =>
            item.id === expandedActivity?.conversationId &&
            (expandedActivity.kind === "calls"
              ? item.provider === "kimi"
                ? canStopResponse(item) && projectedTools(item).work.length
                : canStopResponse(item) && item.status === "working"
              : expandedActivity.kind === "reply"
                ? [...item.messages, ...(item.messengerMessages ?? [])].some(
                    ({ id }) => id === expandedActivity?.replyId,
                  )
                : item.backgroundActivities?.some(
                    (activity) =>
                      activity.kind === expandedActivity?.kind &&
                      isRunningActivity(activity),
                  )),
        )
      )
        expandedActivity = undefined;
      for (const paneId of new Set([
        ...draftModels.keys(),
        ...cachedDraftOptions.keys(),
      ]))
        if (
          !getState().workspaces.some((workspace) =>
            workspace.panes.some(
              (pane) =>
                pane.id === paneId &&
                pane.kind === "document" &&
                !pane.filePath,
            ),
          )
        ) {
          draftModels.delete(paneId);
          cachedDraftOptions.delete(paneId);
        }
      for (const paneId of codexReadiness.keys())
        if (
          !getState().workspaces.some((workspace) =>
            workspace.panes.some((pane) => pane.id === paneId),
          )
        )
          codexReadiness.delete(paneId);
      for (const id of views.keys())
        if (
          id.startsWith("chat:")
            ? !getState().workspaces.some((w) =>
                w.panes.some(
                  (p) =>
                    p.kind === "conversation" &&
                    p.conversationId === id.slice(5),
                ),
              )
            : !getState().workspaces.some((w) =>
                w.panes.some((p) => p.id === id.slice(id.indexOf(":") + 1)),
              )
        ) {
          views.delete(id);
          composerImageStrips.delete(id.slice(id.indexOf(":") + 1));
          historyCounts.delete(id.slice(id.indexOf(":") + 1));
          const conversationId = id.slice(id.indexOf(":") + 1);
          historyRequests.delete(conversationId);
        }
    },
  };
}
