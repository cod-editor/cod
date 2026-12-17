import type { HostLink } from "./client";
import type { WorkspaceHostSelection } from "./protocol";
import { WorkspaceHostError } from "./recovery-error.ts";

export function sameDestination(
  left: WorkspaceHostSelection | null,
  right: WorkspaceHostSelection,
) {
  return (
    left?.alias === right.alias &&
    left.socketPath === right.socketPath &&
    left.publicKey === right.publicKey
  );
}

// One desktop tunnel. Share only connection attempts, never the requests
// that caused recovery (their callers must still check the original receipt).
export class WorkspaceReconnect {
  private active?: {
    target: WorkspaceHostSelection;
    abort: AbortController;
    result: Promise<HostLink>;
  };
  private timer?: ReturnType<typeof setTimeout>;
  private delay = 1000;
  private since = 0;
  private enabled: WorkspaceHostSelection | null = null;

  private readonly attach: (
    target: WorkspaceHostSelection,
    signal: AbortSignal,
  ) => Promise<HostLink>;

  constructor(attach: WorkspaceReconnect["attach"]) {
    this.attach = attach;
  }

  get connecting() {
    return !!this.active;
  }

  cancel() {
    this.active?.abort.abort();
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.enabled = null;
    this.delay = 1000;
    this.active?.abort.abort();
    this.active = undefined;
  }

  start(target: WorkspaceHostSelection) {
    this.enabled = target;
    return this.connect(target);
  }

  lost(target: WorkspaceHostSelection, error: WorkspaceHostError) {
    if (!sameDestination(this.enabled, target)) return;
    if (!error.retryable) {
      this.enabled = null;
      return;
    }
    if (this.timer) return;
    if (this.since && Date.now() - this.since >= 30000) this.delay = 1000;
    this.since = 0;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (!sameDestination(this.enabled, target)) return;
      if (this.active) {
        this.lost(target, error);
        return;
      }
      void this.connect(target).catch(() => {});
    }, this.delay);
    this.timer.unref();
    this.delay = Math.min(30000, this.delay * 2);
  }

  async connect(
    target: WorkspaceHostSelection,
    automatic = false,
  ): Promise<HostLink> {
    if (this.active) {
      if (sameDestination(this.active.target, target))
        return this.active.result;
      throw new WorkspaceHostError(
        "A Linux workspace connection is in progress",
      );
    }
    if (automatic && !sameDestination(this.enabled, target))
      throw new WorkspaceHostError("Reconnect to the Linux workspace first");
    if (sameDestination(this.enabled, target)) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const abort = new AbortController();
    const result = this.attach(target, abort.signal).then((link) => {
      abort.signal.throwIfAborted();
      return link;
    });
    this.active = { target, abort, result };
    try {
      const link = await result;
      abort.signal.throwIfAborted();
      clearTimeout(this.timer);
      this.timer = undefined;
      this.enabled = target;
      this.since = Date.now();
      return link;
    } catch (error) {
      if (!abort.signal.aborted && sameDestination(this.enabled, target)) {
        if (error instanceof WorkspaceHostError) this.lost(target, error);
        else this.enabled = null;
      }
      throw error;
    } finally {
      if (this.active?.abort === abort) this.active = undefined;
    }
  }
}
