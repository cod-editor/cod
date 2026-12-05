import type {
  ClaudeApiRequest,
  ClaudeApiStatus,
} from "../application/claude-api-settings";
import { actionRow, uiButton } from "../ui-kit";
import { confirmAction } from "./dialogs";
import { formField } from "./form-field";
import { keyboardPlatform } from "./keyboard-ui";

export function claudeApiSettingsEntry(): HTMLElement {
  const row = document.createElement("div");
  row.className = "settings-entry";
  const details = document.createElement("details");
  details.className = "claude-api-settings";
  const summary = document.createElement("summary");
  summary.textContent = "API authentication";
  const form = document.createElement("form");
  const endpoint = document.createElement("input");
  endpoint.type = "url";
  endpoint.required = true;
  endpoint.spellcheck = false;
  const token = document.createElement("input");
  token.type = "password";
  token.required = true;
  token.autocomplete = "new-password";
  token.spellcheck = false;
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.className = "settings-note";
  const save = uiButton("Save API authentication", "primary");
  save.type = "submit";
  const remove = uiButton("Remove saved authentication", "quiet");
  remove.type = "button";
  form.append(
    formField("API URL", endpoint),
    formField("API token", token),
    actionRow(remove, save),
  );
  form.hidden = true;
  details.append(summary, status, form);
  row.append(details);

  let current: ClaudeApiStatus | undefined;
  const display = (next: ClaudeApiStatus) => {
    current = next;
    form.hidden = next.kind === "unavailable";
    const canReplace = next.kind === "locked" && next.canReplace === true;
    save.textContent = canReplace
      ? "Replace API authentication"
      : "Save API authentication";
    remove.hidden =
      canReplace || (next.kind !== "saved" && next.kind !== "locked");
    endpoint.value = next.kind === "saved" ? next.endpoint : "";
    token.placeholder = next.kind === "saved" ? "Saved token" : "";
    status.textContent =
      next.kind === "saved"
        ? "Saved for local Claude Code chats."
        : next.kind === "locked"
          ? next.message
          : next.kind === "unavailable"
            ? keyboardPlatform === "darwin"
              ? "Secure storage is unavailable on this device."
              : "A system keyring is unavailable in this desktop session."
            : "Claude Code uses its native authentication.";
  };
  let busy = false;
  const perform = async (request: ClaudeApiRequest, control?: HTMLElement) => {
    if (busy) return;
    busy = true;
    const focused = document.activeElement === control;
    endpoint.disabled = token.disabled = save.disabled = remove.disabled = true;
    try {
      status.textContent =
        request.action === "status"
          ? "Checking saved authentication…"
          : request.action === "remove"
            ? "Removing saved authentication…"
            : "Saving API authentication…";
      display(await window.cod.claudeApiSettings(request));
      if (request.action !== "status") token.value = "";
    } catch (error) {
      status.textContent =
        error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      endpoint.disabled =
        token.disabled =
        save.disabled =
        remove.disabled =
          false;
      if (
        focused &&
        document.activeElement === document.body &&
        details.open &&
        details.isConnected
      )
        (control === remove && remove.hidden ? endpoint : control)?.focus();
    }
  };
  details.ontoggle = () => {
    if (details.open) {
      if (!current || current.kind === "locked")
        void perform({ action: "status" });
    } else {
      token.value = "";
    }
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (busy) return;
    const control = document.activeElement === token ? token : save;
    const enter = (action: "replace" | "save") =>
      perform(
        { action, endpoint: endpoint.value, token: token.value },
        control,
      );
    if (current?.kind === "locked" && current.canReplace) {
      confirmAction(
        "Replace saved Claude authentication?",
        "Cod will keep the old encrypted record in a private backup and save the API URL and token you entered.",
        "Replace authentication",
        () => enter("replace"),
      );
    } else void enter("save");
  };
  remove.onclick = () => {
    token.value = "";
    void perform({ action: "remove" }, remove);
  };
  return row;
}
