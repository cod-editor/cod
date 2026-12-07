import type {
  RemoteWorkspaceView,
  WorkspaceHostUpdate,
} from "../remote-workspace/protocol";
import { dialogRegions, dialogSurface } from "../ui-kit";
import { actionButton, showActionError } from "./action-feedback";
import type { Invoke } from "./contracts";

export const hostUpdateRequired =
  "Update the Linux workspace host to send messages.";

export function needsLinuxHostUpdate(host: RemoteWorkspaceView | undefined) {
  return host?.chatReady === false;
}

export function linuxHostUpdateButton(
  alias: string,
  invoke: Invoke,
  saveDraft: () => Promise<void>,
  restoreFocus: () => void,
): HTMLButtonElement {
  return actionButton("Review host update", async () => {
    const dialog = dialogSurface("Linux host update");
    const { body, actions } = dialogRegions(dialog, "Linux host update");
    const status = document.createElement("p");
    status.setAttribute("role", "status");
    const instructions = document.createElement("p");
    body.append(status, instructions);
    const update = actionButton("Restart host and reconnect", async () => {
      if (result?.state !== "staged") return;
      await saveDraft();
      status.textContent = `Restarting the workspace host on ${alias}…`;
      instructions.textContent = "";
      recheck.hidden = true;
      try {
        const refreshed = await invoke<WorkspaceHostUpdate>(
          "remote.activate-update",
          { alias, build: result.build },
          { reportError: false },
        );
        show(refreshed);
      } catch (error) {
        status.textContent = "";
        update.hidden = true;
        result = undefined;
        throw error;
      } finally {
        recheck.hidden = false;
      }
    });
    update.classList.add("primary");
    const guide = actionButton("Open host setup guide", async () => {
      await invoke(
        "browser.open-external",
        {
          url: "https://github.com/cod-editor/cod#linux-workspace-host",
        },
        { reportError: false },
      );
    });
    const close = actionButton("Close", async () => dialog.close());
    const recheck = actionButton("Check again", async () => check());
    actions.append(close, guide, recheck, update);
    let result: WorkspaceHostUpdate | undefined;
    function show(value: WorkspaceHostUpdate) {
      result = value;
      update.hidden =
        value.state !== "staged" || !!(value.agents || value.terminals);
      guide.hidden =
        value.state !== "installer-required" &&
        value.state !== "legacy-profile";
      switch (value.state) {
        case "installer-required":
          status.textContent = `Stage the workspace host update on ${alias}.`;
          instructions.textContent =
            "Use the host installer from the Cod checkout on Linux, then check again here.";
          break;
        case "legacy-profile":
          status.textContent = `The saved workspace profile on ${alias} needs a one-time conversion.`;
          instructions.textContent =
            "Back up and convert the profile before restarting the host.";
          break;
        case "staged":
          status.textContent = `The update is staged on ${alias}.`;
          const activities = [
            value.agents &&
              `${value.agents} active agent ${value.agents === 1 ? "session" : "sessions"}`,
            value.terminals &&
              `${value.terminals} running ${value.terminals === 1 ? "terminal" : "terminals"}`,
          ].filter(Boolean);
          instructions.textContent = activities.length
            ? `The host is busy. Finish ${activities.join(" and ")} before restarting.`
            : "Restart to activate this update. Cod checks for active work again and keeps your saved draft. Avoid starting work from another client until Cod reconnects.";
          break;
        case "current":
          dialog.close();
          break;
      }
    }
    async function check() {
      update.hidden = guide.hidden = true;
      status.textContent = `Checking ${alias}…`;
      instructions.textContent = "";
      try {
        const value = await invoke<WorkspaceHostUpdate>(
          "remote.update-status",
          { alias },
          { reportError: false },
        );
        if (dialog.open) show(value);
      } catch (error) {
        status.textContent = "";
        throw error;
      }
    }
    dialog.onclose = () => {
      dialog.remove();
      restoreFocus();
    };
    document.body.append(dialog);
    dialog.showModal();
    close.focus();
    await check().catch((error) => {
      if (dialog.open) showActionError(error, dialog);
    });
  });
}
