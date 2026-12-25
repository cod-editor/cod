import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  writeFile,
  realpath,
  rm,
  mkdir,
  lstat,
  readlink,
  symlink,
  truncate,
  rename,
  chmod,
  chown,
  readdir,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  inspectIntegration,
  type IntegrationOptions,
  installIntegration,
  discoverIntegrationProfiles,
} from "../src/agent-plugin.ts";

import {
  readAgentWorkflow,
  nativeMarker,
} from "../src/agent-plugin-receipt.ts";
const inspectIntegrationRemoval = (options: IntegrationOptions) =>
  inspectIntegration({ ...options, workflow: "native" });

test("temporary macOS bundles cannot install ephemeral managed hooks", async () => {
  const profilePath = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-plugin-translocated-")),
  );
  try {
    const options = {
      provider: "codex" as const,
      profilePath,
      bundleRoot: process.cwd(),
      platform: "darwin" as const,
      nodePath:
        "/private/var/folders/example/AppTranslocation/ABC/d/Cod.app/Contents/MacOS/Cod",
    };
    await assert.rejects(
      inspectIntegration(options),
      /move Cod\.app to Applications/,
    );
    assert.deepEqual(await readdir(profilePath), []);
  } finally {
    await rm(profilePath, { recursive: true, force: true });
  }
});

for (const provider of ["codex", "claude"] as const) {
  test(`${provider}: removal preview lists exactly the owned hooks and never changes the profile`, async (t) => {
    const profilePath = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "cod-detach-")),
    );
    t.after(() => rm(profilePath, { recursive: true, force: true }));
    const options = { provider, profilePath, bundleRoot: process.cwd() };
    const config = path.join(
      profilePath,
      provider === "claude" ? "settings.json" : "hooks.json",
    );
    const directory = path.join(profilePath, "cod-integration");
    const receipt = path.join(directory, "manifest.json");
    const personal = {
      hooks: [{ type: "command", command: "echo invented-private" }],
    };
    await writeFile(
      config,
      JSON.stringify({
        hooks: { Stop: [personal] },
        env: { EXAMPLE: "invented-private" },
      }),
    );
    assert.deepEqual((await inspectIntegrationRemoval(options)).hooks, {
      add: {},
      remove: {},
    });
    const setup = { ...options, nodePath: "/fixture/Morgan's Cod" };
    const { previewHash } = await inspectIntegration(setup);
    await installIntegration({ ...setup, expectedPreviewHash: previewHash });
    const initial = await readFile(config, "utf8");
    const listing = await readdir(profilePath);
    const manifest = JSON.parse(await readFile(receipt, "utf8"));
    const preview = await inspectIntegrationRemoval(options);
    assert.doesNotMatch(JSON.stringify(preview), /invented-private|EXAMPLE/);
    assert.deepEqual(preview.hooks?.add, {});
    assert.equal(Object.keys(preview.hooks!.remove).length, 5);
    assert.equal(
      preview.hooks!.remove.Stop[0].hooks[0].command,
      manifest.stopCommand ?? manifest.command,
    );
    assert.deepEqual(await readdir(profilePath), listing);
    assert.equal(await readFile(config, "utf8"), initial);
    for (const file of [config, receipt]) {
      const original = await readFile(file, "utf8");
      await writeFile(file, '{"example":invented-private}');
      await assert.rejects(
        inspectIntegrationRemoval(options),
        (error: Error) => {
          assert.match(error.message, /invalid JSON/);
          assert.doesNotMatch(error.message, /invented-private/);
          return true;
        },
      );
      await writeFile(file, original);
    }
    const updated = JSON.parse(initial);
    updated.env.EXAMPLE = "another private value";
    await writeFile(config, JSON.stringify(updated));
    assert.notEqual(
      (await inspectIntegrationRemoval(options)).previewHash,
      preview.previewHash,
    );
    for (const replacement of [
      [],
      [updated.hooks.Stop[1], updated.hooks.Stop[1]],
      [{ ...updated.hooks.Stop[1], matcher: "changed" }],
    ]) {
      const modified = JSON.stringify({
        ...updated,
        hooks: { ...updated.hooks, Stop: [personal, ...replacement] },
      });
      await writeFile(config, modified);
      await assert.rejects(
        inspectIntegrationRemoval(options),
        /managed hook: Stop|Incomplete managed hook group/,
      );
      assert.equal(await readFile(config, "utf8"), modified);
    }
    await writeFile(config, initial);
    await writeFile(
      receipt,
      JSON.stringify({ ...manifest, command: personal.hooks[0].command }),
    );
    await assert.rejects(inspectIntegrationRemoval(options), /receipt/);
    await writeFile(receipt, JSON.stringify(manifest));
    const runner = path.join(directory, "status-hook.mjs");
    await writeFile(runner, "edited");
    await assert.rejects(
      inspectIntegrationRemoval(options),
      /missing or edited/,
    );
    await rm(runner);
    await assert.rejects(
      inspectIntegrationRemoval(options),
      /missing or edited/,
    );
    await symlink(config, runner);
    await assert.rejects(inspectIntegrationRemoval(options), /symlink/);
  });
}

