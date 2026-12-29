const { randomUUID } = require("node:crypto");
const {
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const path = require("node:path");

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const promptCue = "Review pending prompts with the Teamlead intake command";
const prefix = (thread) => "prompt-" + thread + "-";

// A steer shares its turn ID. Give each submission its own receipt so
// acknowledging a prior prompt cannot clear a concurrent one.
function recordPrompt(dir, thread) {
  writeFileSync(path.join(dir, prefix(thread) + randomUUID()), "", {
    flag: "wx",
    mode: 0o600,
  });
}

function pending(dir, thread) {
  const start = prefix(thread);
  return readdirSync(dir)
    .filter(
      (name) => name.startsWith(start) && uuid.test(name.slice(start.length)),
    )
    .sort();
}

function intake(dir, args, caller) {
  const thread = readFileSync(path.join(dir, "target-thread"), "utf8").trim();
  if (!uuid.test(thread) || (caller && caller !== thread))
    throw Error("wrong thread");
  const files = pending(dir, thread);
  if (!args.length) {
    return files
      .map(
        (file) =>
          statSync(path.join(dir, file)).mtime.toISOString() +
          " " +
          file.slice(prefix(thread).length),
      )
      .sort();
  }
  const [action, ...ids] = args;
  if (
    action !== "done" ||
    !ids.length ||
    !ids.every((id) => files.includes(prefix(thread) + id))
  )
    throw Error("unknown prompt");
  for (const id of new Set(ids))
    unlinkSync(path.join(dir, prefix(thread) + id));
  return [];
}

if (require.main === module) {
  try {
    for (const line of intake(
      path.resolve(__dirname, "../../../../artifacts/teamlead-queue"),
      process.argv.slice(2),
      process.env.CODEX_THREAD_ID,
    ))
      console.log(line);
  } catch {
    console.error(
      "Verify the Teamlead binding and pending IDs. Usage: node intake.cjs [done ID ...]",
    );
    process.exitCode = 1;
  }
}
module.exports = { intake, pending, promptCue, recordPrompt, uuid };
