import { uiButton } from "../ui-kit";
import type { BackgroundActivity } from "../providers/types";

const stateLabels: Record<BackgroundActivity["state"], string> = {
  running: "Running",
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
  unknown: "State unknown",
};

export function isRunningActivity(activity: BackgroundActivity): boolean {
  return activity.state === "running";
}

export function activityTrigger(
  caption: string,
  id: string,
  expanded: boolean,
  toggle: () => void,
): HTMLButtonElement {
  const trigger = uiButton(caption, "quiet");
  trigger.classList.add(
    "composer-background-trigger",
    "embedded",
    "compact-text",
  );
  trigger.setAttribute("aria-expanded", String(expanded));
  if (expanded) trigger.setAttribute("aria-controls", id);
  trigger.onclick = toggle;
  return trigger;
}

export function activityList(id: string, label: string): HTMLUListElement {
  const list = document.createElement("ul");
  list.className = "composer-background-list";
  list.id = id;
  list.setAttribute("aria-label", label);
  list.tabIndex = 0;
  return list;
}

export function activityRow(
  id: string,
  caption: string,
  details: string,
  result?: string,
): HTMLLIElement {
  const row = document.createElement("li");
  row.dataset.toolId = id;
  const label = document.createElement("strong");
  label.textContent = caption;
  const status = document.createElement("div");
  status.textContent = details;
  row.append(label, status);
  if (result) {
    const output = document.createElement("pre");
    output.textContent = result;
    row.append(output);
  }
  return row;
}

export function backgroundActivity(
  conversationId: string,
  activities: BackgroundActivity[] | undefined,
  expanded: BackgroundActivity["kind"] | undefined,
  choose: (kind: BackgroundActivity["kind"] | undefined) => void,
  openShellOutputs?: Set<string>,
): HTMLElement | undefined {
  if (!activities?.length) return;
  const host = document.createElement("span");
  host.className = "composer-background";
  const kinds = [
    ["command", "Shells"],
    ["agent", "Agents"],
    ["monitor", "Monitors"],
  ] as const;
  for (const [kind, label] of kinds) {
    const items = activities.filter((item) => item.kind === kind);
    const running = items.filter(isRunningActivity);
    if (!running.length) continue;
    const count = running.length;
    const id = `background-${conversationId}-${kind}`;
    const trigger = activityTrigger(
      `${label} ${count}`,
      id,
      expanded === kind,
      () =>
        choose(
          trigger.getAttribute("aria-expanded") === "true" ? undefined : kind,
        ),
    );
    trigger.dataset.activityKind = kind;
    trigger.dataset.focusKey = `background:${kind}`;
    trigger.setAttribute("aria-label", `${label}, ${count} running`);
    host.append(trigger);
    if (expanded === kind) {
      const list = backgroundList(
        id,
        `Background ${label.toLowerCase()}`,
        items,
        running,
        kind === "command" ? openShellOutputs : undefined,
      );
      list.dataset.activityKind = kind;
      host.append(list);
    }
  }
  return host.childElementCount ? host : undefined;
}

export function dismissBackgroundActivity(target: Element): boolean {
  const command = target
    .closest("li")
    ?.querySelector<HTMLButtonElement>('.shell-command[aria-expanded="true"]');
  if (command) {
    command.click();
    command.focus({ preventScroll: true });
    return true;
  }
  const trigger = target
    .closest(".chat-body")
    ?.querySelector<HTMLButtonElement>(
      ':is(.composer-background-trigger, .chat-work-calls-trigger)[aria-expanded="true"]',
    );
  if (!trigger) return false;
  const restoreTrigger =
    target === trigger || !!target.closest(".composer-background-list");
  trigger.click();
  if (restoreTrigger) trigger.focus({ preventScroll: true });
  return true;
}

function backgroundList(
  id: string,
  label: string,
  activities: BackgroundActivity[],
  running: BackgroundActivity[],
  openShellOutputs?: Set<string>,
): HTMLUListElement {
  const list = activityList(id, label);
  const ordered = [
    ...running,
    ...activities.filter((item) => item.state !== "running").reverse(),
  ];
  for (const item of ordered) {
    const seconds = Math.max(
      0,
      Math.floor(((item.finishedAt ?? Date.now()) - item.startedAt) / 1000),
    );
    const parts = [
      item.owner ?? (item.kind === "agent" ? "Subagent" : "Main agent"),
      stateLabels[item.state],
      item.state === "running" || item.state === "unknown" ? "" : `${seconds}s`,
      item.exitCode === undefined ? "" : `Exit ${item.exitCode}`,
    ]
      .filter(Boolean)
      .join(" · ");
    const row = activityRow(
      item.id,
      item.label,
      parts,
      openShellOutputs ? undefined : item.result,
    );
    if (openShellOutputs && item.result) {
      const command = uiButton(item.label, "quiet");
      command.classList.add("embedded", "compact-text", "shell-command");
      command.dataset.focusKey = `shell-command:${item.id}`;
      const output = document.createElement("pre");
      output.className = "shell-output";
      output.id = `${id}-output-${list.childElementCount}`;
      output.dataset.focusKey = `shell-output:${item.id}`;
      output.tabIndex = 0;
      output.setAttribute("aria-label", `Retained output for ${item.label}`);
      output.textContent = item.result;
      output.hidden = !openShellOutputs.has(item.id);
      command.setAttribute("aria-controls", output.id);
      command.setAttribute("aria-expanded", String(!output.hidden));
      command.onclick = (event) => {
        const trigger = event.currentTarget as HTMLButtonElement;
        const retained = trigger.parentElement!.querySelector("pre")!;
        retained.hidden = !retained.hidden;
        trigger.setAttribute("aria-expanded", String(!retained.hidden));
        if (retained.hidden) openShellOutputs.delete(item.id);
        else openShellOutputs.add(item.id);
      };
      row.firstElementChild!.replaceWith(command);
      row.append(output);
    }
    if (item.state === "running") {
      const elapsed = document.createElement("span");
      elapsed.dataset.backgroundStarted = String(item.startedAt);
      elapsed.textContent = ` · ${seconds}s`;
      row.querySelector("div")!.append(elapsed);
    }
    list.append(row);
  }
  return list;
}
