import { openWorkspaceState } from "../support/workspace-state";
import {
  messengerGroupAnswer,
  messengerQuestionGroup,
  storedMessengerQuestionGroup,
} from "./helpers/chat-fixture/messenger-group";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { AppState, ConversationState } from "../../src/types";
import { modifier, tabTo, WorkspaceApp } from "./helpers/workspace-app";
import { readWorkspaceChatDraftBody } from "./helpers/workspace-state";
import { ChatApp, messengerChart } from "./helpers/chat-fixture/harness";
import {
  firstPrompt,
  followUp,
  followUpReply,
  imageReply,
  loopbackModel,
} from "./helpers/chat-fixture/claude-model";

const execute = promisify(execFile);

const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==";

async function prepareOrdinaryClaude(app: WorkspaceApp, endpoint: string) {
  await app.prepare();
  const executable = path.resolve(
    "node_modules",
    "@anthropic-ai",
    `claude-agent-sdk-${process.platform}-${process.arch}`,
    "claude",
  );
  await access(executable);
  for (const name of [
    "CLAUDECODE",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "ANTHROPIC_API_KEY",
    "COD_CLAUDE_ARGS",
    "COD_TEST_MESSENGER",
    "COD_TEST_MESSENGER_FINAL",
    "COD_TEST_MESSENGER_IMAGES",
    "COD_TEST_MESSENGER_POSTS",
  ])
    delete app.environment[name];
  Object.assign(app.environment, {
    COD_CLAUDE_EXECUTABLE: executable,
    CLAUDE_CONFIG_DIR: path.join(app.temporary, "explicit-claude"),
    ANTHROPIC_AUTH_TOKEN: "invented-explicit-token",
    ANTHROPIC_BASE_URL: endpoint,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  });
}

test("Claude applies project settings and skills on trusted fresh and resumed chats", async () => {
  test.setTimeout(60_000);
  const app = new ChatApp();
  const token = "Bearer invented-explicit-token";
  const global = await loopbackModel(token);
  const projectModel = await loopbackModel(
    token,
    undefined,
    undefined,
    undefined,
    new Map(),
  );
  const skill = "invented-project-check";
  const skillText = "Invented project skill instructions";
  try {
    await prepareOrdinaryClaude(app, global.endpoint);
    const cwd = await realpath(app.folders[0]);
    const profile = app.environment.CLAUDE_CONFIG_DIR;
    const config = path.join(app.temporary, "invented-project-settings");
    const skillFolder = path.join(config, "skills", skill);
    const hook = path.join(app.temporary, "project-started");
    await mkdir(profile);
    await mkdir(skillFolder, { recursive: true });
    await symlink(config, path.join(cwd, ".claude"));
    await writeFile(
      path.join(skillFolder, "SKILL.md"),
      `---\nname: ${skill}\ndescription: An invented project check\n---\n\n${skillText}\n`,
    );
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        model: "haiku",
        env: { ANTHROPIC_BASE_URL: global.endpoint },
      }),
    );
    await writeFile(
      path.join(config, "settings.json"),
      JSON.stringify({
        model: "sonnet",
        env: { ANTHROPIC_BASE_URL: projectModel.endpoint },
        permissions: { allow: ["AskUserQuestion"] },
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: "command", command: `printf fixture > "${hook}"` },
              ],
            },
          ],
        },
      }),
    );
    // Invented provider state for the result of the native CLI trust prompt.
    const trust = (accepted: boolean) =>
      writeFile(
        path.join(profile, ".claude.json"),
        JSON.stringify({
          projects: { [cwd]: { hasTrustDialogAccepted: accepted } },
        }),
        { mode: 0o600 },
      );
    await trust(true);
    await app.start();
    const workspace = await app.create("Invented Claude project");
    await app.cli("workspace", "add-folder", "--id", workspace, "--path", cwd);
    const draft = await app.cli<{ paneId: string }>(
      "conversation",
      "draft",
      "--workspace",
      workspace,
    );
    await app.cli(
      "conversation",
      "composer",
      "--workspace",
      workspace,
      "--pane-id",
      draft.paneId,
      "--provider",
      "claude",
      "--text",
      "Invented unsent project draft",
    );
    await app.cli(
      "conversation",
      "draft-options",
      "--workspace",
      workspace,
      "--pane-id",
      draft.paneId,
    );
    expect(
      await access(hook).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(global.requests + projectModel.requests).toBe(0);

    await trust(false);
    const newProjectChat = (workspace: string) =>
      app.cli<{ id: string; nativeId: string; paneId: string }>(
        "conversation",
        "create",
        "--workspace",
        workspace,
        "--provider",
        "claude",
        "--cwd",
        cwd,
      );
    const existing = await newProjectChat(workspace);
    await app.send(existing.id, "Invented isolated Claude turn");
    await expect
      .poll(async () => (await app.inspect(existing.id)).status)
      .toBe("ready");
    expect(global.turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: expect.stringContaining("Invented isolated Claude turn"),
          model: expect.stringMatching(/haiku/),
        }),
      ]),
    );
    expect(
      await access(hook).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
    expect(projectModel.requests).toBe(0);

    await app.stop();
    await trust(true);
    await app.start();
    await app.cli("conversation", "show", "--id", existing.id);
    await app.send(existing.id, `/${skill}`);
    await expect
      .poll(async () => (await app.inspect(existing.id)).status)
      .toBe("ready");
    expect((await app.inspect(existing.id)).nativeId).toBe(existing.nativeId);
    await expect
      .poll(() => readFile(hook, "utf8").catch(() => undefined))
      .toBe("fixture");
    expect(
      projectModel.messengerAnswers.some((body) => body.includes(skillText)),
    ).toBe(true);

    const beforeFresh = projectModel.requests;
    const freshWorkspace = await app.create("Another chat in the same project");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      freshWorkspace,
      "--path",
      cwd,
    );
    const fresh = await newProjectChat(freshWorkspace);
    await app.cli("conversation", "show", "--id", fresh.id);
    const composer = app.pane(fresh.paneId).getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill(`/${skill}`);
    await composer.press(`${modifier}+Enter`);
    await expect
      .poll(() =>
        projectModel.messengerAnswers
          .slice(beforeFresh)
          .some((body) => body.includes(skillText)),
      )
      .toBe(true);
    await expect
      .poll(async () => (await app.inspect(fresh.id)).status)
      .toBe("ready");
    const delivered = await app.inspect(fresh.id);
    expect(delivered.nativeId).toBe(fresh.nativeId);
    expect(fresh.nativeId).not.toBe(existing.nativeId);
    expect(delivered.messages.filter(({ role }) => role === "user")).toEqual([
      expect.objectContaining({ text: `/${skill}` }),
    ]);
    expect(projectModel.turns.slice(beforeFresh)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: expect.stringMatching(/sonnet/),
        }),
      ]),
    );

    for (const projectTools of [
      projectModel.toolOffers[0],
      projectModel.toolOffers[beforeFresh],
    ]) {
      expect(projectTools).toEqual(
        expect.arrayContaining(["Bash", "mcp__cod_messenger__send_message"]),
      );
      expect(projectTools).not.toContain("AskUserQuestion");
    }

    const modelRequests = projectModel.requests;
    await composer.fill("/status");
    await composer.press(`${modifier}+Enter`);
    const status = app.page.getByRole("dialog", { name: "Session status" });
    await expect(status).toBeVisible();
    await expect(status.getByText("Reading provider details...")).toBeHidden();
    expect(projectModel.requests).toBe(modelRequests);
    expect((await app.inspect(fresh.id)).messages).toEqual(delivered.messages);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await Promise.all([global.close(), projectModel.close()]);
    }
  }
});

test("Ordinary desktop Claude uses Messenger and the native completion hook", async ({}, info) => {
  const app = new ChatApp();
  const reason =
    "Send the conclusion for the latest user message with send_message(final=true).";
  const model = await loopbackModel(
    undefined,
    undefined,
    undefined,
    undefined,
    new Map([
      [
        reason,
        {
          text: "An explicit final from the native continuation\n2. Река\n3. Гора\n\n![Invented chart](chart.png)",
          final: true,
        },
      ],
    ]),
  );
  try {
    await prepareOrdinaryClaude(app, model.endpoint);
    await writeFile(path.join(app.folders[0], "chart.png"), messengerChart);
    const nativeId = randomUUID();
    const old = await execute(
      app.environment.COD_CLAUDE_EXECUTABLE!,
      ["--print", "--session-id", nativeId, followUp],
      { cwd: app.folders[0], env: app.environment, timeout: 10_000 },
    );
    expect(old.stdout).toContain(followUpReply);
    const oldRequests = model.requests;
    await app.start();
    const workspace = await app.create("Claude final coverage");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const chat = await app.cli<{ id: string; paneId: string }>(
      "conversation",
      "resume",
      "--workspace",
      workspace,
      "--provider",
      "claude",
      "--native-id",
      nativeId,
      "--cwd",
      app.folders[0],
    );
    expect(model.requests).toBe(oldRequests);
    await expect(app.pane(chat.paneId)).toContainText(followUpReply);
    await app.send(chat.id, "Invented initial reply without an explicit final");
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        ({ id }) => id === chat.id,
      )!;
    await expect
      .poll(
        async () => (await current()).turns?.at(-1)?.messengerCompletion?.state,
      )
      .toBe("covered");
    expect(model.receivedMessengerGuidance).toBe(true);
    const saved = await current();
    expect(saved.turns?.at(-1)?.messengerOutput).toBe(true);
    expect(saved.messengerMessages).toHaveLength(1);
    expect(saved.messengerMessages?.[0]?.coveredInputId).toBe(
      saved.turns?.at(-1)?.acceptedInputId,
    );
    const nativeCall = saved.tools.find(({ id }) =>
      id.endsWith(`/${saved.messengerMessages?.[0]?.callId}`),
    );
    expect(nativeCall?.phase).toBe("completed");
    await expect(app.pane(chat.paneId).locator(".tool-activity")).toHaveCount(
      0,
    );
    expect(model.messengerAnswers.some((item) => item.includes(reason))).toBe(
      true,
    );
    await expect(app.pane(chat.paneId)).toContainText(
      "An explicit final from the native continuation",
    );
    await expect(
      app.pane(chat.paneId).getByRole("img", { name: "Invented chart" }),
    ).toBeVisible();
    await expect(app.pane(chat.paneId)).not.toContainText(reason);
    expect(saved.messages.some(({ text }) => text.includes(imageReply))).toBe(
      true,
    );
    await expect(
      app.pane(chat.paneId).locator('.markdown-message ol[start="2"] li'),
    ).toHaveText(["Река", "Гора"]);
    await expect(app.pane(chat.paneId)).not.toContainText(imageReply);
    await app.page.screenshot({
      path: info.outputPath("ordinary-claude-explicit-final.png"),
    });
    await app.send(chat.id, "Invented request whose final will remain absent");
    await expect
      .poll(
        async () => (await current()).turns?.at(-1)?.messengerCompletion?.state,
      )
      .toBe("missing");
    expect((await current()).messengerMessages).toHaveLength(1);
    await expect(app.pane(chat.paneId)).not.toContainText(reason);
    await expect(
      app.pane(chat.paneId).locator('.markdown-message ol[start="2"] li'),
    ).toHaveText(["Река", "Гора"]);
    await expect(app.pane(chat.paneId)).not.toContainText(imageReply);
    await expect(
      app
        .pane(chat.paneId)
        .getByRole("status", { name: "Conversation status" }),
    ).toHaveCount(0);
    await expect(app.pane(chat.paneId).getByText(/^Working\b/)).toHaveCount(0);
    await expect(
      app.pane(chat.paneId).getByRole("button", { name: "Stop" }),
    ).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("ordinary-claude-absent-final.png"),
    });
    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", chat.id);
    await app.cli(
      "conversation",
      "native-inspect",
      "--id",
      chat.id,
      "--section",
      "status",
    );
    await expect(app.pane(chat.paneId)).toContainText(
      "An explicit final from the native continuation",
    );
    await expect(
      app.pane(chat.paneId).locator('.markdown-message ol[start="2"] li'),
    ).toHaveText(["Река", "Гора"]);
    await expect(app.pane(chat.paneId)).not.toContainText(imageReply);
    await expect(app.pane(chat.paneId)).toContainText(followUpReply);
  } finally {
    await app.cleanup();
    await model.close();
  }
});

test("Ordinary Claude retains an unavailable Messenger draft for one retry", async ({}, info) => {
  const app = new ChatApp();
  const draft = "An invented message to send when Cod messaging reconnects";
  const reply = "The invented saved draft arrived once.";
  const model = await loopbackModel(
    "Bearer invented-explicit-token",
    new Map(),
    undefined,
    undefined,
    new Map([[draft, { text: reply, final: true }]]),
  );
  try {
    await prepareOrdinaryClaude(app, model.endpoint);
    const bundled = app.environment.COD_CLAUDE_EXECUTABLE!;
    app.environment.COD_CLAUDE_EXECUTABLE = path.resolve(
      "tests/e2e/helpers/claude-follow-up.mjs",
    );
    app.environment.CLAUDE_FIXTURE_MCP_UNAVAILABLE = "1";
    await app.start();
    const workspace = await app.create("Invented Claude availability");
    const chat = await app.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      "claude",
      "--cwd",
      app.folders[0],
    );
    const pane = () => app.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        ({ id }) => id === chat.id,
      )!;

    await composer().fill(draft);
    await composer().press(`${modifier}+Enter`);
    await expect(pane()).toContainText(
      "Claude Code could not connect to Cod messaging. Your message was not sent.",
    );
    await expect(composer()).toHaveValue(draft);
    expect((await current()).turns ?? []).toHaveLength(0);
    expect((await current()).messages).toHaveLength(0);
    await expect(
      access(path.join(app.environment.CLAUDE_CONFIG_DIR!, "follow-ups.jsonl")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(model.requests).toBe(0);
    await app.page.screenshot({
      path: info.outputPath("ordinary-claude-unavailable.png"),
    });

    await app.stop();
    app.environment.COD_CLAUDE_EXECUTABLE = bundled;
    delete app.environment.CLAUDE_FIXTURE_MCP_UNAVAILABLE;
    await app.start();
    await expect(composer()).toHaveValue(draft);
    expect((await current()).nativeId).toBe(chat.nativeId);
    expect(model.requests).toBe(0);
    await composer().press(`${modifier}+Enter`);
    await expect(pane().getByText(reply, { exact: true })).toBeVisible();
    await expect(composer()).toHaveValue("");
    await expect.poll(async () => (await current()).status).toBe("ready");
    expect(
      model.turns.filter(({ text }) => text.split("\n").at(-1) === draft),
    ).toHaveLength(1);
    expect(
      (await current()).messages.filter(({ role }) => role === "user"),
    ).toHaveLength(1);
    expect(
      (await current()).messengerMessages?.map(({ text }) => text),
    ).toEqual([reply]);
  } finally {
    await app.cleanup();
    await model.close();
  }
});