for (const provider of ["codex", "claude", "kimi"] as const) {
  test(`${provider}: explicit preview, preserving settings, backups, idempotence and edited-hook rejection`, async () => {
    const profilePath = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "cod-plugin-")),
    );
    try {
      const options = { provider, profilePath, bundleRoot: process.cwd() };
      const configPath = path.join(
        profilePath,
        provider === "kimi"
          ? "config.toml"
          : provider === "claude"
            ? "settings.json"
            : "hooks.json",
      );
      const original =
        provider === "kimi"
          ? 'telemetry = false\n\n[[hooks]]\nevent = "Stop"\ncommand = "echo personal-hook"\n'
          : JSON.stringify({
              custom: true,
              hooks: {
                Stop: [
                  {
                    hooks: [{ type: "command", command: "echo personal-hook" }],
                  },
                ],
              },
            });
      await writeFile(configPath, original);
      const preview = await inspectIntegration(options);
      assert.equal(await readFile(configPath, "utf8"), original);
      assert.ok(preview.changes.length >= 3);
      await assert.rejects(
        installIntegration({ ...options, expectedPreviewHash: "stale" }),
        /preview changed/,
      );
      const installed = await installIntegration({
        ...options,
        expectedPreviewHash: preview.previewHash,
      });
      assert.equal(installed.installed, true);
      const skill = await readFile(
        path.join(profilePath, "cod-integration", "SKILL.md"),
        "utf8",
      );
      assert.match(skill, /use `send_message` before implementation/);
      assert.match(skill, /without waiting for routine confirmation/);
      assert.match(skill, /send just the answer/);
      assert.match(skill, /Skip routine progress/);
      if (provider === "codex") {
        assert.match(
          skill,
          /text\(reply\.structuredContent \?\? reply\.content\)/,
        );
        assert.match(skill, /functions\.wait/);
      }
      assert.equal(await readFile(installed.backups[0], "utf8"), original);
      assert.match(await readFile(configPath, "utf8"), /personal-hook/);
      const second = await installIntegration({
        ...options,
        expectedPreviewHash: installed.previewHash,
      });
      assert.deepEqual(second.changes, []);
      assert.deepEqual(second.backups, []);
      await writeFile(
        configPath,
        (await readFile(configPath, "utf8")).replace(
          "status-hook.mjs",
          "edited-hook.mjs",
        ),
      );
      await assert.rejects(inspectIntegration(options), /edited/);
    } finally {
      await rm(profilePath, { recursive: true, force: true });
    }
  });
}
for (const provider of ["codex", "claude", "kimi"] as const) {
  test(`${provider}: a packaged plugin tree upgrades existing managed payloads without changing profile destinations`, async () => {
    const directory = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "cod-plugin-upgrade-")),
    );
    try {
      const profilePath = path.join(directory, "profile");
      const bundleRoot = path.join(directory, "package");
      await mkdir(profilePath);
      const skillPath = path.join(
        bundleRoot,
        "plugins/cod/skills/cod/SKILL.md",
      );
      const hookPath = path.join(
        bundleRoot,
        "plugins/cod/hooks/status-hook.mjs",
      );
      const skill = await readFile("plugins/cod/skills/cod/SKILL.md", "utf8");
      assert.match(skill, /^---\nname: cod\n/);
      const hook = await readFile("plugins/cod/hooks/status-hook.mjs", "utf8");
      await mkdir(path.dirname(skillPath), { recursive: true });
      await mkdir(path.dirname(hookPath), { recursive: true });
      // Reproduce the previously shipped payload and its normal ownership manifest.
      await writeFile(
        skillPath,
        skill.replace("name: cod\n", "name: cod-runtime\n"),
      );
      await writeFile(hookPath, hook);
      const options = { provider, profilePath, bundleRoot };
      const before = await inspectIntegration(options);
      await installIntegration({
        ...options,
        expectedPreviewHash: before.previewHash,
      });
      const destination = path.join(profilePath, "cod-integration");
      const oldManifest = JSON.parse(
        await readFile(path.join(destination, "manifest.json"), "utf8"),
      );
      await writeFile(skillPath, skill);
      const preview = await inspectIntegration(options);
      assert.ok(
        preview.changes.some(
          (change) => change.path === path.join(destination, "SKILL.md"),
        ),
      );
      const installed = await installIntegration({
        ...options,
        expectedPreviewHash: preview.previewHash,
      });
      assert.ok(installed.backups.length > 0);
      assert.equal(
        await readFile(path.join(destination, "SKILL.md"), "utf8"),
        skill,
      );
      assert.equal(
        await readFile(path.join(destination, "status-hook.mjs"), "utf8"),
        hook,
      );
      if (provider === "kimi")
        assert.equal(
          await readFile(path.join(profilePath, "skills/cod/SKILL.md"), "utf8"),
          skill,
        );
      const manifest = JSON.parse(
        await readFile(path.join(destination, "manifest.json"), "utf8"),
      );
      assert.deepEqual(
        Object.keys(manifest.hashes),
        Object.keys(oldManifest.hashes),
      );
      assert.equal(manifest.command, oldManifest.command);
      assert.equal((await inspectIntegration(options)).installed, true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}
test("Codex upgrades only the managed Stop declaration and preserves native hook trust settings", async () => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-managed-stop-")),
  );
  try {
    const profilePath = path.join(root, "invented Codex profile");
    await mkdir(profilePath);
    const configPath = path.join(profilePath, "hooks.json");
    const trustPath = path.join(profilePath, "config.toml");
    const trust =
      '[hooks.state."invented-old-hook"]\ntrusted_hash = "invented"\n';
    await writeFile(trustPath, trust);
    const destination = path.join(profilePath, "cod-integration");
    const runner = path.join(destination, "status-hook.mjs");
    const manifestPath = path.join(destination, "manifest.json");
    const options = {
      provider: "codex" as const,
      profilePath,
      bundleRoot: process.cwd(),
    };
    const installedHook = (command: string) => ({
      hooks: [{ type: "command", command, timeout: 5 }],
    });
    const first = await inspectIntegration(options);
    await installIntegration({
      ...options,
      expectedPreviewHash: first.previewHash,
    });
    const fresh = JSON.parse(await readFile(configPath, "utf8"));
    const { stopCommand, ...oldReceipt } = JSON.parse(
      await readFile(manifestPath, "utf8"),
    );
    assert.equal(stopCommand, `${oldReceipt.command} messenger-stop-v1`);
    assert.deepEqual(Object.keys(fresh.hooks), [
      "SessionStart",
      "UserPromptSubmit",
      "PermissionRequest",
      "PostToolUse",
      "Stop",
    ]);
    for (const [name, entries] of Object.entries(fresh.hooks))
      assert.deepEqual(entries, [
        installedHook(name === "Stop" ? stopCommand : oldReceipt.command),
      ]);

    const oldRunner = 'process.stdout.write("{}");\n';
    await writeFile(runner, oldRunner);
    oldReceipt.hashes["status-hook.mjs"] = createHash("sha256")
      .update(oldRunner)
      .digest("hex");
    await writeFile(manifestPath, JSON.stringify(oldReceipt, null, 2) + "\n");
    const personalBefore = installedHook("echo before");
    const personalAfter = installedHook("echo after");
    const legacy = {
      hooks: {
        ...fresh.hooks,
        PostToolUse: [...fresh.hooks.PostToolUse, personalAfter],
        Stop: [
          personalBefore,
          installedHook(oldReceipt.command),
          personalAfter,
        ],
      },
      inventedPreference: true,
    };
    const legacyText = JSON.stringify(legacy, null, 2) + "\n";
    await writeFile(configPath, legacyText);
    assert.deepEqual(
      (await inspectIntegrationRemoval(options)).hooks?.remove.Stop,
      [installedHook(oldReceipt.command)],
    );
    const upgrade = await inspectIntegration(options);
    assert.equal(await readFile(configPath, "utf8"), legacyText);
    assert.equal(await readFile(runner, "utf8"), oldRunner);
    assert.equal(await readFile(trustPath, "utf8"), trust);

    // Replacing an unrelated hook after reviewing also requires a fresh preview.
    const revisited = structuredClone(legacy);
    revisited.hooks.Stop[0] = installedHook("echo updated-before");
    const revisitedText = JSON.stringify(revisited, null, 2) + "\n";
    await writeFile(configPath, revisitedText);
    await assert.rejects(
      installIntegration({
        ...options,
        expectedPreviewHash: upgrade.previewHash,
      }),
      /preview changed/,
    );
    assert.equal(await readFile(runner, "utf8"), oldRunner);
    const reviewed = await inspectIntegration(options);
    const installed = await installIntegration({
      ...options,
      expectedPreviewHash: reviewed.previewHash,
    });
    assert.equal(installed.installed, true);
    assert.ok(
      (
        await Promise.all(
          installed.backups.map((file) => readFile(file, "utf8")),
        )
      ).includes(revisitedText),
    );
    const upgraded = JSON.parse(await readFile(configPath, "utf8"));
    revisited.hooks.Stop[1] = installedHook(stopCommand);
    assert.deepEqual(upgraded, revisited);
    const bundledRunner = await readFile("plugins/cod/hooks/status-hook.mjs");
    assert.deepEqual(await readFile(runner), bundledRunner);
    assert.deepEqual(JSON.parse(await readFile(manifestPath, "utf8")), {
      ...oldReceipt,
      stopCommand,
      hashes: {
        ...oldReceipt.hashes,
        "status-hook.mjs": createHash("sha256")
          .update(bundledRunner)
          .digest("hex"),
      },
    });
    assert.equal(await readFile(trustPath, "utf8"), trust);

    upgraded.hooks.Stop[1].hooks[0].timeout = 4;
    await writeFile(configPath, JSON.stringify(upgraded, null, 2) + "\n");
    await assert.rejects(
      inspectIntegration(options),
      /Managed Stop hook was edited/,
    );
    assert.equal(await readFile(trustPath, "utf8"), trust);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("install rejects config races and edited owned hook scripts", async () => {
  const profilePath = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-plugin-")),
  );
  try {
    const options = {
      provider: "claude" as const,
      profilePath,
      bundleRoot: process.cwd(),
    };
    const preview = await inspectIntegration(options);
    await writeFile(
      path.join(profilePath, "settings.json"),
      '{"newUserSetting":true}',
    );
    await assert.rejects(
      installIntegration({
        ...options,
        expectedPreviewHash: preview.previewHash,
      }),
      /preview changed/,
    );
    const revised = await inspectIntegration(options);
    await installIntegration({
      ...options,
      expectedPreviewHash: revised.previewHash,
    });
    await writeFile(
      path.join(profilePath, "cod-integration/status-hook.mjs"),
      "// user customized\n",
    );
    await assert.rejects(inspectIntegration(options), /edited or is not owned/);
  } finally {
    await rm(profilePath, { recursive: true, force: true });
  }
});

test("regular Claude settings preview excludes private fields and retains the exact install hash", async (context) => {
  const profilePath = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-private-claude-settings-")),
  );
  context.after(() => rm(profilePath, { recursive: true, force: true }));
  const options = {
    provider: "claude" as const,
    profilePath,
    bundleRoot: process.cwd(),
  };
  const file = path.join(profilePath, "settings.json");
  const original = JSON.stringify({
    env: { EXAMPLE: "invented-private-setting" },
    hooks: {
      Stop: [
        { hooks: [{ type: "command", command: "invented-existing-hook" }] },
      ],
    },
  });
  await writeFile(file, original);
  const review = await inspectIntegration(options);
  assert.doesNotMatch(
    JSON.stringify(review),
    /invented-private-setting|invented-existing-hook/,
  );
  const settings = review.changes.find(({ path }) => path === file);
  assert.ok(settings);
  assert.match(JSON.stringify(settings), /SessionStart|status-hook\.mjs/);
  assert.equal(await readFile(file, "utf8"), original);
  const installed = await installIntegration({
    ...options,
    expectedPreviewHash: review.previewHash,
  });
  assert.equal(installed.installed, true);
  const changes = await Promise.all(
    review.changes.map(async (change) => ({
      path: change.path,
      before: change.path === file ? original : null,
      after: await readFile(change.path, "utf8"),
    })),
  );
  assert.equal(
    review.previewHash,
    createHash("sha256")
      .update(
        JSON.stringify({ provider: options.provider, profilePath, changes }),
      )
      .digest("hex"),
  );
  assert.equal(await readFile(installed.backups[0], "utf8"), original);
  const updatedReview = await inspectIntegration({
    ...options,
    nodePath: path.join(profilePath, "invented-replacement-executable"),
  });
  assert.doesNotMatch(
    JSON.stringify(updatedReview),
    /invented-private-setting|invented-existing-hook/,
  );
  const updatedSettings = updatedReview.changes.find(
    ({ path }) => path === file,
  );
  assert.ok(updatedSettings && "hooks" in updatedSettings);
  assert.match(
    JSON.stringify(updatedSettings.hooks.add.Stop),
    /invented-replacement-executable/,
  );
  assert.doesNotMatch(
    JSON.stringify(updatedSettings.hooks.remove.Stop),
    /invented-replacement-executable/,
  );
});

