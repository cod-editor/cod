import { WorkspaceHostError } from "../remote-workspace/recovery-error";
import { iconButton, uiButton } from "../ui-kit";
export function actionButton(
  label: string,
  action: () => Promise<unknown>,
  leading?: Node,
): HTMLButtonElement {
  const button = uiButton(label, "default", leading);
  button.onclick = () => runAction(button, action);
  button.dataset.focusKey = JSON.stringify(["pane-action", label]);
  return button;
}
export function actionIcon(
  name: string,
  label: string,
  action: () => Promise<unknown>,
) {
  const button = iconButton(name, label, () => runAction(button, action));
  button.dataset.focusKey = JSON.stringify(["pane-action", label]);
  return button;
}
// Inline questions own their own errors inside the transcript.
const actionError = ".action-error:not(.transcript *)";
async function runAction(
  button: HTMLButtonElement,
  action: () => Promise<unknown>,
) {
  if (button.disabled) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  const surface = button.closest("dialog, [data-pane-id]");
  surface?.querySelector(actionError)?.remove();
  try {
    await action();
  } catch (error) {
    showActionError(error, surface);
  } finally {
    button.disabled = false;
    button.removeAttribute("aria-busy");
  }
}
export function showActionError(error: unknown, surface: Element | null): void {
  if (!surface?.isConnected) return;
  let message = surface.querySelector<HTMLElement>(actionError);
  if (!message) {
    message = document.createElement("div");
    message.className = "action-error";
    message.setAttribute("role", "alert");
    const composer = surface.querySelector(".composer");
    if (composer) composer.before(message);
    else (surface.querySelector(".ui-dialog-body") ?? surface).append(message);
  }
  message.textContent = error instanceof Error ? error.message : String(error);
  if (error instanceof WorkspaceHostError && error.details) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "Technical details";
    const text = document.createElement("p");
    text.textContent = error.details;
    details.append(summary, text);
    message.append(details);
  }
}
