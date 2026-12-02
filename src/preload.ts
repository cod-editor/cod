import { injectBrowserAction } from "electron-chrome-extensions/browser-action";
injectBrowserAction();
import { contextBridge, ipcRenderer } from "electron";
import type {
  AppState,
  CodBridge,
  OperationRequest,
  TerminalUiEvent,
} from "./types";

const bridge: CodBridge = {
  messengerExplicitFixture: [
    "COD_TEST_MESSENGER_EXPLICIT",
    "COD_TEST_MESSENGER",
    "COD_TEST_MESSENGER_FINAL",
    "COD_TEST_MESSENGER_IMAGES",
    "COD_TEST_MESSENGER_POSTS",
    "COD_TEST_MESSENGER_WORK_ROW",
  ].every((name) => process.env[name] === "1"),
  messengerWorkRowFixture: process.env.COD_TEST_MESSENGER_WORK_ROW === "1",
  messengerPostsFixture: process.env.COD_TEST_MESSENGER_POSTS === "1",
  onReleaseUpdate(callback) {
    ipcRenderer.on("cod:release-update", (_event, notice) => callback(notice));
  },
  openReleaseUpdate() {
    return ipcRenderer.invoke("cod:release-update-open");
  },
  releaseUpdateReady() {
    return ipcRenderer.invoke("cod:release-update-ready");
  },
  toggleDevTools(id) {
    return ipcRenderer.invoke("cod:devtools", id);
  },
  onSettings(callback) {
    ipcRenderer.on("cod:settings", (_event, value) => callback(value));
  },
  openSettings() {
    return ipcRenderer.invoke("cod:settings-open");
  },
  claudeApiSettings(request) {
    return ipcRenderer.invoke("cod:claude-api-settings", request);
  },
  claudePermissionPreference(mode) {
    return ipcRenderer.invoke("cod:claude-permission-preference", mode);
  },
  getKeymap() {
    return ipcRenderer.invoke("cod:keymap");
  },
  onKeymap(callback) {
    ipcRenderer.on("cod:keymap", (_event, value) => callback(value));
  },
  openKeymap() {
    return ipcRenderer.invoke("cod:keymap-open");
  },
  chooseDirectory() {
    return ipcRenderer.invoke("cod:choose-directory") as Promise<string | null>;
  },
  chooseSaveFile(workspace: string, paneId: string) {
    return ipcRenderer.invoke("cod:choose-save-file", workspace, paneId);
  },
  invoke<T>(request: OperationRequest): Promise<T> {
    return ipcRenderer.invoke("cod:invoke", request) as Promise<T>;
  },
  onState(callback: (state: AppState) => void): void {
    ipcRenderer.on("cod:state", (_event, state: AppState) => callback(state));
  },
  onReviewCompletion(callback) {
    ipcRenderer.on("cod:review-completion", (_event, request) =>
      callback(request),
    );
  },
  reviewCompletionReady(challenge, ready) {
    return ipcRenderer.invoke("cod:review-completion-ready", challenge, ready);
  },
  browserSelect(id) {
    ipcRenderer.send("cod:browser-select", id);
  },
  browserLayout(layout) {
    ipcRenderer.send("cod:browser-layout", layout);
  },
  onBrowserSuggestionPick(callback) {
    ipcRenderer.on(
      "cod:browser-suggestion-pick",
      (_event, id, revision, index) => callback(id, revision, index),
    );
  },
  onBrowserSuggestionDismiss(callback) {
    ipcRenderer.on("cod:browser-suggestion-dismiss", (_event, id, revision) =>
      callback(id, revision),
    );
  },
  onBrowserDownloadDismiss(callback) {
    ipcRenderer.on(
      "cod:browser-download-dismiss",
      (_event, revision, restore) => callback(revision, restore),
    );
  },
  shellMenu(anchor, items, appearance) {
    return ipcRenderer.invoke("cod:shell-menu", anchor, items, appearance);
  },
  browserCoverModal(cover) {
    return ipcRenderer.invoke("cod:browser-cover-modal", cover);
  },
  browserPrepareModal(ids, opening) {
    return ipcRenderer.invoke("cod:browser-prepare-modal", ids, opening);
  },
  browserFind(id, text, options) {
    return ipcRenderer.invoke("cod:browser-find", id, text, options);
  },
  browserStopFind(id) {
    ipcRenderer.send("cod:browser-stop-find", id);
  },
  browserFindVisibility(id, visible) {
    ipcRenderer.send("cod:browser-find-visibility", id, visible);
  },
  onBrowserFindDismiss(callback) {
    ipcRenderer.on("cod:browser-find-dismiss", (_event, id) => callback(id));
  },
  onBrowserFind(callback) {
    ipcRenderer.on("cod:browser-find", (_event, value) => callback(value));
  },
  browserFocus(id) {
    ipcRenderer.send("cod:browser-focus", id);
  },
  onCommand(callback) {
    ipcRenderer.on("cod:command", (_event, value) => callback(value));
  },
  onTerminal(callback: (event: TerminalUiEvent) => void): void {
    ipcRenderer.on("cod:terminal", (_event, event: TerminalUiEvent) =>
      callback(event),
    );
  },
};

contextBridge.exposeInMainWorld("cod", bridge);