test("regular Claude settings diagnostics exclude source excerpts", async (context) => {
  const profilePath = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-malformed-claude-settings-")),
  );
  context.after(() => rm(profilePath, { recursive: true, force: true }));
  const options = {
    provider: "claude" as const,
    profilePath,
    bundleRoot: process.cwd(),
  };
  await writeFile(
    path.join(profilePath, "settings.json"),
    "invented-private-settings-fragment",
  );
  await assert.rejects(inspectIntegration(options), {
    message:
      "Claude settings.json contains invalid JSON. Fix the file and preview again.",
  });
  assert.deepEqual(await readdir(profilePath), ["settings.json"]);
  await writeFile(path.join(profilePath, "settings.json"), "{}");
  await mkdir(path.join(profilePath, "cod-integration"));
  await writeFile(
    path.join(profilePath, "cod-integration", "manifest.json"),
    "invented-private-manifest-fragment",
  );
  await assert.rejects(inspectIntegration(options), {
    message:
      "Claude integration manifest.json contains invalid JSON. Restore the manifest and preview again.",
  });
});

test("linked Claude settings show a private diff and apply the reviewed hooks and Cod files together", async (context) => {
  const workspace = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-linked-settings-")),
  );
  context.after(() => rm(workspace, { recursive: true, force: true }));
  const profilePath = path.join(workspace, "claude-profile");
  await mkdir(profilePath);
  const target = path.join(workspace, "dotfiles-settings.json");
  const alias = path.join(profilePath, "settings.json");
  const existing = {
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "personal-hook" }] }],
    },
    env: { EXAMPLE_VALUE: "invented-private-setting" },
  };
  const original = JSON.stringify(existing, null, 2) + "\n";
  await writeFile(target, original);
  const targetInfo = await lstat(target);
  const targetGroup =
    process.getgroups?.().find((group) => group !== targetInfo.gid) ??
    targetInfo.gid;
  if (targetGroup !== targetInfo.gid)
    await chown(target, targetInfo.uid, targetGroup);
  await chmod(target, 0o640);
  await symlink("../dotfiles-settings.json", alias);
  const originalLink = (await lstat(alias)).ino;
  const options = {
    provider: "claude" as const,
    profilePath,
    bundleRoot: process.cwd(),
  };
  const targetOnly = await inspectIntegration(options);
  assert.equal(targetOnly.linkedSettings?.target, target);
  assert.equal(targetOnly.linkedSettings.review, undefined);
  assert.deepEqual(targetOnly.changes, []);
  await assert.rejects(
    installIntegration({
      ...options,
      expectedPreviewHash: targetOnly.previewHash,
    }),
    /preview changed/,
  );
  const reviewOptions = {
    ...options,
    expectedLinkedTargetHash: targetOnly.linkedSettings.identity,
  };
  const reviewed = await inspectIntegration(reviewOptions);
  assert.doesNotMatch(
    JSON.stringify(reviewed),
    /invented-private-setting|personal-hook/,
  );
  assert.equal(Object.keys(reviewed.linkedSettings!.review!.add).length, 5);
  const approving = {
    ...reviewOptions,
    expectedPreviewHash: reviewed.previewHash,
  };
  const applying = installIntegration(approving);
  await assert.rejects(installIntegration(approving), /already being applied/);
  const applied = await applying;
  assert.equal(applied.installed, true);
  assert.deepEqual(applied.changes, []);
  assert.equal(applied.backups.length, 1);
  assert.equal(await readFile(applied.backups[0], "utf8"), original);
  assert.equal((await lstat(applied.backups[0])).mode & 0o777, 0o600);
  assert.equal((await lstat(target)).mode & 0o777, 0o640);
  assert.equal((await lstat(target)).gid, targetGroup);
  assert.equal((await lstat(alias)).ino, originalLink);
  assert.equal(await readlink(alias), "../dotfiles-settings.json");
  const updated = {
    ...existing,
    hooks: {
      ...reviewed.linkedSettings!.review!.add,
      Stop: [
        ...existing.hooks.Stop,
        ...reviewed.linkedSettings!.review!.add.Stop,
      ],
    },
  };
  assert.match(
    await readFile(target, "utf8"),
    /"env": \{\n    "EXAMPLE_VALUE": "invented-private-setting"\n  \}/,
  );
  await assert.rejects(inspectIntegration(reviewOptions), /settings changed/);
  const updatedTarget = await inspectIntegration(options);
  const final = await inspectIntegration({
    ...options,
    expectedLinkedTargetHash: updatedTarget.linkedSettings!.identity,
  });
  assert.equal(final.installed, true);
  assert.equal((await lstat(alias)).ino, originalLink);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), updated);

  const upgrade = {
    ...options,
    nodePath: "/fixture/Cod-New",
    expectedLinkedTargetHash: final.linkedSettings!.identity,
  };
  const targetPreview = await inspectIntegrationRemoval(options);
  assert.deepEqual(targetPreview.linkedSettings, {
    path: alias,
    target,
    identity: final.linkedSettings!.identity,
  });
  await assert.rejects(
    inspectIntegrationRemoval(reviewOptions),
    /settings changed/,
  );
  const removal = await inspectIntegrationRemoval(upgrade);
  assert.deepEqual(removal.hooks, {
    add: {},
    remove: reviewed.linkedSettings!.review!.add,
  });
  assert.doesNotMatch(JSON.stringify(removal), /invented-private-setting/);
  assert.equal((await lstat(alias)).ino, originalLink);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), updated);
  const upgradePreview = await inspectIntegration(upgrade);
  const replacement = upgradePreview.linkedSettings!.review!;
  assert.deepEqual(replacement.remove, reviewed.linkedSettings!.review!.add);
  const upgradeApplied = await installIntegration({
    ...upgrade,
    expectedPreviewHash: upgradePreview.previewHash,
  });
  assert.equal(upgradeApplied.installed, true);
  assert.equal(upgradeApplied.backups.length, 2);
  assert.equal(Object.keys(replacement.add).length, 5);
  const upgraded = {
    ...existing,
    hooks: {
      ...replacement.add,
      Stop: [...existing.hooks.Stop, ...replacement.add.Stop],
    },
  };
  const finished = {
    ...upgrade,
    expectedLinkedTargetHash: upgradeApplied.linkedSettings!.identity,
  };
  const newPreview = await inspectIntegration(finished);
  assert.deepEqual(newPreview.linkedSettings!.review, { add: {}, remove: {} });
  const result = await installIntegration({
    ...finished,
    expectedPreviewHash: newPreview.previewHash,
  });
  assert.equal(result.installed, true);
  assert.equal((await lstat(alias)).ino, originalLink);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), upgraded);
  const edited = {
    ...upgraded,
    hooks: {
      ...upgraded.hooks,
      Stop: [
        ...existing.hooks.Stop,
        { ...replacement.add.Stop[0], matcher: "custom" },
      ],
    },
  };
  await writeFile(target, JSON.stringify(edited));
  const editedTarget = await inspectIntegration(options);
  await assert.rejects(
    inspectIntegration({
      ...finished,
      expectedLinkedTargetHash: editedTarget.linkedSettings!.identity,
    }),
    /Managed Stop hook was edited in linked settings/,
  );
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), edited);
});

