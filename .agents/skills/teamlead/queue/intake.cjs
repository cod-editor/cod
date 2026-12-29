const { randomUUID } = require("node:crypto");
const {
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} = require("node:fs");
const path = require("node:path");

const { decisions, related, references } = require("./decisions.cjs");
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const promptCue = "Review pending prompts with the Teamlead intake command";
const prefix = (thread) => "prompt-" + thread + "-";

// A steer shares its turn ID. Give each submission its own receipt so
// acknowledging a prior prompt cannot clear a concurrent one.
function recordPrompt(dir, thread, topic) {
  const ids = related(decisions(path.resolve(dir, "../..")), topic);
  const name = [randomUUID(), ...ids].join(".");
  writeFileSync(path.join(dir, prefix(thread) + name), "", {
    flag: "wx",
    mode: 0o600,
  });
}

function receipts(dir, thread) {
  const start = prefix(thread);
  const receipts = new Map();
  for (const file of readdirSync(dir).sort()) {
    if (!file.startsWith(start)) continue;
    const [id, ...ids] = file.slice(start.length).split(".");
    if (
      uuid.test(id) &&
      ids.length <= 3 &&
      ids.every((value) => /^[a-f0-9]{32}$/.test(value))
    )
      receipts.set(id, { file, ids });
  }
  return receipts;
}

function pending(dir, thread) {
  // Preserve existing timer keys without exposing the matched notes.
  return [...receipts(dir, thread).keys()].map((id) => prefix(thread) + id);
}

function intake(dir, args, caller) {
  const thread = readFileSync(path.join(dir, "target-thread"), "utf8").trim();
  if (!uuid.test(thread) || (caller && caller !== thread))
    throw Error("wrong thread");
  const files = receipts(dir, thread);
  if (!args.length) {
    const index = decisions(path.resolve(dir, "../.."));
    return Array.from(files, ([id, { file, ids }]) =>
      [
        statSync(path.join(dir, file)).mtime.toISOString(),
        id,
        ...references(index, ids),
      ].join(" "),
    ).sort();
  }
  const [action, ...ids] = args;
  if (action !== "done" || !ids.length || !ids.every((id) => files.has(id)))
    throw Error("unknown prompt");
  for (const id of new Set(ids)) unlinkSync(path.join(dir, files.get(id).file));
  return [];
}

if (require.main === module) {
  try {
    if (process.argv.length === 3 && process.argv[2] === "lookup") {
      const index = decisions(path.resolve(__dirname, "../../../.."));
      for (const line of references(
        index,
        related(index, readFileSync(0, "utf8")),
      ))
        console.log(line);
    } else
      for (const line of intake(
        path.resolve(__dirname, "../../../../artifacts/teamlead-queue"),
        process.argv.slice(2),
        process.env.CODEX_THREAD_ID,
      ))
        console.log(line);
  } catch {
    console.error(
      "Verify the Teamlead binding and pending IDs. Usage: node intake.cjs [lookup | done ID ...]",
    );
    process.exitCode = 1;
  }
}
module.exports = { intake, pending, promptCue, recordPrompt, uuid };
