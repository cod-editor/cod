/** Stable safe error surface for app/CLI option controls. Never carries native diagnostics. */
export class ProviderOptionError extends Error {
  readonly code: "not-ready" | "busy" | "invalid-selection" | "unavailable";
  constructor(code: ProviderOptionError["code"], message: string) {
    super(message);
    this.name = "ProviderOptionError";
    this.code = code;
  }
}

export const codexDraftAuthorityChanged =
  "Codex configuration changed or could not be verified. Reopen the menu to retry.";

export const gatewayChoiceChanged =
  "Choose an available Claude Code gateway model before sending this draft.";

export const claudeDraftAuthorityChanged =
  "Claude Code choices changed. Reopen the menu to retry.";