test("linked settings reject dangling links, same-content retargets and stale edits", async (context) => {
  const profilePath = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-linked-settings-race-")),
  );
  context.after(() => rm(profilePath, { recursive: true, force: true }));
  const alias = path.join(profilePath, "settings.json");
  const target = path.join(profilePath, "original.json");
  const other = path.join(profilePath, "other.json");
  const options = {
    provider: "claude" as const,
    profilePath,
    bundleRoot: process.cwd(),
  };
  await symlink(target, alias);
  await assert.rejects(inspectIntegration(options), /target does not exist/);
  await writeFile(target, '{"invalid":"invented-private-setting"');
  const metadata = await inspectIntegration(options);
  assert.equal(metadata.linkedSettings?.target, target);
  await assert.rejects(
    inspectIntegration({
      ...options,
      expectedLinkedTargetHash: metadata.linkedSettings.identity,
    }),
    (error: Error) =>
      error.message === "Linked Claude settings must contain valid JSON",
  );
  await Promise.all([writeFile(target, "{}"), writeFile(other, "{}")]);
  const approved = await inspectIntegration(options);
  const reviewed = {
    ...options,
    expectedLinkedTargetHash: approved.linkedSettings!.identity,
  };
  const review = await inspectIntegration(reviewed);
  await rm(alias);
  await symlink(other, alias);
  await assert.rejects(
    installIntegration({
      ...reviewed,
      expectedPreviewHash: review.previewHash,
    }),
    /settings changed/,
  );
  const otherMetadata = await inspectIntegration(options);
  const otherReviewed = {
    ...options,
    expectedLinkedTargetHash: otherMetadata.linkedSettings!.identity,
  };
  const otherReview = await inspectIntegration(otherReviewed);
  await writeFile(other, '{"localEdit":true}');
  await assert.rejects(
    installIntegration({
      ...otherReviewed,
      expectedPreviewHash: otherReview.previewHash,
    }),
    /settings changed/,
  );
  const afterEdit = await inspectIntegration(options);
  const afterEditOptions = {
    ...options,
    expectedLinkedTargetHash: afterEdit.linkedSettings!.identity,
  };
  const afterEditPreview = await inspectIntegration(afterEditOptions);
  const replacementFile = path.join(profilePath, "new-settings.json");
  await writeFile(replacementFile, '{"localEdit":true}');
  await rename(replacementFile, other);
  await assert.rejects(
    installIntegration({
      ...afterEditOptions,
      expectedPreviewHash: afterEditPreview.previewHash,
    }),
    /settings changed/,
  );
  await assert.rejects(lstat(path.join(profilePath, "cod-integration")), {
    code: "ENOENT",
  });
  assert.equal(await readFile(other, "utf8"), '{"localEdit":true}');
  assert.equal(await readlink(alias), other);

  await truncate(other, 4 * 1024 * 1024 + 1);
  const oversized = await inspectIntegration(options);
  await assert.rejects(
    inspectIntegration({
      ...options,
      expectedLinkedTargetHash: oversized.linkedSettings!.identity,
    }),
    /4 MiB review limit/,
  );

  const directory = path.join(profilePath, "cod-integration");
  await mkdir(directory);
  const manifest = path.join(directory, "manifest.json");
  await writeFile(manifest, "{}");
  await rm(alias);
  await symlink(manifest, alias);
  await assert.rejects(
    inspectIntegration(options),
    /outside Cod's managed files/,
  );
  assert.equal(await readFile(manifest, "utf8"), "{}");

  const nested = path.join(profilePath, "external", "nested");
  await mkdir(nested, { recursive: true });
  await writeFile(path.join(profilePath, "external", "original.json"), "{}");
  await symlink(nested, path.join(profilePath, "indirect"));
  await rm(alias);
  await symlink("indirect/../original.json", alias);
  await assert.rejects(
    inspectIntegration(options),
    /must resolve directly to the reviewed target/,
  );
});

