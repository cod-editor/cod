import { dialogRegions, dialogSurface, selectField } from "../ui-kit";
import {
  sitePermissionNames,
  type SitePolicy,
  type SiteRequest,
} from "../browser/permission-types";
import type { Invoke } from "./contracts";
import { actionButton, showActionError } from "./action-feedback";
export function sitePermissionRequest(request: SiteRequest, invoke: Invoke) {
  const title = "Site permission request";
  const dialog = dialogSurface(title);
  dialog.classList.add("site-permission-request");
  const { header, body, actions } = dialogRegions(dialog, title);
  const heading = header.querySelector("h2")!;
  heading.tabIndex = -1;
  heading.autofocus = true;
  const message = document.createElement("p");
  message.id = `site-permission-${request.id}`;
  dialog.setAttribute("aria-describedby", message.id);
  const names = request.permissions
    .map((key) => sitePermissionNames[key].toLowerCase())
    .join(" and ");
  const action = request.permissions.some(
    (key) => key === "clipboard-read" || key === "clipboard-sanitized-write",
  )
    ? names
    : `use ${names}`;
  message.textContent = `${request.origin} wants to ${action}${request.topOrigin !== request.origin ? ` inside ${request.topOrigin}` : ""}.`;
  body.append(message);
  let answering = false;
  const decide = async (decision: string) => {
    if (answering) return;
    answering = true;
    dialog.setAttribute("aria-busy", "true");
    body.querySelector(".action-error")?.remove();
    try {
      await invoke(
        "browser.permission-answer",
        { requestId: request.id, decision },
        { reportError: false },
      );
    } catch (error) {
      answering = false;
      dialog.removeAttribute("aria-busy");
      showActionError(error, dialog);
    }
  };
  for (const [decision, label] of [
    ["allow-once", "Allow once"],
    ["allow", "Always allow"],
    ["block", "Block"],
  ])
    actions.append(actionButton(label, () => decide(decision)));
  dialog.oncancel = (event) => {
    event.preventDefault();
    void decide("dismiss");
  };
  return dialog;
}
export async function sitePermissions(invoke: Invoke, url?: string) {
  const policies = await invoke<SitePolicy[]>("browser.permissions", {});
  const dialog = dialogSurface("Site permissions");
  dialog.classList.add("site-permissions");
  const { body, actions } = dialogRegions(dialog, "Site permissions");
  let currentOrigin: string | undefined;
  try {
    const parsed = new URL(url ?? "");
    if (/^https?:$/.test(parsed.protocol)) currentOrigin = parsed.origin;
  } catch {}
  const pairs = new Map<string, { origin: string; topOrigin: string }>();
  if (currentOrigin)
    pairs.set(JSON.stringify([currentOrigin, currentOrigin]), {
      origin: currentOrigin,
      topOrigin: currentOrigin,
    });
  for (const policy of policies)
    if (!currentOrigin || policy.topOrigin === currentOrigin)
      pairs.set(JSON.stringify([policy.origin, policy.topOrigin]), policy);
  for (const { origin, topOrigin } of pairs.values()) {
    const heading = document.createElement("h3");
    heading.textContent =
      origin === topOrigin ? origin : `${origin} inside ${topOrigin}`;
    body.append(heading);
    for (const [permission, name] of Object.entries(sitePermissionNames)) {
      const label = document.createElement("label");
      label.className = "setting-row";
      label.textContent = name;
      const select = document.createElement("select");
      select.setAttribute("aria-label", `${name} for ${origin}`);
      select.append(
        new Option("Ask", "ask"),
        new Option("Allow", "allow"),
        new Option("Block", "block"),
      );
      const currentDecision = (entries: SitePolicy[]) =>
        entries.find(
          (item) =>
            item.origin === origin &&
            item.topOrigin === topOrigin &&
            item.permission === permission,
        )?.decision ?? "ask";
      let committed: string = currentDecision(policies);
      select.value = committed;
      let revision = 0;
      let committedRevision = 0;
      const row = document.createElement("div");
      select.onchange = async () => {
        const attempt = ++revision;
        const decision = select.value;
        row.querySelector(".action-error")?.remove();
        try {
          await invoke(
            "browser.permission-set",
            { origin, topOrigin, permission, decision },
            { reportError: false },
          );
          if (attempt > committedRevision) {
            committed = decision;
            committedRevision = attempt;
          }
        } catch (error) {
          if (attempt !== revision || !dialog.open) return;
          const latest = await invoke<SitePolicy[]>(
            "browser.permissions",
            {},
            { reportError: false },
          ).catch(() => undefined);
          if (attempt !== revision || !dialog.open) return;
          if (latest) committed = currentDecision(latest);
          committedRevision = attempt;
          select.value = committed;
          showActionError(error, row);
        }
      };
      label.append(selectField(select));
      row.append(label);
      body.append(row);
    }
  }
  const note = document.createElement("p");
  note.textContent = pairs.size
    ? "Changes apply to new requests. Reload the page to apply them to an active session."
    : "No saved site permissions.";
  note.className = "picker-empty";
  body.append(note);
  const done = actionButton("Done", async () => dialog.close());
  actions.append(done);
  (body.querySelector("select") ?? done).autofocus = true;
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  dialog.showModal();
}
