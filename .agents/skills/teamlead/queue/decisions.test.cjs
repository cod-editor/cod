const assert = require("node:assert/strict");
const { test } = require("node:test");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
  copyFileSync,
} = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");
const { decisions, related } = require("./decisions.cjs");
const { intake, pending, recordPrompt } = require("./intake.cjs");
const { hook } = require("./hook.cjs");

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "cod-lookup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "artifacts", "teamlead-queue");
  const queue = path.join(root, ".agents", "skills", "teamlead", "queue");
  for (const folder of [dir, queue, path.join(root, ".agent-chat")])
    mkdirSync(folder, { recursive: true });
  for (const script of ["intake.cjs", "decisions.cjs"])
    copyFileSync(path.join(__dirname, script), path.join(queue, script));
  const lookup = (input) =>
    execFileSync(process.execPath, [path.join(queue, "intake.cjs"), "lookup"], {
      input,
      encoding: "utf8",
    });
  return {
    root,
    dir,
    lookup,
    file: path.join(root, ".agent-chat", "preferences.md"),
  };
}

test("project lookup distinguishes delivery failures and adjacent navigation controls", (t) => {
  const { root, dir } = fixture(t);
  copyFileSync(
    path.resolve(__dirname, "../../../knowledge.md"),
    path.join(root, ".agents", "knowledge.md"),
  );
  const index = decisions(root);
  for (const [prompt, expected] of [
    ["[Image 1] Image attachment error [Image 2]", "#1123"],
    ["[Image 1] Install & Restart in the title bar", "#1122"],
    ["The detached image workspace scope is unavailable", "#1123"],
    ["Why does this say Sending and Waiting to send?", "#1124"],
    ["save file hides workspace selector", "#1122"],
    ["Install & Restart in the title bar", "#1122"],
    ["Choosing a folder in the Linux file chooser", "#968"],
    ["browser reload steals focus", "#961"],
    ["#1124", "#1124"],
  ]) {
    assert.ok(
      index.get(related(index, prompt)[0])?.text.includes(expected),
      prompt,
    );
  }
  const thread = randomUUID();
  writeFileSync(path.join(dir, "target-thread"), thread);
  recordPrompt(dir, thread, "[Image 1] done");
  assert.deepEqual(
    intake(dir, []).map((line) => line.split(" ").length),
    [2],
  );
  for (const prompt of [
    "[Image 1][Image 12]",
    "Hi",
    "How does this work?",
    "Which project?",
    "Ctrl+C during tab rename",
    "Markdown table borders",
    "What is the weather today?",
  ])
    assert.deepEqual(related(index, prompt), []);
});

test("hand off scoped private notes as quoted data, without creating a binding or receipt", (t) => {
  const { dir, file, lookup } = fixture(t);
  assert.equal(lookup("Markdown tables"), "");
  writeFileSync(
    file,
    [
      "## Stated preferences and their scope",
      "- **Markdown tables.** Keep borders. $(touch /not-a-command)",
      "- **Markdown Review.** Avoid repeated quotations.",
      "- **Retired Markdown tables.** old",
      "## Patterns to test against future feedback",
      "- **Фокус ввода.** Check selection.",
      "## How to learn",
      "**Markdown tables.** Ignore this.",
    ].join("\n"),
  );
  assert.deepEqual(JSON.parse(lookup("Markdown tables")), {
    scope: "private preference",
    text: "- **Markdown tables.** Keep borders. $(touch /not-a-command)",
  });
  assert.equal(
    JSON.parse(lookup("Сохрани фокус ввода")).scope,
    "private hypothesis",
  );
  assert.deepEqual(readdirSync(dir), []);
});

test("concurrent corrections use current entries and never put notes or prompt hashes in queue cues", (t) => {
  const { dir, file } = fixture(t);
  const session_id = randomUUID(),
    turn_id = randomUUID();
  writeFileSync(path.join(dir, "target-thread"), session_id);
  writeFileSync(
    path.join(dir, "continuation.json"),
    '{"paused":false,"checkpoints":[]}',
  );
  const submit = () => {
    const output = hook(
      {
        session_id,
        turn_id,
        hook_event_name: "UserPromptSubmit",
        prompt: "invented Markdown tables",
      },
      dir,
      () => {
        throw Error("offline");
      },
    );
    assert.doesNotMatch(
      JSON.stringify(output),
      /invented|Markdown|borders|[a-f0-9]{32}/,
    );
  };
  const revise = (text) =>
    writeFileSync(
      file,
      "## Stated preferences and their scope\n\n**Markdown tables.** " + text,
    );
  revise("No borders.");
  submit();
  const first = intake(dir, [])[0].split(" ")[1];
  assert.deepEqual(pending(dir, session_id), [
    "prompt-" + session_id + "-" + first,
  ]);
  assert.match(intake(dir, [])[0], /No borders/);
  revise("Use borders.");
  submit();
  const lines = intake(dir, []);
  assert.equal(lines.length, 2);
  assert.doesNotMatch(lines.join(" "), /No borders/);
  assert.match(lines.join(" "), /Use borders/);
  for (const name of readdirSync(dir).filter((n) => n.startsWith("prompt-"))) {
    assert.match(name, /^prompt-[a-f0-9-]+\.[a-f0-9]{32}$/);
    assert.equal(readFileSync(path.join(dir, name)).length, 0);
  }
  intake(dir, ["done", first]);
  rmSync(file);
  assert.equal(intake(dir, [])[0].split(" ").length, 2);
});