for (const scenario of [
  "active response",
  "pending approval",
  "paused restart",
] as const)
  test(`Ordinary Claude keeps a busy post in the chat (${scenario})`, async ({}, info) => {
    const app = new WorkspaceApp();
    const first = "Check the invented release summary";
    const followup = "Add the sample installation notes";
    const afterRestart = "Confirm which sample version was used";
    const later = "Add an invented note while sending is paused";
    const laterFinal = "The additional note is included.";
    const firstFinal = "The sample release summary is checked.";
    const followupFinal = "The sample installation notes are included.";
    const restartFinal = "The sample version is 1.2.3.";
    const needsApproval = scenario !== "active response";
    const restartPending = scenario === "paused restart";
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = await loopbackModel(
      undefined,
      needsApproval ? new Map([[first, "invented-busy-marker"]]) : undefined,
      undefined,
      undefined,
      new Map([
        [first, { text: firstFinal, final: true }],
        [followup, { text: followupFinal, final: true }],
        [afterRestart, { text: restartFinal, final: true }],
        [later, { text: laterFinal, final: true }],
      ]),
      needsApproval ? undefined : { prompt: first, release: held },
    );
    try {
      await prepareOrdinaryClaude(app, model.endpoint);
      expect(
        Object.keys(app.environment).filter((key) =>
          key.startsWith("COD_TEST_MESSENGER"),
        ),
      ).toEqual([]);
      await app.start();
      const workspace = await app.create("Invented release notes");
      await app.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        app.folders[0],
      );
      const chat = await app.cli<{ id: string; paneId: string }>(
        "conversation",
        "create",
        "--workspace",
        workspace,
        "--provider",
        "claude",
        "--cwd",
        app.folders[0],
      );
      const current = async () =>
        (await app.cli<AppState>("state")).conversations.find(
          ({ id }) => id === chat.id,
        )!;
      const pane = () => app.pane(chat.paneId);
      const composer = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      const deny = () =>
        pane().getByRole("button", { name: "Deny", exact: true });
      const draft = async () =>
        (await app.cli<AppState>("state")).workspaces.find(
          ({ id }) => id === workspace,
        )?.chatDrafts?.[chat.paneId]?.text;
      const transcript = () =>
        pane().getByRole("region", { name: "Conversation transcript" });
      const bubble = () =>
        transcript()
          .locator(".chat-message.user")
          .filter({ hasText: followup });
      const stop = () =>
        pane().getByRole("button", { name: "Stop", exact: true });
      const send = async (prompt: string) => {
        await composer().fill(prompt);
        await composer().press("Enter");
        await expect(composer()).toHaveValue("");
      };
      await send(first);
      await expect
        .poll(() =>
          model.turns.some(({ text }) => text.split("\n").at(-1) === first),
        )
        .toBe(true);
      if (needsApproval) await expect(deny()).toBeVisible();
      const original = await current();
      expect(original.turns?.at(-1)?.messengerOutput).toBe(true);
      const firstPost = original.messages.find(
        ({ text }) => text === first,
      )?.post;
      expect(firstPost).toBeTruthy();
      expect(firstPost!.id).toBe(original.turns?.at(-1)?.acceptedInputId);
      await expect(stop()).toBeVisible();
      await send(followup);
      await expect(bubble()).toHaveCount(1);
      await expect(pane().locator(".message-queue")).toHaveCount(0);
      await expect(stop()).toBeVisible();
      const pending = (await current()).queuedMessages?.find(
        ({ text }) => text === followup,
      );
      expect(pending?.post).toBeTruthy();
      expect(pending?.presentPost).toBe(true);
      const post = pending!.post!;
      expect(post.id).toBe(pending!.id);
      await expect(bubble()).toHaveAttribute("data-message-id", post.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
      expect(model.turns.some(({ text }) => text.includes(followup))).toBe(
        false,
      );
      await app.page.screenshot({
        path: info.outputPath("claude-explicit-busy-post.png"),
      });

      await composer().fill(afterRestart);
      await expect.poll(draft).toBe(afterRestart);
      if (restartPending) {
        await app.quitWithChoice("Stop");
        await app.start();
        await app.cli("conversation", "show", "--id", chat.id);
        await expect(deny()).toHaveCount(0);
        await expect(composer()).toHaveValue(afterRestart);
        await expect(bubble()).toHaveCount(1);
        await expect(bubble()).toHaveAttribute("data-message-id", post.id);
        await expect(bubble().locator("time")).toHaveAttribute(
          "datetime",
          post.postedAt,
        );
        expect((await current()).queuedMessages).toEqual([
          expect.objectContaining({ id: post.id, post, status: "queued" }),
        ]);
        expect(model.turns.some(({ text }) => text.includes(followup))).toBe(
          false,
        );
        await send(later);
        const laterBubble = () =>
          transcript().locator(".chat-message.user").filter({ hasText: later });
        await expect(laterBubble()).toHaveCount(1);
        const parked = (await current()).queuedMessages!;
        expect(parked.map(({ text }) => text)).toEqual([followup, later]);
        const laterPost = parked[1].post!;
        expect(parked[1]).toMatchObject({
          id: laterPost.id,
          status: "queued",
          presentPost: true,
        });
        expect(laterPost.order).toBeGreaterThan(post.order);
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
          await expect(pane().locator(".message-queue")).toHaveCount(0);
        };
        await expectLaterPost();
        await composer().fill(afterRestart);
        await expect.poll(draft).toBe(afterRestart);
        await app.stop();
        await app.start();
        await app.cli("conversation", "show", "--id", chat.id);
        await expectLaterPost();
        await expect(composer()).toHaveValue(afterRestart);
        expect((await current()).queuedMessages).toEqual(parked);
        expect(
          model.turns.some(
            ({ text }) => text.includes(followup) || text.includes(later),
          ),
        ).toBe(false);
        const resume = pane().getByRole("button", {
          name: "Resume sending",
          exact: true,
        });
        await expect(resume).toHaveCount(1);
        await expect(pane().locator(".message-queue")).toHaveCount(0);
        await expect(
          bubble().getByRole("button", {
            name: "Cancel message",
            exact: true,
          }),
        ).toBeVisible();
        await app.page.screenshot({
          path: info.outputPath("claude-paused-post.png"),
        });
        await app.app!.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0].setContentSize(780, 650),
        );
        await resume.focus();
        await expect(resume).toBeFocused();
        await app.page.screenshot({
          path: info.outputPath("claude-paused-post-narrow.png"),
        });
        await resume.press("Enter");
        await expect(composer()).toBeFocused();
        await expect(
          transcript().getByText(laterFinal, { exact: true }),
        ).toBeVisible();
        await expectLaterPost();
        expect(
          (await current()).messages.find(
            ({ post: saved }) => saved?.id === laterPost.id,
          )?.post,
        ).toEqual(laterPost);
        expect(
          model.turns
            .map(({ text }) => text.split("\n").at(-1))
            .filter((text) => text === followup || text === later),
        ).toEqual([followup, later]);
      } else if (needsApproval) {
        await deny().click();
      } else {
        release();
      }
      await expect(
        transcript().getByText(followupFinal, { exact: true }),
      ).toBeVisible();
      await expect.poll(async () => (await current()).status).toBe("ready");
      await expect(stop()).toHaveCount(0);
      const complete = await current();
      const savedFollowup = complete.messages.find(
        ({ role, text }) => role === "user" && text === followup,
      );
      expect(savedFollowup).toBeTruthy();
      const receipt = complete.turns?.find(
        ({ id }) => id === savedFollowup!.turnId,
      );
      const nativeMessageId = savedFollowup!.id.split("/").at(-1);
      expect(savedFollowup!.id).toBe(
        `claude/live/${complete.nativeId}/${nativeMessageId}`,
      );
      expect(complete.queuedMessages ?? []).toHaveLength(0);
      expect(savedFollowup!.post).toEqual(post);
      expect(
        model.turns.filter(({ text }) => text.split("\n").at(-1) === followup),
      ).toHaveLength(1);
      const finals = complete.messengerMessages?.map(
        ({ text, coveredInputId }) => ({
          text,
          coveredInputId,
        }),
      );
      const followupReceipt = {
        text: followupFinal,
        coveredInputId: nativeMessageId,
      };
      if (needsApproval) {
        expect(finals?.filter(({ text }) => text === followupFinal)).toEqual([
          followupReceipt,
        ]);
        await expect(
          access(path.join(app.folders[0], "invented-busy-marker")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(finals).toEqual([
          { text: firstFinal, coveredInputId: firstPost?.id },
          followupReceipt,
        ]);
      }
      expect(receipt?.acceptedInputId).toBe(nativeMessageId);
      expect(receipt?.messengerCompletion).toEqual({
        inputId: nativeMessageId,
        state: "covered",
      });
      await expect(bubble()).toHaveCount(1);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );

      const modelRequests = model.turns.length;
      await expect(composer()).toHaveValue(afterRestart);
      await app.stop();
      await app.start();
      await expect(composer()).toHaveValue(afterRestart);
      await expect(bubble()).toHaveCount(1);
      await expect(bubble()).toHaveAttribute("data-message-id", post.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
      expect((await current()).nativeId).toBe(complete.nativeId);
      expect((await current()).messengerMessages).toEqual(
        complete.messengerMessages,
      );
      expect(model.turns).toHaveLength(modelRequests);
      await composer().press("Enter");
      await expect(
        transcript().getByText(restartFinal, { exact: true }),
      ).toBeVisible();
      await expect.poll(async () => (await current()).status).toBe("ready");
      const resumed = await current();
      expect(resumed.nativeId).toBe(complete.nativeId);
      expect(
        resumed.messages.filter(({ text }) => text === followup),
      ).toHaveLength(1);
      expect(resumed.messengerMessages?.slice(0, -1)).toEqual(
        complete.messengerMessages,
      );
      expect(
        model.turns
          .slice(modelRequests)
          .filter(({ text }) => text.includes(followup)),
      ).toHaveLength(0);
      await expect(pane().locator(".message-queue")).toHaveCount(0);
      await app.page.screenshot({
        path: info.outputPath("claude-explicit-reopened.png"),
      });
    } finally {
      release();
      await app.cleanup();
      await model.close();
    }
  });

test("Claude native messenger keeps a pending question across a full process restart", async () => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  const app = new WorkspaceApp();
  const model = await loopbackModel(
    undefined,
    undefined,
    undefined,
    undefined,
    new Map<string, string | { questions: typeof messengerQuestionGroup }>([
      ["Invented live chat question", "What did you choose?"],
      ["Invented restart chat question", "What should happen after restart?"],
      [
        "Invented live grouped chat question",
        { questions: messengerQuestionGroup },
      ],
      [
        "Invented restart grouped chat question",
        { questions: messengerQuestionGroup },
      ],
    ]),
    undefined,
    20,
  );
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "messenger-claude"),
      ANTHROPIC_AUTH_TOKEN: "invented-messenger-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const workspace = await app.create("Claude messenger fixture");
    const chat = await app.cli<{
      id: string;
      paneId: string;
      nativeId: string;
    }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      "claude",
      "--cwd",
      app.folders[0],
    );
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        ({ id }) => id === chat.id,
      )!;
    const messages = async () => (await current()).messengerMessages ?? [];
    const card = (title: string) =>
      app.page.getByRole("form", { name: title, exact: true });
    const submit = async (title: string, text: string) => {
      const field = card(title).getByRole("textbox", { name: "Your answer" });
      await field.fill(text);
      await field.press("Enter");
    };
    const send = (text: string) =>
      app.cli("conversation", "send", "--id", chat.id, "--text", text);
    await send("Invented live chat question");
    await expect.poll(async () => (await messages()).length).toBe(1);
    await submit("What did you choose?", "An answer in the active response.");
    await expect
      .poll(async () => (await messages())[0]?.answer?.delivery)
      .toBe("delivered");
    await expect.poll(async () => (await current()).status).toBe("ready");
    expect(
      model.messengerAnswers.some((item) =>
        item.includes("An answer in the active response."),
      ),
    ).toBe(true);
    await send("Invented restart chat question");
    await expect.poll(async () => (await messages()).length).toBe(2);
    const second = (await messages())[1];
    await app.quitWithChoice("Stop");
    const afterShutdown = model.requests;
    await app.start();
    expect((await current()).nativeId).toBe(chat.nativeId);
    expect((await messages())[1]).toEqual(second);
    expect(model.requests).toBe(afterShutdown);
    await expect(card("What did you choose?")).toContainText(
      "Your answer — An answer in the active response.",
    );
    await submit(
      "What should happen after restart?",
      "A recovered structured answer.",
    );
    await expect
      .poll(async () => (await messages())[1]?.answer?.delivery)
      .toBe("delivered");
    expect(
      model.messengerAnswers.some(
        (item) =>
          item.includes("A recovered structured answer.") &&
          item.includes(second.id),
      ),
    ).toBe(true);
    await expect(card("What should happen after restart?")).toContainText(
      "Your answer — A recovered structured answer.",
    );
    await expect(
      app.page.getByText("Cod question answer:", { exact: false }),
    ).toHaveCount(0);
    expect((await messages()).length).toBe(2);

    for (const route of ["live", "restart"]) {
      await expect.poll(async () => (await current()).status).toBe("ready");
      const index = (await messages()).length;
      await send(`Invented ${route} grouped chat question`);
      await expect
        .poll(async () => (await messages())[index]?.questions)
        .toEqual(storedMessengerQuestionGroup);
      const group = (await messages())[index];
      const submit = (sendSaved = false) =>
        app.page.evaluate(
          (request) =>
            window.cod.invoke({
              op: "conversation.messenger-answer",
              ...request,
            }),
          {
            id: chat.id,
            messageId: group.id,
            answer: messengerGroupAnswer,
            sendSaved,
          },
        );
      if (route === "restart") {
        await app.quitWithChoice("Stop");
        const afterShutdown = model.requests;
        const recorded = {
          value: messengerGroupAnswer,
          submittedAt: new Date().toISOString(),
          delivery: "recorded",
        };
        {
          using database = openWorkspaceState(app.data);
          const update = database.prepare(
            "UPDATE records SET body = json_set(body, ?, json(?)) WHERE kind = 'conversation' AND id = ?",
          );
          expect(
            Number(
              update.run(
                `$.messengerMessages[${index}].answer`,
                JSON.stringify(recorded),
                chat.id,
              ).changes,
            ),
          ).toBe(1);
        }
        await app.start();
        expect((await current()).nativeId).toBe(chat.nativeId);
        expect((await messages())[index]).toEqual({
          ...group,
          answer: recorded,
        });
        expect(model.requests).toBe(afterShutdown);
        expect(await submit()).toMatchObject({ answer: recorded });
        expect(model.requests).toBe(afterShutdown);
      }
      await submit(route === "restart");
      await expect
        .poll(async () => (await messages())[index]?.answer)
        .toMatchObject({
          delivery: "delivered",
          value: messengerGroupAnswer,
        });
      const result = () =>
        model.messengerAnswers.some(
          (item) =>
            item.includes(group.id) &&
            item.includes("An invented grouped reply"),
        );
      await expect.poll(result).toBe(true);
    }
    expect((await messages()).length).toBe(4);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

