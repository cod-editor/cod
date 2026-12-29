import { contextBridge, ipcRenderer } from "electron";
const argument = (name: string) =>
  process.argv
    .find((value) => value.startsWith(`--${name}=`))
    ?.slice(name.length + 3);
const channel = argument("cod-page-channel"),
  host = argument("cod-page-host"),
  entry = argument("cod-page-entry");
const requiresActivation = argument("cod-page-activation") === "true";
if (
  process.isMainFrame &&
  channel &&
  location.protocol === "cod-artifact:" &&
  location.host === host &&
  location.pathname === entry
) {
  // Follow actual anchor activations only. Scripts retain no popup capability.
  const followLink = (event: MouseEvent) => {
    if (
      !event.isTrusted ||
      event.defaultPrevented ||
      event.altKey ||
      event.button !== (event.type === "auxclick" ? 1 : 0)
    )
      return;
    const link = event
      .composedPath()
      .find((node) => node instanceof HTMLAnchorElement);
    if (
      !link ||
      link.hasAttribute("download") ||
      !["http:", "https:"].includes(link.protocol)
    )
      return;
    event.preventDefault();
    const focus = event.button === 0 && !event.ctrlKey && !event.metaKey;
    void ipcRenderer
      .invoke(channel, { type: "link", url: link.href, focus })
      .catch(() => undefined);
  };
  window.addEventListener("click", followLink);
  window.addEventListener("auxclick", followLink);

  let locked = false;
  let submitting = false;
  let receipt: string | null = null;
  let activatedUntil = 0;
  if (requiresActivation) {
    document.addEventListener(
      "click",
      (event) => {
        if (
          event.isTrusted &&
          event.target instanceof Element &&
          event.target.closest(
            "button, input[type=submit], input[type=image], [role=button]",
          )
        )
          activatedUntil = performance.now() + 1000;
      },
      true,
    );
    document.addEventListener(
      "keydown",
      (event) => {
        if (
          event.isTrusted &&
          event.key === "Enter" &&
          event.target instanceof Element &&
          event.target.closest("input, button")
        )
          activatedUntil = performance.now() + 1000;
      },
      true,
    );
  }
  const applyLock = (state: string | null) => {
    locked = state !== null;
    for (const element of document.querySelectorAll<
      | HTMLInputElement
      | HTMLButtonElement
      | HTMLTextAreaElement
      | HTMLSelectElement
    >("input,button,textarea,select")) {
      if (locked) {
        if (!element.disabled) {
          element.dataset.codDisabled = "true";
          element.disabled = true;
        }
      } else if (element.dataset.codDisabled) {
        element.disabled = false;
        delete element.dataset.codDisabled;
      }
    }
    document.documentElement.dataset.codSubmission = state ?? "";
  };
  new MutationObserver(() => {
    if (locked)
      applyLock(document.documentElement.dataset.codSubmission || "sending");
  }).observe(document, { childList: true, subtree: true });
  ipcRenderer.on("cod:page-submission", (_event, state: string | null) => {
    receipt = state;
    if (state || !submitting) applyLock(state);
  });
  contextBridge.exposeInMainWorld("codPage", {
    submit: async (payload: unknown) => {
      if (locked)
        return {
          ok: false,
          error:
            "This page response is already submitted or awaiting confirmation.",
        };
      if (
        requiresActivation &&
        (!navigator.userActivation.isActive ||
          activatedUntil <= performance.now())
      )
        return { ok: false, error: "Submit the form using its controls." };
      activatedUntil = 0;
      submitting = true;
      applyLock("sending");
      try {
        const result = await ipcRenderer.invoke(channel, {
          type: "submit",
          payload,
        });
        if (!result?.ok) applyLock(receipt);
        return result;
      } catch {
        applyLock(receipt ?? "uncertain");
        return { ok: false, error: "Form response could not be submitted." };
      } finally {
        submitting = false;
      }
    },
  });
}
