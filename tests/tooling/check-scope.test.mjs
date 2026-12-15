import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

test("the exact e2e aggregate requires all product jobs or a successful lightweight check", async () => {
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
  assert.equal(run("light", "skipped"), 0);
  assert.equal(run("queue", "skipped"), 0);
  assert.equal(run("queue", "skipped", { CLASSIFIER_RESULT: "failure" }), 1);
  assert.equal(run("full", "success", { MACOS_RESULT: "failure" }), 1);
  assert.equal(run("light", "skipped", { CLASSIFIER_RESULT: "failure" }), 1);
  assert.equal(run("full", "success", { FAST_RESULT: "failure" }), 1);
  assert.equal(run("light", "skipped", { FAST_RESULT: "success" }), 1);
  assert.equal(run("unknown", "success"), 1);
});

const script = fileURLToPath(
  new URL("../../scripts/check-scope.mjs", import.meta.url),
);

async function fixture(t) {
  const cwd = await mkdtemp(path.join(tmpdir(), "cod-check-scope-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "ci@example.org");
  git("config", "user.name", "CI");
  const commit = () => {
    git("add", "-A");
    git("commit", "--allow-empty", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  commit();
  const write = async (name) => {
    const file = path.join(cwd, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "fixture");
  };
  const output = path.join(cwd, ".git", "output");
  const run = async (env = {}) => {
    await writeFile(output, "");
    execFileSync(process.execPath, [script], {
      cwd,
      env: {
        PATH: process.env.PATH,
        GITHUB_OUTPUT: output,
        GITHUB_SHA: git("rev-parse", "HEAD"),
        CHECK_BASE_SHA: git("rev-parse", "HEAD^"),
        GITHUB_EVENT_NAME: "pull_request",
        ...env,
      },
      stdio: "pipe",
    });
    return (await readFile(output, "utf8")).trim();
  };
  return { cwd, write, commit, run };
}

test("only product inputs trigger full checks, including shipped Markdown", async (t) => {
  const { write, commit, run } = await fixture(t);
  for (const name of [
    "src/main.ts",
    "tests/e2e/chat.spec.ts",
    "plugins/cod/skills/cod/SKILL.md",
    "assets/icon.png",
    "scripts/package.mjs",
    ".github/workflows/check.yml",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "playwright.config.ts",
    ".prettierrc.json",
    ".prettierignore",
    ".npmrc",
    "npm-shrinkwrap.json",
  ]) {
    await write(name);
    commit();
    assert.equal(await run(), "scope=full", name);
  }
});

test("skill instructions, unrelated paths, queue code and mixed commits", async (t) => {
  const { write, commit, run } = await fixture(t);
  for (const name of [
    "AGENTS.md",
    ".agents/skills/feedback/SKILL.md",
    ".agents/skills/teamlead/SKILL.md",
  ])
    await write(name);
  const docs = commit();
  assert.equal(await run(), "scope=light");
  assert.equal(await run({ GITHUB_EVENT_NAME: "push" }), "scope=light");
  for (const name of [
    "CHANGELOG.md",
    ".gitignore",
    "new-folder/unknown.txt",
    "src-copy/page.md",
    "docs/line\nbreak",
    ".agents/skills/teamlead/queue/README.md",
  ])
    await write(name);
  commit();
  assert.equal(await run(), "scope=light");
  await write(".agents/skills/teamlead/queue/run-silent.cjs");
  commit();
  assert.equal(
    await run({ GITHUB_EVENT_NAME: "push", CHECK_BASE_SHA: docs }),
    "scope=queue",
  );
  await write(".agents/skills/teamlead/queue/cli.test.cjs");
  await write("tests/unit.js");
  commit();
  assert.equal(await run(), "scope=full");
  await write("README.md");
  commit();
  assert.equal(
    await run({ GITHUB_EVENT_NAME: "push", CHECK_BASE_SHA: docs }),
    "scope=full",
  );
});

test("both sides of a rename and product deletions trigger full checks", async (t) => {
  const { cwd, write, commit, run } = await fixture(t);
  const product = path.join(cwd, "src/page.md");
  const doc = path.join(cwd, "page.md");
  await write("src/page.md");
  commit();
  await rename(product, doc);
  commit();
  assert.equal(await run(), "scope=full");
  await rename(doc, product);
  commit();
  assert.equal(await run(), "scope=full");
  await rm(product);
  commit();
  assert.equal(await run(), "scope=full");
});

test("the override, empty diffs and unverifiable comparisons fail safe", async (t) => {
  const { write, commit, run } = await fixture(t);
  const old = commit();
  assert.equal(await run(), "scope=full");
  await write("README.md");
  commit();
  await write("CHANGELOG.md");
  commit();
  assert.equal(await run(), "scope=light");
  for (const env of [
    { COD_FORCE_FULL_CHECKS: "true" },
    { CHECK_BASE_SHA: "" },
    { CHECK_BASE_SHA: old },
    { GITHUB_SHA: old },
    { GITHUB_EVENT_NAME: "push", CHECK_BASE_SHA: "0".repeat(40) },
    { GITHUB_EVENT_NAME: "unknown" },
  ])
    assert.equal(await run(env), "scope=full");
});
