import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readReleaseNotes } from "../../scripts/release-notes.mjs";

test("release notes select the exact changelog section for each tag", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "cod-release-notes-"));
  const changelog = path.join(directory, "CHANGELOG.md");
  try {
    await writeFile(
      changelog,
      "# Cod changelog\n\n## Unreleased\n\nDraft.\n\n## 1.2.3\n\nReady.\n\n### Features\n\n- One improvement.\n\n## 1.2.3-preview.1\n\nPreview.\n\n## 1.2.2\n",
    );
    assert.equal(
      await readReleaseNotes(changelog, "1.2.3"),
      "Ready.\n\n### Features\n\n- One improvement.\n",
    );
    assert.equal(
      await readReleaseNotes(changelog, "1.2.3-preview.1"),
      "Preview.\n",
    );
    await assert.rejects(readReleaseNotes(changelog, "1.2.2"), /no notes/);
    await assert.rejects(readReleaseNotes(changelog, "1.2.4"), /exactly one/);
    await writeFile(changelog, "## 1.2.3\n\nFirst.\n\n## 1.2.3\n\nSecond.\n");
    await assert.rejects(readReleaseNotes(changelog, "1.2.3"), /exactly one/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
