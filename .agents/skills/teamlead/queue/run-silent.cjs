const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmdirSync,
  writeFileSync,
} = require("node:fs");
const { homedir } = require("node:os");
const path = require("node:path");
const { stopSignals } = require("./stop-attention.cjs");

const hour = 60 * 60 * 1000;
const interval = 4 * hour;
const quietPeriodMs = 10 * 60 * 1000;
const repository = "cod-editor/cod";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const oid = /^[0-9a-f]{40}$/;
const terminal = new Set([
  "SUCCESS",
  "FAILURE",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "CANCELLED",
  "SKIPPED",
]);
const issueNumber = (value) => Number.isSafeInteger(value) && value > 0;
const ownerName = (value) =>
  /^(Ada|Ilya|Iris|Leo|Mira|Nora)$/i.test(value ?? "");
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("COD_")),
);

// codctl uses /usr/bin/env node even when launchd starts this scanner by absolute path.
env.PATH = [path.dirname(process.execPath), env.PATH]
  .filter(Boolean)
  .join(path.delimiter);

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function save(file, value) {
  const partial = `${file}.${process.pid}.tmp`;
  const handle = openSync(partial, "wx", 0o600);
  try {
    writeFileSync(handle, `${JSON.stringify(value)}\n`);
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
  renameSync(partial, file);
  const directory = openSync(path.dirname(file), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}

function checkpoint(dir) {
  const value = readJson(path.join(dir, "continuation.json"));
  if (!value || !Array.isArray(value.checkpoints))
    throw new Error("invalid-continuation");
  return value;
}

function jsonCommand(program, args, maxBuffer = 16 * 1024 * 1024) {
  const result = spawnSync(program, args, {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer,
    env,
  });
  if (result.status !== 0 || result.error)
    throw new Error("command-unavailable");
  return JSON.parse(result.stdout);
}

function scan(now, local) {
  const board = jsonCommand("gh", [
    "project",
    "item-list",
    "1",
    "--owner",
    "cod-editor",
    "--format",
    "json",
    "--limit",
    "500",
  ]);
  const issues = jsonCommand("gh", [
    "issue",
    "list",
    "--repo",
    repository,
    "--state",
    "open",
    "--limit",
    "200",
    "--json",
    "number,updatedAt,labels",
  ]);
  const pulls = jsonCommand("gh", [
    "pr",
    "list",
    "--repo",
    repository,
    "--state",
    "open",
    "--limit",
    "100",
    "--json",
    "number,headRefOid,isDraft,statusCheckRollup,closingIssuesReferences",
  ]);
  if (
    !Array.isArray(board.items) ||
    board.items.length !== board.totalCount ||
    !Array.isArray(issues) ||
    issues.length >= 200 ||
    !Array.isArray(pulls) ||
    pulls.length >= 100
  )
    throw new Error("incomplete-scan");
  return signals(now, local, board.items, issues, pulls);
}

function signals(now, local, board, issues, pulls) {
  const paused = new Set(
    local.checkpoints
      .filter((entry) => entry.paused)
      .map((entry) => entry.issue),
  );
  const active = new Map();
  const output = [];
  const todos = new Set();
  for (const item of board) {
    const { content, status } = item;
    if (
      content?.type !== "Issue" ||
      content.repository !== repository ||
      !issueNumber(content.number) ||
      paused.has(content.number) ||
      !["Todo", "In Progress", "Blocked"].includes(status)
    )
      continue;
    const issue = issues.find(({ number }) => number === content.number);
    if (!issue) continue;
    if (status === "Todo") {
      if (!todos.has(issue.number))
        output.push({ type: "idle-with-todo", issue: issue.number });
      todos.add(issue.number);
      continue;
    }
    const owners = new Map();
    for (const { name } of issue.labels) {
      const owner = /^agent: (.+)$/i.exec(name)?.[1];
      if (ownerName(owner)) owners.set(owner.toLowerCase(), owner);
    }
    if (owners.size !== 1) {
      if (status === "In Progress")
        output.push({ type: "active-owner-conflict", issue: issue.number });
      continue;
    }
    const [owner] = owners.values();
    active.set(issue.number, { ...issue, owner, status });
  }
  const hasPull = new Set();
  for (const pull of pulls) {
    const linked = pull.closingIssuesReferences
      .filter(
        (link) =>
          `${link.repository?.owner?.login}/${link.repository?.name}` ===
          repository,
      )
      .map(({ number }) => number);
    const scope = linked.filter(
      (number) => active.get(number)?.status === "In Progress",
    );
    for (const number of linked) hasPull.add(number);
    if (
      !issueNumber(pull.number) ||
      !oid.test(pull.headRefOid) ||
      pull.isDraft ||
      !scope.length
    )
      continue;
    const gates = pull.statusCheckRollup.filter(
      (entry) => entry.name === "e2e" && entry.workflowName === "Check",
    );
    if (
      gates.length !== 1 ||
      gates[0].status !== "COMPLETED" ||
      !terminal.has(gates[0].conclusion)
    )
      continue;
    const gate = gates[0];
    if (["CANCELLED", "SKIPPED"].includes(gate.conclusion)) continue;
    const failed = gate.conclusion === "SUCCESS" ? [] : [gate.name];
    output.push({
      type: "check-finished",
      pull: pull.number,
      head: pull.headRefOid,
      status: failed.length ? "failed" : "passed",
      failed,
      issues: scope.sort((a, b) => a - b),
    });
  }
  for (const issue of active.values()) {
    const updated = Date.parse(issue.updatedAt);
    if (issue.status === "Blocked") {
      output.push({
        type: "issue-blocked",
        issue: issue.number,
        owner: issue.owner,
      });
    } else if (
      !hasPull.has(issue.number) &&
      Number.isFinite(updated) &&
      now - updated >= interval
    ) {
      output.push({
        type: "stale-active-issue",
        issue: issue.number,
        owner: issue.owner,
        since: issue.updatedAt,
      });
    }
  }
  return output;
}

function confirmStopSignal(signal) {
  const issue = jsonCommand("gh", [
    "issue",
    "view",
    String(signal.issue),
    "--repo",
    repository,
    "--json",
    "number,state,labels,projectItems",
  ]);
  return (
    issue.number === signal.issue &&
    issue.state === "OPEN" &&
    issue.labels.some(({ name }) => name === `agent: ${signal.owner}`) &&
    issue.projectItems.some(
      ({ title, status }) => title === "Cod" && status?.name === "In Progress",
    )
  );
}

function key(signal) {
  const hash = createHash("sha256")
    .update(JSON.stringify(signal))
    .digest("hex");
  return signal.type === "active-owner-conflict" ? `ownership:${hash}` : hash;
}

async function execute({
  dir,
  seedOnly,
  now = Date.now(),
  readBoard = scan,
  ready,
  send,
  targetThread,
  confirmAttention = confirmStopSignal,
}) {
  const lock = path.join(dir, "silent-scan.lock");
  const statePath = path.join(dir, "silent-scan-state.json");
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if (error.code === "EEXIST") return "scan-locked";
    throw error;
  }
  try {
    const local = checkpoint(dir);
    if (local.paused !== false) return "paused";
    let state = readJson(statePath);
    if (
      state &&
      (state.version !== 1 ||
        !Array.isArray(state.observed) ||
        !Array.isArray(state.pending) ||
        !Array.isArray(state.attempted) ||
        !Number.isFinite(state.scannedAt))
    )
      throw new Error("invalid-state");
    if (!state || seedOnly || now - state.scannedAt >= interval) {
      const current = readBoard(now, local);
      const observed = current
        .filter(({ type }) => !seedOnly || type !== "active-owner-conflict")
        .map(key);
      // Allow a new Todo stay only after a scan observed the previous stay end.
      const returning = new Set(
        current
          .filter(
            (item) =>
              item.type === "idle-with-todo" &&
              !state?.observed.includes(key(item)),
          )
          .map(key),
      );
      const attempted = (state?.attempted ?? []).filter(
        (id) =>
          !returning.has(id) &&
          (!id.startsWith("ownership:") || observed.includes(id)),
      );
      const pending = seedOnly
        ? []
        : current.filter((item) => {
            const id = key(item);
            if (!state) return item.type === "active-owner-conflict";
            return (
              !attempted.includes(id) &&
              (!state.observed.includes(id) ||
                state.pending.some((prior) => key(prior) === id))
            );
          });
      state = {
        ...state,
        version: 1,
        scannedAt: now,
        observed,
        pending,
        attempted,
      };
      save(statePath, state);
      if (seedOnly) return "quiet";
    }
    const marked = (current) =>
      targetThread ? stopSignals(dir, current, targetThread, now) : [];
    const due = (entries) =>
      entries.filter((signal) => !state.attempted.includes(key(signal)));
    if (!state.pending.length && !due(marked(local)).length) return "quiet";
    if (!(await ready())) return "target-unavailable";
    const latest = checkpoint(dir);
    if (latest.paused !== false) return "paused";
    const paused = new Set(
      latest.checkpoints
        .filter((entry) => entry.paused)
        .map((entry) => entry.issue),
    );
    const stopChecks = marked(latest);
    for (const item of state.pending) {
      if (item.type === "idle-with-todo" && paused.has(item.issue))
        state.observed = state.observed.filter((id) => id !== key(item));
    }
    const deliver = state.pending.filter(
      (item) =>
        !paused.has(item.issue) &&
        !item.issues?.some((issue) => paused.has(issue)) &&
        !(
          item.type === "stale-active-issue" &&
          stopChecks.some(({ issue }) => issue === item.issue)
        ),
    );
    const needsBoard = (type) =>
      ["idle-with-todo", "active-owner-conflict"].includes(type);
    if (deliver.some(({ type }) => needsBoard(type))) {
      const current = new Set(readBoard(now, latest).map(key));
      for (let index = deliver.length - 1; index >= 0; index--) {
        if (
          needsBoard(deliver[index].type) &&
          !current.has(key(deliver[index]))
        ) {
          state.observed = state.observed.filter(
            (id) => id !== key(deliver[index]),
          );
          deliver.splice(index, 1);
        }
      }
    }
    for (const signal of due(stopChecks)) {
      if (confirmAttention(signal)) deliver.push(signal);
      else state.attempted.push(key(signal));
    }
    state.pending = [];
    if (!deliver.length) {
      save(statePath, state);
      return "quiet";
    }
    const event = {
      type: "teamlead.scheduler.v1",
      repo: repository,
      signals: deliver,
    };
    const id = key(event);
    state.attempted.push(...deliver.map(key));
    state.lastDelivery = { id, status: "attempted", at: now };
    // Persist the claim first. A dropped reply or crash must never replay an event.
    save(statePath, state);
    const accepted = await send({ ...event, id });
    state.lastDelivery.status = accepted ? "accepted" : "unconfirmed";
    save(statePath, state);
    return state.lastDelivery.status;
  } finally {
    rmdirSync(lock);
  }
}

function codReadiness(conversation, native) {
  const ctx = jsonCommand("codctl", [
    "context",
    "--conversation",
    conversation,
  ]);
  if (
    ctx.location !== "local" ||
    ctx.conversation?.nativeId !== native ||
    ctx.conversation?.id !== conversation ||
    ctx.conversation?.provider !== "codex"
  )
    return "cod-target-mismatch";
  if (ctx.conversation.status !== "ready") return "cod-conversation-busy";
  // The installed CLI returns the whole conversation and caps replies at 128 MiB.
  const state = jsonCommand(
    "codctl",
    ["conversation", "inspect", "--id", conversation],
    128 * 1024 * 1024,
  );
  const last = state.turns?.at(-1);
  const activity = Date.parse(
    last?.finishedAt ?? state.taskStatusUpdatedAt ?? "",
  );
  if (state.id !== conversation || state.nativeId !== native)
    return "cod-target-mismatch";
  if (state.status !== "ready" || (last && !last.finishedAt))
    return "cod-conversation-busy";
  if (Number.isFinite(activity) && Date.now() - activity < quietPeriodMs)
    return "cod-quiet-period";
  if (["working", "waiting", "review"].includes(state.taskStatus))
    return "cod-task-active";
  if (state.queuePaused || state.queuedMessages?.length)
    return "cod-queue-pending";
  if (state.pendingPermissions?.length || state.reservedQuestionAnswers?.length)
    return "cod-response-pending";
  if (state.transfer || state.handoffTerminalId)
    return "cod-controller-changing";
  return "ready";
}

// Installed Cod has its own controller. Retain the native daemon's separate
// queued-message quiet gate, and also validate the authoritative Cod state.
function getThreadReadiness(threadId) {
  const { Agent, WebSocket } = require("undici");
  const socketPath = path.join(
    homedir(),
    ".codex",
    "app-server-control",
    "app-server-control.sock",
  );
  const agent = new Agent({ connect: { socketPath } });
  const socket = new WebSocket("ws://localhost/", { dispatcher: agent });
  const send = (message) => socket.send(JSON.stringify(message));
  let timeout;

  return new Promise((resolve) => {
    timeout = setTimeout(() => resolve("daemon-timeout"), 8000);
    socket.addEventListener("open", () =>
      send({
        id: 1,
        method: "initialize",
        params: {
          clientInfo: { name: "cod-teamlead-queue", version: "1" },
          capabilities: { experimentalApi: true },
        },
      }),
    );
    socket.addEventListener("error", () => resolve("daemon-unavailable"));
    socket.addEventListener("close", () => resolve("daemon-unavailable"));
    socket.addEventListener("message", ({ data }) => {
      try {
        const reply = JSON.parse(data);
        if (!reply.id) return;
        if (reply.error) return resolve("thread-unavailable");
        if (reply.id === 1) {
          send({ method: "initialized" });
          send({
            id: 2,
            method: "thread/queue/list",
            params: { threadId, limit: 1 },
          });
        } else if (reply.id === 2) {
          if (reply.result.data.length || reply.result.nextCursor)
            return resolve("already-queued");
          send({
            id: 3,
            method: "thread/read",
            params: { threadId, includeTurns: false },
          });
        } else if (reply.id === 3) {
          const { id, status, updatedAt } = reply.result.thread;
          if (id !== threadId || !Number.isFinite(updatedAt))
            return resolve("thread-unavailable");
          const idle = ["idle", "notLoaded"].includes(status.type);
          const quiet = Date.now() - updatedAt * 1000 >= quietPeriodMs;
          resolve(
            idle ? (quiet ? "ready" : "native-quiet-period") : "thread-busy",
          );
        }
      } catch {
        resolve("unexpected-daemon-response");
      }
    });
  }).finally(async () => {
    clearTimeout(timeout);
    socket.close();
    await agent.destroy();
  });
}

async function main() {
  const [, , action, dir] = process.argv;
  if (
    !["--seed-only", "--run"].includes(action) ||
    !dir ||
    !path.isAbsolute(dir)
  )
    throw new Error(
      "usage: node run-silent.cjs --seed-only|--run /absolute/checkpoint-directory",
    );
  const seedOnly = action === "--seed-only";
  let conversation, native;
  if (!seedOnly) {
    conversation = readFileSync(
      path.join(dir, "target-conversation"),
      "utf8",
    ).trim();
    native = readFileSync(path.join(dir, "target-thread"), "utf8").trim();
    if (!uuid.test(conversation) || !uuid.test(native))
      throw new Error("invalid-target");
  }
  let readiness;
  const ready = async () => {
    try {
      readiness = await getThreadReadiness(native);
      if (readiness === "ready") readiness = codReadiness(conversation, native);
      return readiness === "ready";
    } catch {
      readiness = "readiness-read-failed";
      return false;
    }
  };
  const send = async (report) => {
    try {
      const result = jsonCommand("codctl", [
        "conversation",
        "send-tool-result",
        "--id",
        conversation,
        "--name",
        "teamlead_scheduler",
        "--output",
        JSON.stringify(report),
      ]);
      return (
        result.id === conversation &&
        result.status === "accepted" &&
        typeof result.nativeTurnId === "string"
      );
    } catch {
      return false;
    }
  };
  const status = await execute({
    dir,
    seedOnly,
    ready,
    send,
    targetThread: native,
  });
  console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      status,
      reason: status === "target-unavailable" ? readiness : undefined,
    }),
  );
}

module.exports = { execute, signals };
if (require.main === module)
  main().catch(() => {
    console.log(
      JSON.stringify({ at: new Date().toISOString(), status: "unavailable" }),
    );
    process.exitCode = 1;
  });
