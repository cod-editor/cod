import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { createKimiAdapter } from "../../../../src/providers/index";
import { WorkspaceApp } from "../workspace-app";
import { readProtocolRecords, type Provider } from "./protocol-records";

export type { Provider } from "./protocol-records";

// Kimi retains history and native CLI support while in-app turns are paused.
export const interactiveProviders: readonly Provider[] = ["codex"];

export const messengerChart = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAHgAAAAqCAIAAAD3QAh5AAAAjElEQVR4nO3QwQ1AUBQAQb24iw6IMhShCvXoxEVFzq6C//4zyRawmaYfZ31QU/zgJ4EGnasLdNsNejDQoHMFGnSuQAeDnta9VMWNQNcUaNCgQYOOG2jQoKNBL8cWMNCgQYMGDRo0aNA3oasINGjQoEHHDXQwaIGuI9CgcwUadK5Al4bWe4EGnSvQH3UCk5Zwu0tDTP0AAAAASUVORK5CYII=",
  "base64",
);

export interface Chat {
  id: string;
  paneId: string;
  provider: Provider;
  nativeId: string;
  status: "starting" | "ready" | "working" | "waiting" | "failed" | "closed";
  messages: Array<{ id: string; role: string; text: string }>;
  tools: unknown[];
  pendingPermissions: Array<{
    id: string;
    options: Array<{ id: string; label: string }>;
  }>;
}
export class ChatApp extends WorkspaceApp {
  recording = "";
  async prepare() {
    await super.prepare();
    this.recording = path.join(this.temporary, "native-protocol.jsonl");
    await writeFile(this.recording, "");
    const fixture = path.join(
      this.root,
      "tests/e2e/helpers/chat-fixture/provider.mjs",
    );
    for (const provider of ["codex", "kimi"] as const) {
      this.environment[`COD_${provider.toUpperCase()}_EXECUTABLE`] =
        process.execPath;
      this.environment[`COD_${provider.toUpperCase()}_ARGS`] = JSON.stringify([
        fixture,
        provider,
        this.recording,
      ]);
    }
  }
  inspect(id: string) {
    return this.cli<Chat>("conversation", "inspect", "--id", id);
  }
  newChat(workspace: string, provider: Provider | "claude") {
    return this.cli<{ id: string; paneId: string; nativeId: string }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      provider,
      "--cwd",
      this.folders[0],
    );
  }
  async reopenRecordedKimi(workspace: string, prompts: string[]) {
    const cwd = this.folders[0];
    const adapter = createKimiAdapter({
      cwd,
      executable: process.execPath,
      args: JSON.parse(this.environment.COD_KIMI_ARGS),
      env: this.environment,
    });
    let nativeId: string;
    try {
      nativeId = (await adapter.create()).nativeId;
      for (const prompt of prompts) await adapter.send(prompt);
    } finally {
      await adapter.dispose();
    }
    return this.cli<{ id: string; paneId: string; nativeId: string }>(
      "conversation",
      "resume",
      "--workspace",
      workspace,
      "--provider",
      "kimi",
      "--cwd",
      cwd,
      "--native-id",
      nativeId,
    );
  }
  send(id: string, text: string) {
    return this.cli("conversation", "send", "--id", id, "--text", text);
  }
  async installManagedCodex(profile: string) {
    await this.page.evaluate(async (profilePath) => {
      const preview = (await window.cod.invoke({
        op: "agent-integration.inspect",
        provider: "codex",
        profilePath,
      })) as { previewHash: string };
      await window.cod.invoke({
        op: "agent-integration.install",
        provider: "codex",
        profilePath,
        expectedPreviewHash: preview.previewHash,
      });
    }, profile);
  }
  async startManagedCodex(options: Record<string, unknown> = {}) {
    await this.stop();
    const profile = path.join(this.temporary, "invented-managed-codex-profile");
    await mkdir(profile);
    this.environment.CODEX_HOME = profile;
    await this.configureManagedCodex(options);
    await this.start();
    await this.installManagedCodex(profile);
  }
  async configureManagedCodex(
    options: Record<string, unknown> = {},
    otherProviders: Record<string, unknown> = {},
  ) {
    await this.configure({
      ...otherProviders,
      codex: { ...options, managedMessengerTrust: "trusted" },
    });
  }
  async configure(value: Record<string, unknown>) {
    const file = this.recording + ".config.json";
    const temporary = file + "." + randomUUID();
    // A running provider may read the config while a test releases its next action.
    await writeFile(temporary, JSON.stringify(value));
    await rename(temporary, file);
  }
  records() {
    return readProtocolRecords(this.recording);
  }
  async prompts() {
    return (await this.records()).filter((record) =>
      ["turn/start", "session/prompt"].includes(record.message?.method ?? ""),
    );
  }
}
