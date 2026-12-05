import { test, expect } from "@playwright/test";
import { lstat, mkdir, rename, symlink } from "node:fs/promises";
import path from "node:path";
import type { AppState } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";

test("A selected local Codex recovers one draft after a dangling CLI symlink", async ({}, info) => {
  const app = new ChatApp();
  const draft = "[messenger-media-fixture] Send this invented note once.";
  const reply = "The invented note was received.";
  try {
    await app.prepare();
    const profile = path.join(app.temporary, "invented-codex-profile");
    const bin = path.join(app.temporary, ".local", "bin");
    await Promise.all([mkdir(profile), mkdir(bin, { recursive: true })]);
    const entry = path.join(bin, "codex");
    const target = path.join(bin, "invented-codex-target");
    const removed = path.join(bin, "invented-codex-removed");
    await symlink(process.execPath, target);
    await symlink(target, entry);
    delete app.environment.COD_CODEX_EXECUTABLE;
    app.environment.PATH = `${bin}${path.delimiter}${app.environment.PATH}`;
    app.environment.CODEX_HOME = profile;
    await app.configureManagedCodex({
      options: true,
      reasoningOptions: true,
      configuredDraftModel: "fixture-model",
      configuredDraftReasoning: "medium",
      messengerExplicitOnly: true,
      messengerMedia: { [draft]: { text: reply, final: true } },
    });
    await app.start();
    await app.installManagedCodex(profile);
    const workspace = await app.create("Invented Codex CLI availability");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    await app.command("New chat");
    const paneId = (await app.workspace(workspace)).activePaneId;
    const pane = () => app.pane(paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const button = (name: string) =>
      pane().getByRole("button", { name, exact: true });
    const choices = () =>
      app.page.getByRole("dialog", { name: "Actions", exact: true });
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.filter(
        ({ workspaceId }) => workspaceId === workspace,
      );
    const capture = (name: string) =>
      app.page.screenshot({ path: info.outputPath(`${name}.png`) });
    await expect(button("Model")).toHaveText("Fixture model");
    await button("Provider").click();
    await expect(
      choices().getByRole("button", { name: "Codex", exact: true }),
    ).toBeEnabled();
    await choices().getByRole("button", { name: "Codex", exact: true }).click();
    await composer().fill(draft);
    await capture("codex-available-before-restart");
    await app.stop();

    await rename(target, removed);
    expect((await lstat(entry)).isSymbolicLink()).toBe(true);
    await app.start();
    await expect(composer()).toHaveValue(draft);
    await expect(composer()).toHaveAttribute("placeholder", "Message Codex...");
    const status = () => pane().locator(".conversation-status");
    const check = () => button("Check again");
    const missing =
      "Codex CLI is unavailable. Restore its executable, then check again.";
    await expect(status()).toContainText(missing);
    await expect(button("Model")).toHaveCount(0);
    await expect(check()).toBeVisible();
    await capture("codex-dangling-composer");
    await button("Provider").click();
    const codex = choices().getByRole("button", { name: "Codex", exact: true });
    await expect(codex).toBeDisabled();
    await expect(codex).toHaveAccessibleDescription(missing);
    await capture("codex-dangling-provider-picker");
    await app.page.keyboard.press("Escape");
    await composer().press("Enter");
    await expect(status()).toContainText(missing);
    await expect(composer()).toHaveValue(draft);
    expect(await current()).toHaveLength(0);
    expect(await app.prompts()).toHaveLength(0);
    await app.stop();

    await app.start();
    await expect(composer()).toHaveValue(draft);
    await expect(check()).toBeVisible();
    await rename(removed, target);
    await check().focus();
    await check().press("Enter");
    await expect(check()).toHaveCount(0);
    await expect(composer()).toBeFocused();
    await expect(button("Model")).toHaveText("Fixture model");
    expect(await app.prompts()).toHaveLength(0);
    await capture("codex-dangling-rechecked-draft");
    await composer().press("Enter");
    await expect(pane().getByText(reply, { exact: true })).toBeVisible();
    await expect(composer()).toHaveValue("");
    await expect.poll(async () => (await current())[0]?.status).toBe("ready");
    const chats = await current();
    expect(chats).toHaveLength(1);
    expect(
      chats[0].messages
        .filter(({ role }) => role === "user")
        .map(({ text }) => text),
    ).toEqual([draft]);
    expect(await app.prompts()).toHaveLength(1);
    await capture("codex-restored-sent-once");

    const second = "The invented saved-chat follow-up.";
    const savedId = chats[0].nativeId;
    await composer().fill(second);
    await app.stop();
    // Also cover an explicit absolute override pointing to the dangling entry.
    app.environment.COD_CODEX_EXECUTABLE = entry;
    await rename(target, removed);
    await app.start();
    await expect(composer()).toHaveValue(second);
    await expect(status()).toContainText(missing);
    await expect(button("Model")).toHaveCount(0);
    await capture("codex-dangling-saved-chat");
    await composer().press("Enter");
    await expect(composer()).toHaveValue(second);
    expect(await app.prompts()).toHaveLength(1);
    await rename(removed, target);
    // An explicit Send also rechecks readiness after the binary returns.
    await composer().press("Enter");
    await expect(composer()).toHaveValue("");
    await expect.poll(async () => (await current())[0]?.status).toBe("ready");
    expect((await current())[0].nativeId).toBe(savedId);
    expect(
      (await current())[0].messages
        .filter(({ role }) => role === "user")
        .map(({ text }) => text),
    ).toEqual([draft, second]);
    expect(await app.prompts()).toHaveLength(2);
  } finally {
    await app.cleanup();
  }
});
