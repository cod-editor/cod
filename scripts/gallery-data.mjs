import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { lexer } from "marked";

const read = (path) =>
  readFileSync(new URL("../" + path, import.meta.url), "utf8");

export function galleryData() {
  const docs = {};
  for (const name of ["files", "chat", "workspaces", "interactions"]) {
    const table = lexer(read("docs/design/" + name + ".md")).find(
      (t) => t.type === "table",
    );
    if (!table) throw Error("Missing workflow table in " + name);
    docs[name] = table.rows.map((row) => row.map((cell) => cell.text));
  }
  const sources = {};
  // Keep the examples readable offline. Top-level declarations close at column zero.
  for (const file of [
    "ui-kit/primitives",
    "ui-kit/menu",
    "ui-kit/icons",
    "ui-kit/tooltip",
    "ui/search-list",
    "ui/dialogs",
    "ui/files",
    "ui/navigation-widths",
    "ui/action-feedback",
    "editor-highlight",
    "ui/form-field",
  ]) {
    const path = "src/" + file + ".ts",
      code = read(path);
    for (const match of code.matchAll(
      /^(?:export )?(?:async )?(?:function|class) (\w+)\b[^]*?^\}/gm,
    )) {
      sources[match[1]] = [
        path,
        code.slice(0, match.index).split("\n").length,
        match[0],
      ];
    }
  }
  let rev = "master";
  try {
    rev = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Source archives have no Git metadata.
  }
  return { docs, sources, rev };
}
