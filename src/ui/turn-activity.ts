import { icon, uiButton } from "../ui-kit";
import { canStopResponse } from "../conversation-actions";
import {
  activityList,
  activityRow,
  activityTrigger,
} from "./background-activity";

type Conversation = import("../types").ConversationState;
type ToolActivity = import("../types").ToolActivity;

type ToolDetails = Record<string, unknown> | null;

function toolReportsError(info: ToolDetails): boolean {
  return !!(
    info?.error ||
    info?.isError ||
    (info?.result as { isError?: boolean } | null)?.isError
  );
}

export function toolFailed(info: ToolDetails): boolean {
  return (
    toolReportsError(info) || ["failed", "error"].includes(String(info?.status))
  );
}

export function isRoutineCodexCommand(
  provider: Conversation["provider"],
  info: ToolDetails,
): boolean {
  return (
    provider === "codex" &&
    info?.type === "commandExecution" &&
    !toolReportsError(info)
  );
}

export function toolRequestsAnswer(info: ToolDetails): boolean {
  return (
    info?.type !== "functionCallOutput" &&
    /request.?user.?input|ask.?user|question/i.test(
      String(info?.name ?? info?.toolName ?? ""),
    )
  );
}

interface TurnSection {
  key: string;
  nodes: HTMLElement[];
}

function turnSections(transcript: HTMLElement) {
  const rows = [...transcript.children] as HTMLElement[];
  const turns = new Map<string, TurnSection[]>();
  let fallback = "initial";
  let current: { id: string; section: TurnSection } | undefined;
  for (const node of rows) {
    const user = node.classList.contains("user");
    if (user)
      fallback = node.dataset.turnId ?? node.dataset.messageId ?? fallback;
    if (!node.matches(".chat-message, .tool-activity")) continue;
    const id = node.dataset.turnId ?? fallback;
    if (user || current?.id !== id) {
      const sections = turns.get(id) ?? [];
      const section: TurnSection = {
        key: sections.length
          ? `${id}:${node.dataset.messageId ?? node.dataset.toolId}`
          : id,
        nodes: [],
      };
      sections.push(section);
      turns.set(id, sections);
      current = { id, section };
    }
    if (!user) current!.section.nodes.push(node);
  }
  return turns;
}

/** Fold activity in consecutive runs so no collapsed block crosses a visible message. */
function orderedRuns(nodes: HTMLElement[]): HTMLElement[][] {
  const runs: HTMLElement[][] = [];
  let current: HTMLElement[] | undefined;
  for (const node of nodes) {
    if (
      !node.classList.contains("tool-activity") ||
      node.matches("[data-action-required], [data-live-tool-failure]")
    ) {
      current = undefined;
      continue;
    }
    if (!current) {
      current = [];
      runs.push(current);
    }
    current.push(node);
  }
  return runs;
}

/** Fold consecutive calls without moving them across a visible message. */
export function groupTurnActivity(transcript: HTMLElement): void {
  for (const sections of turnSections(transcript).values())
    for (const section of sections)
      orderedRuns(section.nodes).forEach((run, index) => {
        const key =
          index === 0 ? section.key : `${section.key}:${run[0].dataset.toolId}`;
        const details = document.createElement("details");
        details.className = "turn-activity";
        details.dataset.focusKey = `turn-activity:${key}`;
        const summary = document.createElement("summary");
        summary.dataset.focusKey = `turn-summary:${key}`;
        const label = document.createElement("span");
        label.textContent = `Calls ${run.length}`;
        summary.setAttribute("aria-label", label.textContent);
        summary.append(icon("chevron"), label);
        details.append(summary);
        transcript.insertBefore(details, run[0]);
        details.append(...run);
      });
}

