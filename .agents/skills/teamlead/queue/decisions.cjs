const { createHash } = require("node:crypto");
const { readFileSync, lstatSync } = require("node:fs");
const path = require("node:path");

// Local reference material only. Never follow a note outside this checkout.
function notes(root, folder, file) {
  try {
    const dir = path.join(root, folder);
    const name = path.join(dir, file);
    if (lstatSync(dir).isDirectory() && lstatSync(name).isFile())
      return readFileSync(name, "utf8").replaceAll("\r", "");
  } catch {}
  return "";
}

function decisions(root) {
  const found = new Map();
  function add(scope, text) {
    if (!text || /^(?:superseded|retired)\b/i.test(text.replace(/^[* -]+/, "")))
      return;
    const id = createHash("sha256")
      .update(scope + "\n" + text)
      .digest("hex")
      .slice(0, 32);
    found.set(id, { scope, text });
  }
  for (const entry of notes(root, ".agents", "knowledge.md")
    .split(/^## /m)
    .slice(1))
    add("project", entry.trim());
  for (const section of notes(root, ".agent-chat", "preferences.md")
    .split(/^## /m)
    .slice(1)) {
    const [title, ...entries] = section.split("\n");
    const scope =
      title === "Stated preferences and their scope"
        ? "private preference"
        : title === "Patterns to test against future feedback"
          ? "private hypothesis"
          : null;
    if (scope)
      for (const entry of entries)
        if (/^(?:[-*+] )?\*\*/.test(entry)) add(scope, entry.trim());
  }
  return found;
}

// Index topical words, not conversational boilerplate or Markdown link targets.
const generic = new Set(
  "the this that there they their use how what does can not should when these are was please have for all with from and but you your into only work cod project same keep product move find see after before during new where why each changes change issue agent agents это как мне где для при или что".split(
    " ",
  ),
);
const aliases = [
  [/^фокус/, "focus"],
  [/^таблиц/, "table"],
  [/^вложени/, "attachment"],
  [/^(картинк|изображени)/, "image"],
  [/^отправ/, "sending"],
  [/^задач/, "task"],
  [/^reloading$/, "reload"],
];
function terms(text) {
  return (
    text
      .toLowerCase()
      .replace(/titlebar/g, "title bar")
      .replace(/\]\([^)]*\)/g, "]")
      .match(/#\d+|[\p{L}\d]{3,}/gu) ?? []
  )
    .filter((word) => !generic.has(word))
    .map((word) => {
      for (const [pattern, key] of aliases) if (pattern.test(word)) return key;
      return word.replace(/([^s])s$/, "$1");
    });
}

const ambiguous = new Set(
  "waiting send file chat workspace review markdown title action question error feedback".split(
    " ",
  ),
);

// Prefer titles and exact phrases. A repeated word counts once per note,
// and words shared across many notes carry less weight.
function related(index, topic) {
  const input = terms(topic.replace(/\[Image \d+\]/gi, " "));
  const query = new Set(input);
  const counts = new Map();
  const candidates = [];
  for (const [id, note] of index) {
    const words = terms(note.text);
    const hits = [...new Set(words)].filter((word) => query.has(word));
    if (!hits.length) continue;
    for (const word of hits) counts.set(word, (counts.get(word) ?? 0) + 1);
    const heading = new Set(terms(note.text.split(/\n|\*\*\s/)[0]));
    candidates.push({ id, hits, heading, words, scope: note.scope });
  }
  const results = [];
  for (const { id, hits, heading, words, scope } of candidates) {
    if (hits.length === 1 && ambiguous.has(hits[0])) continue;
    if (
      scope === "private hypothesis" &&
      !hits.some((word) => heading.has(word)) &&
      hits.length < 3
    )
      continue;
    let score = 0;
    for (const word of hits) {
      if (word.startsWith("#")) score += 100;
      else score += (heading.has(word) ? 4 : 1) / Math.sqrt(counts.get(word));
    }
    if (
      input.length > 1 &&
      (" " + words.join(" ") + " ").includes(" " + input.join(" ") + " ")
    )
      score += 3;
    if (score >= 2)
      results.push({ id, score, hypothesis: scope === "private hypothesis" });
  }
  results.sort((a, b) => a.hypothesis - b.hypothesis || b.score - a.score);
  // Suppress incidental mentions when a more specific decision matched.
  return results
    .filter((r) => r.score >= results[0].score * 0.6)
    .slice(0, 3)
    .map((r) => r.id);
}

function references(index, ids) {
  return ids
    .filter((id) => index.has(id))
    .map((id) => JSON.stringify(index.get(id)));
}
module.exports = { decisions, related, references };