test("Claude permission Settings apply on the first safe local send", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  test.setTimeout(120_000);
  const app = new WorkspaceApp();
  const markers = new Map([
    ["Run the default fixture", "fixture-default"],
    ["Run the bypass fixture", "fixture-bypass"],
    ["Run the restored default fixture", "fixture-restored"],
    ["Run the new chat fixture", "fixture-new-chat"],
    ["Run the policy fixture", "fixture-policy"],
  ]);
  const model = await loopbackModel(
    "Bearer invented-permissions-token",
    markers,
    undefined,
    undefined,
    undefined,
    undefined,
    // Include the unanswered Stop reminders for ordinary and Review sends.
    32,
  );
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-permissions"),
      ANTHROPIC_AUTH_TOKEN: "invented-permissions-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const newWorkspace = async (name: string) => {
      const id = await app.create(name);
      await app.cli(
        "workspace",
        "add-folder",
        "--id",
        id,
        "--path",
        app.folders[0],
      );
      await button("Provider").click();
      await button("Claude Code").click();
      return id;
    };
    const button = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const settings = () =>
      app.page.getByRole("dialog", { name: "Settings", exact: true });
    const mode = () =>
      settings().getByRole("combobox", { name: "Claude Code permission mode" });
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const openSettings = async () => {
      await app.command("Settings...");
      await settings()
        .getByRole("searchbox", { name: "Search settings" })
        .fill("Claude");
      await expect(mode()).toBeEnabled();
    };
    const closeSettings = () =>
      settings().getByRole("button", { name: "Close", exact: true }).click();
    const workspace = await newWorkspace(
      "Invented Claude permission workspace",
    );
    const chatIn = async (id: string) =>
      (await app.cli<AppState>("state")).conversations.find(
        (chat) => chat.workspaceId === id,
      );
    const ready = (id = workspace) =>
      expect.poll(async () => (await chatIn(id))?.status).toBe("ready");
    const createFromCli = async (id: string) => {
      const before = model.requests;
      const chat = await app.cli<{ id: string; nativeId: string }>(
        "conversation",
        "create",
        "--workspace",
        id,
        "--provider",
        "claude",
        "--cwd",
        app.folders[0],
      );
      expect(model.requests).toBe(before);
      expect((await chatIn(id))?.messages).toEqual([]);
      return chat;
    };
    const sendFromCli = (id: string, text: string) =>
      app.cli("conversation", "send", "--id", id, "--text", text);
    const send = async (prompt: string) => {
      await composer().fill(prompt);
      await composer().press(`${modifier}+Enter`);
    };
    const usesMarker = async (file: string) => {
      await expect
        .poll(async () =>
          readFile(path.join(app.folders[0], file), "utf8").catch(
            () => undefined,
          ),
        )
        .toBe("invented");
    };
    const local = await createFromCli(workspace);
    await sendFromCli(local.id, "Run the default fixture");
    await expect(button("Deny")).toBeVisible();
    await expect(button("Permission mode")).toHaveCount(0);
    const chat = (await chatIn(workspace))!;
    const pending = chat.pendingPermissions.map(({ id }) => id);
    expect(pending).toHaveLength(1);

    const remoteReply = await new Promise<{ ok: boolean; error?: string }>(
      (resolve, reject) => {
        const socket = createConnection(app.socket);
        socket.setTimeout(3_000, () =>
          socket.destroy(new Error("Socket timeout")),
        );
        socket.setEncoding("utf8");
        let text = "";
        socket.on("connect", () =>
          socket.write(
            JSON.stringify({
              op: "settings.update",
              values: { "claude.permissionMode": "bypassPermissions" },
              trustedUi: true,
            }) + "\n",
          ),
        );
        socket.on("data", (chunk) => {
          text += chunk;
          if (text.includes("\n")) {
            socket.destroy();
            try {
              resolve(JSON.parse(text));
            } catch (error) {
              reject(error);
            }
          }
        });
        socket.on("error", reject);
      },
    );
    expect(remoteReply.ok).toBe(false);

    await app.app!.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox.bind(dialog);
      dialog.showMessageBox = ((
        ...args: Parameters<typeof dialog.showMessageBox>
      ) => {
        const options = args.at(-1) as import("electron").MessageBoxOptions;
        if (options.title !== "Claude Code permissions")
          return original(...args);
        const verification = globalThis as typeof globalThis & {
          permissionDialogs?: Array<{ defaultId?: number; cancelId?: number }>;
        };
        (verification.permissionDialogs ??= []).push({
          defaultId: options.defaultId,
          cancelId: options.cancelId,
        });
        return Promise.resolve({
          response: verification.permissionDialogs.length === 1 ? 0 : 1,
          checkboxChecked: false,
        });
      }) as typeof dialog.showMessageBox;
    });
    const beforeChoice = model.requests;
    await openSettings();
    await expect(mode()).toHaveValue("default");
    await mode().selectOption("bypassPermissions");
    await expect(mode()).toHaveValue("default");
    await expect(mode()).toBeEnabled();
    await mode().selectOption("bypassPermissions");
    await expect(mode()).toHaveValue("bypassPermissions");
    await expect(mode()).toBeEnabled();
    expect(model.requests).toBe(beforeChoice);
    expect(
      (await chatIn(workspace))?.pendingPermissions.map(({ id }) => id),
    ).toEqual(pending);
    await app.page.screenshot({
      path: info.outputPath("claude-permission-settings.png"),
    });
    await closeSettings();
    await button("Deny").click();
    await ready();
    await expect(
      access(path.join(app.folders[0], "fixture-default")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });

    const previousTurn = (await chatIn(workspace))?.turns?.at(-1)?.id;
    await sendFromCli(local.id, "Run the bypass fixture");
    await usesMarker("fixture-bypass");
    await expect
      .poll(async () => {
        const conversation = await chatIn(workspace);
        const turn = conversation?.turns?.at(-1);
        return (
          conversation?.status === "ready" &&
          !!turn?.finishedAt &&
          turn.id !== previousTurn
        );
      })
      .toBe(true);
    expect((await chatIn(workspace))?.nativeId).toBe(chat.nativeId);
    await expect(button("Deny")).toHaveCount(0);
    await expect(button("Permission mode")).toHaveCount(0);
    expect(
      await app.app!.evaluate(
        () =>
          (globalThis as typeof globalThis & { permissionDialogs?: unknown[] })
            .permissionDialogs,
      ),
    ).toEqual([
      { defaultId: 0, cancelId: 0 },
      { defaultId: 0, cancelId: 0 },
    ]);

    const beforeRestart = model.requests;
    await app.stop();
    await app.start();
    await openSettings();
    await expect(mode()).toHaveValue("bypassPermissions");
    await closeSettings();
    expect(model.requests).toBe(beforeRestart);
    const openReview = async (
      target: string,
      conversation: string,
      name: string,
    ) => {
      const file = path.join(app.folders[0], name + ".md");
      await writeFile(file, "# Invented review\n");
      return app.cli<{ paneId: string; reviewId: string; roundId: string }>(
        "review",
        "open-document",
        "--workspace",
        target,
        "--path",
        file,
        "--conversation",
        conversation,
      );
    };
    const modeAfterFeedback = async (paneId: string) => {
      await expect(
        app.pane(paneId).getByText("Feedback sent", { exact: true }),
      ).toBeVisible();
      const native = await app.page.evaluate(async (id) => {
        const state = await window.cod.invoke<AppState>({ op: "state" });
        return state.conversations.find((c) => c.id === id);
      }, local.id);
      expect(native?.nativeId).toBe(chat.nativeId);
      return native?.claudePermissionMode;
    };
    const feedback = await openReview(workspace, local.id, "after-restart");
    const pane = app.pane(feedback.paneId);
    await pane
      .getByRole("textbox", { name: "Review source", exact: true })
      .press(modifier + "+Shift+M");
    await pane
      .getByRole("textbox", { name: "Comment", exact: true })
      .fill("Check this example");
    await pane
      .getByRole("button", { name: "Save comment", exact: true })
      .click();
    await pane
      .getByRole("button", { name: "Send feedback", exact: true })
      .press("Enter");
    expect(await modeAfterFeedback(feedback.paneId)).toBe("bypassPermissions");
    const afterReview = model.requests;
    const firstWorkspace = await newWorkspace("Invented first Claude send");
    expect(await chatIn(firstWorkspace)).toBeUndefined();
    expect(model.requests).toBe(afterReview);
    await app.page.screenshot({
      path: info.outputPath("claude-permission-new-chat.png"),
    });
    const newChat = await createFromCli(firstWorkspace);
    await sendFromCli(newChat.id, "Run the new chat fixture");
    await ready(firstWorkspace);
    await usesMarker("fixture-new-chat");
    expect(
      (await chatIn(firstWorkspace))?.messages.filter(
        ({ role }) => role === "user",
      ),
    ).toHaveLength(1);

    await openSettings();
    await mode().selectOption("default");
    await expect(mode()).toBeEnabled();
    await expect(mode()).toHaveValue("default");
    await closeSettings();
    await sendFromCli(newChat.id, "Run the restored default fixture");
    await expect(button("Deny")).toBeVisible();
    await button("Deny").click();
    await ready(firstWorkspace);
    expect((await chatIn(firstWorkspace))?.nativeId).toBe(newChat.nativeId);
    await expect(
      access(path.join(app.folders[0], "fixture-restored")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await app.cli("workspace", "focus", "--id", workspace);
    const restored = await openReview(workspace, local.id, "restored");
    const submitFromCli = (review: typeof restored) =>
      app.cli(
        "review",
        "submit",
        "--id",
        review.reviewId,
        "--round",
        review.roundId,
        "--request-id",
        randomUUID(),
      );
    await submitFromCli(restored);
    expect(await modeAfterFeedback(restored.paneId)).toBe("default");

    await app.app!.evaluate(({ dialog }) => {
      const original = dialog.showMessageBox.bind(dialog);
      dialog.showMessageBox = ((
        ...args: Parameters<typeof dialog.showMessageBox>
      ) => {
        const options = args.at(-1) as import("electron").MessageBoxOptions;
        return options.title === "Claude Code permissions"
          ? Promise.resolve({ response: 1, checkboxChecked: false })
          : original(...args);
      }) as typeof dialog.showMessageBox;
    });
    await openSettings();
    await mode().selectOption("bypassPermissions");
    await expect(mode()).toBeEnabled();
    await expect(mode()).toHaveValue("bypassPermissions");
    await closeSettings();
    await app.stop();
    app.environment.COD_CLAUDE_ARGS = JSON.stringify([
      "--settings",
      JSON.stringify({
        permissions: { disableBypassPermissionsMode: "disable" },
      }),
    ]);
    await app.start();
    const policyWorkspace = await newWorkspace(
      "Invented Claude policy restriction",
    );
    const policy = await createFromCli(policyWorkspace);
    const beforePolicy = model.requests;
    const rejected = await app.raw(
      "conversation",
      "send",
      "--id",
      policy.id,
      "--text",
      "Run the policy fixture",
    );
    expect(rejected.code).not.toBe(0);
    expect(rejected.stderr).toContain(
      "Claude Code did not allow Bypass confirmations.",
    );
    expect(model.requests).toBe(beforePolicy);
    await send("Run the policy fixture");
    await expect(
      app.page.getByText("Claude Code did not allow Bypass confirmations.", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(composer()).toHaveValue("Run the policy fixture");
    expect(model.requests).toBe(beforePolicy);
    expect(
      (await chatIn(policyWorkspace))?.messages.filter(
        ({ role }) => role === "user",
      ),
    ).toHaveLength(0);
    const blocked = await openReview(policyWorkspace, policy.id, "policy");
    const blockedPane = app.pane(blocked.paneId);
    await submitFromCli(blocked);
    await expect
      .poll(async () => (await chatIn(policyWorkspace))?.error)
      .toContain(
        "Feedback remains queued: Claude Code did not allow Bypass confirmations.",
      );
    const retry = blockedPane.getByRole("button", {
      name: "Deliver queued feedback",
      exact: true,
    });
    await expect(retry).toBeVisible();
    expect(model.requests).toBe(beforePolicy);
    await openSettings();
    await mode().selectOption("default");
    await expect(mode()).toBeEnabled();
    await expect(mode()).toHaveValue("default");
    await closeSettings();
    await composer().press(`${modifier}+Enter`);
    await expect(button("Deny")).toBeVisible();
    await button("Deny").click();
    await ready(policyWorkspace);
    expect(
      (await chatIn(policyWorkspace))?.messages.filter(
        ({ role }) => role === "user",
      ),
    ).toHaveLength(1);
    await retry.press("Enter");
    await expect(
      blockedPane.getByText("Feedback sent", { exact: true }),
    ).toBeVisible();
    expect(
      (await chatIn(policyWorkspace))?.messages.filter(
        (m) => m.role === "user" && m.text.includes(blocked.reviewId),
      ),
    ).toHaveLength(1);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

for (const outcome of [
  "saved",
  "not saved",
  "newer draft",
  "saved without reply",
] as const)
  test(`Claude clears the admitted draft while waiting for the native receipt (${outcome})`, async ({}, info) => {
    const app = new ChatApp();
    const submitted = "Invented delayed composer receipt";
    const newer = "Invented draft for the next turn";
    await app.prepare();
    const profile = path.join(app.temporary, "delayed-composer");
    const control = path.join(profile, "composer-receipt");
    const fails = outcome === "not saved" || outcome === "newer draft";
    const hasNewerDraft = outcome === "saved" || outcome === "newer draft";
    try {
      await mkdir(profile);
      Object.assign(app.environment, {
        COD_CLAUDE_EXECUTABLE: path.resolve(
          "tests/e2e/helpers/claude-follow-up.mjs",
        ),
        CLAUDE_CONFIG_DIR: profile,
      });
      await app.start();
      const workspace = await app.create("Invented composer receipt");
      const chat = await app.cli<{
        id: string;
        paneId: string;
        nativeId: string;
      }>(
        "conversation",
        "create",
        "--workspace",
        workspace,
        "--provider",
        "claude",
        "--cwd",
        app.folders[0],
      );
      const pane = () => app.pane(chat.paneId);
      const composer = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      const bubble = () =>
        pane().locator(".chat-message.user").filter({ hasText: submitted });
      const intake = async () =>
        (await readFile(path.join(profile, "follow-ups.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as { id: string; text: string; images: number },
          )
          .filter(({ text }) => text === submitted);
      const images = () => pane().locator(".composer-images img");
      const send = async () => {
        await pane().locator(".composer-actions").click({ button: "right" });
        await app.page
          .getByRole("button", { name: "Send message", exact: true })
          .click();
      };
      await composer().fill("Invented separate unsent draft");
      await composer().press("Enter");
      await expect(composer()).toHaveValue("");
      await expect
        .poll(async () => (await app.inspect(chat.id)).status)
        .toBe("ready");
      await app.cli(
        "conversation",
        "composer",
        "--workspace",
        workspace,
        "--pane-id",
        chat.paneId,
        "--text",
        submitted,
        "--images",
        JSON.stringify([{ reference: 1, mimeType: "image/png", data: pixel }]),
      );
      await expect(composer()).toHaveValue(submitted);
      await expect(images()).toHaveCount(1);
      await pane().evaluate((element, submitted) => {
        const rendered = new MutationObserver(() => {
          const post = [...element.querySelectorAll(".chat-message.user")].find(
            ({ textContent }) => textContent?.includes(submitted),
          );
          const input =
            element.querySelector<HTMLTextAreaElement>(".composer textarea");
          if (!post || !input) return;
          rendered.disconnect();
          Reflect.set(window, "firstRenderedPostComposer", {
            text: input.value,
            focused: document.activeElement === input,
          });
        });
        rendered.observe(element, { childList: true, subtree: true });
      }, submitted);
      if (outcome === "saved") await composer().press("Enter");
      else await send();
      await expect
        .poll(async () => (await intake()).map(({ images }) => images))
        .toEqual([1]);
      await expect(bubble()).toHaveCount(1);
      await expect
        .poll(() =>
          app.page.evaluate(() =>
            Reflect.get(window, "firstRenderedPostComposer"),
          ),
        )
        .toEqual({ text: "", focused: true });
      await expect(pane().getByText(/^Working\b/)).toBeVisible();
      await app.page.screenshot({
        path: info.outputPath("claude-composer-awaiting-receipt.png"),
      });
      await expect(composer()).toHaveValue("");
      await expect(composer()).toBeFocused();
      await expect(images()).toHaveCount(0);
      if (hasNewerDraft) {
        await composer().fill(newer);
        await expect
          .poll(
            async () =>
              (await app.cli<AppState>("state")).workspaces.find(
                ({ id }) => id === workspace,
              )?.chatDrafts?.[chat.paneId]?.text,
          )
          .toBe(newer);
      }
      await writeFile(control, fails ? "fail" : outcome);
      if (outcome === "saved without reply") {
        const history = path.join(
          profile,
          "projects",
          app.folders[0].replace(/[^a-zA-Z0-9-]/g, "-"),
          chat.nativeId + ".jsonl",
        );
        await expect
          .poll(() => readFile(history, "utf8"))
          .toContain((await intake())[0].id);
        expect((await app.inspect(chat.id)).status).toBe("working");
      } else if (fails) {
        await expect(pane()).toContainText(
          "Claude Code did not save this prompt.",
        );
        await expect(bubble()).toHaveCount(0);
      } else {
        await expect
          .poll(async () => (await app.inspect(chat.id)).status)
          .toBe("ready");
        await expect(bubble()).toHaveCount(1);
      }
      const nextDraft = hasNewerDraft ? newer : fails ? submitted : "";
      const restoredImages = outcome === "not saved" ? 1 : 0;
      await expect(composer()).toHaveValue(nextDraft);
      await expect(images()).toHaveCount(restoredImages);
      await app.stop();
      await app.start();
      await expect(bubble()).toHaveCount(fails ? 0 : 1);
      await expect(composer()).toHaveValue(nextDraft);
      await expect(images()).toHaveCount(restoredImages);
      expect((await app.inspect(chat.id)).nativeId).toBe(chat.nativeId);
      expect(await intake()).toHaveLength(1);
      if (outcome === "not saved") {
        await writeFile(control, "saved");
        await send();
        await expect(bubble()).toHaveCount(1);
        await expect(composer()).toHaveValue("");
        await expect
          .poll(async () => (await app.inspect(chat.id)).status)
          .toBe("ready");
        const attempts = await intake();
        expect(attempts.map(({ images }) => images)).toEqual([1, 1]);
        expect(attempts[1].id).not.toBe(attempts[0].id);
      }
    } finally {
      await app.cleanup();
    }
  });

test("A late Claude follow-up renders its explicit final once without a turn marker", async ({}, info) => {
  const app = new WorkspaceApp();
  const first = "Invented foreground request";
  const followup = "Invented late Messenger follow-up";
  const final = "Invented published outcome";
  const fragments = [
    final,
    "Invented private second fragment",
    "Invented private third fragment",
  ];
  try {
    await app.prepare();
    const profile = path.join(app.temporary, "native-follow-up");
    await mkdir(profile);
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: path.resolve(
        "tests/e2e/helpers/claude-follow-up.mjs",
      ),
      CLAUDE_CONFIG_DIR: profile,
    });
    await app.start();
    const workspace = await app.create("Invented Claude published outcome");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (chat) => chat.workspaceId === workspace,
      );
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const send = async (prompt: string) => {
      await composer().fill(prompt);
      await composer().press(`${modifier}+Enter`);
    };
    await app.page
      .getByRole("button", { name: "Provider", exact: true })
      .click();
    await app.page
      .getByRole("button", { name: "Claude Code", exact: true })
      .click();
    await send(first);
    const stop = () =>
      app.page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop()).toBeVisible();
    await expect(composer()).toHaveValue("");
    await send(followup);
    await expect
      .poll(
        async () =>
          (await current())?.queuedMessages?.at(-1)?.steering?.nativeTurnId,
      )
      .toBeTruthy();
    await writeFile(path.join(profile, "release-follow-up"), "");

    const snapshot = async () => {
      const chat = await current();
      const turn = chat?.turns?.at(-1);
      return {
        marker: turn?.messengerOutput,
        native: chat?.messages
          .filter(
            ({ role, turnId }) => role === "assistant" && turnId === turn?.id,
          )
          .map(({ text }) => text),
        explicit: chat?.messengerMessages
          ?.filter(
            ({ nativeId, turnId, final }) =>
              nativeId === chat.nativeId && turnId === turn?.id && final,
          )
          .map(({ text }) => text),
      };
    };
    await expect
      .poll(snapshot)
      .toEqual({ marker: undefined, native: fragments, explicit: [final] });
    const rows = () =>
      app.page
        .getByRole("region", {
          name: "Conversation transcript",
          exact: true,
        })
        .locator(".chat-message");
    const verifyVisible = async () => {
      await expect(rows().filter({ hasText: final })).toHaveCount(1);
      for (const fragment of fragments.slice(1))
        await expect(rows().filter({ hasText: fragment })).toHaveCount(0);
      await expect(rows().filter({ hasText: first })).toHaveCount(1);
      await expect(rows().filter({ hasText: followup })).toHaveCount(1);
    };
    try {
      await expect(stop()).toBeVisible();
      await app.page.screenshot({
        path: info.outputPath("claude-late-final-active.png"),
      });
      await verifyVisible();
    } finally {
      await writeFile(path.join(profile, "finish-messenger-follow-up"), "");
    }
    await expect.poll(async () => (await current())?.status).toBe("ready");
    await verifyVisible();
    const saved = await current();
    await app.stop();
    await app.start();
    await verifyVisible();
    expect((await current())?.nativeId).toBe(saved?.nativeId);
    expect(await snapshot()).toEqual({
      marker: undefined,
      native: fragments,
      explicit: [final],
    });
    await app.page.screenshot({
      path: info.outputPath("claude-late-final-reopened.png"),
    });
  } finally {
    await app.cleanup();
  }
});

for (const scenario of ["combined", "later", "failed"]) {
  test(`Claude priority follow-up is delivered exactly once or retained (${scenario})`, async ({}, info) => {
    test.skip(process.platform !== "linux", "Uses isolated native Claude");
    const app = new WorkspaceApp();
    const first = "Invented foreground request";
    const followup = `Invented ${scenario} follow-up`;
    const draft = "Invented separate unsent draft";
    try {
      await app.prepare();
      const profile = path.join(app.temporary, "native-follow-up");
      await mkdir(profile);
      Object.assign(app.environment, {
        COD_CLAUDE_EXECUTABLE: path.resolve(
          "tests/e2e/helpers/claude-follow-up.mjs",
        ),
        CLAUDE_CONFIG_DIR: profile,
      });
      const received = async () =>
        (await readFile(path.join(profile, "follow-ups.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                id: string;
                priority?: string;
                text: string;
              },
          );
      await app.start();
      const workspace = await app.create("Invented Claude follow-up workspace");
      await app.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        app.folders[0],
      );
      const button = (name: string) =>
        app.page.getByRole("button", { name, exact: true });
      const composer = () =>
        app.page.getByRole("textbox", { name: "Message", exact: true });
      const current = async () =>
        (await app.cli<AppState>("state")).conversations.find(
          (chat) => chat.workspaceId === workspace,
        );
      const send = async (prompt: string) => {
        await composer().fill(prompt);
        await composer().press(`${modifier}+Enter`);
      };
      await button("Provider").click();
      await button("Claude Code").click();
      await send(first);
      await expect(button("Stop")).toBeVisible();
      await expect(composer()).toHaveValue("");
      await send(followup);
      await expect
        .poll(async () =>
          (await received()).map(({ text, priority }) => ({ text, priority })),
        )
        .toEqual([
          { text: first, priority: undefined },
          { text: followup, priority: "next" },
        ]);
      expect(
        (await current())?.messages.filter(({ role }) => role === "user"),
      ).toHaveLength(1);
      const pending = (await current())?.queuedMessages?.find(
        ({ text }) => text === followup,
      );
      expect(pending).toMatchObject({
        id: (await received())[1].id,
        status: "sending",
        presentPost: true,
      });
      const post = pending!.post!;
      expect(post.id).toBe(pending!.id);
      expect(Date.parse(post.postedAt)).toBeGreaterThan(0);
      const bubble = () =>
        app.page.locator(".chat-message.user").filter({ hasText: followup });
      const assertFollowupPost = async () => {
        await expect(bubble()).toHaveCount(1);
        await expect(bubble()).toHaveAttribute("data-message-id", post.id);
        await expect(bubble().locator("time")).toHaveAttribute(
          "datetime",
          post.postedAt,
        );
      };
      await assertFollowupPost();
      await expect(app.page.locator(".message-queue")).toHaveCount(0);
      await composer().fill(draft);
      if (scenario === "combined")
        await app.page.screenshot({
          path: info.outputPath("claude-follow-up-boundary.png"),
        });
      await writeFile(path.join(profile, "release-follow-up"), "");

      if (scenario === "failed") {
        await expect(
          app.page.getByText("Delivery hasn’t been confirmed."),
        ).toBeVisible();
        await assertFollowupPost();
        await app.stop();
        await app.start();
        await expect(button("Check delivery")).toHaveCount(0);
        expect(
          (await current())?.messages.filter(({ role }) => role === "user"),
        ).toHaveLength(1);
        await expect(button("Resume sending")).toHaveCount(1);
        await expect(app.page.locator(".message-queue")).toHaveCount(0);
        expect(
          (await current())?.queuedMessages?.find(({ id }) => id === post.id)
            ?.post,
        ).toEqual(post);
        await assertFollowupPost();
        expect((await received()).map(({ text }) => text)).toEqual([
          first,
          followup,
        ]);
        await expect(composer()).toHaveValue(draft);
        const cancel = bubble().getByRole("button", {
          name: "Cancel message",
          exact: true,
        });
        await expect(cancel).toHaveCount(1);
        await cancel.focus();
        await cancel.press("Enter");
        await expect(composer()).toBeFocused();
        await expect(bubble()).toHaveCount(0);
        await composer().press(`${modifier}+Enter`);
        await expect.poll(async () => (await current())?.status).toBe("ready");
        await expect(composer()).toHaveValue("");
        expect((await received()).map(({ text }) => text)).toEqual([
          first,
          followup,
          draft,
        ]);
      } else {
        await expect.poll(async () => (await current())?.status).toBe("ready");
        const chat = (await current())!;
        expect(chat.queuedMessages ?? []).toHaveLength(0);
        const users = chat.messages.filter(({ role }) => role === "user");
        expect(users.map(({ text }) => text)).toEqual([first, followup]);
        if (scenario === "combined")
          expect(users[0].turnId).toBe(users[1].turnId);
        else expect(users[0].turnId).not.toBe(users[1].turnId);
        const inputs = await received();
        expect(users[1].id).toBe(
          `claude/live/${chat.nativeId}/${inputs[1].id}`,
        );
        expect(users[1].post).toEqual(post);
        await assertFollowupPost();
        if (scenario === "combined") {
          await app.stop();
          await app.start();
          const reopened = (await current())!;
          expect(reopened.nativeId).toBe(chat.nativeId);
          expect(
            reopened.messages.find(({ id }) => id === users[1].id)?.post,
          ).toEqual(post);
          await assertFollowupPost();
          expect(
            reopened.messages
              .filter(({ role }) => role === "user")
              .map(({ id }) => id),
          ).toEqual(users.map(({ id }) => id));
        }
        await expect(composer()).toHaveValue(draft);
        expect((await received()).map(({ text }) => text)).toEqual([
          first,
          followup,
        ]);
      }
      const controls = await readFile(
        path.join(profile, "controls.jsonl"),
        "utf8",
      );
      expect(controls).not.toContain('"interrupt"');
    } finally {
      await app.cleanup();
    }
  });
}

for (const outcome of ["saved", "absent", "unknown"]) {
  test(`Claude automatically reconciles an interrupted image follow-up (${outcome})`, async ({}, info) => {
    test.skip(process.platform !== "linux", "Uses isolated native Claude");
    const app = new WorkspaceApp();
    const followup = `Invented interrupted ${outcome} follow-up`;
    const images = [{ mimeType: "image/png", data: pixel }];
    try {
      await app.prepare();
      const profile = path.join(app.temporary, "native-follow-up");
      await mkdir(profile);
      Object.assign(app.environment, {
        COD_CLAUDE_EXECUTABLE: path.resolve(
          "tests/e2e/helpers/claude-follow-up.mjs",
        ),
        CLAUDE_CONFIG_DIR: profile,
      });
      await app.start();
      const workspace = await app.create("Invented interrupted follow-up");
      const { id } = await app.cli<{ id: string }>(
        "conversation",
        "create",
        "--workspace",
        workspace,
        "--provider",
        "claude",
        "--cwd",
        app.folders[0],
      );
      const current = () =>
        app.cli<AppState["conversations"][number]>(
          "conversation",
          "inspect",
          "--id",
          id,
        );
      const send = (text: string) =>
        app.raw(
          "conversation",
          "send",
          "--id",
          id,
          "--text",
          text,
          "--images",
          JSON.stringify(images),
        );
      const button = (name: string) =>
        app.page.getByRole("button", { name, exact: true });
      const received = async () =>
        (await readFile(path.join(profile, "follow-ups.jsonl"), "utf8"))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                text: string;
                priority?: string;
                images: number;
              },
          )
          .filter(({ text }) => text === followup);
      await app.cli(
        "conversation",
        "send",
        "--id",
        id,
        "--text",
        "Invented foreground request",
      );
      await expect(button("Stop")).toBeVisible();
      expect((await send(followup)).code).toBe(0);
      await expect
        .poll(async () =>
          (await received()).map(({ priority, images }) => ({
            priority,
            images,
          })),
        )
        .toEqual([{ priority: "next", images: 1 }]);
      await button("Stop").click();
      await expect(app.page.getByText("Turn interrupted.")).toBeVisible();
      const uncertain = () =>
        app.page.getByText(
          "Delivery hasn’t been confirmed. Your message is saved.",
        );
      if (outcome === "saved") {
        await expect
          .poll(async () => (await current()).queuedMessages?.length)
          .toBe(0);
        expect(
          (await current()).messages.find(({ text }) => text === followup)
            ?.images,
        ).toEqual(expect.arrayContaining([expect.objectContaining(images[0])]));
        const next = "Invented request after confirmed delivery";
        await app.cli("conversation", "send", "--id", id, "--text", next);
        await expect.poll(async () => (await current()).status).toBe("ready");
        expect(
          (await current()).messages.filter(({ text }) => text === next),
        ).toHaveLength(1);
      } else {
        await expect(uncertain()).toBeVisible();
        await expect(button("Check delivery")).toHaveCount(0);
        await expect(button("Continue queue")).toHaveCount(0);
        expect((await send(followup)).code).not.toBe(0);
        if (outcome === "unknown")
          await app.page.screenshot({
            path: info.outputPath("uncertain-interrupted-follow-up.png"),
          });
      }

      const nativeId = (await current()).nativeId;
      await app.quitWithChoice("Stop");
      if (outcome === "unknown") {
        const cwd = await realpath(app.folders[0]);
        await rm(
          path.join(
            profile,
            "projects",
            cwd.replace(/[^a-zA-Z0-9-]/g, "-"),
            nativeId + ".jsonl",
          ),
        );
      }
      await app.start();
      if (outcome === "absent") {
        const [saved] = (await current()).queuedMessages!;
        expect(saved).toMatchObject({
          text: followup,
          status: "queued",
          images,
        });
        await expect(button("Continue queue")).toBeVisible();
        expect(await received()).toHaveLength(1);
        await button("Continue queue").click();
        await expect
          .poll(async () => (await current()).queuedMessages?.length)
          .toBe(0);
        await expect
          .poll(received)
          .toMatchObject([{ priority: "next", images: 1 }, { images: 1 }]);
      } else if (outcome === "unknown") {
        expect((await current()).queuedMessages).toMatchObject([
          { text: followup, status: "uncertain", images },
        ]);
        await expect(uncertain()).toBeVisible();
        await app.page.screenshot({
          path: info.outputPath("unconfirmed-after-restart.png"),
        });
        await expect(button("Continue queue")).toHaveCount(0);
        expect(await received()).toHaveLength(1);
      }
      const chat = await current();
      expect(chat.nativeId).toBe(nativeId);
      expect(
        chat.messages.filter(({ text }) => text === followup),
      ).toHaveLength(outcome === "unknown" ? 0 : 1);
    } finally {
      await app.cleanup();
    }
  });
}

