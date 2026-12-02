import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  access,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import type { AppState } from "../../src/types";
import { modifier, WorkspaceApp } from "./helpers/workspace-app";
import { ChatApp } from "./helpers/chat-fixture/harness";

const execute = promisify(execFile);

const pixel =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLttAAAAABJRU5ErkJggg==";
const firstPrompt = "Name the invented image";
const imageReply = "The invented pixel is green.";
const followUp = "What did the previous prompt contain?";
const followUpReply = "The previous prompt included an image.";

type AgentFixture = {
  trigger: string;
  children: Array<{
    description: string;
    prompt: string;
    run_in_background: boolean;
    release: Promise<void>;
  }>;
};

type BackgroundFixture = {
  trigger: string;
  tools: Array<{
    name: "Bash" | "Monitor";
    input: {
      command: string;
      description: string;
      run_in_background?: boolean;
      timeout?: number;
      timeout_ms?: number;
    };
  }>;
};

async function loopbackModel(
  expectedAuthorization?: string,
  fixtureTools: ReadonlyMap<string, string> = new Map(),
  fixtureAgents?: AgentFixture,
  fixtureBackground?: BackgroundFixture,
  fixtureMessenger?: ReadonlyMap<string, string>,
) {
  let requests = 0;
  const turns: Array<{ text: string; model: string; effort?: string }> = [];
  const offeredTools = new Set<string>();
  const messengerAnswers: string[] = [];
  let imageSent = false;
  let previousImageSent = false;
  let agentsOffered = false;
  let backgroundOffered = false;
  const server = createServer(async (request, response) => {
    const reply = (body: unknown, status = 200) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (route.endsWith("/count_tokens")) return reply({ input_tokens: 30 });
    if (route.endsWith("/models")) return reply({ data: [], has_more: false });
    if (request.method !== "POST" || route !== "/v1/messages")
      return reply({}, 404);
    if (
      expectedAuthorization &&
      request.headers.authorization !== expectedAuthorization
    )
      return reply({}, 401);
    if (++requests > 12) return reply({}, 429);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const users = body.messages.filter(
      (item: { role: string }) => item.role === "user",
    );
    type Block = { type: string; text?: string };
    const blocks = (message: { content: string | Block[] }) =>
      Array.isArray(message.content)
        ? message.content
        : [{ type: "text", text: message.content }];
    const content = blocks(users.at(-1));
    const text = content.map((block) => block.text ?? "").join("");
    turns.push({ text, model: body.model, effort: body.output_config?.effort });
    const earlierImage = users
      .slice(0, -1)
      .some((message: Parameters<typeof blocks>[0]) =>
        blocks(message).some((block) => block.type === "image"),
      );
    const answer = text.includes(followUp) ? followUpReply : imageReply;
    if (
      text.includes(firstPrompt) &&
      content.some((block) => block.type === "image")
    )
      imageSent = true;
    if (text.includes(followUp) && earlierImage) previousImageSent = true;
    const usage = { input_tokens: 30, output_tokens: 8 };
    const message = {
      id: "msg_" + randomUUID().replaceAll("-", ""),
      type: "message",
      role: "assistant",
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    };
    const fixturePrompt = users
      .flatMap((item: Parameters<typeof blocks>[0]) => blocks(item))
      .map((block: Block) => block.text ?? "")
      .filter((value: string) => fixtureTools.has(value))
      .at(-1);
    const toolFile =
      fixturePrompt && !offeredTools.has(fixturePrompt)
        ? fixtureTools.get(fixturePrompt)
        : undefined;
    if (toolFile) offeredTools.add(fixturePrompt);
    const tool = toolFile
      ? {
          type: "tool_use",
          id: "toolu_" + randomUUID().replaceAll("-", ""),
          name: "Bash",
          input: {
            command: `printf invented > ${toolFile}`,
            description: "Write an invented fixture marker",
          },
        }
      : undefined;
    const child = fixtureAgents?.children.find(({ prompt }) =>
      text.includes(prompt),
    );
    if (child) await child.release;
    const agentTools =
      !agentsOffered && fixtureAgents && text.includes(fixtureAgents.trigger)
        ? fixtureAgents.children.map(({ release: _release, ...input }) => ({
            type: "tool_use",
            id: "toolu_" + randomUUID().replaceAll("-", ""),
            name: "Agent",
            input: { ...input, subagent_type: "general-purpose" },
          }))
        : [];
    if (agentTools.length) agentsOffered = true;
    const backgroundTools =
      !backgroundOffered &&
      fixtureBackground &&
      text.includes(fixtureBackground.trigger)
        ? fixtureBackground.tools.map(({ name, input }) => ({
            type: "tool_use",
            id: "toolu_" + randomUUID().replaceAll("-", ""),
            name,
            input,
          }))
        : [];
    if (backgroundTools.length) backgroundOffered = true;
    const messengerPrompt =
      fixtureMessenger &&
      [...fixtureMessenger.keys()].find(
        (trigger) => text.includes(trigger) && !offeredTools.has(trigger),
      );
    const messenger = messengerPrompt && {
      type: "tool_use",
      id: "toolu_" + randomUUID().replaceAll("-", ""),
      name: "mcp__cod_messenger__send_message",
      input: {
        text: "An explicit provider message",
        question: {
          kind: "text",
          prompt: fixtureMessenger.get(messengerPrompt),
        },
      },
    };
    if (messengerPrompt) offeredTools.add(messengerPrompt);
    if (fixtureMessenger) messengerAnswers.push(JSON.stringify(body.messages));
    const output = [
      ...(tool ? [tool] : []),
      ...agentTools,
      ...backgroundTools,
      ...(messenger ? [messenger] : []),
    ];
    const stopReason = output.length ? "tool_use" : "end_turn";
    const contentBlocks = output.length
      ? output
      : [{ type: "text", text: answer }];
    if (!body.stream)
      return reply({
        ...message,
        content: contentBlocks,
        stop_reason: stopReason,
      });
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, value: object = {}) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`,
      );
    send("message_start", { message });
    for (const [index, block] of contentBlocks.entries()) {
      send("content_block_start", {
        index,
        content_block:
          "input" in block ? { ...block, input: {} } : { ...block, text: "" },
      });
      send("content_block_delta", {
        index,
        delta:
          "input" in block
            ? {
                type: "input_json_delta",
                partial_json: JSON.stringify(block.input),
              }
            : { type: "text_delta", text: block.text },
      });
      send("content_block_stop", { index });
    }
    send("message_delta", {
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage,
    });
    send("message_stop");
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("No loopback endpoint");
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    turns,
    messengerAnswers,
    get requests() {
      return requests;
    },
    get imageSent() {
      return imageSent;
    },
    get previousImageSent() {
      return previousImageSent;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("Claude native messenger keeps a pending question across a full process restart", async () => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  const app = new WorkspaceApp();
  const model = await loopbackModel(
    undefined,
    undefined,
    undefined,
    undefined,
    new Map([
      ["Invented live chat question", "What did you choose?"],
      ["Invented restart chat question", "What should happen after restart?"],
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
      COD_TEST_MESSENGER: "1",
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
    await send("Run the default fixture");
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

    await send("Run the bypass fixture");
    await ready();
    await usesMarker("fixture-bypass");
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
    const firstWorkspace = await newWorkspace("Invented first Claude send");
    expect(await chatIn(firstWorkspace)).toBeUndefined();
    expect(model.requests).toBe(beforeRestart);
    await app.page.screenshot({
      path: info.outputPath("claude-permission-new-chat.png"),
    });
    await send("Run the new chat fixture");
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
    await send("Run the restored default fixture");
    await expect(button("Deny")).toBeVisible();
    await button("Deny").click();
    await ready(firstWorkspace);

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
    const beforePolicy = model.requests;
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
  } finally {
    try {
      await app.cleanup();
    } finally {
      await model.close();
    }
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
      await expect(
        app.page.getByText(
          "Claude Code will read this when its current tools finish or its next response starts",
        ),
      ).toBeVisible();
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
        await app.stop();
        await app.start();
        await expect(button("Check delivery")).toHaveCount(0);
        expect(
          (await current())?.messages.filter(({ role }) => role === "user"),
        ).toHaveLength(1);
        await expect(button("Continue queue")).toBeVisible();
        expect((await received()).map(({ text }) => text)).toEqual([
          first,
          followup,
        ]);
        await expect(composer()).toHaveValue(draft);
        await button("Cancel queued message").click();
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
        if (scenario === "combined") {
          await app.stop();
          await app.start();
          const reopened = (await current())!;
          expect(reopened.nativeId).toBe(chat.nativeId);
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
    await expect(button("Continue queue")).toBeVisible();
    expect(await received()).toEqual([first]);
    await button("Continue queue").click();
    await expect.poll(received).toEqual([first, queued]);
    await expect.poll(async () => (await current())?.status).toBe("ready");
    await expect(composer()).toHaveValue(draft);
    await expect(button("Continue queue")).toHaveCount(0);
    expect(await current()).toMatchObject({
      id: chat.id,
      nativeId: chat.nativeId,
    });

    await signal("background-approval");
    await expect(button("Deny")).toHaveCount(1);
    await expect(button("Stop")).toHaveCount(0);
    const blocked = "An invented follow-up held for approval";
    await send(blocked);
    await expect(
      app.page.getByText("Queued · Waiting for approval"),
    ).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("claude-follow-up-approval.png"),
    });
    expect(await received()).toEqual([first, queued]);
    await button("Deny").click();
    await expect(button("Deny")).toHaveCount(0);
    await expect.poll(received).toEqual([first, queued, blocked]);
    await expect.poll(async () => (await current())?.status).toBe("ready");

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
  const model = await loopbackModel();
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
      await expect(first.locator(".message-text")).toHaveText(firstPrompt);
      await expect(first.locator(".image-reference")).toHaveText("[Image 1]");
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

test("A new chat keeps a native provider choice beside a browser during a shell refresh", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses X11 native menu input");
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
    await composer().fill("An invented unsent draft");
    await app.app!.evaluate(({ Menu }) => {
      const popup = Menu.prototype.popup;
      Menu.prototype.popup = function (options) {
        if (this.items.some((item) => item.label === "Claude Code")) {
          Object.assign(globalThis, { providerMenuShown: false });
          this.once("menu-will-show", () => {
            Object.assign(globalThis, { providerMenuShown: true });
          });
          const item = this.items.find(
            (entry) => entry.label === "Claude Code",
          )!;
          const click = item.click;
          item.click = (...args: unknown[]) => {
            Object.assign(globalThis, { providerMenuSelected: true });
            click.apply(item, args);
          };
        }
        return popup.call(this, options);
      };
    });
    await provider().focus();
    await app.page.keyboard.press("Enter");
    await expect
      .poll(() =>
        app.app!.evaluate(
          () =>
            (globalThis as typeof globalThis & { providerMenuShown?: boolean })
              .providerMenuShown,
        ),
      )
      .toBe(true);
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
    await execute("xdotool", [
      "key",
      "--delay",
      "80",
      "--clearmodifiers",
      "Home",
      "Down",
      "Down",
      "Return",
    ]);
    await expect
      .poll(() =>
        app.app!.evaluate(
          () =>
            (
              globalThis as typeof globalThis & {
                providerMenuSelected?: boolean;
              }
            ).providerMenuSelected,
        ),
      )
      .toBe(true);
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
  const gateway = await loopbackModel("Bearer invented-profile-token");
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
    await send(second, "Invented first configured request", configuredModel);
    await app.cli("workspace", "focus", "--id", first);
    await expect(selector("Model")).toHaveText("Sonnet 5");
    await selector("Model").click();
    const opus = app.page
      .locator("dialog.context-menu[open]")
      .getByRole("button", { name: /^Opus \d+\.\d+$/ })
      .first();
    await opus.click();
    await expect(selector("Model")).toHaveText(/^Opus \d+\.\d+$/);
    await send(
      first,
      "Invented first explicit override request",
      /^claude-opus-/,
    );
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
  const app = new WorkspaceApp();
  const model = await loopbackModel("Bearer invented-option-token");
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
    await selector("Model").focus();
    await app.page.keyboard.press("Enter");
    const modelMenu = app.page.locator("dialog.context-menu[open]");
    await expect(selector(sonnetLabel)).toBeVisible();
    await expect(modelMenu.getByText(/^Fable \d+\.\d+$/)).toBeVisible();
    await expect(selector("Use provider default")).toBeVisible();
    await expect(modelMenu).not.toContainText(
      /claude-(opus|sonnet|haiku|fable)-/i,
    );
    await app.page.screenshot({
      path: info.outputPath("claude-model-choice.png"),
    });
    await app.page.keyboard.press("Escape");
    await expect(selector("Model")).toBeFocused();
    await choose("Model", sonnetLabel);
    await expect(selector("Model")).toHaveText(sonnetLabel);
    await selector("Reasoning effort").click();
    await expect(selector("Low")).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("claude-effort-choice.png"),
    });
    await selector("Low").click();
    await expect(selector("Reasoning effort")).toBeFocused();
    await expect(selector("Reasoning effort")).toContainText("Low");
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
    !(
      (process.platform === "darwin" &&
        process.env.COD_VERIFY_MACOS_KEYCHAIN === "1") ||
      (linux && process.env.COD_VERIFY_LINUX_KEYRING === "1")
    ),
    "Needs a disposable system keyring and a Playwright loader without its mock keyring switches",
  );
  test.setTimeout(90_000);
  const app = new WorkspaceApp();
  const token = "invented-cod-bearer";
  const model = await loopbackModel("Bearer " + token);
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
    await composer().fill("An invented authentication test");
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
      const recoveryDraft = "Continue from the invented saved draft";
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
      await expect.poll(() => model.requests).toBe(callsBeforeRetry + 1);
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

test("Claude composer shows foreground and background subagent activity exactly once", async ({}, info) => {
  test.skip(process.platform !== "linux", "Uses isolated native Claude");
  test.setTimeout(90_000);
  const app = new WorkspaceApp();
  const hold = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  };
  const foreground = hold();
  const background = hold();
  const trigger = "Start the invented parallel agents";
  const model = await loopbackModel("Bearer invented-agent-token", new Map(), {
    trigger,
    children: [
      {
        description: "Invented foreground",
        prompt: "Return FOREGROUND-RESULT",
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
  });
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
