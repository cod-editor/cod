"use strict";

const {
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} = require("node:fs");
const path = require("node:path");

const checkpointFile = "continuation.json";
const markerFile = "stop-attention.json";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function read(dir, name) {
  try {
    return JSON.parse(readFileSync(path.join(dir, name), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function candidates(checkpoint) {
  if (checkpoint?.paused !== false) return [];
  return checkpoint.checkpoints.flatMap(({ issue, owner, paused, resume }) => {
    if (
      paused ||
      !Number.isSafeInteger(issue) ||
      issue < 1 ||
      typeof owner !== "string" ||
      !resume ||
      typeof resume.generation !== "string" ||
      !/^[a-zA-Z0-9._:-]{1,120}$/.test(resume.generation)
    )
      return [];
    if (!["ready", "waiting", "working"].includes(resume.state)) return [];
    const due = resume.state === "ready" ? 0 : Date.parse(resume.checkAt);
    if (!Number.isFinite(due)) return [];
    return [
      { issue, owner, generation: resume.generation, state: resume.state, due },
    ];
  });
}

function recordStop(dir, input) {
  const event = input?.hook_event_name;
  if (
    !["Stop", "Interrupt"].includes(event) ||
    !uuid.test(input?.session_id ?? "")
  )
    return false;
  const target = readFileSync(path.join(dir, "target-thread"), "utf8").trim();
  if (target !== input.session_id) return false;
  const checkpoint = event === "Stop" ? read(dir, checkpointFile) : undefined;
  if (event === "Stop" && !checkpoint) return false;
  const marked = candidates(checkpoint);
  const marker = { thread: target, checkpoints: marked };
  const existing = read(dir, markerFile);
  if (JSON.stringify(existing) === JSON.stringify(marker)) return false;
  if (!existing && !marked.length) return false;
  const output = path.join(dir, markerFile);
  const temporary = `${output}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(marker) + "\n", {
    mode: 0o600,
    flag: "wx",
  });
  try {
    renameSync(temporary, output);
  } catch (error) {
    unlinkSync(temporary);
    throw error;
  }
  return true;
}

function stopSignals(dir, checkpoint, target, now) {
  const marker = read(dir, markerFile);
  if (!marker || target !== marker.thread || !Array.isArray(marker.checkpoints))
    return [];
  return candidates(checkpoint)
    .filter(
      (entry) =>
        entry.due <= now &&
        marker.checkpoints.some(
          (marked) =>
            marked.issue === entry.issue &&
            marked.generation === entry.generation &&
            marked.owner === entry.owner &&
            marked.state === entry.state &&
            marked.due === entry.due,
        ),
    )
    .map(({ issue, owner, generation, state }) => ({
      type: state === "ready" ? "unclaimed-next-step" : "work-check-due",
      issue,
      owner,
      generation,
    }));
}

if (
  require.main === module &&
  process.env.COD_CONVERSATION_ID &&
  process.env.COD_SOCKET_PATH
) {
  try {
    const dir =
      process.argv[2] ??
      path.resolve(__dirname, "../../../../artifacts/teamlead-queue");
    if (!path.isAbsolute(dir))
      throw new Error("Expected an absolute checkpoint directory");
    recordStop(dir, JSON.parse(readFileSync(0, "utf8")));
  } catch (error) {
    // Preserve normal finalization even if a local checkpoint is unavailable.
    console.error(
      `Teamlead Stop checkpoint unavailable (${error.code ?? error.name})`,
    );
  }
  console.log("{}");
}

module.exports = { recordStop, stopSignals };
