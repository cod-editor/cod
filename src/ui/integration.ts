import { textField } from "../ui-kit";
import { formField } from "./form-field";
import { readPreference, writePreference } from "./preferences";
import type { Invoke } from "./contracts";
import type { HookChanges, IntegrationPreview } from "../agent-plugin";
type Preview = IntegrationPreview & { backups?: string[] };
export interface IntegrationProfile {
  provider: string;
  profilePath: string;
  exists: boolean;
  installed: boolean;
  linked?: boolean;
  error?: string;
}
export function createIntegrationSetup(invoke: Invoke, invalidate: () => void) {
  let profiles: IntegrationProfile[] = [];
  const declined = new Set(
    readPreference<string[]>("integration-declined", []),
  );
  const key = (profile: IntegrationProfile) =>
    `${profile.provider}:${profile.profilePath}`;
  const refresh = () =>
    invoke<IntegrationProfile[]>(
      "agent-integration.profiles",
      {},
      { reportError: false },
    )
      .then((value) => {
        profiles = value;
        invalidate();
      })
      .catch(() => undefined);
  void refresh();
  function open(provider = "codex") {
    integrationDialog(
      invoke,
      profiles.find((p) => p.provider === provider),
      (result) => {
        if (result.linkedSettings) {
          declined.add(`${result.provider}:${result.profilePath}`);
          writePreference("integration-declined", [...declined]);
        }
        void refresh();
      },
    );
  }
  function offer(provider: string): HTMLElement | undefined {
    const profile = profiles.find((p) => p.provider === provider);
    if (!profile || profile.installed || declined.has(key(profile))) return;
    const host = document.createElement("section");
    host.className = "integration-offer";
    host.dataset.focusKey = key(profile);
    host.setAttribute("aria-label", "Agent setup");
    const title = document.createElement("strong");
    title.textContent = `Connect ${provider === "codex" ? "Codex" : provider === "kimi" ? "Kimi" : "Claude Code"} to Cod`;
    const text = document.createElement("p");
    text.textContent = profile.linked
      ? "Review your linked Claude settings before adding the Cod hooks."
      : "Add Cod's workspace commands and status hooks to your agent profile.";
    const actions = document.createElement("div");
    actions.className = "setup-actions";
    const setup = document.createElement("button");
    setup.type = "button";
    setup.textContent = "Set up integration";
    setup.className = "primary";
    setup.onclick = () => open(provider);
    const skip = document.createElement("button");
    skip.type = "button";
    skip.textContent = "Not now";
    skip.onclick = () => {
      declined.add(key(profile));
      writePreference("integration-declined", [...declined]);
      invalidate();
    };
    actions.append(setup, skip);
    host.append(title, text, actions);
    return host;
  }
  return { open, offer };
}
export function integrationDialog(
  invoke: Invoke,
  initial?: IntegrationProfile,
  installed?: (result: Preview) => void,
): void {
  const dialog = document.createElement("dialog");
  dialog.className = "integration-dialog";
  dialog.setAttribute("aria-label", "Install agent integration");
  const title = document.createElement("h2");
  title.textContent = "Agent integration";
  const form = document.createElement("form");
  const provider = document.createElement("select");
  provider.setAttribute("aria-label", "Provider");
  provider.append(
    new Option("Codex", "codex"),
    new Option("Claude Code", "claude"),
    new Option("Kimi", "kimi"),
  );
  provider.value = initial?.provider ?? "codex";
  const path = textField();
  path.setAttribute("aria-label", "Agent profile directory");
  path.required = true;
  path.value = initial?.profilePath ?? "";
  path.placeholder = "Absolute path to the agent profile";
  const label = formField("Agent profile directory", path);
  const status = document.createElement("div");
  status.className = "integration-status";
  status.setAttribute("role", "status");
  const previewHost = document.createElement("div");
  previewHost.className = "integration-preview";
  const trust = document.createElement("p");
  trust.className = "integration-trust";
  const actions = document.createElement("div");
  actions.className = "dialog-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancel";
  cancel.onclick = () => dialog.close();
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.textContent = "Preview changes";
  submit.className = "primary";
  actions.append(cancel, submit);
  form.append(
    formField("Provider", provider),
    label,
    status,
    previewHost,
    trust,
    actions,
  );
  dialog.append(title, form);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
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
  path.oninput = reset;
  provider.onchange = () => {
    reset();
    const current = generation;
    status.textContent = "Reading profiles...";
    void invoke<IntegrationProfile[]>(
      "agent-integration.profiles",
      {},
      { reportError: false },
    )
      .then((profiles) => {
        if (current !== generation) return;
        path.value =
          profiles.find((p) => p.provider === provider.value)?.profilePath ??
          "";
        status.textContent = "";
      })
      .catch((error) => {
        status.textContent =
          error instanceof Error ? error.message : String(error);
      });
  };
  if (!initial) provider.onchange(new Event("change"));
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
      installed?.(result);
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
    if (busy) return;
    const submittedWithFocus = document.activeElement === submit;
    const linkedSubmission = Boolean(preview?.linkedSettings);
    busy = true;
    submit.disabled = true;
    submit.setAttribute("aria-busy", "true");
    provider.disabled = true;
    path.disabled = true;
    const current = generation;
    try {
      const linked = preview?.linkedSettings;
      if (preview && !preview.installed && (!linked || linked.review)) {
        status.textContent = linked
          ? "Applying changes..."
          : "Installing integration...";
        const result = await invoke<Preview>(
          "agent-integration.install",
          {
            provider: preview.provider,
            profilePath: preview.profilePath,
            expectedPreviewHash: preview.previewHash,
            ...(linked ? { expectedLinkedTargetHash: linked.identity } : {}),
          },
          { reportError: false },
        );
        preview = result;
        if (result.linkedSettings) {
          renderLinked(result);
          return;
        }
        status.textContent = "Integration installed.";
        previewHost.replaceChildren();
        trust.textContent = result.trustInstructions;
        submit.hidden = true;
        cancel.textContent = "Done";
        installed?.(result);
      } else {
        status.textContent = "Reading profile...";
        previewHost.replaceChildren();
        const result = await invoke<Preview>(
          "agent-integration.inspect",
          {
            provider: provider.value,
            profilePath: path.value,
            ...(linked && !linked.review
              ? { expectedLinkedTargetHash: linked.identity }
              : {}),
          },
          { reportError: false },
        );
        if (current !== generation) return;
        preview = result;
        if (result.linkedSettings) {
          renderLinked(result);
          return;
        }
        status.textContent = result.installed
          ? "Integration is installed."
          : `${result.changes.length} files will be updated.`;
        const description = document.createElement("p");
        description.className = "integration-summary";
        description.textContent =
          "Adds Cod's workspace skill and task-status hooks to this provider profile. Existing unrelated settings are preserved.";
        previewHost.append(description);
        renderFiles(result);
        trust.textContent = result.trustInstructions;
        submit.textContent = "Install integration";
        submit.hidden = result.installed;
        cancel.textContent = result.installed ? "Done" : "Cancel";
      }
    } catch (error) {
      if (preview?.linkedSettings || preview?.provider === "claude") reset();
      status.textContent =
        error instanceof Error ? error.message : String(error);
    } finally {
      busy = false;
      submit.disabled = false;
      submit.removeAttribute("aria-busy");
      provider.disabled = false;
      path.disabled = false;
      if (
        (linkedSubmission || preview?.linkedSettings) &&
        submittedWithFocus &&
        document.activeElement === document.body &&
        dialog.open
      )
        (submit.hidden ? cancel : submit).focus();
    }
  };
  dialog.showModal();
  path.focus();
}