function shellCommand(command: string): string {
  return command
    .trim()
    .replace(/^(?:\S*\/)?(?:ba|z|fi|da)?sh\s+-[a-z]*c\s+['"]?/, "");
}

function shortCommand(command: string): string | undefined {
  const match = shellCommand(command).match(
    /^(?:[\w./-]+\/)?([\w.+-]+)(?:[ \t]+([a-z][a-z-]*)(?=\s|$))?(?:[ \t]+([a-z][a-z-]*)(?=\s|$))?/,
  );
  if (!match) return;
  const [, executable, action, subaction] = match;
  if (!action || !["git", "npm", "docker", "codctl"].includes(executable))
    return executable;
  return [executable, action, executable === "codctl" ? subaction : undefined]
    .filter(Boolean)
    .join(" ");
}

export function currentWorkCalls(
  conversation: Conversation,
  tools: ToolActivity[],
) {
  const turn = conversation.turns?.at(-1);
  if (!turn || turn.finishedAt) return [];
  const calls = tools.flatMap((tool) => {
    const info = tool.details as ToolDetails;
    const failed = toolFailed(info);
    if (
      tool.turnId !== turn.id ||
      !info ||
      (failed && !isRoutineCodexCommand(conversation.provider, info)) ||
      toolRequestsAnswer(info)
    )
      return [];
    const bash =
      conversation.provider === "claude" && info.kind === "Bash"
        ? (info.input as Record<string, unknown> | undefined)
        : undefined;
    const command = info.command ?? bash?.command;
    return [
      {
        id: tool.id,
        info,
        command:
          typeof command === "string" && command.trim() ? command : undefined,
        active:
          !failed &&
          tool.phase !== "completed" &&
          bash?.run_in_background !== true,
      },
    ];
  });
  return conversation.provider === "kimi" || calls.some(({ active }) => active)
    ? calls
    : [];
}

type TurnCommand = {
  id: string;
  order: number;
  caption: string;
  details: string;
};
type TurnWorkEntry = TurnCommand | { id: string; order: number; step: string };

function commentaryStep(
  {
    id,
    order,
    text,
    role,
    phase,
    delivery,
    interactive,
    questions,
  }: Conversation["messages"][number],
  explicitPosts?: ReadonlySet<string>,
): TurnWorkEntry | undefined {
  if (
    role !== "assistant" ||
    phase !== "commentary" ||
    delivery ||
    interactive ||
    questions?.length
  )
    return;
  const step = text.trim();
  if (step && !explicitPosts?.has(step))
    return { id, order, step: step.slice(0, 512) };
}

export function turnWorkHistory(conversation: Conversation) {
  const history = new Map<string, TurnWorkEntry[]>();
  if (conversation.provider !== "codex" && conversation.provider !== "claude")
    return history;
  const turns = new Map(conversation.turns?.map((turn) => [turn.id, turn]));
  const current = conversation.turns?.at(-1);
  for (const tool of conversation.tools) {
    const { turnId, id, order } = tool;
    const info = tool.details as ToolDetails;
    if (!turnId || turnId.endsWith("/unknown-turn") || !info) continue;
    const bash =
      info.kind === "Bash" && conversation.provider === "claude"
        ? (info.input as Record<string, unknown> | undefined)
        : undefined;
    if (bash?.run_in_background === true) continue;
    const command =
      conversation.provider === "codex" && info.type === "commandExecution"
        ? info.command
        : bash?.command;
    if (typeof command !== "string" || !command.trim()) continue;
    const failed =
      toolFailed(info) ||
      (typeof info.exitCode === "number" && info.exitCode !== 0);
    const completed = tool.phase === "completed";
    const state = failed
      ? "Failed"
      : info.status === "declined"
        ? "Declined"
        : info.status === "interrupted" ||
            (!completed && turns.get(turnId)?.outcome === "cancelled")
          ? "Interrupted"
          : completed
            ? "Completed"
            : current?.id === turnId &&
                !current.finishedAt &&
                canStopResponse(conversation)
              ? "Running"
              : "State unknown";
    const duration =
      typeof info.durationMs === "number" &&
      Number.isFinite(info.durationMs) &&
      info.durationMs >= 0
        ? `${Math.floor(info.durationMs / 1000)}s`
        : undefined;
    const details = [
      state,
      duration,
      typeof info.exitCode === "number" ? `Exit ${info.exitCode}` : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
    const row = { id, order, caption: command, details };
    const rows = history.get(turnId);
    if (rows) rows.push(row);
    else history.set(turnId, [row]);
  }
  if (conversation.provider === "claude") {
    const admitted = new Set<string>();
    for (const { id, post, role, turnId } of conversation.messages) {
      if (role !== "user" || !turnId) continue;
      const turn = turns.get(turnId);
      const inputId = turn?.acceptedInputId;
      if (
        inputId &&
        !turn?.agentCallback &&
        (id === inputId ||
          post?.id === inputId ||
          id === `claude/live/${conversation.nativeId}/${inputId}`)
      )
        admitted.add(turnId);
    }
    const explicitPosts = new Map<string, Set<string>>();
    for (const { nativeId, turnId, text } of conversation.messengerMessages ??
      []) {
      if (nativeId !== conversation.nativeId || !turnId) continue;
      const posts = explicitPosts.get(turnId);
      if (posts) posts.add(text.trim());
      else explicitPosts.set(turnId, new Set([text.trim()]));
    }
    for (const message of conversation.messages) {
      const { turnId } = message;
      if (!turnId || !admitted.has(turnId)) continue;
      const step = commentaryStep(message, explicitPosts.get(turnId));
      if (!step) continue;
      const rows = history.get(turnId);
      if (rows) rows.push(step);
      else history.set(turnId, [step]);
    }
  }
  for (const rows of history.values()) rows.sort((a, b) => a.order - b.order);
  return history;
}

export function commandHistoryList(
  id: string,
  label: string,
  entries: TurnWorkEntry[],
): HTMLUListElement {
  const list = activityList(id, label);
  if (!entries.length) {
    const empty = document.createElement("li");
    empty.textContent = "No commands yet.";
    list.append(empty);
  }
  for (const entry of entries) {
    if ("step" in entry) {
      const row = document.createElement("li");
      row.dataset.toolId = entry.id;
      row.className = "activity-step";
      row.textContent = entry.step;
      list.append(row);
    } else list.append(activityRow(entry.id, entry.caption, entry.details));
  }
  return list;
}

export function currentWorkHistory(
  conversation: Conversation,
  commands: TurnWorkEntry[],
): TurnWorkEntry[] {
  const turn = conversation.turns?.at(-1);
  if (
    conversation.provider !== "codex" ||
    !turn?.acceptedInputId ||
    turn.agentCallback ||
    !conversation.messages.some(
      ({ id, post, role, turnId }) =>
        role === "user" &&
        turnId === turn.id &&
        (id === turn.acceptedInputId || post?.id === turn.acceptedInputId),
    )
  )
    return commands;
  const entries: TurnWorkEntry[] = [...commands];
  for (const { id, order, turnId, details } of conversation.tools) {
    const info = details as ToolDetails;
    if (
      turnId === turn.id &&
      info?.type === "codexPlanStep" &&
      typeof info.text === "string"
    )
      entries.push({ id, order, step: info.text });
  }
  const explicitPosts = new Set(
    conversation.messengerMessages
      ?.filter(
        ({ nativeId, turnId }) =>
          nativeId === conversation.nativeId && turnId === turn.id,
      )
      .map(({ text }) => text.trim()),
  );
  for (const message of conversation.messages) {
    if (message.turnId !== turn.id) continue;
    const step = commentaryStep(message, explicitPosts);
    if (step) entries.push(step);
  }
  return entries.sort((a, b) => a.order - b.order);
}

export function turnWorkStatus(
  conversation: Conversation,
  calls: ReturnType<typeof currentWorkCalls>,
  expanded: boolean,
  choose: (open: boolean) => void,
  workHistory?: TurnWorkEntry[],
): HTMLElement {
  const turn = conversation.turns?.at(-1);
  const currentCommand = calls
    .filter(({ active, command }) => active && command)
    .at(-1);
  const status = document.createElement("div");
  status.className = "chat-work-status";
  const label = document.createElement("span");
  label.setAttribute("role", "status");
  label.setAttribute("aria-label", "Turn activity");
  label.textContent =
    conversation.status === "waiting" ? "Waiting for your response" : "Working";
  status.append(label);
  if (conversation.status === "working" && turn?.startedAt) {
    const elapsed = document.createElement("span");
    elapsed.className = "chat-work-clock";
    elapsed.dataset.workStarted = turn.startedAt;
    elapsed.setAttribute("aria-hidden", "true");
    status.append(elapsed);
  }
  updateLiveActivity(status);
  if (workHistory && conversation.status === "working") {
    const id = `work-calls-${conversation.id}`;
    const trigger = activityTrigger("", id, expanded, () =>
      choose(trigger.getAttribute("aria-expanded") !== "true"),
    );
    trigger.classList.add("chat-work-history-trigger");
    trigger.dataset.focusKey = "work-calls";
    trigger.setAttribute("aria-label", "Working");
    trigger.append(...status.childNodes);
    status.append(trigger);
    if (expanded) {
      const list = commandHistoryList(id, "Current activity", workHistory);
      list.classList.add("chat-work-calls", "chat-working-list");
      status.append(list);
    }
    return status;
  }
  if (!calls.length) return status;
  const activity =
    currentCommand ?? calls.filter(({ active }) => active).at(-1);
  const caption =
    conversation.provider === "kimi"
      ? (currentCommand?.command && shortCommand(currentCommand.command)) ||
        `Calls ${calls.length}`
      : activity &&
        ((activity.command && shortCommand(activity.command)) ||
          compactToolCaption(activity.info));
  if (!caption) return status;
  const trigger = uiButton(caption, "quiet");
  trigger.onclick = (event) =>
    choose(
      (event.currentTarget as HTMLButtonElement).getAttribute(
        "aria-expanded",
      ) !== "true",
    );
  trigger.classList.add("chat-work-calls-trigger", "embedded", "compact-text");
  trigger.dataset.focusKey = "work-calls";
  trigger.setAttribute("aria-expanded", String(expanded));
  trigger.title = "Show calls";
  status.append(trigger);
  if (expanded) {
    const list = document.createElement("ul");
    list.id = `work-calls-${conversation.id}`;
    list.className = "composer-background-list chat-work-calls";
    list.tabIndex = 0;
    list.setAttribute("aria-label", "Current calls");
    trigger.setAttribute("aria-controls", list.id);
    for (const { info, command } of calls) {
      const row = document.createElement("li");
      const text = document.createElement(
        command === undefined ? "span" : "code",
      );
      text.textContent = command ?? compactToolCaption(info);
      row.append(text);
      if (
        isRoutineCodexCommand(conversation.provider, info) &&
        toolFailed(info)
      ) {
        row.append(document.createTextNode(" · failed"));
        if (
          typeof info.aggregatedOutput === "string" &&
          info.aggregatedOutput
        ) {
          const output = document.createElement("pre");
          output.textContent = info.aggregatedOutput.slice(-8192);
          row.append(output);
        }
      }
      list.append(row);
    }
    status.append(list);
  }
  return status;
}

export function toolCaption(info: Record<string, unknown> | null): string {
  if (!info) return "Tool";
  if (info.type === "functionCallOutput")
    return `Tool result · ${[info.namespace, info.name].filter(Boolean).join(".")}`;
  for (const key of ["title", "command", "name", "toolName", "tool"]) {
    if (typeof info[key] === "string" && info[key]) return String(info[key]);
  }
  if (Array.isArray(info.changes)) {
    const paths = info.changes
      .map((change) =>
        typeof change === "object" && change !== null
          ? String((change as Record<string, unknown>).path ?? "")
          : "",
      )
      .filter(Boolean);
    if (paths.length)
      return `Edit ${paths.map((path) => path.split("/").pop()).join(", ")}`;
  }
  if (typeof info.query === "string") return `Search: ${info.query}`;
  if (typeof info.type === "string")
    return info.type
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[_-]/g, " ")
      .replace(/^./, (value) => value.toUpperCase());
  return "Tool";
}

// Update only the clock text, without rebuilding the transcript or moving focus.
export function updateLiveActivity(root: ParentNode = document): void {
  for (const label of root.querySelectorAll<HTMLElement>(
    "[data-work-started], .chat-work-row [data-background-started]",
  )) {
    const background = label.dataset.backgroundStarted;
    const start = background
      ? Number(background)
      : Date.parse(label.dataset.workStarted!);
    if (!Number.isFinite(start)) continue;
    const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
    const elapsed =
      seconds < 60
        ? `${seconds}s`
        : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    label.textContent = background ? ` · ${elapsed}` : elapsed;
  }
}

export function compactToolCaption(
  info: Record<string, unknown> | null,
): string {
  if (info?.type === "functionCallOutput")
    return toolCaption(info).slice(0, 100);
  if (info?.type === "collabAgentToolCall" && typeof info.tool === "string")
    return toolCaption(info).slice(0, 100);
  if (typeof info?.title === "string" && info.title.trim())
    return info.title.trim().slice(0, 100);
  if (Array.isArray(info?.commandActions)) {
    const action = info.commandActions[0] as
      Record<string, unknown> | undefined;
    if (action?.type === "read")
      return `Read ${String(action.name ?? "file")
        .split("/")
        .pop()}`;
    if (action?.type === "listFiles") return "List files";
    if (action?.type === "search") return "Search files";
  }
  if (typeof info?.command === "string") {
    // Identify the executable only; command arguments and output stay in details.
    const command = shellCommand(info.command);
    const executable = command.match(/^(?:[\w./-]+\/)?([\w.+-]+)/)?.[1];
    return executable ? `Run ${executable}` : "Run command";
  }
  if (Array.isArray(info?.changes)) return "Edit files";
  if (typeof info?.query === "string") return "Search";
  const name = String(info?.name ?? info?.toolName ?? info?.type ?? "");
  return (
    name
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[_-]/g, " ")
      .slice(0, 80) || "Use tool"
  );
}
