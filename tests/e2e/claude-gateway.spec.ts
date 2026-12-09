import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import path from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import type { AppState } from "../../src/types";
import type { ProviderOptions } from "../../src/providers/types";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { modifier } from "./helpers/workspace-app";

const modelA = "claude-sonnet-5-3";
const modelB = "claude-fable-5-2";
const draft = "Keep and send this invented gateway draft.";
const final = "Invented gateway verified.";
const resumedDraft = "Please send the next invented message after reopen.";
const resumedFinal = "Invented resumed gateway verified.";
const rotatedDraft = "Keep this invented reply after credential rotation.";
const rotatedFinal = "Invented rotated gateway verified.";
const recovery =
  "Choose an available Claude Code gateway model before sending this draft.";

async function gateway({ model = modelB, discoveryDelay = 450 } = {}) {
  const catalogs: string[] = [];
  const turns: Array<{
    account: string;
    route: string;
    model: string;
    effort?: string;
    input: "draft" | "tool-result" | "resumed" | "rotated" | "other";
  }> = [];
  const server = createServer(async (request, response) => {
    const route = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    const token = request.headers.authorization;
    const account =
      token === "Bearer invented-route-a"
        ? "A"
        : token === "Bearer invented-route-b"
          ? "B"
          : "unknown";
    const json = (body: object, code = 200) =>
      response
        .writeHead(code, { "content-type": "application/json" })
        .end(JSON.stringify(body));
    if (request.method === "HEAD") return response.writeHead(200).end();
    if (account === "unknown")
      return json({ error: { type: "authentication_error" } }, 401);
    if (route === "/gateway/v1/models" && request.method === "GET") {
      catalogs.push(account);
      await delay(discoveryDelay);
      const id = account === "A" ? modelA : model;
      return json({
        data: [
          {
            id,
            type: "model",
            display_name: account === "A" ? "Sonnet 5.3" : "Fable 5.2",
            created_at: "2026-01-01T00:00:00Z",
          },
        ],
        first_id: id,
        last_id: id,
        has_more: false,
      });
    }
    if (route.endsWith("/count_tokens")) return json({ input_tokens: 30 });
    if (route !== "/gateway/v1/messages" || request.method !== "POST")
      return json({}, 404);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    type Block = { type: string; text?: string; tool_use_id?: string };
    const input: Block[] = (
      body.messages as { role: string; content: string | Block[] }[]
    )
      .filter(({ role }) => role === "user")
      .flatMap(({ content }) =>
        Array.isArray(content) ? content : [{ type: "text", text: content }],
      );
    const resumed = input.some(
      ({ type, text }) => type === "text" && text?.includes(resumedDraft),
    );
    const rotated = input.some(
      ({ type, text }) => type === "text" && text?.includes(rotatedDraft),
    );
    const toolId = rotated
      ? "toolu_invented_rotated_final"
      : resumed
        ? "toolu_invented_resumed_final"
        : "toolu_invented_gateway_final";
    const toolResult = input.some(
      ({ type, tool_use_id }) =>
        type === "tool_result" && tool_use_id === toolId,
    );
    const sendFinal =
      !toolResult &&
      input.some(
        ({ type, text }) =>
          type === "text" &&
          text?.includes(
            rotated ? rotatedDraft : resumed ? resumedDraft : draft,
          ),
      );
    turns.push({
      account,
      route,
      model: body.model,
      effort: body.output_config?.effort,
      input: toolResult
        ? "tool-result"
        : sendFinal
          ? rotated
            ? "rotated"
            : resumed
              ? "resumed"
              : "draft"
          : "other",
    });
    if (turns.length > 6) return json({}, 400);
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
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, value: object = {}) =>
      response.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`,
      );
    send("message_start", { message });
    send("content_block_start", {
      index: 0,
      content_block: sendFinal
        ? {
            type: "tool_use",
            id: toolId,
            name: "mcp__cod_messenger__send_message",
            input: {},
          }
        : { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: sendFinal
        ? {
            type: "input_json_delta",
            partial_json: JSON.stringify({
              text: rotated ? rotatedFinal : resumed ? resumedFinal : final,
              final: true,
            }),
          }
        : { type: "text_delta", text: "Invented tool continuation finished." },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: {
        stop_reason: sendFinal ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage,
    });
    send("message_stop");
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Gateway fixture unavailable");
  return {
    endpoint: `http://127.0.0.1:${address.port}/gateway`,
    catalogs,
    turns,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("A saved Claude gateway discovers only current bearer models and sends the exact selection", async ({}, info) => {
  test.skip(
    process.platform !== "darwin" &&
      !(
        process.platform === "linux" &&
        process.env.COD_VERIFY_LINUX_KEYRING === "1"
      ),
    "Needs Cod's protected Claude credential store",
  );
  test.setTimeout(75_000);
  const app = new ChatApp();
  const route = await gateway();
  try {
    await app.prepare();
    const executable = path.resolve(
      "node_modules",
      "@anthropic-ai",
      `claude-agent-sdk-${process.platform}-${process.arch}`,
      "claude",
    );
    for (const name of [
      "COD_CLAUDE_ARGS",
      "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ])
      delete app.environment[name];
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: executable,
      CLAUDE_CONFIG_DIR: path.join(app.temporary, "invented-claude-profile"),
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    const cwd = app.folders[0];
    const hook = path.join(app.temporary, "unexpected-startup-hook");
    await mkdir(path.join(cwd, ".claude"), { recursive: true });
    await writeFile(
      path.join(cwd, ".claude", "settings.json"),
      JSON.stringify({
        hooks: {
          SessionStart: [
            {
              hooks: [{ type: "command", command: `/usr/bin/touch '${hook}'` }],
            },
          ],
        },
      }),
    );
    await app.start();
    const workspace = await app.create("Invented gateway workspace");
    await app.cli("workspace", "add-folder", "--id", workspace, "--path", cwd);
    const save = async (token: string) => {
      const status = await app.page.evaluate(
        ({ endpoint, token }) =>
          window.cod.claudeApiSettings({ action: "save", endpoint, token }),
        { endpoint: route.endpoint, token },
      );
      expect(status.kind).toBe("saved");
    };
    await save("invented-route-a");
    await app.command("New chat");
    const input = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const model = app.page.getByRole("button", { name: "Model", exact: true });
    const effort = app.page.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    const menu = app.page.getByRole("dialog", { name: "Actions", exact: true });
    const pick = async (control: Locator, label: string) => {
      await control.press("Enter");
      await menu.getByRole("button", { name: label, exact: true }).click();
    };
    await app.page.evaluate(() => {
      const capture = globalThis as typeof globalThis & {
        claudePlaceholderSeen?: boolean;
      };
      const observe = new MutationObserver(() => {
        capture.claudePlaceholderSeen ||= [
          ...document.querySelectorAll<HTMLButtonElement>(
            "button[data-focus-key*=':claude:']",
          ),
        ].some(
          ({ textContent }) =>
            textContent === "Model" || textContent === "Effort",
        );
      });
      observe.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    await pick(
      app.page.getByRole("button", { name: "Provider", exact: true }),
      "Claude Code",
    );
    await expect(input).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    await input.fill(draft);
    await expect.poll(() => route.catalogs.includes("A")).toBe(true);
    await pick(model, "Sonnet 5.3");
    await expect(model).toHaveText("Sonnet 5.3");
    expect(
      await app.page.evaluate(
        () =>
          (
            globalThis as typeof globalThis & {
              claudePlaceholderSeen?: boolean;
            }
          ).claudePlaceholderSeen ?? false,
      ),
    ).toBe(false);
    expect(route.turns).toEqual([]);
    await save("invented-route-b");
    await expect.poll(() => route.catalogs.includes("B")).toBe(true);
    const configured = () => app.cli<AppState>("state");
    await input.press(`${modifier}+Enter`);
    await expect(app.page.getByText(recovery, { exact: true })).toBeVisible();
    await expect(input).toHaveValue(draft);
    expect((await configured()).conversations).toEqual([]);
    expect(route.turns).toEqual([]);
    await app.page.screenshot({
      path: info.outputPath("gateway-choice-after-rotation.png"),
    });
    await model.press("Enter");
    await expect(
      menu.getByRole("button", { name: "Sonnet 5.3", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("button", { name: "Fable 5.2", exact: true }),
    ).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("gateway-fable-choice.png"),
    });
    await menu.getByRole("button", { name: "Fable 5.2", exact: true }).click();
    await expect(model).toHaveText("Fable 5.2");
    await pick(effort, "High");
    await expect(effort).toHaveText("High");
    expect(route.turns).toEqual([]);
    const sourcePaneId = (await app.workspace(workspace)).activePaneId;
    await app.page.evaluate((sourcePaneId) => {
      const capture = globalThis as typeof globalThis & {
        gatewayFirstPaint?: { pane: string; model?: string; effort?: string };
      };
      window.cod.onState((state) => {
        if (capture.gatewayFirstPaint) return;
        const workspace = state.workspaces.find(
          ({ id }) => id === state.activeWorkspaceId,
        );
        const pane = workspace?.activePaneId;
        if (
          !pane ||
          pane === sourcePaneId ||
          workspace?.chatDrafts?.[pane]?.provider !== "claude"
        )
          return;
        const seed = state.localDraftOptionsSeed;
        capture.gatewayFirstPaint = {
          pane,
          model: seed?.paneId === pane ? seed.options.current.model : undefined,
          effort:
            seed?.paneId === pane ? seed.options.current.reasoning : undefined,
        };
      });
    }, sourcePaneId);
    await input.press(`${modifier}+t`);
    await expect
      .poll(async () => (await app.workspace(workspace)).activePaneId)
      .not.toBe(sourcePaneId);
    const similar = (await app.workspace(workspace)).activePaneId;
    const firstClaudeFrame = () =>
      app.page.evaluate(
        () =>
          (globalThis as typeof globalThis & { gatewayFirstPaint?: unknown })
            .gatewayFirstPaint,
      );
    await expect
      .poll(firstClaudeFrame)
      .toEqual({ pane: similar, model: modelB, effort: "high" });
    await expect(model).toHaveText("Fable 5.2");
    await expect(effort).toHaveText("High");
    await model.press("Enter");
    await expect(
      menu.getByRole("button", { name: "Fable 5.2", exact: true }),
    ).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("gateway-warm-same-kind.png"),
    });
    await app.page.keyboard.press("Escape");
    await app.cli(
      "pane",
      "focus",
      "--workspace",
      workspace,
      "--id",
      sourcePaneId,
    );
    await expect(input).toHaveValue(draft);
    expect(route.turns).toEqual([]);
    await input.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns)
      .toEqual([
        {
          account: "B",
          route: "/gateway/v1/messages",
          model: modelB,
          effort: "high",
          input: "draft",
        },
        {
          account: "B",
          route: "/gateway/v1/messages",
          model: modelB,
          effort: "high",
          input: "tool-result",
        },
      ]);
    await expect(input).toHaveValue("");
    await expect
      .poll(async () => (await configured()).conversations[0]?.status)
      .toBe("ready");
    await expect(app.page.getByText(final, { exact: true })).toHaveCount(1);
    expect(route.turns).toHaveLength(2);
    const settled = (await configured()).conversations[0];
    expect(settled.turns).toHaveLength(1);
    expect(
      settled.messages.filter(
        ({ role, text }) => role === "user" && text === draft,
      ),
    ).toHaveLength(1);
    expect(
      await import("node:fs/promises").then((fs) =>
        fs.access(hook).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false);
    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", settled.id);
    const reopened = await app.cli<ProviderOptions>(
      "conversation",
      "options",
      "--id",
      settled.id,
    );
    expect((await app.inspect(settled.id)).nativeId).toBe(settled.nativeId);
    expect(route.turns).toHaveLength(2);
    await writeFile(
      info.outputPath("gateway-reopen-checkpoint.json"),
      JSON.stringify(
        {
          persistedBeforeReopen: settled.claudeSelection,
          persistedAfterReopen: (await configured()).conversations[0]
            ?.claudeSelection,
          catalogs: route.catalogs,
          current: reopened.current,
          pending: reopened.pending,
          warning: reopened.warning,
          available: reopened.models.some(({ value }) => value === modelB),
        },
        null,
        2,
      ),
    );
    expect(reopened.current).toMatchObject({
      model: modelB,
      reasoning: "high",
    });
    expect(reopened.models.some(({ value }) => value === modelB)).toBe(true);
    const reopenedInput = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await reopenedInput.fill(resumedDraft);
    await reopenedInput.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns.find(({ input }) => input === "resumed"))
      .toBeTruthy();
    const resumed = route.turns.find(({ input }) => input === "resumed");
    const report = {
      sameRecordedSession: true,
      passivePostsOnReopen: 0,
      available: reopened.models.some(({ value }) => value === modelB),
      current: reopened.current,
      resumed,
    };
    await writeFile(
      info.outputPath("gateway-resumed-metadata.json"),
      JSON.stringify(report, null, 2),
    );
    expect(resumed).toMatchObject({
      account: "B",
      model: modelB,
      effort: "high",
    });
    await expect(app.page.getByText(resumedFinal, { exact: true })).toHaveCount(
      1,
    );
    await expect
      .poll(async () => (await configured()).conversations[0]?.status)
      .toBe("ready");
    expect(route.turns).toHaveLength(4);
    await save("invented-route-a");
    await reopenedInput.fill(rotatedDraft);
    await reopenedInput.press(`${modifier}+Enter`);
    await expect(app.page.getByText(recovery, { exact: true })).toBeVisible();
    await expect(reopenedInput).toHaveValue(rotatedDraft);
    await expect(app.page.getByText(final, { exact: true })).toHaveCount(1);
    await expect(app.page.getByText(resumedFinal, { exact: true })).toHaveCount(
      1,
    );
    expect((await app.inspect(settled.id)).nativeId).toBe(settled.nativeId);
    expect(route.turns).toHaveLength(4);
    await app.page.screenshot({
      path: info.outputPath("gateway-resumed-choice-after-rotation.png"),
    });
    const reopenedModel = app.page.getByRole("button", {
      name: "Model",
      exact: true,
    });
    const recoveryMenu = app.page.getByRole("dialog", {
      name: "Actions",
      exact: true,
    });
    await expect(reopenedModel).not.toHaveText("Fable 5.2");
    await reopenedModel.press("Enter");
    await expect(
      recoveryMenu.getByRole("button", { name: "Fable 5.2", exact: true }),
    ).toHaveCount(0);
    const useDefault = recoveryMenu.getByRole("button", { name: /^Default/ });
    await expect(useDefault).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("gateway-resumed-recovery-menu.png"),
    });
    await useDefault.click();
    await expect(app.page.getByText(recovery, { exact: true })).toHaveCount(0);
    await expect(reopenedInput).toHaveValue(rotatedDraft);
    expect(route.turns).toHaveLength(4);
    await reopenedInput.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns.find(({ input }) => input === "rotated"))
      .toMatchObject({
        account: "A",
        model: "claude-opus-5-5",
        effort: "medium",
      });
    await expect(app.page.getByText(rotatedFinal, { exact: true })).toHaveCount(
      1,
    );
    await expect
      .poll(async () => (await configured()).conversations[0]?.status)
      .toBe("ready");
    expect(route.turns).toHaveLength(6);
    expect((await app.inspect(settled.id)).nativeId).toBe(settled.nativeId);
    await expect(reopenedInput).toHaveValue("");
  } finally {
    try {
      await app.cleanup();
    } finally {
      await route.close();
    }
  }
});

