import { messengerGuidance } from "../../plugins/cod/messenger.ts";
import { accentIcon } from "./helpers/accent-icon";
import { checkAgentReviewClose } from "./helpers/review-close";
import { readWorkspaceChatDraftBody } from "./helpers/workspace-state";
import {
  openWorkspaceState,
  readWorkspaceState,
  writeWorkspaceState,
} from "../support/workspace-state";
import { test, expect, type Locator } from "@playwright/test";
import type {
  AppState,
  ConversationState,
  ReviewSummary,
} from "../../src/types";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import {
  LocalOwnerUnavailable,
  LocalProviderOwner,
} from "../../src/providers/local-owner-client";
import { writeDetachedInputReceipt } from "../../src/providers/detached-input-receipt";
import {
  readDetachedFinal,
  readDetachedPlainPosts,
} from "../../src/providers/detached-messenger";
import { readDetachedMedia } from "../../src/providers/detached-media";
import { localOwnerSockets } from "../../src/providers/local-owner-protocol";
import { createServer } from "node:http";
import path from "node:path";
import {
  cp,
  mkdir,
  readFile,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import { invokeCommand } from "../../src/command-client";
import {
  ChatApp,
  interactiveProviders,
  messengerChart,
  type Chat,
  type Provider,
} from "./helpers/chat-fixture/harness";
import { kimiChatPaused } from "../../src/providers/types";
import { questionAnswers } from "../../src/codex-questions";
import {
  messengerAnswerPrompt,
  messengerSavedAnswerPrompt,
} from "../../src/messenger";
import {
  messengerGroupAnswer,
  messengerQuestionGroup,
  storedMessengerQuestionGroup,
} from "./helpers/chat-fixture/messenger-group";
import { modifier, tabTo } from "./helpers/workspace-app";
import {
  createCodexAdapter,
  createKimiAdapter,
} from "../../src/providers/index";

// These exercise real Electron and native-protocol subprocesses, not live model access.
// AC6 requires a separately recorded authenticated Codex/Kimi app + native CLI run.
let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.start();
});
test.afterEach(async () => {
  await shell?.cleanup();
});
const transcript = (chat: { paneId: string }) =>
  shell
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript", exact: true });
async function expandActivity(pane: Locator) {
  for (const activity of await pane.locator("details.turn-activity").all())
    if ((await activity.getAttribute("open")) === null)
      await activity.locator(":scope > summary").click();
}
const status = (id: string) => shell.inspect(id).then((chat) => chat.status);
const text = (chat: Pick<Chat, "messages">) =>
  chat.messages.map((message) => message.text).join("\n");

async function expectHiddenNativeReply(
  chat: { id: string; paneId: string },
  reply: string | RegExp,
) {
  await expect.poll(() => textFromInspection(chat.id)).toMatch(reply);
  await expect(transcript(chat)).not.toContainText(reply);
}

async function openSavedCodexHistory(workspace: string, text: string) {
  const nativeId = "codex-fixture-existing-history";
  const history = shell.recording + ".sessions";
  await mkdir(history, { recursive: true });
  await writeFile(
    path.join(history, nativeId + ".json"),
    JSON.stringify([
      {
        id: "saved-turn",
        status: "completed",
        items: [
          {
            id: "saved-prompt",
            type: "userMessage",
            content: [{ type: "text", text }],
          },
          { id: "saved-reply", type: "agentMessage", text: `DONE ${text}` },
        ],
      },
    ]),
  );
  return shell.cli<Chat>(
    "conversation",
    "resume",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    shell.folders[0],
    "--native-id",
    nativeId,
  );
}

for (const detached of [false, true]) {
  test(`Local Codex reviews and approves the exact hook without replacing its native session (${detached ? "detached" : "direct"})`, async ({}, info) => {
    const owner = detached ? new LocalProviderOwner(shell.data) : undefined;
    try {
      if (owner)
        await shell.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":true}',
        );
      const hash = "sha256:" + "a".repeat(64);
      const command = String.raw`printf '%s\n' 'Invented hook'`;
      const configure = (
        currentHash: string,
        currentCommand: string,
        otherOwnerProfile = false,
      ) =>
        shell.configure({
          codex: {
            localHookReview: {
              hash: currentHash,
              command: currentCommand,
              otherOwnerProfile,
            },
          },
        });
      await configure(hash, command);
      const workspace = await shell.create("Invented hook workspace");
      const chat = await shell.newChat(workspace, "codex");
      const inspect = () =>
        shell.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const original = await inspect();
      const nativeId = original.nativeId;
      expect(nativeId).toBeTruthy();
      expect(!!original.detachedOwner).toBe(detached);
      const tab = shell.page
        .getByRole("tab")
        .and(shell.page.locator(`[data-tab-id="${chat.paneId}"]`));
      await tab.press("Shift+F10");
      await shell.page
        .getByRole("dialog", { name: "Actions", exact: true })
        .getByRole("button", { name: "Review hooks…", exact: true })
        .click();
      const review = shell.page.getByRole("dialog", {
        name: "Review Codex hooks",
      });
      const approve = review.getByRole("button", { name: "Trust Stop hook…" });
      const trustFile = shell.recording + ".hook-review-trust";
      const saved = () => readFile(trustFile, "utf8").catch(() => undefined);
      const setConfirmation = (response: number, defer = false) =>
        shell.app!.evaluate(
          ({ dialog }, { response, defer }) => {
            const original = dialog.showMessageBox.bind(dialog);
            dialog.showMessageBox = ((
              ...args: Parameters<typeof dialog.showMessageBox>
            ) => {
              const options = args.at(-1) as Electron.MessageBoxOptions;
              if (options.title !== "Codex hook trust")
                return Reflect.apply(original, dialog, args);
              dialog.showMessageBox = original;
              if (
                options.defaultId !== 0 ||
                options.cancelId !== 0 ||
                !options.detail?.includes("Invented hook")
              )
                throw new Error(
                  "Missing invented approval detail and Cancel default",
                );
              const result = { response, checkboxChecked: false };
              if (!defer) return Promise.resolve(result);
              return new Promise((resolve) => {
                Object.assign(globalThis, {
                  finishHookConfirmation: () => resolve(result),
                });
              });
            }) as typeof dialog.showMessageBox;
          },
          { response, defer },
        );

      await expect(review.getByText("Project · Review required")).toBeVisible();
      await expect(review.getByLabel("Hook source")).toContainText(
        ".codex/hooks.json",
      );
      await expect(review.getByLabel("Hook command")).toHaveText(command);
      await expect(review.getByRole("button", { name: "Close" })).toBeFocused();
      await shell.page.screenshot({
        path: info.outputPath("codex-hook-review.png"),
      });
      expect(await shell.prompts()).toHaveLength(0);
      expect(await saved()).toBeUndefined();

      await setConfirmation(0);
      await approve.click();
      await expect(review.getByRole("button", { name: "Close" })).toBeFocused();
      await expect(approve).toBeVisible();
      expect(await saved()).toBeUndefined();

      const changedHash = "sha256:" + "b".repeat(64);
      const changedCommand = String.raw`printf '%s\n' 'Invented hook changed'`;
      await setConfirmation(1, true);
      await approve.click();
      await expect
        .poll(() =>
          shell.app!.evaluate(() =>
            Reflect.has(globalThis, "finishHookConfirmation"),
          ),
        )
        .toBe(true);
      await configure(changedHash, changedCommand);
      await shell.app!.evaluate(() => {
        Reflect.get(globalThis, "finishHookConfirmation")();
        Reflect.deleteProperty(globalThis, "finishHookConfirmation");
      });
      await expect(review.getByText(/This hook changed/)).toBeVisible();
      expect(await saved()).toBeUndefined();

      await configure(changedHash, changedCommand, true);
      await review.getByRole("button", { name: "Refresh" }).click();
      await expect(review.getByLabel("Hook command")).toHaveText(
        changedCommand,
      );
      await setConfirmation(1);
      await approve.click();
      await expect(review.getByRole("alert")).toContainText(
        "This chat is using a different Codex profile.",
      );
      expect(await saved()).toBeUndefined();

      await configure(changedHash, changedCommand);
      await review.getByRole("button", { name: "Refresh" }).click();
      await expect(approve).toBeVisible();
      await setConfirmation(1);
      await approve.click();
      await expect(review.getByRole("status")).toHaveText(
        "Codex confirmed trust for this hook.",
      );
      await expect(review.getByText("Project · Trusted")).toBeVisible();
      expect(await saved()).toBe(changedHash);
      await shell.page.screenshot({
        path: info.outputPath("codex-hook-trusted.png"),
      });
      await review.getByRole("button", { name: "Close" }).press("Enter");
      await expect(tab).toBeFocused();
      const refreshed = await inspect();
      expect(refreshed.nativeId).toBe(nativeId);
      expect(refreshed.detachedOwner?.generation).toBe(
        original.detachedOwner?.generation,
      );

      await configure(hash, command);
      await tab.press("Shift+F10");
      await shell.page
        .getByRole("dialog", { name: "Actions", exact: true })
        .getByRole("button", { name: "Review hooks…", exact: true })
        .click();
      await expect(
        review.getByText("Project · Changed since approval"),
      ).toBeVisible();
      expect(await saved()).toBe(changedHash);
      expect(await shell.prompts()).toHaveLength(0);
      const reload = (await shell.records()).find(
        ({ message }) =>
          message?.method === "config/batchWrite" &&
          JSON.stringify(message.params) ===
            JSON.stringify({ edits: [], reloadUserConfig: true }),
      );
      expect(reload?.nativeId).toBe(nativeId);
    } finally {
      if (owner) {
        await shell.stop();
        await owner.stop();
      }
    }
  });
}

test("Default managed Codex first run recovers the draft after reviewed setup", async ({}, info) => {
  await shell.stop();
  const profile = path.join(shell.temporary, "managed-codex-first-run");
  await mkdir(profile);
  shell.environment.CODEX_HOME = profile;
  const draft = "[messenger-media-fixture] Invented first-run draft";
  const final = "The invented first-run draft is delivered.";
  const configure = (trust: "untrusted" | "trusted") =>
    shell.configure({
      codex: {
        managedMessengerTrust: trust,
        messengerExplicitOnly: true,
        messengerMedia: { [draft]: { text: final, final: true } },
      },
    });
  await configure("untrusted");
  await shell.start();
  const workspace = await shell.create("Invented first-run setup");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const id = (await shell.workspace(workspace)).activePaneId;
  const pane = () => shell.pane(id);
  const input = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const selected = async () =>
    (await shell.cli<AppState>("state")).conversations.find(
      ({ workspaceId }) => workspaceId === workspace,
    );
  await pane().getByRole("button", { name: "Not now", exact: true }).click();
  await input().fill(draft);
  await input().press("Enter");
  await expect(pane()).toContainText(
    "Review the managed Codex integration to make the messaging Stop hook available.",
  );
  await expect(input()).toHaveValue(draft);
  await expect(
    pane().getByRole("button", { name: "Set up integration", exact: true }),
  ).toHaveCount(0);
  expect(await shell.prompts()).toHaveLength(0);
  const before = await selected();

  const review = () =>
    pane().getByRole("button", { name: "Review integration", exact: true });
  await expect(review()).toBeVisible();
  await input().press("Shift+Tab");
  await expect(review()).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("first-run-setup-draft.png"),
  });
  await review().press("Enter");
  const dialog = shell.page.getByRole("dialog", {
    name: "Agent integration",
  });
  await expect(
    dialog.getByRole("textbox", { name: "Agent profile directory" }),
  ).toHaveValue(profile);
  await dialog
    .getByRole("button", { name: "Preview changes", exact: true })
    .click();
  await expect(dialog).toContainText("messenger-stop-v1");
  await dialog
    .getByRole("button", { name: "Install integration", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toHaveText("Integration installed.");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  await expect(input()).toHaveValue(draft);

  await shell.stop();
  await shell.start();
  await expect(input()).toHaveValue(draft);
  await input().press("Enter");
  await expect(pane()).toContainText(
    "Review and trust the Cod messaging Stop hook in Codex.",
  );
  await expect(input()).toHaveValue(draft);
  expect(await shell.prompts()).toHaveLength(0);
  await expect(review()).toHaveCount(0);
  await shell.page.screenshot({
    path: info.outputPath("first-run-trust-draft.png"),
  });

  await shell.stop();
  await configure("trusted");
  await shell.start();
  await expect(input()).toHaveValue(draft);
  expect(await shell.prompts()).toHaveLength(0);
  await input().press("Enter");
  await expect(pane().getByText(final, { exact: true })).toBeVisible();
  await expect(input()).toHaveValue("");
  await expect.poll(async () => (await selected())?.status).toBe("ready");
  const saved = await selected();
  expect(
    saved?.messages
      .filter(({ role }) => role === "user")
      .map(({ text }) => text),
  ).toEqual([draft]);
  expect(saved?.messengerMessages?.filter(({ final }) => final)).toHaveLength(
    1,
  );
  if (before) expect(saved?.nativeId).toBe(before.nativeId);
  expect(await shell.prompts()).toHaveLength(1);
});

test("Managed Codex reloads a stale thread hook snapshot before retrying the saved draft", async () => {
  await shell.stop();
  const profile = path.join(shell.temporary, "managed-codex-stale-hook");
  await mkdir(profile);
  shell.environment.CODEX_HOME = profile;
  const prompt = "[messenger-media-fixture] Invented stale hook draft";
  const draft = `${prompt}[Image 1]`;
  const nativePrompt = `${draft}[Image 1]`;
  const next = "[messenger-media-fixture] Invented action after restart";
  await shell.configure({
    codex: {
      managedMessengerTrust: false,
      managedMessengerSnapshot: true,
      messengerExplicitOnly: true,
      messengerMedia: {
        [nativePrompt]: { text: "Recovered stale hook draft.", final: true },
        [next]: { text: "Action after restart succeeded.", final: true },
      },
    },
  });
  await shell.start();
  await shell.cli(
    "settings",
    "update",
    "--values",
    '{"chat.detachedSessions":true}',
  );
  const workspace = await shell.create("Invented stale hook recovery");
  const chat = await shell.newChat(workspace, "codex");
  const inspect = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  const original = await inspect();
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  await composer().fill(prompt);
  await composer().evaluate((input) => {
    const data = new DataTransfer();
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
      ),
      (value) => value.charCodeAt(0),
    );
    data.items.add(new File([png], "invented.png", { type: "image/png" }));
    input.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true }),
    );
  });
  await expect(composer()).toHaveValue(draft);
  await expect(pane().locator(".composer-images img")).toHaveCount(1);
  await composer().press("Enter");
  await expect(pane()).toContainText("Review the managed Codex integration");
  await expect(composer()).toHaveValue(draft);
  expect((await inspect()).turns ?? []).toHaveLength(0);
  expect(await shell.prompts()).toHaveLength(0);

  await shell.installManagedCodex(profile);
  await shell.configureManagedCodex({
    managedMessengerSnapshot: true,
    messengerExplicitOnly: true,
    messengerMedia: {
      [nativePrompt]: { text: "Recovered stale hook draft.", final: true },
      [next]: { text: "Action after restart succeeded.", final: true },
    },
  });
  await composer().press("Enter");
  await expect.poll(async () => (await shell.prompts()).length).toBe(1);
  expect((await shell.prompts())[0].message?.params?.input).toEqual([
    { type: "text", text: draft },
    { type: "text", text: "[Image 1]" },
    expect.objectContaining({ type: "image" }),
  ]);
  await expect(transcript(chat)).toContainText("Recovered stale hook draft.");
  await expect(composer()).toHaveValue("");
  const recovered = await inspect();
  expect(recovered.nativeId).toBe(original.nativeId);
  expect(
    recovered.messages
      .filter(({ role }) => role === "user")
      .map(({ text, images }) => ({ text, images: images?.length ?? 0 })),
  ).toEqual([{ text: draft, images: 1 }]);
  expect(await shell.prompts()).toHaveLength(1);

  await shell.stop();
  await shell.start();
  await expect(transcript(chat)).toContainText("Recovered stale hook draft.");
  await composer().fill(next);
  await composer().press("Enter");
  await expect(transcript(chat)).toContainText(
    "Action after restart succeeded.",
  );
  const saved = await inspect();
  expect(saved.nativeId).toBe(original.nativeId);
  expect(
    saved.messages
      .filter(({ role }) => role === "user")
      .map(({ text }) => text),
  ).toEqual([draft, next]);
  expect(await shell.prompts()).toHaveLength(2);
});

test("Fresh detached Codex keeps the same draft and thread until managed messaging is ready", async () => {
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.stop();
    const profile = path.join(
      shell.temporary,
      "invented-first-detached-profile",
    );
    await mkdir(profile);
    shell.environment.CODEX_HOME = profile;
    await shell.configure({ codex: { managedMessengerTrust: "untrusted" } });
    await shell.start();
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented detached first run");
    const chat = await shell.newChat(workspace, "codex");
    const draft = "[messenger-media-fixture] Send the first detached request";
    const final = "The first detached reply arrived through Cod messaging.";
    const pane = () => shell.pane(chat.paneId);
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const inspect = () =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const original = await inspect();
    await input().fill(draft);
    await input().press("Enter");
    await expect(pane()).toContainText("Review the managed Codex integration");
    await expect(input()).toHaveValue(draft);
    expect(await shell.prompts()).toHaveLength(0);
    expect((await inspect()).turns ?? []).toHaveLength(0);

    await shell.installManagedCodex(profile);
    await input().press("Enter");
    await expect(pane()).toContainText(
      "Review and trust the Cod messaging Stop hook in Codex.",
    );
    await expect(input()).toHaveValue(draft);
    expect(await shell.prompts()).toHaveLength(0);
    expect((await inspect()).detachedOwner?.generation).toBe(
      original.detachedOwner?.generation,
    );

    await shell.configureManagedCodex({
      messengerExplicitOnly: true,
      messengerMedia: { [draft]: { text: final, final: true } },
    });
    await input().press("Enter");
    await expect(transcript(chat)).toContainText(final);
    await expect(input()).toHaveValue("");
    const sent = await inspect();
    expect(sent.nativeId).toBe(chat.nativeId);
    expect(sent.turns?.at(-1)?.messengerOutput).toBe(true);
    const savedPost = sent.messages.find(
      ({ role, text }) => role === "user" && text === draft,
    )?.post;
    expect(savedPost?.postedAt).toEqual(expect.any(String));
    const post = () =>
      transcript(chat).locator(".chat-message.user").filter({ hasText: draft });
    await expect(post()).toHaveAttribute("data-message-id", savedPost!.id);
    await expect(post().locator("time")).toHaveAttribute(
      "datetime",
      savedPost!.postedAt,
    );
    await shell.stop();
    await shell.start();
    await expect(post()).toHaveCount(1);
    await expect(post()).toHaveAttribute("data-message-id", savedPost!.id);
    await expect(post().locator("time")).toHaveAttribute(
      "datetime",
      savedPost!.postedAt,
    );
    expect(await shell.prompts()).toHaveLength(1);
  } finally {
    await shell.stop();
    await owner.stop();
  }
});

test("An upgraded Codex profile retains its draft and history until exact native Stop trust", async ({}, info) => {
  await shell.stop();
  const profile = path.join(shell.temporary, "invented-old-managed-codex");
  await mkdir(profile);
  shell.environment.CODEX_HOME = profile;
  const draft = "[messenger-media-fixture] Invented saved draft across upgrade";
  const oldPrompt = "An invented message from before the upgrade";
  const final = "The invented upgraded draft was delivered.";
  const configure = (trust: "untrusted" | "trusted") =>
    shell.configure({
      codex: {
        managedMessengerTrust: trust,
        messengerExplicitOnly: true,
        messengerMedia: { [draft]: { text: final, final: true } },
      },
    });
  await configure("untrusted");
  await shell.start();
  await shell.installManagedCodex(profile);

  const hooksPath = path.join(profile, "hooks.json");
  const configPath = path.join(profile, "config.toml");
  const manifestPath = path.join(profile, "cod-integration/manifest.json");
  const runnerPath = path.join(profile, "cod-integration/status-hook.mjs");
  const hook = (command: string) => ({
    hooks: [{ type: "command", command, timeout: 5 }],
  });
  const unrelatedTrust =
    '[hooks.state."invented-unrelated-hook"]\ntrusted_hash = "invented"\n';
  const { stopCommand, ...oldReceipt } = JSON.parse(
    await readFile(manifestPath, "utf8"),
  );
  expect(stopCommand).toBe(`${oldReceipt.command} messenger-stop-v1`);
  const previousRunner = 'process.stdout.write("{}");\n';
  await writeFile(runnerPath, previousRunner);
  oldReceipt.hashes["status-hook.mjs"] = createHash("sha256")
    .update(previousRunner)
    .digest("hex");
  await writeFile(manifestPath, JSON.stringify(oldReceipt, null, 2) + "\n");
  const original = JSON.parse(await readFile(hooksPath, "utf8"));
  const unrelatedBefore = hook("echo invented-before");
  const unrelatedAfter = hook("echo invented-after");
  const oldHooks = {
    ...original,
    hooks: {
      ...original.hooks,
      PostToolUse: [...original.hooks.PostToolUse, unrelatedAfter],
      Stop: [unrelatedBefore, hook(oldReceipt.command), unrelatedAfter],
    },
  };
  const oldHooksText = JSON.stringify(oldHooks, null, 2) + "\n";
  await writeFile(hooksPath, oldHooksText);
  await writeFile(configPath, unrelatedTrust);

  const workspace = await shell.create("Invented older Codex chat");
  const chat = await openSavedCodexHistory(workspace, oldPrompt);
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const state = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  const review = () =>
    pane().getByRole("button", { name: "Review integration", exact: true });
  await expect(transcript(chat)).toContainText(`DONE ${oldPrompt}`);
  await expect.poll(async () => (await state()).status).toBe("ready");
  await composer().fill(draft);
  await expect
    .poll(() => readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId))
    .toContain(draft);
  expect(await shell.prompts()).toHaveLength(0);
  await shell.stop();

  await shell.start();
  await expect(composer()).toHaveValue(draft);
  await expect(transcript(chat)).toContainText(`DONE ${oldPrompt}`);
  await composer().press("Enter");
  await expect(review()).toBeVisible();
  expect(await shell.prompts()).toHaveLength(0);
  expect((await state()).nativeId).toBe(chat.nativeId);
  await composer().press("Shift+Tab");
  await expect(review()).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("upgraded-profile-review-integration.png"),
  });
  await review().press("Enter");
  const dialog = shell.page.getByRole("dialog", {
    name: "Agent integration",
  });
  await expect(
    dialog.getByRole("textbox", { name: "Agent profile directory" }),
  ).toHaveValue(profile);
  await dialog.getByRole("button", { name: "Preview changes" }).click();
  await expect(dialog).toContainText("messenger-stop-v1");
  expect(await readFile(hooksPath, "utf8")).toBe(oldHooksText);
  expect(await readFile(runnerPath, "utf8")).toBe(previousRunner);
  expect(await readFile(configPath, "utf8")).toBe(unrelatedTrust);
  await dialog
    .getByRole("button", { name: "Install integration", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toHaveText("Integration installed.");
  await dialog.getByRole("button", { name: "Done", exact: true }).click();
  expect(JSON.parse(await readFile(hooksPath, "utf8"))).toEqual({
    ...oldHooks,
    hooks: {
      ...oldHooks.hooks,
      Stop: [unrelatedBefore, hook(stopCommand), unrelatedAfter],
    },
  });
  const installedRunner = await readFile(runnerPath);
  expect(installedRunner).toEqual(
    await readFile("plugins/cod/hooks/status-hook.mjs"),
  );
  expect(JSON.parse(await readFile(manifestPath, "utf8"))).toEqual({
    ...oldReceipt,
    stopCommand,
    hashes: {
      ...oldReceipt.hashes,
      "status-hook.mjs": createHash("sha256")
        .update(installedRunner)
        .digest("hex"),
    },
  });
  expect(await readFile(configPath, "utf8")).toBe(unrelatedTrust);

  await shell.stop();
  await shell.start();
  await expect(composer()).toHaveValue(draft);
  await composer().press("Enter");
  await expect(pane()).toContainText(
    "Review and trust the Cod messaging Stop hook in Codex.",
  );
  await expect(review()).toHaveCount(0);
  await expect(composer()).toHaveValue(draft);
  expect((await state()).nativeId).toBe(chat.nativeId);
  expect(await shell.prompts()).toHaveLength(0);
  await shell.page.screenshot({
    path: info.outputPath("upgraded-profile-trust-draft.png"),
  });

  await shell.stop();
  await configure("trusted");
  await shell.start();
  await expect(composer()).toHaveValue(draft);
  await composer().press("Enter");
  await expect(
    transcript(chat).getByText(final, { exact: true }),
  ).toBeVisible();
  await expect(composer()).toHaveValue("");
  await expect.poll(async () => (await state()).status).toBe("ready");
  const admitted = await state();
  expect(admitted.nativeId).toBe(chat.nativeId);
  expect(admitted.turns?.at(-1)?.messengerCompletion?.state).toBe("covered");
  expect(admitted.messengerMessages?.filter(({ final }) => final)).toHaveLength(
    1,
  );

  await shell.stop();
  await shell.start();
  await expect(transcript(chat)).toContainText(`DONE ${oldPrompt}`);
  await expect(transcript(chat).getByText(final, { exact: true })).toHaveCount(
    1,
  );
  await expect(composer()).toHaveValue("");
  const restored = await state();
  expect(restored.nativeId).toBe(chat.nativeId);
  expect(
    restored.messages
      .filter(({ role }) => role === "user")
      .map(({ text }) => text),
  ).toEqual([oldPrompt, draft]);
  expect(await shell.prompts()).toHaveLength(1);
  expect(await readFile(configPath, "utf8")).toBe(unrelatedTrust);
});

test("Managed Codex Messenger requires the owned native Stop before admitting a draft", async ({}, info) => {
  await shell.stop();
  const profile = path.join(shell.temporary, "managed-codex-profile");
  await mkdir(profile);
  shell.environment.CODEX_HOME = profile;
  const draft = "[messenger-media-fixture] Invented pending managed reply";
  const final = "The invented managed response is saved.";
  const oldPrompt = "An invented saved ordinary reply";
  const failedDraft = "Keep this draft when the installed receipt is removed";
  const configure = (trust: "untrusted" | "trusted") =>
    shell.configure({
      codex: {
        managedMessengerTrust: trust,
        messengerExplicitOnly: true,
        messengerMedia: { [draft]: { text: final, final: true } },
      },
    });
  await configure("untrusted");
  await shell.start();
  const workspace = await shell.create("Invented managed Codex readiness");
  const chat = await openSavedCodexHistory(workspace, oldPrompt);
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const state = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  const submit = () => composer().press(`${modifier}+Enter`);
  await expect(transcript(chat)).toContainText(`DONE ${oldPrompt}`);
  await expect.poll(async () => (await state()).status).toBe("ready");
  await shell.installManagedCodex(profile);
  await shell.stop();
  await shell.start();
  await expect(transcript(chat)).toContainText(`DONE ${oldPrompt}`);
  const previous = await shell.prompts();
  expect(previous).toHaveLength(0);

  await composer().fill(draft);
  await submit();
  await expect(pane()).toContainText(
    "Review and trust the Cod messaging Stop hook in Codex.",
  );
  await expect(composer()).toHaveValue(draft);
  expect((await state()).turns ?? []).toHaveLength(0);
  expect(await shell.prompts()).toHaveLength(0);
  const review = pane().getByRole("button", {
    name: "Review integration",
    exact: true,
  });
  await expect(review).toHaveCount(0);

  const runner = path.join(profile, "cod-integration/status-hook.mjs");
  const bytes = await readFile(runner);
  await writeFile(
    runner,
    Buffer.concat([bytes, Buffer.from("\n// Invented changed runner\n")]),
  );
  await submit();
  await expect(pane()).toContainText(
    "Review the managed Codex integration to make the messaging Stop hook available.",
  );
  await expect(composer()).toHaveValue(draft);
  expect(await shell.prompts()).toHaveLength(0);
  await expect(review).toBeVisible();
  await composer().press("Shift+Tab");
  await expect(review).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("managed-codex-review-integration.png"),
  });
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await expect(review).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("managed-codex-review-integration-narrow.png"),
  });
  await review.press("Enter");
  const dialog = shell.page.getByRole("dialog", {
    name: "Agent integration",
  });
  await expect(
    dialog.getByRole("textbox", { name: "Agent profile directory" }),
  ).toHaveValue(profile);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(composer()).toHaveValue(draft);
  expect(await shell.prompts()).toHaveLength(0);
  await writeFile(runner, bytes);

  await shell.stop();
  await configure("trusted");
  await shell.start();
  await expect(composer()).toHaveValue(draft);
  expect((await state()).nativeId).toBe(chat.nativeId);
  expect(await shell.prompts()).toHaveLength(0);
  await submit();
  await expect(transcript(chat)).toContainText(final);
  await expect(transcript(chat)).toContainText(`DONE ${oldPrompt}`);
  await expect(transcript(chat)).not.toContainText(
    "Ordinary assistant output still visible",
  );
  await expect.poll(async () => (await state()).status).toBe("ready");
  await expect(composer()).toHaveValue("");
  const saved = await state();
  expect(
    saved.messages
      .filter(({ role }) => role === "user")
      .map(({ text }) => text),
  ).toEqual([oldPrompt, draft]);
  expect(saved.turns?.at(-1)?.messengerOutput).toBe(true);
  expect(saved.turns?.at(-1)?.messengerCompletion?.state).toBe("covered");
  expect(saved.messengerMessages?.[0]?.coveredInputId).toBe(
    saved.turns?.at(-1)?.acceptedInputId,
  );
  const prompts = await shell.prompts();
  expect(prompts).toHaveLength(1);
  expect(prompts[0].message?.params?.additionalContext).toMatchObject({
    "cod-messenger": {
      kind: "application",
      value: messengerGuidance,
    },
  });

  await shell.send(chat.id, "[approve] Invented managed permission");
  const deny = pane().getByRole("button", { name: "Deny", exact: true });
  await expect(deny).toBeVisible();
  expect((await state()).pendingPermissions).toHaveLength(1);
  await deny.click();
  await expect.poll(async () => (await state()).status).toBe("ready");
  expect((await state()).pendingPermissions).toHaveLength(0);
  await expect(transcript(chat)).not.toContainText("DENIED [approve]");

  await shell.stop();
  await unlink(path.join(profile, "cod-integration/manifest.json"));
  await shell.start();
  await expect(transcript(chat)).toContainText(final);
  await composer().fill(failedDraft);
  await submit();
  await expect(pane()).toContainText(
    "Review the managed Codex integration to make the messaging Stop hook available.",
  );
  await expect(composer()).toHaveValue(failedDraft);
  expect((await state()).nativeId).toBe(chat.nativeId);
  expect(await shell.prompts()).toHaveLength(2);
});

test("Managed Codex Messenger requires a new final after a native steer", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Codex final coverage");
  const chat = await shell.newChat(workspace, "codex");
  const current = async () =>
    (await shell.cli<AppState>("state")).conversations.find(
      ({ id }) => id === chat.id,
    )!;
  await shell.send(
    chat.id,
    "[messenger-final-then-steer] Initial invented request",
  );
  await expect(transcript(chat)).toContainText("Initial result");
  const initial = (await current()).messengerMessages?.[0]?.coveredInputId;
  expect(initial).toBeTruthy();
  const composer = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Invented follow-up reached the active provider");
  await composer.press("Enter");
  await expect(transcript(chat)).toContainText(
    "Invented follow-up reached the active provider",
  );
  await expect
    .poll(async () => {
      const input = (await current()).turns?.at(-1)?.acceptedInputId;
      return !!input && input !== initial;
    })
    .toBe(true);
  await shell.configureManagedCodex({ completeMessengerAfterSteer: true });
  await expect.poll(() => status(chat.id)).toBe("ready");
  const finished = await current();
  const turn = finished.turns?.at(-1);
  expect(
    finished.messengerMessages?.map(({ coveredInputId }) => coveredInputId),
  ).toEqual([initial, turn?.acceptedInputId]);
  expect(turn?.messengerCompletion).toEqual({
    inputId: turn?.acceptedInputId,
    state: "covered",
  });
  expect(
    (await shell.records()).filter(
      ({ event }) => event === "messenger-stop-decision",
    ),
  ).toMatchObject([{ decision: "block" }, { decision: "allow" }]);
  await expect(transcript(chat)).not.toContainText(
    "Ordinary assistant output still visible",
  );
  const providerSteer = (await shell.records()).find(
    ({ message }) => message?.method === "turn/steer",
  );
  expect(providerSteer?.message?.params?.additionalContext).toMatchObject({
    "cod-messenger": {
      kind: "application",
      value: messengerGuidance,
    },
  });
  await expect(transcript(chat)).not.toContainText(
    "Send the conclusion for the latest user message",
  );

  await shell.configureManagedCodex({
    completeMessengerAfterSteer: true,
    holdMessengerAfterFinal: true,
  });
  await shell.send(
    chat.id,
    "[messenger-final-then-steer] Invented request that will be interrupted",
  );
  await expect
    .poll(
      async () => (await current()).turns?.at(-1)?.messengerCompletion?.state,
    )
    .toBe("covered");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const interrupted = (await current()).turns?.at(-1);
  expect(interrupted?.outcome).toBe("cancelled");
  expect(interrupted?.messengerCompletion).toBeUndefined();
});

for (const media of [false, true]) {
  test(`Detached Messenger retains the acknowledged final for an earlier input in the same native turn (${media ? "image" : "text"})`, async ({}, info) => {
    await shell.startManagedCodex({ detachedPriorFinalImage: media });
    const owner = new LocalProviderOwner(shell.data);
    const event = async (name: string) =>
      (await shell.records()).find(({ event }) => event === name);
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create(
        "Invented same-turn Messenger inputs",
      );
      const imagePath = path.join(shell.folders[0], "earlier-final.png");
      if (media) {
        await shell.cli(
          "workspace",
          "add-folder",
          "--id",
          workspace,
          "--path",
          shell.folders[0],
        );
        await writeFile(imagePath, messengerChart);
      }
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      await shell.send(chat.id, "[detached-final-before-steer]");
      await expect
        .poll(() => event("detached-prior-final-admitted"))
        .toMatchObject({
          first: { decision: "block" },
          messageId: expect.any(String),
          turnId: expect.any(String),
        });
      const admitted = (await event(
        "detached-prior-final-admitted",
      )) as unknown as {
        messageId: string;
        turnId: string;
      };
      const acceptedA = state().turns!.at(-1)!;
      const inputA = acceptedA.acceptedInputId!;
      expect(inputA).toBeTruthy();
      const composer = shell.pane(chat.paneId).getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      if (media) {
        using db = openWorkspaceState(shell.data);
        db.exec(`CREATE TRIGGER reject_earlier_final_image BEFORE INSERT ON records
        WHEN NEW.kind = 'messenger-image'
        BEGIN SELECT RAISE(ABORT, 'Invented earlier final image save failure'); END;`);
      }
      await composer.fill("Invented follow-up B in the current turn");
      await composer.press("Enter");
      await expect
        .poll(() => state().turns?.at(-1)?.acceptedInputId)
        .not.toBe(inputA);
      const inputB = state().turns!.at(-1)!.acceptedInputId!;
      expect(inputB).toBeTruthy();
      await expect
        .poll(async () =>
          (await shell.records()).filter(
            ({ message }) => message?.method === "turn/steer",
          ),
        )
        .toHaveLength(1);
      await shell.quitWithChoice("Leave Running");
      await shell.configureManagedCodex({
        completeDetachedAfterPriorFinal: true,
      });
      await expect
        .poll(() => event("detached-prior-final-next-stop"))
        .toMatchObject({ turnId: admitted.turnId });
      const stops = (await event(
        "detached-prior-final-next-stop",
      )) as unknown as {
        next: { decision?: string };
        repeat: { decision?: string };
      };
      if (media) {
        using db = openWorkspaceState(shell.data);
        db.exec("DROP TRIGGER reject_earlier_final_image");
        await writeFile(
          imagePath,
          "Invented replacement after acknowledgement",
        );
      }
      await shell.start();
      await expect
        .poll(() => state()?.turns?.at(-1)?.outcome)
        .toBe("completed");
      await expect.poll(() => state().messengerMessages?.length).toBe(1);
      const finished = state();
      expect(finished.turns?.at(-1)).toMatchObject({
        id: acceptedA.id,
        acceptedInputId: inputB,
        messengerCompletion: { inputId: inputB, state: "missing" },
      });
      expect(stops.next.decision).toBe("block");
      expect(stops.repeat.decision).toBeUndefined();
      expect(finished.messengerMessages).toMatchObject([
        {
          id: admitted.messageId,
          turnId: acceptedA.id,
          coveredInputId: inputA,
          final: true,
        },
      ]);
      const followup = finished.messages.find(
        ({ id, post }) => id === inputB || post?.id === inputB,
      )!;
      expect(finished.messengerMessages![0]!.order).toBeLessThan(
        followup.order,
      );
      const reply = () =>
        transcript(chat).getByText("Invented acknowledged conclusion for A", {
          exact: true,
        });
      await expect(reply()).toHaveCount(1);
      if (media)
        await expect(
          transcript(chat).getByRole("img", {
            name: "Invented retained chart",
          }),
        ).toHaveJSProperty("naturalWidth", 120);
      await expect(transcript(chat)).not.toContainText(
        "Invented native narration is not a Messenger reply",
      );
      await shell.page.screenshot({
        path: info.outputPath("earlier-final-after-reattach.png"),
      });
      await owner.stop();
      await shell.stop();
      await shell.start();
      await expect(reply()).toHaveCount(1);
      if (media)
        await expect(
          transcript(chat).getByRole("img", {
            name: "Invented retained chart",
          }),
        ).toHaveJSProperty("naturalWidth", 120);
      expect(state().messengerMessages?.map(({ id }) => id)).toEqual([
        admitted.messageId,
      ]);
      expect(await shell.prompts()).toHaveLength(1);
    } finally {
      await owner.stop();
    }
  });
}

for (const replaceOwner of [false, true]) {
  test(`Detached Messenger imports one final for the late input after ${replaceOwner ? "owner replacement" : "desktop reopen"}`, async () => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Invented detached final");
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      await shell.send(chat.id, "[detached-final-fixture]");
      await expect
        .poll(async () =>
          (await shell.records()).some(
            ({ event }) => event === "detached-final-fixture-waiting",
          ),
        )
        .toBe(true);
      await expect
        .poll(() => state()?.turns?.at(-1)?.acceptedInputId)
        .toBeTruthy();
      const original = state().turns!.at(-1)!.acceptedInputId!;
      const composer = shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
      await composer.fill("Invented late input to detached owner");
      await composer.press("Enter");
      await expect
        .poll(() => state().turns?.at(-1)?.acceptedInputId)
        .not.toBe(original);
      const { id: turnId, acceptedInputId } = state().turns!.at(-1)!;
      expect(acceptedInputId).toBeTruthy();
      const generation = state().detachedOwner?.generation;
      expect(generation).toBeTruthy();
      await shell.quitWithChoice("Leave Running");
      await shell.configureManagedCodex({ releaseDetachedFinal: true });
      const evidence = async () =>
        (await shell.records()).find(
          ({ event }) =>
            event === "detached-final-fixture-accepted" ||
            event === "detached-final-fixture-failed",
        );
      await expect.poll(evidence).toMatchObject({
        event: "detached-final-fixture-accepted",
        staleRejected:
          "The native Messenger call does not cover the current accepted input",
        threadRejected:
          "The native Messenger call does not cover the current accepted input",
        ownerRejected: "The detached Messenger owner is unavailable",
      });
      const receipt = (await evidence()) as unknown as {
        messageId: string;
        duplicateMessageId: string;
      };
      expect(receipt.duplicateMessageId).toBe(receipt.messageId);
      const history = path.join(
        shell.recording + ".sessions",
        chat.nativeId + ".json",
      );
      await expect
        .poll(async () =>
          (await readFile(history, "utf8")).includes('"status":"completed"'),
        )
        .toBe(true);
      await expect
        .poll(() => readDetachedFinal(shell.data, chat.id, generation!)?.state)
        .toBe("completed");
      if (replaceOwner) {
        await owner.stop();
        await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
      }
      await shell.start();
      await expect
        .poll(() => state()?.turns?.at(-1)?.outcome)
        .toBe("completed");
      const done = state();
      expect(done.nativeId).toBe(chat.nativeId);
      if (replaceOwner) {
        expect(done.detachedOwner?.generation).not.toBe(generation);
      } else {
        expect(done.detachedOwner?.generation).toBe(generation);
      }
      expect(done.messengerMessages).toMatchObject([
        {
          id: receipt.messageId,
          turnId,
          coveredInputId: acceptedInputId,
          final: true,
        },
      ]);
      expect(done.turns?.at(-1)?.messengerCompletion).toEqual({
        inputId: acceptedInputId,
        state: "covered",
      });
      await expect(transcript(chat)).toContainText(
        "Invented detached final for the latest input",
      );
      await expect(transcript(chat)).not.toContainText(
        "Ordinary detached fixture output still visible",
      );
      await shell.stop();
      await shell.start();
      expect(state().messengerMessages?.map(({ id }) => id)).toEqual([
        receipt.messageId,
      ]);
      expect(await shell.prompts()).toHaveLength(1);
    } finally {
      await new LocalProviderOwner(shell.data).stop();
    }
  });
}

test("Managed detached Messenger question keeps the original card and answer across desktop reopen", async ({}, info) => {
  await shell.startManagedCodex();
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented detached question");
    const chat = await shell.newChat(workspace, "codex");
    const state = () =>
      readWorkspaceState(shell.data).conversations.find(
        ({ id }) => id === chat.id,
      )!;
    const events = (name: string) =>
      shell
        .records()
        .then((items) => items.filter(({ event }) => event === name));
    await shell.send(chat.id, "[detached-question-fixture]");
    await expect
      .poll(() => events("detached-question-fixture-waiting"))
      .toHaveLength(1);
    await expect.poll(() => state()?.detachedOwner?.generation).toBeTruthy();
    const generation = state().detachedOwner!.generation;
    const draft = () =>
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    await draft().fill("Invented unsent separate draft");
    await shell.quitWithChoice("Leave Running");
    await shell.configureManagedCodex({
      offerDetachedQuestion: true,
      detachedFixtureChoice: {
        kind: "single",
        prompt: "What should the fixture keep?",
        options: [{ id: "appearance", label: "Appearance" }],
        allowOther: false,
      },
    });
    await expect
      .poll(() => events("detached-question-fixture-offered"))
      .toHaveLength(1);
    expect(state().messengerMessages).toBeUndefined();

    const card = () =>
      transcript(chat).getByRole("form", {
        name: "What should the fixture keep?",
      });
    await shell.start();
    await expect(card()).toBeVisible();
    await expect.poll(() => state().messengerMessages?.length).toBe(1);
    const original = state().messengerMessages![0];
    const turnId = state().turns?.at(-1)?.id;
    expect(state().detachedOwner?.generation).toBe(generation);
    expect(original.detachedOwnerGeneration).toBe(generation);
    expect(state().nativeId).toBe(chat.nativeId);

    await shell.quitWithChoice("Leave Running");
    await shell.start();
    await expect(card()).toHaveCount(1);
    expect(state().messengerMessages).toEqual([original]);
    await expect(draft()).toHaveValue("Invented unsent separate draft");
    const other = card().getByRole("radio", { name: "Other", exact: true });
    await other.check();
    await other.press("Enter");
    const answer = card().getByRole("textbox", { name: "Other answer" });
    await expect(answer).toBeFocused();
    await answer.fill("Keep the isolated result");
    await shell.page.screenshot({
      path: info.outputPath("retained-detached-question.png"),
    });
    await answer.press("Enter");
    await expect
      .poll(() => state().messengerMessages?.[0]?.answer?.delivery)
      .toBe("delivered");
    await expect(card()).toContainText(
      "Your answer — Keep the isolated result",
    );
    await expectHiddenNativeReply(
      chat,
      "Ordinary detached question output still visible",
    );
    expect(state().turns?.at(-1)?.messengerOutput).toBe(true);
    expect(state().messengerMessages?.map(({ id }) => id)).toEqual([
      original.id,
    ]);
    expect(state().turns?.at(-1)?.id).toBe(turnId);
    expect(await events("detached-question-fixture-answer")).toMatchObject([
      {
        messageId: original.id,
        answer: {
          kind: "single",
          selected: [],
          other: "Keep the isolated result",
        },
      },
    ]);
    expect(await events("detached-question-fixture-failed")).toHaveLength(0);
    expect(await shell.prompts()).toHaveLength(1);
    await expect.poll(() => status(chat.id)).toBe("ready");

    await shell.stop();
    await shell.start();
    await expect(card()).toHaveCount(1);
    await expect(card()).toContainText(
      "Your answer — Keep the isolated result",
    );
    expect(await events("detached-question-fixture-answer")).toHaveLength(1);
  } finally {
    await new LocalProviderOwner(shell.data).stop();
  }
});

for (const phase of [
  "after the turn ends",
  "during a tool timeout",
  "when native confirmation is lost",
  "when the continuation is interrupted",
]) {
  test(`A detached Messenger answer is retained ${phase}`, async ({}, info) => {
    const loseConfirmation = phase === "when native confirmation is lost";
    const interrupted = phase === "when the continuation is interrupted";
    await shell.startManagedCodex({
      offerDetachedQuestion: true,
      holdDetachedQuestionConfirmation: loseConfirmation,
    });
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Invented question deadline");
      const chat = await shell.newChat(workspace, "codex");
      const pane = () => shell.pane(chat.paneId);
      const card = () =>
        transcript(chat).getByRole("form", {
          name: "What should the fixture keep?",
        });
      const draft = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      const saved = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        );
      const events = async (name: string) =>
        (await shell.records()).filter(({ event }) => event === name);
      await shell.send(chat.id, "[detached-question-fixture]");
      await expect(card()).toBeVisible();
      await expect.poll(() => saved()?.messengerMessages?.length).toBe(1);
      const original = saved()!.messengerMessages![0];
      expect(original.detachedOwnerGeneration).toBeTruthy();
      const draftText = "Invented independent draft";
      await draft().fill(draftText);
      const expiredWhileRunning =
        loseConfirmation || phase === "during a tool timeout";
      const answerText = "Keep the invented answer";
      const answer = { kind: "text", text: answerText } as const;
      const sendSaved = () =>
        card().getByRole("button", { name: "Send saved answer" });
      const submitAgain = () =>
        shell.page.evaluate(
          (request) =>
            window.cod.invoke({
              op: "conversation.messenger-answer",
              ...request,
            }),
          { id: chat.id, messageId: original.id, answer, sendSaved: true },
        );
      const submit = async () => {
        await card()
          .getByRole("textbox", { name: "Your answer" })
          .fill(answerText);
        await card().getByRole("button", { name: "Submit" }).click();
      };
      if (loseConfirmation) {
        await submit();
        await expect
          .poll(() => events("detached-question-fixture-answer"))
          .toHaveLength(1);
        await expect(card()).toContainText("Sending answer…");
      }
      await shell.configureManagedCodex({
        offerDetachedQuestion: true,
        expireDetachedQuestion: true,
        holdDetachedQuestionConfirmation: loseConfirmation,
        holdDetachedQuestionAfterDeadline: expiredWhileRunning,
        holdMessengerAnswerContinuation: interrupted,
      });
      await expect
        .poll(() => events("detached-question-fixture-failed"))
        .toMatchObject([
          {
            message: loseConfirmation
              ? "Invented deadline before confirmation"
              : "Messenger subprocess exited",
          },
        ]);
      await expect
        .poll(() =>
          saved()?.tools.some(
            ({ turnId, details, phase }) =>
              turnId === original.turnId &&
              phase === "completed" &&
              (details as { id?: string; status?: string }).id ===
                original.callId &&
              (details as { status?: string }).status === "failed",
          ),
        )
        .toBe(true);
      if (expiredWhileRunning)
        await expect.poll(() => status(chat.id)).toBe("working");
      else await expect.poll(() => status(chat.id)).toBe("ready");
      const expectContinuation = async () => {
        await expect.poll(async () => (await shell.prompts()).length).toBe(2);
        expect((await shell.prompts())[1].message?.params).toMatchObject({
          threadId: chat.nativeId,
          input: [
            {
              type: "text",
              text: messengerAnswerPrompt(
                original.id,
                original.question!,
                answer,
              ),
            },
          ],
        });
      };
      if (!loseConfirmation) await submit();
      if (!expiredWhileRunning) {
        await expectContinuation();
        if (interrupted) {
          const stop = pane().getByRole("button", {
            name: "Stop",
            exact: true,
          });
          await expect(stop).toBeVisible();
          await expect(card()).toContainText("Sending answer…");
          await submitAgain();
          await stop.click();
        }
        const delivery = interrupted ? "uncertain" : "delivered";
        await expect
          .poll(() => saved()?.messengerMessages?.[0]?.answer?.delivery)
          .toBe(delivery);
        await expect(card()).toContainText(answerText);
        await expect(draft()).toHaveValue(draftText);
        await expect.poll(() => status(chat.id)).toBe("ready");
        await shell.stop();
        await shell.start();
        await expect(card()).toContainText(answerText);
        await expect(draft()).toHaveValue(draftText);
        await expect(sendSaved()).toHaveCount(0);
        await submitAgain();
        expect(await shell.prompts()).toHaveLength(2);
        return;
      }
      const hint = loseConfirmation
        ? "Answer delivery unconfirmed."
        : "Answer saved. The original request ended.";
      await expect
        .poll(
          async () => {
            const message = saved()?.messengerMessages?.[0];
            return {
              id: message?.id,
              value: message?.answer?.value,
              delivery: message?.answer?.delivery,
              visible: await card().innerText(),
            };
          },
          { timeout: 5000 },
        )
        .toMatchObject({
          id: original.id,
          value: { kind: "text", text: answerText },
          delivery: loseConfirmation ? "uncertain" : "recorded",
          visible: expect.stringContaining(answerText),
        });
      await expect(card()).toContainText(hint);
      if (loseConfirmation) await expect(sendSaved()).toHaveCount(0);
      else await expect(sendSaved()).toBeDisabled();
      expect(await events("detached-question-fixture-answer")).toHaveLength(
        loseConfirmation ? 1 : 0,
      );
      expect(await shell.prompts()).toHaveLength(1);
      await expect(draft()).toHaveValue(draftText);
      if (expiredWhileRunning) await shell.quitWithChoice("Leave Running");
      else await shell.stop();
      if (loseConfirmation) {
        // Reproduce the status an earlier build left after the native failure.
        using database = openWorkspaceState(shell.data);
        const update = database.prepare(
          "UPDATE records SET body = json_set(body, '$.messengerMessages[0].answer.delivery', 'sending') WHERE kind = 'conversation' AND id = ?",
        );
        expect(Number(update.run(chat.id).changes)).toBe(1);
        expect(saved()?.messengerMessages?.[0]?.answer?.delivery).toBe(
          "sending",
        );
      }
      await shell.start();
      await expect(card()).toContainText(hint);
      if (loseConfirmation)
        await expect
          .poll(() => saved()?.messengerMessages?.[0]?.answer?.delivery)
          .toBe("uncertain");
      await expect(card()).toContainText(answerText);
      await expect(card()).toHaveCount(1);
      await expect(draft()).toHaveValue(draftText);
      await shell.page.screenshot({
        path: info.outputPath("question-recovery.png"),
      });
      await shell.configureManagedCodex({ offerDetachedQuestion: true });
      await expect.poll(() => status(chat.id)).toBe("ready");
      await expect
        .poll(
          () =>
            saved()?.turns?.find(({ id }) => id === original.turnId)
              ?.finishedAt,
        )
        .toBeTruthy();
      await expect(
        pane().getByRole("button", { name: "Stop", exact: true }),
      ).toHaveCount(0);
      expect(await shell.prompts()).toHaveLength(1);
      if (!loseConfirmation) {
        await expect(sendSaved()).toBeEnabled();
        await sendSaved().focus();
        await shell.page.screenshot({
          path: info.outputPath("saved-answer-ready.png"),
        });
        await shell.page.keyboard.press("Enter");
        await expectContinuation();
        await expect
          .poll(() => saved()?.messengerMessages?.[0]?.answer?.delivery)
          .toBe("delivered");
        await expect(draft()).toHaveValue(draftText);
        await expect.poll(() => status(chat.id)).toBe("ready");
        await submitAgain();
        expect(await shell.prompts()).toHaveLength(2);
      }
      await draft().press("Enter");
      await expect
        .poll(() => shell.prompts())
        .toHaveLength(loseConfirmation ? 2 : 3);
      expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
      expect(await events("detached-question-fixture-answer")).toHaveLength(
        loseConfirmation ? 1 : 0,
      );
    } finally {
      await new LocalProviderOwner(shell.data).stop();
    }
  });
}

for (const mode of ["unanswered", "uncertain", "delivered"] as const) {
  test(`Detached unseen question journal after owner replacement (${mode})`, async ({}, info) => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Invented offline question");
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const inspect = () =>
        shell.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const events = async (name: string) =>
        (await shell.records()).filter(({ event }) => name === event);
      const card = () =>
        shell
          .pane(chat.paneId)
          .getByRole("form", { name: "What should the fixture keep?" });
      const answer = {
        kind: "text" as const,
        text: "Keep the invented result",
      };
      await shell.send(chat.id, "[detached-question-fixture]");
      await expect
        .poll(() => events("detached-question-fixture-waiting"))
        .toHaveLength(1);
      const first = await inspect();
      const savedTurn = first.turns!.at(-1)!;
      await shell.quitWithChoice("Leave Running");
      const checkpoint = state().detachedOwner!;
      const journal = () =>
        owner.readMessengerQuestion(chat.id, checkpoint.generation);
      expect(state().messengerMessages).toBeUndefined();
      await shell.configureManagedCodex({
        offerDetachedQuestion: true,
        holdDetachedQuestionConfirmation: mode === "uncertain",
      });
      await expect.poll(() => journal()?.question.messageId).toBeTruthy();
      const record = journal()!;
      const original = record.question;
      expect(record.sequence).toBeGreaterThan(checkpoint.sequence);
      expect(original).toMatchObject({
        conversationId: chat.id,
        nativeId: chat.nativeId,
        generation: checkpoint.generation,
        turnId: savedTurn.id,
        inputId: savedTurn.acceptedInputId,
      });
      expect(state().messengerMessages).toBeUndefined();
      if (mode !== "unanswered") {
        const [socket] = await localOwnerSockets(shell.data);
        const submitted = {
          op: "owner.messenger-answer",
          id: chat.id,
          generation: checkpoint.generation,
          messageId: original.messageId,
          answer,
        };
        await expect(
          invokeCommand(socket!, {
            ...submitted,
            generation: "invented-stale-generation",
          }),
        ).rejects.toThrow("no longer available");
        await expect(
          invokeCommand(socket!, {
            ...submitted,
            messageId: "invented-different-question",
          }),
        ).rejects.toThrow("question is unavailable");
        expect(journal()?.answer).toBeUndefined();
        expect(await events("detached-question-fixture-answer")).toHaveLength(
          0,
        );
        await invokeCommand(socket!, submitted);
        if (mode === "uncertain") {
          await invokeCommand(socket!, submitted);
          await expect(
            invokeCommand(socket!, {
              ...submitted,
              answer: { kind: "text", text: "Invented conflicting answer" },
            }),
          ).rejects.toThrow("already has an answer");
        }
        await expect
          .poll(() => journal()?.answer)
          .toMatchObject({
            value: answer,
            delivery: mode === "delivered" ? "delivered" : "sending",
          });
        await expect
          .poll(() => events("detached-question-fixture-answer"))
          .toHaveLength(1);
      }
      await owner.stop();
      await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
      await expect(
        owner.reconnect(
          chat.id,
          "codex",
          chat.nativeId,
          checkpoint,
          () => undefined,
        ),
      ).rejects.toBeInstanceOf(LocalOwnerUnavailable);
      await shell.start();
      await expect(card()).toHaveCount(1);
      await expect.poll(() => state().messengerMessages?.length).toBe(1);
      expect((await inspect()).nativeId).toBe(chat.nativeId);
      expect(state().messengerMessages?.[0]).toMatchObject({
        id: original.messageId,
        callId: original.callId,
        detachedOwnerGeneration: checkpoint.generation,
        detachedOwnerUnavailable: true,
      });
      expect(await shell.prompts()).toHaveLength(1);
      if (mode === "unanswered") {
        const field = card().getByRole("textbox", { name: "Your answer" });
        await field.fill(answer.text);
        await field.press("Enter");
        await expect
          .poll(() => state().messengerMessages?.[0]?.answer?.delivery)
          .toBe("delivered");
        expect(await shell.prompts()).toHaveLength(2);
        expect(
          JSON.stringify((await shell.prompts()).at(-1)?.message?.params),
        ).toContain(original.messageId);
        expect(await events("detached-question-fixture-answer")).toHaveLength(
          0,
        );
      } else {
        const delivery = mode === "delivered" ? "delivered" : "uncertain";
        if (mode === "uncertain")
          await expect(card()).toContainText("Answer delivery unconfirmed.");
        else
          await expect(card()).toContainText(
            "Your answer — Keep the invented result",
          );
        await expect(
          card().getByRole("button", { name: "Send saved answer" }),
        ).toHaveCount(0);
        const result = await shell.page.evaluate(
          (request) =>
            window.cod.invoke({
              op: "conversation.messenger-answer",
              ...request,
            }),
          {
            id: chat.id,
            messageId: original.messageId,
            answer,
          },
        );
        expect(result).toMatchObject({ answer: { delivery } });
        expect(await shell.prompts()).toHaveLength(1);
        expect(await events("detached-question-fixture-answer")).toHaveLength(
          1,
        );
      }
      expect(await events("detached-question-fixture-offered")).toHaveLength(1);
      await shell.stop();
      await shell.start();
      await expect(card()).toHaveCount(1);
      expect(state().messengerMessages?.map(({ id }) => id)).toEqual([
        original.messageId,
      ]);
      expect(await shell.prompts()).toHaveLength(mode === "unanswered" ? 2 : 1);
      await writeFile(
        info.outputPath("question-proof.json"),
        JSON.stringify(
          {
            mode,
            checkpoint,
            receipt: journal(),
            imported: state().messengerMessages,
            nativePrompts: (await shell.prompts()).length,
          },
          null,
          2,
        ),
      );
    } finally {
      await owner.stop();
    }
  });
}

for (const delivery of ["recorded", "sending"] as const) {
  test(`Detached Messenger recovers a ${delivery} answer after owner replacement without repeating the original call`, async () => {
    await shell.startManagedCodex();
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      await shell.configureManagedCodex({ offerDetachedQuestion: true });
      const workspace = await shell.create("Invented replacement question");
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const events = (name: string) =>
        shell
          .records()
          .then((items) => items.filter(({ event }) => event === name));
      const card = () =>
        transcript(chat).getByRole("form", {
          name: "What should the fixture keep?",
        });
      await shell.send(chat.id, "[detached-question-fixture]");
      await expect(card()).toBeVisible();
      await expect.poll(() => state().messengerMessages?.length).toBe(1);
      const original = state().messengerMessages![0];
      const generation = state().detachedOwner?.generation;
      expect(generation).toBeTruthy();
      await shell.quitWithChoice("Leave Running");
      await new LocalProviderOwner(shell.data).stop();
      await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);

      // Re-create the checkpoint at which the desktop stopped before or during delivery.
      const saved = readWorkspaceState(shell.data);
      const source = saved.conversations.find(({ id }) => id === chat.id)!;
      const answer = {
        kind: "text" as const,
        text: "Keep the invented result",
      };
      source.messengerMessages![0].answer = {
        value: answer,
        submittedAt: new Date().toISOString(),
        delivery,
      };
      writeWorkspaceState(shell.data, saved);
      await shell.start();

      await expect(card()).toHaveCount(1);
      expect(state().nativeId).toBe(chat.nativeId);
      expect(state().detachedOwner?.generation).not.toBe(generation);
      await expect
        .poll(() => state().messengerMessages?.[0])
        .toMatchObject({
          id: original.id,
          callId: original.callId,
          postedAt: original.postedAt,
          detachedOwnerGeneration: generation,
          detachedOwnerUnavailable: true,
        });
      await expect(card()).toContainText(
        "Your answer — Keep the invented result",
      );
      expect(await shell.prompts()).toHaveLength(1);
      const retry = card().getByRole("button", { name: "Send saved answer" });
      if (delivery === "recorded") {
        await expect(retry).toBeEnabled();
        await retry.click();
        await expect
          .poll(() => state().messengerMessages?.[0]?.answer?.delivery)
          .toBe("delivered");
        await expectHiddenNativeReply(
          chat,
          "Recovered messenger answer received",
        );
        const prompts = await shell.prompts();
        expect(prompts).toHaveLength(2);
        const fallback = JSON.stringify(prompts[1].message?.params);
        expect(fallback).toContain(original.id);
        expect(fallback).toContain(answer.text);
        await expect(transcript(chat)).not.toContainText(
          "Cod question answer:",
        );
      } else {
        await expect(card()).toContainText("Answer delivery unconfirmed.");
        await expect(retry).toHaveCount(0);
        const result = await shell.page.evaluate(
          (request) =>
            window.cod.invoke({
              op: "conversation.messenger-answer",
              ...request,
            }),
          { id: chat.id, messageId: original.id, answer },
        );
        expect(result).toMatchObject({
          answer: { value: answer, delivery: "uncertain" },
        });
        expect(await shell.prompts()).toHaveLength(1);
      }
      expect(await events("detached-question-fixture-offered")).toHaveLength(1);
      expect(await events("detached-question-fixture-answer")).toHaveLength(0);
      expect(state().messengerMessages?.map(({ id }) => id)).toEqual([
        original.id,
      ]);

      await shell.stop();
      await shell.start();
      await expect(card()).toHaveCount(1);
      await expect(card()).toContainText(
        "Your answer — Keep the invented result",
      );
      expect(await shell.prompts()).toHaveLength(
        delivery === "recorded" ? 2 : 1,
      );
    } finally {
      await new LocalProviderOwner(shell.data).stop();
    }
  });
}

for (const route of ["direct", "detached live", "detached ended"] as const) {
  test(`Managed Codex submits one Messenger question group (${route})`, async () => {
    await shell.startManagedCodex({
      messengerQuestionGroup,
      offerDetachedQuestion: true,
    });
    try {
      if (route !== "direct")
        await shell.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":true}',
        );
      const workspace = await shell.create("Invented grouped question");
      const chat = await shell.newChat(workspace, "codex");
      const inspect = async () =>
        (await shell.cli<AppState>("state")).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const message = async () => (await inspect()).messengerMessages?.[0];
      const draft = () =>
        shell
          .pane(chat.paneId)
          .getByRole("textbox", { name: "Message", exact: true });
      const submit = (answer: unknown) =>
        shell.page.evaluate(
          (request) =>
            window.cod.invoke({
              op: "conversation.messenger-answer",
              ...request,
            }),
          { id: chat.id, messageId: original.id, answer },
        );
      await shell.send(
        chat.id,
        route === "direct"
          ? "[messenger-group]"
          : "[detached-question-fixture]",
      );
      await expect
        .poll(message)
        .toMatchObject({ text: "", questions: storedMessengerQuestionGroup });
      const original = (await message())!;
      await draft().fill("Invented independent composer draft");
      await expect(
        submit({
          kind: "group",
          answers: messengerGroupAnswer.answers.slice(1),
        }),
      ).rejects.toThrow("Answer every question");
      expect((await message())?.answer).toBeUndefined();
      if (route === "detached ended") {
        await shell.configureManagedCodex({
          messengerQuestionGroup,
          offerDetachedQuestion: true,
          expireDetachedQuestion: true,
        });
        await expect.poll(() => status(chat.id)).toBe("ready");
        await shell.stop();
        await shell.start();
        expect(await message()).toMatchObject({
          id: original.id,
          questions: storedMessengerQuestionGroup,
        });
      }
      await submit({
        kind: "group",
        answers: [...messengerGroupAnswer.answers].reverse(),
      });
      await expect.poll(message).toMatchObject({
        id: original.id,
        answer: { value: messengerGroupAnswer, delivery: "delivered" },
      });
      await expect.poll(() => status(chat.id)).toBe("ready");
      const prompts = await shell.prompts();
      if (route === "detached ended") {
        expect(prompts).toHaveLength(2);
        expect(prompts[1].message?.params).toMatchObject({
          threadId: chat.nativeId,
          input: [
            {
              type: "text",
              text: messengerSavedAnswerPrompt((await message())!),
            },
          ],
        });
      } else {
        expect(prompts).toHaveLength(1);
        if (route === "detached live") {
          expect(
            (await shell.records()).filter(
              ({ event }) => event === "detached-question-fixture-answer",
            ),
          ).toMatchObject([
            { messageId: original.id, answer: messengerGroupAnswer },
          ]);
        }
      }
      await expect(draft()).toHaveValue("Invented independent composer draft");
      await shell.stop();
      await shell.start();
      await expect.poll(message).toMatchObject({
        id: original.id,
        answer: { value: messengerGroupAnswer, delivery: "delivered" },
      });
      await submit(messengerGroupAnswer);
      expect((await inspect()).nativeId).toBe(chat.nativeId);
      expect(await shell.prompts()).toHaveLength(prompts.length);
      expect((await inspect()).messengerMessages).toHaveLength(1);
      await expect(draft()).toHaveValue("Invented independent composer draft");
    } finally {
      if (route !== "direct") await new LocalProviderOwner(shell.data).stop();
    }
  });
}

async function deliveryGeometry(surface: Locator) {
  return surface.evaluate((element) => {
    // Closing an approval can expand the transcript and reset its scroll.
    const scrollTop = element.closest(".transcript")!.scrollTop;
    const rect = (node: Element | null) => {
      if (!node) return null;
      const { x, y, width, height } = node.getBoundingClientRect();
      return { x, y: y + scrollTop, width, height };
    };
    const row = element.closest(".chat-message")!;
    return {
      surface: rect(element),
      row: rect(row),
      previous: rect(row.previousElementSibling),
      following: rect(row.nextElementSibling),
    };
  });
}

async function expectStatusBelow(surface: Locator, status: Locator) {
  await expect(status).toBeVisible();
  const box = (await surface.boundingBox())!;
  const label = (await status.boundingBox())!;
  expect(label.y).toBeGreaterThanOrEqual(box.y + box.height);
  expect(label.y - (box.y + box.height)).toBeLessThan(5);
}

for (const width of [1280, 760]) {
  test(`Chat delivery stays beneath an ordinary message at ${width}px`, async ({}, info) => {
    const outgoing =
      width === 1280
        ? "Go ahead."
        : "This is a longer invented reply for the narrow chat. Keep its original wrapping across the sending receipt. "
            .repeat(2)
            .trim();
    await shell.startManagedCodex({
      steering: "unsupported",
      holdChatDelivery: outgoing,
    });
    const workspace = await shell.create("Invented delivery layout");
    const chat = await shell.newChat(workspace, "codex");
    const pane = shell.pane(chat.paneId);
    await shell.page.setViewportSize({ width, height: 900 });
    if (width === 760) {
      await shell.cli("settings", "update", "--values", '{"ui.fontSize":24}');
      await expect(shell.page.locator("html")).toHaveCSS(
        "--ui-font-size",
        "24px",
      );
    }
    await shell.send(chat.id, "Review the invented command [approve]");
    const approve = pane.getByRole("button", {
      name: "Allow once",
      exact: true,
    });
    await expect(approve).toBeVisible();
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill(outgoing);
    await composer.press("Enter");
    const row = transcript(chat)
      .locator(".chat-message.user")
      .filter({ hasText: outgoing });
    const bubble = row.locator(".chat-user-bubble");
    const status = row.getByRole("status");
    await expect(status).toHaveText("Waiting to send");
    const following = "Keep this next message in place.";
    await composer.fill(following);
    await composer.press("Enter");
    await expect(
      transcript(chat)
        .locator(".chat-message.user")
        .filter({ hasText: following }),
    ).toBeVisible();
    const queued = await deliveryGeometry(bubble);
    expect(queued.following).not.toBeNull();
    await approve.click();
    await expect(status).toHaveText("Sending…");
    await expectStatusBelow(bubble, status);
    const sending = await deliveryGeometry(bubble);
    expect(sending.surface).toEqual(queued.surface);
    expect(sending.row).toEqual(queued.row);
    expect(sending.following).toEqual(queued.following);
    await shell.page.screenshot({ path: info.outputPath("post-sending.png") });

    await shell.configureManagedCodex({ steering: "unsupported" });
    await expect(status).toHaveCount(0);
    await expect.poll(() => deliveryGeometry(bubble)).toEqual(sending);
    await expect(composer).toHaveValue("");
    await expect.poll(() => statusForMessage()).toBe(1);
    await shell.page.screenshot({
      path: info.outputPath("post-acknowledged.png"),
    });
    async function statusForMessage() {
      return (await shell.prompts()).filter(({ message }) =>
        (message?.params?.input as Array<{ text?: string }> | undefined)?.some(
          ({ text }) => text === outgoing,
        ),
      ).length;
    }
  });
}

for (const grouped of [false, true]) {
  test(`Chat delivery stays beneath ${grouped ? "grouped questions" : "a single question"}`, async ({}, info) => {
    await shell.startManagedCodex({
      messengerQuestionGroup,
      holdChatAnswerReceipt: true,
    });
    const workspace = await shell.create("Invented answer layout");
    const chat = await shell.newChat(workspace, "codex");
    const pane = shell.pane(chat.paneId);
    await shell.page.setViewportSize({
      width: grouped ? 1280 : 760,
      height: 900,
    });
    const question = grouped
      ? "Questions from the agent"
      : "Which change should we keep?";
    await shell.send(
      chat.id,
      grouped ? "[messenger-group]" : `[messenger-question] ${question}`,
    );
    const card = pane.getByRole("form", { name: question });
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await expect(card).toBeVisible();
    await composer.fill("Preserve the independent draft");
    if (grouped) {
      await card.getByRole("radio", { name: "Linux" }).check();
      await card.getByRole("button", { name: "Next", exact: true }).click();
      await card.getByRole("checkbox", { name: "Unit tests" }).check();
      await card.getByRole("button", { name: "Next", exact: true }).click();
    }
    await card
      .getByRole("textbox", { name: "Your answer" })
      .fill("Keep the invented result.");
    await shell.app!.evaluate(({ ipcMain }) => {
      const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      Object.assign(globalThis, { releaseChatAnswer: release });
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "conversation.messenger-answer") await gate;
        return original(event, request);
      });
    });

    const editable = await deliveryGeometry(card);
    const submit = card.getByRole("button", {
      name: "Submit",
      exact: true,
    });
    const status = card.getByRole("status");
    const sending = grouped ? "Sending answers…" : "Sending answer…";
    await submit.press("Enter");
    await expect(status).toHaveText(sending);
    await expectStatusBelow(card, status);
    expect(await deliveryGeometry(card)).toEqual(editable);
    await expect(submit).toBeDisabled();
    await shell.page.screenshot({
      path: info.outputPath("answer-sending.png"),
    });

    await shell.app!.evaluate(() =>
      Reflect.get(globalThis, "releaseChatAnswer")(),
    );
    const receipt = () =>
      shell
        .cli<ConversationState>("conversation", "inspect", "--id", chat.id)
        .then(
          ({ messengerMessages }) =>
            messengerMessages?.find(
              ({ question, questions }) => question || questions,
            )?.answer?.delivery,
        );
    await expect.poll(receipt).toBe("sending");
    await expect(card.getByRole("textbox")).toHaveCount(0);
    await expect(status).toHaveText(sending);
    await expectStatusBelow(card, status);
    const persisted = await deliveryGeometry(card);
    await shell.page.screenshot({
      path: info.outputPath("answer-awaiting-receipt.png"),
    });

    await shell.configureManagedCodex({ messengerQuestionGroup });
    await expect.poll(receipt).toBe("delivered");
    if (grouped) {
      await expect(status).toHaveText("Answers submitted");
      await expect(status).toBeFocused();
      await expectStatusBelow(card, status);
    } else await expect(status).toHaveCount(0);
    expect(await deliveryGeometry(card)).toEqual(persisted);
    await expect(composer).toHaveValue("Preserve the independent draft");
    expect(await shell.prompts()).toHaveLength(1);
    await shell.page.screenshot({
      path: info.outputPath("answer-acknowledged.png"),
    });
  });
}

test("Messenger stores a native tool question and delivers its answer once across restart", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Messenger fixture");
  const chat = await shell.newChat(workspace, "codex");
  const current = async () =>
    (await shell.cli<AppState>("state")).conversations.find(
      ({ id }) => id === chat.id,
    )!;
  const messages = async () => (await current()).messengerMessages ?? [];
  const card = (name: string) => transcript(chat).getByRole("form", { name });
  const button = (name: string) =>
    card(name).getByRole("button", { name: "Submit" });
  const ready = () => expect.poll(() => status(chat.id)).toBe("ready");
  const answerStatus = (index: number) =>
    expect
      .poll(async () => (await messages())[index]?.answer?.delivery)
      .toBe("delivered");

  await shell.send(chat.id, "[messenger-question] What changed?");
  const first = card("What changed?");
  const answer = first.getByRole("textbox", { name: "Your answer" });
  await expect(button("What changed?")).toBeDisabled();
  await expect(transcript(chat)).not.toContainText(
    "Ordinary assistant output still visible",
  );
  await answer.fill("The fixture uses Linux.");
  await answer.press("Enter");
  await answerStatus(0);
  await expect(first).toContainText("Your answer — The fixture uses Linux.");
  await expect(first.getByRole("textbox")).toHaveCount(0);
  await ready();

  await shell.send(chat.id, "[messenger-single] Which platform?");
  const single = card("Which platform?");
  await expect(button("Which platform?")).toBeDisabled();
  await single.getByRole("radio", { name: "Linux" }).check();
  await single.getByRole("radio", { name: "Other" }).check();
  const singleOther = single.getByRole("textbox", { name: "Other answer" });
  await expect(single.getByRole("radio", { name: "Linux" })).not.toBeChecked();
  await expect(button("Which platform?")).toBeDisabled();
  await single.getByRole("radio", { name: "Other" }).press("Enter");
  await expect(singleOther).toBeFocused();
  await singleOther.fill("Isolated host");
  await singleOther.press("Enter");
  await answerStatus(1);
  expect((await messages())[1].answer?.value).toEqual({
    kind: "single",
    selected: [],
    other: "Isolated host",
  });
  await ready();

  await shell.send(chat.id, "[messenger-multiple] Where should we verify?");
  await expect(card("Where should we verify?")).toBeVisible();
  const last = (await messages())[2];
  const draft = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  await draft().fill("Unsent independent draft");
  await shell.quitWithChoice("Stop");
  await shell.start();
  expect((await current()).nativeId).toBe(chat.nativeId);
  expect((await messages())[2]).toEqual(last);
  await expect(card("Which platform?")).toContainText(
    "Your answer — Isolated host",
  );
  await expect(draft()).toHaveValue("Unsent independent draft");
  const multiple = card("Where should we verify?");
  await multiple.getByRole("checkbox", { name: "Linux" }).check();
  await multiple.getByRole("checkbox", { name: "Other" }).check();
  await expect(button("Where should we verify?")).toBeDisabled();
  const multipleOther = multiple.getByRole("textbox", { name: "Other answer" });
  const send = button("Where should we verify?");
  await multipleOther.fill("A disposable VM");
  await expect(multipleOther).toBeFocused();
  await shell.page.keyboard.press("Tab");
  await expect(send).toBeFocused();
  await expect(send).toBeEnabled();
  const viewport = (await transcript(chat).boundingBox())!;
  await shell.page.mouse.move(
    viewport.x + viewport.width / 2,
    viewport.y + viewport.height - 20,
  );
  await shell.page.mouse.wheel(0, 120);
  await expect(send).toBeInViewport({ ratio: 1 });
  await shell.page.keyboard.press("Shift+Tab");
  await expect(multipleOther).toBeFocused();

  const revealForCapture = async () => {
    await send.evaluate((button) => button.scrollIntoView({ block: "center" }));
    await expect(send).toBeInViewport({ ratio: 1 });
  };
  await revealForCapture();
  await shell.page.screenshot({
    path: info.outputPath("messenger-question-and-receipt.png"),
  });
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await revealForCapture();
  await expect(multipleOther).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("messenger-multiple-other-narrow.png"),
  });
  await multipleOther.press("Enter");
  await answerStatus(2);
  await expect(multiple).toContainText("Your answer — Linux, A disposable VM");
  await expect(transcript(chat)).not.toContainText("Cod question answer:");
  await ready();
  expect(text(await shell.inspect(chat.id))).toContain(
    "Recovered messenger answer received",
  );
  await expect(transcript(chat)).not.toContainText(
    "Recovered messenger answer received",
  );
  expect((await messages()).length).toBe(3);
  await expect(draft()).toHaveValue("Unsent independent draft");
  const continuation = (await shell.prompts()).filter((record) =>
    JSON.stringify(record.message?.params).includes("Cod question answer:"),
  );
  expect(continuation).toHaveLength(1);
  const payload = JSON.stringify(continuation[0]);
  expect(payload).toContain(last.id);
  expect(payload).toContain("A disposable VM");
});

for (const mode of [
  "covered",
  "omitted",
  "omitted-with-post",
  "cancel",
  "early-cancel",
  "unattested",
]) {
  test(`Managed detached Codex Stop preserves ${mode} owner state`, async ({}, info) => {
    await shell.stop();
    const profile = path.join(
      shell.temporary,
      "invented-detached-managed-profile",
    );
    await mkdir(profile);
    shell.environment.CODEX_HOME = profile;
    const owner = new LocalProviderOwner(shell.data);
    const configure = (trust: "untrusted" | "trusted", release = false) =>
      shell.configure({
        codex: {
          managedMessengerTrust: trust,
          detachedStopMode: mode,
          releaseDetachedStop: release,
        },
      });
    try {
      await configure(mode === "covered" ? "untrusted" : "trusted");
      await shell.start();
      await shell.installManagedCodex(profile);
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Invented detached managed Stop");
      const chat = await shell.newChat(workspace, "codex");
      const inspect = () =>
        shell.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const events = async (name: string) =>
        (await shell.records()).filter(({ event }) => event === name);
      const pane = () => shell.pane(chat.paneId);
      const composer = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      await composer().fill("[detached-managed-stop]");
      await composer().press(`${modifier}+Enter`);
      if (mode === "covered") {
        await expect(pane()).toContainText(
          "Review and trust the Cod messaging Stop hook in Codex.",
        );
        await expect(composer()).toHaveValue("[detached-managed-stop]");
        expect(await shell.prompts()).toHaveLength(0);
        await configure("trusted");
        await composer().press(`${modifier}+Enter`);
      }
      await expect
        .poll(() =>
          events(
            mode === "early-cancel"
              ? "detached-managed-stop-before-ack"
              : "detached-managed-stop-waiting",
          ),
        )
        .toHaveLength(1);
      await expect
        .poll(async () => (await inspect()).turns?.at(-1)?.messengerOutput)
        .toBe(true);
      const previous = await inspect();
      expect(previous.detachedOwner?.generation).toBeTruthy();
      if (mode === "cancel" || mode === "early-cancel") {
        await shell.cli("conversation", "interrupt", "--id", chat.id);
        if (mode === "early-cancel") await configure("trusted", true);
        await expect
          .poll(() => events("detached-stop-cancelled-race"))
          .toHaveLength(1);
        const cancelled = (
          await events("detached-stop-cancelled-race")
        )[0] as unknown as { decision: unknown };
        expect(cancelled.decision).toEqual({});
        await expect
          .poll(async () => (await inspect()).turns?.at(-1)?.outcome)
          .toBe("cancelled");
        expect(
          (await inspect()).turns?.at(-1)?.messengerCompletion,
        ).toBeUndefined();
        const [socket] = await localOwnerSockets(shell.data);
        expect(
          await invokeCommand(socket, {
            op: "owner.call",
            id: chat.id,
            generation: previous.detachedOwner?.generation,
            method: "send",
            args: ["Invented unprepared input"],
          }),
        ).toMatchObject({
          ok: false,
          message: expect.stringContaining("before sending"),
        });
      } else {
        await shell.quitWithChoice("Leave Running");
        if (mode === "unattested") {
          const saved = readWorkspaceState(shell.data);
          delete saved.conversations
            .find(({ id }) => id === chat.id)!
            .turns!.at(-1)!.messengerOutput;
          writeWorkspaceState(shell.data, saved);
        }
        await configure("trusted", true);
        await expect
          .poll(async () =>
            (await events("detached-managed-stop-decisions")).map(
              ({ event, provider, pid, ...data }) => data,
            ),
          )
          .toEqual([
            {
              wrongSession: {},
              wrongTurn: {},
              wrongToken: {},
              noOwnerRoute: {},
              first: {
                decision: "block",
                reason: expect.stringContaining("send_message(final=true)"),
              },
              second: {},
              third: {},
            },
          ]);
        expect(await events("detached-managed-stop-failed")).toHaveLength(0);
        await owner.stop();
        if (mode === "omitted-with-post") {
          {
            using db = openWorkspaceState(shell.data);
            db.exec(`CREATE TRIGGER reject_test_post BEFORE UPDATE ON records
              WHEN NEW.kind = 'conversation'
                AND instr(NEW.body, 'Invented detached managed progress') > 0
              BEGIN SELECT RAISE(ABORT, 'Invented post commit rejection'); END;`);
          }
          await shell.start();
          const failed = await inspect();
          expect(failed.status).toBe("failed");
          expect(failed.error).toContain(
            "Cod could not save the detached response",
          );
          expect(failed.detachedOwner?.generation).toBe(
            previous.detachedOwner?.generation,
          );
          expect(failed.turns?.at(-1)?.outcome).toBe("completed");
          expect(failed.turns?.at(-1)?.messengerCompletion?.state).toBe(
            "missing",
          );
          expect(failed.messengerMessages ?? []).toHaveLength(0);
          await shell.stop();
          {
            using db = openWorkspaceState(shell.data);
            db.exec("DROP TRIGGER reject_test_post");
          }
        }
        await shell.start();
        if (mode === "covered") {
          await expect(
            pane().getByText("Invented detached managed progress", {
              exact: true,
            }),
          ).toHaveCount(1);
          await expect(
            pane().getByText("Invented final after detached Stop", {
              exact: true,
            }),
          ).toHaveCount(1);
          expect(
            (await inspect()).turns?.at(-1)?.messengerCompletion?.state,
          ).toBe("covered");
        } else if (mode === "omitted" || mode === "omitted-with-post") {
          // Opening the visible composer can resume its native controller to
          // read options after the completed turn has already been restored.
          await expect.poll(async () => (await inspect()).status).toBe("ready");
          const restored = await inspect();
          expect(restored.error).toBeUndefined();
          expect(restored.turns?.at(-1)?.messengerCompletion?.state).toBe(
            "missing",
          );
          if (mode === "omitted-with-post")
            expect(restored.messengerMessages?.map(({ text }) => text)).toEqual(
              ["Invented detached managed progress"],
            );
        } else {
          expect((await inspect()).messengerMessages ?? []).toHaveLength(0);
          expect(
            (await inspect()).turns?.at(-1)?.messengerCompletion,
          ).toBeUndefined();
        }
      }
      expect(await shell.prompts()).toHaveLength(1);
      expect((await inspect()).nativeId).toBe(chat.nativeId);
      await writeFile(
        info.outputPath("managed-detached-stop.json"),
        JSON.stringify(
          {
            mode,
            priorOwner: previous.detachedOwner?.generation,
            result: (await inspect()).turns?.at(-1)?.messengerCompletion?.state,
            prompts: (await shell.prompts()).length,
          },
          null,
          2,
        ),
      );
    } finally {
      await owner.stop();
    }
  });
}

test("Managed detached Codex preserves explicit replies after a busy steer is unsupported", async () => {
  const options = { steering: "unsupported", detachedStopMode: "covered" };
  await shell.startManagedCodex(options);
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented detached unavailable steer");
    const chat = await shell.newChat(workspace, "codex");
    const events = async (name: string) =>
      (await shell.records()).filter(({ event }) => event === name);
    await shell.send(chat.id, "[detached-managed-stop]");
    await expect
      .poll(() => events("detached-managed-stop-waiting"))
      .toHaveLength(1);
    const input = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await input.fill("Defer this invented follow-up to the next turn");
    await input.press("Enter");
    await expect
      .poll(
        async () =>
          (await inspectQueuedChat(chat.id)).queuedMessages?.[0]?.status,
      )
      .toBe("queued");
    expect(await shell.prompts()).toHaveLength(1);
    await shell.configureManagedCodex({
      ...options,
      releaseDetachedStop: true,
    });
    await expect
      .poll(async () => {
        const finished = await events("detached-managed-stop-decisions");
        const failed = await events("detached-managed-stop-failed");
        return { finished: finished.length, failed };
      })
      .toEqual({ finished: 1, failed: [] });
    await expect(transcript(chat)).toContainText(
      "Invented detached managed progress",
    );
    await expect(transcript(chat)).toContainText(
      "Invented final after detached Stop",
    );
    await expect.poll(() => status(chat.id)).toBe("ready");
    const saved = await inspectQueuedChat(chat.id);
    expect(saved.turns?.[0]?.messengerCompletion).toMatchObject({
      state: "covered",
    });
    expect(saved.turns).toHaveLength(2);
    expect(await shell.prompts()).toHaveLength(2);
    expect(
      (await shell.records()).filter(
        ({ message }) => message?.method === "turn/steer",
      ),
    ).toHaveLength(1);
  } finally {
    await shell.stop();
    await owner.stop();
  }
});

test("Managed detached Review feedback binds explicit output to its reserved input", async () => {
  await shell.stop();
  const profile = path.join(
    shell.temporary,
    "invented-managed-detached-review-profile",
  );
  await mkdir(profile);
  shell.environment.CODEX_HOME = profile;
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.start();
    await shell.installManagedCodex(profile);
    const configure = (trust: "untrusted" | "trusted") =>
      shell.configure({
        codex: {
          managedMessengerTrust: trust,
          detachedStopMode: "covered",
          releaseDetachedStop: true,
        },
      });
    await configure("untrusted");
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented managed detached review");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const chat = await shell.newChat(workspace, "codex");
    const draft = "Invented unsent draft beside Review";
    const composer = () =>
      shell.pane(chat.paneId).getByRole("textbox", {
        name: "Message",
        exact: true,
      });
    await composer().fill(draft);
    const savedDraft = () =>
      readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId);
    await expect.poll(savedDraft).toContain(draft);
    const review = await shell.cli<ReviewSummary & { paneId: string }>(
      "review",
      "open-document",
      "--workspace",
      workspace,
      "--path",
      shell.file,
      "--conversation",
      chat.id,
    );
    await shell.page.evaluate((request) => window.cod.invoke(request), {
      op: "review.comment-add",
      id: review.id,
      roundId: review.currentRoundId,
      expectedVersion: review.version,
      body: "Invented managed detached review feedback marker",
      range: { startLine: 1, endLine: 1 },
    });
    await shell
      .pane(review.paneId)
      .getByRole("button", { name: "Send feedback", exact: true })
      .click();
    const inspect = () =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const submission = async () =>
      (await shell.cli<ReviewSummary>("review", "inspect", "--id", review.id))
        .rounds[0].submission;
    await expect
      .poll(async () => (await inspect()).error)
      .toContain("Feedback remains queued: Review and trust");
    const queued = await submission();
    expect(queued?.delivery.status).toBe("queued");
    expect(await shell.prompts()).toHaveLength(0);
    expect((await inspect()).turns ?? []).toHaveLength(0);
    await shell.stop();
    expect(savedDraft()).toContain(draft);
    await configure("trusted");
    await shell.start();
    expect((await submission())?.id).toBe(queued?.id);
    expect((await submission())?.delivery.status).toBe("queued");
    expect(await shell.prompts()).toHaveLength(0);
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(composer()).toHaveValue(draft);
    await shell.cli("review", "show", "--id", review.id);
    const reviewPane = shell.pane(review.paneId);
    const deliver = reviewPane.getByRole("button", {
      name: "Deliver queued feedback",
      exact: true,
    });
    {
      using db = openWorkspaceState(shell.data);
      db.exec(`CREATE TRIGGER reject_test_review_input BEFORE UPDATE ON records
        WHEN NEW.kind = 'conversation'
          AND instr(NEW.body, 'Invented managed detached review feedback marker') > 0
        BEGIN SELECT RAISE(ABORT, 'Invented Review input checkpoint rejection'); END;`);
    }
    await deliver.click();
    await expect(reviewPane.getByLabel("Delivery attempt")).toContainText(
      "Invented Review input checkpoint rejection",
    );
    expect((await submission())?.id).toBe(queued?.id);
    expect((await submission())?.delivery.status).toBe("queued");
    expect((await inspect()).turns ?? []).toHaveLength(0);
    expect(await shell.prompts()).toHaveLength(0);
    {
      using db = openWorkspaceState(shell.data);
      db.exec("DROP TRIGGER reject_test_review_input");
    }
    await deliver.click();
    await expect
      .poll(async () => (await submission())?.delivery.status)
      .toBe("acknowledged");
    expect((await submission())?.id).toBe(queued?.id);
    const result = await inspect();
    const turn = result.turns?.at(-1);
    expect(turn?.acceptedInputId).toBe((await submission())?.id);
    expect(turn?.messengerCompletion?.state).toBe("covered");
    expect(
      result.messengerMessages?.map(({ coveredInputId, turnId, text }) => ({
        coveredInputId,
        turnId,
        text,
      })),
    ).toEqual([
      {
        coveredInputId: undefined,
        turnId: turn?.id,
        text: "Invented detached managed progress",
      },
      {
        coveredInputId: turn?.acceptedInputId,
        turnId: turn?.id,
        text: "Invented final after detached Stop",
      },
    ]);
    expect(await shell.prompts()).toHaveLength(1);
    expect(result.turns).toHaveLength(1);
    expect(result.error).toBeUndefined();
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(composer()).toHaveValue(draft);
  } finally {
    await owner.stop();
  }
});

for (const recovery of [
  "live desktop",
  "conflicting call retries",
  "desktop reopen",
  "owner loss",
  "active move",
  "move and reopen",
]) {
  test(`Detached owner preserves plain explicit posts with ${recovery}`, async ({}, info) => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Invented detached plain workspace");
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const events = async (name: string) =>
        (await shell.records()).filter(
          ({ event }) => event === `detached-ordinary-post-${name}`,
        );
      await shell.send(chat.id, "[detached-ordinary-post]");
      await expect.poll(() => events("waiting")).toHaveLength(1);
      const move = recovery === "active move" || recovery === "move and reopen";
      const mixed = recovery === "conflicting call retries";
      const live =
        mixed || recovery === "live desktop" || recovery === "active move";
      if (move) {
        const destination = await shell.create("Invented destination");
        await shell.cli(
          "conversation",
          "move",
          "--id",
          chat.id,
          "--workspace",
          destination,
          "--follow",
          "true",
        );
      }
      if (!live) await shell.quitWithChoice("Leave Running");
      await expect.poll(() => state()?.detachedOwner?.generation).toBeTruthy();
      await expect
        .poll(() => state()?.turns?.at(-1)?.acceptedInputId)
        .toBeTruthy();
      const before = state();
      const generation = before.detachedOwner!.generation;
      const journal = () =>
        readDetachedPlainPosts(shell.data, chat.id, generation);
      const text = [
        "Invented first checkpoint from the detached owner.",
        "Invented second checkpoint from the detached owner.",
      ];
      expect(before.messengerMessages).toBeUndefined();
      await shell.configureManagedCodex({
        releaseDetachedOrdinaryPost: true,
        holdDetachedOrdinaryReplay: live,
      });
      if (live) {
        await expect.poll(() => events("live")).toHaveLength(1);
        await expect(
          shell.pane(chat.paneId).getByText(text[0], { exact: true }),
        ).toHaveCount(1);
        await expect.poll(journal).toEqual([]);
        await shell.configureManagedCodex({
          releaseDetachedOrdinaryPost: true,
          detachedMixedReplies: mixed,
        });
      }
      await expect.poll(() => events("accepted")).toHaveLength(2);
      const accepted = (await events("accepted")) as unknown as Array<{
        messageId: string;
        repeatedId: string;
        conflict: boolean;
        changedKind?: boolean;
      }>;
      for (const post of accepted) {
        expect(post.messageId).toBeTruthy();
        expect(post.repeatedId).toBe(post.messageId);
        expect(post.conflict).toBe(true);
      }
      expect(accepted[1]?.changedKind).toBe(true);
      const ids = accepted.map(({ messageId }) => messageId);
      if (!live) {
        const checkpoints = await journal();
        expect(checkpoints.map(({ messageId }) => messageId)).toEqual(ids);
        expect(checkpoints.map(({ text }) => text)).toEqual(text);
        expect(checkpoints[0].sequence).toBeLessThan(checkpoints[1].sequence);
        expect(
          checkpoints.every(
            ({ workspaceId, nativeId, turnId, inputId }) =>
              workspaceId === workspace &&
              nativeId === before.nativeId &&
              turnId === before.turns?.at(-1)?.id &&
              inputId === before.turns?.at(-1)?.acceptedInputId,
          ),
        ).toBe(true);
        if (recovery === "owner loss") await owner.stop();
        await shell.start();
      }
      const visible = () =>
        shell
          .pane(chat.paneId)
          .locator(".message-text")
          .filter({
            hasText:
              /Invented (first|second) checkpoint from the detached owner/,
          });
      await expect(visible()).toHaveText(text);
      const saved = () =>
        state().messengerMessages?.map(({ id, turnId, final, text }) => ({
          id,
          turnId,
          final,
          text,
        }));
      const expected = ids.map((id, index) => ({
        id,
        turnId: before.turns?.at(-1)?.id,
        final: mixed && index === 1,
        text: text[index],
      }));
      await expect.poll(saved).toEqual(expected);
      await expect.poll(journal).toEqual([]);
      await shell.stop();
      await shell.start();
      await expect(visible()).toHaveText(text);
      expect(saved()).toEqual(expected);
      if (move) {
        const input = shell
          .pane(chat.paneId)
          .getByRole("textbox", { name: "Message", exact: true });
        await input.press("x");
        await expect(input).toHaveValue("x");
      }
      expect(await shell.prompts()).toHaveLength(1);
      await writeFile(
        info.outputPath("plain-post-proof.json"),
        JSON.stringify(
          { generation, ids, prompts: (await shell.prompts()).length },
          null,
          2,
        ),
      );
    } finally {
      await owner.stop();
    }
  });
}

for (const recovery of [
  "desktop reopen",
  "owner loss",
  "a failed image commit",
  "a failed image commit after owner loss",
]) {
  test(`Managed detached immutable image uses current registered roots and restores after ${recovery}`, async ({}, info) => {
    const failCommit = recovery.startsWith("a failed image commit");
    const loseOwner = recovery.endsWith("owner loss");
    await shell.stop();
    const owner = new LocalProviderOwner(shell.data);
    const scope = shell.folders[0];
    const relocated = shell.folders[1];
    const source = path.join(relocated, "detached-chart.png");
    const profile = path.join(
      shell.temporary,
      "invented-managed-image-profile",
    );
    await mkdir(profile);
    shell.environment.CODEX_HOME = profile;
    delete shell.environment.COD_TEST_DETACHED_MESSENGER;
    delete shell.environment.COD_TEST_MESSENGER_IMAGES;
    const prompt = "[detached-final-fixture]";
    const testUntrusted = recovery === "owner loss";
    try {
      await writeFile(source, messengerChart);
      const oldImage = path.join(scope, "removed-chart.png");
      await writeFile(oldImage, messengerChart);
      await symlink(oldImage, path.join(relocated, "outside-chart.png"));
      await shell.configure({
        codex: {
          managedMessengerTrust: testUntrusted ? "untrusted" : "trusted",
        },
      });
      await shell.start();
      await shell.installManagedCodex(profile);
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      let workspace = await shell.create("Invented detached chart workspace");
      await shell.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        scope,
      );
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const inspect = () =>
        shell.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const events = async (event: string) =>
        (await shell.records()).filter((row) => row.event === event);
      const pane = () => shell.pane(chat.paneId);
      const composer = pane().getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      await composer.fill(prompt);
      await composer.press(`${modifier}+Enter`);
      if (testUntrusted) {
        await expect(pane()).toContainText(
          "Review and trust the Cod messaging Stop hook in Codex.",
        );
        await expect(composer).toHaveValue(prompt);
        expect(await shell.prompts()).toHaveLength(0);
        await shell.configure({ codex: { managedMessengerTrust: "trusted" } });
        await composer.press(`${modifier}+Enter`);
      }
      await expect
        .poll(() => events("detached-final-fixture-waiting"))
        .toHaveLength(1);
      const initial = (await inspect()).turns!.at(-1)!.acceptedInputId;
      expect((await inspect()).turns?.at(-1)?.messengerOutput).toBe(true);
      await composer.fill("Invented latest image request");
      await composer.press("Enter");
      await expect
        .poll(async () => (await inspect()).turns!.at(-1)!.acceptedInputId)
        .not.toBe(initial);
      const generation = (await inspect()).detachedOwner!.generation;
      const retainedSocket = await localOwnerSockets(shell.data);
      await shell.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        relocated,
      );
      await shell.cli(
        "workspace",
        "remove-folder",
        "--id",
        workspace,
        "--path",
        scope,
      );
      expect(
        readWorkspaceState(shell.data).workspaces.find(
          ({ id }) => id === workspace,
        )?.folders,
      ).toEqual([relocated]);
      const moved = recovery === "desktop reopen";
      if (moved) {
        workspace = await shell.create("Moved chart");
        await shell.cli(
          "conversation",
          "move",
          "--id",
          chat.id,
          "--workspace",
          workspace,
          "--follow",
          "true",
        );
        await shell.cli(
          "workspace",
          "add-folder",
          "--id",
          workspace,
          "--path",
          relocated,
        );
      }
      expect((await inspect()).detachedOwner?.generation).toBe(generation);
      expect(await localOwnerSockets(shell.data)).toEqual(retainedSocket);
      await shell.quitWithChoice("Leave Running");
      expect(state().detachedOwner!.generation).toBe(generation);
      expect(state().messengerMessages).toBeUndefined();
      const savedScope = readWorkspaceState(shell.data);
      const staleScope = structuredClone(savedScope);
      if (moved) {
        // The original workspace still has the image. Never fall back to it.
        staleScope.workspaces.find(({ id }) => id === workspace)!.folders = [];
      } else {
        staleScope.conversations.find(
          ({ id }) => id === chat.id,
        )!.detachedOwner!.generation = "invented-replaced-generation";
      }
      writeWorkspaceState(shell.data, staleScope);
      await shell.configure({
        codex: {
          managedMessengerTrust: "trusted",
          detachedFinalImage: true,
          detachedRemovedImage: true,
          detachedStaleScope: true,
          releaseDetachedFinal: true,
        },
      });
      await expect
        .poll(() => events("detached-final-fixture-stale-scope-denied"))
        .toMatchObject([
          {
            message: moved
              ? expect.stringMatching(
                  /Message not sent.*detached-chart.png.*no folders.*resend the text without images/,
                )
              : "The detached image workspace scope is unavailable",
          },
        ]);
      expect(
        readDetachedFinal(shell.data, chat.id, generation),
      ).toBeUndefined();
      writeWorkspaceState(shell.data, savedScope);
      await shell.configure({
        codex: {
          managedMessengerTrust: "trusted",
          detachedFinalImage: true,
          detachedRemovedImage: true,
          releaseDetachedFinal: true,
        },
      });
      await expect
        .poll(() => readDetachedFinal(shell.data, chat.id, generation)?.state)
        .toBe("completed");
      const receipt = readDetachedFinal(shell.data, chat.id, generation)!;
      expect(receipt.media?.workspaceId).toBe(workspace);
      const [imageHandle] = receipt.media!.images;
      expect(imageHandle.reference).toBe("detached-chart.png");
      expect(await readDetachedMedia(shell.data, receipt)).toMatchObject([
        {
          kind: "messenger-image",
          body: {
            mimeType: "image/png",
            data: messengerChart.toString("base64"),
          },
        },
      ]);
      expect(await events("detached-final-fixture-media-denied")).toMatchObject(
        [
          {
            message: expect.stringContaining(
              'outside-chart.png": Image reference must resolve to one file inside workspace folders',
            ),
          },
        ],
      );
      expect(
        await events("detached-final-fixture-removed-denied"),
      ).toMatchObject([
        {
          message: expect.stringContaining(
            'removed-chart.png": Image reference must resolve to one file inside workspace folders',
          ),
        },
      ]);
      expect(
        await events("detached-final-fixture-media-unexpected"),
      ).toHaveLength(0);
      expect(await events("detached-final-fixture-accepted")).toHaveLength(1);
      expect(state().messengerMessages).toBeUndefined();
      await writeFile(source, "Invented replacement contents");
      if (loseOwner) {
        await owner.stop();
        await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
      }
      if (failCommit) {
        {
          using db = openWorkspaceState(shell.data);
          db.exec(`CREATE TRIGGER reject_test_image BEFORE INSERT ON records
            WHEN NEW.kind = 'messenger-image' BEGIN
              SELECT RAISE(ABORT, 'Invented image commit rejection');
            END;`);
        }
        await shell.start();
        const failed = await inspect();
        expect(failed.turns?.at(-1)?.outcome).toBe("completed");
        expect(failed.turns?.at(-1)?.messengerCompletion).toBeUndefined();
        expect(failed.messengerMessages ?? []).toHaveLength(0);
        await expect(
          pane().locator('img[alt="Invented offline chart"]'),
        ).toHaveCount(0);
        expect(await readDetachedMedia(shell.data, receipt)).toHaveLength(1);
        await shell.stop();
        expect(state().turns?.at(-1)?.messengerCompletion).toBeUndefined();
        expect(state().messengerMessages ?? []).toHaveLength(0);
        expect(state().detachedOwner?.generation).toBe(generation);
        {
          using db = openWorkspaceState(shell.data);
          db.exec("DROP TRIGGER reject_test_image");
        }
      }
      await shell.start();
      await expect.poll(() => state().messengerMessages?.length).toBe(1);
      const entry = state().messengerMessages![0];
      expect(entry).toMatchObject({
        id: receipt.messageId,
        images: [imageHandle],
      });
      const image = () => pane().locator('img[alt="Invented offline chart"]');
      await expect(image()).toHaveCount(1);
      await expect
        .poll(() =>
          image().evaluate((node) => (node as HTMLImageElement).naturalWidth),
        )
        .toBe(120);
      const read = (id: string, messageId: string) =>
        shell.page.evaluate(
          (request) =>
            window.cod.invoke({
              op: "conversation.messenger-image",
              ...request,
            }),
          { id: chat.id, message: messageId, image: id },
        );
      expect(await read(imageHandle.id, entry.id)).toMatchObject({
        mimeType: "image/png",
        data: messengerChart.toString("base64"),
      });
      await expect(
        read(imageHandle.id, "invented-wrong-message"),
      ).rejects.toThrow("unavailable");
      expect(await shell.prompts()).toHaveLength(1);
      await shell.stop();
      await expect(readDetachedMedia(shell.data, receipt)).rejects.toThrow();
      await shell.start();
      await expect(image()).toHaveCount(1);
      await expect
        .poll(() =>
          image().evaluate((node) => (node as HTMLImageElement).naturalWidth),
        )
        .toBe(120);
      expect(state().messengerMessages?.map(({ id }) => id)).toEqual([
        entry.id,
      ]);
      expect(await shell.prompts()).toHaveLength(1);
      await writeFile(
        info.outputPath("media-proof.json"),
        JSON.stringify(
          {
            generation,
            messageId: entry.id,
            imageId: imageHandle.id,
            nativeId: chat.nativeId,
            bytes: messengerChart.length,
            nativePrompts: (await shell.prompts()).length,
          },
          null,
          2,
        ),
      );
    } finally {
      await owner.stop();
    }
  });
}

test("Managed detached image is captured on the first live final", async () => {
  await shell.stop();
  const owner = new LocalProviderOwner(shell.data);
  const root = shell.folders[0];
  const profile = path.join(shell.temporary, "invented-managed-live-image");
  const source = path.join(root, "first.png");
  await mkdir(profile);
  await writeFile(source, messengerChart);
  shell.environment.CODEX_HOME = profile;
  delete shell.environment.COD_TEST_DETACHED_MESSENGER;
  delete shell.environment.COD_TEST_MESSENGER_IMAGES;
  try {
    await shell.configure({
      codex: { managedMessengerTrust: "trusted", detachedMediaSeries: "first" },
    });
    await shell.start();
    await shell.installManagedCodex(profile);
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented live detached image");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      root,
    );
    const chat = await shell.newChat(workspace, "codex");
    const composer = shell.pane(chat.paneId).getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const prompt = "[detached-media-series:first]";
    {
      using db = openWorkspaceState(shell.data);
      db.exec(`CREATE TRIGGER reject_test_managed_input BEFORE UPDATE ON records
        WHEN NEW.kind = 'conversation'
          AND instr(NEW.body, '${prompt}') > 0
        BEGIN SELECT RAISE(ABORT, 'Invented managed input checkpoint rejection'); END;`);
    }
    await composer.fill(prompt);
    await composer.press(`${modifier}+Enter`);
    await expect(shell.pane(chat.paneId)).toContainText(
      "Invented managed input checkpoint rejection",
    );
    await expect(composer).toHaveValue(prompt);
    expect(await shell.prompts()).toHaveLength(0);
    const rejected = await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    );
    expect(rejected.turns ?? []).toHaveLength(0);
    expect(
      rejected.messages.filter(({ role }) => role === "user"),
    ).toHaveLength(0);
    {
      using db = openWorkspaceState(shell.data);
      db.exec("DROP TRIGGER reject_test_managed_input");
    }
    await composer.press(`${modifier}+Enter`);
    await expect
      .poll(async () =>
        (await shell.records())
          .filter(({ event }) => event?.startsWith("detached-media-series-"))
          .map(({ event, message }) => ({ event, message })),
      )
      .toEqual([{ event: "detached-media-series-final", message: undefined }]);
    const image = () =>
      shell.pane(chat.paneId).locator('img[alt="Invented first chart"]');
    const width = () =>
      image().evaluate((node) => (node as HTMLImageElement).naturalWidth);
    await expect.poll(width).toBe(120);
    const saved = () =>
      readWorkspaceState(shell.data).conversations.find(
        ({ id }) => id === chat.id,
      );
    const receipt = saved()?.messengerMessages?.[0];
    expect(receipt?.images).toHaveLength(1);
    expect(saved()?.turns?.at(-1)?.messengerCompletion?.state).toBe("covered");
    await writeFile(source, "Invented changed source");
    await shell.stop();
    await shell.start();
    await expect.poll(width).toBe(120);
    expect(saved()?.messengerMessages?.map(({ id }) => id)).toEqual([
      receipt?.id,
    ]);
    expect(await shell.prompts()).toHaveLength(1);
  } finally {
    await owner.stop();
  }
});

test("Managed detached image never dispatches when Cod quits during its input checkpoint", async () => {
  await shell.stop();
  const owner = new LocalProviderOwner(shell.data);
  const root = shell.folders[0];
  const profile = path.join(shell.temporary, "invented-managed-quit-image");
  const prompt = "[detached-media-series:first]";
  await mkdir(profile);
  await writeFile(path.join(root, "first.png"), messengerChart);
  shell.environment.CODEX_HOME = profile;
  delete shell.environment.COD_TEST_DETACHED_MESSENGER;
  delete shell.environment.COD_TEST_MESSENGER_IMAGES;
  try {
    await shell.configure({
      codex: { managedMessengerTrust: "trusted", detachedMediaSeries: "first" },
    });
    await shell.start();
    await shell.installManagedCodex(profile);
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented detached input shutdown");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      root,
    );
    const chat = await shell.newChat(workspace, "codex");
    const composer = () =>
      shell.pane(chat.paneId).getByRole("textbox", {
        name: "Message",
        exact: true,
      });
    const inspect = () =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    await composer().fill(prompt);
    await expect
      .poll(() =>
        readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
      )
      .toContain(prompt);
    let quitting: Promise<void> | undefined;
    {
      using db = openWorkspaceState(shell.data);
      db.exec("BEGIN IMMEDIATE");
      try {
        await composer().press(`${modifier}+Enter`);
        await expect.poll(async () => (await inspect()).turns?.length).toBe(1);
        const saved = readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        );
        expect(saved?.turns ?? []).toHaveLength(0);
        expect(await shell.prompts()).toHaveLength(0);
        quitting = shell.quitWithChoice("Stop");
        void quitting.catch(() => undefined);
        await expect
          .poll(() =>
            inspect().then(
              () => true,
              () => false,
            ),
          )
          .toBe(false);
      } finally {
        db.exec("ROLLBACK");
      }
    }
    await quitting;
    await shell.start();
    await expect(composer()).toHaveValue(prompt);
    expect(await shell.prompts()).toHaveLength(0);
    expect((await inspect()).turns ?? []).toHaveLength(0);
  } finally {
    await owner.stop();
  }
});

test("Managed detached steer stays in the chat before its native echo", async ({}, info) => {
  await shell.stop();
  const owner = new LocalProviderOwner(shell.data);
  const root = shell.folders[0];
  const profile = path.join(shell.temporary, "invented-managed-steered-image");
  await mkdir(profile);
  await writeFile(path.join(root, "first.png"), messengerChart);
  shell.environment.CODEX_HOME = profile;
  delete shell.environment.COD_TEST_DETACHED_MESSENGER;
  delete shell.environment.COD_TEST_MESSENGER_IMAGES;
  const configure = (holdDetachedSteerImage: boolean) =>
    shell.configure({
      codex: {
        managedMessengerTrust: "trusted",
        detachedSteerImage: true,
        holdDetachedSteerImage,
      },
    });
  const events = async (name: string) =>
    (await shell.records()).filter(({ event }) => event === name);
  try {
    await configure(true);
    await shell.start();
    await shell.installManagedCodex(profile);
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented steered detached image");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      root,
    );
    const chat = await shell.newChat(workspace, "codex");
    await shell.send(chat.id, "[detached-media-series:first]");
    await expect.poll(() => status(chat.id)).toBe("working");
    const saved = () =>
      readWorkspaceState(shell.data).conversations.find(
        ({ id }) => id === chat.id,
      );
    const input = saved()?.turns?.at(-1)?.acceptedInputId;
    expect(input).toBeTruthy();
    const composer = shell.pane(chat.paneId).getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const followup = "Invented latest image request";
    const bubble = () =>
      transcript(chat)
        .locator(".chat-message.user")
        .filter({ hasText: followup });
    await composer.fill(followup);
    await composer.press("Enter");
    await expect
      .poll(() => events("detached-steer-image-ready"))
      .toHaveLength(1);
    await expect(composer).toHaveValue("");
    await shell.page.screenshot({
      path: info.outputPath("detached-steer-awaiting-echo.png"),
    });
    await expect(shell.pane(chat.paneId).locator(".message-queue")).toHaveCount(
      0,
    );
    await expect(bubble()).toHaveCount(1);
    const post = saved()?.queuedMessages?.[0]?.post;
    expect(post).toBeTruthy();
    const verifyPost = async () => {
      await expect(bubble()).toHaveCount(1);
      await expect(bubble()).toHaveAttribute("data-message-id", post!.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post!.postedAt,
      );
    };
    await verifyPost();
    {
      using db = openWorkspaceState(shell.data);
      db.exec("BEGIN IMMEDIATE");
      try {
        await configure(false);
        await expect
          .poll(() => events("detached-steer-image-requesting"))
          .toHaveLength(1);
        // Keep the accepted steer out of SQLite while the native tool arrives.
        await new Promise((resolve) => setTimeout(resolve, 220));
        expect(saved()?.turns?.at(-1)?.acceptedInputId).toBe(input);
      } finally {
        db.exec("ROLLBACK");
      }
    }
    await expect
      .poll(() => events("detached-media-series-final"))
      .toHaveLength(1);
    expect(await events("detached-media-series-failed")).toHaveLength(0);
    const image = () =>
      shell.pane(chat.paneId).locator('img[alt="Invented first chart"]');
    await expect
      .poll(() =>
        image().evaluate((node) => (node as HTMLImageElement).naturalWidth),
      )
      .toBe(120);
    const final = saved()?.messengerMessages?.[0];
    const acceptedInput = saved()?.turns?.at(-1)?.acceptedInputId;
    expect(acceptedInput).toBeTruthy();
    expect(acceptedInput).not.toBe(input);
    expect(final?.coveredInputId).toBe(acceptedInput);
    expect(await shell.prompts()).toHaveLength(1);
    await verifyPost();
    await expect.poll(() => status(chat.id)).toBe("ready");
    await shell.stop();
    await shell.start();
    await shell.cli("conversation", "show", "--id", chat.id);
    await verifyPost();
    expect(await shell.prompts()).toHaveLength(1);
  } finally {
    await owner.stop();
  }
});

for (const secondKind of ["image", "text"]) {
  test(`Managed detached media preserves the first failed import when a second ${secondKind} final completes`, async ({}, info) => {
    await shell.stop();
    const owner = new LocalProviderOwner(shell.data);
    const root = shell.folders[0];
    const profile = path.join(shell.temporary, "invented-managed-media-series");
    await mkdir(profile);
    shell.environment.CODEX_HOME = profile;
    delete shell.environment.COD_TEST_DETACHED_MESSENGER;
    delete shell.environment.COD_TEST_MESSENGER_IMAGES;
    try {
      await writeFile(path.join(root, "first.png"), messengerChart);
      await writeFile(path.join(root, "second.png"), messengerChart);
      await shell.configure({ codex: { managedMessengerTrust: "trusted" } });
      await shell.start();
      await shell.installManagedCodex(profile);
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Invented detached media series");
      await shell.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        root,
      );
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const inspect = () =>
        shell.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const release = (name: string) =>
        shell.configure({
          codex: {
            managedMessengerTrust: "trusted",
            detachedMediaSeries: name,
            detachedMediaPlainSecond: secondKind === "text",
          },
        });
      const replies = async () =>
        (await shell.records()).filter(
          ({ event }) => event === "detached-media-series-final",
        );
      await shell.send(chat.id, "[detached-media-series:first]");
      const generation = (await inspect()).detachedOwner!.generation;
      const socket = await localOwnerSockets(shell.data);
      await shell.quitWithChoice("Leave Running");
      await release("first");
      await expect
        .poll(() => readDetachedFinal(shell.data, chat.id, generation)?.state)
        .toBe("completed");
      const first = readDetachedFinal(shell.data, chat.id, generation)!;
      {
        using db = openWorkspaceState(shell.data);
        db.exec(`CREATE TRIGGER reject_test_image BEFORE INSERT ON records
        WHEN NEW.kind = 'messenger-image' AND json_extract(NEW.body, '$.name') = 'first.png' BEGIN
          SELECT RAISE(ABORT, 'Invented first image commit rejection');
        END;`);
      }
      await shell.start();
      expect((await inspect()).messengerMessages ?? []).toHaveLength(0);
      expect(
        (await inspect()).turns?.at(-1)?.messengerCompletion,
      ).toBeUndefined();
      expect(await localOwnerSockets(shell.data)).toEqual(socket);
      expect(await readDetachedMedia(shell.data, first)).toHaveLength(1);
      const composer = shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
      await composer.fill("[detached-media-series:second]");
      await composer.press("Enter");
      await expect.poll(() => state().turns?.length).toBe(2);
      expect(state().detachedOwner?.generation).toBe(generation);
      await release("second");
      await expect.poll(replies).toHaveLength(2);
      const second = readDetachedFinal(shell.data, chat.id, generation)!;
      const savedSecond = () =>
        state().messengerMessages?.find(({ id }) => id === second.messageId);
      await expect.poll(() => savedSecond()?.id).toBe(second.messageId);
      expect(savedSecond()?.images ?? []).toHaveLength(
        secondKind === "image" ? 1 : 0,
      );
      expect(await localOwnerSockets(shell.data)).toEqual(socket);
      expect(await readDetachedMedia(shell.data, first)).toHaveLength(1);
      await shell.stop();
      await shell.start();
      expect((await inspect()).error).toBe(
        "Cod could not save the detached response. Reopen Cod to recover it.",
      );
      expect(await readDetachedMedia(shell.data, first)).toHaveLength(1);
      await shell.stop();
      {
        using db = openWorkspaceState(shell.data);
        db.exec("DROP TRIGGER reject_test_image");
      }
      await shell.start();
      const committed = () =>
        state()
          .messengerMessages?.map(({ id }) => id)
          .sort();
      await writeFile(
        info.outputPath("media-series.json"),
        JSON.stringify({
          sameGeneration: generation,
          committed: committed(),
          expected: [first.messageId, second.messageId].sort(),
          timeline: state().messengerMessages?.map(({ id, turnId, order }) => ({
            id,
            turnId,
            order,
          })),
          userTurns: state()
            .messages.filter(({ role }) => role === "user")
            .map(({ turnId, order }) => ({ turnId, order })),
          firstSidecarStillPresent: await readDetachedMedia(
            shell.data,
            first,
          ).then(
            () => true,
            () => false,
          ),
          prompts: (await shell.prompts()).length,
        }),
      );
      await expect
        .poll(committed)
        .toEqual([first.messageId, second.messageId].sort());
      const charts = () =>
        shell
          .pane(chat.paneId)
          .locator(
            'img[alt="Invented first chart"], img[alt="Invented second chart"]',
          );
      const chartState = () =>
        charts().evaluateAll((images) =>
          images.map((image) => ({
            name: (image as HTMLImageElement).alt,
            width: (image as HTMLImageElement).naturalWidth,
          })),
        );
      expect((await inspect()).error).toBeUndefined();
      const expectedCharts = [{ name: "Invented first chart", width: 120 }];
      if (secondKind === "image")
        expectedCharts.push({ name: "Invented second chart", width: 120 });
      await expect.poll(chartState).toEqual(expectedCharts);
      await shell.stop();
      await expect(readDetachedMedia(shell.data, first)).rejects.toThrow();
      await shell.start();
      await expect.poll(chartState).toEqual(expectedCharts);
      expect(await shell.prompts()).toHaveLength(2);
    } finally {
      await owner.stop();
    }
  });
}

test("Messenger keeps approved table images after the source moves and the conversation restarts", async ({}, info) => {
  const folder = shell.folders[0];
  const image = messengerChart;
  const outside = path.join(shell.temporary, "outside.png");
  const detail = path.join(folder, "detail view.png");
  await Promise.all([
    writeFile(path.join(folder, "summary.png"), image),
    writeFile(detail, image),
    writeFile(outside, image),
    writeFile(path.join(folder, "wrong-type.png"), "Invented text"),
  ]);
  await symlink(outside, path.join(folder, "external.png"));
  const report = [
    "| View | Details |",
    "| --- | --- |",
    "| Summary chart | ![Overview screenshot](summary.png) |",
    "| Detail chart | ![Detailed screenshot](detail%20view.png) |",
  ].join("\n");
  const reportPrompt = "[messenger-media-fixture] Send report";
  const question = { kind: "text", prompt: "Which screenshot should we keep?" };
  const rejected = {
    "[messenger-media-fixture] Reject side path": {
      text: "![Valid first](summary.png) ![Not approved](external.png)",
    },
    "[messenger-media-fixture] Reject URL": {
      text: "![Remote](http://127.0.0.1:9/invented.png)",
    },
    "[messenger-media-fixture] Reject non-image": {
      text: "![Wrong type](wrong-type.png)",
    },
  };
  await shell.startManagedCodex({
    messengerMedia: {
      ...rejected,
      [reportPrompt]: { text: report, question },
    },
  });
  const workspace = await shell.create("Illustrated report fixture");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const chat = await shell.newChat(workspace, "codex");
  const current = async () =>
    (await shell.cli<AppState>("state")).conversations.find(
      ({ id }) => id === chat.id,
    )!;
  const table = () => transcript(chat).getByRole("table");
  const row = (name: string) => table().getByRole("row", { name });
  const imageLoaded = (name: string) =>
    expect
      .poll(() =>
        row(name)
          .locator("img")
          .evaluate((node) => (node as HTMLImageElement).naturalWidth),
      )
      .toBe(120);

  const ready = () => expect.poll(() => status(chat.id)).toBe("ready");
  const rejectionCount = async () =>
    (await shell.records()).filter(
      ({ event }) => event === "messenger-media-rejected",
    ).length;
  for (const [index, prompt] of Object.keys(rejected).entries()) {
    await shell.send(chat.id, prompt);
    await expect.poll(rejectionCount).toBe(index + 1);
    await ready();
    expect((await current()).messengerMessages ?? []).toHaveLength(0);
  }
  await shell.send(chat.id, reportPrompt);
  await imageLoaded("Summary chart");
  await imageLoaded("Detail chart");
  const thumbnail = row("Summary chart").getByRole("button", {
    name: "View Overview screenshot",
  });
  await expect(thumbnail).toContainText("Overview screenshot");
  await thumbnail.press("Enter");
  const viewer = shell.page.getByRole("dialog");
  await expect(
    viewer.getByRole("img", { name: "Overview screenshot" }),
  ).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(thumbnail).toBeFocused();
  const card = () =>
    transcript(chat).getByRole("form", { name: question.prompt });
  const choice = card().getByRole("textbox", { name: "Your answer" });
  await choice.fill("Keep the detailed screenshot.");
  await choice.press("Enter");
  await ready();
  const original = (await current()).messengerMessages!;
  expect(original).toMatchObject([
    {
      text: report,
      question,
      answer: { delivery: "delivered" },
      images: [
        { reference: "summary.png" },
        { reference: "detail%20view.png" },
      ],
    },
  ]);
  expect(JSON.stringify(original)).not.toContain(image.toString("base64"));
  await expect(
    invokeCommand(shell.socket, {
      op: "conversation.messenger-image",
      id: chat.id,
      message: original[0].id,
      image: original[0].images![0].id,
    }),
  ).rejects.toThrow("View the image in Cod");
  const nativeNarration = "Ordinary assistant output still visible";
  expect(text(await shell.inspect(chat.id))).toContain(nativeNarration);
  await expect(transcript(chat)).not.toContainText(nativeNarration);
  await table().scrollIntoViewIfNeeded();
  await shell.page.screenshot({ path: info.outputPath("messenger-media.png") });

  await shell.stop();
  await rename(detail, path.join(folder, "moved.png"));
  await shell.start();
  expect((await current()).messengerMessages).toEqual(original);
  expect(text(await shell.inspect(chat.id))).toContain(nativeNarration);
  await expect(transcript(chat)).not.toContainText(nativeNarration);
  await imageLoaded("Summary chart");
  await imageLoaded("Detail chart");
  await expect(card()).toContainText(
    "Your answer — Keep the detailed screenshot.",
  );
  await shell.send(chat.id, "Continue the invented report");
  await ready();
  expect((await current()).nativeId).toBe(chat.nativeId);
  expect((await current()).messengerMessages).toEqual(original);
  expect(await shell.prompts()).toHaveLength(5);
});

test("Background MCP results stay out of an explicit Messenger conversation and its reopened feed", async ({}, info) => {
  const progress =
    "I found the report. I’ll check whether the export is ready.";
  const conclusion = "The report is ready to review.";
  await shell.startManagedCodex({
    backgroundMcpResults: true,
    messengerBetweenTools: progress,
    messengerActivityFinal: conclusion,
    finalDelayMs: 3000,
  });
  const workspace = await shell.create("Invented report");
  const chat = await shell.newChat(workspace, "codex");
  const feed = () => transcript(chat);
  const rawTools = () => feed().locator(".tool-activity");
  const background = async () =>
    (await inspectQueuedChat(chat.id)).tools.filter(
      ({ details }) =>
        (details as { server?: string }).server === "invented_background",
    );

  const composer = shell.pane(chat.paneId).getByRole("textbox", {
    name: "Message",
    exact: true,
  });
  await composer.fill("Check the invented report export.");
  await composer.press("Enter");
  await expect(feed().getByText(progress, { exact: true })).toBeVisible();
  await expect.poll(background).toHaveLength(2);
  await expect(
    shell.pane(chat.paneId).getByRole("status", { name: "Turn activity" }),
  ).toHaveText("Working");
  await shell.page.screenshot({
    path: info.outputPath("mcp-background-active.png"),
  });
  expect.soft(await rawTools().count()).toBe(0);

  await expect(feed().getByText(conclusion, { exact: true })).toBeVisible();
  await expect.poll(() => status(chat.id)).toBe("ready");
  const records = await background();
  const expectedResults = [
    {
      result: { isError: false, content: [{ text: "Invented lookup ready" }] },
    },
    {
      result: {
        isError: true,
        content: [{ text: "Invented lookup rejected" }],
      },
    },
  ];
  expect(records.map(({ details }) => details)).toMatchObject(expectedResults);
  await shell.page.screenshot({
    path: info.outputPath("mcp-background-completed.png"),
  });
  expect.soft(await rawTools().count()).toBe(0);

  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(feed().getByText(progress, { exact: true })).toHaveCount(1);
  await expect(feed().getByText(conclusion, { exact: true })).toHaveCount(1);
  expect((await inspectQueuedChat(chat.id)).nativeId).toBe(chat.nativeId);
  const restored = await background();
  expect(restored.map(({ id }) => id.split("/").at(-1))).toEqual(
    records.map(({ id }) => id.split("/").at(-1)),
  );
  for (const { id } of restored)
    await shell.page.evaluate(
      ({ conversationId, toolId }) =>
        window.cod.invoke({
          op: "conversation.history-output",
          id: conversationId,
          toolId,
        }),
      { conversationId: chat.id, toolId: id },
    );
  expect((await background()).map(({ details }) => details)).toMatchObject(
    expectedResults,
  );
  await shell.page.screenshot({
    path: info.outputPath("mcp-background-reopened.png"),
  });
  await expect(rawTools()).toHaveCount(0);
});

test("Explicit Messenger projection composes the chart, question, work row and final hook with recoverable native history", async ({}, info) => {
  const prompt = "[messenger-media-fixture] Compare the invented dashboard";
  const question = {
    kind: "text",
    prompt: "Which invented chart should we keep?",
  };
  const visibleReport = [
    "I compared the two dashboard views.",
    "",
    "| Chart | Preview |",
    "| --- | --- |",
    "| Dashboard overview | ![Invented dashboard chart](chart.png) |",
    "| Detail | Details are available on request. |",
  ].join("\n");
  const narration = "Ordinary assistant output still visible";
  const afterAnswer = "Ordinary provider narration after answering";
  const final = "The invented chart choice is saved.";
  const rejectedPrompt = "[messenger-media-fixture] Invalid chart";
  await writeFile(path.join(shell.folders[0], "chart.png"), messengerChart);
  await shell.startManagedCodex({
    messengerExplicitOnly: true,
    installedMessengerStop: true,
    messengerMedia: {
      [prompt]: { text: visibleReport, question },
      [rejectedPrompt]: { text: "![Invalid chart](not-present.png)" },
    },
  });
  const workspace = await shell.create("Invented dashboard");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const current = async () =>
    (await shell.cli<AppState>("state")).conversations.find(
      ({ id }) => id === chat.id,
    )!;
  const card = () =>
    transcript(chat).getByRole("form", { name: question.prompt });
  const rawTools = () => transcript(chat).locator(".tool-activity");
  const input = pane().getByRole("textbox", { name: "Message", exact: true });
  await input.fill(prompt);
  await input.press("Enter");
  await expect(transcript(chat)).toContainText(
    "I compared the two dashboard views.",
  );
  const bubble = transcript(chat)
    .locator(".chat-message")
    .filter({ hasText: prompt });
  const post = (await current()).messages.find(
    ({ role, text }) => role === "user" && text === prompt,
  )?.post;
  expect(post).toBeTruthy();
  await expect(bubble.locator("time")).toHaveAttribute(
    "datetime",
    post!.postedAt,
  );
  await expect
    .poll(() =>
      transcript(chat)
        .getByRole("table")
        .locator("img")
        .evaluate((node) => (node as HTMLImageElement).naturalWidth),
    )
    .toBe(120);
  await expect(transcript(chat)).not.toContainText(narration);
  expect(
    (await current()).messages.some(({ text }) => text === narration),
  ).toBe(true);
  const before = await current();
  const callId = before.messengerMessages?.[0]?.callId;
  expect(callId).toBeTruthy();
  const delivery = before.tools.find(({ id }) => id.endsWith(`/${callId}`));
  expect(delivery?.phase).toBe("started");
  await expect(rawTools()).toHaveCount(0);
  const work = pane().getByRole("status", { name: "Turn activity" });
  await expect(work).toHaveText("Working");
  await expect(pane().locator(".chat-work-calls-trigger")).toHaveCount(0);
  await expect(
    pane().getByRole("button", { name: "Stop", exact: true }),
  ).toBeVisible();
  await expect(
    pane().getByRole("button", { name: "Send", exact: true }),
  ).toHaveCount(0);
  const answer = card().getByRole("textbox", { name: "Your answer" });
  await answer.fill("Keep the overview");
  await expect(answer).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("explicit-messenger-question.png"),
  });
  await answer.press("Enter");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(card()).toContainText("Your answer — Keep the overview");
  await expect(transcript(chat)).toContainText(final);
  await expect(transcript(chat)).not.toContainText(afterAnswer);
  expect(
    (await current()).messages.some(({ text }) => text === afterAnswer),
  ).toBe(true);
  await expect(work).toHaveCount(0);
  const finished = await current();
  expect(finished.tools.find(({ id }) => id === delivery?.id)?.phase).toBe(
    "completed",
  );
  await expect(rawTools()).toHaveCount(0);
  const turn = finished.turns?.at(-1);
  expect(turn?.messengerCompletion).toEqual({
    inputId: turn?.acceptedInputId,
    state: "covered",
  });
  expect(
    (await shell.records()).filter(
      ({ event }) => event === "messenger-stop-decision",
    ),
  ).toMatchObject([{ decision: "block" }, { decision: "allow" }]);
  await shell.page.screenshot({
    path: info.outputPath("explicit-messenger-final.png"),
  });

  await shell.send(chat.id, "[approve] Invented access check");
  await expect(
    pane().getByText("Approval requested", { exact: true }),
  ).toBeVisible();
  await expect(
    pane().getByRole("button", { name: "Allow once", exact: true }),
  ).toBeVisible();
  await pane().getByRole("button", { name: "Deny", exact: true }).click();
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(transcript(chat).locator(".tool-activity")).toHaveCount(0);
  await shell.send(chat.id, rejectedPrompt);
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(rawTools()).toHaveCount(0);
  expect((await current()).tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        details: expect.objectContaining({
          type: "mcpToolCall",
          server: "cod_messenger",
          tool: "send_message",
          status: "failed",
        }),
      }),
    ]),
  );
  expect((await current()).messengerMessages).toHaveLength(2);
  await shell.send(chat.id, "[crash] Invented provider stop");
  await expect.poll(() => status(chat.id)).toBe("failed");
  await expect(
    pane().getByRole("status", { name: "Conversation status" }),
  ).toContainText("Provider failed:");

  await shell.stop();
  await shell.start();
  await expect(transcript(chat)).not.toContainText(narration);
  await expect(transcript(chat)).not.toContainText(afterAnswer);
  const recovered = await current();
  expect(recovered.messages.map(({ text }) => text)).toEqual(
    expect.arrayContaining([narration, afterAnswer]),
  );
  await expect(transcript(chat)).toContainText(final);
  await expect(card()).toContainText("Your answer — Keep the overview");
  await expect(rawTools()).toHaveCount(0);
  expect(recovered.nativeId).toBe(chat.nativeId);
});

test("The plugin closes only its target Review, preserves comments and leaves chat and Git alone", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Invented review close");
  const folder = shell.folders[0];
  const git = (...args: string[]) =>
    promisify(execFile)(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        ...args,
      ],
      { cwd: folder },
    ).then(({ stdout }) => stdout);
  await git("add", "--all");
  await git("commit", "-qm", "Invented baseline");
  const head = await git("rev-parse", "HEAD");
  const contents = "# Invented specification\n\nChanged settings.\n";
  await writeFile(shell.file, contents);
  const changes = await git("status", "--porcelain");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  expect(await shell.cli("capabilities")).toMatchObject({
    operations: expect.arrayContaining(["review.close"]),
  });
  const chat = await shell.newChat(workspace, "codex");
  const open = () =>
    shell.cli<ReviewSummary & { paneId: string }>(
      "review",
      "open-diff",
      "--workspace",
      workspace,
      "--repo-root",
      folder,
      "--conversation",
      chat.id,
    );
  const target = await open();
  const other = await open();
  const inspect = (id: string) =>
    shell.cli<ReviewSummary>("review", "inspect", "--id", id);
  expect(
    (await shell.raw("review", "close", "--id", "invalid-review")).code,
  ).not.toBe(0);
  await shell.cli("conversation", "show", "--id", chat.id);
  const composer = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  const chatInstruction = "approve this review";
  await composer.fill(chatInstruction);
  await composer.press("Enter");
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages.some(
        ({ role, text }) => role === "user" && text === chatInstruction,
      ),
    )
    .toBe(true);
  await expect.poll(() => status(chat.id)).toBe("ready");
  expect((await inspect(target.id)).status).toBe("draft");
  expect((await inspect(other.id)).status).toBe("draft");

  await checkAgentReviewClose(shell, shell, target, other, async () => {
    await shell.stop();
    await shell.start();
  });
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(await git("status", "--porcelain")).toBe(changes);
  expect(await readFile(shell.file, "utf8")).toBe(contents);
});

test("Routine collaboration stays with Agents while failures remain in inspection through reopen", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Invented collaboration workspace");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const activity = () =>
    transcript(chat).locator(".tool-activity, .turn-activity");
  const failed = async () =>
    (await inspectQueuedChat(chat.id)).tools.find(
      ({ details }) =>
        (details as { error?: string }).error ===
        "Invented agent call rejected",
    );

  await shell.send(chat.id, "[collab-details] Coordinate invented work");
  await expect.poll(() => status(chat.id)).toBe("working");
  const work = () => pane().getByRole("list", { name: "Current activity" });
  await expect(activity()).toHaveCount(0);
  const working = pane().getByRole("button", { name: "Working", exact: true });
  await working.click();
  await expect(work()).toHaveText("No commands yet.");
  const collabNames = async () =>
    (await inspectQueuedChat(chat.id)).tools.map(
      ({ details }) => (details as { tool?: string } | null)?.tool,
    );
  await expect
    .poll(collabNames)
    .toEqual(expect.arrayContaining(["spawnAgent", "sendInput"]));
  await shell.page.keyboard.press("Escape");
  await expect(
    pane().getByRole("button", { name: "Agents, 1 running" }),
  ).toBeVisible();
  await expect(transcript(chat)).toContainText("Coordinate invented work");
  await pane().screenshot({
    path: info.outputPath("active-collaboration-collapsed.png"),
  });

  await shell.configureManagedCodex({ showMixedCollaboration: true });
  await expect(activity()).toHaveCount(0);
  await expect(pane().locator(".chat-work-calls-trigger")).toHaveCount(0);
  await expect.poll(failed).toBeTruthy();

  await shell.configureManagedCodex({
    showMixedCollaboration: true,
    finishCollaboration: true,
    messengerActivityFinal: "Invented final reply",
  });
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(
    transcript(chat).getByText("Invented final reply"),
  ).toBeVisible();
  await expect(activity()).toHaveCount(0);
  const original = (await inspectQueuedChat(chat.id)).tools;
  expect(original).toHaveLength(4);
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(
    transcript(chat).getByText("Invented final reply"),
  ).toBeVisible();
  await expect(activity()).toHaveCount(0);
  await expect.poll(failed).toBeTruthy();
  expect(
    (await inspectQueuedChat(chat.id)).tools.map(({ id }) =>
      id.split("/").at(-1),
    ),
  ).toEqual(original.map(({ id }) => id.split("/").at(-1)));
});

test("Markdown file links resolve encoded Unicode without changing literal paths", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Invented Markdown reference workspace");
  const chat = await shell.newChat(workspace, "codex");
  const folder = shell.folders[0];
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const file = path.join(folder, "заметка #1.md");
  const encoded = file.split("/").map(encodeURIComponent).join("/");
  const literal = path.join(folder, "literal%20name.md");
  const malformed = "malformed-%D0.md";
  const escapedBoundary = "hidden%2Fnote.md";
  const escapedDrive = "C%3A/document.md";
  const contents = "First invented line\nSecond invented line\n";
  await Promise.all([
    mkdir(path.join(folder, "hidden")),
    mkdir(path.join(folder, "C:")),
  ]);
  await Promise.all([
    writeFile(file, contents),
    writeFile(literal, "Literal percent file"),
    writeFile(path.join(folder, "literal name.md"), "Decoded twin"),
    writeFile(path.join(folder, "hidden", "note.md"), "Unexpected target"),
    writeFile(
      path.join(folder, "C:", "document.md"),
      "Unexpected drive target",
    ),
  ]);

  const prompt = "[messenger-media-fixture] Send invented Markdown links";
  await shell.configureManagedCodex({
    messengerMedia: {
      [prompt]: {
        text: [
          `[Open encoded note](${encoded}:2)`,
          `[Open literal percent name](literal%20name.md)`,
          `[Malformed reference](${malformed})`,
          `[Escaped separator](${escapedBoundary})`,
          `[Escaped drive](${escapedDrive})`,
        ].join("\n\n"),
        final: true,
      },
    },
  });
  await shell.send(chat.id, prompt);
  const reply = transcript(chat).locator(".chat-message.assistant");
  const link = (name: string) => reply.getByRole("link", { name, exact: true });
  const target = () =>
    shell.page.getByRole("textbox", { name: "File contents" });
  const statusText = shell.page.locator("#status");
  await link("Open encoded note").focus();
  await expect(link("Open encoded note")).toBeFocused();
  await shell.page.keyboard.press("Enter");
  await expect(target()).toHaveValue(contents);
  await expect(target()).toBeFocused();
  await expect
    .poll(() =>
      target().evaluate((editor: HTMLTextAreaElement) => editor.selectionStart),
    )
    .toBe(contents.indexOf("\n") + 1);
  await shell.page.screenshot({
    path: info.outputPath("encoded-file-reference.png"),
  });

  await link("Open literal percent name").click();
  await expect(target()).toHaveValue("Literal percent file");
  for (const [name, reference] of [
    ["Malformed reference", malformed],
    ["Escaped separator", escapedBoundary],
    ["Escaped drive", escapedDrive],
  ]) {
    await link(name).click();
    await expect(statusText).toHaveText(`File not found: ${reference}`);
    await expect(target()).toHaveValue("Literal percent file");
  }
  expect(
    await shell.cli(
      "file",
      "resolve",
      "--workspace",
      workspace,
      "--path",
      encoded,
    ),
  ).toEqual({ candidates: [] });
  expect(
    await shell.cli(
      "file",
      "resolve",
      "--workspace",
      workspace,
      "--path",
      literal,
    ),
  ).toEqual({ candidates: [{ path: literal }] });

  const previewLink = "Open encoded reference from preview";
  const index = path.join(folder, "reference-index.md");
  await writeFile(
    index,
    `[${previewLink}](${encodeURIComponent(path.basename(file))}:2)`,
  );
  await shell.cli("file", "open", "--workspace", workspace, "--path", index);
  await shell.page
    .getByRole("button", { name: "Preview Markdown", exact: true })
    .click();
  await shell.page
    .getByRole("region", { name: "Markdown preview", exact: true })
    .locator("iframe")
    .contentFrame()
    .getByRole("link", { name: previewLink, exact: true })
    .click();
  await expect(target()).toHaveValue(contents);
});

test("Assistant visualization links open sandboxed HTML beside the chat", async ({}, info) => {
  await shell.startManagedCodex();
  const source = await shell.create("Original visualization workspace");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    source,
    "--path",
    shell.folders[1],
  );
  const chat = await shell.newChat(source, "codex");
  const file = path.join(shell.folders[0], "interactive card.html");
  const alias = path.join(shell.folders[0], "outside.html");
  const external = path.join(shell.temporary, "private fixture.html");
  const missing = path.join(shell.folders[0], "missing.html");
  await writeFile(
    file,
    '<h1>Invented visualization</h1><button id="update">Update tally</button><output id="tally">0</output><script>document.getElementById("update").onclick=()=>document.getElementById("tally").textContent="1"</script>',
  );
  await writeFile(external, "<h1>Outside the target workspace</h1>");
  await symlink(external, alias);
  const reference = (file: string, title?: string) =>
    `visualize${JSON.stringify({ path: file, title })}`;
  const marker = reference(file);
  const prompt = "[messenger-media-fixture] Show the invented visualization";
  await shell.configureManagedCodex({
    messengerMedia: {
      [prompt]: {
        text: [
          "I prepared an interactive tally.",
          marker,
          "The tally opens in a tab.",
          reference(alias, "linked tally"),
          reference(missing, "missing tally"),
          "\\" + marker,
          "```text\n" + marker + "\n```",
          "`" + marker + "`",
          "> " + marker,
          marker.slice(0, -1),
          "[Documentation](https://example.invalid/guide)",
        ].join("\n\n"),
        final: true,
      },
    },
  });
  await shell.send(chat.id, prompt);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const filesIcon = shell.page.getByRole("button", {
    name: "Toggle files",
    exact: true,
  });
  await filesIcon.click();
  await accentIcon(filesIcon, info, "chat-files");
  await filesIcon.click();
  const assistantReply = () =>
    transcript(chat).locator(".chat-message.assistant");
  const reply = assistantReply();
  await expect(reply).toContainText("The tally opens in a tab.");
  await reply.screenshot({ path: info.outputPath("visualization-reply.png") });
  await shell.page.screenshot({
    path: info.outputPath("visualization-reply-window.png"),
  });
  const openVisualization = () =>
    assistantReply().getByRole("button", {
      name: "Open visualization",
      exact: true,
    });
  await expect(reply.getByRole("button")).toHaveText([
    "Open visualization",
    "Open linked tally",
    "Open missing tally",
  ]);
  await expect(reply.locator("pre")).toHaveText(marker);
  await expect(reply.locator("p > code")).toHaveText(marker);
  await expect(reply.locator("blockquote")).toHaveText(marker);
  await expect(
    reply.getByRole("link", { name: "Documentation" }),
  ).toHaveAttribute("href", "https://example.invalid/guide");
  expect((await shell.cli<AppState>("state")).browsers).toHaveLength(0);
  await openVisualization().focus();
  await expect(openVisualization()).toBeFocused();
  await shell.page.keyboard.press("Enter");
  const error = shell.pane(chat.paneId).getByRole("alert");
  await expect(error).toHaveText(
    "Visualization HTML was not found in this workspace.",
  );
  expect((await shell.cli<AppState>("state")).browsers).toHaveLength(0);

  const destination = await shell.create("Visualization destination");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    destination,
    "--path",
    shell.folders[0],
  );
  await shell.cli(
    "conversation",
    "move",
    "--id",
    chat.id,
    "--workspace",
    destination,
    "--follow",
    "true",
  );
  for (const name of ["Open linked tally", "Open missing tally"]) {
    await reply.getByRole("button", { name, exact: true }).click();
    await expect(error).toHaveText(
      "Visualization HTML was not found in this workspace.",
    );
    expect((await shell.cli<AppState>("state")).browsers).toHaveLength(0);
  }
  await openVisualization().click();
  await expect(
    shell.page.getByRole("combobox", { name: "Address", exact: true }),
  ).toHaveValue(/interactive%20card\.html$/);
  const browserPage = () =>
    shell
      .app!.context()
      .pages()
      .find((page) => page.url().endsWith("/interactive%20card.html"));
  await expect.poll(() => !!browserPage()).toBe(true);
  const content = browserPage()!;
  await expect(
    content.getByRole("heading", { name: "Invented visualization" }),
  ).toBeVisible();
  await content.getByRole("button", { name: "Update tally" }).click();
  await expect(content.locator("#tally")).toHaveText("1");
  expect(
    await content.evaluate(() =>
      ["cod", "codPage", "require"].map(
        (name) => typeof Reflect.get(window, name),
      ),
    ),
  ).toEqual(["undefined", "undefined", "undefined"]);
  expect((await shell.cli<AppState>("state")).browsers[0].workspaceId).toBe(
    destination,
  );
  const browserPreferences = await shell.app!.evaluate(
    ({ webContents }, url) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL() === url)! as unknown as {
        getLastWebPreferences(): Electron.WebPreferences;
      };
      const preferences = contents.getLastWebPreferences();
      return {
        sandbox: preferences.sandbox,
        contextIsolation: preferences.contextIsolation,
        nodeIntegration: preferences.nodeIntegration,
        preload: preferences.preload ?? "",
      };
    },
    content.url(),
  );
  expect(browserPreferences).toEqual({
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    preload: "",
  });
  await expect(reply).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("visualization-browser-and-chat.png"),
  });

  await content.screenshot({
    path: info.outputPath("visualization-browser-content.png"),
  });

  await shell.stop();
  await shell.start();
  await expect(openVisualization()).toBeVisible();
  await expect(assistantReply()).toContainText("The tally opens in a tab.");
  await openVisualization().click();
  await expect(
    shell.page.getByRole("combobox", { name: "Address", exact: true }),
  ).toHaveValue(/interactive%20card\.html$/);
});

test("Codex retains large routine tool history without materializing transcript tools", async () => {
  await shell.configure({ codex: { reasoningOptions: true } });
  const workspace = await shell.create("Long tool history");
  const chat = await shell.newChat(workspace, "codex");
  await shell.stop();
  const saved = readWorkspaceState(shell.data);
  const importedId = "codex-fixture-large-import";
  saved.conversations.find((c) => c.id === chat.id)!.nativeId = importedId;
  writeWorkspaceState(shell.data, saved);
  await writeFile(
    path.join(shell.recording + ".sessions", importedId + ".json"),
    JSON.stringify([
      {
        id: "large-turn",
        status: "completed",
        items: Array.from({ length: 400 }, (_, index) => ({
          id: `large-tool-${index}`,
          type: "commandExecution",
          command: "echo invented",
          status: "completed",
          aggregatedOutput: "invented-output ".repeat(100),
        })),
      },
    ]),
  );
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect
    .poll(() =>
      shell.page.evaluate(
        async (id) =>
          (
            await window.cod.invoke<ConversationState>({
              op: "conversation.inspect",
              id,
            })
          ).tools.length,
        chat.id,
      ),
    )
    .toBe(400);
  const pane = shell.pane(chat.paneId);
  await expect(pane.locator(".tool-activity, .turn-activity")).toHaveCount(0);
  await transcript(chat).press("Home");
  await expect(pane.locator(".tool-activity, .turn-activity")).toHaveCount(0);
  const stored = await inspectQueuedChat(chat.id);
  expect(stored.tools).toHaveLength(400);
  expect(stored.tools[0].details).toMatchObject({
    command: "echo invented",
    aggregatedOutput: "invented-output ".repeat(100),
  });
});

test("Failed opening cannot leave stale composer handlers when a pane is reused", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Composer recovery");
  const paneId = (await shell.workspace(workspace)).activePaneId;
  await shell.configureManagedCodex({
    initializeDelayMs: 600,
    initializeError: true,
  });
  const failed = shell.raw(
    "conversation",
    "resume",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--native-id",
    "fixture-failed-resume",
    "--cwd",
    shell.folders[0],
  );
  await expect(
    shell
      .pane(paneId)
      .getByRole("status", { name: "Conversation status", exact: true }),
  ).toContainText("Starting");
  expect((await failed).code).not.toBe(0);
  await shell.configureManagedCodex();
  const chat = await shell.newChat(workspace, "codex");
  expect(chat.paneId).toBe(paneId);
  const composer = shell
    .pane(paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  const prompt = "A long invented draft with attachments. ".repeat(80);
  await composer.fill(prompt);
  await composer.evaluate((input) => {
    const data = new DataTransfer();
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
      ),
      (c) => c.charCodeAt(0),
    );
    data.items.add(new File([png], "invented.png", { type: "image/png" }));
    input.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true }),
    );
  });
  await expect
    .poll(async () => {
      const state = await shell.cli<AppState>("state");
      const draft = state.workspaces.find((w) => w.id === workspace)
        ?.chatDrafts?.[paneId];
      return { text: draft?.text, images: draft?.images?.length };
    })
    .toEqual({ text: prompt + "[Image 1]", images: 1 });
  const other = await shell.newChat(workspace, "codex");
  await shell.send(other.id, "Unrelated conversation");
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(composer).toHaveValue(prompt + "[Image 1]");
  await expect(shell.pane(paneId).locator(".composer-images img")).toHaveCount(
    1,
  );
  await shell.stop();
  await shell.start();
  await expect(
    shell.pane(paneId).getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue(prompt + "[Image 1]");
  await expect(shell.pane(paneId).locator(".composer-images img")).toHaveCount(
    1,
  );
  await shell
    .pane(paneId)
    .getByRole("textbox", { name: "Message", exact: true })
    .press(`${modifier}+Enter`);
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages.some(
        (m) => m.role === "user" && m.text === prompt + "[Image 1]",
      ),
    )
    .toBe(true);
});

for (const provider of interactiveProviders) {
  test(`Chat AC1 ${provider}: UI creates native conversation and streams assistant/tool activity`, async () => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`${provider} UI task`);
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const draftPane = shell.pane(
      (await shell.workspace(workspace)).activePaneId,
    );
    await draftPane
      .getByRole("button", { name: "Provider", exact: true })
      .click();
    await shell.page
      .getByRole("button", {
        name: provider === "codex" ? "Codex" : "Kimi",
        exact: true,
      })
      .click();
    const input = draftPane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await input.fill("unique-ui-turn");
    await input.press(`${modifier}+Enter`);
    await expect
      .poll(
        async () =>
          (await shell.cli<{ conversations: Chat[] }>("state")).conversations
            .length,
      )
      .toBe(1);
    const state = await shell.cli<{ conversations: Chat[] }>("state");
    expect(state.conversations).toHaveLength(1);
    const chat = state.conversations[0];
    expect(chat.provider).toBe(provider);
    await expect
      .poll(async () => (await shell.inspect(chat.id)).nativeId)
      .toMatch(new RegExp(`^${provider}-fixture-`));
    const pane = shell.pane(chat.paneId);
    await expect.poll(() => status(chat.id)).toBe("working");
    if (provider === "codex")
      await expectHiddenNativeReply(chat, "STREAM unique-ui-turn");
    else await expect(transcript(chat)).toContainText("STREAM unique-ui-turn");
    await expect.poll(() => status(chat.id)).toBe("ready");
    if (provider === "codex")
      await expectHiddenNativeReply(chat, "DONE unique-ui-turn");
    else await expect(transcript(chat)).toContainText("DONE unique-ui-turn");
    await expect(transcript(chat)).not.toContainText("FOREIGN_OUTPUT");
    expect((await shell.inspect(chat.id)).tools.length).toBeGreaterThan(0);
    if (provider === "kimi") {
      await expandActivity(pane);
      await pane.locator(".tool-activity").first().locator("summary").click();
      await expect(pane.getByText(/invented-tool/).first()).toBeVisible();
    } else await expect(pane.locator(".tool-activity")).toHaveCount(0);
  });
}

test("Chat AC2 routes background streams and permissions without stealing foreground focus", async () => {
  await shell.startManagedCodex();
  const firstWorkspace = await shell.create("Background Codex");
  const codex = await shell.newChat(firstWorkspace, "codex");
  const secondWorkspace = await shell.create("Foreground Codex");
  const foregroundChat = await shell.newChat(secondWorkspace, "codex");
  const foreground = await shell.workspace(secondWorkspace);
  const draft = shell
    .pane(foregroundChat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await draft.fill("Unsent composer draft");
  for (let index = 0; index < 5; index++) await draft.press("ArrowLeft");
  await draft.press("Shift+ArrowLeft");
  const draftSelection = await draft.evaluate((element) => ({
    start: (element as HTMLTextAreaElement).selectionStart,
    end: (element as HTMLTextAreaElement).selectionEnd,
  }));
  await Promise.all([
    shell.send(codex.id, "[approve] background-only"),
    shell.send(foregroundChat.id, "[approve] foreground-only"),
  ]);
  await expect.poll(() => status(codex.id)).toBe("waiting");
  await expect.poll(() => status(foregroundChat.id)).toBe("waiting");
  const first = await shell.inspect(codex.id),
    second = await shell.inspect(foregroundChat.id);
  expect(text(first)).toContain("background-only");
  expect(text(first)).not.toContain("foreground-only");
  expect(text(second)).toContain("foreground-only");
  expect(text(second)).not.toContain("background-only");
  expect(first.pendingPermissions).toHaveLength(1);
  expect(second.pendingPermissions).toHaveLength(1);
  await expect(draft).toHaveValue("Unsent composer draft");
  await expect(draft).toBeFocused();
  expect(
    await draft.evaluate((element) => ({
      start: (element as HTMLTextAreaElement).selectionStart,
      end: (element as HTMLTextAreaElement).selectionEnd,
    })),
  ).toEqual(draftSelection);
  expect((await shell.state()).activeWorkspaceId).toBe(secondWorkspace);
  expect((await shell.workspace(secondWorkspace)).activePaneId).toBe(
    foreground.activePaneId,
  );
  // Both sessions may use permission-1; conversation identity must disambiguate it.
  const permission = first.pendingPermissions[0];
  const deny = permission.options.find((option) => option.label === "Deny")!;
  await shell.cli(
    "conversation",
    "permission",
    "--id",
    codex.id,
    "--request-id",
    permission.id,
    "--option-id",
    deny.id,
  );
  await expect.poll(() => status(codex.id)).toBe("ready");
  expect((await shell.inspect(foregroundChat.id)).pendingPermissions).toEqual(
    second.pendingPermissions,
  );
  expect((await shell.state()).activeWorkspaceId).toBe(secondWorkspace);
  await expect(transcript(foregroundChat)).not.toContainText("background-only");
  await shell
    .pane(foregroundChat.paneId)
    .getByRole("button", { name: "Allow once", exact: true })
    .click();
  await expect.poll(() => status(foregroundChat.id)).toBe("ready");
  await expectHiddenNativeReply(
    foregroundChat,
    "ALLOWED [approve] foreground-only",
  );
  expect(text(await shell.inspect(codex.id))).toContain(
    "DENIED [approve] background-only",
  );
});

for (const provider of interactiveProviders) {
  test(`Chat AC3/AC5 ${provider}: keyboard approvals, interruption and crash recovery`, async () => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`${provider} controls`);
    const chat = await shell.newChat(workspace, provider);
    const pane = shell.pane(chat.paneId);
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await tabTo(shell.page, composer);
    await shell.page.keyboard.type("[approve] keyboard-permission");
    await shell.page.keyboard.press(`${modifier}+Enter`);
    await expect.poll(() => status(chat.id)).toBe("waiting");
    const waiting = await shell.inspect(chat.id);
    expect(waiting.pendingPermissions).toHaveLength(1);
    expect(text(waiting)).not.toContain("ALLOWED");
    const queued = await shell.cli<{ messageId: string }>(
      "conversation",
      "send",
      "--id",
      chat.id,
      "--text",
      "concurrent-turn",
    );
    expect(
      (
        (await shell.inspect(chat.id)) as Chat & {
          queuedMessages: Array<{ id: string; text: string }>;
        }
      ).queuedMessages,
    ).toContainEqual(
      expect.objectContaining({
        id: queued.messageId,
        text: "concurrent-turn",
      }),
    );
    await shell.cli(
      "conversation",
      "queue-remove",
      "--id",
      chat.id,
      "--message-id",
      queued.messageId,
    );
    expect(
      (
        await shell.raw(
          "conversation",
          "permission",
          "--id",
          chat.id,
          "--request-id",
          "unknown",
          "--option-id",
          "unknown",
        )
      ).code,
    ).not.toBe(0);
    expect((await shell.inspect(chat.id)).pendingPermissions).toEqual(
      waiting.pendingPermissions,
    );
    await tabTo(
      shell.page,
      pane.getByRole("button", { name: "Allow once", exact: true }),
    );
    await shell.page.keyboard.press("Enter");
    await expect.poll(() => status(chat.id)).toBe("ready");
    const approval = "ALLOWED [approve] keyboard-permission";
    if (provider === "codex") await expectHiddenNativeReply(chat, approval);
    else await expect(transcript(chat)).toContainText(approval);
    await shell.send(chat.id, "[hold] cancel-me");
    if (provider === "codex")
      await expectHiddenNativeReply(chat, "STREAM [hold] cancel-me");
    else
      await expect(transcript(chat)).toContainText("STREAM [hold] cancel-me");
    await tabTo(
      shell.page,
      pane.getByRole("button", { name: "Stop", exact: true }),
    );
    await shell.page.keyboard.press("Enter");
    await expect.poll(() => status(chat.id)).toBe("ready");
    await expect(
      pane.getByText(/cancelled|interrupted/i).first(),
    ).toBeVisible();
    await expect(transcript(chat)).not.toContainText("DONE [hold] cancel-me");
    await shell.send(chat.id, "[crash] invented-failure");
    await expect.poll(() => status(chat.id)).toBe("failed");
    const failure = pane.getByRole("status", {
      name: "Conversation status",
      exact: true,
    });
    await expect(failure).toBeVisible();
    await expect(failure).toContainText("Provider failed:");
    await shell.send(chat.id, "explicit-recovery");
    await expect.poll(() => status(chat.id)).toBe("ready");
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    if (provider === "codex")
      await expectHiddenNativeReply(chat, "DONE explicit-recovery");
    else await expect(transcript(chat)).toContainText("DONE explicit-recovery");
  });
}

test("Detached local chat finishes while Cod is closed and restores the same native session", async ({}, info) => {
  await shell.startManagedCodex();
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(760, 560),
    );
    await shell.page.keyboard.press(`${modifier}+,`);
    const settings = shell.page.getByRole("dialog", {
      name: "Settings",
      exact: true,
    });
    const search = settings.getByRole("searchbox", {
      name: "Search settings",
      exact: true,
    });
    await search.fill("Chat font");
    await expect(
      settings.getByText(/Applies when a local agent controller starts/),
    ).toBeHidden();
    await search.fill("detached");
    const detached = settings.getByRole("switch", {
      name: "Chat Run new sessions detached",
      exact: true,
    });
    await expect(detached).not.toBeChecked();
    await expect(detached).toHaveAccessibleDescription(/controller starts/);
    await detached.check();
    await detached.focus();
    await shell.page.screenshot({
      path: info.outputPath("detached-chat-settings.png"),
    });
    await shell.page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);
    await expect
      .poll(
        async () =>
          (
            await shell.cli<{ values: Record<string, unknown> }>(
              "settings",
              "get",
            )
          ).values["chat.detachedSessions"],
      )
      .toBe(true);
    await shell.configureManagedCodex({
      latencyChunks: 4,
      pauseLatencyAfter: 1,
    });
    const workspace = await shell.create("Detached run fixture");
    const chat = await shell.newChat(workspace, "codex");
    const prompt = "[latency-fixture] continue while Cod is closed";
    await shell.send(chat.id, prompt);
    await expectHiddenNativeReply(chat, /inventedstream-1/);
    expect(await textFromInspection(chat.id)).not.toMatch(/inventedstream-2/);
    await expect
      .poll(async () => {
        const saved = readWorkspaceState(shell.data);
        const pending = saved.conversations.find(
          (candidate) => candidate.id === chat.id,
        );
        return pending?.messages.some((message) =>
          message.text.includes("inventedstream-1"),
        );
      })
      .toBe(true);
    const prompts = await shell.prompts();
    await shell.quitWithChoice("Leave Running");

    await shell.configureManagedCodex({ latencyChunks: 4 });
    const nativeHistory = path.join(
      shell.recording + ".sessions",
      chat.nativeId + ".json",
    );
    await expect
      .poll(async () =>
        (await readFile(nativeHistory, "utf8")).includes(
          '"status":"completed"',
        ),
      )
      .toBe(true);

    await shell.start();
    const restored = await shell.inspect(chat.id);
    expect(restored.nativeId).toBe(chat.nativeId);
    expect(restored.status).toBe("ready");
    expect(text(restored).match(/inventedstream-[1-4]-/g)).toHaveLength(4);
    expect(await shell.prompts()).toEqual(prompts);
    await expectHiddenNativeReply(chat, /inventedstream-4/);
    await shell.send(chat.id, "continue after detached completion");
    await expectHiddenNativeReply(
      chat,
      "DONE continue after detached completion",
    );
  } finally {
    await owner.stop();
  }
});

for (const mode of ["retained", "stopped", "foreign receipt"] as const) {
  test(`Detached Codex claims the exact initial user item after ${mode}`, async ({}, info) => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    try {
      const workspace = await shell.create(
        "Invented detached receipt workspace",
      );
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const chat = await shell.newChat(workspace, "codex");
      const inspect = () =>
        shell.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        );
      const saved = () =>
        readWorkspaceState(shell.data).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const ready = () =>
        expect.poll(async () => (await inspect()).status).toBe("ready");
      const users = (value: ConversationState) =>
        value.messages.filter(({ role }) => role === "user");
      const sameText = "[latency-fixture] Invented identical message";
      const separated = "Invented separator";
      const nativeInput = (turnId: string) =>
        `codex/${chat.nativeId}/${turnId}/user-${turnId}`;
      await shell.configureManagedCodex({ latencyChunks: 2 });
      await shell.send(chat.id, sameText);
      await ready();
      await shell.send(chat.id, separated);
      await ready();
      await shell.configureManagedCodex({
        latencyChunks: 4,
        pauseLatencyAfter: 1,
        holdInitialReceipt: true,
      });
      await shell.send(chat.id, sameText);
      await expectHiddenNativeReply(chat, /inventedstream-1/);
      await expect.poll(async () => (await inspect()).status).toBe("working");
      await expect.poll(() => users(saved()).length).toBe(3);
      const original = users(saved());
      expect(original.map(({ text }) => text)).toEqual([
        sameText,
        separated,
        sameText,
      ]);
      expect(original.map(({ nativeMessageId }) => nativeMessageId)).toEqual([
        nativeInput("turn-1"),
        nativeInput("turn-2"),
        undefined,
      ]);
      const starts = await shell.prompts();
      expect(starts).toHaveLength(3);
      await shell.quitWithChoice("Leave Running");
      const checkpoint = saved().detachedOwner!;
      expect(
        owner.readInitialInput(chat.id, checkpoint.generation)?.nativeTurnId,
      ).toBe("turn-2");
      await shell.configureManagedCodex({
        latencyChunks: 4,
        pauseLatencyAfter: 2,
      });
      await expect
        .poll(
          () =>
            owner.readInitialInput(chat.id, checkpoint.generation)
              ?.nativeTurnId,
        )
        .toBe("turn-3");
      const receipt = owner.readInitialInput(chat.id, checkpoint.generation)!;
      expect(receipt).toMatchObject({
        conversationId: chat.id,
        inputId: original[2].id,
        turnId: original[2].turnId,
        nativeId: chat.nativeId,
        nativeItemId: "user-turn-3",
      });
      expect(receipt.sequence).toBeGreaterThan(checkpoint.sequence);
      const historyFile = path.join(
        shell.recording + ".sessions",
        chat.nativeId + ".json",
      );
      const nativeHistory = JSON.parse(
        await readFile(historyFile, "utf8"),
      ) as Array<{ id: string; items: Array<{ type: string; id: string }> }>;
      expect(
        nativeHistory.map(({ id, items }) => [
          id,
          items.find(({ type }) => type === "userMessage")?.id,
        ]),
      ).toEqual([
        ["turn-1", "user-turn-1"],
        ["turn-2", "user-turn-2"],
        ["turn-3", "user-turn-3"],
      ]);
      if (mode !== "retained") {
        await owner.stop();
        await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
        await expect(
          owner.reconnect(
            chat.id,
            "codex",
            chat.nativeId,
            checkpoint,
            () => undefined,
          ),
        ).rejects.toBeInstanceOf(LocalOwnerUnavailable);
      }
      if (mode === "foreign receipt")
        writeDetachedInputReceipt(shell.data, {
          ...receipt,
          nativeId: "invented-foreign-thread",
        });

      await shell.start();
      await expect
        .poll(async () => (await inspect()).status)
        .toBe(mode === "retained" ? "working" : "failed");
      expect(await shell.prompts()).toEqual(starts);
      const reopened = await inspect();
      expect(reopened.nativeId).toBe(chat.nativeId);
      expect(users(reopened).map(({ id }) => id)).toEqual(
        original.map(({ id }) => id),
      );
      expect(
        users(reopened).map(({ nativeMessageId }) => nativeMessageId),
      ).toEqual([
        nativeInput("turn-1"),
        nativeInput("turn-2"),
        mode === "foreign receipt" ? undefined : nativeInput("turn-3"),
      ]);
      if (mode === "retained") {
        expect(reopened.detachedOwner?.generation).toBe(checkpoint.generation);
        const replayed: unknown[] = [];
        const watcher = await owner.reconnect(
          chat.id,
          "codex",
          chat.nativeId,
          reopened.detachedOwner!,
          (event) => {
            if (event.type === "detached-initial-input")
              replayed.push(event.receipt);
          },
        );
        watcher.detach();
        expect(replayed).toEqual([]);
        await shell.configureManagedCodex({ latencyChunks: 4 });
        await ready();
      } else {
        expect(reopened.detachedOwner).toBeUndefined();
      }
      if (mode !== "foreign receipt")
        await expect
          .poll(
            () =>
              users(saved()).find(({ id }) => id === receipt.inputId)
                ?.nativeMessageId,
          )
          .toBe(nativeInput("turn-3"));
      await shell.configureManagedCodex({ latencyChunks: 2 });
      await shell.send(chat.id, "Invented explicit next submission");
      await ready();
      const finished = await inspect();
      expect(finished.nativeId).toBe(chat.nativeId);
      expect(await shell.prompts()).toHaveLength(starts.length + 1);
      const generation = finished.detachedOwner!.generation;
      const next = owner.readInitialInput(chat.id, generation)!;
      expect(next.nativeItemId).toBe("user-turn-4");
      if (mode !== "retained") {
        expect(generation).not.toBe(checkpoint.generation);
        await expect(
          owner.reconnect(
            chat.id,
            "codex",
            chat.nativeId,
            checkpoint,
            () => undefined,
          ),
        ).rejects.toBeInstanceOf(LocalOwnerUnavailable);
      } else expect(generation).toBe(checkpoint.generation);
      if (mode !== "foreign receipt")
        expect(
          users(finished).filter(({ text }) => text === sameText),
        ).toHaveLength(2);
      await writeFile(
        info.outputPath("initial-owner-receipt.json"),
        JSON.stringify({ mode, checkpoint, receipt, next }, null, 2),
      );
    } finally {
      await owner.stop();
    }
  });
}

for (const recovery of ["reachable", "unverified"] as const) {
  test(`Detached chat keeps its native owner when the event connection drops (${recovery})`, async () => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    const inspect = (id: string) =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", id);
    try {
      const main = shell.app!;
      await main.evaluate(() => {
        const net = process.getBuiltinModule("node:net")!;
        const write = net.Socket.prototype.write;
        net.Socket.prototype.write = function (
          chunk: string,
          ...rest: unknown[]
        ) {
          const probe = globalThis as typeof globalThis & {
            codWatch?: { destroy(): void };
            rejectCodWatch?: boolean;
            codWatches?: number;
            codReleases?: number;
          };
          if (
            typeof chunk === "string" &&
            chunk.startsWith('{"op":"workspace.watch"')
          ) {
            probe.codWatch = this;
            probe.codWatches = (probe.codWatches ?? 0) + 1;
            if (probe.rejectCodWatch) {
              this.destroy();
              return false;
            }
          }
          if (
            typeof chunk === "string" &&
            chunk.startsWith('{"op":"owner.release"')
          )
            probe.codReleases = (probe.codReleases ?? 0) + 1;
          return Reflect.apply(write, this, [chunk, ...rest]);
        };
      });

      const workspace = await shell.create("Detached reconnect fixture");
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      await shell.configureManagedCodex({
        latencyChunks: 4,
        pauseLatencyAfter: 1,
      });
      const chat = await shell.newChat(workspace, "codex");
      await shell.send(chat.id, "[latency-fixture] retained native turn");
      await expectHiddenNativeReply(chat, /inventedstream-1/);
      const original = await inspect(chat.id);
      const localTurn = original.turns?.at(-1)?.id;
      expect(localTurn).toBeDefined();
      async function readNativeTurn(conversation: ConversationState) {
        const reader = await owner.reconnect(
          chat.id,
          "codex",
          chat.nativeId,
          conversation.detachedOwner!,
          () => {},
        );
        try {
          return reader.activeTurnIdentity();
        } finally {
          reader.detach();
        }
      }
      const originalNativeTurn = await readNativeTurn(original);
      expect(originalNativeTurn).toBeDefined();
      const starts = await shell.prompts();
      const draftText = "Invented draft across reconnect";
      const composer = shell.pane(chat.paneId).getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      await composer.fill(draftText);
      await expect
        .poll(() =>
          readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
        )
        .toContain(draftText);

      await main.evaluate((_electron, rejectCodWatch) => {
        const probe = globalThis as typeof globalThis & {
          codWatch?: { destroy(): void };
          rejectCodWatch?: boolean;
        };
        if (!probe.codWatch) throw new Error("Fixture watch did not connect");
        probe.rejectCodWatch = rejectCodWatch;
        probe.codWatch.destroy();
      }, recovery === "unverified");
      await expect
        .poll(() => main.evaluate(() => (globalThis as any).codWatches))
        .toBe(2);

      if (recovery === "unverified") {
        await expect.poll(() => status(chat.id)).toBe("failed");
        const attempt = await shell.raw(
          "conversation",
          "option",
          "--id",
          chat.id,
          "--option",
          "reasoning",
          "--value",
          "high",
        );
        expect(attempt.code).not.toBe(0);
        expect(attempt.stderr).toContain(
          "Could not reconnect to the detached chat owner",
        );
        expect(await readNativeTurn(original)).toBe(originalNativeTurn);
        await expect(composer).toHaveValue(draftText);
        expect(await shell.prompts()).toEqual(starts);
        expect(
          await main.evaluate(() => (globalThis as any).codReleases ?? 0),
        ).toBe(0);
        await shell.quitWithChoice("Stop");
        await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
        return;
      }

      // Complete the first watch handshake before dropping the replacement.
      const inspectNativeStatus = () =>
        shell.cli(
          "conversation",
          "native-inspect",
          "--id",
          chat.id,
          "--section",
          "status",
        );
      await inspectNativeStatus();
      await main.evaluate(() => {
        const probe = globalThis as typeof globalThis & {
          codWatch?: { destroy(): void };
        };
        if (!probe.codWatch) throw new Error("Fixture watch did not reconnect");
        probe.codWatch.destroy();
      });
      await expect
        .poll(() => main.evaluate(() => (globalThis as any).codWatches))
        .toBe(3);
      await inspectNativeStatus();
      const restored = await inspect(chat.id);
      expect(restored.status).toBe("working");
      expect(restored.turns?.at(-1)?.id).toBe(localTurn);
      expect(await readNativeTurn(restored)).toBe(originalNativeTurn);
      expect(restored.detachedOwner?.generation).toBe(
        original.detachedOwner?.generation,
      );
      expect(await shell.prompts()).toEqual(starts);
      await shell.configureManagedCodex({ latencyChunks: 4 });
      await expectHiddenNativeReply(chat, /inventedstream-4/);
      await expect.poll(() => status(chat.id)).toBe("ready");
      expect((await inspect(chat.id)).turns?.at(-1)?.id).toBe(localTurn);
      await expect(composer).toHaveValue(draftText);
      await composer.press("Enter");
      await expectHiddenNativeReply(chat, `DONE ${draftText}`);
      const finished = await inspect(chat.id);
      expect(finished.nativeId).toBe(original.nativeId);
      expect(finished.detachedOwner?.generation).toBe(
        original.detachedOwner?.generation,
      );
      expect(finished.turns?.at(-2)?.id).toBe(localTurn);
      const prompts = await shell.prompts();
      expect(prompts).toHaveLength(starts.length + 1);
      expect(prompts.every((record) => record.pid === starts[0].pid)).toBe(
        true,
      );
      expect(
        (await shell.records()).filter(
          (record) => record.message?.method === "thread/resume",
        ),
      ).toEqual([]);
      expect(
        await main.evaluate(() => (globalThis as any).codReleases ?? 0),
      ).toBe(0);
    } finally {
      await owner.stop();
    }
  });
}

test("Detached chat can explicitly resume after its owner stops in the same desktop", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Ended owner recovery fixture");
  await shell.cli(
    "settings",
    "update",
    "--values",
    '{"chat.detachedSessions":true}',
  );
  const chat = await shell.newChat(workspace, "codex");
  try {
    await shell.send(chat.id, "Invented turn before the owner stops");
    await expect.poll(() => status(chat.id)).toBe("ready");
    await expectHiddenNativeReply(
      chat,
      "DONE Invented turn before the owner stops",
    );
    await new LocalProviderOwner(shell.data).stop();
    await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
    await expect.poll(() => status(chat.id)).toBe("failed");
    const composer = shell.pane(chat.paneId).getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill("Invented retry after known owner stop");
    await composer.press("Enter");
    await expectHiddenNativeReply(
      chat,
      "DONE Invented retry after known owner stop",
    );
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    expect(await shell.prompts()).toHaveLength(2);
  } finally {
    await new LocalProviderOwner(shell.data).stop();
  }
});

for (const output of ["streaming", "quiet"] as const) {
  test(`Detached recovery keeps the live owner with a failed checkpoint and ${output} turn`, async () => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    const inspect = (id: string) =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", id);
    try {
      const workspace = await shell.create("Detached recovery fixture");
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      await shell.configureManagedCodex({
        latencyChunks: 4,
        pauseLatencyAfter: output === "quiet" ? 0 : 1,
      });
      const chat = await shell.newChat(workspace, "codex");
      await shell.send(chat.id, "[latency-fixture] active across restart");
      if (output === "quiet") {
        await expect.poll(() => status(chat.id)).toBe("working");
        await expect.poll(async () => (await shell.prompts()).length).toBe(1);
      } else {
        await expectHiddenNativeReply(chat, /inventedstream-1/);
      }
      const draft = () =>
        shell.pane(chat.paneId).getByRole("textbox", {
          name: "Message",
          exact: true,
        });
      await draft().fill("Invented retry draft");
      const original = await inspect(chat.id);
      const starts = await shell.prompts();
      await shell.quitWithChoice("Leave Running");

      const saved = readWorkspaceState(shell.data);
      const savedChat = saved.conversations.find(
        (item) => item.id === chat.id,
      )!;
      if (output === "quiet") {
        const cursor = savedChat.detachedOwner!;
        const probe = await owner.reconnect(
          chat.id,
          "codex",
          chat.nativeId,
          cursor,
          () => undefined,
        );
        const nativeTurn = probe.activeTurnIdentity();
        probe.detach();
        expect(nativeTurn).toBeDefined();
        // Replay the working event from before the provider acknowledged the turn.
        cursor.sequence--;
      }
      savedChat.status = "failed";
      savedChat.error = "Invented session already has an active writer";
      const interrupted = savedChat.turns!.at(-1)!;
      interrupted.outcome = "failed";
      interrupted.finishedAt = new Date().toISOString();
      writeWorkspaceState(shell.data, saved);

      await shell.start();
      const restored = await inspect(chat.id);
      expect(restored.status).toBe("working");
      expect(restored.error).toBeUndefined();
      const activeTurn = restored.turns?.at(-1);
      expect(activeTurn).toMatchObject({
        id: interrupted.id,
        acceptedInputId: interrupted.acceptedInputId,
        messengerOutput: true,
      });
      expect(activeTurn?.finishedAt).toBeUndefined();
      expect(activeTurn?.outcome).toBeUndefined();
      expect(restored.nativeId).toBe(original.nativeId);
      expect(restored.detachedOwner?.generation).toBe(
        original.detachedOwner?.generation,
      );
      await expect(draft()).toHaveValue("Invented retry draft");
      const inspection = await shell.cli<{ nativeId: string }>(
        "conversation",
        "native-inspect",
        "--id",
        chat.id,
        "--section",
        "status",
      );
      expect(inspection.nativeId).toBe(original.nativeId);
      expect(await shell.prompts()).toEqual(starts);

      const final =
        "The previously quiet Codex turn finished through Cod messaging.";
      await shell.configureManagedCodex({
        latencyChunks: 4,
        latencyMessengerFinal: final,
      });
      await expectHiddenNativeReply(chat, /inventedstream-4/);
      await expect(transcript(chat)).toContainText(final);
      await expect.poll(() => status(chat.id)).toBe("ready");
      const recoveredTurn = (await inspect(chat.id)).turns?.at(-1);
      expect(recoveredTurn).toMatchObject({
        id: interrupted.id,
        outcome: "completed",
        messengerCompletion: {
          inputId: interrupted.acceptedInputId,
          state: "covered",
        },
      });
      expect(
        text(await shell.inspect(chat.id)).match(/inventedstream-[1-4]-/g),
      ).toHaveLength(4);
      await expect(draft()).toHaveValue("Invented retry draft");
      await draft().press("Enter");
      await expectHiddenNativeReply(chat, "DONE Invented retry draft");
      const records = await shell.records();
      expect(
        records.filter((record) => record.message?.method === "thread/resume"),
      ).toEqual([]);
      const prompts = await shell.prompts();
      expect(prompts).toHaveLength(starts.length + 1);
      expect(prompts.every((record) => record.pid === starts[0].pid)).toBe(
        true,
      );
      const finished = await inspect(chat.id);
      expect(finished.detachedOwner?.generation).toBe(
        original.detachedOwner?.generation,
      );
    } finally {
      await owner.stop();
    }
  });
}

test("Detached owner upgrade retains a running turn and opens saved chats on the current build", async () => {
  await shell.startManagedCodex();
  const owner = new LocalProviderOwner(shell.data);
  const currentRoot = shell.root;
  const earlierRoot = path.join(shell.temporary, "other-cod-build");
  const historyDirectory = shell.recording + ".sessions";
  const savedId = "codex-fixture-detached-upgrade";
  const earlierSourceHash = createHash("sha256")
    .update("invented earlier owner build")
    .digest("hex");
  try {
    await shell.stop();
    await mkdir(earlierRoot);
    await cp(path.join(currentRoot, "dist"), path.join(earlierRoot, "dist"), {
      recursive: true,
    });
    await cp(
      path.join(currentRoot, "plugins"),
      path.join(earlierRoot, "plugins"),
      { recursive: true },
    );
    await symlink(
      path.join(currentRoot, "node_modules"),
      path.join(earlierRoot, "node_modules"),
      "dir",
    );
    const metadataPath = path.join(earlierRoot, "dist/build-info.json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    metadata.build.sourceHash = earlierSourceHash;
    await writeFile(metadataPath, JSON.stringify(metadata));
    shell.root = earlierRoot;
    await shell.start();
    const workspace = await shell.create("Detached update fixture");
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );

    await expect(shell.newChat(workspace, "codex")).rejects.toThrow(
      "Reopen Cod to use the updated detached chat owner",
    );
    expect(await localOwnerSockets(shell.data)).toEqual([]);
    await build({
      entryPoints: [path.join(currentRoot, "src/provider-owner.ts")],
      bundle: true,
      target: "node20",
      platform: "node",
      format: "cjs",
      define: {
        __COD_OWNER_BUILD__: JSON.stringify(earlierSourceHash.slice(0, 24)),
      },
      outfile: path.join(earlierRoot, "dist/provider-owner.cjs"),
    });
    await shell.configureManagedCodex({
      latencyChunks: 4,
      pauseLatencyAfter: 1,
    });
    const running = await shell.newChat(workspace, "codex");
    await shell.send(running.id, "[latency-fixture] work through update");
    await expectHiddenNativeReply(running, /inventedstream-1/);
    const draft = () =>
      shell.pane(running.paneId).getByRole("textbox", {
        name: "Message",
        exact: true,
      });
    await draft().fill("Unsent text across builds");
    const original = await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      running.id,
    );
    const originalOwner = await localOwnerSockets(shell.data);
    expect(originalOwner).toHaveLength(1);
    const originalCursor = original.detachedOwner!;
    expect(originalCursor.build).toBe(earlierSourceHash.slice(0, 24));
    await expect(
      owner.reconnect(
        running.id,
        "codex",
        running.nativeId,
        { ...originalCursor, generation: "expired-fixture-owner" },
        () => undefined,
      ),
    ).rejects.toBeInstanceOf(LocalOwnerUnavailable);
    const starts = await shell.prompts();
    await shell.quitWithChoice("Leave Running");

    shell.root = currentRoot;
    await shell.start();
    expect(await status(running.id)).toBe("working");
    await expect(draft()).toHaveValue("Unsent text across builds");
    const resume = (nativeId: string) =>
      shell.cli<Chat>(
        "conversation",
        "resume",
        "--workspace",
        workspace,
        "--provider",
        "codex",
        "--cwd",
        shell.folders[0],
        "--native-id",
        nativeId,
      );
    expect((await resume(running.nativeId)).id).toBe(running.id);
    expect(await localOwnerSockets(shell.data)).toEqual(originalOwner);
    await mkdir(historyDirectory, { recursive: true });
    await writeFile(
      path.join(historyDirectory, savedId + ".json"),
      JSON.stringify([
        {
          id: "invented-saved-turn",
          status: "completed",
          items: [
            {
              id: "invented-saved-answer",
              type: "agentMessage",
              text: "Invented saved answer",
            },
          ],
        },
      ]),
    );
    const saved = await resume(savedId);
    expect(saved.nativeId).toBe(savedId);
    await expect(transcript(saved)).toContainText("Invented saved answer");
    expect(await localOwnerSockets(shell.data)).toHaveLength(2);
    expect(await status(running.id)).toBe("working");
    const restored = await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      running.id,
    );
    expect(restored.detachedOwner?.generation).toBe(
      original.detachedOwner?.generation,
    );
    expect(restored.turns?.at(-1)?.id).toBe(original.turns?.at(-1)?.id);
    expect(await shell.prompts()).toEqual(starts);
    expect(
      (await shell.records())
        .filter((record) => record.message?.method === "thread/resume")
        .map((record) => record.message?.params?.threadId),
    ).toEqual([savedId]);

    await shell.configureManagedCodex({ latencyChunks: 4 });
    await expect.poll(() => status(running.id)).toBe("ready");
    await shell.cli("conversation", "show", "--id", running.id);
    await expectHiddenNativeReply(running, /inventedstream-4/);
    await expect(draft()).toHaveValue("Unsent text across builds");
    await shell.cli("conversation", "remove", "--id", running.id);
    await expect.poll(() => localOwnerSockets(shell.data)).toHaveLength(1);
    expect(await localOwnerSockets(shell.data)).not.toEqual(originalOwner);
    await shell.send(saved.id, "[hold] stop the current build");
    await expectHiddenNativeReply(
      saved,
      "STREAM [hold] stop the current build",
    );
    await shell.quitWithChoice("Stop");
    await expect.poll(() => localOwnerSockets(shell.data)).toEqual([]);
  } finally {
    shell.root = currentRoot;
    await owner.stop();
  }
});

const nameQuitChat = (id: string, name: string) =>
  shell.cli("conversation", "rename", "--id", id, "--name", name);

async function captureAndCancelQuit(screenshot: string, closeWindow = false) {
  const app = shell.app!;
  const native = process.platform === "linux";
  await app.evaluate(
    ({ app, BrowserWindow }, { native, closeWindow }) => {
      (globalThis as any).quitDialog = undefined;
      (globalThis as any).quitChoice = "Cancel";
      (globalThis as any).showNativeQuit = native;
      if (closeWindow) BrowserWindow.getAllWindows()[0].close();
      else app.quit();
    },
    { native, closeWindow },
  );
  const quitDialog = () => app.evaluate(() => (globalThis as any).quitDialog);
  await expect.poll(quitDialog).toBeDefined();
  if (native) {
    const execute = promisify(execFile);
    let nativeWindow = "";
    try {
      await expect
        .poll(async () => {
          nativeWindow = (
            await execute("xdotool", [
              "search",
              "--onlyvisible",
              "--name",
              "Quit Cod",
            ]).catch(() => ({ stdout: "" }))
          ).stdout
            .trim()
            .split("\n")
            .at(-1)!;
          return nativeWindow;
        })
        .not.toBe("");
      const image = await app.evaluate(async ({ desktopCapturer }) => {
        const sources = await desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: 1280, height: 1024 },
        });
        return sources[0]?.thumbnail.toPNG().toString("base64");
      });
      if (image) await writeFile(screenshot, Buffer.from(image, "base64"));
    } finally {
      await execute(
        "xdotool",
        nativeWindow
          ? ["key", "--window", nativeWindow, "Escape"]
          : ["key", "Escape"],
      ).catch(() => undefined);
      await app.evaluate(() => {
        (globalThis as any).showNativeQuit = false;
      });
    }
  }
  return quitDialog();
}

test("Quit dialog names active local chats across workspaces and bounds the list", async ({}, info) => {
  await shell.startManagedCodex();
  const research = await shell.create("Research");
  const operations = await shell.create("Operations");
  await shell.newChat(research, "codex");
  const chats: Array<{ id: string; nativeId: string }> = [];
  for (const index of [1, 2, 3, 4, 5, 6]) {
    const chat = await shell.newChat(
      index % 2 ? research : operations,
      "codex",
    );
    if (index === 1) await nameQuitChat(chat.id, "Draft\nsummary");
    if (index === 3)
      await nameQuitChat(chat.id, "Long session " + "x".repeat(60));
    await shell.send(chat.id, `[hold] Session ${index}`);
    chats.push(chat);
  }
  await expect
    .poll(() => Promise.all(chats.map((chat) => status(chat.id))))
    .toEqual(Array(6).fill("working"));

  expect(
    await captureAndCancelQuit(info.outputPath("local-chats-quit.png"), true),
  ).toEqual({
    buttons: ["Stop", "Cancel"],
    defaultButton: "Cancel",
    message: "6 local agents are active",
    detail: [
      "• Research — Draft summary",
      "• Operations — [hold] Session 2",
      "• Research — Long session " + "x".repeat(28) + "…",
      "• Operations — [hold] Session 4",
      "• Research — [hold] Session 5",
      "… and 1 more",
    ].join("\n"),
  });
  await expect
    .poll(() => Promise.all(chats.map((chat) => status(chat.id))))
    .toEqual(Array(6).fill("working"));
  await shell.quitWithChoice("Stop");
  await shell.start();
  for (const chat of chats) {
    const restored = await shell.inspect(chat.id);
    expect(restored.nativeId).toBe(chat.nativeId);
    expect(restored.status).toBe("failed");
  }
});

test("Detached local chat keeps an approval through restart, with Cancel and Stop at Quit", async ({}, info) => {
  await shell.startManagedCodex();
  const owner = new LocalProviderOwner(shell.data);
  try {
    const workspace = await shell.create("Detached approval fixture");
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const chat = await shell.newChat(workspace, "codex");
    await shell.send(chat.id, "[approve] retained approval");
    await expect.poll(() => status(chat.id)).toBe("waiting");
    const original = (await shell.inspect(chat.id)).pendingPermissions[0];
    await nameQuitChat(chat.id, "Approve release draft");
    expect(
      await captureAndCancelQuit(info.outputPath("detached-chat-quit.png")),
    ).toEqual({
      buttons: ["Leave Running", "Stop", "Cancel"],
      defaultButton: "Cancel",
      message: "One local agent is active",
      detail: "• Detached approval fixture — Approve release draft",
    });
    await expect.poll(() => status(chat.id)).toBe("waiting");
    await shell.quitWithChoice("Leave Running");

    await shell.start();
    expect((await shell.inspect(chat.id)).pendingPermissions[0]).toEqual(
      original,
    );
    const allow = shell
      .pane(chat.paneId)
      .getByRole("button", { name: "Allow once", exact: true });
    await allow.click();
    await expect.poll(() => status(chat.id)).toBe("ready");
    await expectHiddenNativeReply(chat, "ALLOWED [approve] retained approval");
    await shell.send(chat.id, "[hold] stop detached work");
    await expectHiddenNativeReply(chat, "STREAM [hold] stop detached work");
    await shell.quitWithChoice("Stop");

    await shell.start();
    const stopped = await shell.inspect(chat.id);
    expect(stopped.nativeId).toBe(chat.nativeId);
    expect(stopped.status).toBe("failed");
    expect(text(stopped)).not.toContain("DONE [hold] stop detached work");
  } finally {
    await owner.stop();
  }
});

for (const provider of interactiveProviders) {
  test(`Chat AC4 ${provider}: restart preserves native identity without replaying inference`, async () => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`${provider} restart`);
    const chat = await shell.newChat(workspace, provider);
    await shell.send(chat.id, "finished-before-restart");
    await expect.poll(() => status(chat.id)).toBe("ready");
    await shell.send(chat.id, "[hold] interrupted-by-shutdown");
    const interrupted = "STREAM [hold] interrupted-by-shutdown";
    if (provider === "codex") await expectHiddenNativeReply(chat, interrupted);
    else await expect(transcript(chat)).toContainText(interrupted);
    const promptsBefore = await shell.prompts();
    expect(promptsBefore).toHaveLength(2);
    await shell.stop();
    await shell.start();
    const restored = await shell.inspect(chat.id);
    expect(restored.nativeId).toBe(chat.nativeId);
    expect(restored.status).toBe("failed");
    expect(text(restored)).toContain("DONE finished-before-restart");
    expect(text(restored)).not.toContain("DONE [hold] interrupted-by-shutdown");
    await expect(
      shell
        .pane(chat.paneId)
        .getByText(/interrupted|restart|stopped|shutdown/i)
        .first(),
    ).toBeVisible();
    // Check both initial startup and a bounded idle interval for unintended provider prompts.
    expect(await shell.prompts()).toEqual(promptsBefore);
    await shell.page.waitForTimeout(500);
    expect(await shell.prompts()).toEqual(promptsBefore);
    await shell.send(chat.id, "after-explicit-resume");
    await expect.poll(() => status(chat.id)).toBe("ready");
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    if (provider === "codex")
      await expectHiddenNativeReply(chat, "DONE after-explicit-resume");
    else
      await expect(transcript(chat)).toContainText(
        "DONE after-explicit-resume",
      );
    const records = await shell.records();
    const resume = records.find(
      (record) =>
        record.message?.method ===
        (provider === "codex" ? "thread/resume" : "session/load"),
    );
    expect(
      resume?.message?.params?.[
        provider === "codex" ? "threadId" : "sessionId"
      ],
    ).toBe(chat.nativeId);
    const promptsAfterResume = await shell.prompts();
    const bindingsBeforeRefocus = records.filter(
      (record) =>
        record.message?.method ===
        (provider === "codex" ? "thread/resume" : "session/load"),
    ).length;
    const refocused = await shell.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "resume",
      "--workspace",
      workspace,
      "--provider",
      provider,
      "--cwd",
      shell.folders[0],
      "--native-id",
      chat.nativeId,
    );
    expect(refocused).toEqual({
      id: chat.id,
      paneId: chat.paneId,
      nativeId: chat.nativeId,
    });
    expect((await shell.cli<AppState>("state")).conversations).toHaveLength(1);
    expect(
      (await shell.records()).filter(
        (record) =>
          record.message?.method ===
          (provider === "codex" ? "thread/resume" : "session/load"),
      ),
    ).toHaveLength(bindingsBeforeRefocus);
    expect(await shell.prompts()).toEqual(promptsAfterResume);
  });
}

test("Chat AC5 denies untrusted web-content chat invocation without starting a provider", async () => {
  await shell.configure({ codex: { options: true } });
  await shell.stop();
  await shell.start();
  const workspace = (await shell.state()).activeWorkspaceId!;
  // Complete the trusted composer's own metadata read before measuring the
  // effects of the untrusted invocation.
  await expect(
    shell.page.getByRole("button", { name: "Model", exact: true }),
  ).toHaveText("Fixture model");
  const before = await shell.cli("state");
  const records = await shell.records();
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end("<!doctype html><title>Invented untrusted page</title>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture server missing address");
  try {
    const denied = await shell.app!.evaluate(
      async ({ BrowserWindow }, { url, preload, workspace, cwd }) => {
        const attacker = new BrowserWindow({
          show: false,
          webPreferences: {
            preload,
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
          },
        });
        try {
          await attacker.loadURL(url);
          return await attacker.webContents.executeJavaScript(
            `(async()=>{if(!window.cod?.invoke)return true;try{await window.cod.invoke(${JSON.stringify({ op: "conversation.create", workspace, provider: "codex", cwd })});return false;}catch{return true;}})()`,
          );
        } finally {
          attacker.destroy();
        }
      },
      {
        url: `http://127.0.0.1:${address.port}`,
        preload: path.join(shell.root, "dist/preload.cjs"),
        workspace,
        cwd: shell.folders[0],
      },
    );
    expect(denied).toBe(true);
    expect(await shell.cli("state")).toEqual(before);
    expect(await shell.records()).toEqual(records);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

for (const provider of ["codex", "kimi"] as Provider[]) {
  test(`Chat native history ${provider}: attach external session with user/assistant/tool history and no new inference`, async () => {
    const factory =
      provider === "codex" ? createCodexAdapter : createKimiAdapter;
    const adapter = factory({
      cwd: shell.folders[0],
      executable: process.execPath,
      args: JSON.parse(shell.environment[`COD_${provider.toUpperCase()}_ARGS`]),
      env: shell.environment,
    });
    let nativeId: string;
    const prompt = "external repeated history question";
    try {
      nativeId = (await adapter.create()).nativeId;
      await adapter.send(prompt);
      await adapter.send(prompt);
    } finally {
      await adapter.dispose();
    }
    const sentBefore = await shell.prompts();
    expect(sentBefore).toHaveLength(2);
    const workspace = await shell.create(`External ${provider} native history`);
    const attached = await shell.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "resume",
      "--workspace",
      workspace,
      "--provider",
      provider,
      "--cwd",
      shell.folders[0],
      "--native-id",
      nativeId!,
    );
    expect(attached.nativeId).toBe(nativeId!);
    const restored = await shell.inspect(attached.id);
    expect(restored.status).toBe("ready");
    expect(
      restored.messages.filter(
        (message) => message.role === "user" && message.text === prompt,
      ),
    ).toHaveLength(2);
    const assistant = restored.messages
      .filter((message) => message.role === "assistant")
      .map((message) => message.text)
      .join("\n");
    expect(assistant.split(`DONE ${prompt}`).length - 1).toBe(2);
    expect(restored.tools.length).toBeGreaterThanOrEqual(2);
    await expect(transcript(attached)).toContainText(prompt);
    await expect(transcript(attached)).toContainText(`DONE ${prompt}`);
    const attachedPane = shell.pane(attached.paneId);
    if (provider === "kimi") {
      await expandActivity(attachedPane);
      await attachedPane
        .locator(".tool-activity")
        .first()
        .locator("summary")
        .click();
      await expect(
        attachedPane.getByText(/invented-tool/).first(),
      ).toBeVisible();
    } else await expect(attachedPane.locator(".tool-activity")).toHaveCount(0);
    expect(await shell.prompts()).toEqual(sentBefore);
  });
}

test("Chat failure isolation: slow failed create/resume retains another conversation's stream, tools and approval", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Failure isolation");
  const survivor = await shell.newChat(workspace, "codex");
  await shell.configureManagedCodex(
    {},
    {
      kimi: { initializeDelayMs: 1000, initializeError: true },
    },
  );
  for (const action of ["create", "resume"]) {
    const prompt = `[approve] survivor-during-${action}`;
    await shell.send(survivor.id, prompt);
    const failure = shell.raw(
      "conversation",
      action,
      "--workspace",
      workspace,
      "--provider",
      "kimi",
      "--cwd",
      shell.folders[0],
      ...(action === "resume"
        ? ["--native-id", "kimi-fixture-known-failure"]
        : []),
    );
    await expectHiddenNativeReply(survivor, `STREAM ${prompt}`);
    await expect(
      shell
        .pane(survivor.paneId)
        .getByRole("button", { name: "Allow once", exact: true }),
    ).toBeVisible();
    expect((await failure).code).not.toBe(0);
    const kept = await shell.inspect(survivor.id);
    expect(kept.status).toBe("waiting");
    expect(text(kept)).toContain(`STREAM ${prompt}`);
    expect(kept.tools.length).toBeGreaterThan(0);
    expect(kept.pendingPermissions).toHaveLength(1);
    const permission = kept.pendingPermissions[0];
    await shell.cli(
      "conversation",
      "permission",
      "--id",
      survivor.id,
      "--request-id",
      permission.id,
      "--option-id",
      permission.options.find((option) => option.label === "Deny")!.id,
    );
    await expect.poll(() => status(survivor.id)).toBe("ready");
    await expectHiddenNativeReply(survivor, `DENIED ${prompt}`);
  }
});

test("Chat close race: workspace removal cancels a pending resumed controller before inference", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Pending controller close");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "before-close-race");
  await expect.poll(() => status(chat.id)).toBe("ready");
  // Keep target background so UI model discovery cannot preinitialize it.
  await shell.create("Unrelated foreground draft");
  await shell.stop();
  // Exercise the real asynchronous executable lookup, before controllers.set.
  // Every PATH candidate is invented; the final executable is our Node fixture.
  const bin = path.join(shell.temporary, "fixture-bin");
  await mkdir(bin);
  await symlink(process.execPath, path.join(bin, "codex"));
  delete shell.environment.COD_CODEX_EXECUTABLE;
  shell.environment.PATH = [
    ...Array.from({ length: 1024 }, (_, index) =>
      path.join(shell.temporary, `absent-${index}`),
    ),
    bin,
  ].join(path.delimiter);
  await shell.start();
  const baseline = (await shell.records()).length;
  const connect = async () => {
    const socket = createConnection(shell.socket);
    socket.setEncoding("utf8");
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const response = new Promise<{
      ok: boolean;
      result?: unknown;
      error?: string;
    }>((resolve, reject) => {
      let data = "";
      socket.on("error", reject);
      socket.setTimeout(10000, () =>
        socket.destroy(new Error("Socket request timeout")),
      );
      socket.on("data", (chunk) => {
        data += chunk;
        if (data.includes("\n")) {
          try {
            resolve(JSON.parse(data));
          } catch (error) {
            reject(error);
          } finally {
            socket.destroy();
          }
        }
      });
    });
    return { socket, response };
  };
  const send = await connect(),
    close = await connect();
  try {
    send.socket.write(
      JSON.stringify({
        op: "conversation.send",
        id: chat.id,
        text: "must-not-run-after-close",
      }) + "\n",
    );
    await new Promise((resolve) => setTimeout(resolve, 1));
    close.socket.write(
      JSON.stringify({ op: "workspace.close", id: workspace, force: true }) +
        "\n",
    );
    const [, closed] = await Promise.all([send.response, close.response]);
    expect(closed.ok).toBe(true);
    const state = await shell.cli<{ conversations: Chat[] }>("state");
    expect(state.conversations.some((item) => item.id === chat.id)).toBe(false);
    await shell.page.waitForTimeout(300);
    const subsequent = (await shell.records()).slice(baseline);
    expect(
      subsequent.filter((record) => record.message?.method === "turn/start"),
    ).toHaveLength(0);
    for (const record of subsequent.filter(
      (record) => record.event === "started",
    )) {
      let alive = true;
      try {
        process.kill(record.pid!, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
        else throw error;
      }
      expect(
        alive,
        "Closed conversation left an owned controller running",
      ).toBe(false);
    }
  } finally {
    send.socket.destroy();
    close.socket.destroy();
    for (const record of (await shell.records())
      .slice(baseline)
      .filter((record) => record.event === "started")) {
      try {
        process.kill(record.pid!, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
  }
});

test("Chat Codex partial history avoids duplicate/reordered cached items and preserves live tool boundaries", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Partial history fixture");
  const chat = await shell.newChat(workspace, "codex");
  const original = "original-native-items";
  await shell.send(chat.id, original);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const live = await shell.inspect(chat.id);
  expect(
    live.messages.filter((message) => message.role === "assistant"),
  ).toHaveLength(2);
  const ordered = await shell.cli<ConversationState>(
    "conversation",
    "inspect",
    "--id",
    chat.id,
  );
  expect(
    ordered.messages.find((m) => m.text.includes(`STREAM ${original}`))!.order,
  ).toBeLessThan(ordered.tools[0].order);
  expect(ordered.tools[0].order).toBeLessThan(
    ordered.messages.find((m) => m.text.includes(`DONE ${original}`))!.order,
  );
  await expect(
    transcript(chat).locator(".tool-activity, .turn-activity"),
  ).toHaveCount(0);
  expect(ordered.tools[0].details).toMatchObject({
    command: "echo invented-tool",
  });
  await shell.stop();
  await shell.configureManagedCodex({ pagedHistory: true, historyPageSize: 1 });
  await shell.start();
  await shell.send(chat.id, "[hold] after-partial-load");
  await expectHiddenNativeReply(chat, "STREAM [hold] after-partial-load");
  const restored = await inspectQueuedChat(chat.id);
  const assistant = restored.messages
    .filter((message) => message.role === "assistant")
    .map((message) => message.text)
    .join("\n");
  expect(assistant.split(`DONE ${original}`).length - 1).toBe(1);
  await expect(
    transcript(chat).locator(".tool-activity, .turn-activity"),
  ).toHaveCount(0);
  const rendered = await transcript(chat).innerText();
  expect(rendered).not.toContain(`DONE ${original}`);
  expect(rendered.indexOf(original)).toBeLessThan(
    rendered.indexOf("[hold] after-partial-load"),
  );
  await expect(
    shell.pane(chat.paneId).locator(".history-feedback"),
  ).toBeEmpty();
  expect(
    restored.messages.filter((message) =>
      message.text.includes(`STREAM ${original}`),
    ),
  ).toHaveLength(1);
  expect(rendered).not.toContain(`STREAM ${original}`);
  expect(assistant.indexOf(`STREAM ${original}`)).toBeLessThan(
    assistant.indexOf(`DONE ${original}`),
  );
  expect(
    restored.tools.filter((tool) => tool.id === ordered.tools[0].id),
  ).toHaveLength(1);
});

test("Chat Codex scroll reveals cached history before fetching earlier native pages, with retry and isolated focus", async ({}, info) => {
  const workspace = await shell.create("Earlier native history");
  const other = await shell.newChat(workspace, "codex");
  const nativeId = "codex-fixture-older-items";
  const nativeHistory = shell.recording + ".sessions";
  await mkdir(nativeHistory, { recursive: true });
  // Restarting Electron creates a fresh page with the real clock.
  const priorYear = new Date().getFullYear() - 1;
  const dayAt = (day: number) => new Date(priorYear, 11, day, 14, 27);
  const dateLabel = (day: number) =>
    new Intl.DateTimeFormat(undefined, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    }).format(dayAt(day));
  const assistant = (id: string, text: string, day: number) => ({
    id,
    type: "agentMessage",
    text,
    startedAtMs: dayAt(day).getTime(),
  });
  await writeFile(
    path.join(nativeHistory, nativeId + ".json"),
    JSON.stringify([
      {
        id: "older-turn",
        status: "completed",
        items: [
          {
            id: "old-question",
            type: "userMessage",
            content: [{ type: "text", text: "Earlier fixture prompt" }],
          },
          {
            id: "old-command",
            type: "commandExecution",
            command: "earlier fixture command",
            status: "completed",
            aggregatedOutput: "Earlier output loaded on expansion",
          },
          assistant("old-answer", "Earlier fixture answer", 6),
          {
            id: "old-empty-final",
            type: "agentMessage",
            phase: "final_answer",
            text: " ",
          },
        ],
      },
      {
        id: "latest-turn",
        status: "completed",
        items: [
          {
            id: "new-question",
            type: "userMessage",
            content: [{ type: "text", text: "Latest fixture prompt" }],
          },
          assistant("new-answer", "Latest fixture answer", 7),
        ],
      },
    ]),
  );
  await shell.configure({
    codex: { pagedHistory: true, earlierHistoryError: true },
  });
  const chat = await shell.cli<{ id: string; paneId: string }>(
    "conversation",
    "resume",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    shell.folders[0],
    "--native-id",
    nativeId,
  );
  await expect(transcript(chat)).toContainText("Latest fixture answer");
  await shell.stop();
  const cached = readWorkspaceState(shell.data);
  const saved = cached.conversations.find((item) => item.id === chat.id)!;
  for (const message of saved.messages) message.order += 62;
  saved.messages.unshift(
    ...Array.from({ length: 62 }, (_, index) => ({
      id: `cache-${index}`,
      role: "assistant" as const,
      origin: "application" as const,
      order: index,
      text: `Cached fixture note ${index}`,
    })),
  );
  writeWorkspaceState(shell.data, cached);
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  const view = transcript(chat);
  const pane = shell.pane(chat.paneId);
  const retry = pane.getByRole("button", {
    name: "Retry earlier messages",
    exact: true,
  });
  const loading = pane.getByText("Loading earlier messages…", { exact: true });
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  const oldPages = async () =>
    (await shell.records()).filter(
      (record) =>
        record.message?.method === "thread/items/list" &&
        record.message.params?.turnId === "older-turn",
    );
  await expect(view).toContainText("Latest fixture answer");
  await expect(view.locator(".chat-day-divider")).toHaveText([dateLabel(7)]);
  await expect(view).not.toContainText("Cached fixture note 0");
  const feedback = pane.locator(".history-feedback");
  await expect(feedback).toBeEmpty();
  expect(await oldPages()).toHaveLength(0);
  await composer.fill("Preserved draft");
  await composer.press("Shift+Tab");
  await expect(view).toBeFocused();
  await shell.page.keyboard.press("Home");
  await expect(view).toContainText("Cached fixture note 0");
  expect(await oldPages()).toHaveLength(0);

  await view.evaluate((element) => (element.scrollTop = 115));
  await view.hover();
  await shell.page.mouse.wheel(0, -90);
  await expect(pane.getByRole("alert")).toContainText(
    "Invented history page failure",
  );
  await expect(retry).toBeVisible();
  const scrollTop = () => view.evaluate((element) => element.scrollTop);
  await expect.poll(scrollTop).toBe(25);
  const expectSeparateFeedback = async () => {
    const statusBottom = await feedback.evaluate(
      (element) => element.getBoundingClientRect().bottom,
    );
    const transcriptTop = await view.evaluate(
      (element) => element.getBoundingClientRect().top,
    );
    expect(statusBottom).toBeLessThanOrEqual(transcriptTop);
  };
  await expectSeparateFeedback();
  expect(await oldPages()).toHaveLength(1);
  await expect(
    view.getByText("Latest fixture answer", { exact: true }),
  ).toHaveCount(1);
  await shell.page.screenshot({
    path: info.outputPath("earlier-history-retry.png"),
  });
  await shell.page.mouse.wheel(0, 280);
  await expect.poll(scrollTop).toBeGreaterThan(100);
  await expectSeparateFeedback();
  await expect(retry).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("earlier-history-error-away.png"),
  });
  await shell.page.mouse.wheel(0, -280);
  await expect.poll(scrollTop).toBe(25);
  expect(await oldPages()).toHaveLength(1);

  await shell.configure({
    codex: { pagedHistory: true, earlierHistoryDelayMs: 700 },
  });
  await retry.press("Enter");
  await expect(loading).toBeVisible();
  await expect(view).toBeFocused();
  await expect.poll(scrollTop).toBe(25);
  await expectSeparateFeedback();
  await shell.page.screenshot({
    path: info.outputPath("earlier-history-loading.png"),
  });
  const visibleAnchor = view.getByText("Cached fixture note 0", {
    exact: true,
  });
  const topBefore = (await visibleAnchor.boundingBox())!.y;
  await composer.focus();
  await composer.press("End");
  await composer.press("!");
  await expect(view).toContainText("Earlier fixture answer");
  await expect(
    view.locator('[data-message-id$="/old-empty-final"]'),
  ).toHaveCount(0);
  await expect(view.locator(".chat-day-divider")).toHaveText([
    dateLabel(6),
    dateLabel(7),
  ]);
  await expect(view).not.toContainText("Earlier fixture prompt");
  expect(
    Math.abs((await visibleAnchor.boundingBox())!.y - topBefore),
  ).toBeLessThanOrEqual(1);
  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue("Preserved draft!");

  await view.press("Home");
  await expect(loading).toBeVisible();
  await shell.page.keyboard.press("Home");
  await shell.cli("conversation", "show", "--id", other.id);
  const otherPane = shell.pane(other.paneId);
  const otherComposer = otherPane.getByRole("textbox", {
    name: "Message",
    exact: true,
  });
  await otherComposer.fill("Draft in another chat");
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages.some(
        (message) => message.text === "Earlier fixture prompt",
      ),
    )
    .toBe(true);
  await expect(otherPane.locator(".history-feedback")).toHaveCount(0);
  await expect(otherComposer).toBeFocused();
  await expect(otherComposer).toHaveValue("Draft in another chat");
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(view).not.toContainText("Earlier fixture prompt");

  await view.press("Home");
  await expect(
    view.getByText("Earlier fixture prompt", { exact: true }),
  ).toHaveCount(1);
  await expect(pane.locator(".history-feedback")).toHaveCount(0);
  await expect(composer).toHaveValue("Preserved draft!");
  const restored = await shell.inspect(chat.id);
  expect(
    restored.messages
      .filter((message) => !message.id.startsWith("cache-"))
      .map((message) => message.text),
  ).toEqual([
    "Earlier fixture prompt",
    "Earlier fixture answer",
    " ",
    "Latest fixture prompt",
    "Latest fixture answer",
  ]);
  expect(restored.tools).toHaveLength(1);
  expect(await shell.prompts()).toEqual([]);
  expect(
    (await shell.records()).filter(
      (record) => record.message?.method === "thread/items/read",
    ),
  ).toHaveLength(0);
  await expect(pane.locator(".tool-activity")).toHaveCount(0);
  const [{ id: toolId }] = (await inspectQueuedChat(chat.id)).tools;
  await shell.page.evaluate(
    ({ id, toolId }) =>
      window.cod.invoke({ op: "conversation.history-output", id, toolId }),
    { id: chat.id, toolId },
  );
  expect((await inspectQueuedChat(chat.id)).tools[0].details).toMatchObject({
    aggregatedOutput: "Earlier output loaded on expansion",
  });
  await view.press("Home");
  await expect(pane.locator(".history-feedback")).toHaveCount(0);
  expect(
    (await oldPages()).map((record) => record.message?.params?.cursor),
  ).toEqual([undefined, undefined, "fixture-items-2"]);
});

async function pasteLargeFixtureImage(composer: Locator) {
  const bytes = await composer.evaluate(async (input) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 900;
    const context = canvas.getContext("2d")!;
    const pixels = context.createImageData(canvas.width, canvas.height);
    // Deterministic opaque noise is a valid PNG above the frame threshold.
    let seed = 42817;
    for (let i = 0; i < pixels.data.length; i += 4) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      pixels.data[i] = seed & 255;
      pixels.data[i + 1] = (seed >>> 8) & 255;
      pixels.data[i + 2] = (seed >>> 16) & 255;
      pixels.data[i + 3] = 255;
    }
    context.putImageData(pixels, 0, 0);
    const png = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => {
        if (value) resolve(value);
        else reject(new Error("Could not encode fixture PNG"));
      });
    });
    const transfer = new DataTransfer();
    transfer.items.add(new File([png], "fixture.png", { type: png.type }));
    input.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: transfer,
        bubbles: true,
      }),
    );
    return png.size;
  });
  expect(Math.ceil(bytes / 3) * 4).toBeGreaterThan(4 * 1024 * 1024);
}

async function holdImageSave(failure?: "save" | "admission") {
  await shell.app!.evaluate(({ ipcMain }, fail) => {
    const original = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fixture = { held: false, release };
    Object.assign(globalThis, { imageSaveFixture: fixture });
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      if (fail === "admission" && request.op === "conversation.send")
        throw new Error("Invented admission refusal");
      const result = await original(event, request);
      if (
        request.op === "conversation.composer" &&
        request.images?.length &&
        !fixture.held
      ) {
        fixture.held = true;
        await gate;
        if (fail === "save")
          throw new Error("Invented save acknowledgment failure");
      }
      return result;
    });
  }, failure);
  return {
    wait: () =>
      expect
        .poll(() =>
          shell.app!.evaluate(() => (globalThis as any).imageSaveFixture.held),
        )
        .toBe(true),
    release: () =>
      shell.app!.evaluate(() => (globalThis as any).imageSaveFixture.release()),
  };
}

for (const interruption of [
  "draft change",
  "save acknowledgment failure",
  "admission refusal",
] as const) {
  test(`Send after image acknowledgment protects one submission through ${interruption}`, async () => {
    await shell.startManagedCodex();
    const workspace = await shell.create("Image acknowledgment fixture");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const images = () => pane().locator(".composer-images img");
    const changed = interruption === "draft change";
    const message = changed
      ? "Updated fixture[Image 1]"
      : "Saved fixture[Image 1]";
    const save = await holdImageSave(
      changed
        ? undefined
        : interruption === "admission refusal"
          ? "admission"
          : "save",
    );
    await composer().fill("Saved fixture");
    await pasteLargeFixtureImage(composer());
    await expect(images()).toHaveCount(1);
    await save.wait();
    await composer().press(`${modifier}+Enter`);
    if (changed) await composer().fill(message);
    await save.release();
    if (changed) {
      await expect(shell.page.locator("#status")).toHaveText(
        "The draft changed while saving the image. Send the updated message again.",
      );
    } else if (interruption === "admission refusal") {
      await expect(pane()).toContainText("Invented admission refusal");
    }
    if (changed || interruption === "admission refusal") {
      await expect(composer()).toHaveValue(message);
      await expect(images()).toHaveCount(1);
      expect(await shell.prompts()).toHaveLength(0);
      await shell.stop();
      await shell.start();
      await expect(composer()).toHaveValue(message);
      await expect(images()).toHaveCount(1);
      await composer().press(`${modifier}+Enter`);
    }
    await expect(composer()).toHaveValue("");
    await expect.poll(() => status(chat.id)).toBe("ready");
    const admissions = (await shell.records()).filter(
      (record) => record.message?.method === "turn/start",
    );
    expect(admissions).toHaveLength(1);
    expect(
      (await inspectQueuedChat(chat.id)).messages
        .filter(({ role }) => role === "user")
        .map(({ text, images }) => ({ text, images: images?.length })),
    ).toEqual([{ text: message, images: 1 }]);
  });
}

test("Send after image acknowledgment cannot steer a turn that started during the save", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Image turn identity fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  const save = await holdImageSave();
  await composer.fill("Originally a standalone prompt");
  await pasteLargeFixtureImage(composer);
  await expect(pane.locator(".composer-images img")).toHaveCount(1);
  await save.wait();
  await composer.press(`${modifier}+Enter`);
  await shell.send(chat.id, "Concurrent native turn [hold]");
  await expect
    .poll(async () => text(await shell.inspect(chat.id)))
    .toContain("STREAM Concurrent native turn");
  await expect(transcript(chat)).not.toContainText(
    "STREAM Concurrent native turn",
  );
  await save.release();
  await expect(shell.page.locator("#status")).toHaveText(
    "The active turn changed while saving the image. Your message was not sent.",
  );
  await expect(composer).toHaveValue("Originally a standalone prompt[Image 1]");
  expect(
    (await shell.records()).filter(
      (record) => record.message?.method === "turn/steer",
    ),
  ).toHaveLength(0);
  expect(await shell.prompts()).toHaveLength(1);
});

test("Send after image acknowledgment respects a newer saved draft at admission", async () => {
  const workspace = await shell.create("Image draft revision fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  const save = await holdImageSave();
  await composer.fill("First writer draft");
  await pasteLargeFixtureImage(composer);
  await expect(pane.locator(".composer-images img")).toHaveCount(1);
  await save.wait();
  await composer.press(`${modifier}+Enter`);
  // Text-only writes persist through the real backend without notifying the renderer.
  await shell.page.evaluate(
    ({ workspaceId, paneId }) =>
      window.cod.invoke({
        op: "conversation.composer",
        workspace: workspaceId,
        paneId,
        text: "New writer draft[Image 1]",
        writer: "invented second writer",
      }),
    { workspaceId: workspace, paneId: chat.paneId },
  );
  await save.release();
  await expect(pane).toContainText(
    "The draft changed while saving the image. Your message was not sent.",
  );
  expect(await shell.prompts()).toHaveLength(0);
  await shell.stop();
  await shell.start();
  await expect(
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("New writer draft[Image 1]");
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
});

test("Send after image acknowledgment respects a changed tool permission request", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Image permission fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  await shell.send(chat.id, "Invented tool permission [approve]");
  const deny = pane.getByRole("button", { name: "Deny", exact: true });
  await expect(deny).toBeVisible();
  const save = await holdImageSave();
  await composer.fill("Permission-sensitive follow-up");
  await pasteLargeFixtureImage(composer);
  await expect(pane.locator(".composer-images img")).toHaveCount(1);
  await save.wait();
  await composer.press(`${modifier}+Enter`);
  await deny.click();
  await expect(deny).toBeHidden();
  await save.release();
  await expect(shell.page.locator("#status")).toHaveText(
    "Permissions changed while saving the image. Your message was not sent.",
  );
  await expect(composer).toHaveValue("Permission-sensitive follow-up[Image 1]");
  expect(
    (await shell.records()).filter(
      (record) => record.message?.method === "turn/steer",
    ),
  ).toHaveLength(0);
  expect(await shell.prompts()).toHaveLength(1);
});

for (const detached of [false, true]) {
  test(`Chat Codex large pasted images survive native echoes in ${detached ? "detached" : "direct"} chat`, async () => {
    const options = {
      echoUserInput: true,
      ...(detached ? { steeringReply: true, finishSteeringReply: true } : {}),
    };
    await shell.startManagedCodex(options);
    const configure = (completeMessengerAfterSteer = false) =>
      shell.configureManagedCodex({ ...options, completeMessengerAfterSteer });
    const owner = new LocalProviderOwner(shell.data);
    try {
      if (detached)
        await shell.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":true}',
        );
      const workspace = await shell.create("Image notification fixture");
      const chat = await shell.newChat(workspace, "codex");
      const pane = shell.pane(chat.paneId);
      const composer = pane.getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      const paste = async (prompt: string) => {
        const save =
          prompt === "Live image" ? await holdImageSave() : undefined;
        await composer.fill(prompt);
        await pasteLargeFixtureImage(composer);
        await expect(pane.locator(".composer-images img")).toHaveCount(1);
        await save?.wait();
        await composer.press(`${modifier}+Enter`);
        if (save) {
          await composer.press(`${modifier}+Enter`);
          expect(
            (await shell.records()).filter(
              (record) => record.message?.method === "turn/steer",
            ),
          ).toHaveLength(0);
          await save.release();
        }
        await expect(composer).toHaveValue("");
      };
      const firstPrompt = detached
        ? "First image [hold]"
        : "[messenger-final-then-steer] First image";
      await paste(firstPrompt);
      if (detached) await expectHiddenNativeReply(chat, "STREAM First image");
      else await expect(transcript(chat)).toContainText("Initial result");
      await paste("Live image");
      if (!detached) {
        await expect
          .poll(
            async () =>
              (await inspectQueuedChat(chat.id)).messages.filter(
                ({ role }) => role === "user",
              ).length,
          )
          .toBe(2);
        await configure(true);
      }
      if (detached)
        await expectHiddenNativeReply(
          chat,
          "Export verified. The file is ready.",
        );
      else
        await expect(transcript(chat)).toContainText(
          "Result covering the follow-up",
        );
      await expect.poll(() => status(chat.id)).toBe("ready");
      const saved = await inspectQueuedChat(chat.id);
      expect(saved.turns).toHaveLength(1);
      expect(
        saved.messages
          .filter((message) => message.role === "user")
          .map((message) => ({
            text: message.text,
            images: message.images?.length,
          })),
      ).toEqual([
        { text: `${firstPrompt}[Image 1]`, images: 1 },
        { text: "Live image[Image 1]", images: 1 },
      ]);
      if (!detached) {
        const turn = saved.turns?.at(-1);
        expect(turn?.messengerCompletion).toEqual({
          inputId: turn?.acceptedInputId,
          state: "covered",
        });
        await expect(transcript(chat)).not.toContainText(
          "Ordinary assistant output still visible",
        );
      }
      expect(
        (await shell.records())
          .filter((record) =>
            ["turn/start", "turn/steer"].includes(record.message?.method ?? ""),
          )
          .map((record) => record.message?.method),
      ).toEqual(["turn/start", "turn/steer"]);
      if (detached) {
        await shell.send(chat.id, "[crash] in the same detached chat");
        await expect.poll(() => status(chat.id)).toBe("failed");
        await shell.send(chat.id, "Explicit recovery after failure");
        await expectHiddenNativeReply(
          chat,
          "DONE Explicit recovery after failure",
        );
        await expect.poll(() => status(chat.id)).toBe("ready");
        expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
        const records = await shell.records();
        const resume = records.find(
          (record) => record.message?.method === "thread/resume",
        );
        expect(resume?.message?.params?.threadId).toBe(chat.nativeId);
        expect(resume?.pid).not.toBe(
          records.find((record) => record.message?.method === "turn/start")
            ?.pid,
        );
      }
    } finally {
      if (detached) await owner.stop();
    }
  });

  test(`Chat Codex restores a failed image turn and sends the saved draft after restart in ${detached ? "detached" : "direct"} chat`, async () => {
    const historyOptions = { echoUserInput: true, pagedHistory: true };
    const earlier = detached
      ? "Earlier fixture turn"
      : "[messenger-media-fixture] Earlier fixture turn";
    const retry = detached
      ? "Saved retry draft"
      : "[messenger-media-fixture] Saved retry draft";
    const retryWithImage = `${retry}[Image 1]`;
    const retryFinal = detached
      ? "DONE Saved retry draft"
      : "Invented result after recovering the saved image";
    if (detached) await shell.startManagedCodex(historyOptions);
    else
      await shell.startManagedCodex({
        ...historyOptions,
        messengerExplicitOnly: true,
        messengerMedia: {
          [earlier]: { text: "Invented earlier result", final: true },
          // The adapter includes a reference again beside the binary image.
          [`${retryWithImage}[Image 1]`]: { text: retryFinal, final: true },
        },
      });
    const owner = new LocalProviderOwner(shell.data);
    try {
      if (detached)
        await shell.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":true}',
        );
      const workspace = await shell.create("Image history recovery fixture");
      const chat = await shell.newChat(workspace, "codex");
      const composer = () =>
        shell.pane(chat.paneId).getByRole("textbox", {
          name: "Message",
          exact: true,
        });
      const nativeFile = path.join(
        shell.recording + ".sessions",
        chat.nativeId + ".json",
      );

      await shell.send(chat.id, earlier);
      await expect.poll(() => status(chat.id)).toBe("ready");

      const draftImages = () =>
        shell.pane(chat.paneId).locator(".composer-images img");
      await composer().fill("[crash] Saved image prompt");
      await pasteLargeFixtureImage(composer());
      await expect(draftImages()).toHaveCount(1);
      await pasteLargeFixtureImage(composer());
      await expect(draftImages()).toHaveCount(2);
      await composer().press(`${modifier}+Enter`);
      await expect.poll(() => status(chat.id)).toBe("failed");
      const stored = JSON.parse(await readFile(nativeFile, "utf8"));
      expect(stored).toHaveLength(2);
      expect(stored[1].items).toHaveLength(1);
      expect(
        stored[1].items[0].content.filter(
          (part: { type: string }) => part.type === "image",
        ),
      ).toHaveLength(2);
      expect(JSON.stringify(stored).length).toBeGreaterThan(8 * 1024 * 1024);

      await composer().fill(retry);
      await pasteLargeFixtureImage(composer());
      await expect(composer()).toHaveValue(retryWithImage);
      await expect(draftImages()).toHaveCount(1);
      await shell.stop();
      if (detached) await owner.stop();
      await shell.start();
      await expect(composer()).toHaveValue(retryWithImage);
      await expect(
        shell.pane(chat.paneId).locator(".composer-images img"),
      ).toHaveCount(1);
      expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
      expect(await shell.prompts()).toHaveLength(2);

      await composer().press(`${modifier}+Enter`);
      if (detached) await expectHiddenNativeReply(chat, retryFinal);
      else await expect(transcript(chat)).toContainText(retryFinal);
      await expect(composer()).toHaveValue("");
      await expect.poll(() => status(chat.id)).toBe("ready");
      const resumed = await inspectQueuedChat(chat.id);
      expect(resumed.nativeId).toBe(chat.nativeId);
      expect(
        resumed.messages
          .filter((message) => message.role === "user")
          .map(({ text, images }) => ({ text, images: images?.length })),
      ).toEqual([
        { text: earlier, images: undefined },
        { text: "[crash] Saved image prompt[Image 1][Image 2]", images: 2 },
        { text: retryWithImage, images: 1 },
      ]);
      if (!detached) {
        const turn = resumed.turns?.at(-1);
        expect(turn?.messengerCompletion).toEqual({
          inputId: turn?.acceptedInputId,
          state: "covered",
        });
      }
      expect(await shell.prompts()).toHaveLength(3);
    } finally {
      if (detached) await owner.stop();
    }
  });

  test(`Chat Codex oversized native history opens in ${detached ? "detached" : "direct"} chat after writer release`, async () => {
    const owner = new LocalProviderOwner(shell.data);
    try {
      if (detached)
        await shell.cli(
          "settings",
          "update",
          "--values",
          '{"chat.detachedSessions":true}',
        );
      const workspace = await shell.create("Native history fixture");
      const nativeId = "codex-fixture-oversized-history";
      const nativeHistory = shell.recording + ".sessions";
      await mkdir(nativeHistory, { recursive: true });
      await writeFile(
        path.join(nativeHistory, nativeId + ".json"),
        JSON.stringify(
          Array.from({ length: 9 }, (_, index) => ({
            id: `turn-${index}`,
            status: "completed",
            items: [
              {
                id: `prompt-${index}`,
                type: "userMessage",
                content: [
                  { type: "text", text: `Invented saved prompt ${index}` },
                ],
              },
              {
                id: `tool-${index}`,
                type: "commandExecution",
                status: "completed",
                command: "invented command",
                aggregatedOutput: "x".repeat(750_000),
              },
              {
                id: `answer-${index}`,
                type: "agentMessage",
                text: `Invented saved answer ${index}`,
              },
            ],
          })),
        ),
      );
      const resume = () =>
        shell.cli<Chat>(
          "conversation",
          "resume",
          "--workspace",
          workspace,
          "--provider",
          "codex",
          "--cwd",
          shell.folders[0],
          "--native-id",
          nativeId,
        );
      await shell.configure({ codex: { heldNativeId: nativeId } });
      await expect(resume()).rejects.toThrow("active writer");
      expect((await shell.cli<AppState>("state")).conversations).toHaveLength(
        0,
      );
      await shell.configure({ codex: {} });
      const chat = await resume();
      expect(chat.nativeId).toBe(nativeId);
      await expect(transcript(chat)).toContainText("Invented saved answer 8");
      await expect(transcript(chat)).not.toContainText(
        "Invented saved prompt 0",
      );
      await transcript(chat).press("Home");
      await expect(transcript(chat)).toContainText("Invented saved prompt 3");
      const loaded = await shell.inspect(chat.id);
      expect(
        loaded.messages
          .filter((message) => message.role === "user")
          .map((message) => message.text),
      ).toEqual(
        [3, 4, 5, 6, 7, 8].map((index) => `Invented saved prompt ${index}`),
      );
      expect(await shell.prompts()).toEqual([]);
      expect(
        (await shell.records())
          .filter((record) => record.message?.method === "thread/resume")
          .every((record) => record.message?.params?.excludeTurns === true),
      ).toBe(true);
      expect(
        (await shell.records())
          .filter((record) => record.message?.method === "thread/turns/list")
          .map((record) => record.message?.params?.limit),
      ).toEqual([6, 3, 6, 3]);
      await shell.stop();
      await shell.start();
      await expect(transcript(chat)).toContainText("Invented saved answer 8");
      expect((await shell.inspect(chat.id)).nativeId).toBe(nativeId);
      expect(await shell.prompts()).toEqual([]);
    } finally {
      if (detached) await owner.stop();
    }
  });
}

async function removalMenu(id: string) {
  const overview = await shell.overview();
  const row = overview.locator(
    `.overview-item[data-navigation-key="conversation:${id}"]`,
  );
  const search = overview.getByRole("combobox");
  await search.focus();
  const offset = await row.evaluate((target) => {
    const rows = [
      ...target
        .closest(".overview-list")!
        .querySelectorAll(".overview-item:not([hidden])"),
    ];
    return (
      rows.indexOf(target) -
      rows.findIndex((item) => item.getAttribute("aria-current") === "true")
    );
  });
  for (let step = 0; step < Math.abs(offset); step++)
    await search.press(offset < 0 ? "ArrowUp" : "ArrowDown");
  await expect(row).toHaveAttribute("aria-current", "true");
  await search.press("Shift+F10");
  const menu = shell.page.getByRole("dialog", { name: "Actions", exact: true });
  await expect(menu).toBeVisible();
  return menu.getByRole("button", {
    name: "Remove from workspace",
    exact: true,
  });
}

for (const provider of ["codex", "kimi"] as const) {
  test(`Chat removal ${provider}: keyboard action removes workspace membership, undo restores draft and native resume keeps history`, async ({}, info) => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`Remove ${provider} task`);
    const history = "Invented retained native history";
    const chat =
      provider === "kimi"
        ? await shell.reopenRecordedKimi(workspace, [history])
        : await shell.newChat(workspace, provider);
    if (provider === "codex") await shell.send(chat.id, history);
    await expect.poll(() => status(chat.id)).toBe("ready");
    const nativeFile = path.join(
      shell.recording + ".sessions",
      chat.nativeId + ".json",
    );
    const nativeBytes = await readFile(nativeFile);
    const composer = shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Preserve this unsent local draft");
    await expect
      .poll(
        async () =>
          (await shell.cli<AppState>("state")).workspaces.find(
            (w) => w.id === workspace,
          )?.chatDrafts?.[chat.paneId]?.text,
      )
      .toBe("Preserve this unsent local draft");
    await shell.cli(
      "conversation",
      "report-status",
      "--id",
      chat.id,
      "--status",
      "ready",
    );
    const promptCount = (await shell.prompts()).length;
    let action = await removalMenu(chat.id);
    await expect(action).toBeEnabled();
    await shell.page.screenshot({
      path: info.outputPath(`${provider}-remove-context-menu.png`),
    });
    await tabTo(shell.page, action);
    await shell.page.keyboard.press("Enter");
    await expect(
      shell.page.locator(
        `.overview-item[data-navigation-key="conversation:${chat.id}"]`,
      ),
    ).toHaveCount(0);
    await expect(shell.pane(chat.paneId)).toHaveCount(0);
    const parent = shell.page.locator(
      `.overview-row[data-navigation-key="workspace:${workspace}"]`,
    );
    await expect((await shell.overview()).getByRole("combobox")).toBeFocused();
    await expect(parent).toHaveAttribute("data-status", "");
    expect(
      (await shell.cli<AppState>("state")).conversations.some(
        (c) => c.id === chat.id,
      ),
    ).toBe(false);
    expect(await readFile(nativeFile)).toEqual(nativeBytes);
    await shell.stop();
    await shell.start();
    expect(
      (await shell.cli<AppState>("state")).conversations.some(
        (c) => c.id === chat.id,
      ),
    ).toBe(false);
    expect(await readFile(nativeFile)).toEqual(nativeBytes);
    // Use the existing user-facing undo command; no new archive service.
    await shell.page.keyboard.press(`${modifier}+Shift+T`);
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Preserve this unsent local draft");
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    expect(await shell.prompts()).toHaveLength(promptCount);
    action = await removalMenu(chat.id);
    await tabTo(shell.page, action);
    await shell.page.keyboard.press("Enter");
    await expect(shell.pane(chat.paneId)).toHaveCount(0);
    const resumed = await shell.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "resume",
      "--workspace",
      workspace,
      "--provider",
      provider,
      "--cwd",
      shell.folders[0],
      "--native-id",
      chat.nativeId,
    );
    expect(resumed.nativeId).toBe(chat.nativeId);
    const beforeUndo = (await shell.cli<AppState>("state")).workspaces.find(
      (w) => w.id === workspace,
    )!.closedTabs;
    const duplicateUndo = await shell.raw(
      "pane",
      "reopen",
      "--workspace",
      workspace,
    );
    expect(duplicateUndo.code).not.toBe(0);
    expect(duplicateUndo.stderr).toContain("already open");
    expect(
      (await shell.cli<AppState>("state")).workspaces.find(
        (w) => w.id === workspace,
      )!.closedTabs,
    ).toEqual(beforeUndo);
    expect(text(await shell.inspect(resumed.id))).toContain(
      "DONE Invented retained native history",
    );
    expect(await shell.prompts()).toHaveLength(promptCount);
    expect(await readFile(nativeFile)).toEqual(nativeBytes);
    await shell.page.screenshot({
      path: info.outputPath(`${provider}-removed-session-native-resume.png`),
    });
    if (provider === "kimi") {
      const result = await shell.raw(
        "conversation",
        "send",
        "--id",
        resumed.id,
        "--text",
        "Continue the same native history",
      );
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(
        "New messages to Kimi are paused in Cod.",
      );
      expect(await shell.prompts()).toHaveLength(promptCount);
      return;
    }
    await shell.send(resumed.id, "Continue the same native history");
    await expect.poll(() => status(resumed.id)).toBe("ready");
    expect((await shell.inspect(resumed.id)).nativeId).toBe(chat.nativeId);
    expect(text(await shell.inspect(resumed.id))).toContain(
      "DONE Continue the same native history",
    );
  });
}

test("Chat removal refuses working, waiting and handed-off sessions without stopping their native process", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Removal guards");
  const chat = await shell.newChat(workspace, "codex");
  for (const prompt of [
    "[hold] Keep running",
    "[approve] Keep permission pending",
  ]) {
    await shell.send(chat.id, prompt);
    const expected = prompt.includes("[approve]") ? "waiting" : "working";
    await expect.poll(() => status(chat.id)).toBe(expected);
    const before = await shell.inspect(chat.id);
    const action = await removalMenu(chat.id);
    await expect(action).toBeDisabled();
    await expect(action).toHaveAttribute("title", /Stop the current response/);
    await shell.page.keyboard.press("Escape");
    await shell.page.keyboard.press("Escape");
    expect(
      (await shell.raw("conversation", "remove", "--id", chat.id)).code,
    ).not.toBe(0);
    expect(await status(chat.id)).toBe(expected);
    expect((await shell.inspect(chat.id)).pendingPermissions).toEqual(
      before.pendingPermissions,
    );
    await shell
      .pane(chat.paneId)
      .getByRole("button", { name: "Stop", exact: true })
      .click();
    await expect.poll(() => status(chat.id)).toBe("ready");
  }
  const handoff = await shell.cli<{ terminalId: string; paneId: string }>(
    "conversation",
    "handoff",
    "--id",
    chat.id,
  );
  const action = await removalMenu(chat.id);
  await expect(action).toBeDisabled();
  await expect(action).toHaveAttribute("title", /Return this session to chat/);
  await shell.page.keyboard.press("Escape");
  expect(
    (await shell.raw("conversation", "remove", "--id", chat.id)).code,
  ).not.toBe(0);
  const state = await shell.cli<AppState>("state");
  expect(state.terminals.find((t) => t.id === handoff.terminalId)?.status).toBe(
    "running",
  );
  expect(
    state.conversations.find((c) => c.id === chat.id)?.handoffTerminalId,
  ).toBe(handoff.terminalId);
  await shell.cli("terminal", "close", "--id", handoff.terminalId);
  await shell.cli("conversation", "reclaim", "--id", chat.id);
  await shell.send(chat.id, "Still usable after rejected removal");
  await expect.poll(() => status(chat.id)).toBe("ready");
  expect(text(await shell.inspect(chat.id))).toContain(
    "DONE Still usable after rejected removal",
  );
});

test("Chat removal preserves unresolved review and interactive-page origins", async () => {
  const workspace = await shell.create("Origin removal guards");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const reviewChat = await shell.newChat(workspace, "codex");
  await shell.cli(
    "review",
    "open-document",
    "--workspace",
    workspace,
    "--path",
    shell.file,
    "--conversation",
    reviewChat.id,
  );
  const beforeReview = await shell.cli<AppState>("state");
  let action = await removalMenu(reviewChat.id);
  await expect(action).toBeDisabled();
  await expect(action).toHaveAttribute("title", /Finish the pending review/);
  await shell.page.keyboard.press("Escape");
  const rejectedReview = await shell.raw(
    "conversation",
    "remove",
    "--id",
    reviewChat.id,
  );
  expect(rejectedReview.code).not.toBe(0);
  expect(rejectedReview.stderr).toContain("pending review");
  expect((await shell.cli<AppState>("state")).reviews).toEqual(
    beforeReview.reviews,
  );
  expect((await shell.inspect(reviewChat.id)).nativeId).toBe(
    reviewChat.nativeId,
  );
  const pageChat = await shell.newChat(workspace, "codex");
  const file = path.join(shell.folders[0], "invented-form.html");
  await writeFile(
    file,
    '<!doctype html><title>Invented decision</title><form><label>Choice <input name="choice"></label><button>Submit</button></form>',
  );
  const page = await shell.cli<{ id: string }>(
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    pageChat.id,
    "--path",
    file,
  );
  action = await removalMenu(pageChat.id);
  await expect(action).toBeDisabled();
  await expect(action).toHaveAttribute(
    "title",
    /Finish or close the interactive page/,
  );
  await shell.page.keyboard.press("Escape");
  expect(
    (await shell.raw("conversation", "remove", "--id", pageChat.id)).code,
  ).not.toBe(0);
  expect(
    (await shell.cli<AppState>("state")).browsers.some((b) => b.id === page.id),
  ).toBe(true);
  expect((await shell.inspect(pageChat.id)).nativeId).toBe(pageChat.nativeId);
  expect(await shell.prompts()).toHaveLength(0);
});

test("A sent caption stays readable while the attachment loads at the bottom of chat", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Caption layout");
  const chat = await shell.newChat(workspace, "codex");
  await shell.page.setViewportSize({ width: 900, height: 480 });
  const composer = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill(
    "Compare the latest output with our previous run and explain which tests need changes.",
  );
  await pasteLargeFixtureImage(composer);
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);

  const frames = await transcript(chat).evaluateHandle((element) => {
    const widths = new Set<number>();
    let frame: number;
    function sample() {
      const caption = element.querySelector<HTMLElement>(
        ".chat-user-bubble .message-text",
      );
      if (caption) widths.add(caption.clientWidth);
      frame = requestAnimationFrame(sample);
    }
    sample();
    return () => {
      cancelAnimationFrame(frame);
      return [...widths];
    };
  });
  await composer.press("Enter");
  await expect(
    transcript(chat).locator(".chat-image-gallery img"),
  ).toHaveJSProperty("naturalWidth", 1600);
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect
    .poll(() =>
      transcript(chat).evaluate(
        (element) =>
          element.scrollHeight - element.clientHeight - element.scrollTop,
      ),
    )
    .toBeLessThan(1);
  expect(await frames.evaluate((finish) => finish())).toEqual([520]);
  await shell.page.screenshot({
    path: info.outputPath("sent-image-caption.png"),
  });
});

test("An offscreen sent image loads when scrolled into view after Codex resumes", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Image recovery");
  const chat = await shell.newChat(workspace, "codex");
  const composer = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  const image = () => transcript(chat).locator(".chat-image-gallery img");
  await composer().fill("Check this picture.");
  await pasteLargeFixtureImage(composer());
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await composer().press("Enter");
  await expect(image()).toHaveJSProperty("naturalWidth", 1600);
  await expect.poll(() => status(chat.id)).toBe("ready");
  await composer().fill("More details about the picture. ".repeat(120));
  await composer().press("Enter");
  await expect.poll(async () => (await shell.prompts()).length).toBe(2);
  await expect.poll(() => status(chat.id)).toBe("ready");

  await shell.stop();
  await shell.start();
  await expect(image()).not.toBeInViewport();
  await image().scrollIntoViewIfNeeded();
  await expect(image()).toHaveJSProperty("naturalWidth", 1600);
  await shell.page.screenshot({ path: info.outputPath("recovered-image.png") });
  expect(await shell.prompts()).toHaveLength(2);
  await composer().fill("Continue with the original picture.");
  await composer().press("Enter");
  await expect.poll(async () => (await shell.prompts()).length).toBe(3);
  await expect.poll(() => status(chat.id)).toBe("ready");
  expect(await shell.prompts()).toHaveLength(3);
});

test("Sent image tiles and caption references open the same gallery in saved chat", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Invented image review");
  const chat = await shell.newChat(workspace, "codex");
  const row = () => transcript(chat).locator(".chat-message.user");
  const gallery = () => row().first().locator(".chat-image-gallery");
  const viewer = () => shell.page.getByRole("dialog", { name: "Image viewer" });
  const preview = () => shell.page.locator(".chat-image-reference-preview");
  const setSize = (width: number, height: number) =>
    shell.app!.evaluate(
      ({ BrowserWindow }, { width, height }) =>
        BrowserWindow.getAllWindows()[0].setContentSize(width, height),
      { width, height },
    );
  const imageMessages = await shell.page.evaluate(() => {
    return [
      { reference: 1, name: "Release checks", width: 900, height: 480 },
      { reference: 2, name: "Configuration diff", width: 940, height: 400 },
      { reference: 4, name: "Mobile settings", width: 280, height: 650 },
    ].map(({ reference, name, width, height }, index) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const paint = canvas.getContext("2d")!;
      paint.fillStyle = "#252d38";
      paint.fillRect(0, 0, width, height);
      paint.fillStyle = "#35404f";
      paint.fillRect(0, 0, width, 42);
      paint.fillStyle = "#dce3eb";
      paint.font = "600 28px sans-serif";
      paint.fillText(name, 20, 84);
      const labels = [
        [
          "Application build",
          "Upgrade from previous version",
          "Open a saved workspace",
          "Verify chat history",
        ],
        [
          "report.enabled = false",
          "report.enabled = true",
          "workspace.path = /demo",
          "log.level = info",
        ],
        ["Appearance", "Workspace", "Editor", "Notifications"],
      ][index];
      labels.forEach((label, line) => {
        const y = 110 + line * 54;
        paint.fillStyle =
          index === 1 ? ["#49343b", "#29443f"][line === 0 ? 0 : 1] : "#333d48";
        paint.fillRect(20, y, width - 40, 42);
        paint.fillStyle = "#dce3eb";
        paint.font = "19px sans-serif";
        paint.fillText(label, 30, y + 25);
      });
      return {
        reference,
        name,
        mimeType: "image/png" as const,
        data: canvas.toDataURL().split(",")[1],
      };
    });
  });
  const send = (text: string, images = imageMessages) =>
    shell.page.evaluate(
      ({ id, text, images }) =>
        window.cod.invoke({ op: "conversation.send", id, text, images }),
      { id: chat.id, text, images },
    );

  await setSize(1200, 720);
  const caption = "Compare [image 2] with [Image 4]. Keep [Image 3] literal.";
  await send(caption);
  await expect(gallery().locator(".chat-image-number")).toHaveText([
    "1",
    "2",
    "4",
  ]);
  const text = () => row().first().locator(".message-text");
  const second = () =>
    text().getByRole("button", { name: "[image 2]", exact: true });
  const last = () =>
    text().getByRole("button", { name: "[Image 4]", exact: true });
  await expect(text()).toHaveText(caption);
  await expect(text().getByRole("button")).toHaveCount(2);
  await expect(row().first().locator("time[datetime]")).toBeVisible();
  for (const [index, width] of [900, 940, 280].entries())
    await expect(gallery().locator("img").nth(index)).toHaveJSProperty(
      "naturalWidth",
      width,
    );
  expect(
    await gallery().evaluate((element) => {
      const tiles = Array.from(element.querySelectorAll("button"), (tile) =>
        tile.getBoundingClientRect(),
      );
      const bubble = element.parentElement!.getBoundingClientRect();
      const gallery = element.getBoundingClientRect();
      const caption = element.nextElementSibling!.getBoundingClientRect();
      return {
        flush:
          bubble.left === gallery.left &&
          bubble.right === gallery.right &&
          bubble.top === gallery.top,
        captionBelow: gallery.bottom === caption.top,
        mosaic:
          tiles[0].right === tiles[1].left &&
          tiles[1].bottom === tiles[2].top &&
          tiles[0].bottom === tiles[2].bottom,
      };
    }),
  ).toEqual({ flush: true, captionBelow: true, mosaic: true });
  await shell.page.screenshot({ path: info.outputPath("gallery-wide.png") });

  await second().hover();
  await expect(preview()).toHaveAttribute(
    "src",
    `data:image/png;base64,${imageMessages[1].data}`,
  );
  await shell.page.screenshot({ path: info.outputPath("gallery-hover.png") });
  await gallery().locator("button").first().hover();
  await expect(preview()).toHaveCount(0);
  await tabTo(shell.page, second());
  await expect(preview()).toBeVisible();
  await shell.page.keyboard.press("Enter");
  await expect(
    viewer().getByRole("img", { name: "Configuration diff" }),
  ).toBeVisible();
  const close = viewer().getByRole("button", { name: "Close image" });
  await expect(close).toBeFocused();
  await expect(viewer().getByText("2 / 3")).toBeVisible();
  await expect(preview()).toHaveCount(0);
  await shell.page.screenshot({ path: info.outputPath("gallery-viewer.png") });
  const controls = () =>
    viewer()
      .getByRole("button")
      .evaluateAll((buttons) =>
        buttons.map((button) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return { x, y, width, height };
        }),
      );
  const placement = await controls();
  expect(placement.every(({ width, height }) => width === height)).toBe(true);
  await shell.page.keyboard.press("ArrowRight");
  await expect(
    viewer().getByRole("img", { name: "Mobile settings" }),
  ).toBeVisible();
  await expect(viewer().getByText("3 / 3")).toBeVisible();
  await expect(
    viewer().getByRole("button", { name: "Next image" }),
  ).toBeDisabled();
  expect(await controls()).toEqual(placement);
  await shell.page.screenshot({
    path: info.outputPath("gallery-viewer-portrait.png"),
  });
  await viewer().getByRole("button", { name: "Previous image" }).click();
  await expect(viewer().getByText("2 / 3")).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(viewer()).toHaveCount(0);
  await expect(second()).toBeFocused();

  const firstTile = gallery().getByRole("button", {
    name: "View image 1: Release checks",
  });
  await tabTo(shell.page, firstTile);
  await shell.page.keyboard.press("Enter");
  await expect(viewer().getByText("1 / 3")).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(firstTile).toBeFocused();

  await second().hover();
  await expect(preview()).toBeVisible();
  const active = await shell.cli<AppState>("state");
  const group = active.workspaces
    .find(({ id }) => id === workspace)!
    .groups.find(({ paneIds }) => paneIds.includes(chat.paneId))!;
  await shell.cli(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    shell.file,
    "--source-pane",
    chat.paneId,
    "--group",
    group.id,
    "--focus",
    "true",
  );
  await expect(
    shell.page.getByRole("tab", { name: "spec.md" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(second()).toBeHidden();
  await expect(preview()).toHaveCount(0);
  await shell.page
    .getByRole("tab")
    .and(shell.page.locator(`[data-tab-id="${chat.paneId}"]`))
    .click();
  await expect(second()).toBeVisible();

  await expect.poll(() => status(chat.id)).toBe("ready");
  await shell.stop();
  await shell.start();
  await setSize(760, 650);
  await expect(gallery().locator(".chat-image-number")).toHaveText([
    "1",
    "2",
    "4",
  ]);
  await expect(text()).toHaveText(caption);
  await last().click();
  await expect(
    viewer().getByRole("img", { name: "Mobile settings" }),
  ).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(last()).toBeFocused();

  await shell.cli(
    "pane",
    "split",
    "--workspace",
    workspace,
    "--id",
    chat.paneId,
    "--direction",
    "right",
  );
  await expect
    .poll(async () => (await shell.pane(chat.paneId).boundingBox())!.width)
    .toBeLessThan(460);
  await gallery().scrollIntoViewIfNeeded();
  await shell.page.screenshot({ path: info.outputPath("gallery-narrow.png") });

  await send("", [imageMessages[2]]);
  const imageOnly = row().filter({
    has: shell.page.locator('.chat-image-gallery[data-count="1"]'),
  });
  await expect(imageOnly.locator(".chat-image-number")).toHaveText(["4"]);
  await expect(imageOnly.locator(".message-text")).toBeHidden();
  await imageOnly
    .getByRole("button", { name: "View image 4: Mobile settings" })
    .click();
  await expect(
    viewer().getByRole("img", { name: "Mobile settings" }),
  ).toBeVisible();
  await expect(
    viewer().getByRole("button", { name: "Next image" }),
  ).toBeHidden();
  await shell.page.keyboard.press("Escape");
  expect(await shell.prompts()).toHaveLength(2);
});

test("Pasted images have stable references at the caret across removal and restart", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Image references");
  const chat = await shell.newChat(workspace, "codex");
  const composer = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  await composer().fill("Example one: . Example two: .");
  async function paste(position: number) {
    await composer().evaluate((node, position) => {
      const input = node as HTMLTextAreaElement;
      input.setSelectionRange(position, position);
      const data = new DataTransfer();
      const png = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
        ),
        (c) => c.charCodeAt(0),
      );
      data.items.add(new File([png], "example.png", { type: "image/png" }));
      input.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true }),
      );
    }, position);
  }
  await paste(13);
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await paste((await composer().inputValue()).lastIndexOf("."));
  await expect(composer()).toHaveValue(
    "Example one: [Image 1]. Example two: [Image 2].",
  );
  await expect(shell.pane(chat.paneId).locator(".image-reference")).toHaveText([
    "[Image 1]",
    "[Image 2]",
  ]);
  await shell
    .pane(chat.paneId)
    .getByRole("button", { name: "Remove image", exact: true })
    .first()
    .click();
  await expect(composer()).toHaveValue(
    "Example one: . Example two: [Image 2].",
  );
  await shell.stop();
  await shell.start();
  await expect(composer()).toHaveValue(
    "Example one: . Example two: [Image 2].",
  );
  await expect(shell.pane(chat.paneId).locator(".image-reference")).toHaveText([
    "[Image 2]",
  ]);
  await shell.page.screenshot({
    path: info.outputPath("image-references.png"),
  });
  await composer().press(`${modifier}+Enter`);
  await expect(
    transcript(chat).locator(".chat-image-gallery .chat-image-number"),
  ).toHaveText(["2"]);
  const caption = transcript(chat).locator(".chat-user-bubble .message-text");
  await expect(
    transcript(chat).locator(".chat-image-gallery img"),
  ).toHaveJSProperty("naturalWidth", 1);
  expect((await caption.boundingBox())!.height).toBeLessThan(70);
});

test("Repeated Backspace saves the chat draft without echoing full state on every key", async () => {
  const workspace = await shell.create("Responsive composer");
  const chat = await shell.newChat(workspace, "codex");
  const original = "Long invented draft. ".repeat(4000);
  const image = {
    reference: 1,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
  };
  await shell.page.evaluate(
    async ({ workspace, paneId, original, image }) => {
      await window.cod.invoke({
        op: "conversation.composer",
        workspace,
        paneId,
        text: original,
        images: [image],
      });
    },
    { workspace, paneId: chat.paneId, original, image },
  );
  await shell.stop();
  await shell.start();
  const input = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  await expect(input()).toHaveValue(original);
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await input().focus();
  await input().evaluate((node) => {
    const textarea = node as HTMLTextAreaElement;
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  });
  await shell.page.evaluate(() => {
    const counters = { snapshots: 0 };
    Object.assign(window, { composerCounters: counters });
    window.cod.onState(() => {
      counters.snapshots++;
    });
  });
  // Repeated keydown exercises Chromium's native key repeat, not synthetic input.
  for (let i = 0; i < 80; i++) await shell.page.keyboard.down("Backspace");
  await shell.page.keyboard.up("Backspace");
  const expected = original.slice(0, -80);
  await expect(input()).toHaveValue(expected);
  await expect(input()).toBeFocused();
  await expect
    .poll(async () => {
      try {
        const body = readWorkspaceChatDraftBody(
          shell.data,
          workspace,
          chat.paneId,
        );
        return body && JSON.parse(body).text;
      } catch {
        return undefined;
      }
    })
    .toBe(expected);
  expect(
    await shell.page.evaluate(
      () =>
        (window as unknown as { composerCounters: { snapshots: number } })
          .composerCounters.snapshots,
    ),
  ).toBeLessThan(5);
  await shell.stop();
  await shell.start();
  await expect(input()).toHaveValue(expected);
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await shell
    .pane(chat.paneId)
    .getByRole("button", { name: "Remove image", exact: true })
    .click();
  await shell.stop();
  await shell.start();
  await expect(input()).toHaveValue(expected);
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(0);
});

test("Close tab shortcut closes the focused chat and preserves its session", async () => {
  const workspace = await shell.create("Close chat shortcut");
  const first = await shell.newChat(workspace, "codex");
  const second = await shell.newChat(workspace, "codex");
  const composer = shell
    .pane(second.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Keep this draft when closing the tab.");
  await shell
    .pane(second.paneId)
    .locator(".composer")
    .evaluate((node) => {
      Object.assign(window, { closedComposer: new WeakRef(node) });
    });
  await composer.press(`${modifier}+w`);
  await expect(shell.pane(second.paneId)).toHaveCount(0);
  const session = await shell.page.context().newCDPSession(shell.page);
  await session.send("HeapProfiler.collectGarbage");
  expect(
    await shell.page.evaluate(
      () =>
        (
          window as unknown as { closedComposer: WeakRef<HTMLElement> }
        ).closedComposer.deref() === undefined,
    ),
  ).toBe(true);
  await session.detach();
  await expect
    .poll(async () => {
      const journal = await readFile(
        path.join(shell.data, "diagnostics", "runtime.jsonl"),
        "utf8",
      );
      return journal.includes('"event":"close-tab-result"');
    })
    .toBe(true);
  const journal = await readFile(
    path.join(shell.data, "diagnostics", "runtime.jsonl"),
    "utf8",
  );
  expect(journal).not.toContain("Keep this draft when closing the tab.");
  const state = await shell.cli<AppState>("state");
  expect(state.conversations.some((c) => c.id === second.id)).toBe(true);
  expect(
    state.workspaces
      .find((w) => w.id === workspace)
      ?.panes.some((p) => p.id === first.paneId),
  ).toBe(true);
});

test("Close tab shortcut closes a focused source editor", async () => {
  const workspace = await shell.create("Close file shortcut");
  const file = path.join(shell.folders[0], "close-fixture.md");
  await writeFile(file, "# Invented file\n");
  const opened = await shell.cli<{ paneId: string }>(
    "file",
    "open",
    "--workspace",
    workspace,
    "--path",
    file,
  );
  const editor = shell
    .pane(opened.paneId)
    .getByRole("textbox", { name: "File contents", exact: true });
  await expect(editor).toBeEnabled();
  await editor.focus();
  await editor.press(`${modifier}+w`);
  await expect(shell.pane(opened.paneId)).toHaveCount(0);
});

async function queueFixture(
  chat: { nativeId: string },
  id: string,
  text: string,
) {
  const destination = path.join(
    shell.recording + ".sessions",
    chat.nativeId + ".queue.json",
  );
  await writeFile(destination + ".tmp", JSON.stringify({ id, text }));
  await rename(destination + ".tmp", destination);
}

async function backgroundFixture(
  chat: Pick<Chat, "nativeId">,
  id: string,
  events: unknown[],
) {
  const destination = path.join(
    shell.recording + ".sessions",
    chat.nativeId + ".queue.json",
  );
  await writeFile(destination + ".tmp", JSON.stringify({ id, events }));
  await rename(destination + ".tmp", destination);
}

test("Managed Codex omits only agent callback narration across live delivery and replay", async ({}, info) => {
  const opening = "The invented task is acknowledged.";
  await shell.startManagedCodex({ messengerActivityFinal: opening });
  const workspace = await shell.create("Invented agent callback");
  const chat = await shell.newChat(workspace, "codex");
  const view = () => transcript(chat);
  const composer = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  await shell.send(chat.id, "Check the invented release.");
  await expect(view().getByText(opening, { exact: true })).toBeVisible();
  await expect.poll(() => status(chat.id)).toBe("ready");
  await composer().fill("An independent invented draft.");

  const callbackBody = "Invented internal callback narration.";
  const explicitNativePost = "A deliberate native update.";
  const outsidePrompt = "An invented external user prompt.";
  const outsideReply = "A reply for the external user.";
  const historicalText = "An unclassified native historical reply.";
  const nativeItem = (id: string, text: string, asynchronous = false) => ({
    type: "agentMessage",
    id,
    text,
    phase: "final_answer",
    ...(asynchronous ? { delivery: "async" } : {}),
  });
  const callback = nativeItem(
    "invented-callback-answer",
    " \n" + callbackBody + " \n",
  );
  const explicit = nativeItem(
    "invented-explicit-native-post",
    explicitNativePost,
    true,
  );
  const external = nativeItem("invented-external-answer", outsideReply);
  const historical = nativeItem("invented-untagged-answer", historicalText);
  const question = {
    ...nativeItem("invented-callback-question", ""),
    questions: [
      { title: "Which invented status?", options: ["Open", "Closed"] },
    ],
  };
  const publish = async (
    turnId: string,
    items: { method: string; params: Record<string, unknown> }[],
  ) => {
    await backgroundFixture(
      chat,
      turnId,
      [
        {
          method: "turn/started",
          params: { turn: { id: turnId, status: "inProgress" } },
        },
        ...items,
        {
          method: "turn/completed",
          params: { turn: { id: turnId, status: "completed" } },
        },
      ].map(({ method, params }) => ({
        method,
        params: { threadId: chat.nativeId, turnId, ...params },
      })),
    );
    await expect
      .poll(async () =>
        (await shell.records()).some(
          (event) =>
            event.event === "background-fixture-delivered" &&
            (event as { id?: string }).id === turnId,
        ),
      )
      .toBe(true);
    await expect.poll(() => status(chat.id)).toBe("ready");
  };
  const received = (item: object) => ({
    method: "item/completed",
    params: { item },
  });
  const agentInput = {
    method: "rawResponseItem/completed",
    params: {
      item: {
        type: "agent_message",
        author: "/root/invented-worker",
        recipient: "/root",
        content: [{ type: "text", text: "Invented agent finished." }],
      },
    },
  };
  const user = {
    type: "userMessage",
    id: "invented-external-user",
    clientId: null,
    content: [{ type: "text", text: outsidePrompt }],
  };
  const userStarted = { method: "item/started", params: { item: user } };
  await publish("invented-callback-turn", [
    agentInput,
    {
      method: "item/agentMessage/delta",
      params: { itemId: callback.id, delta: callback.text },
    },
    received(callback),
    received(explicit),
    received(question),
  ]);
  const inspected = await inspectQueuedChat(chat.id);
  const raw = inspected.messages.find(({ id }) =>
    id.endsWith("/" + callback.id),
  );
  expect(raw?.text).toBe(callback.text);
  const callbackTurnId = raw?.turnId;
  expect(
    inspected.turns?.find(({ id }) => id === callbackTurnId),
  ).toMatchObject({
    agentCallback: true,
  });
  await expect(
    view().getByText(explicitNativePost, { exact: true }),
  ).toBeVisible();
  await expect(
    view().getByText("Which invented status?", { exact: true }),
  ).toBeVisible();
  await publish("invented-external-turn", [
    agentInput,
    userStarted,
    received(external),
  ]);
  await expect(view().getByText(outsidePrompt, { exact: true })).toBeVisible();
  await expect(view().getByText(outsideReply, { exact: true })).toBeVisible();
  await publish("invented-untagged-turn", [received(historical)]);
  await expect(view().getByText(historicalText, { exact: true })).toBeVisible();
  for (const width of [1280, 640]) {
    await shell.page.setViewportSize({ width, height: 800 });
    await shell.page.screenshot({
      path: info.outputPath(`internal-callback-${width}.png`),
    });
  }
  await expect(view()).not.toContainText(callbackBody);
  await expect(composer()).toHaveValue("An independent invented draft.");

  // The timeline reconstructs canonical item IDs from the native snapshot.
  // Keep the synthetic provider's raw history consistent with the events above.
  const pathToHistory = path.join(
    shell.recording + ".sessions",
    chat.nativeId + ".json",
  );
  await shell.stop();
  const saved = readWorkspaceState(shell.data).conversations.find(
    ({ id }) => id === chat.id,
  );
  expect(saved?.turns?.find(({ id }) => id === callbackTurnId)).toMatchObject({
    agentCallback: true,
  });
  const nativeHistory = JSON.parse(await readFile(pathToHistory, "utf8"));
  nativeHistory.push(
    {
      id: "invented-callback-turn",
      status: "completed",
      items: [callback, explicit, question],
    },
    {
      id: "invented-external-turn",
      status: "completed",
      items: [user, external],
    },
    { id: "invented-untagged-turn", status: "completed", items: [historical] },
  );
  await writeFile(pathToHistory, JSON.stringify(nativeHistory));
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(view().getByText(opening, { exact: true })).toBeVisible();
  await expect(
    view().getByText(explicitNativePost, { exact: true }),
  ).toBeVisible();
  await expect(view().getByText(outsideReply, { exact: true })).toBeVisible();
  await expect(view().getByText(historicalText, { exact: true })).toBeVisible();
  await expect(view()).not.toContainText(callbackBody);
  await expect(composer()).toHaveValue("An independent invented draft.");
  expect(await shell.prompts()).toHaveLength(1);
});

test("Blank Codex finals do not occupy transcript rows on replay, restart or live delivery", async ({}, info) => {
  await shell.startManagedCodex();
  const nativeId = "codex-fixture-blank-finals";
  const history = shell.recording + ".sessions";
  const firstPost = "Check the invented configuration.";
  const firstReply = "The invented configuration is ready.";
  const nextPost = "Continue with the invented checklist.";
  const blankFinals = Array.from({ length: 13 }, (_, index) => ({
    type: "agentMessage",
    id: `blank-final-${index}`,
    phase: "final_answer",
    text: index % 2 ? " \n\t" : "",
  }));
  const userItem = (id: string, text: string) => ({
    id,
    type: "userMessage",
    content: [{ type: "text", text }],
  });
  await mkdir(history, { recursive: true });
  await writeFile(
    path.join(history, nativeId + ".json"),
    JSON.stringify([
      {
        id: "previous-turn",
        status: "completed",
        items: [
          userItem("first-user", firstPost),
          {
            id: "checked-config",
            type: "commandExecution",
            command: "echo invented-configuration",
            status: "completed",
          },
          {
            id: "first-reply",
            type: "agentMessage",
            phase: "final_answer",
            text: firstReply,
          },
          ...blankFinals,
        ],
      },
      {
        id: "next-turn",
        status: "completed",
        items: [userItem("next-user", nextPost)],
      },
    ]),
  );
  const workspace = await shell.create("Invented blank finals");
  const chat = await shell.cli<Chat>(
    "conversation",
    "resume",
    "--workspace",
    workspace,
    "--provider",
    "codex",
    "--cwd",
    shell.folders[0],
    "--native-id",
    nativeId,
  );
  const view = () => transcript(chat);
  const rows = () => view().locator(":scope > .chat-message");
  const replies = () => view().locator(":scope > .chat-message.assistant");
  const reply = () => rows().filter({ hasText: firstReply });
  const next = () => rows().filter({ hasText: nextPost });
  const capture = async (label: string) => {
    for (const width of [1280, 640]) {
      await shell.page.setViewportSize({ width, height: 800 });
      await view().evaluate((element) => {
        element.scrollTop = 0;
      });
      await shell.page.screenshot({
        path: info.outputPath(`${label}-${width}.png`),
      });
    }
  };
  await expect(next()).toBeVisible();
  expect(
    (await shell.inspect(chat.id)).messages.filter(({ id }) =>
      id.includes("/blank-final-"),
    ),
  ).toHaveLength(13);
  await capture("blank-final-replay");
  await expect(rows().locator(".message-text")).toHaveText([
    firstPost,
    firstReply,
    nextPost,
  ]);
  const firstBounds = (await reply().boundingBox())!;
  const gap =
    (await next().boundingBox())!.y - firstBounds.y - firstBounds.height;
  console.log("blank-final-replay gap px", gap);
  expect(gap).toBeCloseTo(22, 1);

  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  await composer.fill("Preserve this invented draft.");
  const turnId = "invented-live-blank-turn";
  const nativeEvent = (method: string, payload: Record<string, unknown>) => ({
    method,
    params: { threadId: nativeId, turnId, ...payload },
  });
  const liveReply = {
    type: "agentMessage",
    id: "live-visible-reply",
    phase: "final_answer",
  };
  await backgroundFixture({ nativeId }, "blank-started", [
    nativeEvent("turn/started", { turn: { id: turnId, status: "inProgress" } }),
    ...blankFinals
      .slice(0, 2)
      .flatMap((item) => [
        nativeEvent("item/started", { item }),
        nativeEvent("item/completed", { item }),
      ]),
    nativeEvent("item/started", { item: liveReply }),
    nativeEvent("item/agentMessage/delta", {
      itemId: liveReply.id,
      delta: " \n",
    }),
  ]);
  await expect
    .poll(
      async () =>
        (await shell.inspect(chat.id)).messages.find(({ id }) =>
          id.endsWith(`/live/${nativeId}/${liveReply.id}`),
        )?.text,
    )
    .toBe(" \n");
  await capture("blank-final-live");
  await expect(replies()).toHaveCount(1);

  const arrived = "An invented reply arrived after whitespace.";
  await backgroundFixture({ nativeId }, "blank-finished", [
    nativeEvent("item/agentMessage/delta", {
      itemId: liveReply.id,
      delta: arrived,
    }),
    nativeEvent("item/completed", {
      item: { ...liveReply, text: " \n" + arrived },
    }),
    nativeEvent("turn/completed", {
      turn: { id: turnId, status: "completed" },
    }),
  ]);
  await expect(view().getByText(arrived, { exact: true })).toBeVisible();
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(replies()).toHaveCount(2);
  await expect(composer).toHaveValue("Preserve this invented draft.");
  await shell.stop();
  const saved = readWorkspaceState(shell.data).conversations.find(
    ({ id }) => id === chat.id,
  )!;
  expect(
    saved.messages.filter(({ id }) => id.includes("/blank-final-")),
  ).toHaveLength(15);
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(next()).toBeVisible();
  await expect(
    view().locator('[data-message-id*="/blank-final-"]'),
  ).toHaveCount(0);
  const commands = reply().getByRole("button", {
    name: "Codex command history",
    exact: true,
  });
  await commands.press("Enter");
  await expect(
    reply().getByRole("list", { name: "Commands for Codex" }),
  ).toContainText("echo invented-configuration");
  await shell.page.keyboard.press("Escape");
  await expect(commands).toBeFocused();
  expect(await shell.prompts()).toHaveLength(0);
});

test("A recovered detached Codex shows its explicit post time and Working history", async ({}, info) => {
  const owner = new LocalProviderOwner(shell.data);
  const command = "npm install --prefix invented-project --ignore-scripts";
  const prompt = "[hold] Inspect the invented build";
  const draft = "Keep this next invented instruction";
  const post = "Invented update while the command is still running";
  try {
    await shell.startManagedCodex({
      foregroundCommand: command,
      messengerBetweenTools: post,
    });
    const workspace = await shell.create("Invented detached chat");
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const work = () => pane().locator(".chat-work-row");
    const activeCommand = () =>
      work().getByRole("button", { name: "Working", exact: true });
    const assistant = () =>
      transcript(chat).locator(".chat-message.assistant").filter({
        hasText: post,
      });
    const calls = () =>
      transcript(chat).locator(".tool-activity, .turn-activity");
    const inspect = () =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const firstAt = Date.now();
    await shell.send(chat.id, prompt);
    await expect(assistant()).toBeVisible();
    await expect(activeCommand()).toBeVisible();
    await input().fill(draft);
    await expect
      .poll(() =>
        readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
      )
      .toContain(draft);
    const original = await inspect();
    const lastAt = Date.now();
    await shell.quitWithChoice("Leave Running");
    await shell.start();
    await expect(input()).toHaveValue(draft);
    await expect(activeCommand()).toBeVisible();
    await expect(assistant()).toBeVisible();
    await shell.page.screenshot({
      path: info.outputPath("detached-chat-current-command.png"),
    });
    expect((await inspect()).nativeId).toBe(original.nativeId);
    expect((await inspect()).detachedOwner?.generation).toBe(
      original.detachedOwner?.generation,
    );
    const message = (await inspect()).messengerMessages?.find(
      ({ text }) => text === post,
    );
    expect(message?.postedAt).toBe(
      original.messengerMessages?.find(({ id }) => id === message?.id)
        ?.postedAt,
    );
    expect(Date.parse(message?.postedAt ?? "")).toBeGreaterThanOrEqual(firstAt);
    expect(Date.parse(message?.postedAt ?? "")).toBeLessThanOrEqual(lastAt);
    await expect(assistant().locator("time")).toHaveAttribute(
      "datetime",
      message!.postedAt!,
    );
    await expect(calls()).toHaveCount(0);

    await activeCommand().focus();
    await activeCommand().press("Enter");
    await expect(
      work().getByRole("list", { name: "Current activity" }),
    ).toContainText(command);
    await shell.page.screenshot({
      path: info.outputPath("detached-chat-current-command-open.png"),
    });
    await shell.page.keyboard.press("Escape");
    await expect(activeCommand()).toBeFocused();
    await pane().getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => status(chat.id)).toBe("ready");
    await expect(calls()).toHaveCount(0);
    await expect(transcript(chat)).toContainText("Turn interrupted.");
    expect(
      (await inspect()).tools.filter(
        ({ details }) =>
          (details as { type?: string })?.type === "commandExecution",
      ),
    ).toHaveLength(1);
    await shell.stop();
    await shell.start();
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(calls()).toHaveCount(0);
    await expect(assistant().locator("time")).toHaveAttribute(
      "datetime",
      message!.postedAt!,
    );

    await shell.configureManagedCodex({
      latencyChunks: 4,
      pauseLatencyAfter: 0,
    });
    await shell.send(chat.id, "[latency-fixture] Wait for invented work");
    await expect(
      work().getByRole("status", { name: "Turn activity" }),
    ).toHaveText("Working");
    await shell.page.screenshot({
      path: info.outputPath("detached-chat-thinking.png"),
    });
    await activeCommand().click();
    await expect(
      work().getByRole("list", { name: "Current activity" }),
    ).toHaveText("No commands yet.");
    await shell.page.keyboard.press("Escape");
    await expect(calls()).toHaveCount(0);
    await expect(transcript(chat)).toContainText("Turn interrupted.");
    await expect(input()).toHaveValue(draft);
    await pane().getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(() => status(chat.id)).toBe("ready");
  } finally {
    await owner.stop();
  }
});

test("The shared work row keeps counters still when Stop disappears", async ({}, info) => {
  const options = { options: true, reasoningOptions: true };
  await shell.startManagedCodex({ ...options, backgroundActivity: true });
  const workspace = await shell.create("Invented work row");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const row = pane.locator(".chat-work-row");
  const composer = pane.locator(".composer");
  const input = composer.getByRole("textbox", { name: "Message", exact: true });
  const model = composer.getByRole("button", { name: "Model", exact: true });
  const effort = composer.getByRole("button", {
    name: "Reasoning effort",
    exact: true,
  });
  const agents = row.getByRole("button", { name: "Agents, 1 running" });
  const shells = row.getByRole("button", { name: "Shells, 1 running" });
  const stop = composer.getByRole("button", { name: "Stop", exact: true });
  const ready = () => expect.poll(() => status(chat.id)).toBe("ready");
  await expect(row).toHaveCount(0);
  await shell.send(chat.id, "Start invented background checks");
  await ready();
  await expect(agents).toHaveText("Agents 1");
  await expect(shells).toHaveText("Shells 1");
  await expect(stop).toHaveCount(0);
  await expect(row.getByRole("status")).toHaveCount(0);
  await expect(model).toBeVisible();
  await expect(effort).toBeVisible();

  const command = "npm install --prefix invented-directory --ignore-scripts";
  const steps = [
    "Check the invented release before installing dependencies.",
    "Prepare the invented update check after the command starts.",
  ];
  const workCommentary = "I’m checking the invented package before the update.";
  await shell.configureManagedCodex({
    ...options,
    foregroundCommand: command,
    workPlan: steps,
    workCommentary,
    messengerBetweenTools: "Invented status from the agent",
    extraTools: 1,
    toolCommands: ["git clone https://example.invalid/invented"],
  });
  await shell.send(chat.id, "[hold] Prepare the invented release");
  const work = row.getByRole("status", { name: "Turn activity" });
  const calls = row.getByRole("button", { name: "Working", exact: true });
  await expect(work).toHaveText("Working");
  await expect(calls).toBeVisible();
  await expect(row.locator(".chat-work-clock")).toHaveText(/\d+s/);
  await expect(row).not.toContainText("invented-directory");
  await expect(stop).toBeVisible();
  await expect
    .poll(async () => text(await shell.inspect(chat.id)))
    .toContain(workCommentary);
  await expect(transcript(chat)).not.toContainText(workCommentary);
  await expect(transcript(chat).locator(".turn-progress")).toHaveCount(0);
  await expect(transcript(chat)).not.toContainText("Worked for");
  await expect(transcript(chat).locator(".turn-activity")).toHaveCount(0);
  const agentPost = transcript(chat)
    .locator(".chat-message.assistant")
    .filter({ hasText: "Invented status from the agent" });
  await expect(agentPost).toBeVisible();
  const chatState = await shell.cli<ConversationState>(
    "conversation",
    "inspect",
    "--id",
    chat.id,
  );
  const recordedPost = chatState.messengerMessages?.find(
    ({ text }) => text === "Invented status from the agent",
  );
  expect(recordedPost?.postedAt).toBeDefined();
  await expect(agentPost.locator("time")).toHaveAttribute(
    "datetime",
    recordedPost!.postedAt,
  );

  await input.fill("Invented draft in the same composer");
  await shell.page.screenshot({
    path: info.outputPath("messenger-work-running.png"),
  });
  await calls.focus();
  await calls.press("Enter");
  const list = row.getByRole("list", { name: "Current activity" });
  await expect(list.getByRole("listitem")).toHaveText([
    workCommentary,
    steps[0],
    /npm install --prefix invented-directory --ignore-scripts.*Running/,
    steps[1],
    /git clone https:\/\/example\.invalid\/invented.*Completed/,
  ]);
  await expect(transcript(chat)).not.toContainText(steps[0]);
  await expect(list).not.toContainText(
    /Invented (plan explanation|pending step|stale step|private|partial|final|interactive|hidden child|status from the agent)|Fixture detail/,
  );
  expect(
    Math.abs((await list.boundingBox())!.x - (await calls.boundingBox())!.x),
  ).toBeLessThanOrEqual(1);
  expect((await list.boundingBox())!.width).toBe(480);
  await list.focus();
  await shell.page.screenshot({
    path: info.outputPath("messenger-work-calls.png"),
  });
  await shell.page.keyboard.press("Escape");
  await expect(list).toHaveCount(0);
  await expect(calls).toBeFocused();
  const clickEmptyTranscript = () =>
    transcript(chat).click({ position: { x: 4, y: 4 } });
  await calls.click();
  await list.click();
  await expect(list).toBeVisible();
  await shells.click();
  const shellList = row.getByRole("list", { name: "Background shells" });
  await expect(shellList).toBeVisible();
  await expect(list).toHaveCount(0);
  await calls.click();
  await expect(list).toBeVisible();
  await expect(shellList).toHaveCount(0);
  await clickEmptyTranscript();
  await expect(list).toHaveCount(0);
  await expect(stop).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("messenger-work-calls-dismissed.png"),
  });

  await shell.page.setViewportSize({ width: 640, height: 800 });
  await expect(calls).toBeVisible();
  await expect(stop).toBeVisible();
  const controls = [agents, shells, model, effort];
  const before = await Promise.all(
    controls.map((control) => control.boundingBox()),
  );
  const inputBounds = (await input.boundingBox())!;
  const rowBounds = (await row.boundingBox())!;
  expect(rowBounds.y + rowBounds.height).toBeLessThan(inputBounds.y);
  for (const control of before) {
    expect(control!.x).toBeGreaterThanOrEqual(inputBounds.x);
    expect(control!.x + control!.width).toBeLessThanOrEqual(
      inputBounds.x + inputBounds.width,
    );
  }
  await shell.page.screenshot({
    path: info.outputPath("messenger-work-running-narrow.png"),
  });
  await shell.page.setViewportSize({ width: 380, height: 800 });
  await calls.click();
  await expect(list).toBeVisible();
  expect((await list.boundingBox())!.width).toBe(
    (await row.boundingBox())!.width - 16,
  );
  await shell.page.screenshot({
    path: info.outputPath("messenger-working-380.png"),
  });
  await calls.press("Escape");
  await expect(calls).toBeFocused();
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await stop.focus();
  await stop.press("Enter");
  await ready();
  await expect(work).toHaveCount(0);
  await expect(calls).toHaveCount(0);
  await expect(stop).toHaveCount(0);
  await expect(input).toHaveValue("Invented draft in the same composer");
  expect(
    (await shell.records()).filter(
      ({ message }) => message?.method === "turn/interrupt",
    ),
  ).toHaveLength(1);
  for (const [index, control] of controls.entries()) {
    const after = (await control.boundingBox())!;
    expect(Math.abs(after.x - before[index]!.x)).toBeLessThanOrEqual(1);
    expect(Math.abs(after.y - before[index]!.y)).toBeLessThanOrEqual(1);
  }
  await shell.page.screenshot({
    path: info.outputPath("messenger-work-background-narrow.png"),
  });
  const agentHistory = row.getByRole("list", { name: "Background agents" });
  const shellHistory = row.getByRole("list", { name: "Background shells" });
  for (const [trigger, history] of [
    [agents, agentHistory],
    [shells, shellHistory],
  ]) {
    await trigger.click();
    await expect(history).toBeVisible();
    await clickEmptyTranscript();
    await expect(history).toHaveCount(0);
  }
  await agents.click();
  await expect(agentHistory).toBeVisible();
  await shells.click();
  await expect(agentHistory).toHaveCount(0);
  await expect(shellHistory).toBeVisible();
  await model.click();
  await expect(shellHistory).toHaveCount(0);
  const choices = shell.page.getByRole("dialog", { name: "Actions" });
  await expect(choices).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(choices).toHaveCount(0);
  await expect(model).toBeFocused();
  await shells.click();
  await expect(shellHistory).toBeVisible();

  await backgroundFixture(chat, "work-counters-finished", [
    {
      method: "item/completed",
      params: {
        threadId: "invented-child",
        turnId: "child-turn",
        item: {
          type: "commandExecution",
          id: "invented-shell",
          status: "completed",
          exitCode: 0,
        },
      },
    },
    {
      method: "item/completed",
      params: {
        threadId: chat.nativeId,
        turnId: "turn-1",
        item: {
          type: "subAgentActivity",
          id: "child-done",
          kind: "completed",
          agentThreadId: "invented-child",
        },
      },
    },
  ]);
  await expect(row).toHaveCount(0);
});

for (const selection of ["defaults", "explicit", "unavailable"] as const) {
  test(`Switching providers preserves the Codex draft and ${selection} choices`, async ({}, info) => {
    const profileOptions = {
      options: true,
      reasoningOptions: true,
      multipleModels: true,
      alternateReasoning: true,
      configuredDraftModel: "fixture-model",
      configuredDraftReasoning: "medium",
    };
    await shell.startManagedCodex(profileOptions);
    const workspace = await shell.create("Invented provider switches");
    await shell.command("New chat");
    const paneId = (await shell.workspace(workspace)).activePaneId;
    const pane = () => shell.pane(paneId);
    const button = (name: string) =>
      pane().getByRole("button", { name, exact: true });
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const model = () => button("Model");
    const effort = () => button("Reasoning effort");
    const choose = async (control: string, value: string) => {
      await button(control).click();
      await shell.page
        .getByRole("dialog", { name: "Actions", exact: true })
        .getByRole("button", { name: value, exact: true })
        .click();
      await expect(button(control)).toBeFocused();
    };
    const body = "Keep this invented note through the provider switch.";
    await input().fill(body);
    await input().evaluate((element: HTMLTextAreaElement) =>
      element.setSelectionRange(3, 10),
    );
    await expect(model()).toHaveText("Fixture model");
    await expect(effort()).toHaveText("Medium");
    if (selection !== "defaults") {
      await choose("Model", "Alternate fixture");
      await expect(model()).toHaveAttribute("aria-busy", "false");
      await expect(model()).toHaveText("Alternate fixture");
      await choose("Reasoning effort", "Extra high");
      await expect(effort()).toHaveAttribute("aria-busy", "false");
      await expect(effort()).toHaveText("Extra high");
    }

    await choose("Provider", "Claude Code");
    await expect(input()).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    await expect(input()).toHaveValue(body);
    if (selection !== "defaults") {
      await shell.stop();
      await shell.start();
      await expect(input()).toHaveAttribute(
        "placeholder",
        "Message Claude Code...",
      );
      await expect(input()).toHaveValue(body);
    }
    await shell.configureManagedCodex({
      ...profileOptions,
      multipleModels: selection !== "unavailable",
      draftModelDelayMs: 1200,
      ...(selection === "unavailable" && { boundModelDelayMs: 250 }),
    });
    await choose("Provider", "Codex");
    await expect(input()).toHaveAttribute("placeholder", "Message Codex...");
    await expect(input()).toHaveValue(body);
    if (selection === "defaults") {
      expect(await model().innerText()).toBe("Fixture model");
      expect(await effort().innerText()).toBe("Medium");
      expect(
        await input().evaluate((element: HTMLTextAreaElement) => [
          element.selectionStart,
          element.selectionEnd,
        ]),
      ).toEqual([3, 10]);
    }
    await expect(model()).toHaveText(
      selection === "explicit" ? "Alternate fixture" : "Fixture model",
    );
    await expect(effort()).toHaveText(
      selection === "explicit" ? "Extra high" : "Medium",
    );
    if (selection === "defaults") {
      const recorded = (event: string) =>
        shell
          .records()
          .then((rows) => rows.filter((entry) => entry.event === event));
      const savedProvider = async () =>
        (await shell.cli<AppState>("state")).workspaces.find(
          (entry) => entry.id === workspace,
        )?.chatDrafts?.[paneId]?.provider;
      await choose("Provider", "Claude Code");
      await expect.poll(savedProvider).toBe("claude");
      await shell.configureManagedCodex({
        ...profileOptions,
        modelDisplayName: "Obsolete fixture model",
        holdDraftModelReply: true,
      });
      await choose("Provider", "Codex");
      await expect.poll(savedProvider).toBe("codex");
      await expect
        .poll(async () => (await recorded("draft-model-list-held")).length)
        .toBe(1);
      const older = (await recorded("draft-model-list-held"))[0];
      const menu = shell.page.getByRole("dialog", {
        name: "Actions",
        exact: true,
      });
      const defaultChoice = menu.getByRole("button", {
        name: "Use provider default",
        exact: true,
      });
      await model().click();
      await expect(defaultChoice).toBeVisible();
      await expect(
        menu.getByRole("button", { name: "Fixture model", exact: true }),
      ).toBeVisible();
      await shell.page.screenshot({
        path: info.outputPath("provider-switch-warm-model-menu.png"),
      });
      await shell.page.keyboard.press("Escape");
      await expect(model()).toBeFocused();
      await effort().press("Enter");
      await expect(defaultChoice).toBeVisible();
      await expect(
        menu.getByRole("button", { name: "Medium", exact: true }),
      ).toBeVisible();
      await shell.page.keyboard.press("Escape");
      await expect(effort()).toBeFocused();
      await choose("Provider", "Claude Code");
      await expect.poll(savedProvider).toBe("claude");
      await expect(model()).not.toHaveText("Obsolete fixture model");
      await shell.configureManagedCodex({
        ...profileOptions,
        modelDisplayName: "Current fixture model",
      });
      await choose("Provider", "Codex");
      await expect(model()).toHaveText("Current fixture model");
      await writeFile(shell.recording + ".draft-model-release", "");
      await expect
        .poll(async () =>
          (await recorded("draft-model-list-replied")).some(
            ({ pid }) => pid === older.pid,
          ),
        )
        .toBe(true);
      await expect(model()).toHaveText("Current fixture model");
      await expect(effort()).toHaveText("Medium");
      await expect(button("Provider")).toBeFocused();
      await expect(input()).toHaveValue(body);
    }
    expect(await shell.prompts()).toHaveLength(0);
    await shell.page.screenshot({
      path: info.outputPath(`provider-switch-${selection}.png`),
    });
    await input().press(`${modifier}+Enter`);
    await expect.poll(async () => (await shell.prompts()).length).toBe(1);
    const first = (await shell.prompts())[0]!;
    expect(first.message?.method).toBe("turn/start");
    expect(first.message?.params).toMatchObject({
      input: [{ type: "text", text: body }],
    });
    expect(first.message?.params?.model).toBe(
      selection === "explicit" ? "fixture-alternate" : undefined,
    );
    expect(first.message?.params?.effort).toBe(
      selection === "explicit" ? "xhigh" : undefined,
    );
  });
}

test("An equivalent new local Codex draft opens with owner-checked choices", async ({}, info) => {
  const defaults = {
    options: true,
    reasoningOptions: true,
    multipleModels: true,
    alternateReasoning: true,
    draftFileAuth: true,
  };
  const held = { ...defaults, holdDraftModelReply: true };
  await shell.startManagedCodex(defaults);
  const workspace = await shell.create("Invented warm drafts");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  await shell.page.evaluate(() => {
    const snapshots = new Map<string, string | undefined>();
    const capture = globalThis as unknown as {
      draftedModelSeed: typeof snapshots;
    };
    capture.draftedModelSeed = snapshots;
    window.cod.onState((state) => {
      const workspace = state.workspaces.find(
        ({ id }) => id === state.activeWorkspaceId,
      );
      const pane = workspace?.panes.find(
        ({ id }) => id === workspace.activePaneId,
      );
      if (
        pane?.kind !== "document" ||
        !pane.draftChat ||
        snapshots.has(pane.id)
      )
        return;
      const seed = state.localDraftOptionsSeed;
      snapshots.set(
        pane.id,
        seed?.paneId === pane.id ? seed.options.current.model : undefined,
      );
    });
  });
  const open = async (target = workspace) => {
    await shell.command("New chat");
    const paneId = (await shell.workspace(target)).activePaneId;
    const pane = shell.pane(paneId);
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeFocused();
    return {
      id: paneId,
      input,
      model: pane.getByRole("button", { name: "Model", exact: true }),
      effort: pane.getByRole("button", {
        name: "Reasoning effort",
        exact: true,
      }),
    };
  };
  const firstPaint = (id: string) =>
    shell.page.evaluate((id) => {
      const capture = globalThis as unknown as {
        draftedModelSeed: Map<string, string | undefined>;
      };
      return [
        capture.draftedModelSeed.has(id),
        capture.draftedModelSeed.get(id) ?? null,
      ];
    }, id);
  const gate = shell.recording + ".draft-model-release";
  const nativeHolds = async () =>
    (await shell.records()).filter(
      ({ event }) => event === "draft-model-list-held",
    );
  const first = await open();
  await expect(first.model).toHaveText("Fixture model");
  await expect(first.effort).toHaveText("Medium");
  await expect.poll(() => firstPaint(first.id)).toEqual([true, null]);
  await first.input.fill("Keep this invented previous draft");
  await expect
    .poll(() => readWorkspaceChatDraftBody(shell.data, workspace, first.id))
    .toContain("Keep this invented previous draft");

  await shell.configureManagedCodex({
    ...held,
    modelDisplayName: "Refreshed fixture model",
  });
  const second = await open();
  expect(second.id).not.toBe(first.id);
  await expect.poll(nativeHolds).toHaveLength(1);
  await expect
    .poll(() => firstPaint(second.id))
    .toEqual([true, "fixture-model"]);
  await expect(second.model).toHaveText("Fixture model");
  await expect(second.effort).toHaveText("Medium");
  await second.model.press("Enter");
  const menu = shell.page.getByRole("dialog", { name: "Actions", exact: true });
  await expect(
    menu.getByRole("button", { name: "Fixture model", exact: true }),
  ).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("warm-new-codex-draft.png"),
  });
  await shell.page.keyboard.press("Escape");
  await expect(second.model).toBeFocused();
  await writeFile(gate, "");
  await expect(second.model).toHaveText("Refreshed fixture model");
  await shell.configureManagedCodex({
    ...defaults,
    modelDisplayName: "Refreshed fixture model",
  });
  const pick = async (trigger: Locator, name: string) => {
    await trigger.press("Enter");
    await menu.getByRole("button", { name, exact: true }).click();
  };
  await pick(second.model, "Alternate fixture");
  await expect(second.model).toHaveText("Alternate fixture");
  await pick(second.effort, "Extra high");
  await expect(second.effort).toHaveText("Extra high");
  await second.input.fill("Invented next exact send");
  expect(await shell.prompts()).toHaveLength(0);
  await second.input.press(`${modifier}+Enter`);
  await expect.poll(async () => (await shell.prompts()).length).toBe(1);
  expect((await shell.prompts())[0]?.message?.params).toMatchObject({
    input: [{ type: "text", text: "Invented next exact send" }],
    model: "fixture-alternate",
    effort: "xhigh",
  });

  await unlink(gate);
  await writeFile(
    path.join(shell.environment.CODEX_HOME, "auth.json"),
    '{"auth_mode":"apikey","OPENAI_API_KEY":"invented-file-key"}',
  );
  await shell.configureManagedCodex({
    ...held,
    modelDisplayName: "Current account model",
  });
  const third = await open();
  expect(third.id).not.toBe(second.id);
  await expect.poll(nativeHolds).toHaveLength(2);
  await expect.poll(() => firstPaint(third.id)).toEqual([true, null]);
  await expect(third.model).toHaveCount(0);
  await expect(third.effort).toHaveCount(0);
  await shell.page.screenshot({
    path: info.outputPath("cold-after-auth-change.png"),
  });
  await writeFile(gate, "");
  await expect(third.model).toHaveText("Current account model");
  await third.input.fill("Keep the account-specific draft");
  await expect
    .poll(() => readWorkspaceChatDraftBody(shell.data, workspace, third.id))
    .toContain("Keep the account-specific draft");

  await unlink(gate);
  const changedConfig = {
    ...held,
    configuredDraftModel: "fixture-alternate",
    configuredDraftReasoning: "xhigh",
  };
  await shell.configureManagedCodex(changedConfig);
  const fourth = await open();
  await expect.poll(nativeHolds).toHaveLength(3);
  await expect.poll(() => firstPaint(fourth.id)).toEqual([true, null]);
  await expect(fourth.model).toHaveCount(0);
  await writeFile(gate, "");
  await expect(fourth.model).toHaveText("Alternate fixture");
  await expect(fourth.effort).toHaveText("Extra high");

  await shell.configureManagedCodex({
    ...changedConfig,
    holdDraftModelReply: false,
  });
  const otherWorkspace = await shell.create("Invented other root");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    otherWorkspace,
    "--path",
    shell.folders[1],
  );
  const otherRootHolds = async () => {
    const records = await shell.records();
    const ownerPids = new Set(
      records
        .filter(
          ({ message }) =>
            message?.method === "config/read" &&
            message.params?.cwd === shell.folders[1],
        )
        .map(({ pid }) => pid),
    );
    return records.filter(
      ({ pid, event }) =>
        ownerPids.has(pid) && event === "draft-model-list-held",
    );
  };
  await unlink(gate);
  await shell.configureManagedCodex(changedConfig);
  const fifth = await open(otherWorkspace);
  await expect.poll(otherRootHolds).toHaveLength(1);
  await expect.poll(() => firstPaint(fifth.id)).toEqual([true, null]);
  await expect(fifth.model).toHaveCount(0);
  await writeFile(gate, "");
  await expect(fifth.model).toHaveText("Alternate fixture");
  await fifth.input.fill("Keep this other-root draft");
  await expect
    .poll(() =>
      readWorkspaceChatDraftBody(shell.data, otherWorkspace, fifth.id),
    )
    .toContain("Keep this other-root draft");

  await unlink(gate);
  await shell.configureManagedCodex({
    ...changedConfig,
    draftModelError: true,
  });
  const transient = await open(otherWorkspace);
  await expect.poll(otherRootHolds).toHaveLength(2);
  await expect
    .poll(() => firstPaint(transient.id))
    .toEqual([true, "fixture-alternate"]);
  await expect(transient.model).toHaveText("Alternate fixture");
  const transientPid = (await otherRootHolds()).at(-1)?.pid;
  await writeFile(gate, "");
  await expect
    .poll(async () =>
      (await shell.records()).some(
        ({ pid, event }) =>
          pid === transientPid && event === "draft-model-list-failed",
      ),
    )
    .toBe(true);
  await expect
    .poll(async () =>
      (await shell.records()).filter(
        ({ pid, message }) =>
          pid === transientPid && message?.method === "config/read",
      ),
    )
    .toHaveLength(2);
  await transient.model.press("Enter");
  await expect(
    menu.getByRole("button", { name: "Fixture model", exact: true }),
  ).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await transient.input.fill("Keep this draft after a transient list failure");
  await expect
    .poll(() =>
      readWorkspaceChatDraftBody(shell.data, otherWorkspace, transient.id),
    )
    .toContain("Keep this draft after a transient list failure");
  await unlink(gate);
  await shell.configureManagedCodex(changedConfig);
  const sixth = await open(otherWorkspace);
  await expect.poll(otherRootHolds).toHaveLength(3);
  await expect
    .poll(() => firstPaint(sixth.id))
    .toEqual([true, "fixture-alternate"]);
  await expect(sixth.model).toHaveText("Alternate fixture");
  await sixth.input.fill("Keep the draft during account change");
  await sixth.model.press("Enter");
  const obsolete = menu.getByRole("button", {
    name: "Fixture model",
    exact: true,
  });
  await expect(obsolete).toBeVisible();
  await obsolete.click();
  await expect(sixth.model).toHaveAttribute("aria-busy", "true");
  const beforeRotation = (await shell.cli<AppState>("state")).workspaces.find(
    ({ id }) => id === otherWorkspace,
  );
  expect(
    beforeRotation?.chatDrafts?.[sixth.id]?.initialSelection,
  ).toBeUndefined();
  await writeFile(
    path.join(shell.environment.CODEX_HOME, "auth.json"),
    '{"auth_mode":"apikey","OPENAI_API_KEY":"invented-replaced-key"}',
  );
  await shell.configureManagedCodex({
    ...changedConfig,
    holdDraftModelReply: false,
    draftModelError: true,
  });
  await writeFile(gate, "");
  await expect(menu).toBeHidden();
  await expect(sixth.model).toHaveText("Model");
  await expect(sixth.effort).toHaveText("Effort");
  await expect(shell.pane(sixth.id).getByRole("status")).toHaveText(
    /Codex configuration changed/,
  );
  await expect(sixth.input).toHaveValue("Keep the draft during account change");
  await expect(sixth.model).toBeFocused();
  const invalidated = (await shell.cli<AppState>("state")).workspaces.find(
    ({ id }) => id === otherWorkspace,
  );
  expect(invalidated?.chatDrafts?.[sixth.id]?.initialSelection).toBeUndefined();
  await shell.page.screenshot({
    path: info.outputPath("warm-after-auth-invalidation.png"),
  });
  await sixth.model.press("Enter");
  await expect(shell.pane(sixth.id).getByRole("status")).toHaveText(
    /Could not load Codex choices/,
  );
  await expect(menu).toBeHidden();
  await expect(sixth.model).toHaveText("Model");
  await expect(sixth.input).toHaveValue("Keep the draft during account change");
  expect(await shell.prompts()).toHaveLength(1);
});

test("A local Codex draft refreshes the picker when config changes during discovery", async ({}, info) => {
  const defaults = {
    options: true,
    reasoningOptions: true,
    multipleModels: true,
    alternateReasoning: true,
    draftFileAuth: true,
  };
  await shell.startManagedCodex(defaults);
  const workspace = await shell.create("Invented Codex account rotation");
  for (const folder of shell.folders)
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      folder,
    );
  const open = async () => {
    await shell.command("New chat");
    const paneId = (await shell.workspace(workspace)).activePaneId;
    const pane = shell.pane(paneId);
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    await expect(input).toBeFocused();
    return {
      paneId,
      pane,
      input,
      model: pane.getByRole("button", { name: "Model", exact: true }),
      effort: pane.getByRole("button", {
        name: "Reasoning effort",
        exact: true,
      }),
    };
  };
  const initial = await open();
  await expect(initial.model).toHaveText("Fixture model");
  await initial.input.fill("Keep this independent preceding draft");
  await expect
    .poll(() =>
      readWorkspaceChatDraftBody(shell.data, workspace, initial.paneId),
    )
    .toContain("independent preceding draft");
  const menu = shell.page.getByRole("dialog", {
    name: "Actions",
    exact: true,
  });
  const gate = shell.recording + ".draft-model-release";
  const holds = async () =>
    (await shell.records()).filter(
      ({ event }) => event === "draft-model-list-held",
    );
  // A changed file-auth identity prevents this draft from taking the warm seed.
  await writeFile(
    path.join(shell.environment.CODEX_HOME, "auth.json"),
    '{"auth_mode":"apikey","OPENAI_API_KEY":"invented-cold-account"}',
  );
  await shell.configureManagedCodex({
    ...defaults,
    holdDraftModelReply: true,
  });
  const draft = await open();
  const body = "Retain this invented draft";
  await draft.input.fill(body);
  await expect.poll(holds).toHaveLength(1);
  await expect(draft.model).toHaveCount(0);
  await draft.input.evaluate((node) => {
    const pixels = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==",
      ),
      (byte) => byte.charCodeAt(0),
    );
    const data = new DataTransfer();
    data.items.add(new File([pixels], "invented.png", { type: "image/png" }));
    node.dispatchEvent(
      new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
    );
  });
  await expect(draft.pane.locator(".composer-images img")).toHaveCount(1);
  const freshModel = "Current fixture model";
  await shell.configureManagedCodex({
    ...defaults,
    configuredDraftModel: "fixture-model",
    configuredDraftReasoning: "high",
    modelDisplayName: freshModel,
  });
  await writeFile(gate, "");
  await expect(menu).toBeHidden();
  await expect(draft.model).toHaveText(freshModel);
  await expect(draft.effort).toHaveText("High");
  await expect(draft.input).toHaveValue(`${body}[Image 1]`);
  await expect(draft.pane.getByText(/Codex configuration changed/)).toHaveCount(
    0,
  );
  expect(await shell.prompts()).toHaveLength(0);
  expect((await shell.workspace(workspace)).activePaneId).toBe(draft.paneId);
  await draft.model.press("Enter");
  await expect(
    menu.getByRole("button", { name: freshModel, exact: true }),
  ).toBeVisible();
  await expect(
    menu.getByRole("button", { name: "Fixture model", exact: true }),
  ).toHaveCount(0);
  await shell.page.screenshot({
    path: info.outputPath("codex-picker-cold-rotation.png"),
  });
  await menu
    .getByRole("button", { name: "Alternate fixture", exact: true })
    .click();
  await expect(draft.model).toHaveText("Alternate fixture");
  await expect(draft.pane.locator(".composer-images img")).toHaveCount(1);
  await draft.effort.press("Enter");
  await menu.getByRole("button", { name: "Extra high", exact: true }).click();
  await expect(draft.effort).toHaveText("Extra high");
  await draft.input.press(`${modifier}+Enter`);
  await expect.poll(async () => (await shell.prompts()).length).toBe(1);
  expect((await shell.prompts())[0]?.message?.params).toMatchObject({
    input: [
      expect.objectContaining({ type: "text", text: `${body}[Image 1]` }),
      { type: "text", text: "[Image 1]" },
      expect.objectContaining({ type: "image" }),
    ],
    model: "fixture-alternate",
    effort: "xhigh",
  });
});

test("Codex draft choices open when native config keys arrive in a different order", async ({}, info) => {
  await shell.startManagedCodex({
    options: true,
    reasoningOptions: true,
    multipleModels: true,
    draftFileAuth: true,
    configuredDraftModel: "fixture-model",
    configuredDraftReasoning: "high",
    draftConfigChangesKeyOrder: true,
  });
  const workspace = await shell.create("Invented Codex config order");
  await shell.command("New chat");
  const paneId = (await shell.workspace(workspace)).activePaneId;
  const pane = shell.pane(paneId);
  const model = pane.getByRole("button", { name: "Model", exact: true });
  await expect(model).toHaveText("Fixture model");
  await expect(
    pane.getByRole("button", { name: "Reasoning effort" }),
  ).toHaveText("High");
  const rejected = await shell.page.evaluate(
    async ({ workspace, paneId }) => {
      try {
        await window.cod.invoke({
          op: "conversation.draft-option",
          workspace,
          paneId,
          expectedProvider: "codex",
          expectedDraftAuthority: "invented-obsolete-preview",
          option: "model",
          value: "fixture-alternate",
        });
        return false;
      } catch (cause) {
        return String(cause).includes("Codex configuration changed");
      }
    },
    { workspace, paneId },
  );
  expect(rejected).toBe(true);
  const saved = (await shell.cli<AppState>("state")).workspaces.find(
    ({ id }) => id === workspace,
  );
  expect(saved?.chatDrafts?.[paneId]?.initialSelection).toBeUndefined();
  await expect(model).toHaveText("Fixture model");
  await model.press("Enter");
  const menu = shell.page.getByRole("dialog", { name: "Actions", exact: true });
  await expect(
    menu.getByRole("button", { name: "Fixture model", exact: true }),
  ).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("codex-picker-config-order.png"),
  });
  await menu
    .getByRole("button", { name: "Alternate fixture", exact: true })
    .click();
  await expect(model).toHaveText("Alternate fixture");
  expect(await shell.prompts()).toHaveLength(0);
});

test("Composer choice menus keep the Cod appearance beside a live browser", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "Cross-view keyboard and captures use isolated X11",
  );
  await shell.startManagedCodex({
    options: true,
    reasoningOptions: true,
    multipleModels: true,
  });
  const workspace = await shell.create("Composer menus");
  const chat = await shell.newChat(workspace, "codex");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await shell.command("New chat");
  const draft = (await shell.workspace(workspace)).activePaneId;
  const execute = promisify(execFile);
  const nativeKey = (key: string) => execute("xdotool", ["key", key]);
  const focus = (id: string) =>
    shell.cli("pane", "focus", "--workspace", workspace, "--id", id);
  const snapshot = (dialog: Element) => ({
    top: dialog.getBoundingClientRect().top,
    bottom: dialog.getBoundingClientRect().bottom,
    rows: [...dialog.querySelectorAll("button")].map((row) => {
      const style = getComputedStyle(row);
      return {
        label: row.getAttribute("aria-label"),
        selected: row.getAttribute("aria-pressed"),
        checked: row.querySelector(".choice-check") !== null,
        font: style.font,
        height: row.getBoundingClientRect().height,
      };
    }),
    focused: document.activeElement?.getAttribute("aria-label"),
  });
  const overlay = () =>
    shell.app!.evaluate(async ({ BrowserWindow }, inspect) => {
      for (const view of BrowserWindow.getAllWindows()[0].contentView
        .children) {
        if (!view.getVisible() || !("webContents" in view)) continue;
        const contents = view.webContents as Electron.WebContents;
        if (!contents.getURL().endsWith("/address-overlay.html")) continue;
        return (await contents.executeJavaScript(`(() => {
          const dialog = document.querySelector("dialog.context-menu:modal");
          return dialog && (${inspect})(dialog);
        })()`)) as ReturnType<typeof snapshot> | null;
      }
      return null;
    }, snapshot.toString());
  const capture = async (name: string) => {
    const png = await shell.app!.evaluate(
      async ({ BrowserWindow, desktopCapturer, screen }) => {
        const [display] = await desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: screen.getPrimaryDisplay().size,
        });
        return display.thumbnail
          .crop(BrowserWindow.getAllWindows()[0].getContentBounds())
          .toPNG()
          .toString("base64");
      },
    );
    await writeFile(info.outputPath(name + ".png"), Buffer.from(png, "base64"));
  };
  const cases = [
    { id: draft, label: "Provider", file: "draft-provider" },
    { id: draft, label: "Model", file: "draft-model" },
    { id: draft, label: "Reasoning effort", file: "draft-effort" },
    { id: chat.paneId, label: "Model", file: "chat-model" },
    { id: chat.paneId, label: "Reasoning effort", file: "chat-effort" },
  ];
  const trigger = (id: string, label: string) =>
    shell.pane(id).getByRole("button", { name: label, exact: true });
  const baselines = new Map<string, ReturnType<typeof snapshot>["rows"]>();
  const draftInput = shell
    .pane(draft)
    .getByRole("textbox", { name: "Message", exact: true });
  await draftInput.fill("Keep the invented draft");
  for (const { id, label, file } of cases) {
    await focus(id);
    const button = trigger(id, label);
    await expect(button).toBeEnabled();
    await button.focus();
    await button.press("Enter");
    const rows = shell.page.getByRole("dialog", {
      name: "Actions",
      exact: true,
    });
    const menu = await rows.evaluate(snapshot);
    expect(
      menu.rows.some((row) => row.selected === "true" && row.checked),
    ).toBe(true);
    baselines.set(file, menu.rows);
    if (file === "draft-model" || file === "draft-effort")
      await shell.page.screenshot({
        path: info.outputPath(file + "-without-browser.png"),
      });
    await shell.page.keyboard.press("Escape");
    await expect(button).toBeFocused();
  }

  const split = await shell.cli<{ paneId: string }>(
    "pane",
    "split",
    "--workspace",
    workspace,
    "--id",
    draft,
    "--direction",
    "right",
  );
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      "<!doctype html><title>Invented browser</title><p>Invented browser page</p>",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Missing browser fixture address");
    const browser = await shell.cli<{ id: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      `http://127.0.0.1:${address.port}/menu-fixture`,
      "--source-pane",
      split.paneId,
      "--focus",
      "true",
    );
    const browserVisible = async () =>
      (
        await shell.cli<{ visible: boolean }>(
          "browser",
          "inspect",
          "--id",
          browser.id,
        )
      ).visible;
    await expect.poll(browserVisible).toBe(true);
    for (const { id, label, file } of cases) {
      await focus(id);
      const button = trigger(id, label);
      await button.focus();
      await button.press("Enter");
      await expect
        .poll(overlay, { timeout: 2500 })
        .not.toBeNull()
        .catch(async (error) => {
          await capture(file + "-missing-overlay");
          throw error;
        });
      const menu = (await overlay())!;
      expect(menu.rows).toEqual(baselines.get(file));
      expect(menu.bottom).toBeLessThanOrEqual(
        Math.ceil((await button.boundingBox())!.y),
      );
      await expect.poll(browserVisible).toBe(true);
      await capture(file + "-with-browser");
      if (file === "draft-model") {
        await shell.page.evaluate(() =>
          window.cod.shellMenu({ x: 0, y: 0 }, [], {
            fontFamily: "sans-serif",
            fontSize: "13px",
          }),
        );
        await expect.poll(overlay).toBeNull();
        await expect(button).toBeFocused();
        await button.press("Enter");
        await expect.poll(overlay).not.toBeNull();
      }
      const first = menu.focused;
      await nativeKey("Down");
      await expect.poll(async () => (await overlay())?.focused).not.toBe(first);
      if (file === "chat-effort") {
        const current = (await overlay())!.focused!;
        await nativeKey("Return");
        await expect(button).toHaveText(current);
      } else {
        await nativeKey("Escape");
      }
      await expect.poll(overlay).toBeNull();
      await expect(button).toBeFocused();
    }
  } finally {
    await nativeKey("Escape");
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  await focus(draft);
  await expect(draftInput).toHaveValue("Keep the invented draft");
});

test("Composer options align in a draft and an existing chat at both interface sizes", async ({}, info) => {
  const longModel = "Fixture model with a deliberately long readable name";
  await shell.startManagedCodex({
    options: true,
    reasoningOptions: true,
    configuredDraftModel: "fixture-model",
    configuredDraftReasoning: "medium",
    modelDisplayName: longModel,
  });
  const workspace = await shell.create("Composer control geometry");
  await shell.command("New chat");
  const draft = shell.pane((await shell.workspace(workspace)).activePaneId);
  const check = async (pane: Locator, phase: string) => {
    const model = pane.getByRole("button", { name: "Model", exact: true });
    const effort = pane.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    await expect(model).toHaveText(longModel);
    await expect(effort).toHaveText("Medium");
    for (const [fontSize, width, height] of [
      [14, 1280, 800],
      [13, 1280, 800],
      [13, 760, 680],
    ]) {
      await shell.cli(
        "settings",
        "update",
        "--values",
        JSON.stringify({ "ui.fontSize": fontSize }),
      );
      await shell.app!.evaluate(
        ({ BrowserWindow }, [width, height]) =>
          BrowserWindow.getAllWindows()[0].setContentSize(width, height),
        [width, height],
      );
      await expect
        .poll(() => shell.page.evaluate(() => innerWidth))
        .toBe(width);
      if (width === 760) {
        await shell.cli("group", "toggle-split", "--workspace", workspace);
        await expect
          .poll(
            async () => (await pane.locator(".composer").boundingBox())!.width,
          )
          .toBeLessThan(380);
      }
      await expect(pane.locator(".composer-actions")).toHaveCSS(
        "font-size",
        `${fontSize - 2}px`,
      );
      const geometry = (button: Locator) =>
        button.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          const caption = element.querySelector("span")!;
          const text = document.createRange();
          text.selectNodeContents(caption);
          const chevron = element.querySelector("svg")!.getBoundingClientRect();
          return {
            y: rect.y,
            height: rect.height,
            textTop: text.getBoundingClientRect().top,
            chevronTop: chevron.top,
            chevronBottom: chevron.bottom,
            buttonRight: rect.right,
            captionRight: caption.getBoundingClientRect().right,
            captionWidth: caption.clientWidth,
            textWidth: caption.scrollWidth,
          };
        });
      const [a, b] = await Promise.all([geometry(model), geometry(effort)]);
      await shell.page.screenshot({
        path: info.outputPath(`composer-${phase}-${fontSize}-${width}.png`),
      });
      expect(a.y).toBeCloseTo(b.y);
      expect(a.height).toBeCloseTo(b.height);
      expect(a.textTop).toBeCloseTo(b.textTop);
      expect(a.chevronTop).toBeCloseTo(b.chevronTop);
      expect(a.chevronBottom).toBeCloseTo(b.chevronBottom);
      expect(a.captionRight).toBeLessThan(a.buttonRight);
      expect(b.captionRight).toBeLessThan(b.buttonRight);
      expect(b.captionWidth).toBeGreaterThanOrEqual(b.textWidth);
      const composer = (await pane.locator(".composer").boundingBox())!;
      expect(b.buttonRight).toBeLessThanOrEqual(composer.x + composer.width);
    }
    await model.press("Enter");
    const menu = shell.page.getByRole("dialog", {
      name: "Actions",
      exact: true,
    });
    await expect(menu).toBeVisible();
    await shell.page.keyboard.press("Escape");
    await expect(model).toBeFocused();
    await expect(menu).toHaveCount(0);
    await shell.cli("group", "toggle-split", "--workspace", workspace);
  };
  const input = draft.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("An invented draft with a retained selection");
  await input.evaluate((element: HTMLTextAreaElement) =>
    element.setSelectionRange(3, 9),
  );
  await check(draft, "draft");
  await expect(input).toHaveValue(
    "An invented draft with a retained selection",
  );
  expect(
    await input.evaluate((element: HTMLTextAreaElement) => [
      element.selectionStart,
      element.selectionEnd,
    ]),
  ).toEqual([3, 9]);
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "An invented message for the composer");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(transcript(chat)).toContainText(
    "An invented message for the composer",
  );
  await check(shell.pane(chat.paneId), "chat");
});

test("Active composer aligns choice labels, glyphs and adjacent controls", async ({}, info) => {
  const codex = {
    options: true,
    multipleModels: true,
    reasoningOptions: true,
    modelDisplayName: "GPT-6.2-Sol",
  };
  await shell.startManagedCodex({ ...codex, backgroundActivity: true });
  await shell.cli("settings", "update", "--values", '{"ui.fontSize":13}');
  const workspace = await shell.create("Composer alignment fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const row = pane.locator(".composer-actions");
  const workRow = pane.locator(".chat-work-row");
  const model = row.getByRole("button", { name: "Model", exact: true });
  const effort = row.getByRole("button", {
    name: "Reasoning effort",
    exact: true,
  });
  const agents = workRow.getByRole("button", {
    name: "Agents, 1 running",
    exact: true,
  });
  const shells = workRow.getByRole("button", {
    name: "Shells, 1 running",
    exact: true,
  });
  const stop = row.getByRole("button", { name: "Stop", exact: true });
  await expect(model).toHaveText("GPT-6.2-Sol");
  await expect(effort).toHaveText("Medium");
  await shell.send(chat.id, "Start one invented background agent");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(agents).toBeVisible();
  await expect(shells).toBeVisible();
  await backgroundFixture(chat, "composer-shell-finished", [
    {
      method: "item/completed",
      params: {
        threadId: "invented-child",
        turnId: "child-turn",
        item: {
          type: "commandExecution",
          id: "invented-shell",
          status: "completed",
          exitCode: 0,
        },
      },
    },
  ]);
  await expect(shells).toHaveCount(0);

  await shell.configureManagedCodex(codex);
  await shell.send(chat.id, "Show active controls [hold]");
  await expect(stop).toBeVisible();
  await expect(agents).toHaveText("Agents 1");
  await expect(model).toBeDisabled();
  await expect(effort).toBeDisabled();
  await expect(row).toHaveCSS("font-size", "11px");
  await shell.page.screenshot({
    path: info.outputPath("active-composer-full.png"),
  });
  await row.screenshot({
    path: info.outputPath("active-composer-toolbar.png"),
  });
  const measured = await row.evaluate((toolbar) => {
    const canvas = document.createElement("canvas");
    const metrics = canvas.getContext("2d")!;
    const top = toolbar.getBoundingClientRect().top;
    const baseline = (text: Element) => {
      const font = getComputedStyle(text);
      metrics.font = `${font.fontWeight} ${font.fontSize} ${font.fontFamily}`;
      const range = document.createRange();
      range.selectNode(text.firstChild!);
      return (
        range.getBoundingClientRect().top -
        top +
        metrics.measureText(text.textContent ?? "").fontBoundingBoxAscent
      );
    };
    const paintedCenter = (shape: SVGGraphicsElement) => {
      const box = shape.getBBox();
      return (
        new DOMPoint(
          box.x + box.width / 2,
          box.y + box.height / 2,
        ).matrixTransform(shape.getScreenCTM()!).y - top
      );
    };
    const label = (selector: string) => toolbar.querySelector(selector)!;
    const glyph = (selector: string) =>
      paintedCenter(toolbar.querySelector<SVGGraphicsElement>(selector)!);
    const workRow = toolbar
      .closest(".chat-body")!
      .querySelector(".chat-work-row")!;
    return {
      baselines: {
        provider: baseline(label(":scope > span:first-child")),
        model: baseline(label(".composer-choice-model .ui-button-label")),
        effort: baseline(label(".composer-choice-reasoning .ui-button-label")),
      },
      workBaselines: {
        working: baseline(
          workRow.querySelector('[aria-label="Turn activity"]')!,
        ),
        agents: baseline(
          workRow.querySelector('[data-focus-key="background:agent"]')!,
        ),
      },
      centers: {
        model: glyph(".composer-choice-model svg > path"),
        effort: glyph(".composer-choice-reasoning svg > path"),
        stop: glyph('button[aria-label="Stop"] svg > rect'),
      },
      cssPixels: window.devicePixelRatio,
    };
  });
  await writeFile(
    info.outputPath("active-composer-geometry.json"),
    JSON.stringify(measured, null, 2),
  );
  const spread = (measure: Record<string, number>) => {
    const values = Object.values(measure);
    return Math.max(...values) - Math.min(...values);
  };

  await stop.focus();
  await stop.press("Enter");
  await expect.poll(() => status(chat.id)).toBe("ready");
  for (const [trigger, name] of [
    [model, "model"],
    [effort, "effort"],
  ] as const) {
    await trigger.focus();
    await trigger.press("Enter");
    const menu = shell.page.getByRole("dialog", { name: "Actions" });
    await expect(menu).toBeVisible();
    await shell.page.screenshot({
      path: info.outputPath(`composer-${name}-menu.png`),
    });
    await shell.page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  }
  expect(spread(measured.baselines)).toBeLessThanOrEqual(0.5);
  expect(spread(measured.workBaselines)).toBeLessThanOrEqual(1);
  expect(spread(measured.centers)).toBeLessThanOrEqual(0.5);
});

test("Codex late background results preserve the parent reply, composer and native continuation", async ({}, info) => {
  const modelLabel = "Fixture model with a deliberately long readable name";
  await shell.startManagedCodex({
    backgroundActivity: true,
    options: true,
    reasoningOptions: true,
    modelDisplayName: modelLabel,
    messengerActivityFinal: "Tests are running in the background.",
  });
  const workspace = await shell.create("Background checks");
  await shell.cli("settings", "update", "--values", '{"ui.fontSize":13}');
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const agents = pane.locator('[data-focus-key="background:agent"]');
  const shells = pane.locator('[data-focus-key="background:command"]');
  const agentList = pane.getByRole("list", { name: "Background agents" });
  const shellList = pane.getByRole("list", { name: "Background shells" });
  await expect(agents).toHaveCount(0);
  await expect(shells).toHaveCount(0);
  await shell.send(chat.id, "Check the fixture in a child");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(transcript(chat)).toContainText(
    "Tests are running in the background.",
  );
  await expect(agents).toHaveAccessibleName("Agents, 1 running");
  await expect(shells).toHaveAccessibleName("Shells, 1 running");
  await expect(agents).toHaveText("Agents 1");
  await expect(shells).toHaveText("Shells 1");
  await expect(pane.locator(".composer-background svg")).toHaveCount(0);
  await expect(agents).toHaveCSS("color", "rgb(133, 183, 255)");
  const model = pane.getByRole("button", { name: "Model", exact: true });
  await expect(model).toHaveText(modelLabel);
  const composerBounds = await pane.locator(".composer").boundingBox();
  const agentsBounds = await agents.boundingBox();
  const shellsBounds = await shells.boundingBox();
  expect(Math.abs(shellsBounds!.y - agentsBounds!.y)).toBeLessThanOrEqual(1);
  expect(agentsBounds!.y + agentsBounds!.height).toBeLessThan(
    composerBounds!.y,
  );
  await expect(agentList).toBeHidden();
  await agents.focus();
  await agents.press("Enter");
  await expect(agentList).toBeVisible();
  await expect(agents).toHaveAttribute("aria-expanded", "true");
  await expect(shells).toHaveAttribute("aria-expanded", "false");
  await expect(agentList).toContainText("/root/checker");
  await expect(agentList).not.toContainText("echo test checks");
  await expect(agentList).not.toContainText("unrelated work");
  await shells.click();
  await expect(agentList).toBeHidden();
  await expect(shellList).toBeVisible();
  await expect(agents).toHaveAttribute("aria-expanded", "false");
  await expect(shells).toHaveAttribute("aria-expanded", "true");
  await expect(shells).toHaveCSS("color", "rgb(133, 183, 255)");
  await expect(shellList).toContainText("echo test checks");
  await expect(shellList.getByRole("listitem")).toHaveCount(1);
  const list = shellList;
  await shell.page.screenshot({
    path: test.info().outputPath("background-counts.png"),
  });
  await expect
    .poll(() =>
      list.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(
          document.elementFromPoint(
            x + width / 2,
            y + Math.min(height / 2, 10),
          ),
        );
      }),
    )
    .toBe(true);
  const close = await shell.raw("workspace", "close", "--id", workspace);
  expect(close.code).not.toBe(0);
  expect(close.stderr).toContain("Workspace has running agents or terminals");
  await shell.page.setViewportSize({ width: 390, height: 650 });
  const composer = await pane.locator(".composer").boundingBox();
  const counts = await shells.boundingBox();
  expect(counts!.x + counts!.width).toBeLessThanOrEqual(
    composer!.x + composer!.width,
  );
  await expect(list).toBeVisible();
  await shell.page.screenshot({
    path: test.info().outputPath("background-activity-narrow.png"),
  });
  await shell.page.setViewportSize({ width: 1280, height: 800 });
  await shells.press("Escape");
  await expect(shells).toBeFocused();
  await expect(shellList).toBeHidden();
  await agents.click();
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Keep this unrelated draft");

  const child = "invented-child";
  const childResult = {
    method: "item/completed",
    params: {
      threadId: child,
      turnId: "child-turn",
      item: {
        type: "agentMessage",
        id: "child-result",
        phase: "final_answer",
        text: "Invented child result",
      },
    },
  };
  const childDone = {
    method: "item/completed",
    params: {
      threadId: chat.nativeId,
      turnId: "turn-1",
      item: {
        type: "subAgentActivity",
        id: "child-done",
        kind: "completed",
        agentThreadId: child,
      },
    },
  };
  const retainedError =
    "src/invented-release.ts:18:7  Unexpected unused variable `notes`.\n" +
    "Invented failed shell output that wraps without clipping " +
    "wrap-this-retained-shell-line-even-when-it-has-no-spaces";
  const commandDone = {
    method: "item/completed",
    params: {
      threadId: child,
      turnId: "child-turn",
      item: {
        type: "commandExecution",
        id: "invented-shell",
        status: "failed",
        aggregatedOutput: retainedError,
        exitCode: 1,
      },
    },
  };
  await backgroundFixture(chat, "shell-done", [commandDone, commandDone]);
  await expect(shells).toHaveCount(0);
  await expect(shellList).toHaveCount(0);
  await expect(agentList).toBeVisible();
  await expect(input).toBeFocused();

  const secondCommandId = "second-shell";
  await backgroundFixture(chat, "second-shell-started", [
    {
      method: "item/started",
      params: {
        threadId: child,
        turnId: "child-turn",
        item: {
          type: "commandExecution",
          id: secondCommandId,
          command: "echo additional checks",
          status: "inProgress",
        },
      },
    },
  ]);
  await expect(shells).toHaveText("Shells 1");
  await expect(shells).toHaveAttribute("aria-expanded", "false");
  await expect(agentList).toBeVisible();
  await shells.click();
  await expect(shellList.getByRole("listitem")).toHaveCount(2);
  await expect(shellList.getByRole("listitem").first()).toContainText(
    "echo additional checks",
  );
  const failedCommand = shellList.getByRole("button", {
    name: "echo test checks",
    exact: true,
  });
  const failedRow = shellList.getByRole("listitem").filter({
    has: shell.page.getByRole("button", {
      name: "echo test checks",
      exact: true,
    }),
  });
  const output = failedRow.locator("pre");
  await expect(failedRow).toContainText(/Failed · \d+s · Exit 1/);
  await expect(
    shellList.getByRole("button", {
      name: "echo additional checks",
      exact: true,
    }),
  ).toHaveCount(0);
  await expect(output).toBeHidden();
  expect((await shellList.boundingBox())!.width).toBe(320);
  await shell.page.screenshot({
    path: info.outputPath("shells-retained-collapsed.png"),
  });
  await tabTo(shell.page, failedCommand);
  await shell.page.keyboard.press("Space");
  await expect(failedCommand).toHaveAttribute("aria-expanded", "true");
  await expect(output).toHaveText(retainedError);
  await expect(output).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("shells-retained-output.png"),
  });
  await tabTo(shell.page, output);
  await shell.page.keyboard.press("Escape");
  await expect(output).toBeHidden();
  await expect(failedCommand).toBeFocused();
  await shell.page.keyboard.press("Escape");
  await expect(shellList).toHaveCount(0);
  await expect(shells).toBeFocused();
  await shells.press("Enter");
  await expect(output).toBeHidden();
  await failedCommand.click();
  await expect(output).toBeVisible();
  await shell.page.setViewportSize({ width: 380, height: 800 });
  expect((await shellList.boundingBox())!.width).toBe(320);
  await shell.page.screenshot({
    path: info.outputPath("shells-retained-output-380.png"),
  });
  await failedCommand.click();
  await expect(output).toBeHidden();
  await shell.page.screenshot({
    path: info.outputPath("shells-retained-collapsed-380.png"),
  });
  await shell.page.setViewportSize({ width: 1280, height: 800 });
  await shellList.focus();
  await expect(shellList).toBeFocused();
  await backgroundFixture(chat, "second-shell-done", [
    {
      ...commandDone,
      params: {
        ...commandDone.params,
        item: { ...commandDone.params.item, id: secondCommandId },
      },
    },
  ]);
  await expect(shells).toHaveCount(0);
  await expect(shellList).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Keep this unrelated draft");
  await shell.page.setViewportSize({ width: 390, height: 650 });
  await shell.page.screenshot({
    path: test.info().outputPath("background-no-live-shell-narrow.png"),
  });
  await shell.page.setViewportSize({ width: 1280, height: 800 });
  await agents.click();
  await agentList.focus();

  await backgroundFixture(chat, "child-done", [
    childResult,
    childDone,
    childDone,
  ]);
  await expect(agents).toHaveCount(0);
  await expect(shells).toHaveCount(0);
  await expect(agentList).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Keep this unrelated draft");

  await expect
    .poll(async () => (await inspectQueuedChat(chat.id)).turns?.length)
    .toBe(1);
  await input.focus();

  const turn = { id: "native-continuation", status: "inProgress" };
  await backgroundFixture(chat, "native-continuation", [
    { method: "turn/started", params: { threadId: chat.nativeId, turn } },
    {
      method: "item/completed",
      params: {
        threadId: chat.nativeId,
        turnId: turn.id,
        item: {
          type: "agentMessage",
          id: "native-follow-up",
          phase: "final_answer",
          text: "Native follow-up kept.",
        },
      },
    },
    {
      method: "turn/completed",
      params: {
        threadId: chat.nativeId,
        turn: { ...turn, status: "completed" },
      },
    },
  ]);
  await expect(transcript(chat)).toContainText("Native follow-up kept.");
  await expect
    .poll(async () => (await inspectQueuedChat(chat.id)).turns?.length)
    .toBe(2);
  const state = await inspectQueuedChat(chat.id);
  expect(
    state.messages.filter((message) => message.role === "user"),
  ).toHaveLength(1);
  expect(state.backgroundActivities).toHaveLength(3);
  expect(state.backgroundActivities).toContainEqual(
    expect.objectContaining({
      kind: "agent",
      state: "completed",
      result: "Invented child result",
    }),
  );
  await expect(input).toBeFocused();
  await shell.page.screenshot({
    path: test.info().outputPath("background-activity.png"),
  });
});

test("Escape dismisses chat controls before stopping only the focused response", async ({}, info) => {
  const codex = {
    options: true,
    reasoningOptions: true,
    modelDisplayName: "Fixture model with a deliberately long readable name",
  };
  await shell.startManagedCodex(codex);
  const workspace = await shell.create("Scoped Escape");
  await shell.cli("settings", "update", "--values", '{"ui.fontSize":13}');
  const other = await shell.newChat(workspace, "codex");
  await shell.send(other.id, "[hold] companion turn");
  await expect.poll(() => status(other.id)).toBe("working");
  await shell.configureManagedCodex({ ...codex, backgroundActivity: true });
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  await shell.cli("conversation", "show", "--id", chat.id);
  await shell.send(chat.id, "Prepare the activity fixture");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const agent = pane.getByRole("button", { name: "Agents, 1 running" });
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  await expect(agent).toBeVisible();
  const group = (await shell.workspace(workspace)).groups[0].id;
  await shell.page.evaluate((request) => window.cod.invoke(request), {
    op: "group.split",
    workspace,
    id: group,
    paneId: chat.paneId,
    direction: "right",
  });
  await expect(shell.pane(other.paneId)).toBeVisible();
  await expect(pane).toBeVisible();
  await shell.configureManagedCodex(codex);
  await shell.send(chat.id, "[hold] focused turn");
  await expectHiddenNativeReply(chat, "STREAM [hold] focused turn");
  await expect.poll(() => status(other.id)).toBe("working");
  const interrupts = async () =>
    (await shell.records()).filter(
      (record) => record.message?.method === "turn/interrupt",
    );

  await input.fill("Invented unsent draft");
  await shell.page.keyboard.press(`${modifier}+Shift+P`);
  const commands = shell.page.getByRole("dialog", { name: "Command palette" });
  await expect(commands).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(commands).toBeHidden();
  await expect(input).toBeFocused();
  await shell.overview();
  await expect(
    shell.page.getByRole("dialog", { name: "Overview" }),
  ).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(input).toBeFocused();

  await shell.page.keyboard.press(`${modifier}+F`);
  const find = shell.page.getByRole("textbox", {
    name: "Find in current content",
  });
  await expect(find).toBeFocused();
  await input.focus();
  await shell.page.keyboard.press("Escape");
  await expect(find).toBeHidden();
  await expect(input).toBeFocused();
  await agent.click();
  const agents = pane.getByRole("list", { name: "Background agents" });
  await expect(agents).toBeVisible();
  await agents.focus();
  await shell.page.screenshot({
    path: info.outputPath("background-mixed-working.png"),
  });
  await shell.page.setViewportSize({ width: 760, height: 680 });
  const model = pane.getByRole("button", { name: "Model", exact: true });
  const stop = pane.getByRole("button", { name: "Stop", exact: true });
  const effort = pane.getByRole("button", {
    name: "Reasoning effort",
    exact: true,
  });
  const effortCaption = effort.locator(".ui-button-label");
  await expect(effortCaption).toHaveText("Medium");
  expect(
    await effortCaption.evaluate((element) => element.scrollWidth),
  ).toBeLessThanOrEqual((await effortCaption.boundingBox())!.width + 1);
  const composer = await input.boundingBox();
  const popover = await agents.boundingBox();
  expect(popover!.y + popover!.height).toBeLessThan(composer!.y);
  const controls = await Promise.all([
    model.boundingBox(),
    agent.boundingBox(),
    stop.boundingBox(),
  ]);
  for (const control of controls) {
    expect(control!.x).toBeGreaterThanOrEqual(composer!.x);
    expect(control!.x + control!.width).toBeLessThanOrEqual(
      composer!.x + composer!.width,
    );
  }
  expect(Math.abs(controls[0]!.y - controls[2]!.y)).toBeLessThanOrEqual(1);
  await shell.page.screenshot({
    path: info.outputPath("background-mixed-working-narrow.png"),
  });
  await shell.page.setViewportSize({ width: 1280, height: 800 });
  await shell.page.keyboard.press("Escape");
  await expect(agents).toBeHidden();
  await expect(agent).toBeFocused();

  await input.focus();
  await input.evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        isComposing: true,
      }),
    ),
  );
  await input.evaluate((element) =>
    element.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        repeat: true,
      }),
    ),
  );
  expect(await interrupts()).toHaveLength(0);
  await expect.poll(() => status(chat.id)).toBe("working");

  await shell.page.keyboard.press("Escape");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect
    .poll(async () =>
      (await interrupts()).map((record) => record.message?.params?.threadId),
    )
    .toEqual([chat.nativeId]);
  await expect.poll(() => status(other.id)).toBe("working");
  await expect(input).toHaveValue("Invented unsent draft");
  await expect(input).toBeFocused();
});

test("Codex restores and reactivates only confirmed running children", async ({}, info) => {
  const child = "invented-reviewer";
  const staleChild = "invented-stale-child";
  const foreignChild = "unrelated-helper";
  const row = (id: string, type: string, foreign = false) => ({
    id,
    foreign,
    agentNickname: id,
    status: { type },
  });
  await shell.startManagedCodex({
    childThreads: [row(child, "idle"), row(foreignChild, "active", true)],
  });
  const workspace = await shell.create("Reused checks");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Invented parent work");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const pane = shell.pane(chat.paneId);
  const agents = pane.locator('[data-focus-key="background:agent"]');
  const list = pane.getByRole("list", { name: "Background agents" });
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Keep this invented draft");
  const change = (threadId: string, type: string) => ({
    method: "thread/status/changed",
    params: { threadId, status: { type } },
  });
  const activity = (id: string, kind: string, agentThreadId = child) => ({
    method: "item/completed",
    params: {
      threadId: chat.nativeId,
      turnId: "parent-turn",
      item: { type: "subAgentActivity", id, kind, agentThreadId },
    },
  });
  const wait = {
    method: "item/completed",
    params: {
      threadId: chat.nativeId,
      turnId: "parent-turn",
      item: {
        type: "collabAgentToolCall",
        id: "invented-wait",
        tool: "wait",
        status: "completed",
        senderThreadId: chat.nativeId,
        receiverThreadIds: [],
        agentsStates: {},
      },
    },
  };
  const scopedRequests = async () =>
    (await shell.records()).filter(
      ({ message }) => message?.method === "thread/list",
    );
  const inspector = () =>
    shell.cli(
      "conversation",
      "native-inspect",
      "--id",
      chat.id,
      "--section",
      "agents",
    );
  const publish = async (id: string, events: unknown[]) => {
    await backgroundFixture(chat, id, events);
    await expect
      .poll(async () =>
        (await shell.records()).some(
          (event) =>
            event.event === "background-fixture-delivered" &&
            (event as { id?: string }).id === id,
        ),
      )
      .toBe(true);
  };

  await publish("queued-only", [
    activity("queue-review", "interacted"),
    change(foreignChild, "active"),
    wait,
  ]);
  await expect.poll(async () => (await scopedRequests()).length).toBe(1);
  expect((await scopedRequests())[0].message?.params).toMatchObject({
    parentThreadId: chat.nativeId,
    includedThreadIds: [child],
    limit: 1,
  });
  expect(await inspector()).toMatchObject({
    entries: [{ id: child, detail: `idle - ${child}` }],
  });
  await expect(agents).toHaveCount(0);

  await publish("first-running-turn", [change(child, "active")]);
  await expect(agents).toHaveAccessibleName("Agents, 1 running");
  await expect(input).toBeFocused();
  await agents.click();
  await expect(list).toContainText(child);
  await list.focus();
  await publish("first-idle", [change(child, "idle")]);
  await expect(agents).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await expect(input).toBeFocused();

  await publish("second-running-turn", [
    // Global status may arrive before the parent interaction is rendered.
    change(child, "active"),
    activity("followup-review", "interacted"),
    activity("late-prior-completion", "completed"),
    change(foreignChild, "active"),
    wait,
  ]);
  await expect(agents).toHaveText("Agents 1");
  await expect(input).toHaveValue("Keep this invented draft");
  expect(await scopedRequests()).toHaveLength(2);
  await agents.click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await shell.page.screenshot({
    path: info.outputPath("reactivated-child.png"),
  });
  await publish("second-idle", [change(child, "idle")]);
  await expect(agents).toHaveCount(0);

  await shell.stop();
  await shell.configureManagedCodex({
    childThreads: [
      row(child, "active"),
      row(staleChild, "active"),
      row(foreignChild, "active", true),
    ],
    childChangesBeforeList: [{ threadId: staleChild, status: "idle" }],
  });
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  const reopenedAgents = shell
    .pane(chat.paneId)
    .locator('[data-focus-key="background:agent"]');
  await expect(reopenedAgents).toHaveText("Agents 1");
  const scope = (await scopedRequests()).at(-1)?.message?.params;
  expect(scope).toMatchObject({ parentThreadId: chat.nativeId });
  expect(scope).not.toHaveProperty("sourceKinds");
  expect(scope).not.toHaveProperty("includedThreadIds");
  expect((await inspectQueuedChat(chat.id)).backgroundActivities).toEqual([
    expect.objectContaining({ id: child, kind: "agent", state: "running" }),
  ]);
  await publish("resumed-controller-unloads-child", [
    change(child, "notLoaded"),
  ]);
  await expect(reopenedAgents).toHaveCount(0);
  expect((await inspectQueuedChat(chat.id)).backgroundActivities).toEqual([
    expect.objectContaining({ id: child, state: "unknown" }),
  ]);
});

test("Codex preserves live child badges when a restored activity list is full", async ({}, info) => {
  const children = ["invented-child-a", "invented-child-b", "invented-child-c"];
  await shell.startManagedCodex({
    childThreads: children.map((id) => ({
      id,
      agentNickname: id,
      status: { type: "active" },
    })),
  });
  const workspace = await shell.create("Invented full agent activity");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Start invented work");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const pane = shell.pane(chat.paneId);
  const badge = pane.locator('[data-focus-key="background:agent"]');
  const runningChildren = async () =>
    ((await inspectQueuedChat(chat.id)).backgroundActivities ?? [])
      .filter(({ kind, state }) => kind === "agent" && state === "running")
      .map(({ id }) => id);
  const start = children.map((agentThreadId) => ({
    method: "item/completed",
    params: {
      threadId: chat.nativeId,
      turnId: "invented-parent-turn",
      item: {
        type: "subAgentActivity",
        id: `start-${agentThreadId}`,
        kind: "started",
        agentThreadId,
      },
    },
  }));
  const command = (index: number) =>
    ["inProgress", "completed"].map((state) => ({
      method: state === "completed" ? "item/completed" : "item/started",
      params: {
        threadId: children[2],
        turnId: "invented-child-turn",
        item: {
          id: `invented-command-${index}`,
          type: "commandExecution",
          status: state,
          command: "invented command",
        },
      },
    }));
  await backgroundFixture(chat, "fill-invented-activity", [
    ...start,
    ...Array.from({ length: 61 }, (_, index) => command(index)).flat(),
  ]);
  await expect
    .poll(
      async () =>
        (await inspectQueuedChat(chat.id)).backgroundActivities?.length,
    )
    .toBe(64);
  await expect(badge).toHaveAccessibleName("Agents, 3 running");
  await expect.poll(runningChildren).toEqual(children);
  await backgroundFixture(
    chat,
    "complete-invented-activity-before-restart",
    children.map((threadId) => ({
      method: "thread/status/changed",
      params: { threadId, status: { type: "idle" } },
    })),
  );
  await expect.poll(runningChildren).toEqual([]);

  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  const reopenedBadge = shell
    .pane(chat.paneId)
    .locator('[data-focus-key="background:agent"]');
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect.poll(runningChildren).toEqual(children);
  await expect(reopenedBadge).toHaveAccessibleName("Agents, 3 running");

  await backgroundFixture(chat, "continue-invented-activity", [
    ...command(61),
    ...command(62),
  ]);
  await expect
    .poll(async () =>
      (await inspectQueuedChat(chat.id)).backgroundActivities?.some(({ id }) =>
        id.endsWith("/invented-command-62"),
      ),
    )
    .toBe(true);
  const native = await shell.cli<{ entries: { id: string; detail: string }[] }>(
    "conversation",
    "native-inspect",
    "--id",
    chat.id,
    "--section",
    "agents",
  );
  expect(
    native.entries
      .filter(({ detail }) => detail.startsWith("active - "))
      .map(({ id }) => id),
  ).toEqual(children);
  expect(await runningChildren()).toEqual(children);
  const retained = (await inspectQueuedChat(chat.id)).backgroundActivities!;
  expect(retained).toHaveLength(64);
  expect(retained).not.toContainEqual(
    expect.objectContaining({ id: `${children[2]}/invented-command-0` }),
  );
  await expect(reopenedBadge).toHaveAccessibleName("Agents, 3 running");
  await shell.page.screenshot({
    path: info.outputPath("live-agents-after-terminal-churn.png"),
  });

  await backgroundFixture(chat, "explicit-child-statuses", [
    {
      method: "thread/status/changed",
      params: { threadId: children[0], status: { type: "idle" } },
    },
    {
      method: "thread/status/changed",
      params: { threadId: children[1], status: { type: "notLoaded" } },
    },
  ]);
  await expect.poll(runningChildren).toEqual([children[2]]);
  await expect(reopenedBadge).toHaveAccessibleName("Agents, 1 running");
});

test("Codex running background state becomes unknown on restart", async () => {
  await shell.startManagedCodex({ backgroundActivity: "legacy" });
  const workspace = await shell.create("Interrupted checks");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Check the fixture");
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect
    .poll(
      async () =>
        (await inspectQueuedChat(chat.id)).backgroundActivities?.length,
    )
    .toBe(3);
  await expect(
    shell.pane(chat.paneId).getByRole("button", { name: "Agents, 1 running" }),
  ).toBeVisible();
  await expect(
    shell.pane(chat.paneId).getByRole("button", { name: "Shells, 2 running" }),
  ).toBeVisible();
  await backgroundFixture(chat, "legacy-child-done", [
    {
      method: "turn/completed",
      params: {
        threadId: "invented-child",
        turn: { id: "child-turn", status: "completed" },
      },
    },
  ]);
  await expect(
    shell.pane(chat.paneId).locator('[data-focus-key="background:agent"]'),
  ).toHaveCount(0);
  await expect(
    shell.pane(chat.paneId).getByRole("button", { name: "Shells, 2 running" }),
  ).toHaveText("Shells 2");
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  const pane = shell.pane(chat.paneId);
  await expect(
    pane.locator('[data-focus-key="background:command"]'),
  ).toHaveCount(0);
  await expect(
    pane.getByRole("list", { name: "Background shells" }),
  ).toHaveCount(0);
  await expect(pane.locator('[data-focus-key="background:agent"]')).toHaveCount(
    0,
  );
  expect(
    (await inspectQueuedChat(chat.id)).backgroundActivities?.map(
      (item) => item.state,
    ),
  ).toEqual(["completed", "unknown", "unknown"]);
});

test("Queued Codex turns update the transcript and attention without stealing focus", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Queued completions");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Initial turn");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const before = await inspectQueuedChat(chat.id);
  const other = await shell.newChat(workspace, "codex");
  await queueFixture(chat, "job-one", "Job finished externally");
  await expect.poll(() => status(chat.id)).toBe("working");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("DONE Job finished externally");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const after = await inspectQueuedChat(chat.id);
  expect(after.completionRevision).toBe((before.completionRevision ?? 0) + 1);
  expect(after.turns).toHaveLength((before.turns?.length ?? 0) + 1);
  expect(
    after.messages.filter(
      (m) => m.role === "user" && m.text === "Job finished externally",
    ),
  ).toHaveLength(1);
  expect(
    after.messages.filter(
      (m) => m.role === "user" && m.text === "Initial turn",
    ),
  ).toHaveLength(1);
  expect(after.turns?.at(-1)?.outcome).toBe("completed");
  expect(after.tools.at(-1)?.turnId).toBe(after.turns?.at(-1)?.id);
  expect((await shell.workspace(workspace)).activePaneId).toBe(other.paneId);
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(transcript(chat)).toContainText("DONE Job finished externally");
  await shell.page.screenshot({
    path: test.info().outputPath("queued-turn-visible.png"),
  });
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(transcript(chat)).toContainText("DONE Job finished externally");
});

async function textFromInspection(id: string) {
  return text(await inspectQueuedChat(id));
}

test("Queued Codex turns retain permission and interruption controls", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Queued permission");
  const chat = await shell.newChat(workspace, "codex");
  await queueFixture(chat, "approval", "External approval [approve]");
  await expect.poll(() => status(chat.id)).toBe("waiting");
  const pending = await inspectQueuedChat(chat.id);
  expect(pending.pendingPermissions).toHaveLength(1);
  const result = await shell.raw(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    "Must not overlap",
  );
  expect(result.code).toBe(0);
  expect(
    (await inspectQueuedChat(chat.id)).queuedMessages?.map((m) => m.text),
  ).toEqual(["Must not overlap"]);
  expect(
    (await inspectQueuedChat(chat.id)).messages.some(
      (m) => m.role === "user" && m.text === "Must not overlap",
    ),
  ).toBe(false);
  await shell.cli(
    "conversation",
    "permission",
    "--id",
    chat.id,
    "--request-id",
    pending.pendingPermissions[0].id,
    "--option-id",
    "deny",
  );
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect(transcript(chat)).toContainText("DENIED External approval");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("DONE Must not overlap");
  await expect
    .poll(async () => (await inspectQueuedChat(chat.id)).queuedMessages?.length)
    .toBe(0);
  const revision = (await inspectQueuedChat(chat.id)).completionRevision;
  await queueFixture(chat, "held", "External hold [hold]");
  await expect.poll(() => status(chat.id)).toBe("working");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect.poll(() => status(chat.id)).toBe("ready");
  expect((await inspectQueuedChat(chat.id)).turns?.at(-1)?.outcome).toBe(
    "cancelled",
  );
  expect((await inspectQueuedChat(chat.id)).completionRevision).toBe(revision);
  await shell.send(chat.id, "Normal follow-up");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("DONE Normal follow-up");
});

function inspectQueuedChat(id: string) {
  return shell.cli<ConversationState>("conversation", "inspect", "--id", id);
}

test("Codex tool result CLI targets an idle chat, preserves its draft and restores native activity", async () => {
  await shell.startManagedCodex({ probeManagedIdleToolFinal: true });
  const final = "Invented explicit tool result conclusion";
  const workspace = await shell.create("Result destination");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const item = () =>
    pane()
      .locator(".tool-activity")
      .filter({ hasText: "Tool result · fixture.file_check" });
  await composer().fill("Keep this draft");
  const other = await shell.create("Other workspace");
  const output = "-- first invented result\nsecond line";
  const receipt = await shell.cli(
    "conversation",
    "send-tool-result",
    "--id",
    chat.id,
    "--name",
    "file_check",
    "--namespace",
    "fixture",
    "--output",
    output,
  );
  expect(receipt).toEqual({
    id: chat.id,
    status: "accepted",
    nativeTurnId: "turn-1",
  });
  expect((await shell.cli<AppState>("state")).activeWorkspaceId).toBe(other);
  await expect.poll(() => status(chat.id)).toBe("ready");
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue("Keep this draft");
  await expect(transcript(chat)).toContainText(final);
  await expect(transcript(chat)).not.toContainText("Tool result received.");
  await expect(item()).toHaveCount(0);
  const saved = await inspectQueuedChat(chat.id);
  expect(saved.tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        phase: "completed",
        details: expect.objectContaining({
          type: "functionCallOutput",
          namespace: "fixture",
          name: "file_check",
          output,
        }),
      }),
    ]),
  );
  expect(saved.messages.map((message) => message.role)).toEqual(["assistant"]);
  const turn = saved.turns?.at(-1);
  expect(turn?.messengerCompletion).toEqual({
    inputId: turn?.acceptedInputId,
    state: "covered",
  });
  const requests = await shell.prompts();
  expect(requests).toHaveLength(1);
  expect(requests[0].message?.params).toMatchObject({
    threadId: chat.nativeId,
    input: [],
    additionalContext: { "cod-messenger": { kind: "application" } },
    toolOutput: {
      name: "file_check",
      namespace: "fixture",
      output,
      retain: true,
    },
  });
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(item()).toHaveCount(0);
  expect((await inspectQueuedChat(chat.id)).tools).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        id: `codex/${chat.nativeId}/turn-1/result-turn-1-0`,
        phase: "completed",
        details: expect.objectContaining({ output }),
      }),
    ]),
  );
  await expect(composer()).toHaveValue("Keep this draft");
  await expect(transcript(chat)).toContainText(final);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  expect(await shell.prompts()).toHaveLength(1);
});

test("An idle detached Codex tool result uses one managed turn and preserves the draft", async () => {
  await shell.startManagedCodex({ probeManagedIdleToolFinal: true });
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented detached tool result");
    const chat = await shell.newChat(workspace, "codex");
    const draft = "Keep the separate draft";
    const output = "Invented detached background result";
    const final = "Invented explicit tool result conclusion";
    const composer = () =>
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    await composer().fill(draft);
    await expect
      .poll(() =>
        readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
      )
      .toContain(draft);
    await shell.cli(
      "conversation",
      "send-tool-result",
      "--id",
      chat.id,
      "--name",
      "file_check",
      "--namespace",
      "fixture",
      "--output",
      output,
    );
    await expect(transcript(chat)).toContainText(final);
    await expect(transcript(chat)).not.toContainText("Tool result received.");
    await expect.poll(() => status(chat.id)).toBe("ready");
    const saved = await inspectQueuedChat(chat.id);
    expect(saved.turns).toHaveLength(1);
    const turn = saved.turns![0];
    expect(turn).toMatchObject({
      messengerOutput: true,
      acceptedInputId: turn.id,
      messengerCompletion: { inputId: turn.id, state: "covered" },
    });
    const starts = await shell.prompts();
    expect(starts).toHaveLength(1);
    expect(starts[0].message?.params).toMatchObject({
      threadId: chat.nativeId,
      input: [],
      toolOutput: {
        name: "file_check",
        namespace: "fixture",
        output,
        retain: true,
      },
    });
    await shell.stop();
    await shell.start();
    await expect(transcript(chat)).toContainText(final);
    await expect(composer()).toHaveValue(draft);
    expect((await inspectQueuedChat(chat.id)).turns?.[0]?.id).toBe(turn.id);
    expect(await shell.prompts()).toEqual(starts);
  } finally {
    await shell.stop();
    await owner.stop();
  }
});

test("Ordinary Codex sends steer without a backlog and wait behind pending posts", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Steering fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  await shell.send(chat.id, "Original task [hold]");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("STREAM Original task [hold]");
  const admitted = await inspectQueuedChat(chat.id);
  const originalPost = admitted.messages.find(
    ({ role, text }) => role === "user" && text === "Original task [hold]",
  );
  expect(originalPost?.post).toMatchObject({
    id: admitted.turns?.[0].acceptedInputId,
    postedAt: expect.any(String),
  });
  await composer.fill("First live follow-up");
  await composer.press("Enter");
  await expect(transcript(chat)).toContainText("First live follow-up");
  await expect(composer).toHaveValue("");
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=";
  await shell.cli(
    "conversation",
    "composer",
    "--workspace",
    workspace,
    "--pane-id",
    chat.paneId,
    "--text",
    "One more follow-up [Image 1]",
    "--images",
    JSON.stringify([{ data: png, mimeType: "image/png", reference: 1 }]),
  );
  await expect(composer).toHaveValue("One more follow-up [Image 1]");
  await composer.press(`${modifier}+Enter`);
  await expect(transcript(chat)).toContainText("One more follow-up");
  await expect(composer).toHaveValue("");
  await expect(composer).toBeFocused();

  const live = await inspectQueuedChat(chat.id);
  expect(live.turns).toHaveLength(1);
  expect(live.status).toBe("working");
  expect(live.queuedMessages ?? []).toHaveLength(0);
  expect(
    live.messages
      .filter((item) => item.role === "user")
      .map(({ text, turnId }) => ({ text, turnId })),
  ).toEqual(
    [
      "Original task [hold]",
      "First live follow-up",
      "One more follow-up [Image 1]",
    ].map((text) => ({ text, turnId: live.turns?.[0].id })),
  );
  const requests = (await shell.records()).filter(
    (row) => row.message?.method === "turn/steer",
  );
  expect(requests).toHaveLength(2);
  expect(requests.map((row) => row.message?.params?.expectedTurnId)).toEqual([
    "turn-1",
    "turn-1",
  ]);
  expect(requests[1]?.message?.params?.input).toEqual(
    expect.arrayContaining([
      { type: "image", url: `data:image/png;base64,${png}` },
    ]),
  );
  expect(live.messages.at(-1)?.images?.[0]?.data).toBe(png);
  await shell.send(chat.id, "Keep waiting");
  await composer.fill("Wait behind the earlier post");
  await composer.press("Enter");
  await expect(transcript(chat)).toContainText("Wait behind the earlier post");
  await expect(composer).toHaveValue("");
  await expect
    .poll(async () => (await inspectQueuedChat(chat.id)).queuedMessages?.length)
    .toBe(2);
  const waiting = await inspectQueuedChat(chat.id);
  expect(waiting.queuedMessages?.map((item) => item.text)).toEqual([
    "Keep waiting",
    "Wait behind the earlier post",
  ]);
  expect(waiting.queuedMessages?.[1]).toMatchObject({
    status: "queued",
    presentPost: true,
    post: { postedAt: expect.any(String) },
  });
  await composer.fill("Retain stale input");
  const error = await shell.page.evaluate(async (id) => {
    try {
      await window.cod.invoke({
        op: "conversation.send",
        id,
        expectedTurn: "ended-turn",
        text: "Retain stale input",
      });
      return null;
    } catch (error) {
      return String(error);
    }
  }, chat.id);
  expect(error).toContain("The selected turn has ended");
  await expect(composer).toHaveValue("Retain stale input");
  expect(await shell.prompts()).toHaveLength(1);
  expect(
    (await shell.records()).filter(
      (row) => row.message?.method === "turn/steer",
    ),
  ).toHaveLength(2);
});

test("Codex drains a confirmed unsupported follow-up after the current turn already settled", async () => {
  await shell.startManagedCodex({
    steering: "unsupported",
    holdSteeringRejection: true,
  });
  const workspace = await shell.create("Invented delayed receipt");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  const accepted = async () =>
    (await shell.prompts()).map(
      ({ message }) =>
        (message?.params?.input as Array<{ text?: string }>)?.[0]?.text,
    );
  const first = "Invented task with an approval [approve]";
  const followup = "Invented follow-up after the first turn";
  await shell.send(chat.id, first);
  const allow = pane.getByRole("button", { name: "Allow once", exact: true });
  await expect(allow).toBeVisible();
  await composer.fill(followup);
  await composer.press("Enter");
  await expect
    .poll(
      async () =>
        (await shell.records()).filter(
          ({ message }) => message?.method === "turn/steer",
        ).length,
    )
    .toBe(1);
  await allow.click();
  await expect.poll(() => status(chat.id)).toBe("ready");
  expect(await accepted()).toEqual([first]);
  await shell.configureManagedCodex({ holdSteeringRejection: false });
  await expect
    .poll(async () =>
      (await shell.records()).filter(
        ({ event }) => event === "unsupported-steer-reply",
      ),
    )
    .toMatchObject([{ code: -32601 }]);
  await expect.poll(accepted).toEqual([first, followup]);
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect
    .poll(async () => (await inspectQueuedChat(chat.id)).queuedMessages ?? [])
    .toEqual([]);
  await expect(
    transcript(chat).getByText(followup, { exact: true }),
  ).toHaveCount(1);
  await expect(composer).toHaveValue("");
});

test("Stopped Codex post actions stay below the bubble and retry one FIFO head", async ({}, info) => {
  await shell.startManagedCodex({ steering: "unsupported" });
  const workspace = await shell.create("Invented stopped posts");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const snapshot = () => inspectQueuedChat(chat.id);
  const starts = async () =>
    (await shell.prompts()).map(
      ({ message }) =>
        (message?.params?.input as Array<{ text?: string }>)?.[0]?.text,
    );
  const first = "Invented intake [hold]";
  const labels = [
    "First stopped post",
    "Cancel this post",
    "Third stopped post",
  ];
  const draft = "Keep my independent new draft";
  await shell.send(chat.id, first);
  await expect.poll(() => status(chat.id)).toBe("working");
  for (const label of labels) {
    await composer().fill(label);
    await composer().press("Enter");
    await expect(composer()).toHaveValue("");
  }
  await expect
    .poll(async () => (await snapshot()).queuedMessages?.length)
    .toBe(labels.length);
  const posts = (await snapshot()).queuedMessages!;
  expect(posts.map(({ text }) => text)).toEqual(labels);
  const row = (index: number) =>
    transcript(chat).locator(`[data-message-id="${posts[index]!.id}"]`);
  const footer = (index: number) =>
    transcript(chat).locator(
      `.chat-post-footer[data-focus-key="queued:${posts[index]!.id}"]`,
    );
  const retry = (index: number) =>
    footer(index).getByRole("button", { name: "Retry", exact: true });
  const cancel = (index: number) =>
    footer(index).getByRole("button", { name: "Cancel", exact: true });
  const bubble = (index: number) => row(index).locator(".chat-user-bubble");
  const waiting = row(0).getByRole("status");
  await expect(waiting).toHaveText("Waiting to send");
  await expectStatusBelow(bubble(0), waiting);
  await composer().fill(draft);
  await expect
    .poll(() => readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId))
    .toContain(draft);
  const initialBubble = (await bubble(0).boundingBox())!;
  await shell.page.screenshot({
    path: info.outputPath("stopped-post-waiting.png"),
  });
  await pane().getByRole("button", { name: "Stop", exact: true }).click();
  await expect
    .poll(snapshot)
    .toMatchObject({ status: "ready", queuePaused: true, queueStopped: true });
  expect(await starts()).toEqual([first]);
  await expect(footer(0).getByRole("status")).toHaveText("Paused");
  await expect(row(0).getByRole("button")).toHaveCount(0);
  await expectStatusBelow(bubble(0), footer(0));
  const pausedBubble = (await bubble(0).boundingBox())!;
  expect(pausedBubble.width).toBe(initialBubble.width);
  expect(pausedBubble.height).toBe(initialBubble.height);
  await expect(retry(1)).toHaveCount(0);
  await expect(retry(2)).toHaveCount(0);
  await tabTo(shell.page, retry(0));
  await shell.page.screenshot({
    path: info.outputPath("stopped-post-retry.png"),
  });
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await expect(retry(0)).toBeFocused();
  await expectStatusBelow(bubble(0), footer(0));
  await shell.page.screenshot({
    path: info.outputPath("stopped-post-retry-narrow.png"),
  });

  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
  await expect(retry(0)).toBeVisible();
  expect(await starts()).toEqual([first]);
  await tabTo(shell.page, cancel(1));
  await shell.page.keyboard.press("Enter");
  await expect(row(1)).toHaveCount(0);
  await expect(composer()).toBeFocused();
  await tabTo(shell.page, retry(0));
  await shell.page.keyboard.press("Enter");
  await expect.poll(starts).toEqual([first, labels[0]]);
  await expect.poll(snapshot).toMatchObject({
    status: "ready",
    queueStopped: true,
    queuedMessages: [{ id: posts[2]!.id, status: "queued" }],
  });
  await expect(composer()).toHaveValue(draft);
  await expect(composer()).toBeFocused();
  await expect(retry(2)).toBeVisible();
  await tabTo(shell.page, retry(2));
  await shell.page.keyboard.press("Enter");
  await expect.poll(starts).toEqual([first, labels[0], labels[2]]);
  await expect.poll(() => status(chat.id)).toBe("ready");
  await expect
    .poll(async () => (await snapshot()).queuedMessages ?? [])
    .toEqual([]);
  await expect(composer()).toHaveValue(draft);
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
  expect(await starts()).toEqual([first, labels[0], labels[2]]);
  const settled = await snapshot();
  expect(settled.nativeId).toBe(chat.nativeId);
  for (const index of [0, 2]) {
    expect(
      settled.messages.filter(({ post }) => post?.id === posts[index]!.id),
    ).toHaveLength(1);
    await expect(row(index)).toHaveCount(1);
  }
  await expect(row(1)).toHaveCount(0);
});

test("Detached Codex clears Sending on the exact native receipt while the turn is still working", async ({}, info) => {
  await shell.startManagedCodex({ steering: "unsupported" });
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented detached queued admission");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const read = () => inspectQueuedChat(chat.id);
    const persisted = () =>
      readWorkspaceState(shell.data).conversations.find(
        ({ id }) => id === chat.id,
      )!;
    const starts = async () =>
      (await shell.prompts()).map(
        ({ message }) =>
          (message?.params?.input as Array<{ text?: string }>)?.[0]?.text,
      );
    const first = "Invented initial task [approve]";
    const head = "Invented accepted long-running post [hold]";
    const later = "Invented next queued post";
    const draft = "Keep the separate draft across reopening";
    await shell.send(chat.id, first);
    const allow = pane().getByRole("button", { name: "Allow once" });
    await expect(allow).toBeVisible();
    for (const text of [head, later]) {
      await composer().fill(text);
      await composer().press("Enter");
      await expect(composer()).toHaveValue("");
      await expect(
        transcript(chat).getByText(text, { exact: true }),
      ).toBeVisible();
    }
    await expect
      .poll(async () => (await read()).queuedMessages?.map(({ text }) => text))
      .toEqual([head, later]);
    const queue = (await read()).queuedMessages!;
    const owned = (await read()).detachedOwner!;
    const headRow = () =>
      transcript(chat).locator(`[data-message-id="${queue[0]!.id}"]`);
    const laterRow = () =>
      transcript(chat).locator(`[data-message-id="${queue[1]!.id}"]`);
    await composer().fill(draft);
    await expect
      .poll(() =>
        readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
      )
      .toContain(draft);
    await shell.configureManagedCodex({
      steering: "unsupported",
      holdInitialReceipt: true,
    });
    await allow.click();
    await expect.poll(starts).toEqual([first, head]);
    await expect.poll(async () => (await read()).status).toBe("working");
    const match = () =>
      persisted().messages.find(
        ({ role, post }) => role === "user" && post?.id === queue[0]!.id,
      );
    await expect(headRow().getByRole("status")).toHaveText("Sending…");
    expect(
      owner.readInitialInput(chat.id, owned.generation)?.nativeTurnId,
    ).toBe("turn-1");
    await expect.poll(() => match()?.id).toBeTruthy();
    expect(match()?.nativeMessageId).toBeUndefined();
    await shell.page.screenshot({
      path: info.outputPath("detached-awaiting-receipt.png"),
    });
    await shell.configureManagedCodex({ steering: "unsupported" });
    await expect
      .poll(() => match()?.nativeMessageId)
      .toBe(`codex/${chat.nativeId}/turn-2/user-turn-2`);
    expect(owner.readInitialInput(chat.id, owned.generation)).toMatchObject({
      turnId: match()!.turnId,
      inputId: match()!.id,
      nativeId: chat.nativeId,
      nativeTurnId: "turn-2",
      nativeItemId: "user-turn-2",
    });
    expect(match()!.id).not.toBe(queue[0]!.id);
    await expect(headRow().getByRole("status")).toHaveCount(0);
    await expect(laterRow().getByRole("status")).toHaveText("Waiting to send");
    await expect
      .poll(() => persisted().queuedMessages?.map(({ id }) => id))
      .toEqual([queue[1]!.id]);
    await expect(
      pane().getByRole("button", { name: "Working", exact: true }),
    ).toBeVisible();
    await expect(composer()).toHaveValue(draft);
    await composer().focus();
    await shell.page.screenshot({
      path: info.outputPath("detached-accepted-and-working.png"),
    });
    await shell.page.setViewportSize({ width: 640, height: 800 });
    await shell.page.screenshot({
      path: info.outputPath("detached-accepted-and-working-narrow.png"),
    });
    expect(await starts()).toEqual([first, head]);

    await shell.quitWithChoice("Leave Running");
    await shell.start();
    await expect.poll(async () => (await read()).status).toBe("working");
    await expect(headRow()).toHaveCount(1);
    await expect(headRow().getByRole("status")).toHaveCount(0);
    await expect(laterRow().getByRole("status")).toHaveText("Waiting to send");
    await expect(composer()).toHaveValue(draft);
    expect(await starts()).toEqual([first, head]);

    await pane().getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(read).toMatchObject({
      status: "ready",
      queuePaused: true,
      queueStopped: true,
    });
    expect(await starts()).toEqual([first, head]);
    const retry = transcript(chat)
      .locator(`.chat-post-footer[data-focus-key="queued:${queue[1]!.id}"]`)
      .getByRole("button", { name: "Retry", exact: true });
    await tabTo(shell.page, retry);
    await shell.page.keyboard.press("Enter");
    await expect.poll(starts).toEqual([first, head, later]);
    await expect
      .poll(async () => (await read()).queuedMessages ?? [])
      .toEqual([]);
    await expect(composer()).toHaveValue(draft);
    const final = (await read()).messages.filter(
      ({ post }) => post?.id === queue[0]!.id,
    );
    expect(final).toHaveLength(1);
    expect(final[0]?.nativeMessageId).toBe(match()?.nativeMessageId);
  } finally {
    await owner.stop();
  }
});

test("Detached Codex resumes an explicitly stopped backlog in order after the next send", async ({}, info) => {
  await shell.startManagedCodex({ steering: "unsupported" });
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented ordered chat");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const read = () => inspectQueuedChat(chat.id);
    const send = async (label: string) => {
      await composer().fill(label);
      await composer().press("Enter");
      await expect(
        transcript(chat).getByText(label, { exact: true }),
      ).toBeVisible();
      await expect(composer()).toHaveValue("");
    };
    const acceptedPrompts = async () =>
      (await shell.prompts()).map(
        ({ message }) =>
          (message?.params?.input as Array<{ text?: string }>)?.[0]?.text,
      );
    const older = [
      "Invented earlier A [approve]",
      "Invented earlier B",
      "Invented earlier C",
    ];
    const all = [...older, "Invented later D", "Invented later E"];
    await shell.send(chat.id, "Invented current [hold]");
    await expect.poll(() => status(chat.id)).toBe("working");
    for (const label of older) await send(label);
    await expect
      .poll(async () => (await read()).queuedMessages?.map(({ text }) => text))
      .toEqual(older);
    const original = (await read()).queuedMessages!.map(({ text, post }) => ({
      text,
      post,
    }));
    expect(original.map(({ text }) => text)).toEqual(older);
    expect(original.every(({ post }) => Boolean(post?.postedAt))).toBe(true);
    await pane().getByRole("button", { name: "Stop", exact: true }).click();
    await expect
      .poll(() => read())
      .toMatchObject({ status: "ready", queueStopped: true });
    expect(await acceptedPrompts()).toEqual(["Invented current [hold]"]);
    await shell.stop();
    await shell.start();
    await expect.poll(() => read()).toMatchObject({ queueStopped: true });
    expect(await acceptedPrompts()).toEqual(["Invented current [hold]"]);
    await shell.configureManagedCodex({});
    await send(all[3]);
    await expect
      .poll(acceptedPrompts)
      .toEqual(["Invented current [hold]", older[0]]);
    await expect
      .poll(
        async () =>
          (await read()).messages.find(
            ({ role, text }) => role === "user" && text === older[0],
          )?.nativeMessageId,
      )
      .toBeTruthy();
    // A native receipt precedes the permission change. Send against the
    // displayed approval so the draft guard does not see a different target.
    await expect(
      pane().getByRole("button", { name: "Allow once" }),
    ).toBeVisible();
    await send(all[4]);
    await expect
      .poll(async () => (await read()).queuedMessages?.at(-1)?.text)
      .toBe(all[4]);
    await expect(
      pane().getByRole("button", { name: "Resume sending", exact: true }),
    ).toHaveCount(0);
    await expect(
      pane().getByRole("button", { name: "Check delivery", exact: true }),
    ).toHaveCount(0);
    await shell.page.screenshot({
      path: info.outputPath("ordered-codex-posts.png"),
    });
    expect(
      (await shell.records()).filter(
        (row) => row.message?.method === "turn/steer",
      ),
    ).toHaveLength(1);
    await expect(
      pane().getByRole("button", { name: "Allow once" }),
    ).toBeVisible();
    await shell.quitWithChoice("Leave Running");
    await shell.start();
    await expect(
      pane().getByRole("button", { name: "Allow once" }),
    ).toBeVisible();
    expect(await acceptedPrompts()).toEqual([
      "Invented current [hold]",
      older[0],
    ]);
    await expect(
      pane().getByRole("button", { name: "Resume sending", exact: true }),
    ).toHaveCount(0);
    await pane().getByRole("button", { name: "Allow once" }).click();
    await expect
      .poll(acceptedPrompts)
      .toEqual(["Invented current [hold]", ...all]);
    await expect.poll(() => status(chat.id)).toBe("ready");
    const settled = await read();
    expect(settled.queuedMessages ?? []).toHaveLength(0);
    const messages = settled.messages
      .filter(({ role, text }) => role === "user" && all.includes(text))
      .map(({ text, post }) => ({ text, post }));
    expect(messages.map(({ text }) => text)).toEqual(all);
    expect(messages.slice(0, older.length)).toEqual(original);
    for (const label of all)
      await expect(
        transcript(chat).getByText(label, { exact: true }),
      ).toHaveCount(1);
  } finally {
    await new LocalProviderOwner(shell.data).stop();
  }
});

test("Codex steering preserves a rejected draft and reconciles an uncertain receipt after restart", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Steering recovery fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  await shell.send(chat.id, "Original task [hold]");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("STREAM Original task [hold]");
  await shell.configureManagedCodex({ steering: "reject" });
  await composer().fill("Recoverable follow-up");
  await composer().press("Enter");
  await expect(
    pane().getByRole("status", { name: "Conversation status" }),
  ).toContainText("Fixture turn no longer active");
  await expect(composer()).toHaveValue("Recoverable follow-up");
  await shell.configureManagedCodex({ steering: "silent" });
  await pasteLargeFixtureImage(composer());
  await expect(pane().locator(".composer-images img")).toHaveCount(1);
  await composer().press("Enter");
  const post = () =>
    transcript(chat)
      .locator(".chat-message.user")
      .filter({ hasText: "Recoverable follow-up" });
  await expect(post()).toHaveCount(1);
  await expect(post().locator("time")).toHaveCount(1);
  await expect(pane().getByLabel("Pending follow-ups")).toHaveCount(0);
  await expect(composer()).toHaveValue("");
  await composer().fill("Keep my next draft");
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await shell.cli(
    "conversation",
    "native-inspect",
    "--id",
    chat.id,
    "--section",
    "status",
  );
  await expect(pane().getByLabel("Pending follow-ups")).toHaveCount(0);
  await expect(post()).toHaveCount(1);
  await expect(composer()).toHaveValue("Keep my next draft");
  const restored = await inspectQueuedChat(chat.id);
  expect(
    restored.messages.filter(
      (item) =>
        item.role === "user" &&
        item.text === "Recoverable follow-up[Image 1]" &&
        item.images?.length === 1,
    ),
  ).toHaveLength(1);
  expect(await shell.prompts()).toHaveLength(1);
});

for (const outcome of [
  "found after restart",
  "found after normal completion",
  "absent after Stop",
  "inconclusive after Stop",
] as const)
  test(`Codex reads an exact owner follow-up receipt automatically when ${outcome}`, async () => {
    await shell.startManagedCodex();
    const reconnect = outcome === "found after restart";
    const completes = outcome === "found after normal completion";
    const found = reconnect || completes;
    await shell.configureManagedCodex({
      steering: found ? "silent" : "absent",
      inconclusiveSteerReceipt: outcome === "inconclusive after Stop",
    });
    const workspace = await shell.create("Invented exact owner receipt");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const current = () => inspectQueuedChat(chat.id);
    await shell.send(
      chat.id,
      completes
        ? "Complete the invented turn [approve]"
        : "Hold the invented native turn [hold]",
    );
    await expect
      .poll(() => status(chat.id))
      .toBe(completes ? "waiting" : "working");
    const post = "Invented follow-up to reconcile by client ID";
    await composer().fill(post);
    await composer().press("Enter");
    await expect(composer()).toHaveValue("");
    await expect
      .poll(async () => (await current()).queuedMessages?.[0]?.status)
      .toBe("sending");
    const original = (await current()).queuedMessages?.[0];
    expect(original?.steering).toMatchObject({
      nativeTurnId: expect.any(String),
      draftVersion: expect.any(String),
      receiptOwner: { workspaceId: workspace, nativeId: chat.nativeId },
    });
    const requests = async (method: string) =>
      (await shell.records())
        .filter(
          ({ message }) =>
            message?.method === method &&
            message.params?.threadId === chat.nativeId,
        )
        .map(({ message }) => message?.params);
    await expect
      .poll(() => requests("turn/steer"))
      .toMatchObject([
        {
          expectedTurnId: original?.steering?.nativeTurnId,
          clientUserMessageId: original?.id,
        },
      ]);
    await composer().fill("Keep the independent next draft");
    const successor = "Separately submitted queued prompt";
    if (completes) await shell.send(chat.id, successor);
    if (reconnect) {
      await shell.stop();
      await shell.start();
      await shell.cli("conversation", "show", "--id", chat.id);
      await shell.cli(
        "conversation",
        "native-inspect",
        "--id",
        chat.id,
        "--section",
        "status",
      );
    } else if (completes) {
      await pane().getByRole("button", { name: "Allow once" }).click();
      await expectHiddenNativeReply(chat, `DONE ${successor}`);
      await expect.poll(() => status(chat.id)).toBe("ready");
    } else {
      await pane().getByRole("button", { name: "Stop", exact: true }).click();
      await expect
        .poll(() => requests("turn/interrupt"))
        .toMatchObject([{ turnId: original?.steering?.nativeTurnId }]);
    }
    await expect
      .poll(() => requests("thread/items/list"))
      .toContainEqual(
        expect.objectContaining({
          threadId: chat.nativeId,
          turnId: original?.steering?.nativeTurnId,
        }),
      );
    await expect(composer()).toHaveValue("Keep the independent next draft");
    if (found) {
      await expect
        .poll(async () => (await current()).queuedMessages ?? [])
        .toHaveLength(0);
      const restored = await current();
      expect(restored.nativeId).toBe(chat.nativeId);
      const admitted = restored.messages.filter(
        ({ role, text }) => role === "user" && text === post,
      );
      expect(admitted).toHaveLength(1);
      expect(admitted[0]!.id).toContain(
        `codex/${chat.nativeId}/${original!.steering!.nativeTurnId}/`,
      );
    } else if (outcome === "absent after Stop") {
      await expect.poll(current).toMatchObject({
        queuePaused: true,
        queuedMessages: [{ id: original?.id, status: "queued", text: post }],
      });
      expect((await current()).queuedMessages?.[0]?.steering).toBeUndefined();
    } else {
      await expect.poll(current).toMatchObject({
        queuePaused: true,
        queuedMessages: [
          {
            id: original?.id,
            status: "uncertain",
            steering: original?.steering,
          },
        ],
      });
      const manual = pane().getByRole("button", { name: "Check delivery" });
      await expect(manual).toHaveCount(0);
      await expect(
        pane().getByText("Delivery unconfirmed", { exact: true }),
      ).toBeVisible();
      await shell.configureManagedCodex({ steering: "absent" });
      const result = await shell.page.evaluate(
        ({ id, messageId }) =>
          window.cod.invoke({ op: "conversation.check-steer", id, messageId }),
        { id: chat.id, messageId: original!.id },
      );
      expect(result).toMatchObject({ status: "queued" });
      await expect(pane().locator(".message-queue")).toHaveCount(0);
      await expect(
        pane().getByRole("button", { name: "Resume sending" }),
      ).toHaveCount(0);
      await expect(composer()).toHaveValue("Keep the independent next draft");
    }
    expect(await requests("turn/steer")).toHaveLength(1);
    expect(await requests("turn/start")).toHaveLength(completes ? 2 : 1);
  });

test("Codex does not read back a pending post bound to a different saved native owner", async () => {
  await shell.startManagedCodex();
  await shell.configureManagedCodex({ steering: "silent" });
  const workspace = await shell.create("Invented receipt owner boundary");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  await shell.send(chat.id, "Hold the invented turn [hold]");
  await expect.poll(() => status(chat.id)).toBe("working");
  await composer().fill("Keep the existing saved follow-up");
  await composer().press("Enter");
  await expect(composer()).toHaveValue("");
  await expect
    .poll(
      async () =>
        (await inspectQueuedChat(chat.id)).queuedMessages?.[0]?.steering
          ?.receiptOwner,
    )
    .toBeDefined();
  await shell.stop();
  const saved = readWorkspaceState(shell.data);
  const pending = saved.conversations.find(({ id }) => id === chat.id)
    ?.queuedMessages?.[0];
  expect(pending?.steering?.receiptOwner).toEqual({
    workspaceId: workspace,
    nativeId: chat.nativeId,
  });
  pending!.steering!.receiptOwner!.nativeId = "invented-other-native-owner";
  writeWorkspaceState(shell.data, saved);
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await shell.cli(
    "conversation",
    "native-inspect",
    "--id",
    chat.id,
    "--section",
    "status",
  );
  await expect(
    pane().getByRole("button", { name: "Check delivery" }),
  ).toHaveCount(0);
  await expect(
    pane().getByText("Delivery unconfirmed", { exact: true }),
  ).toBeVisible();
  expect((await inspectQueuedChat(chat.id)).queuedMessages).toMatchObject([
    { id: pending?.id, status: "uncertain", steering: pending?.steering },
  ]);
  expect(
    (await shell.records()).filter(
      ({ message }) =>
        message?.method === "thread/turns/list" &&
        message.params?.itemsView === "summary",
    ),
  ).toHaveLength(0);
  expect(await shell.prompts()).toHaveLength(1);
});

test("A follow-up absent from the finished native turn returns to a paused queue", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Undelivered follow-up fixture");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const composer = pane.getByRole("textbox", { name: "Message", exact: true });
  await shell.configureManagedCodex({ steering: "absent" });
  await shell.send(chat.id, "Original task [hold]");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("STREAM Original task [hold]");
  await composer.fill("Keep this follow-up");
  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await expect
    .poll(
      async () =>
        (await inspectQueuedChat(chat.id)).queuedMessages?.[0]?.steering,
    )
    .toBeDefined();
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect(
    pane.getByRole("button", { name: "Resume sending" }),
  ).toHaveCount(0);
  await expect(pane.getByText("Paused", { exact: true })).toBeVisible();
  expect(await shell.prompts()).toHaveLength(1);
  await composer.fill("Continue with the next ordinary post");
  await composer.press("Enter");
  await expectHiddenNativeReply(
    chat,
    "DONE Continue with the next ordinary post",
  );
  expect(
    (await shell.prompts()).map(({ message }) => message?.params?.input),
  ).toEqual([
    [{ type: "text", text: "Original task [hold]" }],
    [{ type: "text", text: "Keep this follow-up" }],
    [{ type: "text", text: "Continue with the next ordinary post" }],
  ]);
});

test("Kimi paused in Cod preserves native history and CLI continuation", async ({}, info) => {
  const nativeId = "kimi-fixture-saved-conversation";
  const nativeName = "Invented Kimi archive";
  const oldPrompt = "An earlier question about an invented meadow";
  const oldReply = "An earlier answer about invented wildflowers";
  const blockedDraft = "An unsent follow-up about a fictional forest";
  const directory = shell.recording + ".sessions";
  await mkdir(directory, { recursive: true });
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
  await shell.configure({
    kimi: { sessions: [{ nativeId, cwd: shell.folders[0], name: nativeName }] },
  });
  const workspace = await shell.create("Invented Kimi compatibility probe");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  await shell.page
    .getByRole("button", { name: "Provider", exact: true })
    .click();
  const kimiChoice = shell.page.getByRole("button", {
    name: "Kimi",
    exact: true,
  });
  await expect(kimiChoice).toBeDisabled();
  await expect(kimiChoice).toHaveAttribute("title", /Kimi are paused/);
  await shell.page.screenshot({
    path: info.outputPath("paused-new-provider.png"),
  });
  await shell.page.keyboard.press("Escape");

  await shell.command("Open existing native session");
  const picker = shell.page.getByRole("dialog", {
    name: "Open existing session",
    exact: true,
  });
  await picker
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("kimi");
  await picker.getByRole("button", { name: new RegExp(nativeName) }).click();
  await expect(picker).toBeHidden();
  const saved = (await shell.cli<AppState>("state")).conversations.find(
    (item) => item.nativeId === nativeId,
  )!;
  expect(saved).toBeDefined();
  const pane = shell.pane(saved.paneId);
  const transcript = pane.getByRole("region", {
    name: "Conversation transcript",
    exact: true,
  });
  await expect(transcript.getByText(oldPrompt, { exact: true })).toBeVisible();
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
        (await shell.cli<AppState>("state")).workspaces.find(
          (item) => item.id === workspace,
        )?.chatDrafts?.[saved.paneId]?.text,
    )
    .toBe(blockedDraft);
  const rejected = await shell.raw(
    "conversation",
    "send",
    "--id",
    saved.id,
    "--text",
    blockedDraft,
  );
  expect(rejected.code).not.toBe(0);
  expect(rejected.stderr).toContain(kimiChatPaused);
  expect(await shell.prompts()).toHaveLength(0);
  const afterRejectedSend = (
    await shell.cli<AppState>("state")
  ).conversations.find((item) => item.id === saved.id)!;
  expect(afterRejectedSend.queuedMessages ?? []).toHaveLength(0);
  expect(afterRejectedSend.nativeId).toBe(nativeId);
  await shell.page.screenshot({
    path: info.outputPath("saved-kimi-paused.png"),
  });

  await shell.command("Continue in CLI");
  await expect
    .poll(
      async () =>
        (await shell.cli<AppState>("state")).conversations.find(
          (item) => item.id === saved.id,
        )?.handoffTerminalId,
    )
    .toBeTruthy();
  const state = await shell.cli<AppState>("state");
  const conversation = state.conversations.find(
    (item) => item.id === saved.id,
  )!;
  const terminal = state.terminals.find(
    (item) => item.id === conversation.handoffTerminalId,
  )!;
  expect(terminal.nativeConversationId).toBe(saved.id);
  expect(conversation.nativeId).toBe(nativeId);
  expect(terminal.cwd).toBe(shell.folders[0]);
  const { stdout: argv } = await promisify(execFile)(
    "ps",
    ["-p", String(terminal.pid), "-o", "args="],
    { encoding: "utf8" },
  );
  expect(argv).toContain("--session " + nativeId);
  expect(await shell.prompts()).toHaveLength(0);
});

test("Kimi saved transcript retains repeated messages in native order after reopening", async () => {
  const workspace = await shell.create("Invented Kimi post replay");
  const repeated = "Repeated native Kimi prompt";
  const between = "Unique post in the middle";
  const chat = await shell.reopenRecordedKimi(workspace, [
    repeated,
    between,
    repeated,
  ]);
  const prompts = await shell.prompts();
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(
    transcript(chat).locator(".chat-message.user .message-text"),
  ).toHaveText([repeated, between, repeated]);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  expect(await shell.prompts()).toEqual(prompts);
});

test("Codex tool result CLI joins a busy turn and leaves the human message queued", async () => {
  const followup = "[messenger-media-fixture] Message after check";
  const final = "Invented queued message result";
  await shell.startManagedCodex({
    messengerExplicitOnly: true,
    messengerMedia: { [followup]: { text: final, final: true } },
  });
  const workspace = await shell.create("Running check");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Begin [approve]");
  await expect.poll(() => status(chat.id)).toBe("waiting");
  await shell.send(chat.id, followup);
  const receipt = await shell.cli(
    "conversation",
    "send-tool-result",
    "--id",
    chat.id,
    "--name",
    "check_reports",
    "--output",
    "Invented status output",
  );
  expect(receipt).toEqual({
    id: chat.id,
    status: "accepted",
    nativeTurnId: "turn-1",
  });
  await expect
    .poll(async () => (await shell.inspect(chat.id)).tools)
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          phase: "completed",
          details: expect.objectContaining({
            type: "functionCallOutput",
            output: "Invented status output",
            namespace: null,
          }),
        }),
      ]),
    );
  const active = await inspectQueuedChat(chat.id);
  expect(active.status).toBe("waiting");
  expect(active.turns).toHaveLength(1);
  expect(active.queuedMessages?.map((message) => message.text)).toEqual([
    followup,
  ]);
  expect(
    active.messages
      .filter((message) => message.role === "user")
      .map((message) => message.text),
  ).toEqual(["Begin [approve]"]);
  const result = active.tools.find(
    (tool) => (tool.details as { type?: string }).type === "functionCallOutput",
  );
  expect(result?.turnId).toBe(active.turns?.[0].id);
  await shell.cli(
    "conversation",
    "permission",
    "--id",
    chat.id,
    "--request-id",
    active.pendingPermissions[0].id,
    "--option-id",
    "deny",
  );
  await expect(transcript(chat)).toContainText(final);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const finished = await inspectQueuedChat(chat.id);
  expect(finished.turns).toHaveLength(2);
  expect(finished.queuedMessages).toEqual([]);
  const turn = finished.turns?.at(-1);
  expect(turn?.messengerCompletion).toEqual({
    inputId: turn?.acceptedInputId,
    state: "covered",
  });
  expect(
    (await shell.prompts()).map((entry) => entry.message?.params?.input),
  ).toMatchObject([
    [{ type: "text", text: "Begin [approve]" }],
    [],
    [{ type: "text", text: followup }],
  ]);
});

test("Tool result CLI rejects unsupported providers and reserved role flags without sending", async () => {
  const workspace = await shell.create("Unsupported tool result");
  const chat = await shell.newChat(workspace, "kimi");
  const args = [
    "conversation",
    "send-tool-result",
    "--id",
    chat.id,
    "--name",
    "check",
    "--output",
    "",
  ];
  const unsupported = await shell.raw(...args);
  expect(unsupported.code).toBe(1);
  expect(unsupported.stderr).toContain("only supported in Codex conversations");
  const role = await shell.raw(...args, "--role", "system");
  expect(role.code).toBe(1);
  expect(role.stderr).toContain("Unknown or reserved flag: --role");
  expect(await shell.prompts()).toHaveLength(0);
});

test("Queued turn at completion cannot be cleared by the previous send promise", async () => {
  await shell.startManagedCodex();
  await shell.configureManagedCodex({ queueAfterCompletion: true });
  const workspace = await shell.create("Immediate queue");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Initial turn");
  await expect
    .poll(() => textFromInspection(chat.id))
    .toContain("Queued immediately [hold]");
  expect(await status(chat.id)).toBe("working");
  const result = await shell.raw(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    "Overlap",
  );
  expect(result.code).toBe(0);
  expect(
    (await inspectQueuedChat(chat.id)).queuedMessages?.map((m) => m.text),
  ).toEqual(["Overlap"]);
  expect(
    (await inspectQueuedChat(chat.id)).turns?.at(-1)?.finishedAt,
  ).toBeUndefined();
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect.poll(() => status(chat.id)).toBe("ready");
  expect(
    (await inspectQueuedChat(chat.id)).turns?.map((t) => t.outcome),
  ).toEqual(["completed", "cancelled"]);
});

test("Local diagnostics record process memory and clean shutdown without conversation content", async () => {
  const workspace = await shell.create("PRIVATE_DIAGNOSTIC_FIXTURE");
  await shell.newChat(workspace, "codex");
  await shell.stop();
  const directory = path.join(shell.data, "diagnostics");
  const log = await readFile(path.join(directory, "runtime.jsonl"), "utf8");
  const entries = log
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(entries.some((entry) => entry.event === "start")).toBe(true);
  const memory = entries.find((entry) => entry.event === "memory");
  expect(memory.main.rss).toBeGreaterThan(0);
  expect(memory.processes.length).toBeGreaterThan(0);
  expect(entries.at(-1).event).toBe("shutdown");
  expect(log).not.toContain("PRIVATE_DIAGNOSTIC_FIXTURE");
  expect(
    JSON.parse(await readFile(path.join(directory, "session.json"), "utf8"))
      .clean,
  ).toBe(true);
});

test("Overview opens a selected workspace and renames chats with the platform chord", async () => {
  const first = await shell.create("First keyboard workspace");
  const chat = await shell.newChat(first, "codex");
  const second = await shell.create("Second keyboard workspace");
  const select = (key: string) =>
    shell.page.locator(`.overview-item[data-navigation-key="${key}"]`).hover();
  const search = (await shell.overview()).getByRole("combobox");
  await select(`workspace:${first}`);
  expect((await shell.cli<AppState>("state")).activeWorkspaceId).toBe(second);
  await search.press("Enter");
  await expect
    .poll(async () => (await shell.cli<AppState>("state")).activeWorkspaceId)
    .toBe(first);
  await shell.overview();
  await select(`conversation:${chat.id}`);
  await search.press(`${modifier}+Enter`);
  const name = shell.page.getByRole("textbox", {
    name: "Conversation name",
    exact: true,
  });
  await expect(name).toBeFocused();
  await name.fill("Cancelled name");
  await name.press("Escape");
  await expect(search).toBeFocused();
  await select(`conversation:${chat.id}`);
  await search.press(`${modifier}+Enter`);
  await name.fill("Renamed conversation");
  await name.press("Enter");
  await expect(search).toBeFocused();
  await search.press("Enter");
  await expect(shell.pane(chat.paneId)).toBeVisible();
  expect(await shell.prompts()).toHaveLength(0);
  await shell.stop();
  await shell.start();
  await shell.overview();
  await expect(shell.row("Renamed conversation")).toBeVisible();
});

test("Short composer input with 25 MB state writes only small draft data", async ({}, info) => {
  const background = await shell.create("Retained history");
  const retained = await shell.newChat(background, "codex");
  const workspace = await shell.create("Input responsiveness");
  const chat = await shell.newChat(workspace, "codex");
  await shell.stop();
  const saved = readWorkspaceState(shell.data);
  // A retained conversation is persisted but must not be serialized by typing.
  const history = saved.conversations.find((item) => item.id === retained.id)!;
  history.messages = Array.from({ length: 125 }, (_, index) => ({
    id: `invented-retained-message-${index}`,
    role: "assistant",
    origin: "application",
    order: index,
    text: "invented history ".repeat(12_500),
  }));
  writeWorkspaceState(shell.data, saved);
  await shell.start();
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await expect(input).toBeEnabled();
  const start = performance.now();
  await input.pressSequentially("A short invented message", { delay: 20 });
  for (let i = 0; i < 12; i++) await input.press("Backspace");
  const expected = "A short invented message".slice(0, -12);
  await expect(input).toHaveValue(expected);
  await expect
    .poll(async () => {
      try {
        const body = readWorkspaceChatDraftBody(
          shell.data,
          workspace,
          chat.paneId,
        );
        return (
          !!body && JSON.parse(body).text === expected && body.length < 2048
        );
      } catch {
        return false;
      }
    })
    .toBe(true);
  info.annotations.push({
    type: "input-duration-ms",
    description: String(Math.round(performance.now() - start)),
  });
  {
    using db = openWorkspaceState(shell.data, true);
    const layout = db
      .prepare("SELECT body FROM records WHERE kind = 'workspace' AND id = ?")
      .get(workspace);
    expect(JSON.parse(String(layout?.body))).not.toHaveProperty("chatDrafts");
  }
  await shell.stop();
  await shell.start();
  await expect(
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue(expected);
});

for (const mode of [
  "accepted",
  "rejected",
  "unsupported",
  "uncertain",
] as const)
  test(`Direct Codex active post presentation preserves ${mode} transport behavior`, async ({}, info) => {
    await shell.startManagedCodex();
    const fixtureMode =
      mode === "rejected"
        ? "reject"
        : mode === "unsupported"
          ? "unsupported"
          : "silent";
    await shell.configureManagedCodex({
      steering: fixtureMode,
      holdSteeringRejection: mode === "rejected",
    });
    const workspace = await shell.create(
      "Invented direct active post appearance",
    );
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const current = () => inspectQueuedChat(chat.id);
    const submitted = "Invented active follow-up with stable presentation";
    const later = "Invented post while sending is paused";
    const bubble = () =>
      transcript(chat)
        .locator(".chat-message.user")
        .filter({ hasText: submitted });
    const followups = () =>
      pane().getByRole("region", { name: "Pending follow-ups" });
    const pending = () =>
      pane().getByRole("region", { name: "Queued messages" });
    const resume = () =>
      pane().getByRole("button", { name: "Resume sending", exact: true });
    const check = () =>
      bubble().getByRole("button", { name: "Check delivery", exact: true });
    const holdPrompt = "Hold the invented ordinary turn [hold]";
    const streamed = `STREAM ${holdPrompt}`;
    const displayedOrder = [holdPrompt, submitted];
    const holdTranscript = () =>
      transcript(chat)
        .locator(".chat-message .message-text")
        .allTextContents()
        .then((texts) =>
          texts
            .map((text) => text.trim())
            .filter((text) => displayedOrder.includes(text)),
        );
    const requests = async (method: string) =>
      (await shell.records())
        .filter(
          ({ message }) =>
            message?.method === method &&
            message.params?.threadId === chat.nativeId,
        )
        .map(({ message }) => message?.params);

    await shell.send(
      chat.id,
      mode === "accepted" ? "Invented ordinary turn [approve]" : holdPrompt,
    );
    await expect
      .poll(() => status(chat.id))
      .toBe(mode === "accepted" ? "waiting" : "working");
    // Enter checks that no new permission arrives while the draft is saved.
    if (mode === "accepted")
      await expect(
        pane().getByRole("button", { name: "Allow once" }),
      ).toBeVisible();
    if (mode === "uncertain") {
      await expectHiddenNativeReply(chat, streamed);
      await expect.poll(holdTranscript).toEqual(displayedOrder.slice(0, -1));
    }
    await input().fill(submitted);
    await input().press("Enter");
    await expect.poll(() => requests("turn/steer")).toHaveLength(1);
    if (mode === "rejected") {
      await expect
        .poll(async () => (await current()).queuedMessages?.[0]?.presentPost)
        .toBe(false);
      await expect(bubble().getByRole("status")).toHaveText("Sending…");
      await expect(followups()).toHaveCount(0);
      await expect(input()).toHaveValue("");
      await shell.configureManagedCodex({ steering: "reject" });
      await expect(bubble()).toHaveCount(0);
      await expect(
        pane().getByRole("status", { name: "Conversation status" }),
      ).toContainText("Fixture turn no longer active");
      await expect(input()).toHaveValue(submitted);
      expect((await current()).queuedMessages ?? []).toHaveLength(0);
    } else if (mode === "unsupported") {
      await expect(input()).toHaveValue("");
      await expect(bubble()).toHaveCount(1);
      await expect(pending()).toHaveCount(0);
      const unsent = (await current()).queuedMessages![0];
      const post = unsent.post!;
      expect(unsent).toMatchObject({
        status: "queued",
        text: submitted,
        presentPost: true,
        id: post.id,
      });
      expect(unsent?.resumeAfterReconnect).toBeUndefined();
      await expect(bubble()).toHaveAttribute("data-message-id", post.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
      expect(await requests("turn/start")).toHaveLength(1);
      const draft = "Keep the independent draft";
      await input().fill(draft);
      await expect
        .poll(() =>
          readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
        )
        .toContain(draft);
      await pane().getByRole("button", { name: "Stop", exact: true }).click();
      await expect
        .poll(current)
        .toMatchObject({ status: "ready", queueStopped: true });
      await expect(resume()).toHaveCount(0);
      await expect(pending()).toHaveCount(0);
      await shell.stop();
      await shell.start();
      await shell.cli("conversation", "show", "--id", chat.id);
      expect((await current()).queuePaused).toBe(true);
      expect((await current()).queuedMessages?.[0]).toMatchObject({
        id: post.id,
        post,
        status: "queued",
      });
      await expect(bubble()).toHaveCount(1);
      await expect(bubble()).toHaveAttribute("data-message-id", post.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
      expect(await requests("turn/start")).toHaveLength(1);
      await expect(resume()).toHaveCount(0);
      await expect(pending()).toHaveCount(0);
      await shell.page.screenshot({ path: info.outputPath("paused.png") });
      const recovery = transcript(chat).locator(
        `.chat-post-footer[data-focus-key="queued:${post.id}"]`,
      );
      await expect(recovery.getByRole("status")).toHaveText("Paused");
      await expect(
        recovery.getByRole("button", { name: "Retry" }),
      ).toBeVisible();
      await expect(
        recovery.getByRole("button", { name: "Cancel" }),
      ).toBeVisible();
      await expect(
        bubble().getByRole("button", { name: "Edit message" }),
      ).toHaveCount(0);
      await expect(bubble().locator(".message-text")).toHaveText(submitted);
      await expect(input()).toHaveValue(draft);
      await expect(pane()).toHaveAttribute("data-active", "true");
      await shell.configureManagedCodex({
        steering: "unsupported",
        finalDelayMs: 2000,
        holdInitialReceipt: true,
      });
      await input().fill(later);
      await input().press("Enter");
      const laterBubble = () =>
        transcript(chat)
          .locator(".chat-message.user")
          .filter({ hasText: later });
      await expect(laterBubble()).toHaveCount(1);
      await expect(laterBubble().locator("time")).toHaveCount(1);
      const starts = async () =>
        (await requests("turn/start")).map(
          (params) => (params?.input as { text: string }[])[0].text,
        );
      await expect.poll(starts).toEqual([holdPrompt, submitted]);
      const parked = (await current()).queuedMessages!;
      expect(parked.map(({ text }) => text)).toEqual([submitted, later]);
      const laterPost = parked[1].post!;
      expect(parked[1]).toMatchObject({
        id: laterPost.id,
        status: "queued",
        presentPost: true,
      });
      expect(laterPost.order).toBeGreaterThan(post.order);
      await shell.configureManagedCodex({
        steering: "unsupported",
        finalDelayMs: 2000,
      });
      await expect
        .poll(
          async () =>
            (await current()).messages.find((m) => m.post?.id === post.id)
              ?.nativeMessageId,
        )
        .toBeTruthy();
      await expect(bubble().getByRole("status")).toHaveCount(0);
      const expectLaterPost = async () => {
        await expect(laterBubble()).toHaveCount(1);
        await expect(laterBubble()).toHaveAttribute(
          "data-message-id",
          laterPost.id,
        );
        await expect(laterBubble().locator("time")).toHaveAttribute(
          "datetime",
          laterPost.postedAt,
        );
        await expect(pending()).toHaveCount(0);
      };
      await expectLaterPost();
      await input().fill(draft);
      await expect
        .poll(() =>
          readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
        )
        .toContain(draft);
      await expect(input()).toBeFocused();
      await expect(input()).toHaveValue(draft);
      await expectHiddenNativeReply(chat, `DONE ${submitted}`);
      await expectHiddenNativeReply(chat, `DONE ${later}`);
      await expectLaterPost();
      expect(
        (await current()).messages.find(
          ({ post: saved }) => saved?.id === laterPost.id,
        )?.post,
      ).toEqual(laterPost);
      await expect.poll(() => status(chat.id)).toBe("ready");
      expect(await starts()).toEqual([holdPrompt, submitted, later]);
      await shell.page.keyboard.press("End");
      await shell.page.keyboard.press("x");
      await expect(input()).toHaveValue(draft + "x");
      expect(
        (await current()).messages.filter(
          ({ post: saved }) => saved?.id === post.id,
        ),
      ).toHaveLength(1);
      await expect(bubble()).toHaveCount(1);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
    } else {
      await expect(input()).toHaveValue("");
      await expect(bubble()).toHaveCount(1);
      await expect(followups()).toHaveCount(0);
      const original = (await current()).queuedMessages?.[0];
      const post = original?.post;
      expect(original).toMatchObject({ presentPost: true, id: post?.id });
      expect(original?.resumeAfterReconnect).toBeUndefined();
      await expect(bubble()).toHaveAttribute("data-message-id", post!.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post!.postedAt,
      );
      await input().fill("Keep the independent draft");
      if (mode === "accepted") {
        await pane().getByRole("button", { name: "Allow once" }).click();
        await expect
          .poll(async () => (await current()).queuedMessages ?? [])
          .toHaveLength(0);
        expect(
          (await current()).messages.filter(
            ({ post: saved }) => saved?.id === post!.id,
          ),
        ).toHaveLength(1);
      } else {
        await expect.poll(holdTranscript).toEqual(displayedOrder);
        await shell.page.screenshot({
          path: info.outputPath("uncertain-running.png"),
        });
        await shell.configureManagedCodex({
          steering: "silent",
          inconclusiveSteerReceipt: true,
        });
        await pane().getByRole("button", { name: "Stop", exact: true }).click();
        await expect(bubble().getByRole("status")).toHaveText(
          "Delivery unconfirmed",
        );
        await expect(bubble().locator(".message-text")).toHaveText(submitted);
        await expect(followups()).toHaveCount(0);
        await expect(check()).toHaveCount(0);
        await expect(resume()).toHaveCount(0);
        expect((await current()).queuedMessages?.[0]).toMatchObject({
          id: post!.id,
          status: "uncertain",
          presentPost: true,
        });
        await shell.stop();
        await shell.start();
        await shell.cli("conversation", "show", "--id", chat.id);
        await expect(check()).toHaveCount(0);
        await expect(followups()).toHaveCount(0);
        await expect(resume()).toHaveCount(0);
        const restored = await current();
        expect(restored.queuePaused).toBe(true);
        expect(
          restored.messages.find(({ post: saved }) => saved?.id === post!.id),
        ).toMatchObject({ order: post!.order });
        await expect.poll(holdTranscript).toEqual(displayedOrder);
      }
      await expect(bubble()).toHaveCount(1);
      await expect(bubble()).toHaveAttribute("data-message-id", post!.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post!.postedAt,
      );
      await expect(input()).toHaveValue("Keep the independent draft");
      await shell.page.screenshot({ path: info.outputPath(`${mode}.png`) });
      if (mode === "uncertain") {
        // A terminal negative response can conflict with the already loaded
        // exact user item. It must not turn this post into a sendable retry.
        await shell.configureManagedCodex({
          steering: "silent",
          omitSteerReceipt: true,
        });
        const conflict = await shell.page.evaluate(
          ({ id, messageId }) =>
            window.cod.invoke({
              op: "conversation.check-steer",
              id,
              messageId,
            }),
          { id: chat.id, messageId: post!.id },
        );
        expect(conflict).toMatchObject({ status: "uncertain" });
        expect((await current()).queuedMessages?.[0]).toMatchObject({
          id: post!.id,
          status: "uncertain",
        });
        await expect(bubble()).toHaveCount(1);
        await shell.configureManagedCodex({ steering: "silent" });
        await shell.app!.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].setContentSize(780, 650),
        );
        await input().focus();
        await expect(input()).toBeFocused();
        await shell.page.screenshot({
          path: info.outputPath("uncertain-narrow.png"),
        });
        const receipt = await shell.page.evaluate(
          ({ id, messageId }) =>
            window.cod.invoke({
              op: "conversation.check-steer",
              id,
              messageId,
            }),
          { id: chat.id, messageId: post!.id },
        );
        expect(receipt).toMatchObject({ status: "delivered" });
        await expect(check()).toHaveCount(0);
        await expect(input()).toBeFocused();
        await expect(followups()).toHaveCount(0);
        await expect(bubble()).toHaveCount(1);
        await expect(bubble()).toHaveAttribute("data-message-id", post!.id);
        await expect(input()).toHaveValue("Keep the independent draft");
        expect((await current()).queuePaused).toBe(true);
      }
    }
    const starts = await requests("turn/start");
    expect(starts).toHaveLength(mode === "unsupported" ? 3 : 1);
    if (mode === "unsupported")
      expect(starts.slice(1).map((start) => start?.input)).toEqual([
        [{ type: "text", text: submitted }],
        [{ type: "text", text: later }],
      ]);
    expect(await requests("turn/steer")).toHaveLength(1);
  });

test("Ordinary managed Codex keeps unsupported busy follow-ups in the transcript", async ({}, info) => {
  expect(shell.environment.COD_TEST_MESSENGER_POSTS).toBeUndefined();
  await shell.startManagedCodex({ steering: "unsupported" });
  const workspace = await shell.create("Invented busy Codex task");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const inputs = [
    "Check a second invented item",
    "Check the third invented item",
  ];
  const draft = "Keep a separate unsent draft through restart";
  const row = (text: string) =>
    transcript(chat).locator(".chat-message.user").filter({ hasText: text });
  const saved = () =>
    readWorkspaceState(shell.data).conversations.find(
      ({ id }) => id === chat.id,
    )!;
  const requests = async (method: string) =>
    (await shell.records())
      .filter(
        ({ message }) =>
          message?.method === method &&
          message.params?.threadId === chat.nativeId,
      )
      .map(({ message }) => message!.params!);
  const assertPosts = async (
    posts: NonNullable<ConversationState["messages"][number]["post"]>[],
  ) => {
    for (const [index, post] of posts.entries()) {
      const bubble = row(inputs[index]);
      await expect(bubble).toHaveCount(1);
      await expect(bubble).toHaveAttribute("data-message-id", post.id);
      await expect(bubble.locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
    }
    const ids = await transcript(chat)
      .locator(".chat-message.user")
      .evaluateAll((rows) =>
        rows.map((row) => row.getAttribute("data-message-id")),
      );
    expect(ids.filter((id) => posts.some((post) => post.id === id))).toEqual(
      posts.map(({ id }) => id),
    );
  };

  await shell.send(chat.id, "Check the first invented item [approve]");
  await expect.poll(() => status(chat.id)).toBe("waiting");
  for (const [index, text] of inputs.entries()) {
    await composer().fill(text);
    await composer().press("Enter");
    await expect(composer()).toHaveValue("");
    await expect
      .poll(() => saved().queuedMessages?.[index]?.status)
      .toBe("queued");
    await expect(row(text)).toHaveCount(1);
  }
  const queued = saved().queuedMessages!;
  expect(queued.map(({ text }) => text)).toEqual(inputs);
  const posts = queued.map((entry) => {
    expect(entry.steering).toBeUndefined();
    expect(entry.presentPost).toBe(true);
    expect(entry.resumeAfterReconnect).toBeUndefined();
    expect(entry.post?.id).toBe(entry.id);
    return entry.post!;
  });
  await assertPosts(posts);
  await expect(pane().locator(".message-queue")).toHaveCount(0);
  expect(await requests("turn/start")).toHaveLength(1);
  expect(
    (await requests("turn/steer")).map(
      ({ clientUserMessageId }) => clientUserMessageId,
    ),
  ).toEqual([posts[0].id]);
  await shell.page.screenshot({
    path: info.outputPath("ordinary-codex-busy-post.png"),
  });

  await composer().fill(draft);
  await pane().getByRole("button", { name: "Allow once" }).click();
  await expectHiddenNativeReply(chat, `DONE ${inputs[1]}`);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const started = await requests("turn/start");
  expect(started).toHaveLength(3);
  expect(
    started
      .slice(1)
      .map(
        ({ input }) =>
          (input as Array<{ type: string; text?: string }>).find(
            ({ type }) => type === "text",
          )?.text,
      ),
  ).toEqual(inputs);
  const delivered = () =>
    saved()
      .messages.filter(
        ({ role, text }) => role === "user" && inputs.includes(text),
      )
      .map(({ text, post }) => ({ text, post }));
  const accepted = inputs.map((text, index) => ({ text, post: posts[index] }));
  expect(delivered()).toEqual(accepted);
  expect(saved().queuedMessages ?? []).toHaveLength(0);
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
  await assertPosts(posts);
  expect(delivered()).toEqual(accepted);
  expect(await requests("turn/start")).toEqual(started);
  expect(await requests("turn/steer")).toHaveLength(1);
});

test("Recovered managed Codex shows each deferred send as one dated post", async ({}, info) => {
  expect(shell.environment.COD_TEST_MESSENGER_POSTS).toBeUndefined();
  expect(shell.environment.COD_TEST_DETACHED_MESSENGER).toBeUndefined();
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.startManagedCodex({ steering: "reject" });
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented recovered Codex workspace");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const saved = () =>
      readWorkspaceState(shell.data).conversations.find(
        ({ id }) => id === chat.id,
      )!;
    const requests = async (method: string) =>
      (await shell.records()).flatMap(({ message }) =>
        message?.method === method && message.params?.threadId === chat.nativeId
          ? [message.params]
          : [],
      );
    const texts = [
      "Keep the first invented follow-up",
      "Keep the next invented follow-up",
    ];
    const row = (text: string) =>
      transcript(chat).locator(".chat-message.user").filter({ hasText: text });
    const draft = "Keep a separate unsent draft";
    await shell.send(chat.id, "Hold the invented recovered turn [approve]");
    await expect.poll(() => status(chat.id)).toBe("waiting");
    const generation = saved().detachedOwner?.generation;
    expect(generation).toBeTruthy();
    expect(saved().turns?.at(-1)?.messengerOutput).toBe(true);
    await shell.quitWithChoice("Leave Running");
    await shell.start();
    await expect.poll(() => status(chat.id)).toBe("waiting");
    expect(saved().nativeId).toBe(chat.nativeId);
    expect(saved().detachedOwner?.generation).toBe(generation);

    await composer().fill(texts[0]);
    await composer().press("Enter");
    await expect(
      pane().getByText("Fixture turn no longer active", { exact: true }),
    ).toBeVisible();
    await expect(composer()).toHaveValue(texts[0]);
    expect(saved().queuedMessages ?? []).toHaveLength(0);
    await expect(row(texts[0])).toHaveCount(0);
    await shell.configureManagedCodex({ steering: "unsupported" });
    await composer().press("Enter");
    await expect(composer()).toHaveValue("");
    await composer().fill(texts[1]);
    await composer().press("Enter");
    await expect(composer()).toHaveValue("");
    await expect
      .poll(() => saved().queuedMessages?.map(({ text }) => text))
      .toEqual(texts);
    const entries = saved().queuedMessages!;
    const verifyPresentation = async () => {
      await expect(pane().locator(".message-queue")).toHaveCount(0);
      for (const entry of entries) {
        expect(entry.post).toMatchObject({
          id: entry.id,
          postedAt: expect.any(String),
        });
        await expect(row(entry.text)).toHaveCount(1);
        await expect(row(entry.text)).toHaveAttribute(
          "data-message-id",
          entry.id,
        );
        await expect(row(entry.text).locator("time")).toHaveAttribute(
          "datetime",
          entry.post!.postedAt,
        );
      }
      expect(entries[0].post!.order).toBeLessThan(entries[1].post!.order);
      const outgoingIds = await transcript(chat)
        .locator(".chat-message.user")
        .evaluateAll((rows) =>
          rows.map((row) => row.getAttribute("data-message-id")),
        );
      expect(
        outgoingIds.filter((id) => entries.some((entry) => entry.id === id)),
      ).toEqual(entries.map(({ id }) => id));
    };
    await verifyPresentation();
    expect(await requests("turn/start")).toHaveLength(1);
    expect(await requests("turn/steer")).toHaveLength(2);
    await shell.page.screenshot({
      path: info.outputPath("recovered-codex-active-posts.png"),
    });

    await composer().fill(draft);
    await expect
      .poll(() => {
        const body = readWorkspaceChatDraftBody(
          shell.data,
          workspace,
          chat.paneId,
        );
        return body ? JSON.parse(body).text : undefined;
      })
      .toBe(draft);
    await shell.quitWithChoice("Leave Running");
    await shell.start();
    await expect(composer()).toHaveValue(draft);
    await verifyPresentation();
    const resumed = await inspectQueuedChat(chat.id);
    expect(resumed.queuePaused ?? false).toBe(false);
    expect(saved().detachedOwner?.generation).toBe(generation);
    const resume = pane().getByRole("button", {
      name: "Resume sending",
      exact: true,
    });
    await expect(resume).toHaveCount(0);
    expect(await requests("turn/start")).toHaveLength(1);
    await pane().getByRole("button", { name: "Allow once" }).click();
    await expectHiddenNativeReply(chat, `DONE ${texts[1]}`);
    await expect.poll(() => saved().queuedMessages ?? []).toHaveLength(0);
    const starts = await requests("turn/start");
    expect(starts).toHaveLength(3);
    expect(starts.slice(1).map(({ input }) => input)).toEqual(
      texts.map((text) => [{ type: "text", text }]),
    );
    await verifyPresentation();
    await expect(composer()).toHaveValue(draft);
    await shell.stop();
    await shell.start();
    await verifyPresentation();
    await expect(composer()).toHaveValue(draft);
    expect(await requests("turn/start")).toEqual(starts);
    expect(await requests("turn/steer")).toHaveLength(2);
    await shell.send(chat.id, "Next invented command on recovered owner");
    await expectHiddenNativeReply(
      chat,
      "DONE Next invented command on recovered owner",
    );
    expect(await requests("turn/start")).toHaveLength(4);
  } finally {
    await owner.stop();
  }
});

test("Ordinary chat shows settled owner timestamps across restart and keeps pending messages separate", async ({}, info) => {
  await shell.startManagedCodex();
  const setLocale = async (locale: string) => {
    const cdp = await shell.page.context().newCDPSession(shell.page);
    await cdp.send("Emulation.setLocaleOverride", { locale });
  };
  await setLocale("en_GB");
  const workspace = await shell.create("Invented outgoing timestamps");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const input = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const bubble = (prompt: string) =>
    transcript(chat).locator(".chat-message.user").filter({ hasText: prompt });
  const ready = () => expect.poll(() => status(chat.id)).toBe("ready");
  const typed = "Write a short update";
  await input().fill(typed);
  await input().press("Enter");
  await expectHiddenNativeReply(chat, `DONE ${typed}`);
  await ready();
  const fromCli = "Add the timing from the command line";
  await shell.send(chat.id, fromCli);
  await expectHiddenNativeReply(chat, `DONE ${fromCli}`);
  await ready();
  const accepted = await inspectQueuedChat(chat.id);
  const checkPosts = async (clock: RegExp) => {
    let previousMinute: number | undefined;
    for (const prompt of [typed, fromCli]) {
      const post = accepted.messages.find(
        ({ role, text }) => role === "user" && text === prompt,
      )?.post;
      expect(post).toBeTruthy();
      const row = bubble(prompt);
      await expect(row).toHaveCount(1);
      await expect(row).toHaveAttribute("data-message-id", post!.id);
      const time = row.locator("time");
      await expect(time).toHaveAttribute("datetime", post!.postedAt);
      await expect(time).toHaveText(clock);
      const minute = Math.floor(Date.parse(post!.postedAt) / 60_000);
      if (minute === previousMinute) await expect(time).toBeHidden();
      else {
        await expect(time).toBeVisible();
        const timeBox = (await time.boundingBox())!;
        const rowBox = (await row.boundingBox())!;
        const bubbleBox = (await row
          .locator(".chat-user-bubble")
          .boundingBox())!;
        expect(timeBox.y).toBeGreaterThanOrEqual(rowBox.y);
        expect(timeBox.y + timeBox.height).toBeLessThanOrEqual(bubbleBox.y);
        expect(
          Math.abs(timeBox.x + timeBox.width - bubbleBox.x - bubbleBox.width),
        ).toBeLessThanOrEqual(1);
      }
      previousMinute = minute;
    }
  };
  await checkPosts(/^\d{2}:\d{2}$/);
  await shell.page.screenshot({
    path: info.outputPath("settled-posts-wide.png"),
  });

  const unsent = "My next draft is still here";
  await input().fill(unsent);
  await shell.stop();
  await shell.start();
  await setLocale("en_US");
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await expect(input()).toHaveValue(unsent);
  await checkPosts(/^\d{2}:\d{2} [AP]M$/);
  await shell.page.screenshot({
    path: info.outputPath("settled-posts-narrow.png"),
  });
  await input().press("Enter");
  await expectHiddenNativeReply(chat, `DONE ${unsent}`);
  await ready();
  await checkPosts(/^\d{2}:\d{2} [AP]M$/);
  expect(await shell.prompts()).toHaveLength(3);

  await shell.send(chat.id, "Keep the invented turn open [hold]");
  await expect.poll(() => status(chat.id)).toBe("working");
  const pending = "An ordinary pending CLI prompt";
  await shell.send(chat.id, pending);
  await expect(
    pane().getByRole("region", { name: "Queued messages" }),
  ).toContainText(pending);
  await expect(bubble(pending)).toHaveCount(0);
});

test("Desktop clock format takes precedence for new and restored chat timestamps", async ({}, info) => {
  const prompt = "[messenger-media-fixture] Review the invented calendar";
  const reply = "The invented schedule is ready.";
  await shell.startManagedCodex({
    messengerMedia: { [prompt]: { text: reply } },
  });
  const useDesktopClock = async (cycle: "h12" | "h23", locale: string) => {
    await shell.app!.evaluate(({ ipcMain }, hourCycle) => {
      ipcMain.removeHandler("cod:desktop-hour-cycle");
      ipcMain.handle("cod:desktop-hour-cycle", () => hourCycle);
    }, cycle);
    const cdp = await shell.page.context().newCDPSession(shell.page);
    await cdp.send("Emulation.setLocaleOverride", { locale });
    await cdp.send("Emulation.setTimezoneOverride", {
      timezoneId: "America/Los_Angeles",
    });
    // Keep the real recorded messages historical through both display locales.
    await shell.page.clock.setFixedTime(new Date("2040-06-15T12:00:00Z"));
    await shell.page.reload({ waitUntil: "domcontentloaded" });
    await expect(shell.page.locator('body[data-ready="true"]')).toBeVisible();
    expect(
      await shell.page.evaluate(
        () =>
          new Intl.DateTimeFormat([], { hour: "2-digit" }).resolvedOptions()
            .hourCycle,
      ),
    ).toBe(cycle === "h23" ? "h12" : "h23");
  };
  await useDesktopClock("h23", "en_US");
  const workspace = await shell.create("Invented desktop clock");
  const chat = await shell.newChat(workspace, "codex");
  const composer = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  const timestamp = (text: string) =>
    transcript(chat)
      .locator(".chat-message")
      .filter({ hasText: text })
      .locator("time");
  await composer().fill(prompt);
  await composer().press("Enter");
  await expect(transcript(chat)).toContainText(reply);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const stored = await Promise.all(
    [prompt, reply].map(async (text) => {
      const postedAt = await timestamp(text).getAttribute("datetime");
      expect(Date.parse(postedAt!)).toBeGreaterThan(0);
      return postedAt!;
    }),
  );
  const checkClock = async (cycle: "h12" | "h23", locale: string) => {
    for (const [index, text] of [prompt, reply].entries()) {
      const time = timestamp(text);
      await expect(time).toHaveAttribute("datetime", stored[index]);
      await expect(time).toHaveText(
        new Intl.DateTimeFormat(locale, {
          hourCycle: cycle,
          hour: "2-digit",
          minute: "2-digit",
          timeZone: "America/Los_Angeles",
        }).format(new Date(stored[index])),
      );
    }
    const dayFormat = new Intl.DateTimeFormat(locale, {
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "America/Los_Angeles",
    });
    await expect(transcript(chat).locator(".chat-day-divider")).toHaveText([
      ...new Set(stored.map((at) => dayFormat.format(new Date(at)))),
    ]);
  };
  await checkClock("h23", "en-US");
  await shell.page.screenshot({
    path: info.outputPath("desktop-clock-24-hour.png"),
  });

  const draft = "Keep this next message";
  await composer().fill(draft);
  await shell.stop();
  await shell.start();
  await useDesktopClock("h12", "en_GB");
  await shell.page.setViewportSize({ width: 760, height: 800 });
  await expect(composer()).toHaveValue(draft);
  await checkClock("h12", "en-GB");
  await shell.page.screenshot({
    path: info.outputPath("desktop-clock-12-hour-reopened.png"),
  });
});

test("Messenger Enter shows a durable timestamped post before native intake", async ({}, info) => {
  shell.environment.COD_TEST_MESSENGER_POSTS = "1";
  await shell.startManagedCodex();
  const useTwentyFourHourLocale = async () => {
    const cdp = await shell.page.context().newCDPSession(shell.page);
    await cdp.send("Emulation.setLocaleOverride", { locale: "en_GB" });
    const hourCycle = await shell.page.evaluate(
      () =>
        new Intl.DateTimeFormat(undefined, {
          hour: "2-digit",
        }).resolvedOptions().hourCycle,
    );
    expect(hourCycle).toBe("h23");
  };
  await useTwentyFourHourLocale();
  await shell.configureManagedCodex({
    options: true,
    reasoningOptions: true,
    steering: "reject",
  });
  const workspace = await shell.create("Invented Messenger posts");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const input = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const userPost = (text: string) =>
    transcript(chat).locator(".chat-message.user").filter({ hasText: text });
  const state = () => inspectQueuedChat(chat.id);
  const first = "Prepare release notes [approve]";
  const followup = "Include the keyboard controls\nShow the summary first";
  const approvalReply = "The check finished after permission was granted.";
  await input().fill(first);
  await input().press("Enter");
  await expect.poll(() => status(chat.id)).toBe("waiting");
  const firstTime = await userPost(first)
    .locator("time")
    .getAttribute("datetime");
  expect(Date.parse(firstTime!)).toBeGreaterThan(0);

  await input().fill("Include the keyboard controls");
  await input().press("Shift+Enter");
  await input().pressSequentially("Show the summary first");
  await expect(input()).toHaveValue(followup);
  expect(await shell.prompts()).toHaveLength(1);
  await input().press("Enter");
  await expect(
    pane().getByRole("status", { name: "Conversation status" }),
  ).toContainText("Fixture turn no longer active");
  await expect(input()).toHaveValue(followup);
  await expect(userPost("Include the keyboard controls")).toHaveCount(0);
  expect((await state()).queuedMessages ?? []).toHaveLength(0);

  await shell.configureManagedCodex({
    options: true,
    reasoningOptions: true,
    steering: "unsupported",
    messengerApprovalFinal: approvalReply,
  });
  await input().press("Enter");
  const bubble = () => userPost("Include the keyboard controls");
  await expect(bubble()).toHaveCount(1);
  await expect(input()).toHaveValue("");
  await expect(pane().locator(".message-queue")).toHaveCount(0);
  await expect(
    pane().getByRole("button", { name: "Send", exact: true }),
  ).toHaveCount(0);
  expect(await shell.prompts()).toHaveLength(1);
  // The immediate preview has its own ID until the timestamped post arrives.
  const time = () => bubble().locator("time");
  await expect(time()).toHaveCount(1);
  const original = readWorkspaceState(shell.data).conversations.find(
    ({ id }) => id === chat.id,
  )?.queuedMessages?.[0]?.post;
  expect(original).toMatchObject({
    id: await bubble().getAttribute("data-message-id"),
  });
  await expect(time()).toHaveAttribute("datetime", original!.postedAt);
  await expect(time()).toHaveText(/^\d{2}:\d{2}$/);
  expect(await bubble().locator(".message-text").innerText()).toBe(followup);
  expect(Date.parse(original!.postedAt)).toBeGreaterThanOrEqual(
    Date.parse(firstTime!),
  );
  if (
    Math.floor(Date.parse(original!.postedAt) / 60_000) ===
    Math.floor(Date.parse(firstTime!) / 60_000)
  ) {
    await expect(time()).toBeHidden();
  } else {
    await expect(time()).toBeVisible();
    const timeBox = (await time().boundingBox())!;
    const bubbleBox = (await bubble()
      .locator(".chat-user-bubble")
      .boundingBox())!;
    expect(timeBox.y + timeBox.height).toBeLessThanOrEqual(bubbleBox.y);
    expect(
      Math.abs(timeBox.x + timeBox.width - bubbleBox.x - bubbleBox.width),
    ).toBeLessThanOrEqual(1);
  }

  await pane().getByRole("button", { name: "Allow once" }).click();
  await expectHiddenNativeReply(chat, `ALLOWED ${first}`);
  await expectHiddenNativeReply(chat, "DONE Include the keyboard controls");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const received = (await state()).messages.filter(
    ({ post }) => post?.id === original!.id,
  );
  expect(received).toHaveLength(1);
  expect(received[0]?.post).toEqual(original);
  expect(await shell.prompts()).toHaveLength(2);
  await expect(bubble()).toHaveCount(1);
  await expect(time()).toHaveAttribute("datetime", original!.postedAt);
  const checkOrder = async () => {
    const laterReply = transcript(chat).getByText(approvalReply, {
      exact: true,
    });
    expect((await bubble().boundingBox())!.y).toBeLessThan(
      (await laterReply.boundingBox())!.y,
    );
  };
  await checkOrder();
  await bubble().scrollIntoViewIfNeeded();
  await shell.page.screenshot({
    path: info.outputPath("messenger-post-wide.png"),
  });

  await input().fill("Invented independent draft");
  await shell.stop();
  await shell.start();
  await useTwentyFourHourLocale();
  await expect(input()).toHaveValue("Invented independent draft");
  await expect(time()).toHaveAttribute("datetime", original!.postedAt);
  await checkOrder();
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await bubble().scrollIntoViewIfNeeded();
  await shell.page.screenshot({
    path: info.outputPath("messenger-post-narrow.png"),
  });
  await input().press("Enter");
  await expectHiddenNativeReply(chat, "DONE Invented independent draft");
  await expect.poll(() => status(chat.id)).toBe("ready");
  const restored = await state();
  expect(restored.nativeId).toBe(chat.nativeId);
  expect(
    restored.messages.filter(({ post }) => post?.id === original!.id),
  ).toHaveLength(1);
  await expect(bubble()).toHaveCount(1);
  await expect(time()).toHaveAttribute("datetime", original!.postedAt);
  expect(await shell.prompts()).toHaveLength(3);
});

test("Enter sends chat, Shift Enter inserts a line and IME and model controls do not send", async () => {
  await shell.startManagedCodex({ options: true, multipleModels: true });
  const workspace = await shell.create("Chat Enter behavior");
  const chat = await shell.newChat(workspace, "codex");
  const host = shell.pane(chat.paneId);
  const input = host.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("First line");
  await input.press("Shift+Enter");
  await input.pressSequentially("Second line");
  await expect(input).toHaveValue("First line\nSecond line");
  await input.evaluate((node) =>
    node.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        bubbles: true,
        cancelable: true,
        isComposing: true,
      }),
    ),
  );
  expect(await shell.prompts()).toHaveLength(0);
  const model = host.getByRole("button", { name: "Model", exact: true });
  await model.focus();
  await model.press("Enter");
  await expect(
    shell.page.getByRole("dialog", { name: "Actions", exact: true }),
  ).toBeVisible();
  expect(await shell.prompts()).toHaveLength(0);
  // Native dialog close events are queued. A newer focus must win if cleanup
  // reaches the renderer after the user has already returned to the composer.
  await shell.page
    .getByRole("dialog", { name: "Actions", exact: true })
    .evaluate((node: HTMLDialogElement) => {
      const closed = node.onclose;
      node.onclose = (event) => {
        (window as any).__finishMenuClose = () => closed?.call(node, event);
      };
    });
  await shell.page.keyboard.press("Escape");
  await shell.page.waitForFunction(
    () => typeof (window as any).__finishMenuClose === "function",
  );
  await input.focus();
  await shell.page.evaluate(() => (window as any).__finishMenuClose());
  await expect(input).toBeFocused();
  await input.press("Enter");
  await expect.poll(() => shell.prompts()).toHaveLength(1);
  await expect(input).toHaveValue("");
  await expect(transcript(chat)).toContainText("First line\nSecond line");
});

for (const provider of interactiveProviders) {
  test(`Busy ${provider} chat queues messages, edits in place and cancels without losing the next draft`, async () => {
    if (provider === "codex")
      await shell.startManagedCodex({ steering: "unsupported" });
    const workspace = await shell.create("Message queue");
    const chat = await shell.newChat(workspace, provider);
    await shell.send(chat.id, "First request [approve]");
    await expect.poll(() => status(chat.id)).toBe("waiting");
    const pane = shell.pane(chat.paneId);
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    if (provider === "codex") {
      // Programmatic admission still uses the editable queue.
      await shell.send(chat.id, "Original queued text");
    } else {
      await input.fill("Original queued text");
      await input.press("Enter");
    }
    const queue = pane.getByRole("region", { name: "Queued messages" });
    await expect(queue).toContainText("Original queued text");
    await expect(input).toHaveValue("");
    expect((await shell.prompts()).length).toBe(1);
    await shell.send(chat.id, "Cancel this queued text");
    await queue
      .locator(".queued-message")
      .filter({ hasText: "Cancel this queued text" })
      .getByRole("button", { name: "Cancel queued message", exact: true })
      .click();
    await expect(queue).not.toContainText("Cancel this queued text");
    const edit = queue.getByRole("button", {
      name: "Edit queued message",
      exact: true,
    });
    const field = queue.getByRole("textbox", { name: "Edit queued message" });
    await edit.click();
    await field.fill("Discard this unsaved revision");
    const cancelOrigin = queue.getByRole("button", {
      name: provider === "codex" ? "Save" : "Cancel",
      exact: true,
    });
    await shell.app!.evaluate(({ ipcMain }, id) => {
      const handler = (ipcMain as any)._invokeHandlers.get("cod:invoke");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", async (event, request) => {
        if (request.op === "conversation.queue-edit" && request.id === id) {
          (globalThis as any).queueCancelHeld = true;
          await gate;
        }
        return handler(event, request);
      });
      (globalThis as any).releaseQueueCancel = () => {
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", handler);
        release();
      };
    }, chat.id);
    await cancelOrigin.press("Escape");
    await expect
      .poll(() =>
        shell.app!.evaluate(() => (globalThis as any).queueCancelHeld),
      )
      .toBe(true);
    expect(
      await cancelOrigin.evaluate((button) => {
        // A redraw can restore focus to a replacement control while IPC is pending.
        const replacement = button.cloneNode(true) as HTMLButtonElement;
        replacement.disabled = false;
        button.replaceWith(replacement);
        replacement.focus();
        return replacement === document.activeElement;
      }),
    ).toBe(true);
    await shell.app!.evaluate(() => (globalThis as any).releaseQueueCancel());
    await expect(field).toBeHidden();
    await expect(edit).toBeFocused();
    await expect(queue).toContainText("Original queued text");
    await expect.poll(() => status(chat.id)).toBe("waiting");
    await edit.click();
    await field.fill("Revised queued text");
    const permission = (await shell.inspect(chat.id)).pendingPermissions[0];
    await shell.cli(
      "conversation",
      "permission",
      "--id",
      chat.id,
      "--request-id",
      permission.id,
      "--option-id",
      permission.options[0].id,
    );
    await expect.poll(() => status(chat.id)).toBe("ready");
    // Completion cannot dispatch the entry while its editor is open.
    expect((await shell.prompts()).length).toBe(1);
    await input.fill("Keep this next draft");
    await queue.getByRole("button", { name: "Save", exact: true }).click();
    await expect
      .poll(async () => text(await shell.inspect(chat.id)))
      .toContain("DONE Revised queued text");
    await expect(queue).toHaveCount(0);
    await expect(input).toHaveValue("Keep this next draft");
    expect((await shell.prompts()).length).toBe(2);
    await shell.stop();
    await shell.start();
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Keep this next draft");
  });
}

test("Queued messages and images survive restart and resume explicitly without replaying interrupted sends", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Durable message queue");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "Hold initial request [hold]");
  await expect.poll(() => status(chat.id)).toBe("working");
  const image = {
    reference: 1,
    mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  };
  const first = await shell.cli<{ messageId: string }>(
    "conversation",
    "send",
    "--id",
    chat.id,
    "--text",
    "Image [Image 1]",
    "--images",
    JSON.stringify([image]),
  );
  await shell.send(chat.id, "Second queued message");
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  const inspect = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  expect((await inspect()).queuedMessages?.map((m) => m.text)).toEqual([
    "Image [Image 1]",
    "Second queued message",
  ]);
  expect((await inspect()).queuedMessages?.[0].images).toEqual([image]);
  expect((await shell.prompts()).length).toBe(1);
  await shell.cli(
    "conversation",
    "queue-edit",
    "--id",
    chat.id,
    "--message-id",
    first.messageId,
    "--text",
    "Edited image [Image 1]",
  );
  const pane = shell.pane(chat.paneId);
  const queue = pane.getByRole("region", { name: "Queued messages" });
  const queuedImage = queue.locator("img");
  await expect(queuedImage).toHaveJSProperty("naturalWidth", 1);
  const firstPreview = await queuedImage.elementHandle();
  await shell.page.evaluate(async (workspace) => {
    (window as any).renderedQueueUpdate = false;
    window.cod.onState((state) => {
      const owner = state.workspaces.find(({ id }) => id === workspace);
      if (owner?.pinned)
        requestAnimationFrame(() => {
          (window as any).renderedQueueUpdate = true;
        });
    });
    await window.cod.invoke({
      op: "workspace.pin",
      id: workspace,
      pinned: true,
    });
  }, workspace);
  await expect
    .poll(() => shell.page.evaluate(() => (window as any).renderedQueueUpdate))
    .toBe(true);
  expect(
    await queuedImage.evaluate((node, before) => node === before, firstPreview),
  ).toBe(true);
  await shell.page.screenshot({
    path: test.info().outputPath("message-queue.png"),
  });
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(780, 650),
  );
  const edit = queue
    .getByRole("button", { name: "Edit queued message", exact: true })
    .first();
  await edit.focus();
  await expect(edit).toBeFocused();
  expect(
    await queue.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await shell.page.screenshot({
    path: test.info().outputPath("message-queue-narrow.png"),
  });
  await pane
    .getByRole("button", { name: "Continue queue", exact: true })
    .click();
  await expect
    .poll(async () => text(await shell.inspect(chat.id)))
    .toContain("DONE Second queued message");
  await expect
    .poll(async () => (await inspect()).queuedMessages?.length)
    .toBe(0);
  expect((await shell.prompts()).length).toBe(3);
});

test("Interrupted sends pause remaining queued messages and restart never repeats an uncertain send", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Queue interruption");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "First request [hold]");
  await expect.poll(() => status(chat.id)).toBe("working");
  await shell.send(chat.id, "Next request [hold]");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect.poll(() => status(chat.id)).toBe("ready");
  const inspect = () =>
    shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  expect((await inspect()).queuePaused).toBe(true);
  expect((await shell.prompts()).length).toBe(1);
  await shell.cli("conversation", "queue-resume", "--id", chat.id);
  await expect.poll(() => status(chat.id)).toBe("working");
  await expect
    .poll(async () => (await inspect()).queuedMessages?.[0].status)
    .toBe("sending");
  await shell.send(chat.id, "Last queued request");
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect
    .poll(async () => (await inspect()).queuedMessages?.[0].status)
    .toBe("uncertain");
  expect((await inspect()).queuePaused).toBe(true);
  expect((await shell.prompts()).length).toBe(2);
  const blocked = await shell.raw(
    "conversation",
    "queue-resume",
    "--id",
    chat.id,
  );
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("uncertain");
  const uncertain = (await inspect()).queuedMessages![0];
  await shell.cli(
    "conversation",
    "queue-remove",
    "--id",
    chat.id,
    "--message-id",
    uncertain.id,
  );
  await shell.cli("conversation", "queue-resume", "--id", chat.id);
  await expect
    .poll(async () => text(await shell.inspect(chat.id)))
    .toContain("DONE Last queued request");
  expect((await shell.prompts()).length).toBe(3);
});

for (const receipt of ["saved", "not-saved", "unknown"] as const) {
  test(`Queued Codex reconciles lost turn/start with native receipt ${receipt}`, async ({}, info) => {
    const configure = () => ({
      queuedReceiptProbe: true,
      steering: "unsupported",
    });
    await shell.startManagedCodex({
      ...configure(),
      probeQueuedStartDisconnect: receipt,
      ...(receipt === "not-saved" && {
        probeQueuedReceiptPending: "invented pending native input",
      }),
    });
    const workspace = await shell.create("Invented lost queue receipt");
    const chat = await shell.newChat(workspace, "codex");
    const pane = () => shell.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const prompt = "Invented queued admission probe";
    const draft = "Keep the separate newer invented draft";
    const bubble = () =>
      transcript(chat)
        .locator(".chat-message.user")
        .filter({ hasText: prompt });
    const inspect = () =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const retry = () =>
      bubble().getByRole("button", { name: "Retry", exact: true });
    const check = () =>
      bubble().getByRole("button", { name: "Check again", exact: true });
    const submitted = async () =>
      (await shell.prompts()).map(
        ({ message }) => message?.params?.clientUserMessageId,
      );
    await shell.send(chat.id, "Initial invented request [approve]");
    await expect.poll(() => status(chat.id)).toBe("waiting");
    await composer().fill(prompt);
    const pixels =
      receipt === "unknown"
        ? messengerChart.toString("base64")
        : "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=";
    await composer().evaluate((input, pixels) => {
      const bytes = Uint8Array.from(atob(pixels), (byte) => byte.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "invented.png", { type: "image/png" }));
      input.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
      );
    }, pixels);
    await expect(pane().locator(".composer-images img")).toHaveCount(1);
    await composer().press("Enter");
    await expect(bubble()).toHaveCount(1);
    const first = (await inspect()).queuedMessages![0];
    const post = first.post!;
    expect(first.images).toHaveLength(1);
    expect(first).toMatchObject({
      status: "queued",
      presentPost: true,
      post: { id: first.id },
    });
    await composer().fill(draft);
    await expect
      .poll(() =>
        readWorkspaceChatDraftBody(shell.data, workspace, chat.paneId),
      )
      .toContain(draft);
    await pane().getByRole("button", { name: "Allow once" }).click();
    await expect.poll(submitted).toEqual([undefined, post.id]);
    if (receipt === "saved") {
      await expect
        .poll(async () => (await inspect()).queuedMessages?.length ?? 0)
        .toBe(0);
    } else {
      await expect(bubble().getByRole("status")).toHaveText(
        "Delivery unconfirmed",
      );
      await expect(check()).toHaveCount(0);
    }
    await shell.stop();
    await shell.start();
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(composer()).toHaveValue(draft);
    await expect(bubble()).toHaveCount(1);
    await expect(bubble()).toHaveAttribute("data-message-id", post.id);
    await expect(bubble().locator("time")).toHaveAttribute(
      "datetime",
      post.postedAt,
    );
    await expect(bubble().locator(".message-text")).toHaveText(first.text);
    await expect(bubble().locator("img")).toHaveCount(1);
    if (receipt === "unknown")
      await expect(bubble().locator("img")).toHaveJSProperty(
        "naturalWidth",
        120,
      );
    await expect(pane().locator(".message-queue")).toHaveCount(0);
    await expect(check()).toHaveCount(0);
    await expect(retry()).toHaveCount(0);
    if (receipt !== "saved") {
      await expect(bubble().getByRole("status")).toHaveText(
        "Delivery unconfirmed",
      );
      expect(await submitted()).toEqual([undefined, post.id]);
      await shell.page.screenshot({
        path: info.outputPath("queued-post-unconfirmed.png"),
      });
      await shell.page.setViewportSize({ width: 640, height: 800 });
      await shell.page.screenshot({
        path: info.outputPath("queued-post-unconfirmed-narrow.png"),
      });
      await shell.configureManagedCodex(configure());
      await shell.stop();
      await shell.start();
      await shell.cli("conversation", "show", "--id", chat.id);
      if (receipt === "not-saved") {
        await expect.poll(submitted).toEqual([undefined, post.id, post.id]);
        await expectHiddenNativeReply(chat, `DONE ${prompt}`);
      } else {
        expect(await submitted()).toEqual([undefined, post.id]);
      }
      await expect(check()).toHaveCount(0);
      await expect(retry()).toHaveCount(0);
      await expect(bubble()).toHaveCount(1);
      await expect(bubble()).toHaveAttribute("data-message-id", post.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
    }
    await expect(composer()).toHaveValue(draft);
    await expect
      .poll(async () => (await inspect()).queuedMessages?.length ?? 0)
      .toBe(0);
    const saved = (await inspect()).messages.filter(
      ({ post: current }) => current?.id === post.id,
    );
    expect(saved).toHaveLength(1);
    expect(saved[0]?.images).toEqual(first.images);
    expect(await submitted()).toHaveLength(receipt === "not-saved" ? 3 : 2);
  });
}

test("A fragmented large composer request preserves its text and image through restart", async () => {
  const workspace = await shell.create("Large request fixture");
  const chat = await shell.newChat(workspace, "codex");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
    "base64",
  );
  const image = {
    reference: 1,
    mimeType: "image/png",
    name: "Invented large image",
    data: Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]).toString(
      "base64",
    ),
  };
  const wire = Buffer.from(
    JSON.stringify({
      op: "conversation.composer",
      workspace,
      paneId: chat.paneId,
      text: "Invented large request [Image 1]",
      images: [image],
    }) + "\n",
  );
  const reply = await new Promise<{ ok: boolean; error?: string }>(
    (resolve, reject) => {
      const connection = createConnection(shell.socket);
      let text = "";
      connection.setEncoding("utf8");
      connection.setTimeout(15000, () =>
        connection.destroy(new Error("Fixture request deadline")),
      );
      connection.on("error", reject);
      connection.on("data", (chunk) => {
        text += chunk;
        if (text.includes("\n")) {
          resolve(JSON.parse(text));
          connection.destroy();
        }
      });
      connection.on("connect", () => {
        void (async () => {
          for (let start = 0; start < wire.length; start += 4093) {
            if (!connection.write(wire.subarray(start, start + 4093)))
              await new Promise<void>((resolve) =>
                connection.once("drain", resolve),
              );
          }
        })();
      });
    },
  );
  expect(reply.ok, reply.error).toBe(true);
  const input = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  await expect(input()).toHaveValue("Invented large request [Image 1]");
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
  await shell.stop();
  await shell.start();
  await expect(input()).toHaveValue("Invented large request [Image 1]");
  await expect(
    shell.pane(chat.paneId).locator(".composer-images img"),
  ).toHaveCount(1);
});

for (const provider of ["codex", "kimi"] as const)
  test(`Native handoff ${provider}: pending review and form guards preserve the controller and unsent message`, async ({}, info) => {
    const workspace = await shell.create("Handoff feedback fixture");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const reviewChat = await shell.newChat(workspace, provider);
    await shell.cli(
      "review",
      "open-document",
      "--workspace",
      workspace,
      "--path",
      shell.file,
      "--conversation",
      reviewChat.id,
    );
    async function handoffAction(id: string) {
      await removalMenu(id);
      return shell.page
        .getByRole("dialog", { name: "Actions", exact: true })
        .getByRole("button", { name: "Continue in CLI", exact: true });
    }
    const beforeReview = await shell.cli<AppState>("state");
    let action = await handoffAction(reviewChat.id);
    await expect(action).toBeDisabled();
    await expect(action).toHaveAttribute("title", /pending review/);
    await shell.page.keyboard.press("Escape");
    const reviewResult = await shell.raw(
      "conversation",
      "handoff",
      "--id",
      reviewChat.id,
    );
    expect(reviewResult.code).not.toBe(0);
    expect(reviewResult.stderr).toContain("pending review");
    expect((await shell.cli<AppState>("state")).reviews).toEqual(
      beforeReview.reviews,
    );
    expect((await shell.inspect(reviewChat.id)).nativeId).toBe(
      reviewChat.nativeId,
    );
    expect(await status(reviewChat.id)).toBe("ready");

    const chat = await shell.newChat(workspace, provider);
    const unsent = "Keep my next message while handing off";
    await shell.cli(
      "conversation",
      "composer",
      "--workspace",
      workspace,
      "--pane-id",
      chat.paneId,
      "--text",
      unsent,
    );
    const file = path.join(shell.folders[0], "handoff-form.html");
    await writeFile(
      file,
      '<!doctype html><title>Invented handoff form</title><form><input name="answer"><button>Submit</button></form>',
    );
    const page = await shell.cli<{ id: string }>(
      "page",
      "open",
      "--workspace",
      workspace,
      "--conversation",
      chat.id,
      "--path",
      file,
    );
    action = await handoffAction(chat.id);
    await expect(action).toBeDisabled();
    await expect(action).toHaveAttribute("title", /interactive page/);
    await shell.page.screenshot({
      path: info.outputPath("guarded-handoff.png"),
    });
    await shell.page.keyboard.press("Escape");
    const formResult = await shell.raw(
      "conversation",
      "handoff",
      "--id",
      chat.id,
    );
    expect(formResult.code).not.toBe(0);
    expect(formResult.stderr).toContain("interactive page");
    let state = await shell.cli<AppState>("state");
    expect(state.terminals).toHaveLength(0);
    expect(
      state.conversations.find((c) => c.id === chat.id)?.handoffTerminalId,
    ).toBeUndefined();
    expect(state.browsers.some((b) => b.id === page.id)).toBe(true);
    expect(
      state.workspaces.find((w) => w.id === workspace)?.chatDrafts?.[
        chat.paneId
      ]?.text,
    ).toBe(unsent);
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    expect(await status(chat.id)).toBe("ready");
    expect(await shell.prompts()).toHaveLength(0);
    await shell.cli("browser", "close", "--id", page.id);
    action = await handoffAction(chat.id);
    await expect(action).toBeEnabled();
    await tabTo(shell.page, action);
    await shell.page.keyboard.press("Enter");
    await expect
      .poll(
        async () =>
          ((await shell.inspect(chat.id)) as unknown as ConversationState)
            .handoffTerminalId,
      )
      .toBeTruthy();
    const handed = await shell.cli<AppState>("state");
    const terminalId = handed.conversations.find(
      (c) => c.id === chat.id,
    )!.handoffTerminalId!;
    expect(handed.terminals.find((t) => t.id === terminalId)?.cwd).toBe(
      shell.folders[0],
    );
    await shell.cli("terminal", "close", "--id", terminalId);
    await shell.cli("conversation", "reclaim", "--id", chat.id);
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue(unsent);
    expect(await shell.prompts()).toHaveLength(0);
    await shell.stop();
    await shell.start();
    await shell.cli("conversation", "show", "--id", chat.id);
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue(unsent);
    expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
    expect(await shell.prompts()).toHaveLength(0);
  });

test("Chat tab menu keeps its Cod rows and focus beside a live browser", async ({}, info) => {
  const page = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      '<title>Invented neighboring page</title><body style="background:#0e7a56">Live page<script>window.menuClicks=0;addEventListener("click",()=>window.menuClicks++);</script>',
    );
  });
  await new Promise<void>((resolve) => page.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = page.address() as { port: number };
    const url = `http://127.0.0.1:${port}/`;
    const workspace = await shell.create("Invented menu workspace");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const chat = await shell.newChat(workspace, "codex");
    await shell.cli(
      "review",
      "open-document",
      "--workspace",
      workspace,
      "--path",
      shell.file,
      "--conversation",
      chat.id,
    );
    await shell.cli(
      "pane",
      "focus",
      "--workspace",
      workspace,
      "--id",
      chat.paneId,
    );
    const tab = shell.page
      .getByRole("tab")
      .and(shell.page.locator(`[data-tab-id="${chat.paneId}"]`));
    const readRows = (menu: Element) =>
      Array.from(menu.querySelectorAll("button"), (row) => {
        const rowStyle = getComputedStyle(row);
        const rect = row.getBoundingClientRect();
        const hint = row.querySelector(".menu-shortcut");
        return {
          label: row.getAttribute("aria-label"),
          shortcut: hint?.textContent ?? "",
          disabled: row.disabled,
          font: rowStyle.font,
          color: rowStyle.color,
          highlight: rowStyle.backgroundColor,
          width: rect.width,
          height: rect.height,
          hintRight: hint?.textContent
            ? rect.right - hint.getBoundingClientRect().right
            : null,
        };
      });
    const overlay = (
      action?: { key: string } | { x: number; y: number } | "capture",
    ) =>
      shell.app!.evaluate(
        async ({ BrowserWindow }, { reader, action }) => {
          for (const view of BrowserWindow.getAllWindows()[0].contentView
            .children) {
            if (!view.getVisible() || !("webContents" in view)) continue;
            const contents = view.webContents as Electron.WebContents;
            if (!contents.getURL().endsWith("/address-overlay.html")) continue;
            const menu = await contents.executeJavaScript(`(() => {
            const dialog = document.querySelector("dialog.context-menu:modal");
            return dialog && { rows: (${reader})(dialog), focused: document.activeElement?.getAttribute("aria-label") };
          })()`);
            if (!menu) return null;
            if (action === "capture") {
              return {
                ...menu,
                image: (await contents.capturePage())
                  .toPNG()
                  .toString("base64"),
              };
            }
            if (action && "key" in action) {
              contents.sendInputEvent({ type: "keyDown", keyCode: action.key });
              if (action.key === "Enter")
                contents.sendInputEvent({ type: "char", keyCode: "\r" });
              contents.sendInputEvent({ type: "keyUp", keyCode: action.key });
            } else if (action) {
              contents.sendInputEvent({
                type: "mouseDown",
                ...action,
                button: "left",
                clickCount: 1,
              });
              contents.sendInputEvent({
                type: "mouseUp",
                ...action,
                button: "left",
                clickCount: 1,
              });
            }
            return menu;
          }
          return null;
        },
        { reader: readRows.toString(), action },
      );
    const documentMenu = shell.page.getByRole("dialog", {
      name: "Actions",
      exact: true,
    });
    const openFromKeyboard = async () => {
      await tab.focus();
      await tab.press("Shift+F10");
    };
    await openFromKeyboard();
    await expect(
      documentMenu.getByRole("button", { name: "Rename", exact: true }),
    ).toBeFocused();
    const baseline = await documentMenu.evaluate(readRows);
    expect(
      baseline.find((row) => row.label === "Continue in CLI")?.disabled,
    ).toBe(true);
    expect(
      baseline.find((row) => row.label === "Close tab")?.shortcut,
    ).toBeTruthy();
    await shell.page.screenshot({
      path: info.outputPath("chat-context-document.png"),
    });
    await shell.page.keyboard.press("Escape");
    await expect(tab).toBeFocused();

    const split = await shell.cli<{ paneId: string }>(
      "pane",
      "split",
      "--workspace",
      workspace,
      "--id",
      chat.paneId,
      "--direction",
      "right",
    );
    const browser = await shell.cli<{ id: string; paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      url,
      "--source-pane",
      split.paneId,
      "--focus",
      "true",
    );
    const browserPane = shell.pane(browser.paneId);
    const viewport = browserPane.getByRole("region", {
      name: "Browser content",
    });
    await expect(viewport).toBeVisible();
    const dimensions = (await viewport.boundingBox())!;
    const browserState = () =>
      shell.app!.evaluate(async ({ BrowserWindow }, target) => {
        for (const view of BrowserWindow.getAllWindows()[0].contentView
          .children) {
          if (!view.getVisible() || !("webContents" in view)) continue;
          const contents = view.webContents as Electron.WebContents;
          if (contents.getURL() !== target) continue;
          return {
            bounds: view.getBounds(),
            page: await contents.executeJavaScript(
              "({ bridge: typeof window.cod, clicks: window.menuClicks })",
            ),
          };
        }
        return null;
      }, url);
    await expect
      .poll(async () => (await browserState())?.page)
      .toEqual({ bridge: "undefined", clicks: 0 });
    const before = await browserState();
    await openFromKeyboard();
    await expect.poll(async () => (await overlay())?.focused).toBe("Rename");
    expect((await shell.workspace(workspace)).activePaneId).toBe(
      browser.paneId,
    );
    expect((await overlay()).rows).toEqual(
      baseline.map((row) =>
        row.label === "Close tab"
          ? { ...row, shortcut: "", hintRight: null }
          : row,
      ),
    );
    expect(await browserState()).toEqual(before);
    const capture = await overlay("capture");
    await writeFile(
      info.outputPath("chat-context-overlay.png"),
      Buffer.from(capture.image, "base64"),
    );
    if (process.platform === "linux") {
      const screenshot = await shell.app!.evaluate(
        async ({ BrowserWindow, desktopCapturer, screen }) => {
          const bounds = BrowserWindow.getAllWindows()[0].getContentBounds();
          const [display] = await desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: screen.getPrimaryDisplay().size,
          });
          return display.thumbnail.crop(bounds).toPNG().toString("base64");
        },
      );
      await writeFile(
        info.outputPath("chat-context-browser.png"),
        Buffer.from(screenshot, "base64"),
      );
    }

    await overlay({ key: "Down" });
    await expect
      .poll(async () => (await overlay())?.focused)
      .toBe("Session info...");
    await overlay({ key: "Escape" });
    await expect.poll(overlay).toBeNull();
    await expect(tab).toBeFocused();
    await tab.click({ button: "right" });
    await expect.poll(async () => (await overlay())?.focused).toBeTruthy();
    await overlay({
      x: Math.round(dimensions.x + dimensions.width - 30),
      y: Math.round(dimensions.y + dimensions.height - 30),
    });
    await expect.poll(overlay).toBeNull();
    expect(await browserState()).toEqual(before);

    await shell.cli(
      "pane",
      "focus",
      "--workspace",
      workspace,
      "--id",
      chat.paneId,
    );
    await openFromKeyboard();
    await expect.poll(async () => (await overlay())?.focused).toBe("Rename");
    expect((await overlay()).rows).toEqual(baseline);
    await overlay({ key: "Enter" });
    const rename = shell.page.getByRole("textbox", {
      name: "Conversation name",
      exact: true,
    });
    await expect(rename).toBeFocused();
    await rename.press("Escape");
    await expect(tab).toBeFocused();
  } finally {
    await new Promise<void>((resolve) => page.close(() => resolve()));
  }
});

test("Native handoff waits for an already accepted review mutation before checking its guard", async () => {
  const workspace = await shell.create("Ordered handoff fixture");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const chat = await shell.newChat(workspace, "codex");
  await shell.app!.evaluate(({ ipcMain }, file) => {
    const fs = process.getBuiltinModule("fs/promises") as any;
    const open = fs.open;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    (globalThis as any).reviewReadHeld = false;
    (globalThis as any).handoffEntered = false;
    fs.open = async (...args: any[]) => {
      if (args[0] === file && !(globalThis as any).reviewReadHeld) {
        (globalThis as any).reviewReadHeld = true;
        await gate;
      }
      return open.apply(fs, args);
    };
    const handler = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", (event, request) => {
      if (request.op === "conversation.handoff")
        (globalThis as any).handoffEntered = true;
      return handler(event, request);
    });
    (globalThis as any).releaseReviewRead = () => {
      fs.open = open;
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", handler);
      release();
    };
  }, shell.file);
  await shell.page.evaluate(
    ({ workspace, id, file }) => {
      (window as any).orderedReview = window.cod.invoke({
        op: "review.open-document",
        workspace,
        conversation: id,
        path: file,
      });
    },
    { workspace, id: chat.id, file: shell.file },
  );
  await expect
    .poll(() => shell.app!.evaluate(() => (globalThis as any).reviewReadHeld))
    .toBe(true);
  await shell.page.evaluate((id) => {
    (window as any).orderedHandoff = window.cod
      .invoke({ op: "conversation.handoff", id })
      .then(
        () => ({ ok: true }),
        (error) => ({ ok: false, error: String(error) }),
      );
  }, chat.id);
  await expect
    .poll(() => shell.app!.evaluate(() => (globalThis as any).handoffEntered))
    .toBe(true);
  await shell.app!.evaluate(() => (globalThis as any).releaseReviewRead());
  await shell.page.evaluate(() => (window as any).orderedReview);
  const result = await shell.page.evaluate(
    () => (window as any).orderedHandoff,
  );
  expect(result.ok).toBe(false);
  expect(result.error).toContain("pending review");
  const state = await shell.cli<AppState>("state");
  expect(state.terminals).toHaveLength(0);
  expect(
    state.reviews?.some((review) => review.originConversationId === chat.id),
  ).toBe(true);
  expect((await shell.inspect(chat.id)).nativeId).toBe(chat.nativeId);
  expect(await status(chat.id)).toBe("ready");
  expect(await shell.prompts()).toHaveLength(0);
});

async function nativeSessionPicker(source = shell.page) {
  if (source === shell.page) await source.keyboard.press(`${modifier}+Shift+p`);
  else
    await shell.app!.evaluate(({ webContents }, url) => {
      const contents = webContents
        .getAllWebContents()
        .find((item) => item.getURL() === url)!;
      contents.focus();
      const modifiers: Array<"control" | "meta" | "shift"> = [
        process.platform === "darwin" ? "meta" : "control",
        "shift",
      ];
      contents.sendInputEvent({ type: "keyDown", keyCode: "P", modifiers });
      contents.sendInputEvent({ type: "keyUp", keyCode: "P", modifiers });
    }, source.url());
  const command = shell.page
    .getByRole("dialog", { name: "Command palette", exact: true })
    .getByRole("textbox", { name: "Filter commands", exact: true });
  await command.fill("Open existing native session");
  await command.press("Enter");
  const picker = shell.page.getByRole("dialog", {
    name: "Open existing session",
    exact: true,
  });
  await expect(picker).toBeVisible();
  await expect(
    picker.getByRole("textbox", { name: "Filter sessions", exact: true }),
  ).toBeFocused();
  return picker;
}

for (const provider of ["codex", "kimi"] as const)
  test(`Native session picker ${provider}: search, resume and refocus retain identity without inference`, async ({}, info) => {
    const factory =
      provider === "codex" ? createCodexAdapter : createKimiAdapter;
    const native: Array<{ nativeId: string; cwd: string }> = [];
    for (const [index, prompt] of [
      "First invented native history",
      "Second invented native history",
    ].entries()) {
      const adapter = factory({
        cwd: shell.folders[index],
        executable: process.execPath,
        args: JSON.parse(
          shell.environment[`COD_${provider.toUpperCase()}_ARGS`],
        ),
        env: shell.environment,
      });
      try {
        const session = await adapter.create();
        await adapter.send(prompt);
        native.push(session);
      } finally {
        await adapter.dispose();
      }
    }
    await shell.configure({
      [provider]: {
        discoveryPageSize: 1,
        sessions: native.map((session, index) => ({
          nativeId: session.nativeId,
          cwd: session.cwd,
          name: `Catalog choice ${index + 1}`,
          preview: index
            ? "Invented alpine evidence"
            : "Invented coastal evidence",
        })),
      },
    });
    const workspace = await shell.create("Native catalog task");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const original = await shell.newChat(workspace, provider);
    // The CLI reply precedes the renderer snapshot. Target the conversation,
    // rather than typing into its still-visible empty-chat placeholder.
    await expect(shell.pane(original.paneId)).toHaveAttribute(
      "aria-label",
      `${provider} conversation`,
    );
    const input = shell
      .pane(original.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await input.fill("Preserve the catalog invoker draft");
    await input.evaluate((node) =>
      (node as HTMLTextAreaElement).setSelectionRange(3, 9),
    );
    let picker = await nativeSessionPicker();
    if (provider === "kimi")
      await picker
        .getByRole("combobox", { name: "Provider", exact: true })
        .selectOption(provider);
    await expect(
      picker.getByRole("button", { name: /Catalog choice 1/ }),
    ).toBeVisible();
    await expect(
      picker.getByRole("button", { name: /Catalog choice 2.*beta repo/ }),
    ).toBeVisible();
    await shell.page.screenshot({
      path: info.outputPath("native-session-catalog.png"),
    });
    const discovery = (await shell.records()).filter(
      (record) =>
        record.message?.method ===
        (provider === "codex" ? "thread/list" : "session/list"),
    );
    expect(discovery.map((record) => record.message?.params?.cursor)).toEqual([
      undefined,
      "1",
    ]);
    expect(
      discovery.every((record) => record.message?.params?.cwd === undefined),
    ).toBe(true);
    const before = (await shell.records()).filter((record) =>
      ["thread/list", "session/list"].includes(record.message?.method ?? ""),
    ).length;
    const filter = picker.getByRole("textbox", {
      name: "Filter sessions",
      exact: true,
    });
    await filter.fill("NO SUCH CATALOG ENTRY");
    await expect(picker.getByRole("status")).toHaveText(
      "No matching sessions.",
    );
    await filter.fill("ALPINE");
    await expect(
      picker.getByRole("button", { name: /Catalog choice 2/ }),
    ).toBeVisible();
    await expect(
      picker.getByRole("button", { name: /Catalog choice 1/ }),
    ).toBeHidden();
    expect(
      (await shell.records()).filter((record) =>
        ["thread/list", "session/list"].includes(record.message?.method ?? ""),
      ).length,
    ).toBe(before);
    await filter.press("ArrowDown");
    expect((await shell.cli<AppState>("state")).conversations).toHaveLength(1);
    expect(await shell.prompts()).toHaveLength(2);
    await filter.press("Escape");
    await expect(input).toBeFocused();
    expect(
      await input.evaluate((node) => [
        (node as HTMLTextAreaElement).selectionStart,
        (node as HTMLTextAreaElement).selectionEnd,
      ]),
    ).toEqual([3, 9]);
    picker = await nativeSessionPicker();
    if (provider === "kimi")
      await picker
        .getByRole("combobox", { name: "Provider", exact: true })
        .selectOption(provider);
    const query = picker.getByRole("textbox", {
      name: "Filter sessions",
      exact: true,
    });
    await query.fill(
      `${native[1].nativeId.slice(-8)} ${path.basename(shell.folders[1])}`,
    );
    const row = picker.getByRole("button", { name: /Catalog choice 2/ });
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("title", new RegExp(native[1].nativeId));
    await picker.screenshot({
      path: info.outputPath("native-session-search.png"),
    });
    if (provider === "codex") await query.press("Enter");
    else await row.click();
    await expect(picker).toHaveCount(0);
    await expect
      .poll(
        async () => (await shell.cli<AppState>("state")).conversations.length,
      )
      .toBe(2);
    const state = await shell.cli<AppState>("state");
    const attached = state.conversations.find(
      (conversation) => conversation.nativeId === native[1].nativeId,
    )!;
    expect(
      state.workspaces.find((item) => item.id === workspace)?.chatDrafts?.[
        original.paneId
      ]?.text,
    ).toBe("Preserve the catalog invoker draft");
    expect(attached.cwd).toBe(shell.folders[1]);
    const attachedInput = shell
      .pane(attached.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
    await expect(attachedInput).toBeFocused();
    await expect(transcript(attached)).toContainText(
      "DONE Second invented native history",
    );
    await attachedInput.fill("Unsent message in the attached history");
    await expect
      .poll(
        async () =>
          (await shell.cli<AppState>("state")).workspaces.find(
            (w) => w.id === workspace,
          )?.chatDrafts?.[attached.paneId]?.text,
      )
      .toBe("Unsent message in the attached history");
    const elsewhere = await shell.create("Another native catalog task");
    const records = await shell.records();
    const duplicate = await shell.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "resume",
      "--workspace",
      elsewhere,
      "--provider",
      provider,
      "--cwd",
      shell.folders[1],
      "--native-id",
      native[1].nativeId,
    );
    expect(duplicate.id).toBe(attached.id);
    expect(duplicate.paneId).toBe(attached.paneId);
    const ownership = (items: typeof records) =>
      items.filter((record) =>
        [
          "thread/start",
          "thread/resume",
          "session/new",
          "session/load",
        ].includes(record.message?.method ?? ""),
      );
    expect(ownership(await shell.records())).toEqual(ownership(records));
    expect((await shell.cli<AppState>("state")).activeWorkspaceId).toBe(
      workspace,
    );
    await attachedInput.focus();
    await attachedInput.evaluate((node) =>
      (node as HTMLTextAreaElement).setSelectionRange(2, 8),
    );
    picker = await nativeSessionPicker();
    if (provider === "kimi")
      await picker
        .getByRole("combobox", { name: "Provider", exact: true })
        .selectOption(provider);
    if (provider === "codex") {
      await tabTo(shell.page, picker.locator("summary"));
      await shell.page.keyboard.press("Enter");
    } else
      await picker.getByText("Open by session ID", { exact: true }).click();
    const manual = picker.getByRole("textbox", {
      name: "Native session ID",
      exact: true,
    });
    await manual.fill(native[1].nativeId);
    await manual.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      isComposing: true,
    });
    await manual.dispatchEvent("keydown", {
      key: "Enter",
      code: "Enter",
      keyCode: 229,
    });
    await expect(picker).toBeVisible();
    const bindingsBefore = (await shell.records()).filter((record) =>
      ["thread/resume", "session/load"].includes(record.message?.method ?? ""),
    ).length;
    await manual.press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(attachedInput).toBeFocused();
    await expect(attachedInput).toHaveValue(
      "Unsent message in the attached history",
    );
    expect(
      await attachedInput.evaluate((node) => [
        (node as HTMLTextAreaElement).selectionStart,
        (node as HTMLTextAreaElement).selectionEnd,
      ]),
    ).toEqual([2, 8]);
    expect(
      (await shell.records()).filter((record) =>
        ["thread/resume", "session/load"].includes(
          record.message?.method ?? "",
        ),
      ).length,
    ).toBe(bindingsBefore);
    expect((await shell.cli<AppState>("state")).conversations).toHaveLength(2);
    expect(await shell.prompts()).toHaveLength(2);
  });

test("Native session picker ignores superseded results and errors, recovers from failure and preserves focus on cancel", async ({}, info) => {
  const workspace = await shell.create("Read-only native catalog");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  const chat = await shell.newChat(workspace, "codex");
  await expect(shell.pane(chat.paneId)).toHaveAttribute(
    "aria-label",
    "codex conversation",
  );
  const input = shell
    .pane(chat.paneId)
    .getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Keep this unsent message and selection");
  await input.evaluate((node) =>
    (node as HTMLTextAreaElement).setSelectionRange(4, 12),
  );
  const entry = {
    nativeId: "invented-native-catalog-id",
    cwd: shell.folders[0],
    name: "Fresh recovered session with a deliberately long invented title and repeated context. ".repeat(
      4,
    ),
    preview: "Searchable recovery evidence",
  };
  await shell.configure({
    codex: { discoveryError: true, discoveryDelayMs: 300 },
    kimi: { sessions: [entry] },
  });
  await shell.app!.evaluate(({ ipcMain }) => {
    const handler = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    (globalThis as any).pickerDiscoverySettled = { codex: 0, kimi: 0 };
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      try {
        return await handler(event, request);
      } finally {
        if (request.op === "conversation.discover")
          (globalThis as any).pickerDiscoverySettled[request.provider]++;
      }
    });
    (globalThis as any).restorePickerHandler = () => {
      ipcMain.removeHandler("cod:invoke");
      ipcMain.handle("cod:invoke", handler);
    };
  });
  let picker = await nativeSessionPicker();
  await expect
    .poll(
      async () =>
        (await shell.records()).filter(
          (record) => record.message?.method === "thread/list",
        ).length,
    )
    .toBe(1);
  await picker
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("kimi");
  await expect(
    picker.getByRole("button", { name: /Fresh recovered session/ }),
  ).toBeVisible();
  await expect
    .poll(() =>
      shell.app!.evaluate(
        () => (globalThis as any).pickerDiscoverySettled.codex,
      ),
    )
    .toBe(1);
  await shell.page.evaluate(() => window.cod.invoke({ op: "capabilities" }));
  await expect(picker.getByRole("status")).toHaveText("");
  await expect(
    picker.getByRole("textbox", { name: "Filter sessions", exact: true }),
  ).toBeFocused();
  await picker
    .getByRole("combobox", { name: "Provider", exact: true })
    .selectOption("codex");
  await expect
    .poll(
      async () =>
        (await shell.records()).filter(
          (record) => record.message?.method === "thread/list",
        ).length,
    )
    .toBe(2);
  await shell.page.keyboard.press("Escape");
  await expect(input).toBeFocused();
  expect(
    await input.evaluate((node) => [
      (node as HTMLTextAreaElement).selectionStart,
      (node as HTMLTextAreaElement).selectionEnd,
    ]),
  ).toEqual([4, 12]);
  await shell.configure({ codex: { sessions: [entry] } });
  picker = await nativeSessionPicker();
  await expect(
    picker.getByRole("button", { name: /Fresh recovered session/ }),
  ).toBeVisible();
  await expect
    .poll(() =>
      shell.app!.evaluate(
        () => (globalThis as any).pickerDiscoverySettled.codex,
      ),
    )
    .toBe(3);
  await shell.page.evaluate(() => window.cod.invoke({ op: "capabilities" }));
  await expect(picker.getByRole("status")).toHaveText("");
  await expect(
    picker.getByRole("textbox", { name: "Filter sessions", exact: true }),
  ).toBeFocused();
  await shell.configure({ codex: { discoveryError: true } });
  const provider = picker.getByRole("combobox", {
    name: "Provider",
    exact: true,
  });
  await provider.selectOption("kimi");
  await provider.selectOption("codex");
  await expect(picker.getByRole("alert")).toContainText(
    "Invented discovery failure",
  );
  const catalog = [
    entry,
    {
      ...entry,
      nativeId: "invented-catalog-in-another-folder",
      cwd: shell.folders[1],
    },
    ...Array.from({ length: 998 }, (_, index) => ({
      nativeId: `invented-catalog-${index}`,
      cwd: shell.folders[0],
      name: index ? `Invented metadata session ${index}` : "",
      preview: index ? "Metadata-only fixture" : "",
    })),
  ];
  await shell.configure({ codex: { sessions: catalog } });
  await picker
    .getByRole("textbox", { name: "Filter sessions", exact: true })
    .fill("recovery");
  await picker.getByRole("button", { name: "Retry", exact: true }).click();
  for (const cwd of shell.folders)
    await expect(
      picker.getByRole("button", {
        name: new RegExp(`Fresh recovered session.*${path.basename(cwd)}`),
      }),
    ).toHaveAttribute("aria-description", new RegExp(cwd));
  const filter = picker.getByRole("textbox", {
    name: "Filter sessions",
    exact: true,
  });
  await filter.fill("");
  await expect(picker.locator(".command-list button")).toHaveCount(1000);
  await expect(
    picker.getByRole("button", { name: /invented-catalog-0/ }),
  ).toBeVisible();
  await filter.evaluate((node) => {
    (window as any).catalogInputFrames = [];
    node.addEventListener(
      "input",
      () => {
        const started = performance.now();
        requestAnimationFrame(() =>
          (window as any).catalogInputFrames.push(performance.now() - started),
        );
      },
      { capture: true },
    );
  });
  await filter.pressSequentially("recovery");
  const samples = await filter.evaluate(async () => {
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => resolve()),
    );
    return (window as any).catalogInputFrames as number[];
  });
  expect(samples).toHaveLength(8);
  const sorted = [...samples].sort((left, right) => left - right);
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const performanceFile = info.outputPath(
    "native-session-search-performance.json",
  );
  await writeFile(
    performanceFile,
    JSON.stringify({ catalogSize: 1000, samples, p95Ms: p95 }),
  );
  await info.attach("native-session-search-performance", {
    path: performanceFile,
    contentType: "application/json",
  });
  expect(p95).toBeLessThan(200);
  await shell.page.setViewportSize({ width: 400, height: 650 });
  expect((await picker.boundingBox())!.width).toBeLessThanOrEqual(400);
  expect(
    await picker.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThanOrEqual(1);
  for (const cwd of shell.folders) {
    const name = path.basename(cwd);
    const basename = picker
      .getByRole("button", {
        name: new RegExp(`Fresh recovered session.*${name}`),
      })
      .locator(".session-picker-basename");
    await expect(basename).toHaveText(name);
    expect(
      await basename.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  await picker.screenshot({
    path: info.outputPath("native-session-search-narrow.png"),
  });
  await picker.getByRole("button", { name: "Cancel", exact: true }).click();
  await shell.page.setViewportSize({ width: 1280, height: 800 });
  await expect(picker).toHaveCount(0);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Keep this unsent message and selection");
  expect(
    await input.evaluate((node) => [
      (node as HTMLTextAreaElement).selectionStart,
      (node as HTMLTextAreaElement).selectionEnd,
    ]),
  ).toEqual([4, 12]);
  expect(await shell.prompts()).toHaveLength(0);
  expect(
    (await shell.records()).filter((record) =>
      ["thread/resume", "session/load"].includes(record.message?.method ?? ""),
    ),
  ).toHaveLength(0);
  await shell.app!.evaluate(() => (globalThis as any).restorePickerHandler());
});

for (const provider of ["codex", "kimi"] as const)
  test(`Concurrent native resume ${provider} creates one controller after delayed directory checks`, async () => {
    const factory =
      provider === "codex" ? createCodexAdapter : createKimiAdapter;
    const adapter = factory({
      cwd: shell.folders[0],
      executable: process.execPath,
      args: JSON.parse(shell.environment[`COD_${provider.toUpperCase()}_ARGS`]),
      env: shell.environment,
    });
    let nativeId: string;
    try {
      nativeId = (await adapter.create()).nativeId;
      await adapter.send("Invented native concurrency history");
    } finally {
      await adapter.dispose();
    }
    const first = await shell.create("First resume destination");
    const second = await shell.create("Second resume destination");
    await shell.app!.evaluate(({}, directory) => {
      const fs = process.getBuiltinModule("fs/promises") as any;
      const stat = fs.stat;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      (globalThis as any).resumeDirectoryChecks = 0;
      fs.stat = async (...args: any[]) => {
        if (
          args[0] === directory &&
          (globalThis as any).resumeDirectoryChecks < 2
        ) {
          (globalThis as any).resumeDirectoryChecks++;
          await gate;
        }
        return stat.apply(fs, args);
      };
      (globalThis as any).releaseResumeDirectoryChecks = () => {
        fs.stat = stat;
        release();
      };
    }, shell.folders[0]);
    const requests = [first, second].map((workspace) =>
      shell.cli<{ id: string; paneId: string; nativeId: string }>(
        "conversation",
        "resume",
        "--workspace",
        workspace,
        "--provider",
        provider,
        "--cwd",
        shell.folders[0],
        "--native-id",
        nativeId,
      ),
    );
    await expect
      .poll(() =>
        shell.app!.evaluate(() => (globalThis as any).resumeDirectoryChecks),
      )
      .toBe(2);
    await shell.app!.evaluate(() =>
      (globalThis as any).releaseResumeDirectoryChecks(),
    );
    const results = await Promise.all(requests);
    expect(results[0]).toEqual(results[1]);
    const state = await shell.cli<AppState>("state");
    expect(state.conversations).toHaveLength(1);
    expect(state.conversations[0].nativeId).toBe(nativeId);
    expect(state.conversations[0].cwd).toBe(shell.folders[0]);
    expect(
      state.workspaces
        .flatMap((workspace) => workspace.panes)
        .filter((pane) => pane.kind === "conversation"),
    ).toHaveLength(1);
    expect(
      (await shell.records()).filter((record) =>
        ["thread/resume", "session/load"].includes(
          record.message?.method ?? "",
        ),
      ),
    ).toHaveLength(1);
    expect(await shell.prompts()).toHaveLength(1);
  });

test("Native session picker returns to native browser input on cancel and focuses the attached chat on selection", async () => {
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      '<!doctype html><title>Native picker invoker</title><textarea aria-label="Native invoker">Native selected message</textarea>',
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("Fixture server address unavailable");
    const url = `http://127.0.0.1:${address.port}`;
    const workspace = await shell.create("Native browser picker task");
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const chat = await shell.newChat(workspace, "codex");
    await shell.configure({
      codex: {
        sessions: [
          {
            nativeId: chat.nativeId,
            cwd: shell.folders[0],
            name: "Already attached native chat",
          },
        ],
      },
    });
    const browser = await shell.cli<{ id: string; paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      url,
    );
    await shell.page
      .locator(`[role=tab][data-tab-id="${browser.paneId}"]`)
      .click();
    let nativePage: typeof shell.page | undefined;
    await expect
      .poll(() => {
        nativePage = shell
          .app!.context()
          .pages()
          .find((page) => page.url().startsWith(url));
        return !!nativePage;
      })
      .toBe(true);
    const input = nativePage!.getByRole("textbox", {
      name: "Native invoker",
      exact: true,
    });
    await input.click();
    await input.evaluate((node) =>
      (node as HTMLTextAreaElement).setSelectionRange(3, 10),
    );
    let picker = await nativeSessionPicker(nativePage!);
    await picker
      .getByRole("textbox", { name: "Filter sessions", exact: true })
      .press("Escape");
    await expect
      .poll(() => nativePage!.evaluate(() => document.hasFocus()))
      .toBe(true);
    await expect(input).toBeFocused();
    expect(
      await input.evaluate((node) => [
        (node as HTMLTextAreaElement).selectionStart,
        (node as HTMLTextAreaElement).selectionEnd,
      ]),
    ).toEqual([3, 10]);
    picker = await nativeSessionPicker(nativePage!);
    await picker
      .getByRole("textbox", { name: "Filter sessions", exact: true })
      .fill("Already attached");
    await expect(
      picker.getByRole("button", { name: /Already attached native chat/ }),
    ).toBeVisible();
    await picker
      .getByRole("textbox", { name: "Filter sessions", exact: true })
      .press("Enter");
    await expect(picker).toHaveCount(0);
    await expect(
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true }),
    ).toBeFocused();
    await expect
      .poll(() => shell.page.evaluate(() => document.hasFocus()))
      .toBe(true);
    expect((await shell.workspace(workspace)).activePaneId).toBe(chat.paneId);
    expect((await shell.cli<AppState>("state")).conversations).toHaveLength(1);
    expect(await shell.prompts()).toHaveLength(0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("Codex async questions retain structured replies and composer draft across active and reopened chats", async ({}, info) => {
  await shell.startManagedCodex();
  await shell.configureManagedCodex({ asyncQuestionHold: true });
  const workspace = await shell.create(
    "Invented asynchronous question workspace",
  );
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "[async-question] Prepare invented checks");
  const first = () =>
    transcript(chat).getByRole("form", { name: "Which test environment?" });
  const second = () =>
    transcript(chat).getByRole("form", {
      name: "Where should the test report go?",
    });
  const draft = () =>
    shell
      .pane(chat.paneId)
      .getByRole("textbox", { name: "Message", exact: true });
  await expect(first()).toBeVisible();
  await draft().fill("Keep this draft intact");
  const staging = first().getByRole("radio", { name: "Staging" });
  const working = shell
    .pane(chat.paneId)
    .getByRole("button", { name: "Working", exact: true });
  for (const control of [
    working,
    second().getByRole("button", { name: "Submit" }),
    second().getByRole("radio", { name: "Project" }),
    first().getByRole("button", { name: "Submit" }),
    staging,
  ]) {
    await shell.page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
  }
  await shell.page.keyboard.press("ArrowDown");
  await expect(first().getByRole("radio", { name: "Preview" })).toBeChecked();
  await expect(
    first().getByRole("radio", { name: "Preview" }).locator(".."),
  ).toHaveCSS("outline-style", "solid");
  await shell.page.screenshot({
    path: info.outputPath("async-question-active.png"),
  });
  await shell.page.keyboard.press("Enter");
  await expect(first().getByRole("status")).toHaveText("Answered");
  await expect(second().getByRole("radio", { name: "Project" })).toBeFocused();
  await expect(draft()).toHaveValue("Keep this draft intact");
  const asked = (
    await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    )
  ).messages.find((message) => message.questions?.length);
  expect(asked?.questions?.map(({ id }) => JSON.parse(id))).toEqual([
    ["request_user_input_async", asked?.id.split("/").at(-1), 0],
    ["request_user_input_async", asked?.id.split("/").at(-1), 1],
  ]);
  const initialReply = (
    await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    )
  ).messages.flatMap(({ text }) => questionAnswers(text));
  expect(initialReply).toEqual([
    {
      questionItemId: asked?.questions?.[0]?.id,
      question: "Which test environment?",
      answer: "Preview",
    },
  ]);
  const duplicate = await shell.raw(
    "conversation",
    "answer-question",
    "--id",
    chat.id,
    "--question-id",
    initialReply[0]!.questionItemId,
    "--answer",
    "Send again",
  );
  expect(duplicate.code).not.toBe(0);
  expect(duplicate.stdout + duplicate.stderr).toContain(
    "An answer was already submitted",
  );

  await shell.configureManagedCodex({});
  await expect.poll(() => status(chat.id)).toBe("ready");
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(first().getByRole("status")).toHaveText("Answered");
  await expect(first().getByRole("radio")).toHaveCount(0);
  await expect(draft()).toHaveValue("Keep this draft intact");
  await second().getByRole("radio", { name: "Other" }).check();
  await second().getByRole("radio", { name: "Other" }).press("Enter");
  const reply = second().getByRole("textbox", { name: "Your answer" });
  await expect(reply).toBeFocused();
  await reply.fill("Keep it in the release notes.");
  await shell.page.setViewportSize({ width: 640, height: 800 });
  await shell.page.screenshot({
    path: info.outputPath("async-question-other-narrow.png"),
  });
  await reply.press("Enter");
  await expect(second().getByRole("status")).toHaveText("Answered");
  await expect(draft()).toBeFocused();
  await expect(transcript(chat)).toContainText("Keep it in the release notes.");
  await expect(transcript(chat)).not.toContainText(
    "send_user_message_question_reply",
  );
  await expect(draft()).toHaveValue("Keep this draft intact");
  const finalReply = (
    await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    )
  ).messages.flatMap(({ text }) => questionAnswers(text));
  expect(
    finalReply.map(({ questionItemId, answer }) => ({
      questionItemId,
      answer,
    })),
  ).toEqual([
    { questionItemId: asked?.questions?.[0]?.id, answer: "Preview" },
    {
      questionItemId: asked?.questions?.[1]?.id,
      answer: "Keep it in the release notes.",
    },
  ]);
});

test("Codex async question does not queue a reply to a turn that rejects steering", async () => {
  await shell.startManagedCodex();
  await shell.configureManagedCodex({
    asyncQuestionHold: true,
    steering: "unsupported",
  });
  const workspace = await shell.create("Invented unsupported answer workspace");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "[async-question] Prepare invented checks");
  const first = transcript(chat).getByRole("form", {
    name: "Which test environment?",
  });
  await first.getByRole("button", { name: "Submit" }).click();
  await expect(first.getByRole("alert")).toContainText("Wait for the active");
  const after = await shell.cli<ConversationState>(
    "conversation",
    "inspect",
    "--id",
    chat.id,
  );
  expect(after.queuedMessages ?? []).toHaveLength(0);
  expect(
    after.messages.flatMap(({ text }) => questionAnswers(text)),
  ).toHaveLength(0);
  await expect(first.getByRole("button", { name: "Submit" })).toBeEnabled();
  await shell.configureManagedCodex({});
  await expect.poll(() => status(chat.id)).toBe("ready");
  const question = after.messages.find(({ questions }) => questions?.length)
    ?.questions?.[0];
  expect(question).toBeTruthy();
  await shell.cli(
    "conversation",
    "answer-question",
    "--id",
    chat.id,
    "--question-id",
    question!.id,
    "--answer",
    "Staging",
  );
  await expect(first.getByRole("status")).toHaveText("Answered");
});

test("Codex async question reconciles a missing live echo without retry", async () => {
  await shell.startManagedCodex();
  await shell.configureManagedCodex({
    asyncQuestionHold: true,
    steering: "silent",
  });
  const workspace = await shell.create("Invented missing answer echo");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "[async-question] Prepare invented checks");
  const first = () =>
    transcript(chat).getByRole("form", { name: "Which test environment?" });
  await first().getByRole("button", { name: "Submit" }).click();
  await expect(first().getByRole("status")).toHaveText(
    "Answer delivery unconfirmed",
  );
  await expect(first().getByRole("button", { name: "Submit" })).toHaveCount(0);
  await shell.configureManagedCodex({});
  await expect.poll(() => status(chat.id)).toBe("ready");
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(first().getByRole("status")).toHaveText("Answered");
  const after = await shell.cli<ConversationState>(
    "conversation",
    "inspect",
    "--id",
    chat.id,
  );
  expect(
    after.messages.flatMap(({ text }) => questionAnswers(text)),
  ).toHaveLength(1);
});

test("Messenger recovers one proven unaccepted post after reconnect", async () => {
  test.setTimeout(60_000);
  shell.environment.COD_TEST_MESSENGER_POSTS = "1";
  await shell.startManagedCodex();

  async function park(steering: "unsupported" | "silent", followup: string) {
    await shell.configureManagedCodex({ steering });
    const workspace = await shell.create(followup);
    const chat = await shell.newChat(workspace, "codex");
    const input = () =>
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    const bubble = () =>
      transcript(chat)
        .locator(".chat-message.user")
        .filter({ hasText: followup });
    await input().fill("Invented active task [hold]");
    await input().press("Enter");
    await expectHiddenNativeReply(chat, "STREAM Invented active task [hold]");
    await input().fill(followup);
    await input().press("Enter");
    await expect(input()).toHaveValue("");
    await expect(bubble()).toHaveCount(1);
    const saved = () =>
      readWorkspaceState(shell.data).conversations.find(
        ({ id }) => id === chat.id,
      )?.queuedMessages?.[0];
    const expected = steering === "unsupported" ? "queued" : "sending";
    await expect.poll(() => saved()?.status).toBe(expected);
    const post = saved()!.post!;
    expect(post.id).toBe(saved()!.id);
    expect(saved()?.resumeAfterReconnect).toEqual(
      steering === "unsupported"
        ? { workspaceId: workspace, nativeId: chat.nativeId }
        : undefined,
    );
    await expect(bubble()).toHaveAttribute("data-message-id", post.id);
    await expect(bubble().locator("time")).toHaveAttribute(
      "datetime",
      post.postedAt,
    );
    expect(
      (await shell.records())
        .filter(
          ({ message }) =>
            message?.method === "turn/steer" &&
            message.params?.threadId === chat.nativeId,
        )
        .map(({ message }) => message?.params?.clientUserMessageId),
    ).toEqual([post.id]);
    return { chat, bubble, input, post, workspace };
  }

  const known = await park("unsupported", "Invented confirmed unaccepted post");
  const stopped = await park(
    "unsupported",
    "Invented deliberately paused post",
  );
  await shell.cli("conversation", "interrupt", "--id", stopped.chat.id);
  await expect.poll(() => status(stopped.chat.id)).toBe("ready");
  const paused = await inspectQueuedChat(stopped.chat.id);
  expect(paused.queuePaused).toBe(true);
  expect(paused.queuedMessages?.[0]?.resumeAfterReconnect).toBeUndefined();
  const moved = await park(
    "unsupported",
    "Invented post with a different recovery scope",
  );
  const unknown = await park("silent", "Invented post with unverified receipt");
  const prompts = async (id: string) =>
    (await shell.prompts()).filter(
      ({ message }) =>
        message?.method === "turn/start" && message.params?.threadId === id,
    );
  for (const fixture of [known, stopped, moved, unknown])
    expect(await prompts(fixture.chat.nativeId)).toHaveLength(1);

  await unknown.input().fill("Invented separate unsent draft");
  await expect
    .poll(
      () =>
        readWorkspaceState(shell.data).workspaces.find(
          ({ id }) => id === unknown.workspace,
        )?.chatDrafts?.[unknown.chat.paneId]?.text,
    )
    .toBe("Invented separate unsent draft");
  await shell.stop();

  const saved = readWorkspaceState(shell.data);
  const wrongScope = saved.conversations.find(
    ({ id }) => id === moved.chat.id,
  )!;
  wrongScope.queuedMessages![0]!.resumeAfterReconnect!.nativeId =
    known.chat.nativeId;
  const earlierReceipt = saved.conversations.find(
    ({ id }) => id === unknown.chat.id,
  );
  delete earlierReceipt?.queuedMessages?.[0]?.steering?.receiptOwner;
  writeWorkspaceState(shell.data, saved);
  await shell.start();
  await shell.cli("conversation", "show", "--id", known.chat.id);
  await expectHiddenNativeReply(
    known.chat,
    "DONE Invented confirmed unaccepted post",
  );
  await expect.poll(() => status(known.chat.id)).toBe("ready");
  await expect(known.bubble()).toHaveCount(1);
  await expect(known.bubble().locator("time")).toHaveAttribute(
    "datetime",
    known.post.postedAt,
  );
  const resolved = await inspectQueuedChat(known.chat.id);
  expect(
    resolved.messages.filter(({ post }) => post?.id === known.post.id),
  ).toHaveLength(1);
  expect(resolved.queuedMessages ?? []).toHaveLength(0);
  expect(await prompts(known.chat.nativeId)).toHaveLength(2);

  for (const [fixture, expected] of [
    [stopped, "queued"],
    [moved, "queued"],
    [unknown, "uncertain"],
  ] as const) {
    await shell.cli("conversation", "show", "--id", fixture.chat.id);
    await expect(fixture.bubble()).toHaveCount(1);
    await expect(fixture.bubble().locator("time")).toHaveAttribute(
      "datetime",
      fixture.post.postedAt,
    );
    const restored = await inspectQueuedChat(fixture.chat.id);
    expect(restored.nativeId).toBe(fixture.chat.nativeId);
    expect(restored.queuePaused).toBe(true);
    expect(restored.queuedMessages).toMatchObject([
      { id: fixture.post.id, post: fixture.post, status: expected },
    ]);
    expect(!!restored.queuedMessages?.[0]?.steering).toBe(
      expected === "uncertain",
    );
    expect(await prompts(fixture.chat.nativeId)).toHaveLength(1);
  }

  const blocked = await shell.raw(
    "conversation",
    "queue-resume",
    "--id",
    unknown.chat.id,
  );
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("uncertain");
  const receipt = await shell.page.evaluate(
    ({ id, messageId }) =>
      window.cod.invoke({ op: "conversation.check-steer", id, messageId }),
    { id: unknown.chat.id, messageId: unknown.post.id },
  );
  expect(receipt).toEqual({ status: "delivered" });
  await expect(unknown.bubble()).toHaveCount(1);
  expect(
    (await inspectQueuedChat(unknown.chat.id)).messages.filter(
      ({ post }) => post?.id === unknown.post.id,
    ),
  ).toHaveLength(1);
  await expect(unknown.input()).toHaveValue("Invented separate unsent draft");
  expect(await prompts(unknown.chat.nativeId)).toHaveLength(1);

  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", known.chat.id);
  await expect(known.bubble()).toHaveCount(1);
  await expect(known.bubble().locator("time")).toHaveAttribute(
    "datetime",
    known.post.postedAt,
  );
  expect(await prompts(known.chat.nativeId)).toHaveLength(2);
});

for (const image of [false, true])
  test(`Detached Messenger preserves an acknowledged ${image ? "image" : "text"} reply on Stop`, async () => {
    await shell.startManagedCodex();
    const owner = new LocalProviderOwner(shell.data);
    try {
      await shell.cli(
        "settings",
        "update",
        "--values",
        '{"chat.detachedSessions":true}',
      );
      const workspace = await shell.create("Interrupted chart");
      if (image) {
        await shell.cli(
          "workspace",
          "add-folder",
          "--id",
          workspace,
          "--path",
          shell.folders[0],
        );
        await writeFile(
          path.join(shell.folders[0], "detached-chart.png"),
          messengerChart,
        );
      }
      const chat = await shell.newChat(workspace, "codex");
      const state = () =>
        readWorkspaceState(shell.data).conversations.find(
          (c) => c.id === chat.id,
        )!;
      const event = async (name: string) =>
        (await shell.records()).find(({ event }) => event === name);
      await shell.send(chat.id, "[detached-final-fixture]");
      await expect
        .poll(() => event("detached-final-fixture-waiting"))
        .toBeTruthy();
      await expect
        .poll(() => state()?.turns?.at(-1)?.acceptedInputId)
        .toBeTruthy();
      const initial = state().turns!.at(-1)!.acceptedInputId;
      const composer = () =>
        shell
          .pane(chat.paneId)
          .getByRole("textbox", { name: "Message", exact: true });
      await composer().fill("Check the latest figures");
      await composer().press("Enter");
      await expect
        .poll(() => state().turns?.at(-1)?.acceptedInputId)
        .not.toBe(initial);
      const { id: turnId, acceptedInputId } = state().turns!.at(-1)!;
      expect(acceptedInputId).toBeTruthy();
      await shell.quitWithChoice("Leave Running");
      await shell.start();
      await expect(composer()).toBeVisible();
      await shell.configureManagedCodex({
        releaseDetachedFinal: true,
        detachedFinalImage: image,
        holdMessengerAfterFinal: true,
      });
      await expect
        .poll(() => event("detached-extra-final"))
        .toMatchObject({
          error: "An explicit final already covers this input",
        });
      const receipt = (await event(
        "detached-final-fixture-accepted",
      )) as unknown as { messageId: string; duplicateMessageId: string };
      expect(receipt.messageId).toBe(receipt.duplicateMessageId);
      await shell
        .pane(chat.paneId)
        .getByRole("button", { name: "Stop", exact: true })
        .click();
      const check = async () => {
        await expect
          .poll(() => state().turns?.at(-1)?.outcome)
          .toBe("cancelled");
        await expect
          .poll(() => state().messengerMessages)
          .toMatchObject([
            {
              id: receipt.messageId,
              turnId,
              coveredInputId: acceptedInputId,
              final: true,
            },
          ]);
        expect(state().turns?.at(-1)?.messengerCompletion).toBeUndefined();
        await expect(
          transcript(chat).getByText(
            "Invented detached final for the latest input",
            { exact: true },
          ),
        ).toHaveCount(1);
        if (image)
          await expect(
            transcript(chat).getByRole("img", {
              name: "Invented offline chart",
            }),
          ).toHaveJSProperty("naturalWidth", 120);
        await expect(transcript(chat)).not.toContainText(
          "Ordinary detached fixture output still visible",
        );
      };
      await check();
      await shell.stop();
      await shell.start();
      await check();
      expect(await shell.prompts()).toHaveLength(1);
    } finally {
      await owner.stop();
    }
  });

test("Detached Codex binds Messenger to the first user steer on an external turn", async () => {
  await shell.startManagedCodex();
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Invented external task");
    const chat = await shell.newChat(workspace, "codex");
    const state = () =>
      readWorkspaceState(shell.data).conversations.find(
        (c) => c.id === chat.id,
      )!;
    const events = async (event: string) =>
      (await shell.records()).filter(
        (r) => r.event === "detached-ordinary-post-" + event,
      );
    await shell.send(chat.id, "Seed the invented task");
    await expect.poll(() => status(chat.id)).toBe("ready");
    await queueFixture(
      chat,
      "invented-active-turn",
      "[detached-ordinary-post]",
    );
    await expect.poll(() => events("waiting")).toHaveLength(1);
    await expect(transcript(chat)).toContainText("[detached-ordinary-post]");
    const input = () =>
      shell
        .pane(chat.paneId)
        .getByRole("textbox", { name: "Message", exact: true });
    const text = "Show the invented status.";
    await input().fill(text);
    await input().press("Enter");
    await expect
      .poll(() => state()?.turns?.at(-1)?.acceptedInputId)
      .toBeTruthy();
    const turn = state().turns!.at(-1)!;
    expect(turn.messengerOutput).toBe(true);
    expect(state().messages.find((m) => m.text === text)?.post?.id).toBe(
      turn.acceptedInputId,
    );
    await shell.configureManagedCodex({
      releaseDetachedOrdinaryPost: true,
      detachedMixedReplies: true,
    });
    await expect.poll(() => state()?.turns?.at(-1)?.outcome).toBe("completed");
    expect(await events("rejected")).toHaveLength(0);
    const ids = (await events("accepted")).map(
      (e) => (e as unknown as { messageId: string }).messageId,
    );
    expect(ids).toHaveLength(2);
    expect(state().messengerMessages?.map((m) => m.id)).toEqual(ids);
    expect(state().messengerMessages?.[1]?.coveredInputId).toBe(
      turn.acceptedInputId,
    );
    await shell.stop();
    await shell.start();
    await expect(
      transcript(chat).getByText(
        "Invented first checkpoint from the detached owner.",
        { exact: true },
      ),
    ).toHaveCount(1);
    await expect(
      transcript(chat).getByText(
        "Invented second checkpoint from the detached owner.",
        { exact: true },
      ),
    ).toHaveCount(1);
    expect(state().messengerMessages?.map((m) => m.id)).toEqual(ids);
    await input().press("z");
    await expect(input()).toHaveValue("z");
  } finally {
    await owner.stop();
  }
});