test("linked installation rejects a changed target ancestor even when the file snapshot is unchanged", async (context) => {
  const root = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-linked-parent-")),
  );
  context.after(() => rm(root, { recursive: true, force: true }));
  const profilePath = path.join(root, "claude");
  const directory = path.join(root, "dotfiles");
  const nested = path.join(directory, "nested");
  const target = path.join(nested, "settings.json");
  const previous = path.join(root, "old-dotfiles");
  await mkdir(profilePath);
  await mkdir(nested, { recursive: true });
  await writeFile(target, "{}");
  const targetInfo = await lstat(target, { bigint: true });
  await symlink(target, path.join(profilePath, "settings.json"));
  const options = {
    provider: "claude" as const,
    profilePath,
    bundleRoot: process.cwd(),
  };
  const metadata = await inspectIntegration(options);
  const reviewed = {
    ...options,
    expectedLinkedTargetHash: metadata.linkedSettings!.identity,
  };
  const preview = await inspectIntegration(reviewed);
  await rename(directory, previous);
  await mkdir(directory);
  await rename(path.join(previous, "nested"), nested);
  const moved = await lstat(target, { bigint: true });
  assert.equal(moved.ino, targetInfo.ino);
  assert.equal(moved.ctimeNs, targetInfo.ctimeNs);
  await assert.rejects(
    installIntegration({
      ...reviewed,
      expectedPreviewHash: preview.previewHash,
    }),
    /settings changed/,
  );
  assert.equal(await readFile(target, "utf8"), "{}");
  assert.deepEqual(await readdir(profilePath), ["settings.json"]);
});