test("A native Claude discovery setting refreshes an open composer and sends the exact gateway model", async ({}, info) => {
  const app = new ChatApp();
  const nativeModel = "invented/anthropic.claude-fable-5-2";
  const route = await gateway({ model: nativeModel, discoveryDelay: 2200 });
  try {
    await app.prepare();
    const profile = path.join(app.temporary, "invented-native-gateway-profile");
    const marker = path.join(app.temporary, "unexpected-native-discovery-hook");
    await mkdir(profile, { mode: 0o700 });
    const discovery = async (value: string, extra = {}) =>
      writeFile(
        path.join(profile, "settings.json"),
        JSON.stringify({
          env: {
            CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: value,
            ...extra,
          },
          hooks: {
            SessionStart: [
              {
                hooks: [
                  { type: "command", command: `/usr/bin/touch '${marker}'` },
                ],
              },
            ],
          },
        }),
        { mode: 0o600 },
      );
    await discovery("0");
    delete app.environment.COD_CLAUDE_ARGS;
    delete app.environment.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
    delete app.environment.ANTHROPIC_API_KEY;
    delete app.environment.CLAUDE_CODE_OAUTH_TOKEN;
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: path.resolve(
        "node_modules",
        "@anthropic-ai",
        `claude-agent-sdk-${process.platform}-${process.arch}`,
        "claude",
      ),
      CLAUDE_CONFIG_DIR: profile,
      ANTHROPIC_BASE_URL: route.endpoint,
      ANTHROPIC_AUTH_TOKEN: "invented-route-b",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    const cwd = app.folders[0];
    await app.start();
    const workspace = await app.create("Invented native gateway workspace");
    await app.cli("workspace", "add-folder", "--id", workspace, "--path", cwd);
    await app.command("New chat");
    const active = await app.workspace(workspace);
    const pane = app.pane(active.activePaneId);
    const menu = app.page.getByRole("dialog", { name: "Actions", exact: true });
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    const model = pane.getByRole("button", { name: "Model", exact: true });
    const effort = pane.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    await expect(input).toBeFocused();
    const provider = pane.getByRole("button", {
      name: "Provider",
      exact: true,
    });
    await expect(provider).toBeEnabled();
    await provider.press("Enter");
    await menu
      .getByRole("button", { name: "Claude Code", exact: true })
      .click();
    await expect(input).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    await input.fill(draft);
    await model.press("Enter");
    await expect(
      menu.getByRole("button", { name: "Fable 5.1", exact: true }),
    ).toBeVisible();
    await expect(
      menu.getByRole("button", { name: /^Fable 5\.2(?: \(|$)/ }),
    ).toHaveCount(0);
    expect(route.catalogs).toEqual([]);
    expect(route.turns).toEqual([]);
    await app.page.keyboard.press("Escape");
    await discovery("1", { CLAUDE_CODE_USE_BEDROCK: "1" });
    await model.press("Enter");
    await expect(
      menu.getByRole("button", { name: "Fable 5.1", exact: true }),
    ).toBeVisible();
    await expect(
      menu.getByRole("button", { name: /^Fable 5\.2(?: \(|$)/ }),
    ).toHaveCount(0);
    expect(route.catalogs).toEqual([]);
    expect(route.turns).toEqual([]);
    await app.page.keyboard.press("Escape");
    await discovery("1");
    await model.press("Enter");
    await expect(
      menu.getByRole("button", { name: /^Fable 5\.2(?: \(|$)/ }),
    ).toBeVisible();
    await expect(input).toHaveValue(draft);
    await app.page.screenshot({
      path: info.outputPath("native-gateway-refreshed-picker.png"),
    });
    await menu.getByRole("button", { name: /^Fable 5\.2(?: \(|$)/ }).click();
    await expect(model).toHaveText(`Fable 5.2 (${nativeModel})`);
    await effort.press("Enter");
    await menu.getByRole("button", { name: "High", exact: true }).click();
    expect(route.catalogs.length).toBeGreaterThan(0);
    expect(route.turns).toEqual([]);
    expect(
      await import("node:fs/promises").then((fs) =>
        fs.access(marker).then(
          () => true,
          () => false,
        ),
      ),
    ).toBe(false);
    await input.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns.find(({ input }) => input === "draft"))
      .toMatchObject({
        account: "B",
        route: "/gateway/v1/messages",
        model: nativeModel,
        effort: "high",
      });
    await expect(app.page.getByText(final, { exact: true })).toHaveCount(1);
    expect(route.turns.filter(({ input }) => input === "draft")).toHaveLength(
      1,
    );
    const state = () => app.cli<AppState>("state");
    await expect
      .poll(async () => (await state()).conversations[0]?.status)
      .toBe("ready");
    const settled = (await state()).conversations[0];
    const before = route.turns.length;
    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", settled.id);
    const options = await app.cli<ProviderOptions>(
      "conversation",
      "options",
      "--id",
      settled.id,
    );
    expect(options.current).toMatchObject({
      model: nativeModel,
      reasoning: "high",
    });
    expect(route.turns).toHaveLength(before);
    const reopened = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await reopened.fill(resumedDraft);
    await reopened.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns.find(({ input }) => input === "resumed"))
      .toMatchObject({
        account: "B",
        route: "/gateway/v1/messages",
        model: nativeModel,
        effort: "high",
      });
    await expect(app.page.getByText(resumedFinal, { exact: true })).toHaveCount(
      1,
    );
    expect((await app.inspect(settled.id)).nativeId).toBe(settled.nativeId);
  } finally {
    try {
      await app.cleanup();
    } finally {
      await route.close();
    }
  }
});

test("A trusted Claude workspace preserves model-only defaults while offering the saved gateway catalog", async ({}, info) => {
  test.skip(
    process.platform !== "darwin" &&
      !(
        process.platform === "linux" &&
        process.env.COD_VERIFY_LINUX_KEYRING === "1"
      ),
    "Needs Cod's protected Claude credential store",
  );
  const app = new ChatApp();
  const route = await gateway();
  try {
    await app.prepare();
    const cwd = app.folders[0];
    const profile = path.join(
      app.temporary,
      "invented-trusted-gateway-profile",
    );
    const marker = path.join(profile, "ordinary-user-hook");
    await mkdir(profile, { mode: 0o700 });
    await writeFile(
      path.join(profile, ".claude.json"),
      JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }),
      { mode: 0o600 },
    );
    await writeFile(
      path.join(profile, "settings.json"),
      JSON.stringify({
        model: "opus",
        env: { CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1" },
        hooks: {
          SessionStart: [
            {
              hooks: [
                { type: "command", command: `/usr/bin/touch '${marker}'` },
              ],
            },
          ],
        },
      }),
      { mode: 0o600 },
    );
    delete app.environment.COD_CLAUDE_ARGS;
    delete app.environment.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
    delete app.environment.CLAUDE_CODE_OAUTH_TOKEN;
    Object.assign(app.environment, {
      COD_CLAUDE_EXECUTABLE: path.resolve(
        "node_modules",
        "@anthropic-ai",
        `claude-agent-sdk-${process.platform}-${process.arch}`,
        "claude",
      ),
      CLAUDE_CONFIG_DIR: profile,
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
      ANTHROPIC_AUTH_TOKEN: "invented-mismatched-launcher",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    await app.start();
    const workspace = await app.create("Invented trusted gateway workspace");
    await app.cli("workspace", "add-folder", "--id", workspace, "--path", cwd);
    expect(
      await app.page.evaluate(
        (endpoint) =>
          window.cod.claudeApiSettings({
            action: "save",
            endpoint,
            token: "invented-route-b",
          }),
        route.endpoint,
      ),
    ).toMatchObject({ kind: "saved" });
    await app.command("New chat");
    const active = await app.workspace(workspace);
    const pane = app.pane(active.activePaneId);
    const input = pane.getByRole("textbox", { name: "Message", exact: true });
    const model = pane.getByRole("button", { name: "Model", exact: true });
    const effort = pane.getByRole("button", {
      name: "Reasoning effort",
      exact: true,
    });
    const menu = app.page.getByRole("dialog", { name: "Actions", exact: true });
    const choose = async (control: Locator, choice: string) => {
      await control.press("Enter");
      await menu.getByRole("button", { name: choice, exact: true }).click();
    };
    await expect(input).toBeFocused();
    await choose(
      pane.getByRole("button", { name: "Provider", exact: true }),
      "Claude Code",
    );
    await expect(input).toHaveAttribute(
      "placeholder",
      "Message Claude Code...",
    );
    await input.fill(draft);
    await model.press("Enter");
    const fable = menu.getByRole("button", { name: "Fable 5.2", exact: true });
    await expect(fable).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("trusted-saved-gateway-picker.png"),
    });
    await app.page.keyboard.press("Escape");
    const local = path.join(cwd, ".claude", "settings.local.json");
    await mkdir(path.dirname(local), { recursive: true });
    const defaults = JSON.stringify({
      model: "claude-sonnet-5-5",
      effortLevel: "medium",
    });
    await writeFile(local, defaults);
    await model.press("Enter");
    await expect(fable).toBeVisible();
    await expect(model).toHaveText("Sonnet 5.5");
    await expect(effort).toHaveText("Medium");
    await app.page.screenshot({
      path: info.outputPath("trusted-project-default-gateway-picker.png"),
    });
    await fable.click();
    await expect(model).toHaveText("Fable 5.2");
    await choose(effort, "High");
    await expect(effort).toHaveText("High");
    const exists = (file: string) =>
      import("node:fs/promises").then((fs) =>
        fs.access(file).then(
          () => true,
          () => false,
        ),
      );
    expect(await exists(marker)).toBe(false);
    expect(route.catalogs.length).toBeGreaterThan(0);
    expect(route.turns).toEqual([]);
    await writeFile(
      local,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:2" } }),
    );
    await input.press(`${modifier}+Enter`);
    await expect(app.page.getByText(recovery, { exact: true })).toBeVisible();
    await expect(input).toHaveValue(draft);
    expect(route.turns).toEqual([]);
    expect(await exists(marker)).toBe(false);
    await writeFile(local, defaults);
    await input.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns.find(({ input }) => input === "draft"))
      .toMatchObject({
        account: "B",
        route: "/gateway/v1/messages",
        model: modelB,
        effort: "high",
      });
    await expect(app.page.getByText(final, { exact: true })).toHaveCount(1);
    expect(await exists(marker)).toBe(true);
    expect(route.turns.filter(({ input }) => input === "draft")).toHaveLength(
      1,
    );
    await expect
      .poll(
        async () => (await app.cli<AppState>("state")).conversations[0]?.status,
      )
      .toBe("ready");
    await app.command("New chat");
    const next = app.pane((await app.workspace(workspace)).activePaneId);
    const nextInput = next.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await expect(nextInput).toBeFocused();
    await choose(
      next.getByRole("button", { name: "Provider", exact: true }),
      "Claude Code",
    );
    const nextModel = next.getByRole("button", { name: "Model", exact: true });
    await expect(nextModel).toHaveText("Sonnet 5.5");
    await nextInput.fill(draft);
    await nextInput.press(`${modifier}+Enter`);
    await expect
      .poll(() => route.turns.filter(({ input }) => input === "draft").at(1))
      .toMatchObject({
        account: "B",
        route: "/gateway/v1/messages",
        model: "claude-sonnet-5-5",
        effort: "medium",
      });
  } finally {
    try {
      await app.cleanup();
    } finally {
      await route.close();
    }
  }
});
