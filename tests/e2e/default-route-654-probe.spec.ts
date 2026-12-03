import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "@playwright/test";
import type { ConversationState, ReviewSummary } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { readWorkspaceChatDraftBody } from "./helpers/workspace-state";

let app: ChatApp;
let profile: string;

test.beforeEach(async () => {
  app = new ChatApp();
  await app.prepare();
  profile = path.join(app.temporary, "invented-managed-route-profile");
  await mkdir(profile);
  app.environment.CODEX_HOME = profile;
  await app.start();
});
test.afterEach(async () => {
  await app.cleanup();
});

async function installManagedTestCodex() {
  await app.page.evaluate(async (profilePath) => {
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

async function setupChat() {
  const workspace = await app.create("Invented direct Codex route");
  const chat = await app.newChat(workspace, "codex");
  const draft = "Keep unrelated composer draft";
  const pane = () => app.pane(chat.paneId);
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const inspect = () =>
    app.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
  await composer().fill(draft);
  await expect
    .poll(() => readWorkspaceChatDraftBody(app.data, workspace, chat.paneId))
    .toContain(draft);
  return { workspace, chat, draft, pane, composer, inspect };
}

const sendResult = (chat: { id: string }) =>
  app.cli<{ status: string; nativeTurnId: string }>(
    "conversation",
    "send-tool-result",
    "--id",
    chat.id,
    "--name",
    "probe",
    "--output",
    "Invented durable tool result",
  );

test("Default route probe: idle tool result cannot dispatch before setup", async () => {
  const { chat, draft, composer, inspect } = await setupChat();
  await expect(sendResult(chat)).rejects.toThrow(
    "Review the managed Codex integration",
  );
  expect((await inspect()).turns ?? []).toHaveLength(0);
  expect(await app.prompts()).toHaveLength(0);
  await expect(composer()).toHaveValue(draft);
});

test("Default route probe: admitted idle tool result uses its owned managed turn", async () => {
  await app.configure({
    codex: {
      managedMessengerTrust: "trusted",
      probeManagedIdleToolFinal: true,
    },
  });
  await installManagedTestCodex();
  const { chat, draft, pane, composer, inspect } = await setupChat();
  await expect(sendResult(chat)).resolves.toMatchObject({
    status: "accepted",
    nativeTurnId: "turn-1",
  });
  const transcript = () =>
    pane().getByRole("region", { name: "Conversation transcript" });
  await expect(transcript()).toContainText(
    "Invented explicit tool result conclusion",
  );
  await expect(transcript()).not.toContainText("Tool result received.");
  await expect.poll(async () => (await inspect()).status).toBe("ready");
  const saved = await inspect();
  const turn = saved.turns?.at(-1);
  expect(turn?.messengerOutput).toBe(true);
  expect(turn?.messengerCompletion).toEqual({
    inputId: turn?.acceptedInputId,
    state: "covered",
  });
  expect(
    (await app.records()).filter(
      ({ event }) => event === "probe-idle-tool-stop",
    ),
  ).toMatchObject([{ decision: "block" }, { decision: "allow" }]);
  expect(saved.messages.filter(({ role }) => role === "user")).toHaveLength(0);
  expect(
    (await app.records()).filter(
      ({ message }) => message?.method === "hooks/list",
    ),
  ).toHaveLength(1);
  const prompts = await app.prompts();
  expect(prompts).toHaveLength(1);
  expect(prompts[0].message?.params).toMatchObject({
    input: [],
    toolOutput: {
      name: "probe",
      output: "Invented durable tool result",
      retain: true,
    },
    additionalContext: { "cod-messenger": { kind: "application" } },
  });
  await expect(composer()).toHaveValue(draft);
  await app.stop();
  await app.start();
  await app.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
  await expect(transcript()).toContainText(
    "Invented explicit tool result conclusion",
  );
  await expect(transcript()).not.toContainText("Tool result received.");
  expect((await inspect()).nativeId).toBe(chat.nativeId);
  expect(await app.prompts()).toHaveLength(1);
});

test("Default route probe: lost idle tool result acknowledgement is not replayed", async () => {
  await app.configure({
    codex: {
      managedMessengerTrust: "trusted",
      probeDropIdleToolResultReply: true,
    },
  });
  await installManagedTestCodex();
  const { chat, draft, composer, inspect } = await setupChat();
  await expect(sendResult(chat)).rejects.toThrow(
    "Tool result delivery was not confirmed",
  );
  await expect
    .poll(
      async () =>
        (await inspect()).tools.filter(
          ({ details }) =>
            (details as { type?: string }).type === "functionCallOutput",
        ).length,
    )
    .toBe(1);
  expect(await app.prompts()).toHaveLength(1);
  await app.stop();
  await app.start();
  await app.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
  expect((await inspect()).nativeId).toBe(chat.nativeId);
  expect((await inspect()).turns?.at(-1)?.messengerOutput).toBe(true);
  expect(
    (await inspect()).tools.filter(
      ({ details }) =>
        (details as { type?: string }).type === "functionCallOutput",
    ),
  ).toHaveLength(1);
  expect(await app.prompts()).toHaveLength(1);
});

test("Default route probe: tool result joins admitted managed turn while human input waits", async () => {
  await app.configure({ codex: { managedMessengerTrust: "trusted" } });
  await installManagedTestCodex();
  const { chat, draft, composer, inspect } = await setupChat();
  await app.send(chat.id, "Invented held turn [approve]");
  await expect.poll(async () => (await inspect()).status).toBe("waiting");
  await app.send(chat.id, "Independent queued human message");
  await expect(sendResult(chat)).resolves.toMatchObject({
    status: "accepted",
    nativeTurnId: "turn-1",
  });
  const state = await inspect();
  expect(state.status).toBe("waiting");
  expect(state.turns).toHaveLength(1);
  expect(state.turns?.[0]?.messengerOutput).toBe(true);
  expect(state.queuedMessages?.map(({ text }) => text)).toEqual([
    "Independent queued human message",
  ]);
  expect(
    state.tools.filter(
      ({ details }) =>
        (details as { type?: string }).type === "functionCallOutput",
    ),
  ).toHaveLength(1);
  expect(await app.prompts()).toHaveLength(2);
  await expect(composer()).toHaveValue(draft);
});

test("Default route probe: unready Review retains the frozen feedback until explicit retry", async () => {
  const { workspace, chat, draft, composer, inspect } = await setupChat();
  await app.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    app.folders[0],
  );
  const review = await app.cli<ReviewSummary & { paneId: string }>(
    "review",
    "open-document",
    "--workspace",
    workspace,
    "--path",
    app.file,
    "--conversation",
    chat.id,
  );
  const submission = async () =>
    (await app.cli<ReviewSummary>("review", "inspect", "--id", review.id))
      .rounds[0].submission;
  await app.page.evaluate((request) => window.cod.invoke(request), {
    op: "review.comment-add",
    id: review.id,
    roundId: review.currentRoundId,
    expectedVersion: review.version,
    body: "Invented feedback before setup",
    range: { startLine: 1, endLine: 1 },
  });
  await app
    .pane(review.paneId)
    .getByRole("button", { name: "Send feedback", exact: true })
    .click();
  await expect
    .poll(async () => (await inspect()).error)
    .toContain("Feedback remains queued:");
  const queued = await submission();
  expect(queued?.delivery.status).toBe("queued");
  expect(await app.prompts()).toHaveLength(0);
  await installManagedTestCodex();
  await app.stop();
  await app.configure({ codex: { managedMessengerTrust: "trusted" } });
  await app.start();
  expect((await submission())?.id).toBe(queued?.id);
  expect(await app.prompts()).toHaveLength(0);
  await app.cli("review", "show", "--id", review.id);
  await app
    .pane(review.paneId)
    .getByRole("button", { name: "Deliver queued feedback", exact: true })
    .click();
  await expect
    .poll(async () => (await submission())?.delivery.status)
    .toBe("acknowledged");
  expect((await submission())?.id).toBe(queued?.id);
  expect((await inspect()).turns?.at(-1)?.messengerOutput).toBe(true);
  expect(await app.prompts()).toHaveLength(1);
  await app.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
});

test("Default route probe: unready registered response persists and retries once from chat", async () => {
  const { workspace, chat, draft, pane, composer, inspect } = await setupChat();
  const file = path.join(app.folders[0], "invented-default-route-form.html");
  await writeFile(
    file,
    "<h1>Invented form</h1><button onclick=\"codPage.submit({comment: 'Invented response before setup'})\">Send comments</button>",
  );
  const opened = await app.cli<{ id: string }>(
    "page",
    "open",
    "--workspace",
    workspace,
    "--conversation",
    chat.id,
    "--path",
    file,
  );
  const pageState = () =>
    app.cli<{
      url: string;
      agentPage: {
        submission?: {
          id: string;
          status: string;
          payload: { comment: string };
        };
      };
    }>("browser", "inspect", "--id", opened.id);
  const { url } = await pageState();
  const page = () =>
    app
      .app!.context()
      .pages()
      .find((item) => item.url() === url);
  await expect.poll(() => !!page()).toBe(true);
  await page()!.getByRole("button", { name: "Send comments" }).click();
  await expect
    .poll(async () => (await inspect()).error)
    .toContain("Message remains queued:");
  const queued = (await pageState()).agentPage.submission;
  expect(queued?.status).toBe("queued");
  expect(queued?.payload).toEqual({
    comment: "Invented response before setup",
  });
  expect(await app.prompts()).toHaveLength(0);
  await installManagedTestCodex();
  await app.stop();
  await app.configure({ codex: { managedMessengerTrust: "trusted" } });
  await app.start();
  expect((await pageState()).agentPage.submission).toEqual(queued);
  expect(await app.prompts()).toHaveLength(0);
  await app.cli("conversation", "show", "--id", chat.id);
  await expect(composer()).toHaveValue(draft);
  await pane().getByRole("button", { name: "Continue queue" }).click();
  await expect
    .poll(async () => (await pageState()).agentPage.submission)
    .toEqual({
      id: queued?.id,
      status: "completed",
      payload: queued?.payload,
    });
  expect(JSON.stringify((await app.prompts())[0]?.message)).toContain(
    "Invented response before setup",
  );
  expect(await app.prompts()).toHaveLength(1);
  expect((await inspect()).turns?.at(-1)?.messengerOutput).toBe(true);
  await expect(composer()).toHaveValue(draft);
});
