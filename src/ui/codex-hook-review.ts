import { actionButton, showActionError } from "./action-feedback";
import { actionRow, dialogRegions, dialogSurface } from "../ui-kit";
import type { CodexHookReviewRow } from "../providers/codex-hook-review";

const trustLabels = new Map([
  ["trusted", "Trusted"],
  ["untrusted", "Review required"],
  ["modified", "Changed since approval"],
]);

export function showCodexHookReview(id: string, restoreFocus: () => void) {
  const dialog = dialogSurface("Review Codex hooks");
  dialog.classList.add("hook-review");
  const { body, actions } = dialogRegions(dialog, "Review Codex hooks");
  const message = document.createElement("p");
  message.setAttribute("role", "status");
  const list = document.createElement("div");
  list.className = "hook-review-list";
  const close = actionButton("Close", async () => dialog.close());
  const refresh = actionButton("Refresh", async () => load());
  body.append(message, list);
  const utilities = document.createElement("div");
  utilities.className = "ui-dialog-utilities";
  utilities.append(refresh);
  actions.append(utilities, close);
  let busy = false;

  function render(row: CodexHookReviewRow) {
    const card = document.createElement("section");
    card.className = "ui-stack";
    const heading = document.createElement("h3");
    heading.textContent = row.event[0].toUpperCase() + row.event.slice(1);
    const status = document.createElement("p");
    status.className = "hook-review-status";
    status.textContent = [
      row.source[0].toUpperCase() + row.source.slice(1),
      row.managed ? "Managed" : undefined,
      !row.enabled ? "Disabled" : undefined,
      trustLabels.get(row.status) ?? row.status,
    ]
      .filter(Boolean)
      .join(" · ");
    const path = document.createElement("pre");
    path.className = "permission-details hook-review-source";
    path.setAttribute("aria-label", "Hook source");
    path.textContent = row.path || "Source unavailable";
    const target = document.createElement("pre");
    target.className = "permission-details hook-review-target";
    target.setAttribute(
      "aria-label",
      row.handler === "mcpTool" ? "Hook tool" : "Hook command",
    );
    target.textContent = row.target || "Handler unavailable";
    card.append(heading, status, path, target);
    if (row.matcher) {
      const matcher = document.createElement("p");
      matcher.textContent = `Matcher: ${row.matcher}`;
      card.append(matcher);
    }
    if (row.approval) {
      const trust = actionButton("Trust hook…", async () => load(row.approval));
      trust.setAttribute("aria-label", `Trust ${heading.textContent} hook…`);
      trust.classList.add("primary");
      card.append(actionRow(trust));
    }
    return card;
  }

  async function load(approval?: string) {
    if (busy) return;
    busy = true;
    list.setAttribute("aria-busy", "true");
    refresh.disabled = true;
    message.textContent = approval ? "" : "Loading hooks…";
    dialog.querySelector(".action-error")?.remove();
    try {
      const { rows, notice } = await window.cod.reviewCodexHooks(id, approval);
      if (!dialog.open) return;
      list.replaceChildren(...rows.map(render));
      message.textContent =
        notice ||
        (rows.length === 0 ? "Codex found no hooks for this chat." : "");
      if (approval) close.focus();
    } catch (error) {
      if (!dialog.open) return;
      list.replaceChildren();
      message.textContent = "";
      const detail = error instanceof Error ? error.message : String(error);
      showActionError(
        new Error(
          detail.replace(
            /^Error invoking remote method 'cod:review-hooks': (?:Error: )?/,
            "",
          ),
        ),
        dialog,
      );
      close.focus();
    } finally {
      list.removeAttribute("aria-busy");
      refresh.disabled = false;
      busy = false;
    }
  }
  document.body.append(dialog);
  dialog.onclose = () => {
    dialog.remove();
    restoreFocus();
  };
  dialog.showModal();
  close.focus();
  void load();
}