test("Claude tab attention follows native approval across late hook reports", async ({}, info) => {
  const app = new WorkspaceApp();
  try {
    await app.prepare();
    const profile = path.join(app.temporary, "native-approval-attention");
    await mkdir(profile);
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: path.resolve(
        "tests/e2e/helpers/claude-failed-turn.mjs",
      ),
      CLAUDE_CONFIG_DIR: profile,
    });
    await app.start();
    const workspace = await app.create("Invented Claude approval workspace");
    const chat = await app.cli<{ id: string; paneId: string }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      "claude",
      "--cwd",
      app.folders[0],
    );
    const inspect = () =>
      app.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const report = (status: string, context: string, source?: string) =>
      app.cli(
        "conversation",
        "report-status",
        "--id",
        chat.id,
        "--status",
        status,
        "--context",
        context,
        ...(source ? ["--source", source] : []),
      );
    const approvalHook = () => report("waiting", "Approval requested", "hook");
    const tab = app.page.locator(`[role="tab"][data-tab-id="${chat.paneId}"]`);
    const deny = app.pane(chat.paneId).getByRole("button", {
      name: "Deny",
      exact: true,
    });

    await app.cli(
      "conversation",
      "send",
      "--id",
      chat.id,
      "--text",
      "Hold the invented Claude approval",
    );
    await expect(deny).toHaveCount(1);
    await approvalHook();
    await expect(tab).toHaveAttribute("data-status", "waiting");
    await expect(tab).toHaveAccessibleDescription("Needs attention");
    await app.page.screenshot({
      path: info.outputPath("native-approval-waiting.png"),
    });

    await deny.click();
    await expect(deny).toHaveCount(0);
    await expect.poll(async () => (await inspect()).status).toBe("working");
    await expect.soft(tab).toHaveAttribute("data-status", "working");
    await approvalHook();
    await expect.soft(tab).toHaveAccessibleDescription("Working");
    await app.page.screenshot({
      path: info.outputPath("native-approval-resolved.png"),
    });

    await report("waiting", "Waiting for invented external input");
    await approvalHook();
    await expect(tab).toHaveAttribute("data-status", "waiting");
    expect
      .soft((await inspect()).taskStatusContext)
      .toBe("Waiting for invented external input");

    await report("waiting", "Approval requested");
    await approvalHook();
    await expect(tab).toHaveAttribute("data-status", "waiting");
    expect((await inspect()).taskStatusSource).toBe("explicit");

    await report("working", "Invented task resumed");
    await writeFile(path.join(profile, "next-approval"), "");
    await expect(deny).toHaveCount(1);
    await expect(tab).toHaveAttribute("data-status", "waiting");
    await report("review", "Invented external review");
    await approvalHook();
    await deny.click();
    await expect(deny).toHaveCount(0);
    await expect(tab).toHaveAttribute("data-status", "review");

    await writeFile(path.join(profile, "finish-approval-turn"), "");
    await expect.poll(async () => (await inspect()).status).toBe("ready");
    await approvalHook();
    await expect(tab).toHaveAttribute("data-status", "review");
    await report("ready", "Invented review complete");
    await approvalHook();
    await expect.soft(tab).toHaveAccessibleDescription("Completed");
  } finally {
    await app.cleanup();
  }
});

