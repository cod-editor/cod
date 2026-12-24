// Invented native-protocol subprocess; opt-in actions use the actual packaged Cod CLI.
import { inspectionResponse, moveConversation } from "./actions.mjs";
import { messengerCall, messengerStop } from "./messenger.mjs";
import { createInterface } from "node:readline";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  watch,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

function runExactDetachedStop(session, turnId, activeFlag, environment = {}) {
  const runner = path.join(
    process.env.CODEX_HOME,
    "cod-integration/status-hook.mjs",
  );
  return JSON.parse(
    execFileSync(process.execPath, [runner, "codex", "messenger-stop-v1"], {
      encoding: "utf8",
      env: { ...process.env, ...environment },
      input: JSON.stringify({
        hook_event_name: "Stop",
        session_id: session,
        turn_id: turnId,
        stop_hook_active: activeFlag,
      }),
    }),
  );
}

const [provider, recording] = process.argv.slice(2);
if (!["codex", "kimi"].includes(provider) || !recording)
  throw new Error("Expected provider and isolated recording path");
let nativeId;
let queueWatcher;
let lastQueueId;
let active;
let sequence = 0;
let history = [];
let selectedModel = "fixture-model";
let managedMessengerTrustSnapshot;
let reviewedHookHash;
let draftConfigReads = 0;
const kimiConfigOptions = () => [
  {
    id: "model",
    type: "select",
    currentValue: selectedModel,
    options: [
      { value: "fixture-model", name: "Fixture model" },
      ...(configuration().multipleModels
        ? [{ value: "fixture-alternate", name: "Alternate fixture" }]
        : []),
    ],
  },
];
const historyDirectory = recording + ".sessions";
mkdirSync(historyDirectory, { recursive: true });
const portable = () => provider === "codex" && configuration().portableRollout;
const rolloutFile = (id) =>
  configuration().linkedTransfer?.rolloutPath ??
  path.join(
    process.env.CODEX_HOME,
    "sessions",
    "2026",
    "01",
    "01",
    `rollout-2026-01-01T12-00-00-${id}.jsonl`,
  );
const persist = () => {
  const destination = path.join(historyDirectory, nativeId + ".json");
  const temporary = destination + ".tmp-" + process.pid;
  writeFileSync(temporary, JSON.stringify(history));
  renameSync(temporary, destination);
  if (portable()) {
    const file = rolloutFile(nativeId);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        JSON.stringify({ type: "session_meta", payload: { id: nativeId } }),
        JSON.stringify(history),
        "",
      ].join("\n"),
    );
  }
};
const configuration = () => {
  const file = recording + ".config.json";
  return existsSync(file)
    ? (JSON.parse(readFileSync(file, "utf8"))[provider] ?? {})
    : {};
};
const timers = new Set();
const record = (event, data = {}) =>
  appendFileSync(
    recording,
    JSON.stringify({ event, provider, pid: process.pid, ...data }) + "\n",
  );
const write = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const reply = (message, result) => write({ id: message.id, result });
const notify = (method, params) => write({ method, params });
const notifyUserItem = (item, turnId) => {
  // Match the native Codex serialization of the live user item envelope.
  for (const method of ["item/started", "item/completed"])
    notify(method, { item, threadId: nativeId, turnId });
};
const later = (callback, delay) => {
  const timer = setTimeout(() => {
    timers.delete(timer);
    callback();
  }, delay);
  timers.add(timer);
};
const clearTimers = () => {
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
};
function text(
  value,
  foreign = false,
  phase = "final_answer",
  interactive = false,
) {
  const questions = interactive ? { questions: [{ question: value }] } : {};
  const itemId = `assistant-${active.turnId}-${active.turn.items.length}`;
  if (!foreign) {
    active.turn.items.push({
      id: itemId,
      type: "agentMessage",
      text: value,
      ...(provider === "codex" ? { phase, ...questions } : {}),
    });
    persist();
  }
  if (provider === "codex") {
    notify("item/started", {
      threadId: foreign ? "foreign-session" : nativeId,
      turnId: active.turnId,
      item: { id: itemId, type: "agentMessage", phase, ...questions },
    });
    notify("item/agentMessage/delta", {
      threadId: foreign ? "foreign-session" : nativeId,
      turnId: active.turnId,
      itemId,
      delta: value,
    });
    notify("item/completed", {
      threadId: foreign ? "foreign-session" : nativeId,
      turnId: active.turnId,
      item: {
        id: itemId,
        type: "agentMessage",
        text: value,
        phase,
        ...questions,
      },
    });
  } else
    notify("session/update", {
      sessionId: foreign ? "foreign-session" : nativeId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: value },
      },
    });
}
function replayKimi() {
  for (const turn of history)
    for (const item of turn.items) {
      if (item.type === "userMessage" || item.type === "agentMessage")
        notify("session/update", {
          sessionId: nativeId,
          update: {
            sessionUpdate:
              item.type === "userMessage"
                ? "user_message_chunk"
                : "agent_message_chunk",
            content: {
              type: "text",
              text:
                item.type === "userMessage"
                  ? item.content.map((part) => part.text).join("")
                  : item.text,
            },
          },
        });
      else if (item.type === "commandExecution") {
        notify("session/update", {
          sessionId: nativeId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: item.id,
            title: "invented-tool",
            status: item.status,
          },
        });
        notify("session/update", {
          sessionId: nativeId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: item.id,
            status: item.status,
            content: [
              {
                type: "content",
                content: { type: "text", text: item.aggregatedOutput ?? "" },
              },
            ],
          },
        });
      }
    }
}
function complete(cancelled = false) {
  if (!active) return;
  clearTimers();
  active.turn.status = cancelled ? "interrupted" : "completed";
  const tool = active.turn.items.find(
    (item) => item.type === "commandExecution",
  );
  if (
    tool &&
    !(configuration().completeForegroundCommand && tool.status === "completed")
  ) {
    tool.status = cancelled ? "failed" : "completed";
    tool.aggregatedOutput = "invented-output";
    if (provider === "codex")
      notify("item/completed", {
        threadId: nativeId,
        turnId: active.turnId,
        item: tool,
      });
  }
  persist();
  record("completed", { nativeId, cancelled });
  if (provider === "codex")
    notify("turn/completed", {
      threadId: nativeId,
      turn: {
        id: active.turnId,
        status: cancelled ? "interrupted" : "completed",
      },
    });
  else
    reply(active.request, { stopReason: cancelled ? "cancelled" : "end_turn" });
  active = undefined;
  if (
    provider === "codex" &&
    configuration().queueAfterCompletion &&
    !lastQueueId
  ) {
    lastQueueId = "automatic-follow-up";
    receive(
      {
        method: "turn/start",
        params: {
          input: [{ type: "text", text: "Queued immediately [hold]" }],
        },
      },
      true,
    );
  }
}

function finishWithExplicitPost(text) {
  if (!text || provider !== "codex") {
    complete();
    return;
  }
  const turnId = active.turnId;
  void messengerCall(nativeId, randomUUID(), { text, final: true })
    .catch((error) =>
      record("messenger-test-error", { message: error.message }),
    )
    .finally(() => {
      if (active?.turnId === turnId) complete();
    });
}

record("started");
createInterface({ input: process.stdin }).on("line", (line) =>
  receive(JSON.parse(line)),
);
async function publishDetachedMediaFinal(name, turnId) {
  const id = `invented-media-series-${name}-${turnId}`;
  try {
    notify("item/started", {
      threadId: nativeId,
      turnId,
      item: {
        id,
        type: "mcpToolCall",
        server: "cod_messenger",
        tool: "send_message",
      },
    });
    const final = await messengerCall(nativeId, id, {
      text:
        name === "second" && configuration().detachedMediaPlainSecond
          ? "Invented text-only second final"
          : `Invented chart ${name}\n\n![Invented ${name} chart](${name}.png)`,
      final: true,
    });
    record("detached-media-series-final", {
      name,
      messageId: final.structuredContent.messageId,
      turnId,
    });
  } catch (error) {
    record("detached-media-series-failed", { name, message: error.message });
  }
  complete();
}

