const { spawnSync } = require("node:child_process");
const {
  openSync,
  closeSync,
  readFileSync,
  writeFileSync,
  renameSync,
} = require("node:fs");
const path = require("node:path");
const { promptCue } = require("./intake.cjs");
const {
  cues,
  intakeCue,
  readIssues,
  readPulls,
  gh,
  active,
  uuid,
  localState,
  context,
  timestamp,
} = require("./hook.cjs");

function cli(args) {
  const {
    COD_NODE_PATH: node,
    COD_CLI_PATH: script,
    COD_DATA_DIR,
    COD_SOCKET_PATH,
  } = process.env;
  if (
    ![node, script, COD_DATA_DIR, COD_SOCKET_PATH].every(
      (p) => p && path.isAbsolute(p),
    )
  )
    throw Error("missing Cod environment");
  const result = spawnSync(node, [script, "conversation", ...args], {
    encoding: "utf8",
    timeout: 20000,
    killSignal: "SIGKILL",
    maxBuffer: 128 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) throw Error("Cod unavailable");
  return JSON.parse(result.stdout);
}

function tick(dir, run, command) {
  const read = (name) => readFileSync(path.join(dir, name), "utf8").trim();
  const id = read("target-conversation"),
    thread = read("target-thread");
  if (!uuid.test(id) || !uuid.test(thread)) throw Error("invalid target");
  const state = () => {
    if (read("target-conversation") !== id) return;
    const local = localState(dir, thread);
    if (local?.invalid) throw Error("invalid checkpoints");
    return local;
  };
  if (!state()) return;
  const file = path.join(dir, "monitor.json");
  const save = (data) => {
    writeFileSync(
      file + ".tmp",
      JSON.stringify({ id, thread, ...data }) + "\n",
      { mode: 0o600, flush: true },
    );
    renameSync(file + ".tmp", file);
  };
  let previous;
  try {
    previous = JSON.parse(read("monitor.json"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (
    previous !== undefined &&
    (previous?.pending !== false || !Array.isArray(previous.cues))
  )
    throw Error("unverified receipt");

  const issues = readIssues(run);
  const pulls = issues.some((i) => active.test(i.status))
    ? readPulls(run)
    : new Map();
  const local = state();
  if (!local) return;
  const now = Date.now();
  const keys = new Map();
  const retryable = new Set();
  for (const key of local.prompts) keys.set(key, promptCue);
  if (local.readyIntake) {
    keys.set(intakeCue, intakeCue);
    retryable.add(intakeCue);
  }
  for (const issue of issues) {
    const due = timestamp(
      local.checkpoints.find((c) => c.issue === issue.number)?.resume?.checkAt,
    );
    for (const cue of cues([issue], pulls, local, now)) {
      const revision = cue.includes("PR #")
        ? pulls.get(issue.number)?.head
        : due <= now
          ? due
          : null;
      const key = JSON.stringify([cue, revision]);
      keys.set(key, cue);
      if (
        issue.status === "Todo" ||
        (cue.startsWith("Reconcile active ") &&
          !pulls.get(issue.number)?.running)
      )
        retryable.add(key);
    }
  }
  const known = new Set(
    previous?.id === id && previous.thread === thread ? previous.cues : [],
  );
  // A receipt suppresses repeats while its work is being picked up. A
  // separate deadline per cue keeps unrelated arrivals from extending it.
  const retryAt = {};
  const fresh = [],
    retained = [];
  for (const key of keys.keys()) {
    const due = retryable.has(key) && (previous?.retryAt?.[key] ?? 0) <= now;
    if (fresh.length < 100 && (!known.has(key) || due)) {
      fresh.push(key);
      if (retryable.has(key)) retryAt[key] = now + 30 * 60_000;
    } else if (known.has(key)) {
      retained.push(key);
      if (retryable.has(key)) retryAt[key] = previous.retryAt?.[key];
    }
  }
  if (!fresh.length) {
    if (retained.length < known.size)
      save({ ...previous, cues: retained, retryAt });
    return;
  }
  const chat = command(["inspect", "--id", id]);
  if (chat.id !== id || chat.nativeId !== thread || chat.provider !== "codex")
    throw Error("wrong controller");
  if (
    chat.status !== "ready" ||
    chat.pendingPermissions?.length !== 0 ||
    chat.queuedMessages?.length ||
    chat.queuePaused ||
    chat.queueStopped ||
    chat.handoffTerminalId ||
    chat.transfer ||
    (chat.turns?.length && !chat.turns.at(-1).finishedAt)
  )
    return;
  if (JSON.stringify(state()) !== JSON.stringify(local)) return;
  const delivery = { cues: [...retained, ...fresh], retryAt };
  // A crash or lost response after this point requires native history review.
  save({ ...delivery, pending: true });
  const receipt = command([
    "send-tool-result",
    "--id",
    id,
    "--name",
    "teamlead_queue",
    "--output",
    context([...new Set(fresh.map((k) => keys.get(k)))]),
  ]);
  if (
    receipt?.id !== id ||
    receipt.status !== "accepted" ||
    typeof receipt.nativeTurnId !== "string" ||
    !receipt.nativeTurnId.trim()
  )
    throw Error("unverified receipt");
  save({ ...delivery, pending: false, nativeTurnId: receipt.nativeTurnId });
}

function monitor(dir, run = gh, command = cli) {
  const fd = openSync(dir, "r");
  try {
    // Linux flock remains held on the shared open directory until close.
    const lock = spawnSync("flock", ["-n", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
    if (lock.status === 75) return;
    if (lock.status !== 0) throw Error("cannot lock monitor");
    tick(dir, run, command);
  } finally {
    closeSync(fd);
  }
}

if (require.main === module) {
  try {
    monitor(
      process.argv[2] ??
        path.resolve(__dirname, "../../../../artifacts/teamlead-queue"),
    );
  } catch {
    console.error(
      "Teamlead check failed. Verify the binding, board access and monitor.json receipt before retrying.",
    );
    process.exitCode = 1;
  }
}
module.exports = { monitor };
