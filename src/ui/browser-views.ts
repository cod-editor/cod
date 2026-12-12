import { browserLabel } from "./browser-label";
import {
  browserAddress,
  isBrowserFailure,
  isBrowserHome,
} from "../browser/view-state";
import {
  actionRow,
  dismissOnOutsideClick,
  uiSwitch,
  icon,
  textField,
} from "../ui-kit";
import { isInsecureSite } from "../browser/address";
import { createDownloadPanel } from "./browser-downloads";
import {
  downloadProgress,
  downloadRows,
  type DownloadPopup,
} from "../browser/download-presentation";
import { sitePermissionRequest, sitePermissions } from "./browser-permissions";
import type { createFocusManager } from "./focus";
import { addressSuggestions } from "./browser-address";
import type { AppState, BrowserState } from "../types";
import type { AddressSuggestionPopup } from "../browser/address-suggestion-types";
import type { Invoke } from "./contracts";
import { createBrowserHome } from "./browser-home";

function untrustedCertificate(record: BrowserState): boolean {
  return (
    !record.agentPage &&
    !record.httpFallback &&
    record.url.startsWith("https://") &&
    /\bERR_CERT_(AUTHORITY_INVALID|SELF_SIGNED_LOCAL_NETWORK)\b/.test(
      record.error ?? "",
    )
  );
}