test("Claude failure closes approvals without restoring an active turn", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  const app = new WorkspaceApp();
  const first = "Trigger the invented provider failure";
  const queued = "An invented queued follow-up";
  const draft = "An invented unsent draft";
  try {
    await app.prepare();
    const profile = path.join(app.temporary, "native-failure");
    await mkdir(profile);
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: path.resolve(
        "tests/e2e/helpers/claude-failed-turn.mjs",
      ),
      CLAUDE_CONFIG_DIR: profile,
    });
    const signal = (name: string) => writeFile(path.join(profile, name), "");
    const received = async (): Promise<string[]> =>
      (await readFile(path.join(profile, "received.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).message.content[0].text);

    await app.start();
    const workspace = await app.create("Invented Claude failure workspace");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const button = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (chat) => chat.workspaceId === workspace,
      );
    const send = async (prompt: string) => {
      await composer().fill(prompt);
      await composer().press(`${modifier}+Enter`);
    };
    await button("Provider").click();
    await button("Claude Code").click();
    await send(first);
    await expect(button("Deny")).toHaveCount(2);
    await expect(button("Stop")).toBeVisible();
    await button("Deny").first().click();
    await expect(button("Deny")).toHaveCount(1);
    await expect.poll(async () => (await current())?.status).toBe("waiting");
    const chat = (await current())!;
    await send(queued);
    await expect
      .poll(async () => (await current())?.queuedMessages?.[0]?.text)
      .toBe(queued);
    await composer().fill(draft);

    await signal("fail-turn");
    await expect.poll(async () => (await current())?.status).toBe("failed");
    const rawTools = () => app.page.locator(".transcript .tool-activity");
    const failedTool = async () =>
      (await current())?.tools.find(
        ({ details }) =>
          (details as { toolCallId?: string }).toolCallId ===
          "invented-background-lookup",
      );
    await expect.poll(failedTool).toMatchObject({
      details: {
        status: "failed",
        output: "Invented background lookup failure",
      },
    });
    await expect(rawTools()).toHaveCount(0);
    await expect(
      app.page.getByRole("status", { name: "Conversation status" }),
    ).toContainText(
      "Provider failed: Claude Code could not complete the turn.",
    );
    await signal("cancel-permissions");
    await expect
      .poll(() =>
        app.page.evaluate(async (id) => {
          const state = await window.cod.invoke<AppState>({ op: "state" });
          return state.conversations.find((item) => item.id === id)
            ?.claudePermissionMode;
        }, chat.id),
      )
      .toBe("acceptEdits");
    expect(await current()).toMatchObject({
      id: chat.id,
      status: "failed",
      pendingPermissions: [],
      queuePaused: true,
      queuedMessages: [{ text: queued, status: "queued" }],
    });
    await expect(button("Stop")).toHaveCount(0);
    await expect(button("Deny")).toHaveCount(0);
    expect(await received()).toEqual([first]);

    await app.stop();
    await app.start();
    await expect(composer()).toHaveValue(draft);
    await expect(rawTools()).toHaveCount(0);
    expect(await failedTool()).toBeTruthy();
    await expect(button("Resume sending")).toBeVisible();
    expect(await received()).toEqual([first]);
    await button("Resume sending").click();
    await expect.poll(received).toEqual([first, queued]);
    await expect.poll(async () => (await current())?.status).toBe("ready");
    await expect(composer()).toHaveValue(draft);
    await expect(button("Resume sending")).toHaveCount(0);
    expect(await current()).toMatchObject({
      id: chat.id,
      nativeId: chat.nativeId,
    });

    await signal("background-approval");
    await expect(button("Deny")).toHaveCount(1);
    await expect(button("Stop")).toHaveCount(0);
    const blocked = "An invented follow-up held for approval";
    await send(blocked);
    const bubble = () =>
      app.page
        .locator(".transcript .chat-message.user")
        .filter({ hasText: blocked });
    await expect(bubble()).toHaveCount(1);
    const pending = (await current())?.queuedMessages?.find(
      ({ text }) => text === blocked,
    );
    expect(pending).toMatchObject({ status: "queued", presentPost: true });
    const post = pending!.post!;
    expect(post.id).toBe(pending!.id);
    expect(Date.parse(post.postedAt)).toBeGreaterThan(0);
    const expectPost = async () => {
      await expect(bubble()).toHaveCount(1);
      await expect(bubble()).toHaveAttribute("data-message-id", post.id);
      await expect(bubble().locator("time")).toHaveAttribute(
        "datetime",
        post.postedAt,
      );
      await expect(app.page.locator(".message-queue")).toHaveCount(0);
    };
    await expectPost();
    await app.page.screenshot({
      path: info.outputPath("claude-follow-up-approval.png"),
    });
    expect(await received()).toEqual([first, queued]);
    const backgroundDraft =
      "Keep a separate draft during the background approval";
    await composer().fill(backgroundDraft);
    await expect
      .poll(() => readWorkspaceChatDraftBody(app.data, workspace, chat.paneId))
      .toContain(backgroundDraft);
    await button("Deny").click();
    await expect(button("Deny")).toHaveCount(0);
    await expect.poll(received).toEqual([first, queued, blocked]);
    await expect.poll(async () => (await current())?.status).toBe("ready");
    await expectPost();
    expect(
      (await current())?.messages.find(
        ({ post: saved }) => saved?.id === post.id,
      )?.post,
    ).toEqual(post);
    await app.stop();
    await app.start();
    await expectPost();
    await expect(composer()).toHaveValue(backgroundDraft);
    expect((await current())?.nativeId).toBe(chat.nativeId);
    expect(await received()).toEqual([first, queued, blocked]);

    await send(first);
    await expect.poll(received).toEqual([first, queued, blocked, first]);
    await expect.poll(async () => (await current())?.status).toBe("failed");
    await button("Overview").click();
    const overview = app.page.getByRole("dialog", { name: "Overview" });
    await overview
      .locator(
        `button.overview-item[data-navigation-key="conversation:${chat.id}"]`,
      )
      .hover();
    await overview
      .getByRole("combobox", { name: "Search Overview" })
      .press("Shift+F10");
    const menu = app.page.locator(".context-menu");
    await expect(
      menu.getByRole("button", { name: "Continue in CLI", exact: true }),
    ).toBeEnabled();
    await expect(
      menu.getByRole("button", { name: "Remove from workspace", exact: true }),
    ).toBeEnabled();
    await app.page.screenshot({
      path: info.outputPath("claude-failed-overview.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("Claude Code picker and chat reopen the same native conversation without sending", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "The scoped acceptance runner uses glibc Linux",
  );
  test.setTimeout(60_000);
  const app = new WorkspaceApp();
  const model = await loopbackModel(
    undefined,
    new Map(),
    undefined,
    undefined,
    new Map([
      [firstPrompt, { text: imageReply, final: true }],
      [followUp, { text: followUpReply, final: true }],
    ]),
  );
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_BASE_URL",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-claude"),
      ANTHROPIC_API_KEY: "sk-fixture-non-secret",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const workspace = await app.create("Invented Claude Code workspace");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const transcript = () =>
      app.page.getByRole("region", {
        name: "Conversation transcript",
        exact: true,
      });
    const expectImagePrompt = async () => {
      const first = transcript().locator(".chat-message.user").first();
      await expect(first.locator(".message-text")).toHaveText(
        firstPrompt + "[Image 1]",
      );
      await expect(first.locator(".chat-image-number")).toHaveText("1");
      await expect(
        first.getByRole("button", { name: "[Image 1]", exact: true }),
      ).toBeVisible();
      await expect(first.getByRole("img")).toHaveAttribute(
        "src",
        `data:image/png;base64,${pixel}`,
      );
      await expect(
        app.page.locator(".tab-label").filter({ hasText: firstPrompt }),
      ).toHaveText(firstPrompt);
    };
    await app.page
      .getByRole("button", { name: "Provider", exact: true })
      .click();
    await app.page
      .getByRole("button", { name: "Claude Code", exact: true })
      .click();
    await expect(composer()).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    expect(model.requests).toBe(0);
    await composer().fill(firstPrompt);
    await composer().evaluate((node, data) => {
      const file = new File(
        [Uint8Array.from(atob(data), (value) => value.charCodeAt(0))],
        "invented.png",
        {
          type: "image/png",
        },
      );
      const clipboardData = new DataTransfer();
      clipboardData.items.add(file);
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, pixel);
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    await composer().press(`${modifier}+Enter`);
    await expect(transcript()).toContainText(imageReply);
    await expectImagePrompt();
    await expect(composer()).toHaveValue("");
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (conversation) => conversation.workspaceId === workspace,
      );
    await expect.poll(async () => (await current())?.status).toBe("ready");
    const first = (await current())!;
    expect(first.provider).toBe("claude");
    expect(
      first.messages.filter((message) => message.role === "user"),
    ).toHaveLength(1);
    expect(model.imageSent).toBe(true);
    const calls = model.requests;
    await app.stop();
    await app.start();
    await expect(composer()).toBeEnabled();
    const externalId = randomUUID();
    const externalCwd = await realpath(app.folders[1]);
    const externalProject = path.join(
      app.environment.CLAUDE_CONFIG_DIR,
      "projects",
      externalCwd.replace(/[^a-zA-Z0-9]/g, "-"),
    );
    await mkdir(externalProject, { recursive: true });
    await writeFile(
      path.join(externalProject, `${externalId}.jsonl`),
      JSON.stringify({
        type: "user",
        cwd: externalCwd,
        sessionId: externalId,
        timestamp: new Date().toISOString(),
        uuid: randomUUID(),
        message: { role: "user", content: "Invented external history" },
      }) + "\n",
    );

    await app.page.keyboard.press(`${modifier}+Shift+P`);
    const commands = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    const filter = commands.getByRole("textbox", {
      name: "Filter commands",
      exact: true,
    });
    await filter.fill("Open existing native session");
    await filter.press("Enter");
    const picker = app.page.getByRole("dialog", {
      name: "Open existing session",
      exact: true,
    });
    await picker
      .getByRole("combobox", { name: "Provider", exact: true })
      .selectOption("claude");
    await expect(
      picker.getByRole("button", {
        name: /Invented external history.*beta repo/,
      }),
    ).toHaveAttribute("title", new RegExp(externalId));
    const row = picker.getByRole("button", { name: /invented image/i });
    await expect(row).toHaveAttribute("title", new RegExp(first.nativeId));
    await expect(row).not.toContainText("[Image 1]");
    await app.page.screenshot({
      path: info.outputPath("claude-native-session-picker.png"),
    });
    await row.click();
    await expect(composer()).toBeFocused();
    await expect(transcript()).toContainText(imageReply);
    expect((await current())?.nativeId).toBe(first.nativeId);
    expect(model.requests).toBe(calls);
    await composer().fill(followUp);
    await composer().press(`${modifier}+Enter`);
    await expect(transcript()).toContainText(followUpReply);
    await expect.poll(async () => (await current())?.status).toBe("ready");
    const resumed = (await current())!;
    expect(resumed.nativeId).toBe(first.nativeId);
    const users = resumed.messages.filter((message) => message.role === "user");
    expect(users).toHaveLength(2);
    expect(users[0].images?.[0]?.data).toBe(pixel);
    expect(users[0].text).toContain("[Image 1]");
    await expectImagePrompt();
    expect(model.previousImageSent).toBe(true);
    await app.page.screenshot({
      path: info.outputPath("claude-resumed-image-chat.png"),
    });
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

test("A new chat keeps its provider menu beside a browser during a shell refresh", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses X11 menu input");
  const app = new ChatApp();
  const model = await loopbackModel("Bearer invented-switch-token");
  try {
    await app.prepare();
    await app.configure({ codex: {} });
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-switch-claude"),
      ANTHROPIC_AUTH_TOKEN: "invented-switch-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const workspace = await app.create("Invented split chat");
    await app.cli(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      model.endpoint,
    );
    await app.command("New chat");
    await expect(app.page.locator(".browser-content:visible")).toHaveCount(1);
    const provider = () =>
      app.page.getByRole("button", { name: "Provider", exact: true });
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    await expect(provider()).toContainText("Codex");
    // Wait for New chat to finish putting keyboard focus in the new composer.
    await expect(composer()).toBeFocused();
    await composer().fill("An invented unsent draft");
    const focusedChoice = () =>
      app.app!.evaluate(async ({ BrowserWindow }) => {
        for (const view of BrowserWindow.getAllWindows()[0].contentView
          .children) {
          if (!view.getVisible() || !("webContents" in view)) continue;
          const contents = view.webContents as Electron.WebContents;
          if (!contents.getURL().endsWith("/address-overlay.html")) continue;
          return await contents.executeJavaScript(`document
            .querySelector("dialog.context-menu:modal button:focus")
            ?.getAttribute("aria-label") ?? null`);
        }
        return null;
      });
    await tabTo(app.page, provider());
    await app.page.keyboard.press("Enter");
    await expect.poll(focusedChoice).toBe("Codex");
    await app.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Invented split chat updated",
    );
    await expect(
      app.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText("Invented split chat updated");
    await expect.poll(focusedChoice).toBe("Codex");
    await execute("xdotool", ["key", "Escape"]);
    await expect.poll(focusedChoice).toBeNull();
    await expect(provider()).toBeFocused();
    await app.page.keyboard.press("Enter");
    await expect.poll(focusedChoice).toBe("Codex");
    await execute("xdotool", [
      "key",
      "--delay",
      "80",
      "--clearmodifiers",
      "Home",
      "Down",
    ]);
    await expect.poll(focusedChoice).toBe("Claude Code");
    await execute("xdotool", ["key", "Return"]);
    await expect.poll(focusedChoice).toBeNull();
    await expect(provider()).toContainText("Claude Code");
    await expect(provider()).toBeFocused();
    await expect(composer()).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    await expect(composer()).toHaveValue("An invented unsent draft");
    await expect(
      app.page.getByRole("button", { name: "Model", exact: true }),
    ).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("claude-provider-next-to-browser.png"),
    });
    await app.stop();
    await app.start();
    await expect(provider()).toContainText("Claude Code");
    await expect(composer()).toHaveValue("An invented unsent draft");
    expect((await app.cli<AppState>("state")).conversations).toHaveLength(0);
    expect(await app.prompts()).toHaveLength(0);
    expect(model.requests).toBe(0);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

test("Claude reads the user profile model before the first message across workspace folders", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "Uses the isolated glibc native Claude runner",
  );
  test.setTimeout(90_000);
  const app = new WorkspaceApp();
  const firstRequest = "Invented first configured request";
  const overrideRequest = "Invented first explicit override request";
  const gateway = await loopbackModel(
    "Bearer invented-profile-token",
    new Map(),
    undefined,
    undefined,
    new Map(
      [firstRequest, overrideRequest].map((prompt) => [
        prompt,
        { text: imageReply, final: true } as const,
      ]),
    ),
  );
  const configuredModel = "claude-sonnet-5";
  try {
    await app.prepare();
    const profile = path.join(app.temporary, "invented-profile");
    const hookMarker = path.join(profile, "invented-hook-ran");
    await mkdir(profile);
    const home = path.join(app.temporary, "invented-home");
    await mkdir(path.join(home, ".claude"), { recursive: true });
    await writeFile(
      path.join(home, ".claude", "settings.json"),
      JSON.stringify({ model: "haiku" }),
    );
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        model: configuredModel,
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: `touch '${hookMarker}'` }] },
          ],
        },
      }),
    );
    for (const [index, folder] of app.folders.entries()) {
      const config = path.join(folder, ".claude");
      await mkdir(config);
      await writeFile(
        path.join(config, "settings.json"),
        JSON.stringify({
          model: index === 0 ? "opus" : "haiku",
        }),
      );
    }
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_MODEL",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      HOME: home,
      CLAUDE_CONFIG_DIR: profile,
      ANTHROPIC_AUTH_TOKEN: "invented-profile-token",
      ANTHROPIC_BASE_URL: gateway.endpoint,
      ANTHROPIC_DEFAULT_SONNET_MODEL: configuredModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const selector = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const createChat = async (index: number) => {
      const id = await app.create(`Invented profile workspace ${index + 1}`);
      await app.cli(
        "workspace",
        "add-folder",
        "--id",
        id,
        "--path",
        app.folders[index],
      );
      if (
        !(await composer().getAttribute("placeholder"))?.includes("Claude Code")
      ) {
        await selector("Provider").click();
        await selector("Claude Code").click();
      }
      return id;
    };
    const first = await createChat(0);
    await expect(selector("Model")).toHaveText("Sonnet 5");
    await app.page.screenshot({
      path: info.outputPath("claude-configured-model-draft.png"),
    });
    await selector("Model").focus();
    await app.page.keyboard.press("Enter");
    await expect(selector("Sonnet 5")).toBeVisible();
    await expect(selector("Use provider default")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(
      app.page
        .locator("dialog.context-menu[open]")
        .getByText(/^Fable \d+\.\d+$/),
    ).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("claude-configured-model-menu.png"),
    });
    await app.page.keyboard.press("Escape");
    await expect(selector("Model")).toBeFocused();
    const second = await createChat(1);
    await expect(selector("Model")).toHaveText("Sonnet 5");
    expect(gateway.requests).toBe(0);
    expect((await app.cli<AppState>("state")).conversations).toEqual([]);
    const send = async (id: string, text: string, model: string | RegExp) => {
      await composer().fill(text);
      await composer().press(`${modifier}+Enter`);
      const transcript = app.page.getByRole("region", {
        name: "Conversation transcript",
        exact: true,
      });
      await expect(transcript).toContainText(text);
      await expect(transcript).toContainText(imageReply);
      await expect
        .poll(
          async () =>
            (await app.cli<AppState>("state")).conversations.find(
              (item) => item.workspaceId === id,
            )?.status,
        )
        .toBe("ready");
      const sent = gateway.turns.filter((turn) => turn.text.includes(text));
      expect(sent).toHaveLength(1);
      expect(sent[0].model).toEqual(
        typeof model === "string" ? model : expect.stringMatching(model),
      );
    };
    await send(second, firstRequest, configuredModel);
    await app.cli("workspace", "focus", "--id", first);
    await expect(selector("Model")).toHaveText("Sonnet 5");
    await selector("Model").click();
    const opus = app.page
      .locator("dialog.context-menu[open]")
      .getByRole("button", { name: /^Opus \d+\.\d+$/ })
      .first();
    await opus.click();
    await expect(selector("Model")).toHaveText(/^Opus \d+\.\d+$/);
    await send(first, overrideRequest, /^claude-opus-/);
    await expect(access(hookMarker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    try {
      await app.cleanup();
    } finally {
      await gateway.close();
    }
  }
});

