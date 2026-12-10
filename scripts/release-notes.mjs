import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export const releaseNotesFile = "release-notes.md";
export const releaseVersion =
  /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-preview\.(0|[1-9][0-9]*))?$/;

export function changelogHeadings(text) {
  return [...text.matchAll(/^## ([^\r\n]+)\r?$/gm)];
}

export async function readReleaseNotes(changelog, version) {
  return extractReleaseNotes(await readFile(changelog, "utf8"), version);
}

export function extractReleaseNotes(changelogText, version) {
  const sections = changelogHeadings(changelogText);
  const matching = sections.filter((section) => section[1] === version);
  if (matching.length !== 1)
    throw new Error(
      `CHANGELOG.md must contain exactly one “## ${version}” section`,
    );
  const heading = matching[0];
  const next = sections[sections.indexOf(heading) + 1];
  const content = changelogText
    .slice(heading.index + heading[0].length, next?.index)
    .trim();
  if (!content) throw new Error(`CHANGELOG.md has no notes for ${version}`);
  return `${content}\n`;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const [changelog, version] = process.argv.slice(2);
  if (!changelog || !version || process.argv.length !== 4)
    throw new Error(
      "Usage: node scripts/release-notes.mjs CHANGELOG.md VERSION",
    );
  process.stdout.write(await readReleaseNotes(changelog, version));
}
