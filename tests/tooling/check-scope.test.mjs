import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  classifyCheck,
  fullCheckJobs,
  hasFullCheck,
} from "../../scripts/check-scope.mjs";

const candidate = "a".repeat(40);
const inherited = "b".repeat(40);
const base = "c".repeat(40);
const notes = "## 1.2.3\n\nInvented release summary.\n";
const previousNotes = "## 1.2.2\n\nEarlier release summary.\n";
const successfulJobs = fullCheckJobs.map((name) => ({
  name,
  head_sha: base,
  status: "completed",
  conclusion: "success",
}));
const full = { scope: "full" };

function verification(evidence = () => ({ run: 10, attempt: 1 })) {
  return {
    candidate,
    base,
    ancestors: () => [],
    paths: () => ["CHANGELOG.md"],
    evidence,
  };
}

test("a changelog-only candidate can inherit verification from the same product tree", async () => {
  assert.deepEqual(await classifyCheck(verification()), {
    scope: "notes",
    base,
    verifiedCommit: base,
    run: 10,
    attempt: 1,
  });
});

test("finds the original full product run through reduced changelog-only commits", async () => {
  const visited = [];
  const scope = {
    ...verification(),
    base: inherited,
    ancestors: () => [base],
    evidence(commit) {
      visited.push(commit);
      const jobs =
        commit === base
          ? successfulJobs
          : successfulJobs.map((job) => ({
              ...job,
              head_sha: commit,
              conclusion: job.name === "e2e" ? "success" : "skipped",
            }));
      return hasFullCheck(jobs, commit) ? { run: 10, attempt: 1 } : undefined;
    },
  };
  assert.deepEqual(await classifyCheck(scope), {
    scope: "notes",
    base: inherited,
    verifiedCommit: base,
    run: 10,
    attempt: 1,
  });
  assert.deepEqual(visited, [inherited, base]);
  visited.length = 0;
  assert.deepEqual(
    await classifyCheck({ ...scope, ancestors: () => [] }),
    full,
  );
  assert.deepEqual(visited, [inherited]);
  visited.length = 0;
  assert.deepEqual(
    await classifyCheck({
      ...scope,
      paths: (older) => (older === base ? ["src/main.ts"] : ["CHANGELOG.md"]),
    }),
    full,
  );
  assert.deepEqual(visited, [inherited]);
});

test("every path outside the changelog in the exact base diff takes full checks", async () => {
  for (const paths of [
    [],
    ["CHANGELOG.md", "package-lock.json"],
    ["CHANGELOG.md", "scripts/package.mjs"],
    [".github/workflows/check.yml"],
    ["src/main.ts"],
    ["src/macos/release-helper.swift"],
    ["unknown-file"],
  ]) {
    assert.deepEqual(
      await classifyCheck({
        ...verification(),
        paths: () => paths,
        evidence: () => {
          throw new Error("Product changes must not consult inherited checks");
        },
      }),
      full,
      JSON.stringify(paths),
    );
  }
});

test("failed, skipped, missing, duplicated and wrong-commit job evidence requires full checks", async () => {
  for (const evidence of [
    successfulJobs.slice(1),
    [...successfulJobs, successfulJobs[0]],
    [
      { ...successfulJobs[0], status: "in_progress" },
      ...successfulJobs.slice(1),
    ],
    [
      { ...successfulJobs[0], conclusion: "failure" },
      ...successfulJobs.slice(1),
    ],
    [{ ...successfulJobs[0], head_sha: candidate }, ...successfulJobs.slice(1)],
    [
      { ...successfulJobs[0], conclusion: "skipped" },
      ...successfulJobs.slice(1),
    ],
  ]) {
    assert.deepEqual(
      await classifyCheck(
        verification(() =>
          hasFullCheck(evidence, base) ? { run: 10, attempt: 1 } : undefined,
        ),
      ),
      full,
    );
  }
});