test("Claude composer picks native model and effort without sending, then restores the same chat choices", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "Uses the isolated glibc native Claude runner",
  );
  test.setTimeout(90_000);
  // The provider picker switches through an installed, synthetic Codex.
  const app = new ChatApp();
  const model = await loopbackModel(
    "Bearer invented-option-token",
    new Map(),
    undefined,
    undefined,
    new Map([
      [firstPrompt, { text: imageReply, final: true }],
      [followUp, { text: followUpReply, final: true }],
    ]),
  );
  const sonnetModel = "claude-sonnet-5";
  const sonnetLabel = "Sonnet 5";
  const versionedName = /^(Opus|Sonnet|Haiku|Fable|Mythos) \d+(?:\.\d+)?$/;
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    const profile = path.join(app.temporary, "native-model-claude");
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_EFFORT_LEVEL",
      "ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_MODEL",
      "ANTHROPIC_DEFAULT_SONNET_MODEL",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: profile,
      ANTHROPIC_AUTH_TOKEN: "invented-option-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      ANTHROPIC_DEFAULT_SONNET_MODEL: sonnetModel,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const workspace = await app.create("Invented model selection workspace");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const selector = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const transcript = () =>
      app.page.getByRole("region", {
        name: "Conversation transcript",
        exact: true,
      });
    const imageDraft = firstPrompt + "[Image 1]";
    const menu = () =>
      app.page.getByRole("dialog", { name: "Actions", exact: true });
    const labelInsets = () =>
      menu()
        .locator(".menu-label")
        .evaluateAll((labels) => {
          const left = labels[0]
            .closest("dialog")!
            .getBoundingClientRect().left;
          return labels.map(
            (label) => label.getBoundingClientRect().left - left,
          );
        });
    const choose = async (control: string, choice: string) => {
      await selector(control).click();
      await selector(choice).click();
      await expect(selector(control)).toBeFocused();
    };
    const conversation = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (c) => c.workspaceId === workspace,
      );

    await choose("Provider", "Claude Code");
    await expect(composer()).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    await expect(selector("Model")).toHaveText(versionedName);
    await expect(selector("Reasoning effort")).toHaveText(
      /^(Low|Medium|High|Extra high|Max)$/,
    );
    await app.page.screenshot({
      path: info.outputPath("claude-new-chat-defaults.png"),
    });
    await choose("Provider", "Codex");
    await choose("Provider", "Claude Code");
    await expect(selector("Model")).toHaveText(versionedName);
    await expect(selector("Reasoning effort")).toHaveText(
      /^(Low|Medium|High|Extra high|Max)$/,
    );
    expect(model.requests).toBe(0);
    expect(await conversation()).toBeUndefined();
    await composer().fill(firstPrompt);
    await composer().evaluate((node, data) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(
        new File(
          [Uint8Array.from(atob(data), (value) => value.charCodeAt(0))],
          "invented.png",
          { type: "image/png" },
        ),
      );
      node.dispatchEvent(
        new ClipboardEvent("paste", {
          clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, pixel);
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    await tabTo(app.page, selector("Model"));
    await app.page.keyboard.press("Enter");
    await expect(selector(sonnetLabel)).toBeVisible();
    await expect(menu().getByText(/^Fable \d+\.\d+$/)).toBeVisible();
    await expect(selector("Use provider default")).toBeVisible();
    await expect(selector("Use provider default")).toBeFocused();
    await expect(selector("Use provider default")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(menu()).not.toContainText(
      /claude-(opus|sonnet|haiku|fable)-/i,
    );
    const wideInsets = await labelInsets();
    await app.page.screenshot({
      path: info.outputPath("claude-model-choice.png"),
    });
    await app.page.keyboard.press("ArrowDown");
    await expect(menu().getByRole("button").nth(1)).toBeFocused();
    await expect(menu().locator('[aria-pressed="true"]')).toHaveText(
      "Use provider default",
    );
    await app.page.keyboard.press("Escape");
    await expect(selector("Model")).toBeFocused();
    await choose("Model", sonnetLabel);
    await expect(selector("Model")).toHaveText(sonnetLabel);
    await expect(selector("Model")).toHaveAttribute("aria-busy", "false");
    await selector("Reasoning effort").click();
    await expect(selector("Low")).toBeVisible();
    const effortInsets = await labelInsets();
    await app.page.screenshot({
      path: info.outputPath("claude-effort-choice.png"),
    });
    await selector("Low").click();
    await expect(selector("Reasoning effort")).toBeFocused();
    await expect(selector("Reasoning effort")).toContainText("Low");
    await expect(selector("Reasoning effort")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    await choose("Provider", "Codex");
    await choose("Provider", "Claude Code");
    await expect(selector("Model")).toHaveText(sonnetLabel);
    await expect(selector("Reasoning effort")).toHaveText("Low");
    await expect(composer()).toHaveValue(imageDraft);
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    expect(model.requests).toBe(0);
    expect(await conversation()).toBeUndefined();
    await app.page.screenshot({
      path: info.outputPath("claude-composer-selections.png"),
    });
    await app.stop();
    await app.start();
    await expect(composer()).toHaveValue(imageDraft);
    await expect(app.page.locator(".composer-images img")).toHaveCount(1);
    await expect(selector("Model")).toHaveText(sonnetLabel);
    await expect(selector("Reasoning effort")).toContainText("Low");
    expect(model.requests).toBe(0);
    await composer().press(`${modifier}+Enter`);
    await expect(transcript()).toContainText(imageReply);
    await expect.poll(async () => (await conversation())?.status).toBe("ready");
    const first = (await conversation())!;
    expect(
      first.messages.filter((message) => message.role === "user"),
    ).toHaveLength(1);
    expect(model.imageSent).toBe(true);
    expect(
      model.turns.find(({ text }) => text.includes(firstPrompt)),
    ).toMatchObject({
      model: sonnetModel,
      effort: "low",
    });
    await selector("Choose new tab type").click();
    await expect(
      menu().getByRole("button", { name: "New file" }),
    ).toBeVisible();
    const [actionInset] = await labelInsets();
    await app.page.screenshot({
      path: info.outputPath("claude-workspace-tab-actions.png"),
    });
    await app.page.keyboard.press("Escape");
    await expect(menu()).toHaveCount(0);
    await selector("Model").click();
    const establishedMenu = app.page.locator("dialog.context-menu[open]");
    await expect(establishedMenu).toBeVisible();
    await expect(establishedMenu.getByText(/^Fable \d+\.\d+$/)).toBeVisible();
    await expect(establishedMenu).not.toContainText(
      /claude-(opus|sonnet|haiku|fable)-/i,
    );
    await app.page.screenshot({
      path: info.outputPath("claude-established-model-choice.png"),
    });
    await expect(
      establishedMenu.getByText(sonnetLabel, { exact: true }),
    ).toBeVisible();
    await expect(
      establishedMenu.getByRole("button", { name: sonnetLabel }),
    ).toHaveAttribute("aria-pressed", "true");
    await app.page.keyboard.press("Escape");
    await expect(selector("Model")).toBeFocused();
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(760, 800),
    );
    await expect.poll(() => app.page.evaluate(() => innerWidth)).toBe(760);
    await selector("Model").click();
    const selectedModel = menu().getByRole("button", { name: sonnetLabel });
    await expect(selectedModel).toBeFocused();
    await expect(selectedModel.locator(".choice-check")).toBeVisible();
    const narrowInsets = await labelInsets();
    const choiceGeometry = await selectedModel.evaluate((button) => {
      const { right } = button.getBoundingClientRect();
      const check = button
        .querySelector(".choice-check")!
        .getBoundingClientRect();
      const label = button
        .querySelector(".menu-label")!
        .getBoundingClientRect();
      return {
        checkAfterLabel: check.left >= label.right,
        inset: right - check.right,
      };
    });
    await app.page.screenshot({
      path: info.outputPath("claude-established-model-narrow.png"),
    });
    await app.page.keyboard.press("Escape");
    await expect(selector("Model")).toBeFocused();
    expect(new Set([...wideInsets, ...effortInsets, ...narrowInsets])).toEqual(
      new Set([actionInset]),
    );
    expect(choiceGeometry).toEqual({ checkAfterLabel: true, inset: 8 });
    await choose("Reasoning effort", "High");
    await expect(selector("Reasoning effort")).toContainText("High");
    await expect(selector("Reasoning effort")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    const calls = model.requests;
    await app.stop();
    await app.start();
    await expect(selector("Model")).toHaveText(sonnetLabel);
    await expect(selector("Reasoning effort")).toContainText("High");
    expect(model.requests).toBe(calls);
    expect((await conversation())?.nativeId).toBe(first.nativeId);
    await composer().fill(followUp);
    await composer().press(`${modifier}+Enter`);
    await expect(transcript()).toContainText(followUpReply);
    await expect.poll(async () => (await conversation())?.status).toBe("ready");
    expect(
      model.turns.find(({ text }) => text.includes(followUp)),
    ).toMatchObject({
      model: sonnetModel,
      effort: "high",
    });
    const latest = (await conversation())!;
    expect(latest.nativeId).toBe(first.nativeId);
    expect(
      latest.messages.filter((message) => message.role === "user"),
    ).toHaveLength(2);
    expect(model.previousImageSent).toBe(true);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

test("Claude API authentication survives a desktop restart without exposing the token", async ({}, info) => {
  const linux = process.platform === "linux";
  test.skip(
    process.platform !== "darwin" &&
      !(linux && process.env.COD_VERIFY_LINUX_KEYRING === "1"),
    "Linux needs a disposable system keyring and a Playwright loader without its mock keyring switches",
  );
  test.setTimeout(90_000);
  const app = new WorkspaceApp();
  const token = "invented-cod-bearer";
  const authenticationPrompt = "An invented authentication test";
  const recoveryDraft = "Continue from the invented saved draft";
  const model = await loopbackModel(
    "Bearer " + token,
    new Map(),
    undefined,
    undefined,
    new Map([
      [authenticationPrompt, { text: imageReply, final: true }],
      [followUp, { text: followUpReply, final: true }],
      [recoveryDraft, { text: "The invented draft arrived.", final: true }],
    ]),
  );
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-claude"),
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const assertRealKeyring = async () => {
      if (!linux) return;
      expect(
        await app.app!.evaluate(({ app }) => [
          app.commandLine.hasSwitch("use-mock-keychain"),
          app.commandLine.getSwitchValue("password-store") === "basic",
        ]),
      ).toEqual([false, false]);
    };
    await assertRealKeyring();
    const workspace = await app.create("Invented authentication workspace");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const settings = () =>
      app.page.getByRole("dialog", {
        name: "Settings",
        exact: true,
      });
    const openApi = async () => {
      await app.page.keyboard.press(`${modifier}+Shift+P`);
      const commands = app.page.getByRole("dialog", {
        name: "Command palette",
        exact: true,
      });
      const filter = commands.getByRole("textbox", {
        name: "Filter commands",
        exact: true,
      });
      await filter.fill("Settings...");
      await filter.press("Enter");
      await settings()
        .getByRole("searchbox", { name: "Search settings" })
        .fill("Claude");
      await settings().getByText("API authentication", { exact: true }).click();
    };
    const url = () =>
      settings().getByRole("textbox", { name: "API URL", exact: true });
    const secret = () => settings().getByLabel("API token", { exact: true });
    await openApi();
    await expect(url()).toBeEnabled();
    await url().fill(model.endpoint);
    await expect(secret()).toHaveAttribute("type", "password");
    await secret().fill(token);
    await secret().press("Enter");
    await expect(
      settings()
        .getByRole("status")
        .filter({ hasText: "Saved for local Claude Code chats." }),
    ).toBeVisible();
    await expect(secret()).toHaveValue("");
    await expect(secret()).toBeFocused();
    await app.page.screenshot({
      path: info.outputPath("claude-api-saved.png"),
    });
    const routeFile = path.join(app.data, "claude-api.enc");
    const ciphertext = await readFile(routeFile);
    expect(ciphertext.includes(token)).toBe(false);
    if (linux) expect(ciphertext.toString("latin1", 0, 3)).toMatch(/^v1[12]$/);
    expect(
      JSON.stringify(await app.cli("settings", "get")).includes(token),
    ).toBe(false);
    await settings()
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await app.page
      .getByRole("button", { name: "Provider", exact: true })
      .click();
    await app.page
      .getByRole("button", { name: "Claude Code", exact: true })
      .click();
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const transcript = () =>
      app.page.getByRole("region", {
        name: "Conversation transcript",
        exact: true,
      });
    await composer().fill(authenticationPrompt);
    await composer().press(`${modifier}+Enter`);
    await expect(transcript()).toContainText(imageReply);
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (conversation) => conversation.workspaceId === workspace,
      );
    await expect.poll(async () => (await current())?.status).toBe("ready");
    const first = (await current())!;
    const calls = model.requests;
    await app.stop();
    await app.start();
    await assertRealKeyring();
    await openApi();
    await expect(url()).toHaveValue(model.endpoint + "/");
    await expect(secret()).toHaveValue("");
    await settings()
      .getByRole("button", { name: "Close", exact: true })
      .click();
    expect(model.requests).toBe(calls);
    await composer().fill(followUp);
    await composer().press(`${modifier}+Enter`);
    await expect(transcript()).toContainText(followUpReply);
    await expect.poll(async () => (await current())?.status).toBe("ready");
    const latest = (await current())!;
    expect(latest.nativeId).toBe(first.nativeId);
    expect(
      latest.messages.filter((message) => message.role === "user"),
    ).toHaveLength(2);
    expect(JSON.stringify(latest).includes(token)).toBe(false);

    if (!linux) {
      await app.stop();
      await rm(path.join(app.data, "claude-api.key"));
      await app.start();
      const callsBeforeRetry = model.requests;
      await composer().fill(recoveryDraft);
      await composer().press(`${modifier}+Enter`);
      await expect(
        app.page
          .getByText(/can’t read the saved Claude API authentication/)
          .first(),
      ).toBeVisible();
      await expect(composer()).toHaveValue(recoveryDraft);
      expect(model.requests).toBe(callsBeforeRetry);
      await openApi();
      const replace = settings().getByRole("button", {
        name: "Replace API authentication",
        exact: true,
      });
      const confirm = app.page.getByRole("dialog", {
        name: "Replace saved Claude authentication?",
        exact: true,
      });
      const accept = confirm.getByRole("button", {
        name: "Replace authentication",
        exact: true,
      });
      await url().fill(model.endpoint);
      await secret().fill("invalid token");
      await secret().press("Enter");
      await expect(
        confirm.getByRole("button", { name: "Cancel", exact: true }),
      ).toBeFocused();
      await app.page.screenshot({
        path: info.outputPath("claude-api-replace-confirmation.png"),
      });
      await app.page.keyboard.press("Escape");
      await expect(confirm).toBeHidden();
      await expect(secret()).toHaveValue("invalid token");
      expect(await readFile(routeFile)).toEqual(ciphertext);
      await replace.click();
      await accept.click();
      await expect(
        settings()
          .getByRole("status")
          .filter({ hasText: "Enter a valid API token" }),
      ).toBeVisible();
      expect(await readFile(routeFile)).toEqual(ciphertext);
      await secret().fill(token);
      await replace.click();
      await accept.click();
      await expect(
        settings()
          .getByRole("status")
          .filter({ hasText: "Saved for local Claude Code chats." }),
      ).toBeVisible();
      await expect(secret()).toHaveValue("");
      const backup = (await readdir(app.data)).find((name) =>
        name.startsWith("claude-api-backup-"),
      );
      expect(backup).toBeDefined();
      expect(
        await readFile(path.join(app.data, backup!, "claude-api.enc")),
      ).toEqual(ciphertext);
      await settings()
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await app.stop();
      await app.start();
      await expect(composer()).toHaveValue(recoveryDraft);
      expect(model.requests).toBe(callsBeforeRetry);
      await composer().press(`${modifier}+Enter`);
      await expect(transcript()).toContainText("The invented draft arrived.");
      await expect.poll(async () => (await current())?.status).toBe("ready");
      const recovered = (await current())!;
      expect(recovered.nativeId).toBe(first.nativeId);
      const sent = recovered.messages.filter(
        (message) => message.role === "user",
      );
      expect(sent).toHaveLength(3);
      expect(
        sent.filter((message) => message.text === recoveryDraft),
      ).toHaveLength(1);
      expect(
        model.turns
          .slice(callsBeforeRetry)
          .filter(({ text }) => text.split("\n").at(-1) === recoveryDraft),
      ).toHaveLength(1);
      await expect(composer()).toHaveValue("");
      await app.page.screenshot({
        path: info.outputPath("claude-api-recovered-chat.png"),
      });
    }

    if (linux) {
      const keyringBus = app.environment.DBUS_SESSION_BUS_ADDRESS;
      expect(keyringBus).toBeTruthy();
      const missingKeyringBus = `unix:path=${path.join(app.temporary, "missing-keyring-bus")}`;
      await app.stop();
      app.environment.DBUS_SESSION_BUS_ADDRESS = missingKeyringBus;
      await app.start();
      await assertRealKeyring();
      // The pinned Electron returns true and encrypts with a known key when
      // the D-Bus session is missing. Test against the real fallback.
      const fallback = await app.app!.evaluate(async ({ safeStorage }) => {
        const available = await safeStorage.isAsyncEncryptionAvailable();
        const ciphertext =
          await safeStorage.encryptStringAsync("public fixture");
        return [available, ciphertext.toString("latin1", 0, 3)];
      });
      expect(fallback).toEqual([true, "v10"]);
      await openApi();
      await expect(
        settings()
          .getByRole("status")
          .filter({ hasText: "Unlock the system keyring" }),
      ).toBeVisible();
      await app.page.screenshot({
        path: info.outputPath("claude-api-locked.png"),
      });
      expect(await readFile(routeFile)).toEqual(ciphertext);
      await settings()
        .getByRole("button", { name: "Close", exact: true })
        .click();
      const callsBeforeRetry = model.requests;
      await composer().fill(recoveryDraft);
      await composer().press(`${modifier}+Enter`);
      await expect(
        app.page.getByText(/Unlock the system keyring/).first(),
      ).toBeVisible();
      await expect(composer()).toHaveValue(recoveryDraft);
      expect(model.requests).toBe(callsBeforeRetry);
      expect(
        (await current())?.messages.filter(
          (message) => message.role === "user",
        ),
      ).toHaveLength(2);
      await app.stop();
      app.environment.DBUS_SESSION_BUS_ADDRESS = keyringBus;
      await app.start();
      await expect(composer()).toHaveValue(recoveryDraft);
      expect(model.requests).toBe(callsBeforeRetry);
      await composer().press(`${modifier}+Enter`);
      await expect(transcript()).toContainText("The invented draft arrived.");
      expect(
        model.turns
          .slice(callsBeforeRetry)
          .filter(({ text }) => text.split("\n").at(-1) === recoveryDraft),
      ).toHaveLength(1);
      await expect(composer()).toHaveValue("");
      await expect.poll(async () => (await current())?.status).toBe("ready");
      const recovered = (await current())!;
      expect(recovered.nativeId).toBe(first.nativeId);
      expect(
        recovered.messages.filter((message) => message.role === "user"),
      ).toHaveLength(3);

      await app.stop();
      app.environment.DBUS_SESSION_BUS_ADDRESS = missingKeyringBus;
      await app.start();
      await openApi();
      await settings()
        .getByRole("button", { name: "Remove saved authentication" })
        .click();
      await expect(
        settings()
          .getByRole("status")
          .filter({ hasText: "A system keyring is unavailable" }),
      ).toBeVisible();
      await expect(url()).toBeHidden();
      await app.page.screenshot({
        path: info.outputPath("claude-api-unavailable.png"),
      });
      expect(
        await app.page.evaluate(async () => {
          try {
            await window.cod.claudeApiSettings({
              action: "save",
              endpoint: "https://gateway.example/",
              token: "invented-fallback-token",
            });
            return false;
          } catch {
            return true;
          }
        }),
      ).toBe(true);
      await expect
        .poll(() =>
          access(routeFile).then(
            () => true,
            () => false,
          ),
        )
        .toBe(false);
    }
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

function holdClaudeResponse() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

for (const outcome of [
  "settled",
  "grouped",
  "interrupted",
  "terminated",
] as const)
  test(`Claude tracks the parent response to a completed background agent (${outcome})`, async ({}, info) => {
    test.skip(process.platform !== "linux", "Uses isolated native Claude");
    const app = new WorkspaceApp();
    const child = holdClaudeResponse();
    const parent = holdClaudeResponse();
    const trigger = "Start the invented background check";
    const draft = "Keep this invented follow-up draft.";
    const reply = "The invented follow-up arrived.";
    const childCount = outcome === "grouped" ? 2 : 1;
    const model = await loopbackModel(
      "Bearer invented-explicit-token",
      undefined,
      {
        trigger,
        children: Array.from({ length: childCount }, (_, index) => ({
          description: `Invented background check ${index + 1}`,
          prompt: `Return the invented child result ${index + 1}`,
          run_in_background: true,
          release: child.promise,
        })),
      },
      undefined,
      new Map([[draft, { text: reply, final: true }]]),
      {
        prompt: /<task-notification>/,
        release: parent.promise,
        beforeStart: true,
      },
    );
    try {
      await prepareOrdinaryClaude(app, model.endpoint);
      app.environment.COD_CLAUDE_ARGS = JSON.stringify([
        "--allowedTools",
        "Agent",
      ]);
      await app.start();
      const workspace = await app.create("Invented parent continuation");
      await app.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        app.folders[0],
      );
      const button = (name: string) =>
        app.page.getByRole("button", { name, exact: true });
      const composer = () =>
        app.page.getByRole("textbox", { name: "Message", exact: true });
      const working = () => app.page.getByText(/^Working\b/);
      const current = async () =>
        (await app.cli<AppState>("state")).conversations.find(
          (chat) => chat.workspaceId === workspace,
        );
      await button("Provider").click();
      await button("Claude Code").click();
      await composer().fill(trigger);
      await composer().press(`${modifier}+Enter`);
      const agents = button(`Agents, ${childCount} running`);
      await expect(agents).toBeVisible();
      await expect.poll(async () => (await current())?.status).toBe("ready");
      await expect(working()).toHaveCount(0);
      const original = (await current())!;
      expect(original.turns).toHaveLength(1);
      expect(original.turns?.[0]?.outcome).toBe("completed");
      await composer().fill(draft);
      child.resolve();
      await expect(agents).toHaveCount(0);
      await expect
        .poll(() =>
          model.turns.some(({ text }) => text.includes("<task-notification>")),
        )
        .toBe(true);
      // The loopback server holds the first model response byte, so this state
      // comes from the live parent lifecycle and not from visible assistant text.
      await expect.poll(async () => (await current())?.status).toBe("working");
      await expect(working().first()).toBeVisible();
      await expect(button("Stop")).toBeVisible();
      await expect(composer()).toHaveValue(draft);
      const live = (await current())!;
      expect(live.turns).toHaveLength(2);
      const response = live.turns?.at(-1);
      expect(response?.id).toBeTruthy();
      expect(response?.acceptedInputId).toBeUndefined();
      expect(response?.finishedAt).toBeUndefined();
      await app.page.screenshot({
        path: info.outputPath("claude-working-after-agent.png"),
      });
      if (outcome === "interrupted") {
        await button("Stop").click();
        await expect(
          app.page.getByText("Turn interrupted.", { exact: true }),
        ).toBeVisible();
      } else if (outcome === "terminated") {
        const { stdout } = await execute("pgrep", [
          "-P",
          String(app.app!.process().pid),
          "^claude$",
        ]);
        const pids = stdout.trim().split("\n");
        expect(pids).toHaveLength(1);
        process.kill(Number(pids[0]), "SIGKILL");
      } else {
        parent.resolve();
        await expect(
          app.page.getByText(imageReply, { exact: true }),
        ).toBeVisible();
      }
      const settled = outcome === "terminated" ? "failed" : "ready";
      const turnOutcome =
        outcome === "terminated"
          ? "failed"
          : outcome === "interrupted"
            ? "cancelled"
            : "completed";
      await expect.poll(async () => (await current())?.status).toBe(settled);
      await expect(button("Stop")).toHaveCount(0);
      await expect(working()).toHaveCount(0);
      expect((await current())?.turns?.at(-1)).toMatchObject({
        id: response?.id,
        outcome: turnOutcome,
      });
      expect(
        (await current())?.messages.filter(({ role }) => role === "user"),
      ).toHaveLength(1);
      await app.page.screenshot({
        path: info.outputPath("claude-ready-after-parent.png"),
      });
      parent.resolve();
      const requests = model.requests;
      await app.stop();
      await app.start();
      await expect(composer()).toHaveValue(draft);
      await expect(working()).toHaveCount(0);
      await expect.poll(async () => (await current())?.status).toBe(settled);
      expect((await current())?.nativeId).toBe(original.nativeId);
      expect((await current())?.turns).toHaveLength(2);
      expect(model.requests).toBe(requests);

      await composer().press(`${modifier}+Enter`);
      await expect(app.page.getByText(reply, { exact: true })).toBeVisible();
      await expect.poll(async () => (await current())?.status).toBe("ready");
      const after = (await current())!;
      expect(after.nativeId).toBe(original.nativeId);
      expect(after.turns).toHaveLength(3);
      expect(
        after.messages
          .filter(({ role }) => role === "user")
          .map(({ text }) => text),
      ).toEqual([trigger, draft]);
      expect(
        model.turns.filter(({ text }) => text.includes(draft)),
      ).toHaveLength(1);
    } finally {
      child.resolve();
      parent.resolve();
      try {
        await app.cleanup();
      } finally {
        await model.close();
      }
    }
  });

test("Claude composer shows foreground and background subagent activity exactly once", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  test.setTimeout(90_000);
  const app = new WorkspaceApp();
  const foreground = holdClaudeResponse();
  const background = holdClaudeResponse();
  const trigger = "Start the invented parallel agents";
  const foregroundPrompt = "Return FOREGROUND-RESULT";
  const foregroundConclusion = "An invented child cannot conclude the parent.";

  const model = await loopbackModel(
    "Bearer invented-agent-token",
    new Map(),
    {
      trigger,
      children: [
        {
          description: "Invented foreground",
          prompt: foregroundPrompt,
          run_in_background: false,
          release: foreground.promise,
        },
        {
          description: "Invented background",
          prompt: "Return BACKGROUND-RESULT",
          run_in_background: true,
          release: background.promise,
        },
      ],
    },
    undefined,
    new Map([
      [foregroundPrompt, { text: foregroundConclusion, final: true }],
      [followUp, { text: followUpReply, final: true }],
    ]),
  );
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      // Authorize only this invented Agent fixture. No user Claude settings are loaded.
      COD_CLAUDE_ARGS: JSON.stringify(["--allowedTools", "Agent"]),
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-agents"),
      ANTHROPIC_AUTH_TOKEN: "invented-agent-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const workspace = await app.create("Invented Claude activity workspace");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const button = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const agentList = app.page.getByRole("list", {
      name: "Background agents",
      exact: true,
    });
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (chat) => chat.workspaceId === workspace,
      );
    const activities = async () =>
      (await current())?.backgroundActivities?.map(({ label, state }) => ({
        label,
        state,
      }));
    await button("Provider").click();
    await button("Claude Code").click();
    await composer().fill(trigger);
    await composer().press(`${modifier}+Enter`);
    await expect(button("Agents, 2 running")).toBeVisible();
    await button("Agents, 2 running").press("Enter");
    await expect(agentList.getByRole("listitem")).toHaveCount(2);
    await expect(agentList.getByText("Invented foreground")).toBeVisible();
    await expect(agentList.getByText("Invented background")).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("claude-two-running-agents.png"),
    });

    foreground.resolve();
    await expect.poll(async () => (await current())?.status).toBe("ready");
    expect((await current())?.messengerMessages ?? []).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: foregroundConclusion }),
      ]),
    );
    expect(
      model.messengerAnswers.some((item) =>
        item.includes("Only the main Claude session can message the user."),
      ),
    ).toBe(true);
    await expect(button("Agents, 1 running")).toBeVisible();
    await expect(button("Permission mode")).toHaveCount(0);
    await expect(
      agentList
        .getByRole("listitem")
        .filter({ hasText: "Invented foreground" }),
    ).toContainText("Completed");
    const { stdout } = await execute("pgrep", [
      "-P",
      String(app.app!.process().pid),
      "^claude$",
    ]);
    const providerPids = stdout.trim().split("\n");
    expect(providerPids).toHaveLength(1);
    process.kill(Number(providerPids[0]), "SIGKILL");
    await expect.poll(async () => (await current())?.status).toBe("failed");
    await expect(button("Agents, 1 running")).toHaveCount(0);
    const settled = [
      { label: "Invented foreground", state: "completed" },
      { label: "Invented background", state: "unknown" },
    ];
    await expect.poll(activities).toEqual(expect.arrayContaining(settled));
    expect(await activities()).toHaveLength(2);
    background.resolve();
    const nativeId = (await current())?.nativeId;
    const requests = model.requests;
    await app.stop();
    await app.start();
    await expect(button("Agents, 1 running")).toHaveCount(0);
    await expect.poll(activities).toEqual(expect.arrayContaining(settled));
    expect(await activities()).toHaveLength(2);
    expect((await current())?.nativeId).toBe(nativeId);
    expect(model.requests).toBe(requests);

    await composer().fill(followUp);
    await composer().press(`${modifier}+Enter`);
    await expect(
      app.page.getByText(followUpReply, { exact: true }),
    ).toBeVisible();
    await expect.poll(async () => (await current())?.status).toBe("ready");
    expect(
      (await current())?.messages.filter(
        ({ role, text }) => role === "user" && text === followUp,
      ),
    ).toHaveLength(1);
    expect((await current())?.nativeId).toBe(nativeId);
  } finally {
    foreground.resolve();
    background.resolve();
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

test("Local macOS Claude Bash uses login PATH across desktop restart", async () => {
  test.skip(process.platform !== "darwin", "Native macOS login shell");
  test.setTimeout(60_000);
  const app = new ChatApp();
  const command =
    "cod-login-probe > invented-path-output; printf '%s\\n' \"$?\" > invented-path-status";
  const setupModel = (trigger: string) =>
    loopbackModel("Bearer invented-explicit-token", undefined, undefined, {
      trigger,
      tools: [
        {
          name: "Bash",
          input: { command, description: "Run the invented login PATH probe" },
        },
      ],
    });
  const first = await setupModel("Run the fresh PATH fixture");
  const second = await setupModel("Run the resumed PATH fixture");
  try {
    await prepareOrdinaryClaude(app, first.endpoint);
    const bin = path.join(app.temporary, "login bin");
    const guiPath = "/usr/bin:/bin:/usr/sbin:/sbin";
    const observedEnvironment = path.join(app.temporary, "provider-env");
    const shim = path.join(app.temporary, "claude-launch-probe");
    await mkdir(bin);
    await writeFile(
      path.join(bin, "cod-login-probe"),
      '#!/bin/sh\nprintf "invented login tool\\n"\n',
      { mode: 0o700 },
    );
    await writeFile(
      path.join(app.temporary, ".zshrc"),
      [
        'export PATH="$ZDOTDIR/login bin:$PATH"',
        "export COD_FIXTURE_STARTUP_ONLY=do-not-copy",
        "printf 'invented shell startup banner\\n'",
      ].join("\n") + "\n",
    );
    await writeFile(
      shim,
      [
        "#!/bin/sh",
        'printf "%s|%s\\n" "${COD_FIXTURE_INHERITED-unset}" "${COD_FIXTURE_STARTUP_ONLY-unset}" > "$COD_FIXTURE_PROVIDER_ENV"',
        'exec "$COD_FIXTURE_NATIVE_CLAUDE" "$@"',
      ].join("\n") + "\n",
      { mode: 0o700 },
    );
    await symlink(shim, path.join(bin, "claude"));
    Object.assign(app.environment, {
      SHELL: "/bin/zsh",
      HOME: app.temporary,
      ZDOTDIR: app.temporary,
      PATH: guiPath,
      COD_FIXTURE_INHERITED: "deliberately-inherited",
      COD_FIXTURE_PROVIDER_ENV: observedEnvironment,
      COD_FIXTURE_NATIVE_CLAUDE: app.environment.COD_CLAUDE_EXECUTABLE,
      COD_CLAUDE_EXECUTABLE: shim,
      ENABLE_TOOL_SEARCH: "false",
    });
    const status = path.join(app.folders[0], "invented-path-status");
    const output = path.join(app.folders[0], "invented-path-output");
    const run = async (prompt: string) => {
      const input = app.page.getByRole("textbox", {
        name: "Message",
        exact: true,
      });
      await input.fill(prompt);
      await input.press("Enter");
      const approval = app.page
        .locator(".permission-card")
        .filter({ hasText: command });
      await approval
        .getByRole("button", { name: "Allow once", exact: true })
        .click();
      await expect
        .poll(() => readFile(status, "utf8").catch(() => "not yet written"))
        .toMatch(/^\d+\n$/);
      expect(
        Number(await readFile(status, "utf8")),
        "native Bash probe exit",
      ).toBe(0);
      expect(await readFile(output, "utf8")).toBe("invented login tool\n");
      expect(await readFile(observedEnvironment, "utf8")).toBe(
        "deliberately-inherited|unset\n",
      );
      await rm(observedEnvironment);
      await rm(status);
      await rm(output);
    };
    await app.start();
    const workspace = await app.create("Claude login PATH");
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
    await app.page
      .getByRole("button", { name: "Claude Code", exact: true })
      .click();
    const chat = () =>
      app
        .cli<AppState>("state")
        .then((state) =>
          state.conversations.find((item) => item.workspaceId === workspace),
        );
    await run("Run the fresh PATH fixture");
    await expect.poll(async () => (await chat())?.status).toBe("ready");
    const saved = (await chat())!;
    expect(saved.nativeId).toBeTruthy();
    expect(await app.app!.evaluate(() => process.env.PATH)).toBe(guiPath);

    await app.stop();
    delete app.environment.COD_CLAUDE_EXECUTABLE;
    app.environment.ANTHROPIC_BASE_URL = second.endpoint;
    await app.start();
    const sessions = await app.cli<Array<{ nativeId: string }>>(
      "conversation",
      "discover",
      "--workspace",
      workspace,
      "--provider",
      "claude",
    );
    expect(sessions).toContainEqual(
      expect.objectContaining({ nativeId: saved.nativeId }),
    );
    await app.cli("conversation", "show", "--id", saved.id);
    await run("Run the resumed PATH fixture");
    await expect.poll(async () => (await chat())?.status).toBe("ready");
    expect((await chat())?.nativeId).toBe(saved.nativeId);
    expect(await app.app!.evaluate(() => process.env.PATH)).toBe(guiPath);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  }
});

test("Claude keeps confirmed public steps and Bash arguments in Working and the reopened reply history", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  const app = new WorkspaceApp();
  const prompt = "Inspect the invented shell work row";
  const progress = imageReply;
  const reply = "The invented shell finished.";
  const resumePrompt = "Check the same invented session after reopening";
  const resumeReply = "The invented session continued.";
  const plainPrompt = "Reply without an invented command";
  const plainReply = "This reply did not need a command.";
  const command =
    "printf invented > invented-marker; for step in $(seq 1 50); do test -f invented-finish && exit 0; sleep 0.1; done; exit 1";
  const model = await loopbackModel(
    "Bearer invented-work-row-token",
    new Map(),
    undefined,
    {
      trigger: prompt,
      progress,
      tools: [
        {
          name: "Bash",
          input: { command, description: "Invented shell", timeout: 6_000 },
        },
      ],
    },
    new Map([
      [prompt, { text: reply, final: true, afterBackgroundTool: true }],
      [plainPrompt, { text: plainReply, final: true, progress: plainReply }],
      [resumePrompt, { text: resumeReply, final: true }],
    ]),
  );
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
      "COD_CLAUDE_ARGS",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-work-row"),
      ANTHROPIC_AUTH_TOKEN: "invented-work-row-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
    });
    await app.start();
    const workspace = await app.create("Invented Claude work row");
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
    await app.page
      .getByRole("button", { name: "Claude Code", exact: true })
      .click();
    const input = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await input.fill(prompt);
    await input.press("Enter");
    const approval = app.page
      .locator(".permission-card")
      .filter({ hasText: command });
    await expect(approval).toBeVisible();
    const chat = () =>
      app
        .cli<AppState>("state")
        .then((state) =>
          state.conversations.find((item) => item.workspaceId === workspace),
        );
    await expect
      .poll(async () => (await chat())?.tools)
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            phase: "started",
            details: expect.objectContaining({
              kind: "Bash",
              input: expect.objectContaining({ command }),
            }),
          }),
        ]),
      );
    const row = app.page.locator(".chat-work-row");
    const calls = row.getByRole("button", { name: "Working", exact: true });
    await expect(calls).toHaveCount(0);
    await expect(row).not.toContainText("invented-marker");
    await approval
      .getByRole("button", { name: "Allow once", exact: true })
      .click();
    await expect(row.getByRole("status", { name: "Turn activity" })).toHaveText(
      "Working",
    );
    await expect(calls).toBeVisible();
    await calls.press("Enter");
    const details = row.getByRole("list", { name: "Current activity" });
    await expect(details.getByRole("listitem")).toHaveCount(2);
    await expect(details.getByRole("listitem").nth(0)).toHaveText(progress);
    await expect(details.getByRole("listitem").nth(1)).toContainText(command);
    await expect(
      app.page
        .locator(".transcript .chat-message.assistant > .message-text")
        .filter({ hasText: progress }),
    ).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("claude-short-shell-call.png"),
    });
    await app.page.setViewportSize({ width: 640, height: 800 });
    await expect(details.getByRole("listitem").first()).toHaveText(progress);
    await app.page.screenshot({
      path: info.outputPath("claude-short-shell-call-narrow.png"),
    });
    await writeFile(path.join(app.folders[0], "invented-finish"), "");
    await expect.poll(async () => (await chat())?.status).toBe("ready");
    await expect(row).toHaveCount(0);
    const transcript = () => app.page.locator(".transcript");
    const replyHistory = () =>
      transcript()
        .locator(".chat-message.assistant")
        .filter({ hasText: reply })
        .getByRole("button", { name: /Claude Code · .* command history/ });
    await expect(replyHistory()).toBeVisible();
    const rawRows = () =>
      transcript()
        .locator(".chat-message.assistant > .message-text")
        .filter({ hasText: progress });
    await expect(rawRows()).toHaveCount(0);
    const turnId = (await chat())?.turns?.at(-1)?.id;
    expect(turnId).toBeTruthy();
    const steps = async () =>
      (await chat())?.messages.filter(
        ({ text, turnId: owner }) => text === progress && owner === turnId,
      );
    await expect
      .poll(async () => (await steps())?.map(({ phase }) => phase))
      .toEqual(["commentary", undefined]);
    const originalMessages = (await steps())?.map(({ id }) => id);
    await input.fill(plainPrompt);
    await input.press("Enter");
    await expect.poll(async () => (await chat())?.status).toBe("ready");
    const plain = () =>
      transcript()
        .locator(".chat-message.assistant")
        .filter({ hasText: plainReply });
    await expect(plain()).toHaveCount(1);
    await expect(plain()).toBeVisible();
    await expect(
      plain().getByRole("button", { name: /command history/ }),
    ).toHaveCount(0);
    expect(
      (await chat())?.messages
        .filter(({ text }) => text === plainReply)
        .map(({ phase }) => phase),
    ).toEqual([undefined]);
    await expect(
      transcript().locator(".tool-activity, .turn-activity"),
    ).toHaveCount(0);
    const saved = await chat();
    expect(saved?.tools).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          details: expect.objectContaining({
            kind: "Bash",
            input: expect.objectContaining({ command }),
          }),
        }),
      ]),
    );
    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", saved!.id);
    await expect.poll(async () => (await chat())?.status).toBe("ready");
    await expect(transcript().getByText(prompt, { exact: true })).toBeVisible();
    await replyHistory().press("Enter");
    const history = transcript().getByRole("list", {
      name: /^Commands for Claude Code/,
    });
    await expect(history.getByRole("listitem")).toHaveCount(2);
    await expect(history.getByRole("listitem").first()).toHaveText(progress);
    await expect(history.getByRole("listitem").last()).toContainText(command);
    await expect
      .poll(async () => (await steps())?.map(({ id }) => id))
      .toEqual(originalMessages);
    await expect
      .poll(async () => (await steps())?.map(({ phase }) => phase))
      .toEqual(["commentary", undefined]);
    await expect(rawRows()).toHaveCount(0);
    await expect(history).toContainText("Completed");
    await expect(
      transcript().locator(".tool-activity, .turn-activity"),
    ).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("claude-reopened-reply-history.png"),
    });
    await history.focus();
    await app.page.keyboard.press("Escape");
    await expect(replyHistory()).toBeFocused();
    const reopenedInput = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const requestsBefore = model.turns.length;
    await reopenedInput.fill(resumePrompt);
    await reopenedInput.press("Enter");
    await expect(
      transcript().getByText(resumeReply, { exact: true }),
    ).toBeVisible();
    await expect.poll(async () => (await chat())?.status).toBe("ready");
    expect((await chat())?.id).toBe(saved!.id);
    expect((await chat())?.nativeId).toBe(saved!.nativeId);
    expect(
      model.turns
        .slice(requestsBefore)
        .filter(({ text }) => text === resumePrompt),
    ).toHaveLength(1);
    await expect
      .poll(async () => (await steps())?.map(({ phase }) => phase))
      .toEqual(["commentary", undefined]);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});

