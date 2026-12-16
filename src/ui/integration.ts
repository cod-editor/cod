import { actionRow, dialogSurface, textField, uiButton } from "../ui-kit";
import { providerLabels } from "../providers/types";
import { formField } from "./form-field";
import { readPreference, writePreference } from "./preferences";
import type { Invoke } from "./contracts";
import type { HookChanges, IntegrationPreview } from "../agent-plugin";
type Host = import("../types").AppState["remoteWorkspace"];
type Preview = IntegrationPreview & { backups?: string[] };
export interface IntegrationProfile {
  provider: IntegrationPreview["provider"];
  profilePath: string;
  installed: boolean;
  workflow?: IntegrationPreview["workflow"];
  linked?: boolean;
  error?: string;
}
export function createIntegrationSetup(
  invoke: Invoke,
  invalidate: () => void,
  host: () => Host,
) {
  let reconcile: (() => void) | undefined;
  let profiles: IntegrationProfile[] = [];
  const declined = new Set(
    readPreference<string[]>("integration-declined", []),
  );
  const key = (profile: IntegrationProfile) =>
    `${profile.provider}:${profile.profilePath}`;
  const refresh = async () => {
    profiles = await invoke<IntegrationProfile[]>(
      "agent-integration.profiles",
      {},
      { reportError: false },
    );
    invalidate();
    return profiles;
  };
  void refresh().catch(() => undefined);
  function open(provider = "codex", linux = false) {
    reconcile = integrationDialog(
      invoke,
      provider,
      linux,
      host,
      refresh,
      () => {
        reconcile = undefined;
      },
      (result) => {
        if (result.linkedSettings) {
          declined.add(`${result.provider}:${result.profilePath}`);
          writePreference("integration-declined", [...declined]);
        }
        void refresh().catch(() => undefined);
      },
    );
  }
  function offer(provider: string): HTMLElement | undefined {
    const profile = profiles.find((p) => p.provider === provider);
    if (
      !profile ||
      profile.workflow === "native" ||
      profile.installed ||
      declined.has(key(profile))
    )
      return;
    const host = document.createElement("section");
    host.className = "integration-offer";
    host.dataset.focusKey = key(profile);
    host.setAttribute("aria-label", "Agent setup");
    const title = document.createElement("strong");
    title.textContent = `Connect ${providerLabels[profile.provider]} to Cod`;
    const text = document.createElement("p");
    text.textContent = profile.linked
      ? "Review your linked Claude settings before adding the Cod hooks."
      : "Add Cod's workspace commands and status hooks to your agent profile.";
    const setup = uiButton("Set up integration", "primary");
    setup.onclick = () => open(provider);
    const skip = uiButton("Not now", "quiet");
    skip.onclick = () => {
      declined.add(key(profile));
      writePreference("integration-declined", [...declined]);
      invalidate();
    };
    host.append(title, text, actionRow(setup, skip));
    return host;
  }
  return { open, offer, reconcile: () => reconcile?.() };
}
function integrationDialog(
  invoke: Invoke,
  initialProvider: string,
  initialLinux: boolean,
  host: () => Host,
  refresh: () => Promise<IntegrationProfile[]>,
  closed: () => void,
  installed: (result: Preview) => void,
) {
  const dialog = dialogSurface("Agent integration");
  dialog.className = "integration-dialog";
  const title = document.createElement("h2");
  title.textContent = "Agent integration";
  const form = document.createElement("form");
  const provider = document.createElement("select");
  provider.setAttribute("aria-label", "Provider");
  for (const id of ["codex", "claude", "kimi"] as const)
    provider.add(new Option(providerLabels[id], id));
  provider.value = initialProvider;
  const machine = document.createElement("select");
  machine.setAttribute("aria-label", "Machine");
  machine.add(new Option("This computer", "local"));
  const machineName = () =>
    host() ? "Linux · " + host()!.alias : "Linux (offline)";
  const remote = new Option(machineName(), "linux");
  machine.add(remote);
  machine.value = initialLinux ? "linux" : "local";
  const machineField = formField("Machine", machine);
  const target = document.createElement("div");
  target.className = "integration-target";
  target.append(machineField, formField("Provider", provider));
  const linux = () => machine.value === "linux";
  const workflow = document.createElement("select");
  workflow.setAttribute("aria-label", "Workflow");
  workflow.add(new Option("Cod workflow", "bundled"));
  workflow.add(new Option("Provider only", "native"));
  const selection = formField("Workflow", workflow);
  const current = selection.querySelector(".field-label")!;
  const hint = document.createElement("p");
  hint.className = "integration-hint";
  const other = uiButton("Other profile…", "quiet");
  let custom = false,
    owner: IntegrationProfile | undefined;
  const path = textField();
  path.setAttribute("aria-label", "Agent profile directory");
  path.required = true;
  path.readOnly = true;
  path.placeholder = "Absolute path to the agent profile";
  const label = formField("Agent profile directory", path);
  const profileLabel = label.querySelector(".field-label")!;
  const profile = document.createElement("div");
  profile.className = "integration-profile";
  profile.append(label, other);
  const status = document.createElement("div");
  status.className = "integration-status";
  status.setAttribute("role", "status");
  const previewHost = document.createElement("div");
  previewHost.className = "integration-preview";
  const trust = document.createElement("p");
  trust.className = "integration-trust";
  const cancel = uiButton("Cancel");
  cancel.onclick = () => dialog.close();
  const submit = uiButton("Preview changes", "primary");
  submit.type = "submit";
  form.append(
    target,
    profile,
    selection,
    hint,
    status,
    previewHost,
    trust,
    actionRow(cancel, submit),
  );
  dialog.append(title, form);
  document.body.append(dialog);
  dialog.onclose = () => {
    closed();
    dialog.remove();
  };
  let preview: Preview | undefined,
    generation = 0,
    busy = false;
  const reset = () => {
    preview = undefined;
    generation++;
    previewHost.replaceChildren();
    status.textContent = "";
    trust.textContent = "";
    submit.textContent = "Preview changes";
    submit.hidden = false;
    cancel.textContent = "Cancel";
  };
  const describe = () => {
    current.textContent =
      !owner || owner.error
        ? "Workflow"
        : owner.workflow === "native"
          ? "Workflow · Currently provider only"
          : owner.installed
            ? "Workflow · Currently Cod workflow"
            : owner.linked || "linkedSettings" in owner
              ? "Workflow · Review linked settings"
              : "Workflow · Cod workflow needs setup";
    hint.textContent = custom
      ? "Installing here does not change this computer’s workflow."
      : selection.hidden
        ? ""
        : workflow.value === "native"
          ? "Use native replies. Your own hooks and plugins stay in place."
          : "Use Cod messaging and status hooks. Your own hooks stay in place.";
  };
  path.oninput = reset;
  workflow.onchange = () => {
    reset();
    describe();
  };
  function showOwner(value: IntegrationProfile) {
    owner = value;
    path.value = value.profilePath;
    path.title = value.profilePath;
    workflow.value = value.workflow ?? "bundled";
    workflow.disabled = false;
    submit.disabled = false;
    status.textContent = value.error ?? "";
    describe();
  }
  async function load() {
    reset();
    const version = generation;
    owner = undefined;
    custom = false;
    other.textContent = "Other profile…";
    other.hidden = linux() || provider.value === "kimi";
    profileLabel.textContent = linux()
      ? "Agent profile on Linux"
      : "Agent profile on this computer";
    path.readOnly = provider.value !== "kimi" || linux();
    path.value = path.title = "";
    selection.hidden = provider.value === "kimi";
    workflow.disabled = submit.disabled = true;
    describe();
    if (
      linux() &&
      (!host()?.connected || !host()?.reviewAccess || provider.value === "kimi")
    ) {
      status.textContent = !host()?.connected
        ? "Reconnect to the Linux workspace to manage its profile."
        : !host()?.reviewAccess
          ? "Pair this desktop with Linux to manage its profile."
          : "Workflow selection is available for Codex and Claude Code.";
      return;
    }
    status.textContent = "Reading profiles...";
    try {
      const result = linux()
        ? await invoke<IntegrationPreview>(
            "agent-integration.workflow",
            {
              provider: provider.value,
              location: "linux",
              workflow: "bundled",
            },
            { reportError: false },
          )
        : (await refresh()).find((p) => p.provider === provider.value);
      if (version !== generation || !dialog.open) return;
      if (!result) throw new Error("Could not read the provider profile.");
      showOwner(result);
    } catch (error) {
      if (version === generation)
        status.textContent =
          error instanceof Error ? error.message : String(error);
    }
  }
  machine.onchange = provider.onchange = load;
  other.onclick = () => {
    if (custom) {
      void load();
      return;
    }
    reset();
    other.textContent = "Owner profile";
    custom = true;
    selection.hidden = true;
    profileLabel.textContent = "Other local profile";
    path.readOnly = false;
    path.value = path.title = "";
    submit.disabled = false;
    describe();
    path.focus();
  };
  const hostKey = () =>
    JSON.stringify([host()?.alias, host()?.connected, host()?.reviewAccess]);
  let previousHost = "";
  const reconcile = () => {
    const key = hostKey();
    if (previousHost === key) return;
    const initial = !previousHost;
    previousHost = key;
    machineField.hidden = !host() && !linux();
    if (remote.textContent !== machineName()) {
      const selected = machine.value;
      remote.textContent = machineName();
      machine.selectedIndex = -1;
      machine.value = selected;
    }
    if (initial || linux()) void load();
  };
  const renderHooks = (target: HTMLElement, review: HookChanges) => {
    for (const { label, entries } of [
      { label: "Remove old Cod entries", entries: review.remove },
      { label: "Add Cod entries", entries: review.add },
    ]) {
      if (!Object.keys(entries).length) continue;
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = label;
      const code = document.createElement("pre");
      code.textContent = JSON.stringify(entries, null, 2);
      details.append(summary, code);
      target.append(details);
    }
  };
  const renderFiles = (result: Preview) => {
    const changes = document.createElement("details");
    changes.className = "integration-changes";
    const changesTitle = document.createElement("summary");
    changesTitle.textContent = `Review ${result.changes.length} file changes`;
    changes.append(changesTitle);
    for (const change of result.changes) {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      const create = "hooks" in change ? change.create : change.before === null;
      summary.textContent = `${create ? "Create" : "Update"} ${change.path.startsWith(result.profilePath + "/") ? change.path.slice(result.profilePath.length + 1) : change.path}`;
      summary.title = change.path;
      if ("hooks" in change) {
        details.append(summary);
        if (
          Object.keys(change.hooks.add).length ||
          Object.keys(change.hooks.remove).length
        ) {
          renderHooks(details, change.hooks);
        } else {
          const caption = document.createElement("div");
          caption.className = "change-caption";
          caption.textContent = "The Cod hooks already match.";
          details.append(caption);
        }
        changes.append(details);
        continue;
      }
      const code = document.createElement("pre");
      code.textContent = change.after;
      const caption = document.createElement("div");
      caption.className = "change-caption";
      caption.textContent = "Proposed contents";
      details.append(summary, caption, code);
      if (change.before !== null) {
        const before = document.createElement("details");
        const beforeTitle = document.createElement("summary");
        beforeTitle.textContent = "Current contents";
        const beforeCode = document.createElement("pre");
        beforeCode.textContent = change.before;
        before.append(beforeTitle, beforeCode);
        details.append(before);
      }
      changes.append(details);
    }
    previewHost.append(changes);
  };
  const renderLinked = (result: Preview) => {
    const linked = result.linkedSettings!;
    const target = document.createElement("p");
    target.className = "integration-linked-target";
    target.textContent = "Linked settings target";
    const targetPath = document.createElement("code");
    targetPath.textContent = linked.target;
    targetPath.title = linked.path;
    target.append(document.createElement("br"), targetPath);
    previewHost.replaceChildren(target);
    trust.textContent = "";
    const review = linked.review;
    if (!review) {
      status.textContent = "Review the target before viewing the Cod hooks.";
      submit.textContent = "Review linked settings";
      return;
    }
    if (result.installed) {
      status.textContent = "Integration is installed.";
      submit.hidden = true;
      cancel.textContent = "Done";
      trust.textContent = result.trustInstructions;
      if (!custom && owner) {
        owner.installed = true;
        describe();
      }
      installed(result);
      return;
    }
    status.textContent = "Review the changes before applying.";
    const instructions = document.createElement("p");
    instructions.textContent =
      "Cod will update the target and keep a private backup. The settings link and your other hooks stay in place.";
    if (Object.keys(review.add).length || Object.keys(review.remove).length) {
      previewHost.append(instructions);
      renderHooks(previewHost, review);
    } else {
      instructions.textContent =
        "The linked hook entries already match. Only the Cod files below will change.";
      previewHost.append(instructions);
    }
    if (result.changes.length) renderFiles(result);
    submit.textContent = "Apply changes";
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (busy || submit.disabled || submit.hidden) return;
    const submittedWithFocus = document.activeElement === submit;
    const linked = preview?.linkedSettings;
    const apply =
      preview && !preview.installed && (!linked || linked.review)
        ? preview
        : undefined;
    const switching =
      !selection.hidden &&
      (linux() || workflow.value === "native" || owner?.workflow === "native");
    busy = true;
    const controls = [submit, provider, machine, workflow, other, path];
    for (const control of controls) control.disabled = true;
    submit.setAttribute("aria-busy", "true");
    const version = generation;
    try {
      status.textContent = apply ? "Applying changes..." : "Reading profile...";
      previewHost.replaceChildren();
      const result = await invoke<Preview>(
        switching
          ? "agent-integration.workflow"
          : apply
            ? "agent-integration.install"
            : "agent-integration.inspect",
        {
          provider: provider.value,
          ...(switching
            ? { location: machine.value, workflow: workflow.value }
            : { profilePath: path.value }),
          ...(apply && { expectedPreviewHash: apply.previewHash }),
          ...(linked && { expectedLinkedTargetHash: linked.identity }),
        },
        { reportError: false },
      );
      if (version !== generation || !dialog.open) return;
      preview = result;
      if (switching) {
        if (
          result.profilePath !== path.value ||
          (!apply && result.workflow !== (owner?.workflow ?? "bundled"))
        ) {
          reset();
          showOwner(result);
          status.textContent = "The owner profile changed. Review it again.";
          return;
        }
        if (result.linkedSettings) {
          if (!result.linkedSettings.review) {
            renderLinked(result);
            return;
          }
          const target = document.createElement("p");
          target.className = "integration-linked-target";
          target.textContent =
            "Linked settings target: " + result.linkedSettings.target;
          previewHost.append(target);
        }
        const native = workflow.value === "native";
        if (!result.installed) {
          status.textContent = "Review the changes before applying.";
          if (result.hooks) {
            renderHooks(previewHost, result.hooks);
            if (
              Object.keys(result.hooks.remove).length ||
              Object.keys(result.hooks.add).length
            )
              trust.textContent =
                "Cod backs up existing settings before changing its hook entries.";
            else if (native)
              status.textContent =
                "Only the workflow changes. No hook entries will be removed.";
          }
          submit.textContent = native
            ? "Use provider only"
            : owner?.workflow === "native"
              ? "Restore Cod workflow"
              : "Install integration";
        } else {
          showOwner(result);
          status.textContent = native
            ? "Provider only is selected."
            : apply
              ? "Integration installed."
              : "Integration is installed.";
          trust.textContent = native ? "" : result.trustInstructions;
          submit.hidden = true;
          cancel.textContent = "Done";
          if (!linux()) installed(result);
        }
        hint.textContent =
          "Applies to new chats and existing chats on their next idle start. Chat history stays in place.";
      } else if (result.linkedSettings) {
        renderLinked(result);
      } else {
        status.textContent = result.installed
          ? apply
            ? "Integration installed."
            : "Integration is installed."
          : `${result.changes.length} files will be updated.`;
        if (!apply) {
          const description = document.createElement("p");
          description.className = "integration-summary";
          description.textContent =
            "Adds Cod's workspace skill and task-status hooks to this provider profile. Existing unrelated settings are preserved.";
          previewHost.append(description);
          renderFiles(result);
        }
        trust.textContent = result.trustInstructions;
        submit.textContent = "Install integration";
        submit.hidden = result.installed;
        cancel.textContent = result.installed ? "Done" : "Cancel";
        if (apply) {
          if (!custom && owner) {
            owner.installed = true;
            describe();
          }
          installed(result);
        }
      }
    } catch (error) {
      if (version !== generation) return;
      reset();
      status.textContent =
        error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      submit.removeAttribute("aria-busy");
      for (const control of controls) control.disabled = false;
      workflow.disabled = submit.disabled = !owner && !custom;
      if (
        submittedWithFocus &&
        document.activeElement === document.body &&
        dialog.open
      )
        (submit.hidden ? cancel : submit).focus();
    }
  };
  dialog.showModal();
  reconcile();
  provider.focus();
  return reconcile;
}