test(
  "linked installation rolls back its helper writes when the approved destination cannot be replaced",
  { skip: process.getuid?.() === 0 },
  async (context) => {
    const root = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "cod-linked-rollback-")),
    );
    const profilePath = path.join(root, "claude");
    const directory = path.join(root, "dotfiles");
    const target = path.join(directory, "settings.json");
    context.after(async () => {
      await chmod(directory, 0o700);
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(profilePath);
    await mkdir(directory);
    await writeFile(target, "{}");
    await symlink(target, path.join(profilePath, "settings.json"));
    const options = {
      provider: "claude" as const,
      profilePath,
      bundleRoot: process.cwd(),
    };
    const metadata = await inspectIntegration(options);
    const reviewed = {
      ...options,
      expectedLinkedTargetHash: metadata.linkedSettings!.identity,
    };
    const preview = await inspectIntegration(reviewed);
    await chmod(directory, 0o500);
    await assert.rejects(
      installIntegration({
        ...reviewed,
        expectedPreviewHash: preview.previewHash,
      }),
      { code: "EACCES" },
    );
    assert.equal(await readFile(target, "utf8"), "{}");
    assert.equal(
      await readlink(path.join(profilePath, "settings.json")),
      target,
    );
    assert.deepEqual(
      await readdir(path.join(profilePath, "cod-integration")),
      [],
    );
  },
);