test("Claude composer tracks native background tasks across task completion and app restart", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  test.setTimeout(90_000);
  const app = new WorkspaceApp();
  // The pinned SDK's default CLI predates Monitor for isolated offline profiles.
  // Set an official newer CLI path to exercise the same journey with Monitor support.
  const monitorExecutable = process.env.COD_TEST_CLAUDE_MONITOR_EXECUTABLE;
  const trigger = "Start the invented background task fixtures";
  const completed = "Invented shell that completes";
  const interrupted = "Invented shell that loses its worker";
  const foreground = "Invented foreground shell";
  const monitor = "Invented monitor that loses its worker";
  const foregroundCommand = "printf invented > invented-foreground-output";
  const completedGate = "finish-completed-shell";
  const interruptedGate = "finish-interrupted-shell";
  const monitorGate = "finish-interrupted-monitor";
  const waitFor = (gate: string) =>
    `for second in $(seq 1 40); do if test -f "${gate}"; then exit 0; fi; sleep 1; done; exit 1`;
  const model = await loopbackModel(
    "Bearer invented-shell-token",
    new Map(),
    undefined,
    {
      trigger,
      tools: [
        {
          name: "Bash",
          input: { description: foreground, command: foregroundCommand },
        },
        {
          name: "Bash",
          input: {
            description: completed,
            command: waitFor(completedGate),
            run_in_background: true,
          },
        },
        {
          name: "Bash",
          input: {
            description: interrupted,
            command: waitFor(interruptedGate),
            timeout: 2_000,
          },
        },
        ...(monitorExecutable
          ? [
              {
                name: "Monitor" as const,
                input: {
                  description: monitor,
                  command: waitFor(monitorGate),
                  timeout_ms: 40_000,
                },
              },
            ]
          : []),
      ],
    },
    new Map([[followUp, { text: followUpReply, final: true }]]),
  );
  try {
    await app.prepare();
    const executable =
      monitorExecutable ??
      path.resolve(
        "node_modules",
        "@anthropic-ai",
        `claude-agent-sdk-${process.platform}-${process.arch}`,
        "claude",
      );
    await access(executable);
    for (const name of [
      "CLAUDECODE",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
      "CLAUDE_CODE_USE_FOUNDRY",
      "ANTHROPIC_API_KEY",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "native-shells"),
      ANTHROPIC_AUTH_TOKEN: "invented-shell-token",
      ANTHROPIC_BASE_URL: model.endpoint,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
    });

    await app.start();
    const workspace = await app.create("Invented Claude shell workspace");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const button = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const shellList = app.page.getByRole("list", {
      name: "Background shells",
      exact: true,
    });
    const monitorList = app.page.getByRole("list", {
      name: "Background monitors",
      exact: true,
    });
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const current = async () =>
      (await app.cli<AppState>("state")).conversations.find(
        (chat) => chat.workspaceId === workspace,
      );
    const activities = async () =>
      (await current())?.backgroundActivities?.map(
        ({ kind, label, state }) => ({
          kind,
          label,
          state,
        }),
      );
    await button("Provider").click();
    await button("Claude Code").click();
    await composer().fill(trigger);
    await composer().press(`${modifier}+Enter`);
    // Approve only the exact invented tool requests from the loopback model.
    for (const command of [
      foregroundCommand,
      waitFor(completedGate),
      waitFor(interruptedGate),
      ...(monitorExecutable ? [waitFor(monitorGate)] : []),
    ]) {
      const request = app.page
        .locator(".permission-card")
        .filter({ hasText: command });
      await request
        .getByRole("button", { name: "Allow once", exact: true })
        .click();
    }

    await expect(button("Shells, 2 running")).toBeVisible();
    if (monitorExecutable) {
      await expect(button("Monitors, 1 running")).toBeVisible();
      await button("Monitors, 1 running").press("Enter");
      await expect(monitorList.getByRole("listitem")).toHaveCount(1);
      await expect(monitorList.getByText(monitor)).toBeVisible();
      await app.page.screenshot({
        path: info.outputPath("claude-running-monitor.png"),
      });
      await monitorList.press("Escape");
      await expect(monitorList).toHaveCount(0);
      await expect(button("Monitors, 1 running")).toBeFocused();
    } else {
      await expect(button("Monitors, 1 running")).toHaveCount(0);
    }
    await button("Shells, 2 running").press("Enter");
    await expect(shellList.getByRole("listitem")).toHaveCount(2);
    await expect(shellList.getByText(completed)).toBeVisible();
    await expect(shellList.getByText(interrupted)).toBeVisible();
    await expect(shellList.getByText(foreground)).toHaveCount(0);
    await expect(shellList.getByText(monitor)).toHaveCount(0);
    await app.page.screenshot({
      path: info.outputPath("claude-running-shells.png"),
    });

    await writeFile(path.join(app.folders[0], completedGate), "");
    await expect(button("Shells, 1 running")).toBeVisible();
    await expect(
      shellList.getByRole("listitem").filter({ hasText: completed }),
    ).toContainText("Completed");
    await expect.poll(async () => (await current())?.status).toBe("ready");
    const { stdout } = await execute("pgrep", [
      "-P",
      String(app.app!.process().pid),
      "^claude$",
    ]);
    const providerPids = stdout.trim().split("\n");
    expect(providerPids).toHaveLength(1);
    process.kill(Number(providerPids[0]), "SIGKILL");
    await expect.poll(async () => (await current())?.status).toBe("failed");
    await expect(button("Shells, 1 running")).toHaveCount(0);
    await expect(button("Monitors, 1 running")).toHaveCount(0);
    const settled = [
      { kind: "command", label: completed, state: "completed" },
      { kind: "command", label: interrupted, state: "unknown" },
      ...(monitorExecutable
        ? [{ kind: "monitor", label: monitor, state: "unknown" }]
        : []),
    ];
    await expect.poll(activities).toEqual(expect.arrayContaining(settled));
    expect(await activities()).toHaveLength(settled.length);
    const nativeId = (await current())?.nativeId;
    const requests = model.requests;
    await app.stop();
    await app.start();
    await expect(button("Shells, 1 running")).toHaveCount(0);
    await expect.poll(activities).toEqual(expect.arrayContaining(settled));
    expect(await activities()).toHaveLength(settled.length);
    expect((await current())?.nativeId).toBe(nativeId);
    expect(model.requests).toBe(requests);

    await composer().fill(followUp);
    await composer().press(`${modifier}+Enter`);
    await expect(
      app.page.getByText(followUpReply, { exact: true }),
    ).toBeVisible();
    await expect.poll(async () => (await current())?.status).toBe("ready");
    expect(
      model.turns.filter(({ text }) => text.includes(followUp)),
    ).toHaveLength(1);
    expect((await current())?.nativeId).toBe(nativeId);
  } finally {
    try {
      if (app.folders[0])
        for (const gate of [completedGate, interruptedGate, monitorGate])
          await writeFile(path.join(app.folders[0], gate), "");
    } finally {
      try {
        await app.cleanup();
      } finally {
        await model.close();
      }
    }
  }
});