export function createBrowserViews(
  panes: HTMLElement,
  getState: () => AppState,
  invoke: Invoke,
  paneButton: (
    label: string,
    action: () => Promise<unknown>,
  ) => HTMLButtonElement,
  focus: ReturnType<typeof createFocusManager>,
) {
  const browserPanes = new Map<string, HTMLElement>();
  const zoomTimers = new WeakMap<
    HTMLOutputElement,
    ReturnType<typeof setTimeout>
  >();
  const homes = new Map<string, ReturnType<typeof createBrowserHome>>();
  const addressLists = new Map<string, ReturnType<typeof addressSuggestions>>();
  let downloadSequence = 0;
  let openDownloads:
    | {
        anchor: HTMLElement;
        revision: number;
        browserId?: string;
        url?: string;
        workspace: string | null;
        returnFocus: HTMLElement | null;
      }
    | undefined;
  const downloadEvents = new AbortController();
  const downloadPanel = createDownloadPanel(
    (id, action) =>
      invoke("browser.download-action", { id, action }, { reportError: false }),
    () => closeDownloads(true),
  );
  let knownDownloads: Set<string> | undefined;
  let downloadCue = 0;
  let downloadStart = 0;
  let downloadCueTimer: ReturnType<typeof setTimeout> | undefined;
  const downloadAnimations = new WeakMap<HTMLButtonElement, Animation>();
  window.cod.onBrowserSuggestionPick((id, revision, index) =>
    addressLists.get(id)?.pick(revision, index),
  );
  window.cod.onBrowserSuggestionDismiss((id, revision) =>
    addressLists.get(id)?.dismiss(revision),
  );
  window.cod.onBrowserDownloadDismiss((revision, restore) => {
    if (openDownloads?.revision === revision) closeDownloads(restore);
  });
  let browserLayoutPending = false;
  let disposed = false;
  function scheduleBrowserLayout(): void {
    if (browserLayoutPending || disposed) return;
    browserLayoutPending = true;
    requestAnimationFrame(() => {
      browserLayoutPending = false;
      flushBrowserLayout();
    });
  }
  type CaptureSession = {
    dialog: HTMLDialogElement;
    opening: number;
    covered: boolean;
  };
  let nextOpening = 0;
  const backdropDeadline = 100; // Bound capture, decode and the paint handoff.
  let captureSession: CaptureSession | null = null;
  const openShellModal = () =>
    document.querySelector<HTMLDialogElement>("dialog:modal");
  let permissionPrompt:
    | { browserId: string; requestId: string; dialog: HTMLDialogElement }
    | undefined;
  let permissionFocus:
    { browserId: string; origin: ReturnType<typeof focus.capture> } | undefined;
  function activeBrowser() {
    const state = getState();
    const workspace = state.workspaces.find(
      ({ id }) => id === state.activeWorkspaceId,
    );
    return state.browsers.find(
      (browser) =>
        browser.workspaceId === workspace?.id &&
        browser.paneId === workspace?.activePaneId,
    );
  }
  function syncSitePermission(slots: Map<string, HTMLElement>) {
    const browser = activeBrowser();
    const requests =
      browser && slots.has(browser.id) ? browser.permissionRequests : undefined;
    if (permissionPrompt) {
      if (
        permissionPrompt.browserId !== browser?.id ||
        !requests?.some(({ id }) => id === permissionPrompt?.requestId)
      )
        permissionPrompt.dialog.close();
      return;
    }
    const request = requests?.[0];
    if (!request || document.querySelector("dialog[open]")) return;
    if (permissionFocus?.browserId !== request.browserId)
      permissionFocus = {
        browserId: request.browserId,
        origin: document.hasFocus()
          ? focus.capture()
          : { browserId: request.browserId },
      };
    const dialog = sitePermissionRequest(request, invoke);
    permissionPrompt = {
      browserId: request.browserId,
      requestId: request.id,
      dialog,
    };
    dialog.onclose = () => {
      permissionPrompt = undefined;
      dialog.remove();
      const current = activeBrowser();
      const sameBrowser = current?.id === request.browserId;
      if (
        permissionFocus &&
        (!sameBrowser || !current?.permissionRequests?.length)
      ) {
        const { origin } = permissionFocus;
        permissionFocus = undefined;
        if (sameBrowser && !document.querySelector("dialog[open]"))
          focus.restore(origin);
      }
      scheduleBrowserLayout();
    };
    document.body.append(dialog);
    dialog.showModal();
  }
  const backdrops = new Map<
    string,
    { image: HTMLImageElement; pageUrl: string; objectUrl: string }
  >();

  function removeBackdrop(id: string) {
    const backdrop = backdrops.get(id);
    if (!backdrop) return;
    backdrop.image.remove();
    URL.revokeObjectURL(backdrop.objectUrl);
    backdrops.delete(id);
  }

  function visibleSlots() {
    return new Map(
      [...panes.querySelectorAll<HTMLElement>(".browser-content")]
        .filter((element) => !element.hidden && element.getClientRects().length)
        .map((element) => [element.dataset.browserId!, element]),
    );
  }

  function setDownloadButton(button: HTMLButtonElement): void {
    const { count, fraction } = downloadProgress(
      getState().browserDownloads ?? [],
    );
    button.toggleAttribute("data-download-active", count > 0);
    button.toggleAttribute(
      "data-download-indeterminate",
      count > 0 && fraction === undefined,
    );
    if (performance.now() >= downloadCue) {
      button.removeAttribute("data-download-start");
    } else if (button.dataset.downloadStart !== String(downloadStart)) {
      button.dataset.downloadStart = String(downloadStart);
      downloadAnimations.get(button)?.cancel();
      if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
        const glyph = button.querySelector(".icon");
        if (glyph) {
          downloadAnimations.set(
            button,
            glyph.animate(
              [
                { transform: "translateY(0)" },
                { transform: "translateY(-4px)", offset: 0.42 },
                { transform: "translateY(0)" },
              ],
              { duration: 360, easing: "ease-out" },
            ),
          );
        }
      }
    }
    button.style.setProperty(
      "--download-progress",
      `${100 * (fraction ?? 0)}%`,
    );
    button.title = count ? `Downloads · ${count} in progress` : "Downloads";
    if (count)
      button.setAttribute(
        "aria-description",
        fraction === undefined
          ? `${count} in progress`
          : `${count} in progress · ${Math.floor(fraction * 100)}%`,
      );
    else button.removeAttribute("aria-description");
  }

  function closeDownloads(restore = false): void {
    const current = openDownloads;
    if (!current) return;
    openDownloads = undefined;
    downloadPanel.panel.remove();
    if (current.anchor instanceof HTMLButtonElement)
      current.anchor.setAttribute("aria-expanded", "false");
    const focus =
      current.anchor instanceof HTMLButtonElement
        ? current.anchor
        : current.returnFocus;
    if (restore && focus?.isConnected) focus.focus({ preventScroll: true });
    scheduleBrowserLayout();
  }

  dismissOnOutsideClick(
    () => openDownloads,
    ({ anchor }) => [anchor, downloadPanel.panel],
    closeDownloads,
    downloadEvents.signal,
  );
  document.addEventListener(
    "keydown",
    (event) => {
      if (openDownloads && event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        closeDownloads(true);
      }
    },
    { capture: true, signal: downloadEvents.signal },
  );

  function showDownloads(anchor: HTMLElement, browserId?: string): void {
    if (openDownloads?.anchor === anchor) {
      closeDownloads(true);
      return;
    }
    closeDownloads();
    for (const list of addressLists.values()) list.close();
    const state = getState();
    openDownloads = {
      anchor,
      revision: ++downloadSequence,
      browserId,
      url: state.browsers.find(({ id }) => id === browserId)?.url,
      workspace: state.activeWorkspaceId,
      returnFocus:
        document.activeElement instanceof HTMLElement
          ? document.activeElement
          : null,
    };
    if (anchor instanceof HTMLButtonElement)
      anchor.setAttribute("aria-expanded", "true");
    scheduleBrowserLayout();
  }

  function placeDownloads(
    slots: Map<string, HTMLElement>,
  ): DownloadPopup | undefined {
    const current = openDownloads;
    if (!current) return;
    const { anchor, browserId, revision } = current;
    const state = getState();
    if (
      !anchor.getClientRects().length ||
      state.activeWorkspaceId !== current.workspace ||
      (browserId &&
        state.browsers.find(({ id }) => id === browserId)?.url !== current.url)
    ) {
      closeDownloads();
      return;
    }
    const slot = browserId && slots.get(browserId)?.getBoundingClientRect();
    const trigger = anchor.getBoundingClientRect();
    const edgeLeft = Math.ceil(slot ? slot.left : 0);
    const edgeRight = Math.floor(slot ? slot.right : innerWidth);
    const edgeBottom = Math.floor(slot ? slot.bottom : innerHeight);
    const width = Math.min(360, edgeRight - edgeLeft - 8);
    const x = Math.max(
      edgeLeft + 4,
      Math.min(Math.round(trigger.right) - width, edgeRight - width - 4),
    );
    const y = Math.ceil(trigger.bottom) + 4;
    const css = getComputedStyle(document.documentElement);
    const entries = state.browserDownloads ?? [];
    const height = Math.min(360, edgeBottom - y - 4);
    if (width < 1 || height < 1) {
      closeDownloads();
      return;
    }
    if (slot && browserId) {
      downloadPanel.panel.remove();
      return {
        id: browserId,
        revision,
        bounds: { x, y, width, height },
        fontSize: css.fontSize,
        fontFamily: css.fontFamily,
      };
    }
    const { panel } = downloadPanel;
    panel.classList.add("browser-downloads-floating");
    panel.style.left = `${x}px`;
    panel.style.top = `${y}px`;
    panel.style.width = `${width}px`;
    panel.style.maxHeight = `${height}px`;
    downloadPanel.update(downloadRows(entries));
    if (!panel.isConnected) {
      document.body.append(panel);
      downloadPanel.focus();
    }
  }

  function syncBackdrops(slots: Map<string, HTMLElement>, covered: boolean) {
    const state = getState();
    for (const [id, { image, pageUrl }] of backdrops) {
      const source = state.browsers.find((record) => record.id === id);
      if (
        slots.get(id) !== image.parentElement ||
        source?.workspaceId !== state.activeWorkspaceId ||
        source.url !== pageUrl ||
        (!covered && source.visible)
      )
        removeBackdrop(id);
    }
    for (const [id, element] of slots) {
      const source = state.browsers.find((record) => record.id === id);
      // Keep a prepared still under the native view through the close IPC.
      // Remove it when the restored view reports visible.
      element.toggleAttribute(
        "data-browser-covered",
        covered ||
          (element.hasAttribute("data-browser-covered") && !source?.visible),
      );
    }
  }

  async function captureBrowserBackdrops(
    session: CaptureSession,
    slots: Map<string, HTMLElement>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const state = getState();
    const workspace = state.workspaces.find(
      ({ id }) => id === state.activeWorkspaceId,
    );
    const targets = state.browsers
      .filter(
        (item) =>
          item.workspaceId === workspace?.id &&
          !item.agentPage &&
          slots.has(item.id),
      )
      .sort(
        (a, b) =>
          Number(b.paneId === workspace?.activePaneId) -
          Number(a.paneId === workspace?.activePaneId),
      )
      .slice(0, 4)
      .map(({ id }) => id);
    const captures = await window.cod.browserPrepareModal(
      targets,
      session.opening,
    );
    const stillCurrent = () =>
      !signal.aborted &&
      captureSession === session &&
      session.dialog.open &&
      getState().activeWorkspaceId === workspace?.id;
    if (!stillCurrent()) return false;
    const images = await Promise.all(
      captures.map(async ({ id, url, bytes }) => {
        const target = slots.get(id);
        if (!target) return false;
        const validSource = () => {
          const source = getState().browsers.find((record) => record.id === id);
          return (
            stillCurrent() &&
            panes.contains(target) &&
            !target.hidden &&
            !!target.getClientRects().length &&
            source?.url === url &&
            source.workspaceId === workspace?.id
          );
        };
        if (!validSource()) return false;
        const image = document.createElement("img");
        image.className = "browser-overview-backdrop";
        image.alt = "";
        image.setAttribute("aria-hidden", "true");
        const objectUrl = URL.createObjectURL(
          new Blob([new Uint8Array(bytes)], { type: "image/jpeg" }),
        );
        image.src = objectUrl;
        try {
          await image.decode();
          if (validSource()) {
            removeBackdrop(id);
            backdrops.set(id, { image, pageUrl: url, objectUrl });
            target.append(image);
            return true;
          }
        } catch {
          // The pane will explain that the page is paused until dismissal.
        }
        URL.revokeObjectURL(objectUrl);
        return false;
      }),
    );
    return images.some(Boolean);
  }

  function flushBrowserLayout(): void {
    if (disposed) return;
    // An HTML modal cannot be stacked over Electron's sibling website view.
    // Reserve the normal viewport rectangles for actual pane geometry. A
    // separate guarded handoff covers browser pixels only while a modal owns
    // input, even when the modal came from a new shell feature.
    const slots = visibleSlots();
    syncSitePermission(slots);
    const modal = openShellModal();
    if (modal) {
      closeDownloads();
      for (const list of addressLists.values())
        if (!list.element.hidden) list.close();
      if (captureSession?.dialog !== modal)
        void stageBrowserBackdrop(modal).catch(() => modal.close());
      else if (captureSession.covered) syncBackdrops(slots, true);
      return;
    }
    const resumeModal = captureSession?.opening;
    captureSession = null;
    syncBackdrops(slots, false);
    const rectangles = [...slots].map(([id, element]) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { id, x, y, width, height };
    });
    let popup: AddressSuggestionPopup | undefined;
    for (const [id, list] of addressLists) {
      const snapshot = list.snapshot();
      if (!snapshot) continue;
      popup = { id, revision: snapshot.revision };
      if (slots.has(id)) {
        const style = getComputedStyle(document.documentElement);
        popup.presentation = {
          height: list.element.getBoundingClientRect().height,
          paint: {
            rows: snapshot.rows,
            fontSize: style.fontSize,
            fontFamily: style.fontFamily,
          },
        };
      }
      break;
    }
    const downloads = placeDownloads(slots);
    window.cod.browserLayout({ rectangles, popup, downloads, resumeModal });
  }

  async function stageBrowserBackdrop(
    dialog: HTMLDialogElement,
  ): Promise<void> {
    if (disposed) return;
    const slots = visibleSlots();
    if (!slots.size && !getState().browsers.some((item) => item.visible))
      return;
    if (captureSession?.dialog === dialog) return;
    const session = { dialog, opening: ++nextOpening, covered: false };
    captureSession = session;
    dialog.dataset.browserPreparing = "";
    // On modal-to-modal transfers a still may be the only available current
    // image. Keep it only in its original visible pane, for the same URL.
    syncBackdrops(slots, true);
    const deadline = new AbortController();
    const expired = new Promise<void>((resolve) => {
      deadline.signal.addEventListener("abort", () => resolve(), {
        once: true,
      });
    });
    const timer = window.setTimeout(() => deadline.abort(), backdropDeadline);
    try {
      await Promise.race([
        captureBrowserBackdrops(session, slots, deadline.signal)
          .then((painted) => {
            if (painted)
              return new Promise<void>((resolve) =>
                // Paint the prepared image before covering the native view.
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              );
          })
          .catch(() => undefined),
        expired,
      ]);
    } finally {
      window.clearTimeout(timer);
      deadline.abort();
    }
    if (!dialog.open || captureSession !== session) return;
    syncBackdrops(visibleSlots(), true);
    const covered = await window.cod.browserCoverModal({
      kind: "shell-modal",
      opening: session.opening,
    });
    if (!dialog.open || captureSession !== session) return;
    if (!covered) throw new Error("Modal browser layout was superseded");
    session.covered = true;
    delete dialog.dataset.browserPreparing;
  }
  const resizeObserver = new ResizeObserver(scheduleBrowserLayout);
  resizeObserver.observe(panes);
  const mutationObserver = new MutationObserver(() => {
    const modal = openShellModal();
    if (modal && captureSession?.dialog !== modal)
      void stageBrowserBackdrop(modal).catch(() => modal.close());
    scheduleBrowserLayout();
  });
  mutationObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["open"],
  });
  window.addEventListener("resize", scheduleBrowserLayout);
  document.addEventListener("scroll", scheduleBrowserLayout, true);
  function updateBrowserPane(
    container: HTMLElement,
    record: BrowserState,
  ): void {
    container.setAttribute("aria-label", browserLabel(record));
    const address = container.querySelector<HTMLInputElement>(
      'input[aria-label="Address"]',
    )!;
    const location = browserAddress(record);
    if (
      (address.readOnly || document.activeElement !== address) &&
      address.value !== location
    )
      address.value = location;
    container.querySelector<HTMLButtonElement>(
      'button[aria-label="Back"]',
    )!.disabled = !record.canGoBack;
    container.querySelector<HTMLButtonElement>(
      'button[aria-label="Forward"]',
    )!.disabled = !record.canGoForward;
    const browserActions = container.querySelector("browser-action-list");
    browserActions?.toggleAttribute(
      "hidden",
      Boolean(record.agentPage || record.temporaryCertificate),
    );
    if (record.nativeTabId)
      browserActions?.setAttribute("tab", String(record.nativeTabId));
    const blocking = container.querySelector<HTMLButtonElement>(
      '[aria-label="Ad blocking"]',
    )!;
    blocking.hidden = Boolean(record.agentPage || record.temporaryCertificate);
    const warning = !!(
      record.addons?.adblock.error || record.addons?.bitwarden.error
    );
    blocking.dataset.warning = String(warning);
    blocking.title = warning
      ? "Site protection needs attention"
      : "Site protection";
    blocking.setAttribute(
      "aria-pressed",
      String(
        record.addons?.adblock.status === "ready" &&
          record.addons.adblock.enabled,
      ),
    );
    const failed = isBrowserFailure(record);
    const insecure = container.querySelector<HTMLElement>(".browser-insecure")!;
    insecure.textContent = record.temporaryCertificate
      ? "Certificate not verified"
      : "Not secure";
    insecure.hidden = !(
      !record.agentPage &&
      (record.temporaryCertificate || (!failed && isInsecureSite(record.url)))
    );
    if (insecure.hidden) address.removeAttribute("aria-describedby");
    else address.setAttribute("aria-describedby", insecure.id);
    const atHome = isBrowserHome(record);
    const home = homes.get(record.id)!;
    home.element.hidden = !atHome;
    if (atHome) home.update();
    container.querySelector<HTMLElement>(".browser-content")!.hidden =
      failed || atHome;
    const failure = container.querySelector<HTMLElement>(".browser-failure")!;
    failure.hidden = !failed;
    const fallback = failed ? record.httpFallback : undefined;
    const certificate = untrustedCertificate(record);
    const certificateOffer = certificate ? record.certificateOffer : undefined;
    const previous =
      record.lastSuccessfulUrl && record.lastSuccessfulUrl !== record.url;
    const recover = failure.querySelector<HTMLButtonElement>(
      "[data-browser-recover]",
    )!;
    recover.hidden = !failed || !(previous || fallback);
    recover.textContent = previous
      ? "Return to previous page"
      : "Return to Home";
    const proceed = failure.querySelector<HTMLButtonElement>(
      "[data-browser-http]",
    )!;
    proceed.hidden = !fallback;
    proceed.dataset.offer = fallback?.id ?? "";
    failure.querySelector<HTMLButtonElement>(
      "[data-browser-system-browser]",
    )!.hidden =
      !certificate ||
      Boolean(certificateOffer) ||
      Boolean(record.temporaryCertificate);
    const continueCertificate = failure.querySelector<HTMLButtonElement>(
      "[data-browser-continue-certificate]",
    )!;
    continueCertificate.hidden = !certificateOffer;
    continueCertificate.dataset.offer = certificateOffer ?? "";
    failure.querySelector<HTMLButtonElement>("[data-browser-retry]")!.hidden =
      Boolean(fallback);
    const title = fallback
      ? "Secure connection unavailable"
      : certificate
        ? "Certificate not trusted"
        : "Page could not load";
    failure.setAttribute("aria-label", title);
    failure.querySelector("h2")!.textContent = title;
    const error = record.error ?? "";
    failure.querySelector("p")!.textContent = fallback
      ? "Opening this site over HTTP would leave your connection unencrypted."
      : certificate
        ? certificateOffer
          ? "Cod doesn't trust this site's certificate issuer. If you trust the site, open a temporary tab with separate cookies. Closing the tab removes the exception."
          : record.temporaryCertificate
            ? "This certificate could not be accepted in the temporary tab."
            : "Cod doesn't trust this site's certificate issuer. Your system browser can show the warning and available options."
        : error.includes("ERR_TOO_MANY_REDIRECTS")
          ? "The site redirected too many times."
          : error.includes("ERR_NAME_NOT_RESOLVED")
            ? "The site's address could not be found."
            : error.includes("ERR_INTERNET_DISCONNECTED")
              ? "There is no internet connection."
              : error.includes("ERR_CONNECTION_REFUSED")
                ? "The site refused the connection."
                : error.includes("ERR_TIMED_OUT") ||
                    error.includes("ERR_CONNECTION_TIMED_OUT")
                  ? "The site took too long to respond."
                  : error.includes("ERR_CERT_")
                    ? "A secure connection to this site could not be established."
                    : "The page could not be opened. You can retry or enter another address.";
    let displayUrl = "Requested page";
    try {
      const url = new URL(fallback?.url ?? record.url);
      if (fallback) displayUrl = url.origin;
      else if (url.protocol === "file:") displayUrl = decodeURI(url.pathname);
      else if (url.protocol === "http:" || url.protocol === "https:")
        displayUrl = `${url.origin}${url.pathname === "/" ? "" : url.pathname}`;
    } catch {
      /* Never echo an unparsed address containing credentials or tokens. */
    }
    failure.querySelector("code")!.textContent = displayUrl;
    const downloads = container.querySelector<HTMLButtonElement>(
      "[aria-label=Downloads]",
    );
    if (downloads) setDownloadButton(downloads);
    scheduleBrowserLayout();
    container.querySelector<HTMLElement>(".browser-status")!.textContent = [
      record.agentPage ? (record.error ?? "") : "",
      record.permissionDenied ?? "",
      record.temporaryNavigationBlocked
        ? "Open a regular tab to visit another site."
        : "",
    ]
      .filter(Boolean)
      .join(" ");
    const message = container.querySelector<HTMLElement>(".browser-status")!;
    if (record.agentPage) {
      const { submission, conversationId, error } = record.agentPage;
      message.setAttribute(
        "aria-label",
        conversationId ? "Agent page status" : "Artifact status",
      );
      switch (submission?.status) {
        case "queued": {
          const origin = getState().conversations.find(
            ({ id }) => id === conversationId,
          );
          message.textContent = origin?.queuePaused
            ? "Response queued. Continue the queue in the chat."
            : "Response queued";
          break;
        }
        case "sending":
          message.textContent = "Sending response";
          break;
        case "completed":
          message.textContent = "Response sent";
          break;
        case "uncertain":
          message.textContent =
            "Delivery uncertain. Do not resend the response.";
          break;
        default:
          message.textContent = error ?? record.error ?? "";
      }
    }
    message.hidden = !message.textContent;
  }
  function createBrowserPane(
    container: HTMLElement,
    record: BrowserState,
  ): void {
    container.dataset.browserPane = record.id;
    const navigation = document.createElement("form");
    navigation.className = "browser-navigation";
    for (const [label, op] of [
      ["Back", "back"],
      ["Forward", "forward"],
      ["Reload", "reload"],
    ] as const) {
      const button = paneButton(label, () =>
        invoke(`browser.${op}`, { id: record.id }),
      );
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.title = label;
      button.classList.add("icon-button");
      button.replaceChildren(icon(op));
      navigation.append(button);
    }
    const address = textField();
    address.setAttribute("aria-label", "Address");
    address.value = browserAddress(record);
    address.readOnly = Boolean(record.agentPage);
    if (!address.readOnly) address.placeholder = "Search or enter address";
    address.spellcheck = false;
    const insecure = document.createElement("span");
    insecure.id = `browser-insecure-${record.id}`;
    insecure.className = "browser-insecure";
    insecure.textContent = "Not secure";
    insecure.hidden = true;
    const zoom = document.createElement("output");
    zoom.className = "browser-zoom-notice";
    zoom.setAttribute("aria-label", "Page zoom");
    zoom.hidden = true;
    navigation.append(insecure, address, zoom);
    if (!address.readOnly) {
      const suggestions = addressSuggestions(
        address,
        invoke,
        (url, search) => {
          void invoke("browser.navigate", { id: record.id, url, search }).catch(
            () => {},
          );
        },
        scheduleBrowserLayout,
        () => {
          const current = getState().browsers.find(
            (item) => item.id === record.id,
          );
          return current ? browserAddress(current) : "";
        },
      );
      addressLists.set(record.id, suggestions);
      resizeObserver.observe(suggestions.element);
      navigation.addEventListener("submit", () => {
        container.querySelector(".action-error")?.remove();
        suggestions.close();
        void invoke("browser.navigate", {
          id: record.id,
          url: address.value,
        }).catch(() => undefined);
      });
    }
    navigation.addEventListener("submit", (event) => event.preventDefault());
    const blocking = paneButton("Ad blocking", async () => {
      const dialog = document.createElement("dialog");
      dialog.className = "browser-protection";
      dialog.setAttribute("aria-label", "Site protection");
      const title = document.createElement("h2");
      title.textContent = "Site protection";
      const status = document.createElement("div");
      status.setAttribute("role", "region");
      status.setAttribute("aria-label", "Browser add-on status");
      const label = document.createElement("label");
      const checkbox = uiSwitch();
      label.append("Block ads on this site", checkbox);
      const refresh = () => {
        const current = getState().browsers.find((b) => b.id === record.id);
        const adblock = current?.addons?.adblock;
        checkbox.disabled = adblock?.status !== "ready";
        checkbox.checked = adblock?.enabled ?? false;
        status.replaceChildren();
        const addStatus = (
          heading: string,
          detail?: string,
          technical = false,
        ) => {
          const section = document.createElement("section");
          const title = document.createElement("p");
          title.className = "protection-status-title";
          title.textContent = heading;
          section.append(title);
          if (detail) {
            const text = document.createElement("p");
            text.textContent = detail;
            if (technical) {
              const details = document.createElement("details");
              const summary = document.createElement("summary");
              summary.textContent = "Setup details";
              details.append(summary, text);
              section.append(details);
            } else section.append(text);
          }
          status.append(section);
        };
        if (adblock?.error) {
          const detail = adblock.error.replace(
            /^(Blocking unavailable\.\s*|Update failed; using last-known-good filters\.\s*)/i,
            "",
          );
          addStatus(
            adblock.status === "ready"
              ? "Filter update failed. Saved filters remain active."
              : "Ad blocking unavailable",
            detail,
          );
        } else if (adblock?.status !== "ready")
          addStatus("Filters are loading...");
        const bitwarden = current?.addons?.bitwarden;
        if (bitwarden?.error)
          addStatus(
            "Bitwarden unavailable",
            bitwarden.error.replace(/^Bitwarden unavailable:\s*/i, ""),
            true,
          );
        retry.hidden = !adblock?.error;
      };
      checkbox.onchange = async () => {
        checkbox.disabled = true;
        try {
          await invoke(
            "browser.blocking",
            { id: record.id, enabled: checkbox.checked },
            { reportError: false },
          );
          refresh();
        } catch (error) {
          refresh();
          status.textContent = String(error);
        }
      };
      const retry = paneButton("Retry filter update", async () => {
        status.textContent = "Updating filters...";
        try {
          await invoke(
            "browser.blocking-retry",
            { id: record.id },
            { reportError: false },
          );
          refresh();
        } catch (error) {
          status.textContent = String(error);
        }
      });
      const done = paneButton("Done", async () => dialog.close());
      const actions = document.createElement("div");
      actions.className = "dialog-actions";
      actions.append(
        paneButton("Site permissions", async () => {
          dialog.close();
          await sitePermissions(
            invoke,
            getState().browsers.find((b) => b.id === record.id)?.url,
          );
        }),
        retry,
        done,
      );
      dialog.append(title, label, status, actions);
      refresh();
      document.body.append(dialog);
      dialog.showModal();
      const rect = blocking.getBoundingClientRect();
      dialog.style.left = `${Math.max(4, Math.min(rect.right - dialog.offsetWidth, innerWidth - dialog.offsetWidth - 4))}px`;
      dialog.style.top = `${rect.bottom + 4}px`;
      dialog.onclose = () => {
        dialog.remove();
        if (blocking.isConnected) blocking.focus();
      };
    });
    blocking.setAttribute("aria-label", "Ad blocking");
    blocking.title = "Ad blocking";
    blocking.classList.add("icon-button");
    blocking.replaceChildren(icon("shield"));
    navigation.append(blocking);
    const downloads = paneButton("Downloads", async () => {
      showDownloads(downloads, record.id);
    });
    downloads.type = "button";
    downloads.hidden = Boolean(record.agentPage);
    downloads.classList.add("icon-button");
    downloads.setAttribute("aria-label", "Downloads");
    downloads.title = "Downloads";
    downloads.setAttribute("aria-haspopup", "dialog");
    downloads.setAttribute("aria-expanded", "false");
    downloads.classList.add("browser-download-trigger");
    const progress = document.createElement("span");
    progress.className = "browser-download-progress";
    progress.setAttribute("aria-hidden", "true");
    downloads.replaceChildren(icon("download"), progress);
    navigation.append(downloads);
    const actions = document.createElement("browser-action-list");
    actions.addEventListener(
      "click",
      () => window.cod.browserSelect(record.id),
      {
        capture: true,
      },
    );
    actions.setAttribute("partition", "persist:cod-browser");
    navigation.append(actions);
    const body = document.createElement("div");
    body.className = "pane-body browser-body";
    const content = document.createElement("div");
    content.className = "browser-content";
    content.dataset.browserId = record.id;
    content.setAttribute("role", "region");
    content.setAttribute("aria-label", "Browser content");
    const paused = document.createElement("p");
    paused.className = "browser-modal-paused";
    paused.textContent = "Page paused while this dialog is open";
    content.append(paused);
    const message = document.createElement("div");
    message.className = "browser-status";
    message.setAttribute("role", "status");
    const failure = document.createElement("section");
    failure.className = "browser-failure";
    failure.setAttribute("aria-label", "Page could not load");
    const failureTitle = document.createElement("h2");
    failureTitle.textContent = "Page could not load";
    const error = document.createElement("p");
    const url = document.createElement("code");
    const retry = paneButton("Reload page", () =>
      invoke("browser.reload", { id: record.id }),
    );
    const recover = paneButton("Return to previous page", () =>
      invoke("browser.recover", { id: record.id }),
    );
    const systemBrowser = paneButton("Open in system browser", async () => {
      const current = getState().browsers.find(({ id }) => id === record.id);
      if (current && untrustedCertificate(current))
        await invoke("browser.open-external", { url: current.url });
    });
    const continueCertificate = paneButton("Open in temporary tab", () =>
      invoke("browser.continue-certificate", {
        id: record.id,
        offer: continueCertificate.dataset.offer,
      }),
    );
    const proceed = paneButton("Open over HTTP", () =>
      invoke("browser.http-fallback", {
        id: record.id,
        offer: proceed.dataset.offer,
      }),
    );
    retry.dataset.browserRetry = "";
    recover.dataset.browserRecover = "";
    systemBrowser.dataset.browserSystemBrowser = "";
    continueCertificate.dataset.browserContinueCertificate = "";
    proceed.dataset.browserHttp = "";
    failure.append(
      failureTitle,
      error,
      url,
      actionRow(retry, recover, continueCertificate, systemBrowser, proceed),
    );
    const home = createBrowserHome(getState, invoke, (url) => {
      void invoke("browser.navigate", { id: record.id, url });
    });
    homes.set(record.id, home);
    const viewport = document.createElement("div");
    viewport.className = "browser-viewport";
    const suggestions = addressLists.get(record.id);
    if (suggestions) viewport.append(suggestions.element);
    viewport.append(home.element, content, failure);
    body.append(navigation, viewport, message);
    container.append(body);
    browserPanes.set(record.id, container);
    updateBrowserPane(container, record);
  }

  function releaseBrowserPane(id: string): void {
    browserPanes.delete(id);
    homes.delete(id);
    const suggestions = addressLists.get(id);
    if (suggestions) {
      resizeObserver.unobserve(suggestions.element);
      suggestions.close();
      addressLists.delete(id);
    }
  }

  return {
    create: createBrowserPane,
    update(container: HTMLElement, record: BrowserState, active: boolean) {
      const view = browserPanes.get(record.id);
      if (view !== container) {
        if (view) releaseBrowserPane(record.id);
        return false;
      }
      view.dataset.active = String(active);
      updateBrowserPane(view, record);
      return true;
    },
    showZoom(id: string, zoomPercent: number) {
      const zoom = browserPanes
        .get(id)
        ?.querySelector<HTMLOutputElement>(".browser-zoom-notice");
      if (!zoom) return;
      clearTimeout(zoomTimers.get(zoom));
      zoom.hidden = false;
      zoom.value = `${zoomPercent}%`;
      zoomTimers.set(
        zoom,
        setTimeout(() => {
          zoom.hidden = true;
          zoom.value = "";
        }, 1800),
      );
    },
    showDownloads(id?: string) {
      const ids = new Set([id, ...visibleSlots().keys()]);
      for (const current of ids) {
        if (!current) continue;
        const button = browserPanes
          .get(current)
          ?.querySelector<HTMLButtonElement>(".browser-download-trigger");
        if (!button?.getClientRects().length) continue;
        showDownloads(button, current);
        return;
      }
      showDownloads(document.querySelector<HTMLElement>(".app-header")!);
    },
    focusAddress(id: string) {
      const input = browserPanes
        .get(id)
        ?.querySelector<HTMLInputElement>('input[aria-label="Address"]');
      input?.focus();
      input?.select();
    },
    reconcile() {
      const next = new Set(
        (getState().browserDownloads ?? []).map(({ id }) => id),
      );
      if (knownDownloads && [...next].some((id) => !knownDownloads!.has(id))) {
        downloadStart++;
        downloadCue = performance.now() + 650;
        clearTimeout(downloadCueTimer);
        downloadCueTimer = setTimeout(() => {
          for (const button of panes.querySelectorAll<HTMLButtonElement>(
            ".browser-download-trigger",
          ))
            setDownloadButton(button);
        }, 660);
      }
      knownDownloads = next;
      if (openDownloads) scheduleBrowserLayout();
      for (const id of browserPanes.keys())
        if (!getState().browsers.some((b) => b.id === id))
          releaseBrowserPane(id);
    },
    layout: scheduleBrowserLayout,
    stageBrowserBackdrop,
    focusNative(id: string) {
      // These ordered IPC sends apply visibility before focus. A closed dialog
      // must not depend on a future observer/rAF to restore its native origin.
      flushBrowserLayout();
      window.cod.browserFocus(id);
    },
    dispose() {
      disposed = true;
      if (permissionPrompt) {
        permissionPrompt.dialog.onclose = null;
        permissionPrompt.dialog.remove();
      }
      closeDownloads();
      clearTimeout(downloadCueTimer);
      downloadEvents.abort();
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      window.removeEventListener("resize", scheduleBrowserLayout);
      document.removeEventListener("scroll", scheduleBrowserLayout, true);
      for (const id of backdrops.keys()) removeBackdrop(id);
      captureSession = null;
      browserPanes.clear();
      homes.clear();
      for (const list of addressLists.values()) list.close();
      addressLists.clear();
    },
  };
}
