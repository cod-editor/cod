import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { claudeProjectTrusted } from "../../src/providers/claude-project-trust.ts";

const execute = promisify(execFile);

test("Claude trust uses the native project, linked checkout, and selected profile", async (t) => {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "cod-claude-trust-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = join(root, "invented project");
  const linked = join(root, "linked checkout");
  const child = join(project, "ordinary child");
  const nested = join(project, "nested repository");
  const alias = join(root, "project alias");
  const sibling = join(root, "unrelated sibling");
  const home = join(root, "home");
  const profile = join(root, "selected profile");
  await Promise.all(
    [child, nested, sibling, home, profile].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  const git = (cwd: string, ...args: string[]) =>
    execute("git", args, { cwd, env: { ...process.env, HOME: home } });
  await git(project, "init", "--quiet");
  await git(nested, "init", "--quiet");
  await git(
    project,
    "-c",
    "user.name=Invented",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "Invented project",
  );
  await git(project, "worktree", "add", "--detach", linked);
  await symlink(project, alias);

  const trustRecord = JSON.stringify({
    projects: {
      [project]: { hasTrustDialogAccepted: true },
      [sibling]: { hasTrustDialogAccepted: false },
    },
  });
  const trustFile = join(profile, ".claude.json");
  const env = { HOME: home, CLAUDE_CONFIG_DIR: profile };
  await writeFile(trustFile, trustRecord, { mode: 0o600 });
  for (const directory of [project, child, alias, linked])
    assert.equal(await claudeProjectTrusted(directory, env), true, directory);
  for (const directory of [nested, sibling])
    assert.equal(await claudeProjectTrusted(directory, env), false, directory);
  assert.equal(await claudeProjectTrusted(project, { HOME: home }), false);
  assert.equal(
    await claudeProjectTrusted(project, {
      ...env,
      CLAUDE_CONFIG_DIR: "../selected profile",
    }),
    true,
  );
  assert.equal(
    await claudeProjectTrusted(project, { ...env, GIT_DIR: "../other-repo" }),
    false,
  );

  await writeFile(join(home, ".claude.json"), trustRecord, { mode: 0o600 });
  assert.equal(await claudeProjectTrusted(project, { HOME: home }), true);
  await chmod(trustFile, 0o666);
  assert.equal(await claudeProjectTrusted(project, env), false);
  await writeFile(join(project, ".claude.json"), trustRecord, { mode: 0o600 });
  assert.equal(
    await claudeProjectTrusted(project, { ...env, CLAUDE_CONFIG_DIR: "." }),
    false,
  );
  await chmod(trustFile, 0o600);
  await symlink(profile, join(linked, "invented-profile-link"));
  assert.equal(
    await claudeProjectTrusted(project, {
      ...env,
      CLAUDE_CONFIG_DIR: join(linked, "invented-profile-link"),
    }),
    false,
  );
  await writeFile(trustFile, '{"projects":');
  assert.equal(await claudeProjectTrusted(project, env), false);
});
