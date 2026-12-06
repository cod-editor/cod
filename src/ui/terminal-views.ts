import { terminalTextSize, appearanceSettings } from "./appearance";
import { resolveKeybinding } from "../keyboard";
import { keyboardPlatform } from "./keyboard-ui";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal } from "@xterm/xterm";
import type {
  AppState,
  TerminalProcessState,
  TerminalState,
  TerminalUiEvent,
} from "../types";
import type { Invoke } from "./contracts";
import { uiButton } from "../ui-kit";
interface TerminalBinding {
  record: () => TerminalProcessState | undefined;
  connected: () => boolean | undefined;
  invoke: Invoke;
  acceptsInput?: () => boolean;
}
interface TerminalSession {
  binding: TerminalBinding;
  id: string;
  container: HTMLElement;
  terminal: Terminal;
  status: HTMLElement;
  retryOutput: HTMLButtonElement;
  fit: FitAddon;
  webgl?: WebglAddon;
  webglUnavailable?: boolean;
  observer: ResizeObserver;
  sequence: number;
  ready: boolean;
  remoteConnected?: boolean;
  pending: TerminalUiEvent[];
  outputRead?: { timer?: ReturnType<typeof setTimeout> };
}

const outputRetryDelays = [150, 500];

function terminalOptions() {
  const settings = appearanceSettings();
  return {
    fontFamily: settings["terminal.fontFamily"],
    lineHeight: settings["terminal.lineHeight"],
    cursorStyle: settings["terminal.cursorStyle"] as
      "block" | "bar" | "underline",
    cursorBlink: settings["terminal.cursorBlink"],
    scrollback: settings["terminal.scrollback"],
  };
}
export function createTerminalViews(getState: () => AppState, invoke: Invoke) {
  const terminalSessions = new Map<string, TerminalSession>();
  function createTerminalSession(
    container: HTMLElement,
    record: TerminalProcessState,
    binding: TerminalBinding = {
      record: () => getState().terminals.find((item) => item.id === record.id),
      connected: () => remoteConnected(record),
      invoke,
    },
  ): void {
    const body = document.createElement("div");
    body.className = "pane-body terminal-body";
    const output = document.createElement("div");
    output.className = "terminal-output";
    output.setAttribute("role", "region");
    output.setAttribute("aria-label", "Terminal output");
    const statusBar = document.createElement("div");
    statusBar.className = "terminal-status";
    const status = document.createElement("span");
    status.setAttribute("role", "status");
    status.textContent = record.error ?? record.status;
    const retryOutput = uiButton("Retry output", "quiet");
    retryOutput.hidden = true;
    statusBar.append(status, retryOutput);
    body.append(output, statusBar);
    container.append(body);

    const terminal = new Terminal({
      screenReaderMode: true,
      fontSize: terminalTextSize(),
      ...terminalOptions(),
      theme: {
        background: "#282c34",
        foreground: "#abb2bf",
        cursor: "#d7dae0",
        selectionBackground: "#454b57",
        black: "#282c34",
        red: "#e06c75",
        green: "#98c379",
        yellow: "#e5c07b",
        blue: "#61afef",
        magenta: "#c678dd",
        cyan: "#56b6c2",
        white: "#abb2bf",
      },
    });
    terminal.attachCustomKeyEventHandler((event) => {
      if (event.defaultPrevented) return false;
      const match = resolveKeybinding(
        {
          key: event.key,
          code: event.code,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          repeat: event.repeat,
          isComposing: event.isComposing,
          altGraph: event.getModifierState("AltGraph"),
          type: event.type,
        },
        keyboardPlatform,
        "terminal",
      );
      if (match?.command === "terminal.interrupt") {
        event.preventDefault();
        if (match.dispatch) terminal.input("\x03");
      }
      return !match;
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(output);
    const helper = output.querySelector<HTMLTextAreaElement>(
      ".xterm-helper-textarea",
    );
    helper?.setAttribute("aria-label", "Terminal input");
    let session: TerminalSession;
    const observer = new ResizeObserver(() => requestTerminalFit(session));
    observer.observe(output);
    session = {
      binding,
      id: record.id,
      container,
      terminal,
      status,
      retryOutput,
      fit,
      observer,
      sequence: 0,
      ready: false,
      remoteConnected: binding.connected(),
      pending: [],
    };
    terminalSessions.set(record.id, session);
    retryOutput.onclick = () => {
      if (!session.outputRead && session.remoteConnected !== false)
        readTerminalOutput(session, document.activeElement === retryOutput);
    };
    terminal.onData((data) => {
      if (binding.acceptsInput?.() === false) return;
      void binding
        .invoke("terminal.write", { id: record.id, data })
        .catch(() => undefined);
    });
    requestTerminalFit(session);
    if (session.remoteConnected !== false) readTerminalOutput(session);
  }

  function remoteConnected(record: TerminalProcessState): boolean | undefined {
    const remote = getState().remoteWorkspace;
    return remote?.ids.includes(record.workspaceId)
      ? remote.connected
      : undefined;
  }

  function cancelOutputRead(session: TerminalSession): void {
    clearTimeout(session.outputRead?.timer);
    session.outputRead = undefined;
    session.pending.length = 0;
  }

  function hideOutputRecovery(session: TerminalSession): void {
    session.retryOutput.hidden = true;
    session.status.parentElement?.classList.remove("terminal-output-recovery");
    const record = session.binding.record();
    session.status.textContent = record?.error ?? record?.status ?? "";
  }

  function readTerminalOutput(
    session: TerminalSession,
    focusedRetry = false,
  ): void {
    cancelOutputRead(session);
    session.ready = false;
    session.retryOutput.disabled = true;
    if (!session.retryOutput.hidden)
      session.status.textContent = "Reading terminal output…";
    const read: NonNullable<TerminalSession["outputRead"]> = {};
    session.outputRead = read;
    const isCurrent = () =>
      terminalSessions.get(session.id) === session &&
      session.outputRead === read &&
      session.remoteConnected !== false &&
      session.binding.connected() !== false;
    const keepFocus = () =>
      focusedRetry &&
      session.container.isConnected &&
      (document.activeElement === document.body ||
        document.activeElement === session.retryOutput);
    async function attempt(index: number) {
      if (!isCurrent()) return;
      // This snapshot supersedes events received before its request.
      session.pending.length = 0;
      try {
        const snapshot = await session.binding.invoke<TerminalProcessState>(
          "terminal.inspect",
          { id: session.id },
          { reportError: false },
        );
        if (!isCurrent()) return;
        if (
          snapshot.id !== session.id ||
          !Number.isSafeInteger(snapshot.sequence) ||
          snapshot.sequence < 0
        )
          throw new Error("Invalid terminal output snapshot");
        session.sequence = snapshot.sequence;
        if (session.remoteConnected === true) session.terminal.reset();
        if (snapshot.output) session.terminal.write(snapshot.output);
        session.ready = true;
        session.outputRead = undefined;
        for (const event of session.pending.splice(0))
          writeTerminalEvent(session, event);
        const restore = keepFocus();
        hideOutputRecovery(session);
        if (restore) session.terminal.focus();
      } catch {
        if (!isCurrent()) return;
        const delay = outputRetryDelays[index];
        if (delay !== undefined) {
          read.timer = setTimeout(() => void attempt(index + 1), delay);
          return;
        }
        cancelOutputRead(session);
        session.status.textContent = "Terminal output is unavailable";
        session.status.parentElement?.classList.add("terminal-output-recovery");
        session.retryOutput.hidden = false;
        session.retryOutput.disabled = false;
        if (keepFocus()) session.retryOutput.focus();
      }
    }
    void attempt(0);
  }

  function requestTerminalFit(session: TerminalSession): void {
    requestAnimationFrame(() => {
      if (terminalSessions.get(session.id) !== session) return;
      const host =
        session.container.querySelector<HTMLElement>(".terminal-output");
      if (
        !host?.isConnected ||
        host.clientWidth === 0 ||
        host.clientHeight === 0
      ) {
        releaseTerminalRenderer(session);
        return;
      }
      if (session.terminal.options.fontSize !== terminalTextSize())
        session.terminal.options.fontSize = terminalTextSize();
      Object.assign(session.terminal.options, terminalOptions());
      session.fit.fit();
      useTerminalRenderer(session);
      const record = session.binding.record();
      if (
        record &&
        session.binding.acceptsInput?.() !== false &&
        (record.cols !== session.terminal.cols ||
          record.rows !== session.terminal.rows)
      ) {
        void session.binding
          .invoke("terminal.resize", {
            id: session.id,
            cols: session.terminal.cols,
            rows: session.terminal.rows,
          })
          .catch(() => undefined);
      }
    });
  }

  function useTerminalRenderer(session: TerminalSession): void {
    if (session.webgl || session.webglUnavailable) return;
    // The WebGL renderer draws connected block and box glyphs at cell edges.
    // Keep the DOM renderer when the system cannot provide a WebGL context.
    const addon = new WebglAddon();
    try {
      session.terminal.loadAddon(addon);
    } catch {
      session.webglUnavailable = true;
      addon.dispose();
      return;
    }
    session.webgl = addon;
    addon.onContextLoss(() => {
      if (session.webgl !== addon) return;
      session.webglUnavailable = true;
      releaseTerminalRenderer(session);
    });
  }

  function releaseTerminalRenderer(session: TerminalSession): void {
    const addon = session.webgl;
    session.webgl = undefined;
    addon?.dispose();
  }

  function writeTerminalEvent(
    session: TerminalSession,
    event: TerminalUiEvent,
  ): void {
    if (event.sequence <= session.sequence) return;
    session.sequence = event.sequence;
    if (event.data) session.terminal.write(event.data);
  }

  function reconcile() {
    for (const [id, session] of terminalSessions) {
      if (!session.binding.record()) {
        remove(id);
        continue;
      }
      const connected = session.binding.connected();
      if (connected !== session.remoteConnected) {
        session.remoteConnected = connected;
        if (connected === false) {
          session.ready = false;
          cancelOutputRead(session);
          hideOutputRecovery(session);
        } else readTerminalOutput(session);
      }
    }
  }
  function remove(id: string): void {
    const session = terminalSessions.get(id);
    if (!session) return;
    cancelOutputRead(session);
    session.observer.disconnect();
    session.terminal.dispose();
    terminalSessions.delete(id);
  }
  function update(
    record: TerminalState,
    active: boolean,
  ): HTMLElement | undefined {
    const session = terminalSessions.get(record.id);
    if (!session) return;
    session.container.dataset.active = String(active);
    if (session.retryOutput.hidden)
      session.status.textContent = record.error ?? record.status;
    requestTerminalFit(session);
    return session.container;
  }
  let disposed = false;
  window.cod.onTerminal((event) => {
    if (disposed) return;
    const session = terminalSessions.get(event.terminalId);
    if (!session || session.remoteConnected === false) return;
    if (!session.ready) {
      if (session.outputRead) session.pending.push(event);
    } else writeTerminalEvent(session, event);
  });
  const findPositions = new Map<string, { query: string; index: number }>();
  function find(
    id: string,
    query: string,
    forward = true,
    next = false,
  ): { current: number; total: number } {
    const terminal = terminalSessions.get(id)?.terminal;
    if (!terminal || !query) {
      terminal?.clearSelection();
      findPositions.delete(id);
      return { current: 0, total: 0 };
    }
    const matches: { row: number; col: number; length: number }[] = [];
    const needle = query.toLocaleLowerCase();
    let text = "";
    let positions: { start: number; end: number }[] = [];
    const collect = () => {
      for (
        let offset = text.indexOf(needle);
        offset >= 0;
        offset = text.indexOf(needle, offset + Math.max(1, needle.length))
      ) {
        const start = positions[offset]?.start;
        const end = positions[offset + needle.length - 1]?.end;
        if (start !== undefined && end !== undefined)
          matches.push({
            row: Math.floor(start / terminal.cols),
            col: start % terminal.cols,
            length: end - start,
          });
      }
      text = "";
      positions = [];
    };
    for (let row = 0; row < terminal.buffer.active.length; row++) {
      const line = terminal.buffer.active.getLine(row);
      if (!line) continue;
      if (!line.isWrapped) collect();
      const continues = terminal.buffer.active.getLine(row + 1)?.isWrapped;
      const contentLength = line.translateToString(!continues).length;
      let originalLength = 0;
      for (
        let col = 0;
        col < line.length && originalLength < contentLength;
        col++
      ) {
        const cell = line.getCell(col);
        if (!cell || cell.getWidth() === 0) continue;
        const chars = cell.getChars() || " ";
        const folded = chars.toLocaleLowerCase();
        const start = row * terminal.cols + col;
        for (let i = 0; i < folded.length; i++)
          positions.push({ start, end: start + cell.getWidth() });
        text += folded;
        originalLength += chars.length;
      }
    }
    collect();
    const previous = findPositions.get(id);
    const index = matches.length
      ? next && previous?.query === query
        ? (previous.index + (forward ? 1 : -1) + matches.length) %
          matches.length
        : forward
          ? 0
          : matches.length - 1
      : -1;
    findPositions.set(id, { query, index });
    if (index >= 0) {
      const match = matches[index];
      terminal.select(match.col, match.row, match.length);
      terminal.scrollToLine(match.row);
    } else terminal.clearSelection();
    return { current: index + 1, total: matches.length };
  }
  const resize = () => {
    for (const session of terminalSessions.values())
      requestTerminalFit(session);
  };
  window.addEventListener("resize", resize);
  return {
    create: createTerminalSession,
    focus: (id: string) => terminalSessions.get(id)?.terminal.focus(),
    remove,
    update,
    reconcile,
    find,
    dispose() {
      disposed = true;
      window.removeEventListener("resize", resize);
      for (const id of terminalSessions.keys()) remove(id);
    },
  };
}
