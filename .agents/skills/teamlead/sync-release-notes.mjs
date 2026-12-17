import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const start = "<!-- cod-next-release:start -->";
const end = "<!-- cod-next-release:end -->";
const repo = "cod-editor/cod";
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" });

export function upcomingNotes(changelog, published, preparing) {
  const sections = [...changelog.matchAll(/^## (.+?)\r?$/gm)];
  if (!sections.length) throw new Error("Missing changelog headings");
  let unreleased;
  for (const [i, section] of sections.entries()) {
    const version = section[1];
    const body = changelog
      .slice(section.index + section[0].length, sections[i + 1]?.index)
      .trim();
    if (version === "Unreleased") {
      unreleased = body;
      continue;
    }
    if (!/^\d+\.\d+\.\d+(-preview\.\d+)?$/.test(version))
      throw new Error("Unexpected changelog heading: " + version);
    if (published.includes("v" + version)) break;
    if (preparing && version !== preparing) break;
    if (!body) throw new Error("Empty release notes for " + version);
    return "## Next release · " + version + "\n\n" + body;
  }
  if (preparing && !unreleased)
    throw new Error("Missing draft notes for " + preparing);
  return (
    "## Next release" +
    (preparing ? " · " + preparing : "") +
    "\n\n" +
    (unreleased || "No upcoming release notes yet.")
  );
}

export function projectReadme(readme, notes) {
  if ([start, end].some((marker) => notes.includes(marker)))
    throw new Error("Reserved marker in release notes");
  const block = start + "\n" + notes + "\n" + end;
  if (!readme.includes(start) && !readme.includes(end))
    return block + (readme ? "\n\n" + readme : "\n");
  if (
    readme.split(start).length !== 2 ||
    readme.split(end).length !== 2 ||
    readme.indexOf(start) > readme.indexOf(end)
  )
    throw new Error("Ambiguous Next release markers in project README");
  return (
    readme.slice(0, readme.indexOf(start)) +
    block +
    readme.slice(readme.indexOf(end) + end.length)
  );
}

function sync() {
  const heads = gh(
    "api",
    "--paginate",
    "repos/" + repo + "/pulls?state=open&base=master&per_page=100",
    "--jq",
    '.[] | select(.head.repo.full_name == "cod-editor/cod" and (.head.ref | test("^release/[0-9]+[.][0-9]+[.][0-9]+(-preview[.][0-9]+)?$"))) | [.head.ref, .head.sha] | @tsv',
  ).trim();
  if (heads.includes("\n"))
    throw new Error("Multiple open release preparation branches");
  const [branch, sha] = heads.split("\t");
  const changelog = gh(
    "api",
    "-H",
    "Accept: application/vnd.github.raw+json",
    "repos/" + repo + "/contents/CHANGELOG.md?ref=" + (sha || "master"),
  );
  const published = gh(
    "api",
    "--paginate",
    "repos/" + repo + "/releases?per_page=100",
    "--jq",
    ".[] | select(.draft == false) | .tag_name",
  )
    .trim()
    .split("\n");
  const notes = upcomingNotes(changelog, published, branch.split("/")[1]);
  const project = ["1", "--owner", "cod-editor"];
  const read = () =>
    JSON.parse(gh("project", "view", ...project, "--format", "json")).readme;
  const before = read();
  const after = projectReadme(before, notes);
  if (after === before) return;
  if (read() !== before)
    throw new Error("Project README changed during sync. Retry.");
  gh("project", "edit", ...project, "--readme", after);
  if (read() !== after)
    throw new Error("Could not verify updated project README");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  sync();