test("Claude draft discovery failures stay scoped across provider switches and allow retry", async ({}, info) => {
  test.skip(
    process.platform !== "linux",
    "Uses the isolated native Claude runner",
  );
  const app = new ChatApp();
  const loopback = await loopbackModel(
    "Bearer invented-explicit-token",
    new Map(),
  );
  try {
    await prepareOrdinaryClaude(app, loopback.endpoint);
    const wrapper = path.join(app.temporary, "delayed-claude");
    const gate = path.join(app.temporary, "discovery");
    await writeFile(
      wrapper,
      [
        "#!/bin/sh",
        'if mv "$COD_CHOICE_GATE.next" "$COD_CHOICE_GATE.started" 2>/dev/null; then',
        "  remaining=350",
        '  while [ ! -e "$COD_CHOICE_GATE.release" ] && [ "$remaining" -gt 0 ]; do',
        "    remaining=$((remaining - 1))",
        "    sleep 0.02",
        "  done",
        '  touch "$COD_CHOICE_GATE.failed"',
        "  exit 19",
        "fi",
        'exec "$COD_CHOICE_EXECUTABLE" "$@"',
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    Object.assign(app.environment, {
      COD_CHOICE_EXECUTABLE: app.environment.COD_CLAUDE_EXECUTABLE,
      COD_CHOICE_GATE: gate,
      COD_CLAUDE_EXECUTABLE: wrapper,
      ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-5",
    });
    const arm = async () => {
      for (const suffix of ["started", "release", "failed"])
        await rm(gate + "." + suffix, { force: true });
      await writeFile(gate + ".next", "invented probe");
    };
    const seen = (suffix: string) =>
      expect
        .poll(() =>
          access(gate + "." + suffix).then(
            () => true,
            () => false,
          ),
        )
        .toBe(true);
    const button = (name: string) =>
      app.page.getByRole("button", { name, exact: true });
    const select = async (label: string) => {
      await button("Provider").click();
      await button(label).click();
      await expect(button("Provider")).toBeFocused();
    };
    const composer = () =>
      app.page.getByRole("textbox", { name: "Message", exact: true });
    const error = () =>
      app.page.getByText(
        /^Could not load .* choices\. Reopen the menu to retry\.$/,
      );
    const holdChoice = async (draft: string) => {
      await composer().fill(draft);
      await arm();
      await select("Claude Code");
      await seen("started");
      await expect(button("Model")).toHaveCount(0);
      await expect(button("Reasoning effort")).toHaveCount(0);
      await expect(button("Provider")).toBeFocused();
    };
    await app.start();
    await app.create("Abandoned Claude lookup");
    await holdChoice("Keep the abandoned lookup draft");
    await app.page.screenshot({
      path: info.outputPath("claude-discovery-cold.png"),
    });
    await select("Codex");
    await select("Claude Code");
    await expect(button("Model")).toHaveText(
      /^(Opus|Sonnet|Haiku|Fable|Mythos) \d/,
    );
    await writeFile(gate + ".release", "");
    await seen("failed");
    await expect(composer()).toHaveValue("Keep the abandoned lookup draft");
    await expect(error()).toHaveCount(0);
    await button("Model").click();
    await expect(button("Use provider default")).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(error()).toHaveCount(0);

    await app.create("Active Claude lookup");
    await holdChoice("Keep the active lookup draft");
    await writeFile(gate + ".release", "");
    await seen("failed");
    await expect(error()).toHaveText(
      "Could not load Claude Code choices. Reopen the menu to retry.",
    );
    await expect(composer()).toHaveValue("Keep the active lookup draft");
    await expect(button("Provider")).toBeFocused();
    await expect(button("Model")).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("claude-discovery-retry.png"),
    });
    await button("Model").click();
    await expect(button("Use provider default")).toBeVisible();
    await expect(error()).toHaveCount(0);
    await expect(composer()).toHaveValue("Keep the active lookup draft");
    expect(loopback.requests).toBe(0);
    expect((await app.cli<AppState>("state")).conversations).toEqual([]);
    await button("Sonnet 5").click();
    await expect(button("Model")).toHaveAttribute("aria-busy", "false");
    await button("Reasoning effort").click();
    await button("Low").click();
    await expect(button("Reasoning effort")).toHaveAttribute(
      "aria-busy",
      "false",
    );
    await expect(button("Reasoning effort")).toHaveText("Low");
    await composer().press(`${modifier}+Enter`);
    await expect
      .poll(() =>
        loopback.turns.filter(({ text }) =>
          text.includes("Keep the active lookup draft"),
        ),
      )
      .toMatchObject([{ model: "claude-sonnet-5", effort: "low" }]);
  } finally {
    await app.cleanup();
    await loopback.close();
  }
});

test("Claude restores slash prompts and the generated tab title after reopening", async ({}, info) => {
  test.setTimeout(75_000);
  const app = new ChatApp();
  const skill = "invented-history-check";
  const bare = `/${skill}`;
  const withArgs = `${bare} invented-arguments`;
  const literal =
    "<command-message>literal-fixture</command-message>\n<command-name>/literal-fixture</command-name>";
  const followup = "An invented message after reopening";
  const model = await loopbackModel(
    "Bearer invented-explicit-token",
    undefined,
    undefined,
    undefined,
    new Map([
      ["invented-arguments", { text: "Command with arguments", final: true }],
      [
        "Invented historical skill instructions",
        { text: "Bare command", final: true },
      ],
      ["literal-fixture", { text: "Literal example", final: true }],
      [followup, { text: "Resumed reply", final: true }],
    ]),
  );
  try {
    await prepareOrdinaryClaude(app, model.endpoint);
    const cwd = await realpath(app.folders[0]);
    const profile = app.environment.CLAUDE_CONFIG_DIR;
    await mkdir(profile);
    await writeFile(
      path.join(profile, ".claude.json"),
      JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }),
      { mode: 0o600 },
    );
    const directory = path.join(cwd, ".claude", "skills", skill);
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, "SKILL.md"),
      `---\nname: ${skill}\ndescription: An invented project check\n---\n\nInvented historical skill instructions\n`,
    );
    await app.start();
    const workspace = await app.create("Invented command history");
    const chat = await app.cli<{
      id: string;
      nativeId: string;
      paneId: string;
    }>(
      "conversation",
      "create",
      "--workspace",
      workspace,
      "--provider",
      "claude",
      "--cwd",
      cwd,
    );
    await app.cli("conversation", "show", "--id", chat.id);
    const pane = () => app.pane(chat.paneId);
    const composer = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const readback = () =>
      app.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const users = async () =>
      (await readback()).messages.filter(({ role }) => role === "user");
    const send = async (text: string, reply: string) => {
      await composer().fill(text);
      await composer().press(`${modifier}+Enter`);
      await expect(pane().getByText(reply, { exact: true })).toBeVisible();
      await expect.poll(async () => (await readback()).status).toBe("ready");
    };
    await send(withArgs, "Command with arguments");
    await send(bare, "Bare command");
    await send(literal, "Literal example");
    const original = await users();
    expect(original.map(({ text }) => text)).toEqual([withArgs, bare, literal]);
    const requests = model.requests;
    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", chat.id);
    await expect.poll(async () => (await readback()).status).toBe("ready");
    await expect(
      pane().locator(".chat-message.user .message-text").first(),
    ).toHaveText(withArgs);
    await expect(
      pane().locator(".chat-message.user .message-text").nth(1),
    ).toHaveText(bare);
    await expect(
      app.page.getByRole("tab", {
        name: withArgs,
        exact: true,
        selected: true,
      }),
    ).toBeVisible();
    expect(await users()).toEqual(original);
    expect((await readback()).nativeId).toBe(chat.nativeId);
    expect(model.requests).toBe(requests);
    await app.page.screenshot({
      path: info.outputPath("claude-skill-restored-title.png"),
    });
    await send(followup, "Resumed reply");
    expect((await readback()).nativeId).toBe(chat.nativeId);
    expect(
      model.turns.filter(({ text }) => text.includes(followup)),
    ).toHaveLength(1);
    expect((await users()).map(({ text }) => text)).toEqual([
      withArgs,
      bare,
      literal,
      followup,
    ]);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
  }
});