function receive(message, external = false) {
  record("received", { nativeId, message });
  if (!message.method) {
    if (active && message.id === active.permissionId) {
      const allowed =
        provider === "codex"
          ? message.result?.decision === "accept"
          : message.result?.outcome?.optionId === "allow-once";
      text(`${allowed ? "ALLOWED" : "DENIED"} ${active.prompt}`);
      finishWithExplicitPost(allowed && configuration().messengerApprovalFinal);
    }
    return;
  }
  const params = message.params ?? {};
  if (message.method === "initialize") {
    const config = configuration();
    const initialize = () =>
      config.initializeError
        ? process.exit(17)
        : reply(
            message,
            provider === "kimi"
              ? { protocolVersion: 1 }
              : config.queuedReceiptProbe
                ? { userAgent: "cod/0.174.0 (invented queued receipt)" }
                : config.linkedTransfer
                  ? {
                      userAgent:
                        "cod/" +
                        config.linkedTransfer.version +
                        " (invented relay)",
                    }
                  : {},
          );
    if (config.initializeDelayMs) later(initialize, config.initializeDelayMs);
    else initialize();
    return;
  }
  if (message.method === "initialized") return;

  if (message.method === "session/set_config_option" && provider === "kimi") {
    later(() => {
      if (configuration().optionError)
        write({
          id: message.id,
          error: { code: -32000, message: "Invented selection rejection" },
        });
      else {
        selectedModel = params.value;
        reply(message, { configOptions: kimiConfigOptions() });
      }
    }, configuration().optionDelayMs ?? 0);
    return;
  }
  const review = provider === "codex" && configuration().localHookReview;
  if (review) {
    const sourcePath = path.join(process.cwd(), ".codex/hooks.json");
    const key = sourcePath + ":stop:0:0";
    const trustFile = recording + ".hook-review-trust";
    const savedHash = () =>
      existsSync(trustFile) ? readFileSync(trustFile, "utf8") : "";
    if (message.method === "config/read") {
      reply(message, {
        layers: [
          {
            name: {
              type: "user",
              file: path.join(
                process.cwd(),
                nativeId && review.otherOwnerProfile
                  ? "other-config.toml"
                  : "config.toml",
              ),
            },
            version: savedHash() || "invented-version",
          },
        ],
      });
      return;
    }
    if (message.method === "hooks/list") {
      const hash = nativeId ? reviewedHookHash : savedHash();
      reply(message, {
        data: [
          {
            cwd: process.cwd(),
            hooks: [
              {
                key,
                currentHash: review.hash,
                eventName: "stop",
                source: "project",
                sourcePath,
                handlerType: "command",
                command: review.command,
                enabled: true,
                isManaged: false,
                trustStatus:
                  hash === review.hash
                    ? "trusted"
                    : hash
                      ? "modified"
                      : "untrusted",
              },
            ],
          },
        ],
      });
      return;
    }
    if (message.method === "config/batchWrite") {
      const edits = params.edits ?? [];
      const upsert = {
        keyPath: "hooks.state",
        value: { [key]: { trusted_hash: review.hash } },
        mergeStrategy: "upsert",
      };
      if (params.reloadUserConfig === true && nativeId && edits.length === 0)
        reviewedHookHash = savedHash();
      else if (
        params.reloadUserConfig === true &&
        !nativeId &&
        params.expectedVersion === (savedHash() || "invented-version") &&
        JSON.stringify(edits) === JSON.stringify([upsert])
      )
        writeFileSync(trustFile, review.hash);
      else {
        write({
          id: message.id,
          error: { code: -32000, message: "Invalid invented hook approval" },
        });
        return;
      }
      reply(message, {});
      return;
    }
  }
  const managedTrust =
    provider === "codex" &&
    nativeId &&
    ["config/read", "mcpServerStatus/list", "hooks/list"].includes(
      message.method,
    ) &&
    configuration().managedMessengerTrust;
  if (managedTrust) {
    if (message.method === "config/read") {
      const prefix = "mcp_servers.cod_messenger.";
      const settings = new Map(
        process.argv
          .filter(
            (argument, index) =>
              process.argv[index - 1] === "-c" && argument.startsWith(prefix),
          )
          .map((argument) => {
            const end = argument.indexOf("=");
            return [
              argument.slice(prefix.length, end),
              JSON.parse(argument.slice(end + 1)),
            ];
          }),
      );
      const inspected = inspectionResponse(
        message.method,
        configuration(),
        nativeId,
      );
      reply(message, {
        config: {
          ...inspected?.config,
          mcp_servers: {
            cod_messenger: {
              command: settings.get("command"),
              args: settings.get("args"),
              env_vars: settings.get("env_vars"),
              env: {
                ELECTRON_RUN_AS_NODE: settings.get("env.ELECTRON_RUN_AS_NODE"),
                COD_SOCKET_PATH: settings.get("env.COD_SOCKET_PATH"),
              },
              enabled_tools: settings.get("enabled_tools"),
              tools: {
                send_message: {
                  approval_mode: settings.get(
                    "tools.send_message.approval_mode",
                  ),
                },
              },
            },
          },
        },
      });
      return;
    }
    if (message.method === "mcpServerStatus/list") {
      reply(message, {
        data:
          params.threadId === nativeId
            ? [
                {
                  name: "cod_messenger",
                  runtimeStatus: "connected",
                  environmentId: null,
                  pluginId: null,
                  httpOrigin: null,
                  tools: { send_message: { name: "send_message" } },
                },
              ]
            : [],
      });
      return;
    }
    if (message.method === "hooks/list") {
      const profile = process.env.CODEX_HOME;
      const threadRequest = params.threadId === nativeId;
      const cwdRequest =
        Array.isArray(params.cwds) && params.cwds.includes(process.cwd());
      const listed =
        !threadRequest || !configuration().managedMessengerSnapshot
          ? managedTrust
          : managedMessengerTrustSnapshot;
      const manifest = JSON.parse(
        readFileSync(
          path.join(profile, "cod-integration/manifest.json"),
          "utf8",
        ),
      );
      reply(message, {
        data:
          threadRequest || cwdRequest
            ? [
                {
                  cwd: process.cwd(),
                  errors: [],
                  hooks: listed
                    ? [
                        {
                          eventName: "stop",
                          handlerType: "command",
                          command: manifest.stopCommand,
                          sourcePath: path.join(profile, "hooks.json"),
                          matcher: null,
                          async: false,
                          enabled: true,
                          trustStatus: listed,
                          currentHash: "sha256:" + "a".repeat(64),
                        },
                      ]
                    : [],
                },
              ]
            : [],
      });
      return;
    }
  }
  if (
    message.method === "config/read" &&
    !nativeId &&
    configuration().options
  ) {
    const options = configuration();
    const configured =
      !options.draftOptionsCwd || params.cwd === options.draftOptionsCwd;
    const config = {
      model: options.configuredDraftModel,
      model_reasoning_effort: options.configuredDraftReasoning,
      ...(options.draftFileAuth && { cli_auth_credentials_store: "file" }),
    };
    reply(message, {
      config: configured
        ? options.draftConfigChangesKeyOrder && ++draftConfigReads % 2 === 0
          ? Object.fromEntries(Object.entries(config).reverse())
          : config
        : {},
    });
    return;
  }
  if (message.method === "model/list" && configuration().options) {
    const options = configuration();
    const result = {
      data: [
        {
          model: "fixture-model",
          displayName: options.modelDisplayName ?? "Fixture model",
          isDefault: true,
          defaultReasoningEffort: "medium",
          supportedReasoningEfforts: options.reasoningOptions
            ? [
                {
                  reasoningEffort: "low",
                  description: "Fast responses with lighter reasoning",
                },
                {
                  reasoningEffort: "medium",
                  description:
                    "Balances speed and reasoning quality for typical development tasks",
                },
                {
                  reasoningEffort: "high",
                  description: "More detailed reasoning for difficult problems",
                },
              ]
            : [],
        },
        ...(options.multipleModels
          ? [
              {
                model: "fixture-alternate",
                displayName: "Alternate fixture",
                ...(options.alternateReasoning
                  ? {
                      defaultReasoningEffort: "high",
                      supportedReasoningEfforts: [
                        { reasoningEffort: "high", description: "Thorough" },
                        {
                          reasoningEffort: "xhigh",
                          description: "Most thorough",
                        },
                      ],
                    }
                  : { supportedReasoningEfforts: [] }),
              },
            ]
          : []),
      ],
      nextCursor: null,
    };
    const delay = nativeId
      ? options.boundModelDelayMs
      : options.draftModelDelayMs;
    const respond = () => {
      if (!nativeId && options.draftModelError) {
        write({
          id: message.id,
          error: { code: -32000, message: "Invented model catalog failure" },
        });
        record("draft-model-list-failed");
        return;
      }
      reply(message, result);
      if (!nativeId && (delay || options.holdDraftModelReply))
        record("draft-model-list-replied");
    };
    if (!nativeId && options.holdDraftModelReply) {
      record("draft-model-list-held");
      const release = () => {
        if (existsSync(recording + ".draft-model-release")) respond();
        else later(release, 20);
      };
      release();
    } else if (delay) later(respond, delay);
    else respond();
    return;
  }
  if (message.method === "thread/turns/list") {
    if (configuration().linkedTransfer && params.threadId !== nativeId) {
      const [header, saved] = readFileSync(
        rolloutFile(params.threadId),
        "utf8",
      ).split("\n");
      if (JSON.parse(header).payload.id !== params.threadId)
        throw new Error("Unexpected linked transfer history identity");
      nativeId = params.threadId;
      history = JSON.parse(saved);
    }
    if (params.itemsView === "summary") {
      reply(message, {
        data: history.map(({ id, status }) => ({ id, status })),
        nextCursor: null,
      });
      return;
    }
    const offset = params.cursor ? Number(params.cursor.split("-").at(-1)) : 0;
    // Hide the latest page from replay while the explicit receipt read fails.
    const visibleHistory =
      configuration().probeQueuedStartDisconnect === "unknown"
        ? history.slice(0, -1)
        : history;
    const data = visibleHistory
      .slice()
      .reverse()
      .slice(offset, offset + params.limit);
    const next = offset + data.length;
    reply(message, {
      data:
        params.itemsView === "notLoaded"
          ? data.map(({ id, status }) => ({ id, status, items: [] }))
          : data,
      nextCursor: next < visibleHistory.length ? "fixture-turns-" + next : null,
    });
    return;
  }
  if (message.method === "thread/items/read") {
    const turn = history.find(({ id }) => id === params.turnId);
    const data = (turn?.items ?? [])
      .filter(({ id }) => params.itemIds.includes(id))
      .map((item) => ({ turnId: turn.id, item, outputDeferred: false }));
    reply(message, { data });
    return;
  }
  if (
    message.method === "thread/queue/list" &&
    configuration().queuedReceiptProbe
  ) {
    if (params.threadId !== nativeId) throw new Error("Wrong fixture thread");
    const pending = configuration().probeQueuedReceiptPending;
    reply(message, {
      data: pending ? [{ clientUserMessageId: pending }] : [],
      nextCursor: null,
    });
    return;
  }
  if (message.method === "thread/read" && configuration().queuedReceiptProbe) {
    if (params.threadId !== nativeId) throw new Error("Wrong fixture thread");
    reply(message, {
      thread: { id: nativeId, status: { type: active ? "active" : "idle" } },
    });
    return;
  }
  if (
    message.method === "thread/items/list" &&
    !params.turnId &&
    configuration().queuedReceiptProbe
  ) {
    if (configuration().probeQueuedStartDisconnect === "unknown") {
      write({
        id: message.id,
        error: { code: -32000, message: "Invented history read failure" },
      });
      return;
    }
    if (params.threadId !== nativeId) throw new Error("Wrong fixture thread");
    const offset = params.cursor ? Number(params.cursor.split("-").at(-1)) : 0;
    const items = history
      .flatMap((turn) => turn.items.map((item) => ({ turnId: turn.id, item })))
      .reverse();
    const data = items.slice(offset, offset + 1);
    const next = offset + data.length;
    reply(message, {
      data,
      nextCursor: next < items.length ? "receipt-" + next : null,
    });
    return;
  }
  if (message.method === "thread/items/list" && params.turnId) {
    const turn = history.find((item) => item.id === params.turnId);
    if (!turn || params.threadId !== nativeId) {
      write({
        id: message.id,
        error: { code: -32602, message: "Unknown fixture turn" },
      });
      return;
    }
    if (configuration().inconclusiveSteerReceipt) {
      reply(message, {
        data: [{ turnId: "invented-unrelated-turn", item: turn.items[0] }],
        nextCursor: null,
      });
      return;
    }
    const isPaged =
      configuration().pagedHistory && params.sortDirection === "desc";
    const offset = params.cursor ? Number(params.cursor.split("-").at(-1)) : 0;
    if (
      isPaged &&
      configuration().earlierHistoryError &&
      (params.cursor || history.at(-1)?.id !== turn.id)
    ) {
      write({
        id: message.id,
        error: { code: -32000, message: "Invented history page failure" },
      });
      return;
    }
    const listed =
      params.sortDirection === "desc"
        ? turn.items.slice().reverse()
        : turn.items;
    const items = configuration().omitSteerReceipt
      ? listed.filter((item) => !item.clientId)
      : listed;
    const limit = isPaged
      ? Math.min(
          params.limit ?? items.length,
          configuration().historyPageSize ?? 2,
        )
      : (params.limit ?? items.length);
    const data = items.slice(offset, offset + limit).map((item) => {
      const outputDeferred =
        params.deferOutput?.commandExecution &&
        item.type === "commandExecution" &&
        !!item.aggregatedOutput;
      return {
        turnId: turn.id,
        item: outputDeferred ? { ...item, aggregatedOutput: null } : item,
        outputDeferred,
      };
    });
    const next = offset + data.length;
    later(
      () =>
        reply(message, {
          data,
          nextCursor: next < items.length ? "fixture-items-" + next : null,
        }),
      isPaged ? (configuration().earlierHistoryDelayMs ?? 0) : 0,
    );
    return;
  }
  if (message.method === "thread/read" && portable()) {
    const file =
      configuration().portableReadPath ?? rolloutFile(params.threadId);
    if (!existsSync(file))
      write({
        id: message.id,
        error: { code: -32602, message: "Session not found" },
      });
    else {
      if (configuration().linkedTransfer) {
        nativeId = params.threadId;
        history = JSON.parse(readFileSync(file, "utf8").split("\n")[1]);
      }
      reply(message, { thread: { id: params.threadId, path: file } });
    }
    return;
  }
  if (message.method === "thread/fork" && configuration().linkedTransfer) {
    const { cwd, failIndex, archivePath, rolloutPath } =
      configuration().linkedTransfer;
    if (
      !params.ephemeral ||
      !params.excludeTurns ||
      params.cwd !== cwd ||
      params.threadId !== nativeId ||
      params.lastTurnId !== history.at(-1)?.id ||
      !existsSync(archivePath)
    )
      throw new Error("Unexpected linked transfer indexing request");
    writeFileSync(
      recording + ".linked-index",
      JSON.stringify({ id: params.threadId, path: rolloutPath, cwd }),
    );
    if (failIndex)
      write({
        id: message.id,
        error: { code: -32000, message: "Invented linked reindex failure" },
      });
    else
      reply(message, {
        thread: { id: "invented-ephemeral-index", path: null },
      });
    return;
  }
  if (
    message.method === "thread/unsubscribe" &&
    configuration().linkedTransfer
  ) {
    if (params.threadId !== "invented-ephemeral-index")
      throw new Error("Unexpected linked transfer helper identity");
    reply(message, { status: "unsubscribed" });
    return;
  }
  if (
    message.method === "thread/list" &&
    params.useStateDbOnly &&
    configuration().linkedTransfer
  ) {
    const index = recording + ".linked-index";
    const row = existsSync(index)
      ? JSON.parse(readFileSync(index, "utf8"))
      : undefined;
    reply(message, {
      data: row && row.cwd === params.cwd ? [row] : [],
      nextCursor: null,
    });
    return;
  }
  if (
    ["thread/start", "session/new", "thread/resume", "session/load"].includes(
      message.method,
    )
  ) {
    nativeId =
      params.threadId ??
      params.sessionId ??
      (portable() ? randomUUID() : `${provider}-fixture-${randomUUID()}`);
    managedMessengerTrustSnapshot = configuration().managedMessengerTrust;
    if (
      message.method === "thread/resume" &&
      configuration().heldNativeId === nativeId
    ) {
      write({
        id: message.id,
        error: {
          code: -32000,
          message: "Invented Codex session already has an active writer",
        },
      });
      return;
    }
    if (path.basename(nativeId) !== nativeId)
      throw new Error("Invalid fixture identity");
    const saved = path.join(historyDirectory, nativeId + ".json");
    const rollout = portable() ? rolloutFile(nativeId) : undefined;
    history = existsSync(saved)
      ? JSON.parse(readFileSync(saved, "utf8"))
      : rollout && existsSync(rollout)
        ? JSON.parse(readFileSync(rollout, "utf8").split("\n")[1])
        : [];
    sequence = history.length;
    if (
      message.method === "thread/resume" &&
      portable() &&
      configuration().holdPortableResume
    ) {
      // Native resume can update the rollout before the destination commits.
      appendFileSync(rollout, '{"type":"invented_resume_metadata"}\n');
      return;
    }
    if (provider === "kimi" && message.method === "session/load") replayKimi();
    reply(
      message,
      provider === "codex"
        ? {
            thread: {
              id: nativeId,
              turns: params.excludeTurns ? [] : history,
              historyMode: configuration().pagedHistory
                ? "paginated"
                : "legacy",
              path: rollout,
            },
            ...(portable() ? { cwd: params.cwd } : {}),
            ...(configuration().reasoningOptions
              ? { model: "fixture-model", reasoningEffort: "medium" }
              : {}),
          }
        : {
            sessionId: nativeId,
            ...(configuration().options
              ? {
                  configOptions: kimiConfigOptions(),
                }
              : {}),
          },
    );
    if (provider === "codex" && !queueWatcher) {
      queueWatcher = watch(historyDirectory, (_event, filename) => {
        if (filename !== nativeId + ".queue.json") return;
        const queued = JSON.parse(
          readFileSync(path.join(historyDirectory, filename), "utf8"),
        );
        if (queued.id === lastQueueId || active) return;
        if (Array.isArray(queued.events)) {
          lastQueueId = queued.id;
          for (const { method, params } of queued.events)
            notify(method, params);
          record("background-fixture-delivered", { id: queued.id });
          return;
        }
        lastQueueId = queued.id;
        receive(
          {
            method: "turn/start",
            params: { input: [{ type: "text", text: queued.text }] },
          },
          true,
        );
      });
    }
    return;
  }
  if (["turn/interrupt", "session/cancel"].includes(message.method)) {
    if (
      ["cancel", "early-cancel"].includes(configuration().detachedStopMode) &&
      active
    ) {
      const decision = runExactDetachedStop(nativeId, active.turnId, false);
      record("detached-stop-cancelled-race", { decision });
    }
    if (message.id !== undefined) reply(message, {});
    complete(true);
    return;
  }
  if (message.method === "thread/list" && configuration().childThreads) {
    const config = configuration();
    if (params.parentThreadId !== nativeId) {
      throw new Error("Child fixture expects its owning parent scope");
    }
    const rows = config.childThreads.map(({ foreign, ...child }) => ({
      ...child,
      parentThreadId: foreign ? "unrelated-parent" : nativeId,
    }));
    const data = params.includedThreadIds
      ? rows.filter((child) => params.includedThreadIds.includes(child.id))
      : rows;
    for (const { threadId, status } of config.childChangesBeforeList ?? [])
      notify("thread/status/changed", { threadId, status: { type: status } });
    reply(message, { data, nextCursor: null });
    return;
  }
  const inspected = inspectionResponse(
    message.method,
    configuration(),
    nativeId,
  );
  if (inspected !== undefined) {
    reply(message, inspected);
    return;
  }
  if (["thread/list", "session/list"].includes(message.method)) {
    const config = configuration();
    const respond = () => {
      if (config.discoveryError) {
        write({
          id: message.id,
          error: { code: -32000, message: "Invented discovery failure" },
        });
        return;
      }
      const matches = (config.sessions ?? []).filter(
        (session) => !params.cwd || session.cwd === params.cwd,
      );
      const offset = Number(params.cursor ?? 0);
      const pageSize = config.discoveryPageSize ?? matches.length;
      const nextOffset = offset + pageSize;
      const nextCursor =
        nextOffset < matches.length ? String(nextOffset) : null;
      const rows = matches.slice(offset, nextOffset).map((session) => ({
        ...(provider === "codex"
          ? { id: session.nativeId }
          : { sessionId: session.nativeId }),
        cwd: session.cwd,
        name: session.name,
        preview: session.preview,
      }));
      reply(
        message,
        provider === "codex"
          ? { data: rows, nextCursor }
          : { sessions: rows, nextCursor },
      );
    };
    if (config.discoveryDelayMs) later(respond, config.discoveryDelayMs);
    else respond();
    return;
  }

  if (message.method === "turn/steer" && provider === "codex") {
    const mode = configuration().steering;
    if (mode === "unsupported") {
      const rejectUnsupported = () => {
        if (configuration().holdSteeringRejection) {
          // The method receipt can outlive the target turn and its timers.
          setTimeout(rejectUnsupported, 20).unref();
          return;
        }
        record("unsupported-steer-reply", { code: -32601 });
        write({
          id: message.id,
          error: { code: -32601, message: "Unsupported fixture method" },
        });
      };
      rejectUnsupported();
      return;
    }
    if (
      params.threadId !== nativeId ||
      !active ||
      params.expectedTurnId !== active.turnId ||
      mode === "reject"
    ) {
      const rejectSteer = () => {
        if (configuration().holdSteeringRejection) {
          later(rejectSteer, 20);
          return;
        }
        write({
          id: message.id,
          error: { code: -32600, message: "Fixture turn no longer active" },
        });
      };
      rejectSteer();
      return;
    }
    const turn = active.turn;
    const item = {
      type: "userMessage",
      id: `steered-${turn.id}-${turn.items.length}`,
      clientId: params.clientUserMessageId,
      content: params.input,
    };
    if (mode !== "absent") {
      turn.items.push(item);
      persist();
    }
    reply(message, { turnId: turn.id });
    if (mode !== "silent" && mode !== "absent") {
      if (configuration().detachedSteerImage) {
        const finishSteer = async () => {
          record("detached-steer-image-ready");
          while (
            configuration().holdDetachedSteerImage &&
            active?.turnId === turn.id
          )
            await new Promise((resolve) => later(resolve, 20));
          if (active?.turnId !== turn.id) return;
          notifyUserItem(item, turn.id);
          record("detached-steer-image-requesting");
          await publishDetachedMediaFinal("first", turn.id);
        };
        void finishSteer();
        return;
      }
      notifyUserItem(item, turn.id);
      if (configuration().steeringReply) {
        const turnId = turn.id;
        const event = (method, payload) =>
          notify(method, { threadId: nativeId, turnId, ...payload });
        const tool = (command) => {
          const item = {
            id: `steering-tool-${turnId}-${turn.items.length}`,
            type: "commandExecution",
            command,
            status: "completed",
          };
          turn.items.push(item);
          event("item/started", { item });
          event("item/completed", { item });
          persist();
        };
        tool("echo before-follow-up-reply");
        const answer = {
          id: `steering-answer-${turnId}-${turn.items.length}`,
          type: "agentMessage",
          phase: "commentary",
          text: "",
        };
        turn.items.push(answer);
        event("item/started", { item: answer });
        const delta = (value) => {
          answer.text += value;
          event("item/agentMessage/delta", { itemId: answer.id, delta: value });
          persist();
        };
        delta("I'll check the export format");
        const finishTurn = () => {
          if (configuration().finishSteeringReply) {
            text("Export verified. The file is ready.");
            complete();
          } else later(finishTurn, 30);
        };
        const finishReply = () => {
          if (configuration().holdSteeringReply) {
            later(finishReply, 30);
            return;
          }
          delta(" while the export continues.");
          event("item/completed", { item: answer });
          text("Inspecting the generated sample.", false, "commentary");
          tool("node examples/export.mjs");
          later(finishTurn, 30);
        };
        later(finishReply, 30);
      }
    }
    return;
  }
  if (!["turn/start", "session/prompt"].includes(message.method)) {
    if (message.id !== undefined)
      write({
        id: message.id,
        error: { code: -32601, message: "Unsupported fixture method" },
      });
    return;
  }
  const toolResult = params.toolOutput;
  const recordToolResult = () => {
    const item = {
      id: `result-${active.turnId}-${active.turn.items.length}`,
      type: "functionCallOutput",
      name: toolResult.name,
      namespace: toolResult.namespace,
      output: toolResult.output,
    };
    if (toolResult.retain) {
      active.turn.items.push(item);
      persist();
    }
    for (const method of ["item/started", "item/completed"])
      notify(method, { threadId: nativeId, turnId: active.turnId, item });
  };
  if (provider === "codex" && toolResult && active) {
    reply(message, { turn: { id: active.turnId, status: "inProgress" } });
    recordToolResult();
    return;
  }
  const prompt = (params.input ?? params.prompt ?? [])
    .map((part) => part.text ?? "")
    .join("");
  active = {
    request: message,
    prompt,
    turnId: `turn-${++sequence}`,
    permissionId: `approval-${sequence}`,
  };
  active.turn = {
    id: active.turnId,
    status: "inProgress",
    items: toolResult
      ? []
      : [
          {
            type: "userMessage",
            id: `user-${active.turnId}`,
            ...(configuration().queuedReceiptProbe &&
              params.clientUserMessageId && {
                clientId: params.clientUserMessageId,
              }),
            content:
              provider === "codex" && configuration().echoUserInput
                ? params.input
                : [{ type: "text", text: prompt }],
          },
        ],
  };
  const queueDisconnect = configuration().probeQueuedStartDisconnect;
  if (
    provider === "codex" &&
    prompt.startsWith("Invented queued admission probe") &&
    ["saved", "not-saved", "unknown"].includes(queueDisconnect)
  ) {
    if (queueDisconnect !== "not-saved") {
      history.push(active.turn);
      persist();
    }
    process.exit(1);
  }
  history.push(active.turn);
  persist();
  if (provider === "kimi" && configuration().emptyReply) {
    complete();
    return;
  }
  if (
    provider === "codex" &&
    prompt === "[detached-managed-stop]" &&
    configuration().detachedStopMode === "early-cancel"
  ) {
    const current = active;
    const acknowledge = () => {
      if (active !== current) return;
      if (!configuration().releaseDetachedStop) return later(acknowledge, 20);
      reply(message, { turn: { id: current.turnId } });
      notify("turn/started", {
        threadId: nativeId,
        turn: { id: current.turnId, status: "inProgress" },
      });
      notifyUserItem(current.turn.items[0], current.turnId);
    };
    record("detached-managed-stop-before-ack");
    later(acknowledge, 20);
    return;
  }
  if (provider === "codex" && configuration().holdChatDelivery === prompt) {
    const current = active;
    const acknowledge = () => {
      if (active !== current) return;
      if (configuration().holdChatDelivery === prompt)
        return later(acknowledge, 20);
      reply(message, { turn: { id: current.turnId } });
      notify("turn/started", {
        threadId: nativeId,
        turn: { id: current.turnId, status: "inProgress" },
      });
      notifyUserItem(current.turn.items[0], current.turnId);
      complete();
    };
    later(acknowledge, 20);
    return;
  }
  if (provider === "codex") {
    const dropToolReply =
      toolResult && configuration().probeDropIdleToolResultReply;
    if (!external && !dropToolReply)
      reply(message, { turn: { id: active.turnId } });
    notify("turn/started", {
      threadId: nativeId,
      turn: { id: active.turnId, status: "inProgress" },
    });
    if (toolResult) {
      recordToolResult();
      if (dropToolReply) {
        later(() => process.exit(1), 20);
        return;
      }
      if (configuration().probeManagedIdleToolFinal) {
        const turnId = active.turnId;
        const finishToolResult = async () => {
          const first = messengerStop(nativeId, turnId, false);
          record("probe-idle-tool-stop", {
            decision: first.decision ?? "allow",
          });
          const callId = randomUUID();
          const item = {
            id: callId,
            type: "mcpToolCall",
            server: "cod_messenger",
            tool: "send_message",
          };
          notify("item/started", { threadId: nativeId, turnId, item });
          const answer = await messengerCall(nativeId, callId, {
            text: "Invented explicit tool result conclusion",
            final: true,
          });
          notify("item/completed", {
            threadId: nativeId,
            turnId,
            item: {
              ...item,
              status: "completed",
              result: { content: answer.content },
            },
          });
          const second = messengerStop(nativeId, turnId, true);
          record("probe-idle-tool-stop", {
            decision: second.decision ?? "allow",
          });
          text("Tool result received.");
          complete();
        };
        void finishToolResult().catch((error) => {
          record("probe-idle-tool-final-failed", { message: error.message });
          complete();
        });
        return;
      }
      later(() => {
        text("Tool result received.");
        complete();
      }, 100);
      return;
    }
    if (configuration().holdInitialReceipt) {
      const current = active;
      const reveal = () => {
        if (active !== current) return;
        if (configuration().holdInitialReceipt) return later(reveal, 20);
        notifyUserItem(current.turn.items[0], current.turnId);
      };
      later(reveal, 20);
    } else {
      notifyUserItem(active.turn.items[0], active.turnId);
    }
  }
  if (provider === "codex" && prompt === "[detached-question-fixture]") {
    const turnId = active.turnId;
    const callId = "invented-detached-question";
    const tool = {
      id: callId,
      type: "mcpToolCall",
      server: "cod_messenger",
      tool: "send_message",
    };
    record("detached-question-fixture-waiting");
    const ask = async () => {
      if (active?.turnId !== turnId) return;
      if (!configuration().offerDetachedQuestion) {
        later(() => void ask().catch(fail), 20);
        return;
      }
      notify("item/started", { threadId: nativeId, turnId, item: tool });
      record("detached-question-fixture-offered");
      const timeout = new AbortController();
      let checking;
      const checkDeadline = () => {
        if (configuration().expireDetachedQuestion) timeout.abort();
        else checking = setTimeout(checkDeadline, 20);
      };
      checking = setTimeout(checkDeadline, 20);
      const reply = await messengerCall(
        nativeId,
        callId,
        configuration().messengerQuestionGroup
          ? { questions: configuration().messengerQuestionGroup }
          : {
              text: "Invented question from the retained owner",
              question: configuration().detachedFixtureChoice ?? {
                kind: "text",
                prompt: "What should the fixture keep?",
              },
            },
        undefined,
        timeout.signal,
      ).finally(() => clearTimeout(checking));
      record("detached-question-fixture-answer", {
        answer: reply.structuredContent.answer,
        messageId: reply.structuredContent.messageId,
        turnId,
      });
      while (
        configuration().holdDetachedQuestionConfirmation &&
        active?.turnId === turnId
      ) {
        if (configuration().expireDetachedQuestion)
          throw new Error("Invented deadline before confirmation");
        await new Promise((resolve) => later(resolve, 20));
      }
      notify("item/completed", {
        threadId: nativeId,
        turnId,
        item: {
          ...tool,
          status: "completed",
          result: { content: reply.content },
        },
      });
      text("Ordinary detached question output still visible");
      complete();
    };
    const fail = (error) => {
      record("detached-question-fixture-failed", { message: error.message });
      if (active?.turnId !== turnId) return;
      if (configuration().expireDetachedQuestion)
        notify("item/completed", {
          threadId: nativeId,
          turnId,
          item: {
            ...tool,
            status: "failed",
            error: { message: "Invented native tool deadline" },
          },
        });
      const finish = () => {
        if (active?.turnId !== turnId) return;
        if (configuration().holdDetachedQuestionAfterDeadline)
          later(finish, 20);
        else complete();
      };
      finish();
    };
    void ask().catch(fail);
    return;
  }
  if (provider === "codex" && prompt === "[detached-ordinary-post]") {
    const turnId = active.turnId;
    const publish = async () => {
      const earlier = configuration().startEarlierMessengerCall && randomUUID();
      if (earlier)
        notify("item/started", {
          threadId: nativeId,
          turnId,
          item: {
            id: earlier,
            type: "mcpToolCall",
            server: "cod_messenger",
            tool: "send_message",
          },
        });
      record("detached-ordinary-post-waiting");
      while (
        !configuration().releaseDetachedOrdinaryPost &&
        active?.turnId === turnId
      )
        await new Promise((resolve) => later(resolve, 20));
      if (active?.turnId !== turnId) return;
      if (earlier) {
        const rejected = await messengerCall(nativeId, earlier, {
          text: "Invented earlier result.",
          final: true,
        }).then(
          () => false,
          () => true,
        );
        record("earlier-messenger-call", { rejected });
      }
      const invoke = async (position, text) => {
        const id = `invented-plain-post-${position}-${turnId}`;
        const tool = {
          id,
          type: "mcpToolCall",
          server: "cod_messenger",
          tool: "send_message",
        };
        notify("item/started", { threadId: nativeId, turnId, item: tool });
        const final =
          position === "second" && !!configuration().detachedMixedReplies;
        const input = { text, final };
        const answer = await messengerCall(nativeId, id, input);
        if (
          position === "first" &&
          configuration().holdDetachedOrdinaryReplay
        ) {
          record("detached-ordinary-post-live", {
            messageId: answer.structuredContent.messageId,
          });
          while (
            configuration().holdDetachedOrdinaryReplay &&
            active?.turnId === turnId
          )
            await new Promise((resolve) => later(resolve, 20));
        }
        const repeat = await messengerCall(nativeId, id, input);
        const conflict = await messengerCall(nativeId, id, {
          text: "Invented conflicting post.",
        }).then(
          () => false,
          () => true,
        );
        const changedKind =
          position === "first"
            ? undefined
            : await messengerCall(nativeId, id, {
                text,
                final: !final,
              }).then(
                () => false,
                () => true,
              );
        record("detached-ordinary-post-accepted", {
          messageId: answer.structuredContent.messageId,
          repeatedId: repeat.structuredContent.messageId,
          conflict,
          changedKind,
        });
        notify("item/completed", {
          threadId: nativeId,
          turnId,
          item: {
            ...tool,
            status: "completed",
            result: { content: answer.content },
          },
        });
      };
      await invoke(
        "first",
        "Invented first checkpoint from the detached owner.",
      );
      await invoke(
        "second",
        "Invented second checkpoint from the detached owner.",
      );
      complete();
    };
    void publish().catch((error) => {
      record("detached-ordinary-post-rejected", { message: error.message });
      complete();
    });
    return;
  }
  const mediaSeries = /^\[detached-media-series:(first|second)\]$/.exec(prompt);
  if (provider === "codex" && mediaSeries) {
    const [, name] = mediaSeries;
    const turnId = active.turnId;
    const finish = async () => {
      while (
        configuration().detachedMediaSeries !== name &&
        active?.turnId === turnId
      )
        await new Promise((resolve) => later(resolve, 20));
      if (active?.turnId === turnId)
        await publishDetachedMediaFinal(name, turnId);
    };
    void finish();
    return;
  }
  if (
    provider === "codex" &&
    (prompt === "[detached-managed-stop]" ||
      prompt.includes("Invented managed detached review feedback marker"))
  ) {
    const turnId = active.turnId;
    const run = async () => {
      record("detached-managed-stop-waiting");
      while (!configuration().releaseDetachedStop && active?.turnId === turnId)
        await new Promise((resolve) => later(resolve, 20));
      if (active?.turnId !== turnId) return;
      if (
        ["covered", "unattested", "omitted-with-post"].includes(
          configuration().detachedStopMode,
        )
      ) {
        const post = {
          id: "invented-detached-stop-plain",
          type: "mcpToolCall",
          server: "cod_messenger",
          tool: "send_message",
        };
        notify("item/started", { threadId: nativeId, turnId, item: post });
        await messengerCall(nativeId, post.id, {
          text: "Invented detached managed progress",
        });
      }
      const wrongSession = runExactDetachedStop(
        "invented-other-inactive-session",
        turnId,
        false,
      );
      const wrongTurn = runExactDetachedStop(
        nativeId,
        "invented-other-native-turn",
        false,
      );
      const wrongToken = runExactDetachedStop(nativeId, turnId, false, {
        COD_MESSENGER_OWNER: "invented-other-owner-token",
      });
      const noOwnerRoute = runExactDetachedStop(nativeId, turnId, false, {
        COD_MESSENGER_STOP_SOCKET: "",
      });
      const first = runExactDetachedStop(nativeId, turnId, false);
      if (
        ["covered", "unattested"].includes(configuration().detachedStopMode) &&
        first.decision === "block"
      ) {
        const id = "invented-detached-stop-final";
        notify("item/started", {
          threadId: nativeId,
          turnId,
          item: {
            id,
            type: "mcpToolCall",
            server: "cod_messenger",
            tool: "send_message",
          },
        });
        await messengerCall(nativeId, id, {
          text: "Invented final after detached Stop",
          final: true,
        });
      }
      const second = runExactDetachedStop(nativeId, turnId, true);
      const third = runExactDetachedStop(nativeId, turnId, false);
      record("detached-managed-stop-decisions", {
        wrongSession,
        wrongTurn,
        wrongToken,
        noOwnerRoute,
        first,
        second,
        third,
      });
      complete();
    };
    void run().catch((error) => {
      record("detached-managed-stop-failed", { message: error.message });
      complete();
    });
    return;
  }
  if (provider === "codex" && prompt === "[detached-final-before-steer]") {
    const turnId = active.turnId;
    const run = async () => {
      const first = runExactDetachedStop(nativeId, turnId, false);
      const item = {
        id: "invented-first-input-final",
        type: "mcpToolCall",
        server: "cod_messenger",
        tool: "send_message",
      };
      notify("item/started", { threadId: nativeId, turnId, item });
      const result = await messengerCall(nativeId, item.id, {
        text: configuration().detachedPriorFinalImage
          ? "Invented acknowledged conclusion for A\n\n![Invented retained chart](earlier-final.png)"
          : "Invented acknowledged conclusion for A",
        final: true,
      });
      const messageId = result.structuredContent.messageId;
      notify("item/completed", {
        threadId: nativeId,
        turnId,
        item: { ...item, status: "completed", result },
      });
      record("detached-prior-final-admitted", { turnId, messageId, first });
      while (
        !configuration().completeDetachedAfterPriorFinal &&
        active?.turnId === turnId
      )
        await new Promise((resolve) => later(resolve, 20));
      if (active?.turnId !== turnId) return;
      const next = runExactDetachedStop(nativeId, turnId, true);
      const repeat = runExactDetachedStop(nativeId, turnId, true);
      record("detached-prior-final-next-stop", { turnId, next, repeat });
      text("Invented native narration is not a Messenger reply");
      complete();
    };
    void run().catch((error) => {
      record("detached-prior-final-error", { message: error.message });
      complete();
    });
    return;
  }
  if (provider === "codex" && prompt === "[detached-final-fixture]") {
    const turnId = active.turnId;
    const startCall = (id) =>
      notify("item/started", {
        threadId: nativeId,
        turnId,
        item: {
          id,
          type: "mcpToolCall",
          server: "cod_messenger",
          tool: "send_message",
        },
      });
    const stale = "detached-fixture-old";
    startCall(stale);
    record("detached-final-fixture-waiting");
    const release = async () => {
      if (active?.turnId !== turnId) return;
      if (!configuration().releaseDetachedFinal) {
        later(() => void release().catch(fail), 20);
        return;
      }
      const fresh = "detached-fixture-current";
      const fixtureImage = configuration().detachedFinalImage;
      const result = {
        text: fixtureImage
          ? "Invented detached final for the latest input\n\n![Invented offline chart](detached-chart.png)"
          : "Invented detached final for the latest input",
        final: true,
      };
      const rejection = async (threadId, id, environment) => {
        try {
          await messengerCall(threadId, id, result, environment);
          return null;
        } catch (error) {
          return error.message;
        }
      };
      const staleRejected = await rejection(nativeId, stale);
      startCall(fresh);
      const threadRejected = await rejection(
        "invented-wrong-native-thread",
        fresh,
      );
      const ownerRejected = await rejection(nativeId, fresh, {
        COD_MESSENGER_OWNER: "invented-wrong-native-owner",
      });
      if (configuration().detachedStaleScope) {
        try {
          await messengerCall(nativeId, fresh, result);
          record("detached-final-fixture-media-unexpected");
        } catch (error) {
          record("detached-final-fixture-stale-scope-denied", {
            message: error.message,
          });
        }
        while (configuration().detachedStaleScope && active?.turnId === turnId)
          await new Promise((resolve) => later(resolve, 20));
      }
      if (fixtureImage) {
        try {
          await messengerCall(nativeId, fresh, {
            text: "![Invented outside chart](outside-chart.png)",
            final: true,
          });
          record("detached-final-fixture-media-unexpected");
        } catch (error) {
          record("detached-final-fixture-media-denied", {
            message: error.message,
          });
        }
      }
      if (configuration().detachedRemovedImage) {
        try {
          await messengerCall(nativeId, fresh, {
            text: "![Invented removed chart](removed-chart.png)",
            final: true,
          });
          record("detached-final-fixture-media-unexpected");
        } catch (error) {
          record("detached-final-fixture-removed-denied", {
            message: error.message,
          });
        }
      }
      const final = await messengerCall(nativeId, fresh, result);
      const duplicate = await messengerCall(nativeId, fresh, result);
      record("detached-final-fixture-accepted", {
        staleRejected,
        threadRejected,
        ownerRejected,
        messageId: final.structuredContent.messageId,
        duplicateMessageId: duplicate.structuredContent.messageId,
      });
      text("Ordinary detached fixture output still visible");
      if (configuration().holdMessengerAfterFinal) {
        const extra = "invented-extra-final";
        startCall(extra);
        record("detached-extra-final", {
          error: await rejection(nativeId, extra),
        });
        return;
      }
      complete();
    };
    const fail = (error) => {
      record("detached-final-fixture-failed", { message: error.message });
      complete();
    };
    void release().catch(fail);
    return;
  }
  if (
    provider === "codex" &&
    prompt.startsWith("[messenger-final-then-steer]")
  ) {
    const turnId = active.turnId;
    const sendFinal = (text) =>
      messengerCall(nativeId, randomUUID(), { text, final: true });
    const fail = (error) => {
      record("messenger-test-error", { message: error.message });
      complete();
    };
    const verify = async () => {
      await sendFinal("Initial result");
      record("messenger-initial-final", { turnId });
      const finish = async () => {
        if (active?.turnId !== turnId) return;
        if (!configuration().completeMessengerAfterSteer) {
          later(() => void finish().catch(fail), 20);
          return;
        }
        const first = messengerStop(nativeId, turnId, false);
        record("messenger-stop-decision", {
          decision: first.decision ?? "allow",
        });
        if (first.decision === "block")
          await sendFinal("Result covering the follow-up");
        const second = messengerStop(nativeId, turnId, true);
        record("messenger-stop-decision", {
          decision: second.decision ?? "allow",
        });
        text("Ordinary assistant output still visible");
        if (!configuration().holdMessengerAfterFinal) complete();
      };
      await finish();
    };
    void verify().catch(fail);
    return;
  }
  const messengerQuestion =
    /^\[messenger-(question|single|multiple)\] (.*)$/.exec(prompt);
  const media = configuration().messengerMedia;
  const messengerMedia =
    media && Object.hasOwn(media, prompt) ? media[prompt] : undefined;
  const messengerGroup =
    prompt === "[messenger-group]"
      ? configuration().messengerQuestionGroup
      : undefined;
  if (
    provider === "codex" &&
    (messengerQuestion || messengerMedia || messengerGroup)
  ) {
    const turnId = active.turnId;
    const [, format, title] = messengerQuestion ?? [];
    const question =
      format === "question"
        ? { kind: "text", prompt: title }
        : {
            kind: format,
            prompt: title,
            ...(configuration().messengerChoice ?? {
              options: [
                { id: "linux", label: "Linux" },
                { id: "mac", label: "macOS" },
              ],
              allowOther: true,
            }),
          };
    const tool = {
      id: randomUUID(),
      type: "mcpToolCall",
      server: "cod_messenger",
      tool: "send_message",
      status: "inProgress",
      arguments:
        messengerMedia ??
        (messengerGroup
          ? { questions: messengerGroup }
          : { text: "Describe the selected platform.", question }),
    };
    text("Ordinary assistant output still visible");
    active.turn.items.push(tool);
    persist();
    notify("item/started", { threadId: nativeId, turnId, item: tool });
    void messengerCall(nativeId, tool.id, tool.arguments)
      .then(
        async (result) => {
          while (
            active?.turnId === turnId &&
            configuration().holdChatAnswerReceipt
          )
            await new Promise((resolve) => later(resolve, 20));
          if (active?.turnId !== turnId) return;
          tool.status = "completed";
          tool.result = result;
          persist();
          notify("item/completed", { threadId: nativeId, turnId, item: tool });
          if (messengerMedia && configuration().messengerExplicitOnly) {
            text("Ordinary provider narration after answering");
            const installed = configuration().installedMessengerStop === true;
            const first = messengerStop(nativeId, turnId, false, installed);
            record("messenger-stop-decision", {
              decision: first.decision ?? "allow",
            });
            if (first.decision === "block")
              await messengerCall(nativeId, randomUUID(), {
                text: "The invented chart choice is saved.",
                final: true,
              });
            const second = messengerStop(nativeId, turnId, true, installed);
            record("messenger-stop-decision", {
              decision: second.decision ?? "allow",
            });
          } else {
            if (messengerQuestion || messengerGroup)
              record("messenger-fixture-answered", {
                messageId: result.structuredContent.messageId,
                answer: result.structuredContent.answer,
              });
            text("Explicit tool answer received");
          }
          complete();
        },
        (error) => {
          if (active?.turnId !== turnId) return;
          if (messengerMedia) record("messenger-media-rejected", { prompt });
          tool.status = "failed";
          tool.error = { message: error.message };
          persist();
          notify("item/completed", { threadId: nativeId, turnId, item: tool });
          complete();
        },
      )
      .catch((error) => {
        record("messenger-test-error", { message: error.message });
        if (active?.turnId === turnId) complete();
      });
    return;
  }
  if (provider === "codex" && prompt.startsWith("Cod question answer:")) {
    if (configuration().holdMessengerAnswerContinuation) return;
    text("Recovered messenger answer received");
    complete();
    return;
  }
  if (provider === "codex" && prompt.startsWith("[async-question]")) {
    const turnId = active.turnId;
    const questions = [
      { title: "Which test environment?", options: ["Staging", "Preview"] },
      {
        title: "Where should the test report go?",
        options: ["Project", "Skip"],
      },
    ];
    const item = {
      id: "questions-" + turnId,
      type: "agentMessage",
      phase: "commentary",
      questions,
      text: questions
        .map(({ title, options }) =>
          [title, ...options.map((label) => "- " + label)].join("\n"),
        )
        .join("\n\n"),
    };
    active.turn.items.push(item);
    persist();
    notify("item/completed", { threadId: nativeId, turnId, item });
    const finish = () => {
      if (!active || active.turnId !== turnId) return;
      if (configuration().asyncQuestionHold) later(finish, 30);
      else complete();
    };
    later(finish, 100);
    return;
  }
  if (
    provider === "codex" &&
    prompt.startsWith("<send_user_message_question_reply>")
  ) {
    later(() => {
      text("Answer recorded.");
      complete();
    }, 100);
    return;
  }
  if (provider === "codex" && prompt.startsWith("[latency-fixture]")) {
    const { latencyChunks = 105 } = configuration();
    const item = {
      id: "latency-" + active.turnId,
      type: "agentMessage",
      phase: prompt.includes("move-to-final") ? undefined : "final_answer",
      text: "",
    };
    active.turn.items.push(item);
    const turnId = active.turnId;
    const quietBeforeOutput = configuration().pauseLatencyAfter === 0;
    const announce = () =>
      notify("item/started", { threadId: nativeId, turnId, item });
    if (!quietBeforeOutput) announce();
    const finish = () => {
      if (configuration().holdLatencyCompletion) {
        later(finish, 30);
        return;
      }
      notify("item/completed", { threadId: nativeId, turnId, item });
      const final = configuration().latencyMessengerFinal;
      if (!final) {
        complete();
        return;
      }
      const callId = randomUUID();
      const tool = {
        id: callId,
        type: "mcpToolCall",
        server: "cod_messenger",
        tool: "send_message",
      };
      notify("item/started", { threadId: nativeId, turnId, item: tool });
      void messengerCall(nativeId, callId, { text: final, final: true }).then(
        (answer) => {
          notify("item/completed", {
            threadId: nativeId,
            turnId,
            item: {
              ...tool,
              status: "completed",
              result: { content: answer.content },
            },
          });
          complete();
        },
        (error) => {
          record("messenger-test-error", { message: error.message });
          complete();
        },
      );
    };
    let step = 0;
    const tick = () => {
      if (configuration().pauseLatencyAfter === step) {
        later(tick, 30);
        return;
      }
      if (quietBeforeOutput && step === 0) announce();
      const delta = `inventedstream-${++step}-${Date.now()}; `;
      item.text += delta;
      notify("item/agentMessage/delta", {
        threadId: nativeId,
        turnId,
        itemId: item.id,
        delta,
      });
      if (step < latencyChunks) later(tick, 50);
      else finish();
    };
    later(tick, 150);
    return;
  }
  if (provider === "codex" && configuration().backgroundActivity) {
    const turnId = active.turnId;
    const child = "invented-child";
    const command = {
      type: "commandExecution",
      id: "invented-shell",
      command: "echo test checks",
      status: "inProgress",
    };
    notify("item/completed", {
      threadId: nativeId,
      turnId,
      item:
        configuration().backgroundActivity === "legacy"
          ? {
              type: "collabAgentToolCall",
              tool: "spawnAgent",
              status: "completed",
              id: "spawn-child",
              senderThreadId: nativeId,
              receiverThreadIds: [child],
              agentsStates: { [child]: { status: "pendingInit" } },
            }
          : {
              type: "subAgentActivity",
              id: "spawn-child",
              kind: "started",
              agentThreadId: child,
              agentPath: "/root/checker",
            },
    });
    notify("item/started", {
      threadId: "unrelated-thread",
      turnId,
      item: { ...command, command: "unrelated work" },
    });
    notify("item/started", {
      threadId: child,
      turnId: "child-turn",
      item: command,
    });
    if (configuration().backgroundActivity === "legacy") {
      const rootCommand = {
        ...command,
        id: "invented-root-shell",
        command: "echo parent check",
      };
      notify("item/started", { threadId: nativeId, turnId, item: rootCommand });
    }
    text("Tests are running in the background.");
    finishWithExplicitPost(configuration().messengerActivityFinal);
    return;
  }
  if (provider === "codex" && prompt.startsWith("[collab-details]")) {
    const { turnId, turn } = active;
    const child = "invented-collaboration-child";
    const publish = (item, method = "item/completed") => {
      if (!turn.items.includes(item)) turn.items.push(item);
      persist();
      notify(method, { threadId: nativeId, turnId, item });
    };
    const call = (tool, status, fields = {}) => ({
      id: `collab-${tool}-${turnId}`,
      type: "collabAgentToolCall",
      tool,
      status,
      senderThreadId: nativeId,
      receiverThreadIds: [child],
      agentsStates: {},
      ...fields,
    });
    publish(call("spawnAgent", "completed"));
    const message = call("sendInput", "inProgress");
    publish(message, "item/started");
    const continueTurn = () => {
      if (active?.turnId !== turnId) return;
      if (!configuration().showMixedCollaboration) {
        later(continueTurn, 30);
        return;
      }
      Object.assign(message, {
        status: "failed",
        error: "Invented agent call rejected",
      });
      publish(message);
      publish({
        id: `ordinary-tool-${turnId}`,
        type: "commandExecution",
        command: "echo invented ordinary tool",
        status: "completed",
      });
      publish(call("wait", "completed"));
      const finish = () => {
        if (active?.turnId !== turnId) return;
        if (!configuration().finishCollaboration) later(finish, 30);
        else {
          text("Invented final reply");
          finishWithExplicitPost(configuration().messengerActivityFinal);
        }
      };
      later(finish, 30);
    };
    later(continueTurn, 30);
    return;
  }
  if (configuration().finalOnly) {
    later(() => {
      text(`DONE ${prompt}`);
      complete();
    }, 100);
    return;
  }
  if (prompt.includes("[move-workspace]")) {
    later(() => {
      text(
        "Preparing the review before moving this conversation.\n",
        false,
        "commentary",
      );
      void moveConversation(configuration, (event, data) =>
        record(event, { nativeId, ...data }),
      )
        .then((target) => {
          text(`Moved this same conversation to ${target}. Turn continued.`);
          complete();
        })
        .catch((error) => {
          text(`FIXTURE_ACTION_FAILED: ${error.message}`);
          complete();
        });
    }, 100);
    return;
  }
  if (prompt.includes("[crash]")) {
    later(() => process.exit(23), 200);
    return;
  }
  later(async () => {
    text("FOREIGN_OUTPUT", true);
    if (configuration().narrative)
      text(configuration().narrative, false, "commentary");
    const workCommentary = configuration().workCommentary;
    text(workCommentary ?? `STREAM ${prompt}\n`, false, "commentary");
    const workPlan =
      provider === "codex" ? configuration().workPlan : undefined;
    if (workPlan) {
      const { turnId } = active;
      const plan = [
        { step: workPlan[0], status: "inProgress" },
        { step: "Invented pending step", status: "pending" },
      ];
      const update = {
        threadId: nativeId,
        turnId,
        explanation: "Invented plan explanation",
        plan,
      };
      notify("turn/plan/updated", {
        ...update,
        turnId: "invented-foreign-turn",
        plan: [{ step: "Invented stale step", status: "completed" }],
      });
      notify("item/completed", {
        threadId: nativeId,
        turnId,
        item: {
          id: "invented-private-reasoning",
          type: "reasoning",
          summary: ["Invented private summary"],
          content: ["Invented private reasoning"],
        },
      });
      notify("turn/plan/updated", update);
    }
    const tool = {
      id: `fixture-tool-${active.turnId}`,
      type: "commandExecution",
      command: configuration().foregroundCommand ?? "echo invented-tool",
      status: "inProgress",
    };
    active.turn.items.push(tool);
    persist();
    if (provider === "codex")
      notify("item/started", {
        threadId: nativeId,
        turnId: active.turnId,
        item: tool,
      });
    else
      notify("session/update", {
        sessionId: nativeId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: tool.id,
          title: "invented-tool",
          status: "pending",
        },
      });
    if (provider === "codex") {
      const { commentaryBetweenTools, messengerBetweenTools } = configuration();
      if (commentaryBetweenTools)
        text(commentaryBetweenTools, false, "commentary");
      if (messengerBetweenTools) {
        const turnId = active.turnId;
        try {
          const callId = randomUUID();
          const item = {
            id: callId,
            type: "mcpToolCall",
            server: "cod_messenger",
            tool: "send_message",
          };
          const detached = Boolean(process.env.COD_MESSENGER_STOP_SOCKET);
          if (detached)
            notify("item/started", { threadId: nativeId, turnId, item });
          const answer = await messengerCall(nativeId, callId, {
            text: messengerBetweenTools,
          });
          if (detached)
            notify("item/completed", {
              threadId: nativeId,
              turnId,
              item: {
                ...item,
                status: "completed",
                result: { content: answer.content },
              },
            });
        } catch (error) {
          record("messenger-test-error", { message: error.message });
        }
        if (active?.turnId !== turnId) return;
      }
      if (workPlan) {
        notify("turn/plan/updated", {
          threadId: nativeId,
          turnId: active.turnId,
          plan: [
            { step: workPlan[0], status: "completed" },
            { step: workPlan[1], status: "inProgress" },
          ],
        });
      }
      if (workCommentary) {
        text("Invented partial response", false, "partial_answer");
        text("Invented final response", false, "final_answer");
        text("Invented interactive status", false, "commentary", true);
        text("Invented hidden child commentary", true, "commentary");
      }
      if (configuration().backgroundMcpResults) {
        const { turn, turnId } = active;
        for (const isError of [false, true]) {
          const item = {
            id: `invented-background-mcp-${isError}-${turnId}`,
            type: "mcpToolCall",
            server: "invented_background",
            tool: "invented_lookup",
            status: "completed",
            result: {
              isError,
              content: [
                {
                  type: "text",
                  text: isError
                    ? "Invented lookup rejected"
                    : "Invented lookup ready",
                },
              ],
            },
          };
          turn.items.push(item);
          notify("item/completed", { threadId: nativeId, turnId, item });
        }
      }
      for (let index = 0; index < (configuration().extraTools ?? 0); index++) {
        const extra = {
          id: `fixture-extra-${active.turnId}-${index}`,
          type: "commandExecution",
          command:
            configuration().toolCommands?.[index] ??
            `echo invented-extra-${index}`,
          status: configuration().failExtraTool ? "failed" : "completed",
          aggregatedOutput: configuration().failExtraTool
            ? "Invented tool failed: fixture permission denied"
            : `Fixture detail ${index}`,
        };
        active.turn.items.push(extra);
        notify("item/started", {
          threadId: nativeId,
          turnId: active.turnId,
          item: extra,
        });
        notify("item/completed", {
          threadId: nativeId,
          turnId: active.turnId,
          item: extra,
        });
      }
      if (configuration().completeForegroundCommand) {
        tool.status = "completed";
        notify("item/completed", {
          threadId: nativeId,
          turnId: active.turnId,
          item: tool,
        });
      }
      persist();
    }
    if (prompt.includes("[approve]")) {
      if (provider === "codex" && configuration().permissionHook)
        execFileSync(
          process.execPath,
          [
            path.join(
              process.env.CODEX_HOME,
              "cod-integration/status-hook.mjs",
            ),
            "codex",
          ],
          {
            input: JSON.stringify({
              hook_event_name: "PermissionRequest",
              session_id: nativeId,
              turn_id: active.turnId,
            }),
          },
        );
      // Only the final request completes this fixture turn.
      if (provider === "codex" && prompt.includes("[overlap]"))
        write({
          id: "earlier-" + active.permissionId,
          method: "item/commandExecution/requestApproval",
          params: {
            threadId: nativeId,
            turnId: active.turnId,
            itemId: "earlier-" + tool.id,
            command: "echo invented-earlier-tool",
          },
        });
      write({
        id: active.permissionId,
        method:
          provider === "codex"
            ? "item/commandExecution/requestApproval"
            : "session/request_permission",
        params:
          provider === "codex"
            ? {
                threadId: nativeId,
                turnId: active.turnId,
                itemId: tool.id,
                command: "echo invented-tool",
              }
            : {
                sessionId: nativeId,
                toolCall: {
                  toolCallId: tool.id,
                  title: "invented-tool",
                },
                options: [
                  {
                    optionId: "allow-once",
                    name: "Allow once",
                    kind: "allow_once",
                  },
                  { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
              },
      });
    } else if (!prompt.includes("[hold]"))
      later(() => {
        if (configuration().interactiveQuestion)
          text(
            "Should the report include archived rows?",
            false,
            "commentary",
            true,
          );
        if (!configuration().noFinalReply) text(`DONE ${prompt}`);
        finishWithExplicitPost(configuration().messengerActivityFinal);
      }, configuration().finalDelayMs ?? 500);
  }, configuration().streamDelayMs ?? 200);
}