test("the exact e2e aggregate requires all product jobs or a successful notes classifier", async () => {
  const workflow = await readFile(
    new URL("../../.github/workflows/check.yml", import.meta.url),
    "utf8",
  );
  const shell = workflow.split(/^  e2e:\n/m)[1].split("        run: |\n")[1];
  const gate = shell.replace(/^ {10}/gm, "");
  const run = (scope, fallback, overrides = {}) =>
    spawnSync("bash", ["-e", "-c", gate], {
      env: {
        ...process.env,
        CLASSIFIER_RESULT: "success",
        SCOPE: scope,
        FAST_RESULT: fallback,
        SERVICE_RESULT: fallback,
        ELECTRON_RESULT: fallback,
        MACOS_RESULT: fallback,
        ...overrides,
      },
    }).status;
  assert.equal(run("full", "success"), 0);
  assert.equal(run("notes", "skipped"), 0);
  assert.equal(run("full", "success", { MACOS_RESULT: "failure" }), 1);
  assert.equal(run("notes", "skipped", { CLASSIFIER_RESULT: "failure" }), 1);
  assert.equal(run("full", "success", { FAST_RESULT: "failure" }), 1);
  assert.equal(run("notes", "skipped", { FAST_RESULT: "success" }), 1);
  assert.equal(run("unknown", "success"), 1);
});

test("a disposable git candidate exercises the scope command and writes an exact revision receipt", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "cod-check-scope-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binaries = path.join(directory, "bin");
  await mkdir(binaries);
  const output = path.join(directory, "scope.txt");
  const record = path.join(directory, "jobs.json");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY: "invented/cod",
    PATH: binaries + path.delimiter + process.env.PATH,
    FIXTURE_JOBS: record,
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: directory, env, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", "CHANGELOG.md");
    git(
      "-c",
      "user.name=Scope Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "Invented candidate",
    );
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const changelog = path.join(directory, "CHANGELOG.md");
  await writeFile(changelog, previousNotes);
  const baseSha = commit();
  const typo = previousNotes.replace("Earlier", "Previous");
  const pending = "## Unreleased\n\nDocument an invented change.\n\n";
  const contents = [typo, pending + typo, notes + "\n" + typo];
  await writeFile(
    record,
    JSON.stringify({
      jobs: successfulJobs.map((job) => ({ ...job, head_sha: baseSha })),
    }),
  );
  await writeFile(
    path.join(binaries, "gh"),
    `#!/bin/sh
case "$2" in
  */workflows/check.yml/runs\?*) printf '%s\n' '{"workflow_runs":[{"id":10,"head_sha":"${baseSha}","run_attempt":1,"head_branch":"master","event":"push","status":"completed","conclusion":"success"}]}' ;;
  */runs/10/attempts/1/jobs\?*) cat "$FIXTURE_JOBS" ;;
  *) exit 1 ;;
esac
`,
    { mode: 0o755 },
  );
  const run = (candidateSha, comparison, extraEnv = {}) =>
    execFileSync(
      process.execPath,
      [
        fileURLToPath(
          new URL("../../scripts/check-scope.mjs", import.meta.url),
        ),
      ],
      {
        cwd: directory,
        env: {
          ...env,
          GITHUB_SHA: candidateSha,
          CHECK_BASE_SHA: comparison,
          ...extraEnv,
        },
        encoding: "utf8",
      },
    );
  let comparison = baseSha;
  for (const content of contents) {
    await writeFile(changelog, content);
    const candidateSha = commit();
    assert.deepEqual(JSON.parse(run(candidateSha, comparison)), {
      candidate: candidateSha,
      scope: "notes",
      base: comparison,
      verifiedCommit: baseSha,
      run: 10,
      attempt: 1,
    });
    comparison = candidateSha;
  }

  assert.equal(await readFile(output, "utf8"), "scope=notes\n".repeat(3));
  assert.deepEqual(
    JSON.parse(run(comparison, baseSha, { COD_FORCE_FULL_CHECKS: "true" })),
    {
      candidate: comparison,
      scope: "full",
    },
  );
  await rm(record);
  assert.match(run(comparison, baseSha), /Running full checks/);
  assert.equal(
    await readFile(output, "utf8"),
    "scope=notes\n".repeat(3) + "scope=full\nscope=full\n",
  );
});