test("SessionStart delivers operating instructions in the native output shape and Kimi installs a discoverable skill", async () => {
  const profilePath = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-plugin-")),
  );
  try {
    const options = {
      provider: "kimi" as const,
      profilePath,
      bundleRoot: process.cwd(),
    };
    const preview = await inspectIntegration(options);
    await installIntegration({
      ...options,
      expectedPreviewHash: preview.previewHash,
    });
    const skill = await readFile(
      path.join(profilePath, "skills/cod/SKILL.md"),
      "utf8",
    );
    assert.match(skill, /capabilities/);
    for (const provider of ["codex", "claude", "kimi"]) {
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [path.join(profilePath, "cod-integration/status-hook.mjs"), provider],
          {
            env: {
              ...process.env,
              COD_CONVERSATION_ID: "bound",
              COD_SOCKET_PATH: "unused",
            },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let stdout = "";
        child.stdout.on("data", (data) => (stdout += data));
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve(stdout) : reject(new Error(`Hook exit ${code}`)),
        );
        child.stdin.end(JSON.stringify({ hook_event_name: "SessionStart" }));
      });
      const parsed = JSON.parse(output);
      assert.equal(
        provider === "kimi"
          ? parsed.message
          : parsed.hookSpecificOutput.additionalContext,
        skill,
      );
    }
  } finally {
    await rm(profilePath, { recursive: true, force: true });
  }
});
test("hook events invoke status CLI for the bound conversation, not payload identity; unrelated sessions and subagents stay untouched", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-hooks-"));
  try {
    const recording = path.join(directory, "calls.jsonl");
    const cli = path.join(directory, "cli.mjs");
    await writeFile(
      cli,
      `import{appendFileSync}from'node:fs';appendFileSync(process.env.RECORDING,JSON.stringify(process.argv.slice(2))+'\\n')`,
    );
    const hook = path.resolve("plugins/cod/hooks/status-hook.mjs");
    const invoke = (
      event: Record<string, unknown>,
      extra: Record<string, string> = {},
    ) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [hook], {
          env: {
            ...process.env,
            COD_CONVERSATION_ID: "bound-conversation",
            COD_SOCKET_PATH: path.join(directory, "fixture.sock"),
            COD_NODE_PATH: process.execPath,
            COD_CLI_PATH: cli,
            RECORDING: recording,
            ...extra,
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
        child.on("error", reject);
        child.on("exit", (code) =>
          code === 0 ? resolve() : reject(new Error(`Hook exit ${code}`)),
        );
        child.stdin.end(JSON.stringify(event));
      });
    for (const event of [
      "UserPromptSubmit",
      "PermissionRequest",
      "PostToolUse",
      "Stop",
    ])
      await invoke({
        hook_event_name: event,
        session_id: "untrusted-payload-identity",
      });
    await invoke({ hook_event_name: "Stop", agent_id: "child" });
    await invoke({ hook_event_name: "Stop" }, { COD_CONVERSATION_ID: "" });
    const calls = (await readFile(recording, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(calls[0].includes("--context"), false);
    assert.deepEqual(calls[1].slice(-2), ["--context", "Approval requested"]);
    assert.equal(calls[2].includes("--context"), false);
    assert.equal(calls[3].includes("--context"), false);
    assert.equal(calls.length, 4);
    assert.deepEqual(
      calls.map((call) => call[5]),
      ["working", "waiting", "working", "ready"],
    );
    for (const call of calls)
      assert.deepEqual(call.slice(0, 4), [
        "conversation",
        "report-status",
        "--id",
        "bound-conversation",
      ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("the versioned Codex Stop forwards only the bound completion fields", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-stop-hook-"));
  try {
    const recording = path.join(directory, "calls.json");
    const cli = path.join(directory, "cli.mjs");
    await writeFile(
      cli,
      `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const check = args[0] === "--cod-messenger-stop";
const event = check ? JSON.parse(readFileSync(0, "utf8")) : undefined;
appendFileSync(process.env.RECORDING, JSON.stringify({ args, event }) + "\\n");
if (check) {
  if (process.env.STOP_REPLY === "fail") process.exit(1);
  process.stdout.write(process.env.STOP_REPLY);
}`,
    );
    const event = {
      hook_event_name: "Stop",
      session_id: "native-fixture",
      turn_id: "turn-fixture",
      stop_hook_active: false,
      last_assistant_message: "Invented private output",
    };
    const hook = path.resolve("plugins/cod/hooks/status-hook.mjs");
    const call = async (
      reply: string,
      provider: string,
      variant = "",
      input: Record<string, unknown> = event,
      token = "invented-owner",
    ) => {
      await writeFile(recording, "");
      const stdout = execFileSync(process.execPath, [hook, provider, variant], {
        input: JSON.stringify(input),
        encoding: "utf8",
        timeout: 5000,
        env: {
          ...process.env,
          COD_CONVERSATION_ID: "bound-conversation",
          COD_SOCKET_PATH: path.join(directory, "fixture.sock"),
          COD_NODE_PATH: process.execPath,
          COD_CLI_PATH: cli,
          COD_MESSENGER_OWNER: token,
          RECORDING: recording,
          STOP_REPLY: reply,
        },
      });
      const calls = (await readFile(recording, "utf8"))
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      return { result: stdout ? JSON.parse(stdout) : undefined, calls };
    };
    const reminder = {
      decision: "block",
      reason: "Send the explicit final.",
    };
    const reply = JSON.stringify(reminder);
    const marked = await call(reply, "codex", "messenger-stop-v1");
    assert.deepEqual(marked, {
      result: reminder,
      calls: [
        {
          args: ["--cod-messenger-stop"],
          event: {
            hook_event_name: "Stop",
            session_id: "native-fixture",
            turn_id: "turn-fixture",
            stop_hook_active: false,
          },
        },
      ],
    });
    const pass = await call("{}", "codex", "messenger-stop-v1", {
      ...event,
      stop_hook_active: true,
    });
    assert.deepEqual(pass.result, {});
    assert.equal(pass.calls[0].event.stop_hook_active, true);
    assert.deepEqual(pass.calls[1].args.slice(0, 6), [
      "conversation",
      "report-status",
      "--id",
      "bound-conversation",
      "--status",
      "ready",
    ]);
    for (const invalid of ["invalid", "fail"]) {
      const unavailable = await call(invalid, "codex", "messenger-stop-v1");
      assert.deepEqual(unavailable.result, {});
      assert.deepEqual(
        unavailable.calls.map(({ args }) => args[0]),
        ["--cod-messenger-stop", "conversation"],
      );
    }
    for (const [provider, variant, token] of [
      ["codex", "", "invented-owner"],
      ["claude", "messenger-stop-v1", "invented-owner"],
      ["codex", "messenger-stop-v1", ""],
    ]) {
      const ordinary = await call(reply, provider, variant, event, token);
      assert.deepEqual(ordinary.result, {});
      assert.deepEqual(
        ordinary.calls.map(({ args }) => args[0]),
        ["conversation"],
      );
    }
    assert.deepEqual(
      await call(reply, "codex", "messenger-stop-v1", {
        ...event,
        agent_id: "invented-child",
      }),
      { result: undefined, calls: [] },
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Only a guidance update preserves a verified bundled integration", async () => {
  const home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-guidance-")),
  );
  try {
    const profilePath = path.join(home, ".codex");
    const options = {
      provider: "codex" as const,
      profilePath,
      bundleRoot: home,
    };
    const skill = path.join(home, "plugins/cod/skills/cod/SKILL.md");
    const hook = path.join(home, "plugins/cod/hooks/status-hook.mjs");
    for (const file of [skill, hook])
      await mkdir(path.dirname(file), { recursive: true });
    await writeFile(skill, "Old guidance");
    await writeFile(hook, "Original runner");
    const discover = async () =>
      (
        await discoverIntegrationProfiles({ home, env: {}, bundleRoot: home })
      )[0];
    assert.ok(!("guidanceOnly" in (await discover())));
    await installIntegration({
      ...options,
      expectedPreviewHash: (await inspectIntegration(options)).previewHash,
    });
    assert.equal((await discover()).installed, true);
    await writeFile(skill, "New guidance");
    const profile = await discover();
    assert.equal(profile.installed, false);
    assert.ok("guidanceOnly" in profile && profile.guidanceOnly);
    assert.equal((await inspectIntegration(options)).installed, false);
    const marker = nativeMarker("codex", profilePath);
    await writeFile(marker, "native\n", { mode: 0o600 });
    assert.ok(!("guidanceOnly" in (await discover())));
    await rm(marker);
    await writeFile(hook, "Updated runner");
    assert.ok(!("guidanceOnly" in (await discover())));
    await writeFile(hook, "Original runner");
    await rm(path.join(profilePath, "hooks.json"));
    assert.ok(!("guidanceOnly" in (await discover())));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("profile discovery respects native homes without creating or exposing configuration", async () => {
  const home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "cod-profile-discovery-")),
  );
  try {
    const profilePath = path.join(home, "custom-codex");
    const options = {
      provider: "codex" as const,
      profilePath,
      bundleRoot: process.cwd(),
    };
    const preview = await inspectIntegration(options);
    await installIntegration({
      ...options,
      expectedPreviewHash: preview.previewHash,
    });
    const profiles = await discoverIntegrationProfiles({
      home,
      env: { CODEX_HOME: profilePath },
      bundleRoot: process.cwd(),
    });
    assert.deepEqual(profiles[0], {
      provider: "codex",
      profilePath,
      exists: true,
      installed: true,
    });
    assert.deepEqual(profiles[1], {
      provider: "claude",
      profilePath: path.join(home, ".claude"),
      exists: false,
      installed: false,
    });
    assert.deepEqual(profiles[2], {
      provider: "kimi",
      profilePath: path.join(home, ".kimi"),
      exists: false,
      installed: false,
    });
    await assert.rejects(readFile(path.join(home, ".kimi", "config.toml")), {
      code: "ENOENT",
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

for (const provider of ["codex", "claude"] as const) {
  for (const linked of provider === "claude" ? [false, true] : [false]) {
    test(`${provider} reviewed native switch and restore${linked ? " through linked settings" : ""}`, async (t) => {
      const root = await realpath(
        await mkdtemp(path.join(os.tmpdir(), "cod-workflow-")),
      );
      t.after(() => rm(root, { recursive: true, force: true }));
      const profilePath = path.join(root, "profile");
      await mkdir(profilePath);
      const marker = nativeMarker(provider, profilePath);
      const settings = path.join(
        profilePath,
        provider === "claude" ? "settings.json" : "hooks.json",
      );
      const config = linked ? path.join(root, "target.json") : settings;
      const personal = {
        hooks: [{ type: "command", command: "echo invented-private" }],
      };
      const initial = JSON.stringify({
        hooks: { Stop: [personal] },
        env: { EXAMPLE: "invented-private" },
      });
      await writeFile(config, initial);
      if (linked) await symlink(config, settings);
      const pathIdentity = (await lstat(settings)).ino;
      const opts = { provider, profilePath, bundleRoot: process.cwd() };
      const preview = async (workflow: "bundled" | "native") => {
        const target = await inspectIntegration({ ...opts, workflow });
        if (linked) {
          assert.equal(target.previewHash, "");
          assert.equal(target.linkedSettings?.review, undefined);
        }
        const options = {
          ...opts,
          workflow,
          expectedLinkedTargetHash: target.linkedSettings?.identity,
        };
        const plan = await inspectIntegration(options);
        assert.doesNotMatch(JSON.stringify(plan), /invented-private/);
        return {
          plan,
          apply: () =>
            installIntegration({
              ...options,
              expectedPreviewHash: plan.previewHash,
            }),
        };
      };
      assert.equal(await readAgentWorkflow(provider, profilePath), "bundled");
      const first = await preview("native");
      assert.equal(first.plan.installed, false);
      await first.apply();
      assert.equal(await readFile(config, "utf8"), initial);
      assert.equal(await readAgentWorkflow(provider, profilePath), "native");
      assert.equal((await lstat(marker)).mode & 0o777, 0o600);
      await assert.rejects(inspectIntegration(opts), /native workflow/);
      const bundled = await preview("bundled");
      assert.equal(Object.keys(bundled.plan.hooks!.add).length, 5);
      await bundled.apply();
      assert.equal(await readAgentWorkflow(provider, profilePath), "bundled");
      const enabled = await readFile(config, "utf8");
      const stale = await preview("native");
      const modified = JSON.parse(enabled);
      modified.env.EXAMPLE = "changed outside";
      const changed = JSON.stringify(modified);
      await writeFile(config, changed);
      await assert.rejects(stale.apply(), /changed/);
      assert.equal(await readFile(config, "utf8"), changed);
      const detach = await preview("native");
      assert.equal(Object.keys(detach.plan.hooks!.remove).length, 5);
      const result = await detach.apply();
      assert.equal(await readFile(result.backups[0], "utf8"), changed);
      assert.equal(await readAgentWorkflow(provider, profilePath), "native");
      const detached = JSON.parse(await readFile(config, "utf8"));
      assert.deepEqual(detached.hooks.Stop, [personal]);
      assert.equal(detached.env.EXAMPLE, "changed outside");
      assert.equal((await preview("native")).plan.installed, true);
      // Crash after removing the registrations and before writing the preference.
      await rm(marker);
      assert.equal(await readAgentWorkflow(provider, profilePath), "bundled");
      await (await preview("native")).apply();
      assert.equal(await readAgentWorkflow(provider, profilePath), "native");
      await (await preview("bundled")).apply();
      assert.equal(await readAgentWorkflow(provider, profilePath), "bundled");
      assert.deepEqual(JSON.parse(await readFile(config, "utf8")), modified);
      if (linked) assert.equal((await lstat(settings)).ino, pathIdentity);
      // Crash just before clearing the preference during restoration.
      await writeFile(marker, "native\n", { mode: 0o600 });
      await (await preview("bundled")).apply();
      assert.equal(await readAgentWorkflow(provider, profilePath), "bundled");
      assert.deepEqual(JSON.parse(await readFile(config, "utf8")), modified);
      await writeFile(marker, "native\n", { mode: 0o644 });
      await assert.rejects(
        readAgentWorkflow(provider, profilePath),
        /private owner/,
      );
      await chmod(marker, 0o600);
      await writeFile(marker, "edited\n");
      await assert.rejects(
        readAgentWorkflow(provider, profilePath),
        /private owner/,
      );
      await rm(marker);
      await symlink(config, marker);
      await assert.rejects(readAgentWorkflow(provider, profilePath), /symlink/);
    });
  }
}
