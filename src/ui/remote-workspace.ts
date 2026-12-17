import { actionButton, showActionError } from "./action-feedback";
import {
  retryWorkspaceConnection,
  WorkspaceHostError,
} from "../remote-workspace/recovery-error";
import type { Invoke } from "./contracts";
import { formField } from "./form-field";
import type { WorkspaceHostSelection } from "../remote-workspace/protocol";
import { dialogRegions, dialogSurface, uiButton, textField } from "../ui-kit";

type WorkspaceConnection = {
  workspaceId: string | null;
  alias: string;
  reviewAccess: boolean;
};

export function remoteWorkspaceDialog(
  invoke: Invoke,
  managed: boolean,
  restoreFocus: () => void,
  afterConnect: (connection: WorkspaceConnection, selectedKey: boolean) => void,
): void {
  const title = managed ? "Manage Linux host" : "Add Linux host";
  const dialog = dialogSurface(title);
  const { body, actions } = dialogRegions(dialog, title);
  const form = document.createElement("form");
  form.id = "connect-linux-workspace";
  const alias = textField();
  alias.required = true;
  alias.autocomplete = "off";
  const socket = textField();
  socket.autocomplete = "off";
  const publicKey = textField();
  publicKey.autocomplete = "off";
  const options = document.createElement("details");
  options.className = "connection-options";
  const optionsTitle = document.createElement("summary");
  optionsTitle.textContent = "Connection options";
  options.append(
    optionsTitle,
    formField("Linux socket path (optional)", socket),
    formField("SSH public key for private review (optional)", publicKey),
  );
  form.append(formField("SSH host alias", alias), options);
  const description = document.createElement("p");
  description.className = "settings-note";
  description.id = "connect-linux-workspace-description";
  const explain = () => {
    description.textContent =
      saved &&
      (alias.value.trim() !== saved.alias ||
        socket.value.trim() !== (saved.socketPath ?? "") ||
        publicKey.value.trim() !== (saved.publicKey ?? ""))
        ? "Connecting replaces the saved host and its offline list. Workspaces on that host stay intact."
        : "Adds this host’s workspaces to Overview. Your current workspace stays open.";
  };
  dialog.setAttribute("aria-describedby", description.id);
  body.append(description, form);

  // Show the dialog in the same turn as Commands closes so it keeps the frame.
  let saved: WorkspaceHostSelection | null = null;
  const fillSavedOptions = () => {
    const target = saved?.alias === alias.value.trim() ? saved : null;
    socket.defaultValue = target?.socketPath ?? "";
    publicKey.defaultValue = target?.publicKey ?? "";
  };
  alias.addEventListener("input", fillSavedOptions);
  form.addEventListener("input", explain);
  explain();
  const initialized = invoke<WorkspaceHostSelection | null>(
    "remote.target",
    {},
    { reportError: false },
  )
    .catch(() => null)
    .then((target) => {
      if (!dialog.open || !target) return;
      saved = target;
      alias.defaultValue = target.alias;
      fillSavedOptions();
      explain();
    });
  let connecting = false;
  let connectingToHost = false;
  const cancel = () => {
    if (connectingToHost)
      void invoke("remote.cancel", {}, { reportError: false });
    dialog.close();
    restoreFocus();
  };
  dialog.oncancel = (event) => {
    event.preventDefault();
    cancel();
  };
  const cancelButton = actionButton("Cancel", async () => cancel());
  cancelButton.classList.add("quiet");
  const connect = uiButton("Connect", "primary");
  connect.type = "submit";
  connect.setAttribute("form", form.id);
  actions.append(cancelButton, connect);
  dialog.onclose = () => dialog.remove();
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (connecting) return;
    connecting = true;
    connect.disabled = true;
    connect.setAttribute("aria-busy", "true");
    dialog.querySelector(".action-error")?.remove();
    try {
      await initialized;
      if (!dialog.open) return;
      const target = {
        alias: alias.value.trim(),
        socketPath: socket.value.trim() || undefined,
        publicKey: publicKey.value.trim() || undefined,
      };
      connectingToHost = true;
      const connection = await invoke<WorkspaceConnection>(
        "workspace.connect",
        target,
        { reportError: false },
      );
      if (dialog.open) {
        dialog.close();
        afterConnect(connection, Boolean(target.publicKey));
      }
    } catch (error) {
      if (dialog.open) showActionError(error, dialog);
    } finally {
      connectingToHost = false;
      connecting = false;
      connect.disabled = false;
      connect.removeAttribute("aria-busy");
    }
  };
  document.body.append(dialog);
  dialog.showModal();
  alias.focus();
}

// Recover only the existing link. The caller owns cancellation and rechecks
// the original destination and receipt before repeating any operation.
export async function reconnectWhilePending(
  invoke: Invoke,
  workspace: string,
  alias: string,
  pending: () => boolean,
  retry: (error: unknown) => boolean = (error) =>
    error instanceof WorkspaceHostError && error.retryable,
) {
  await retryWorkspaceConnection(
    () =>
      invoke(
        "remote.reconnect-current",
        { workspace, alias },
        { reportError: false },
      ),
    pending,
    retry,
  );
}
