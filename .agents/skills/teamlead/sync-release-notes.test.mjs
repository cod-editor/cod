import assert from "node:assert/strict";
import test from "node:test";
import { projectReadme, upcomingNotes } from "./sync-release-notes.mjs";

test("follow an upcoming release from Unreleased through publication", () => {
  const prior = "## 1.0.0\n\nPrevious notes.\n";
  const draft = "## 1.0.1\n\nPrepared notes.\n\n### Fixes\n\n- A fix.\n\n";
  const next = "## Unreleased\n\nLater work.\n\n";
  const published = ["v1.0.0"];
  assert.equal(
    upcomingNotes(next + prior, published),
    "## Next release\n\nLater work.",
  );
  const prepared =
    "## Next release · 1.0.1\n\nPrepared notes.\n\n### Fixes\n\n- A fix.";
  assert.equal(upcomingNotes(draft + prior, published, "1.0.1"), prepared);
  assert.equal(upcomingNotes(next + draft + prior, published), prepared);
  published.push("v1.0.1");
  assert.equal(
    upcomingNotes(next + draft + prior, published),
    "## Next release\n\nLater work.",
  );
  assert.equal(
    upcomingNotes(draft + prior, published),
    "## Next release\n\nNo upcoming release notes yet.",
  );
});

test("edit only the managed README block and reject ambiguous markers", () => {
  const initial = projectReadme("Existing text.\n", "First");
  const withIntro = "Introduction\n" + initial;
  const updated = projectReadme(withIntro, "Second");
  assert.equal(updated, withIntro.replace("First", "Second"));
  assert.equal(projectReadme(updated, "Second"), updated);
  assert.throws(() => projectReadme(initial + initial, "New"));
  assert.throws(() => projectReadme("<!-- cod-next-release:end -->", "New"));
});
