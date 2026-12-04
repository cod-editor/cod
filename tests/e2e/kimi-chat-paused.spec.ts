import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { kimiChatPaused } from "../../src/providers/types";
import type { AppState } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";

test("Kimi paused in Cod preserves native history and CLI continuation", async ({}, info) => {
  const app = new ChatApp();
  try {
    await app.prepare();
    const nativeId = "kimi-fixture-saved-conversation";
    const nativeName = "Invented Kimi archive";
    const oldPrompt = "An earlier question about an invented meadow";
    const oldReply = "An earlier answer about invented wildflowers";
    const blockedDraft = "An unsent follow-up about a fictional forest";
    const directory = app.recording + ".sessions";
    await mkdir(directory);
    await writeFile(
      path.join(directory, nativeId + ".json"),
      JSON.stringify([
        {
          items: [
            {
              type: "userMessage",
              content: [{ type: "text", text: oldPrompt }],
            },
            { type: "agentMessage", text: oldReply },
          ],
        },
      ]),
    );
    await app.configure({
      kimi: { sessions: [{ nativeId, cwd: app.folders[0], name: nativeName }] },
    });
    await app.start();
    const workspace = await app.create("Invented Kimi compatibility probe");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    await app.page
      .getByRole("button", { name: "Provider", exact: true })
      .click();
    const kimiChoice = app.page.getByRole("button", {
      name: "Kimi",
      exact: true,
    });
    await expect(kimiChoice).toBeDisabled();
    await expect(kimiChoice).toHaveAttribute("title", /Kimi are paused/);
    await app.page.screenshot({
      path: info.outputPath("paused-new-provider.png"),
    });
    await app.page.keyboard.press("Escape");

    await app.command("Open existing native session");
    const picker = app.page.getByRole("dialog", {
      name: "Open existing session",
      exact: true,
    });
    await picker
      .getByRole("combobox", { name: "Provider", exact: true })
      .selectOption("kimi");
    await picker.getByRole("button", { name: new RegExp(nativeName) }).click();
    await expect(picker).toBeHidden();
    const saved = (await app.cli<AppState>("state")).conversations.find(
      (item) => item.nativeId === nativeId,
    )!;
    expect(saved).toBeDefined();
    const pane = app.pane(saved.paneId);
    const transcript = pane.getByRole("region", {
      name: "Conversation transcript",
      exact: true,
    });
    await expect(
      transcript.getByText(oldPrompt, { exact: true }),
    ).toBeVisible();
    await expect(transcript.getByText(oldReply, { exact: true })).toBeVisible();
    const status = pane.getByRole("status", { name: "Conversation status" });
    await expect(status).toContainText(kimiChatPaused);
    await expect(status).toContainText("Continue in CLI");
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    await input.fill(blockedDraft);
    await input.press("Enter");
    await expect(input).toHaveValue(blockedDraft);
    await expect(status).toContainText("Continue in CLI");
    await expect
      .poll(
        async () =>
          (await app.cli<AppState>("state")).workspaces.find(
            (item) => item.id === workspace,
          )?.chatDrafts?.[saved.paneId]?.text,
      )
      .toBe(blockedDraft);
    const rejected = await app.raw(
      "conversation",
      "send",
      "--id",
      saved.id,
      "--text",
      blockedDraft,
    );
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain(kimiChatPaused);
    expect(await app.prompts()).toHaveLength(0);
    const afterRejectedSend = (
      await app.cli<AppState>("state")
    ).conversations.find((item) => item.id === saved.id)!;
    expect(afterRejectedSend.queuedMessages ?? []).toHaveLength(0);
    expect(afterRejectedSend.nativeId).toBe(nativeId);
    await app.page.screenshot({
      path: info.outputPath("saved-kimi-paused.png"),
    });

    await app.command("Continue in CLI");
    await expect
      .poll(
        async () =>
          (await app.cli<AppState>("state")).conversations.find(
            (item) => item.id === saved.id,
          )?.handoffTerminalId,
      )
      .toBeTruthy();
    const state = await app.cli<AppState>("state");
    const conversation = state.conversations.find(
      (item) => item.id === saved.id,
    )!;
    const terminal = state.terminals.find(
      (item) => item.id === conversation.handoffTerminalId,
    )!;
    expect(terminal.nativeConversationId).toBe(saved.id);
    expect(conversation.nativeId).toBe(nativeId);
    expect(terminal.cwd).toBe(app.folders[0]);
    const argv = execFileSync(
      "ps",
      ["-p", String(terminal.pid), "-o", "args="],
      { encoding: "utf8" },
    );
    expect(argv).toContain("--session " + nativeId);
    expect(await app.prompts()).toHaveLength(0);
  } finally {
    await app.cleanup();
  }
});
