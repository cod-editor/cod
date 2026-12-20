import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  writeFile,
  mkdir,
  lstat,
  readlink,
  realpath,
  open,
  rename,
  rm,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { applyEdits, modify } from "jsonc-parser";
import {
  hash,
  managedStopCommand,
  read,
  readIntegrationAsset,
  runnerCommand,
  safeAncestors,
  hasUnstableMacApplicationPath,
  unstableMacApplicationRecovery,
  type Manifest,
  type AgentWorkflow,
  readAgentWorkflow,
  nativeMarker,
} from "./agent-plugin-receipt.ts";

export type IntegrationProvider = "codex" | "claude" | "kimi";
export interface IntegrationOptions {
  provider: IntegrationProvider;
  profilePath: string;
  bundleRoot?: string;
  nodePath?: string;
  platform?: NodeJS.Platform;
  expectedLinkedTargetHash?: string;
  workflow?: AgentWorkflow;
}
type ManagedHook = {
  hooks: [{ type: "command"; command: string; timeout: 5 }];
};
export type HookChanges = {
  add: Record<string, ManagedHook[]>;
  remove: Record<string, ManagedHook[]>;
};
type LinkedSettings = {
  path: string;
  target: string;
  identity: string;
  review?: HookChanges;
};
type FileWrite = { path: string; before: string | null; after: string };
type ClaudeSettingsChange = {
  path: string;
  create: boolean;
  hooks: HookChanges;
};
export interface IntegrationPreview {
  provider: IntegrationProvider;
  profilePath: string;
  changes: Array<FileWrite | ClaudeSettingsChange>;
  trustInstructions: string;
  previewHash: string;
  installed: boolean;
  workflow?: AgentWorkflow;
  hooks?: HookChanges;
  linkedSettings?: LinkedSettings;
}
type LinkedSnapshot = {
  link: LinkedSettings;
  binding: string;
  mode: number;
  group: number;
};
type LinkedWrite = {
  target: LinkedSnapshot;
  before: Buffer;
  after: string;
};
type IntegrationPlan = {
  guidanceOnly?: boolean;
  preview: IntegrationPreview;
  writes: FileWrite[];
  linkedWrite?: LinkedWrite;
};
const events = [
  "SessionStart",
  "UserPromptSubmit",
  "PermissionRequest",
  "PostToolUse",
  "Stop",
];
const begin = "# BEGIN Cod managed hooks";
const end = "# END Cod managed hooks";
const maxLinkedSettingsBytes = 4 * 1024 * 1024;
const activeInstalls = new Set<string>();
function stamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function linkedAncestors(file: string): Promise<string[]> {
  const identities: string[] = [];
  for (
    let directory = path.dirname(file);
    directory !== path.dirname(directory);
    directory = path.dirname(directory)
  ) {
    const info = await lstat(directory, { bigint: true });
    if (!info.isDirectory())
      throw new Error(
        `Linked Claude settings require a regular directory: ${directory}`,
      );
    identities.push(`${info.dev}:${info.ino}`);
  }
  return identities;
}

async function linkedSettings(
  file: string,
): Promise<LinkedSnapshot | undefined> {
  const info = await lstat(file, { bigint: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!info?.isSymbolicLink()) return;
  const link = await readlink(file);
  const target = path.resolve(path.dirname(file), link);
  const [profileAncestors, targetAncestors] = await Promise.all([
    linkedAncestors(file),
    linkedAncestors(target),
  ]);
  const targetInfo = await lstat(target, { bigint: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        `Linked Claude settings target does not exist: ${target}`,
      );
    throw error;
  });
  if (
    !targetInfo.isFile() ||
    targetInfo.uid !== BigInt(process.getuid?.() ?? -1)
  )
    throw new Error(
      "Linked Claude settings must point to a regular file you own",
    );
  if ((await realpath(file)) !== target)
    throw new Error(
      "Linked Claude settings must resolve directly to the reviewed target",
    );
  const binding = hash(
    JSON.stringify([
      file,
      link,
      stamp(info),
      target,
      profileAncestors,
      targetAncestors,
    ]),
  );
  return {
    link: {
      path: file,
      target,
      identity: hash(`${binding}:${stamp(targetInfo)}`),
    },
    binding,
    mode: Number(targetInfo.mode & 0o777n),
    group: Number(targetInfo.gid),
  };
}

async function readLinkedSettings(link: LinkedSettings): Promise<Buffer> {
  const file = await open(
    link.target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.uid !== BigInt(process.getuid?.() ?? -1) ||
      (await linkedSettings(link.path))?.link.identity !== link.identity ||
      stamp(before) !== stamp(await lstat(link.target, { bigint: true }))
    )
      throw new Error(
        "Linked Claude settings changed. Review the target again.",
      );
    if (before.size > BigInt(maxLinkedSettingsBytes))
      throw new Error("Linked Claude settings exceed the 4 MiB review limit");
    const contents = Buffer.alloc(Number(before.size) + 1);
    const { bytesRead } = await file.read(contents, 0, contents.length, 0);
    if (
      BigInt(bytesRead) !== before.size ||
      stamp(before) !== stamp(await file.stat({ bigint: true })) ||
      (await linkedSettings(link.path))?.link.identity !== link.identity ||
      stamp(before) !== stamp(await lstat(link.target, { bigint: true }))
    )
      throw new Error(
        "Linked Claude settings changed. Review the target again.",
      );
    return contents.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

const managedHook = (command: string): ManagedHook => ({
  hooks: [{ type: "command", command, timeout: 5 }],
});

function editLinkedHooks(
  original: string,
  config: { hooks?: Record<string, unknown[]> | null },
  review: HookChanges,
): string {
  let result = original;
  const hooks = { ...config.hooks };
  const edit = (key: string[], value: unknown) => {
    result = applyEdits(result, modify(result, key, value, {}));
  };
  if (config.hooks == null) {
    edit(["hooks"], review.add);
    Object.assign(hooks, review.add);
  } else {
    for (const event of events) {
      const remove = review.remove[event] ?? [];
      const add = review.add[event] ?? [];
      if (!remove.length && !add.length) continue;
      const key = ["hooks", event];
      const entries = hooks[event];
      if (entries == null) {
        edit(key, add);
        hooks[event] = add;
        continue;
      }
      const keeps = (entry: unknown) =>
        !remove.some((owned) => isDeepStrictEqual(entry, owned));
      const remaining = entries.filter(keeps);
      // jsonc-parser can leave the closing brace of the last item in a
      // compact array when removing by index. Replace only this event list.
      hooks[event] = [...remaining, ...add];
      edit(key, hooks[event]);
    }
  }
  let matches = false;
  try {
    matches = isDeepStrictEqual(JSON.parse(result), { ...config, hooks });
  } catch {
    // Parser diagnostics may include a private snippet of the settings.
  }
  if (!matches)
    throw new Error("Could not apply only Cod hooks to the linked settings");
  if (Buffer.byteLength(result) > maxLinkedSettingsBytes)
    throw new Error(
      "Updated linked Claude settings exceed the 4 MiB review limit",
    );
  return result;
}

export async function inspectIntegration(
  options: IntegrationOptions,
): Promise<IntegrationPreview> {
  return (await planIntegration(options)).preview;
}

async function integrationProfile(options: IntegrationOptions) {
  if (!["codex", "claude", "kimi"].includes(options.provider))
    throw new Error("Unsupported provider");
  if (!path.isAbsolute(options.profilePath))
    throw new Error("Provider profile path must be absolute");
  if (
    hasUnstableMacApplicationPath(
      options.nodePath ?? process.execPath,
      options.platform,
    )
  )
    throw new Error(unstableMacApplicationRecovery);
  const profilePath = path.resolve(options.profilePath);
  await safeAncestors(profilePath);
  const configPath = path.join(
    profilePath,
    options.provider === "kimi"
      ? "config.toml"
      : options.provider === "claude"
        ? "settings.json"
        : "hooks.json",
  );
  const snapshot =
    options.provider === "claude"
      ? await linkedSettings(configPath)
      : undefined;
  const link = snapshot?.link;
  const regularClaude = options.provider === "claude" && !link;
  const directory = path.join(profilePath, "cod-integration");
  if (link?.target.startsWith(directory + path.sep))
    throw new Error(
      "Linked Claude settings must be outside Cod's managed files",
    );
  const expectedLink = options.expectedLinkedTargetHash;
  if (expectedLink !== undefined && link?.identity !== expectedLink)
    throw new Error("Linked Claude settings changed. Review the target again.");
  return {
    profilePath,
    configPath,
    snapshot,
    link,
    regularClaude,
    directory,
    expectedLink,
  };
}

async function integrationReceipt(
  directory: string,
  provider: IntegrationProvider,
) {
  await safeAncestors(directory);
  const manifestPath = path.join(directory, "manifest.json");
  const previousText = await read(manifestPath);
  let previous: Manifest | undefined;
  try {
    previous = previousText ? JSON.parse(previousText) : undefined;
  } catch (error) {
    if (provider === "kimi") throw error;
    if (provider === "codex")
      throw new Error(
        "Codex integration manifest.json contains invalid JSON. Restore the manifest and preview again.",
      );
    throw new Error(
      "Claude integration manifest.json contains invalid JSON. Restore the manifest and preview again.",
    );
  }
  return { previous, previousText, manifestPath };
}

async function readProfileConfig(configPath: string, link?: LinkedSettings) {
  const linkedContents = link ? await readLinkedSettings(link) : undefined;
  const before = linkedContents?.toString("utf8") ?? (await read(configPath));
  if (linkedContents && !linkedContents.equals(Buffer.from(before!)))
    throw new Error("Linked Claude settings must contain valid UTF-8");
  return { before, linkedContents };
}

function parseHookConfig(
  before: string | null,
  regularClaude: boolean,
  link?: LinkedSettings,
) {
  let config;
  try {
    config = before ? JSON.parse(before) : {};
  } catch {
    if (link) throw new Error("Linked Claude settings must contain valid JSON");
    if (regularClaude)
      throw new Error(
        "Claude settings.json contains invalid JSON. Fix the file and preview again.",
      );
    throw new Error(
      "Codex hooks.json contains invalid JSON. Fix the file and preview again.",
    );
  }
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error(
      regularClaude
        ? "Claude settings.json must contain a JSON object. Fix the file and preview again."
        : "Provider config must be an object",
    );
  const hooks = config.hooks ?? {};
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks))
    throw new Error(
      regularClaude
        ? "The hooks in Claude settings.json must be a JSON object. Fix the file and preview again."
        : "Provider hooks must be an object",
    );
  return { config, hooks };
}

async function verifyReceipt(
  options: IntegrationOptions,
  directory: string,
  previous: Manifest,
) {
  const runnerPath = path.join(directory, "status-hook.mjs");
  // The executable may have moved since setup. Verify the old command against
  // this profile's runner without trusting or executing a manifest command.
  const executable = /^ELECTRON_RUN_AS_NODE=1 '((?:[^']|'\\'')+)' /
    .exec(previous?.command ?? "")?.[1]
    .replaceAll("'\\''", "'");
  if (
    !previous ||
    !executable ||
    !path.isAbsolute(executable) ||
    previous.command !==
      runnerCommand(options.provider, executable, runnerPath) ||
    (previous.stopCommand !== undefined &&
      (options.provider !== "codex" ||
        previous.stopCommand !== managedStopCommand(previous.command)))
  )
    throw new Error("Cannot verify the managed hook receipt");
  for (const name of ["status-hook.mjs", "SKILL.md"]) {
    const contents = await read(path.join(directory, name));
    if (contents === null || previous.hashes?.[name] !== hash(contents))
      throw new Error("Managed integration file missing or edited: " + name);
  }
}

// The configuration is replaced atomically. A complete group or no group can
// also be seen after a crash between the config and preference writes.
function workflowHooks(
  hooks: Record<string, unknown[]>,
  previous: Manifest | undefined,
  command: string,
  stopCommand: string | undefined,
  target: AgentWorkflow,
): HookChanges {
  const changes: HookChanges = { add: {}, remove: {} };
  const known = new Set(
    [
      command,
      stopCommand,
      previous?.command,
      previous?.stopCommand,
      ...(previous?.linkedCommands ?? []),
    ].filter(Boolean),
  );
  let found = 0;
  for (const event of events) {
    const entries = hooks[event] ?? [];
    if (!Array.isArray(entries)) throw new Error("Invalid hook list: " + event);
    const candidates = entries.filter((entry) => {
      const list = (entry as { hooks?: unknown } | null)?.hooks;
      return (
        Array.isArray(list) && list.some((hook) => known.has(hook?.command))
      );
    });
    const owned =
      previous &&
      managedHook(
        event === "Stop"
          ? (previous.stopCommand ?? previous.command)
          : previous.command,
      );
    if (
      candidates.length > 1 ||
      (candidates.length && !isDeepStrictEqual(candidates[0], owned))
    )
      throw new Error("Missing, edited or ambiguous managed hook: " + event);
    const desired =
      target === "bundled"
        ? managedHook(event === "Stop" ? (stopCommand ?? command) : command)
        : undefined;
    if (candidates.length) found++;
    if (owned && candidates.length && !isDeepStrictEqual(owned, desired))
      changes.remove[event] = [owned];
    if (desired && !isDeepStrictEqual(candidates[0], desired))
      changes.add[event] = [desired];
  }
  if (found && found !== events.length)
    throw new Error("Incomplete managed hook group. Review agent setup.");
  return changes;
}

async function planIntegration(
  options: IntegrationOptions,
): Promise<IntegrationPlan> {
  const {
    profilePath,
    configPath,
    snapshot,
    link,
    regularClaude,
    directory,
    expectedLink,
  } = await integrationProfile(options);
  const target = options.workflow;
  if (target && options.provider === "kimi")
    throw new Error("Unsupported provider");
  const current =
    options.provider === "kimi"
      ? "bundled"
      : await readAgentWorkflow(options.provider, profilePath);
  if (!target && current === "native")
    throw new Error(
      "Review the native workflow before restoring the bundled integration",
    );
  const trustInstructions =
    target === "native"
      ? "Use the provider's own hooks on the next idle start. Existing chat history is retained."
      : options.provider === "codex"
        ? "Open Codex with this CODEX_HOME, run /hooks, and review and trust the Cod hooks. Cod never grants hook trust itself. Restart the Cod conversation after approval."
        : "Restart the provider session to load these hooks. Review them in the provider's hook settings. Hooks report only sessions launched by Cod; native live compatibility is not established by installation.";
  if (link && expectedLink === undefined)
    return {
      preview: {
        provider: options.provider,
        profilePath,
        changes: [],
        ...(target && { workflow: current }),
        previewHash: "",
        installed: false,
        trustInstructions,
        linkedSettings: link,
      },
      writes: [],
    };

  const { manifestPath, previousText, previous } = await integrationReceipt(
    directory,
    options.provider,
  );
  if (target && previous) await verifyReceipt(options, directory, previous);
  const runnerPath = path.join(directory, "status-hook.mjs");
  const command = runnerCommand(
    options.provider,
    options.nodePath ?? process.execPath,
    runnerPath,
  );
  // Codex reviews the new Stop declaration separately from the status hooks.
  const stopCommand =
    options.provider === "codex" ? managedStopCommand(command) : undefined;
  const [runner, skill] =
    target === "native"
      ? ["", ""]
      : await Promise.all([
          readIntegrationAsset(
            "plugins/cod/hooks/status-hook.mjs",
            options.bundleRoot,
          ),
          readIntegrationAsset(
            "plugins/cod/skills/cod/SKILL.md",
            options.bundleRoot,
          ),
        ]);
  const payloads: Record<string, string> = {
    "status-hook.mjs": runner,
    "SKILL.md": skill,
    ...(options.provider === "kimi" ? { "../skills/cod/SKILL.md": skill } : {}),
  };
  const writes: FileWrite[] = [];
  for (const [name, after] of Object.entries(payloads)) {
    const file = path.join(directory, name);
    await safeAncestors(file);
    const before = await read(file);
    if (
      before !== null &&
      (!previous || previous.hashes[name] !== hash(before))
    )
      throw new Error(
        `Integration file was edited or is not owned by Cod: ${file}`,
      );
    if (target !== "native" && before !== after)
      writes.push({ path: file, before, after });
  }
  const { before, linkedContents } = await readProfileConfig(configPath, link);
  let linkedWrite: LinkedWrite | undefined;
  let workflowChanges: HookChanges | undefined;
  let claudeSettingsChange: ClaudeSettingsChange | undefined;
  let after = "",
    block: string | undefined;
  if (target) {
    const { config, hooks } = parseHookConfig(before, regularClaude, link);
    workflowChanges = workflowHooks(
      hooks,
      previous,
      command,
      stopCommand,
      target,
    );
    if (link) link.review = workflowChanges;
    if (
      Object.keys(workflowChanges.remove).length ||
      Object.keys(workflowChanges.add).length
    ) {
      after = editLinkedHooks(before ?? "{}", config, workflowChanges);
      if (snapshot)
        linkedWrite = { target: snapshot, before: linkedContents!, after };
      else writes.push({ path: configPath, before, after });
    }
  } else if (options.provider === "kimi") {
    let remainder = before ?? "";
    if (previous?.block) {
      if (!remainder.includes(previous.block))
        throw new Error(
          "Managed Kimi hook block was edited; merge it manually",
        );
      remainder = remainder.replace(previous.block, "");
    }
    if (remainder.includes(begin) || remainder.includes(end))
      throw new Error("Unowned Cod hook marker found");
    block = `${begin}\n${events.map((event) => `[[hooks]]\nevent = ${JSON.stringify(event)}\ncommand = ${JSON.stringify(command)}\ntimeout = 5\n`).join("\n")}${end}\n`;
    after = remainder.replace(/\n*$/, "") + "\n\n" + block;
  } else {
    const { config, hooks } = parseHookConfig(before, regularClaude, link);
    const reviewed: HookChanges = {
      add: {},
      remove: {},
    };
    const oldCommands = [
      previous?.command,
      ...(previous?.linkedCommands ?? []),
    ].filter((item): item is string => !!item && item !== command);
    const managedCommands = [command, ...oldCommands];
    for (const event of events) {
      const stop = event === "Stop" && stopCommand !== undefined;
      const desired = managedHook(stop ? stopCommand : command);
      let entries: unknown[] = hooks[event] ?? [];
      if (!Array.isArray(entries))
        throw new Error(
          regularClaude
            ? `The ${event} hooks in Claude settings.json must be a list. Fix the file and preview again.`
            : `Invalid hook list: ${event}`,
        );
      if (link) {
        for (const entry of entries) {
          const hookList = (entry as { hooks?: unknown } | null)?.hooks;
          if (
            Array.isArray(hookList) &&
            hookList.some((hook) => managedCommands.includes(hook?.command)) &&
            !managedCommands.some((owned) =>
              isDeepStrictEqual(entry, managedHook(owned)),
            )
          )
            throw new Error(
              `Managed ${event} hook was edited in linked settings`,
            );
        }
        const outdated = entries.filter((entry): entry is ManagedHook =>
          oldCommands.some((item) =>
            isDeepStrictEqual(entry, managedHook(item)),
          ),
        );
        if (outdated.length) reviewed.remove[event] = outdated;
        if (!entries.some((entry) => isDeepStrictEqual(entry, desired)))
          reviewed.add[event] = [desired];
        continue;
      }
      if (previous) {
        const owned = managedHook(
          stop ? (previous.stopCommand ?? previous.command) : previous.command,
        );
        const index = entries.findIndex(
          (entry) => JSON.stringify(entry) === JSON.stringify(owned),
        );
        if (index < 0)
          throw new Error(
            `Managed ${event} hook was edited; merge it manually`,
          );
        if (options.provider === "codex") {
          entries[index] = desired;
          continue;
        }
        if (!isDeepStrictEqual(owned, desired)) {
          reviewed.remove[event] = [owned];
          reviewed.add[event] = [desired];
        }
        entries = entries.filter((_, at) => at !== index);
      } else if (regularClaude) {
        reviewed.add[event] = [desired];
      }
      hooks[event] = [...entries, desired];
    }
    if (snapshot) {
      snapshot.link.review = reviewed;
      if (
        Object.keys(reviewed.add).length ||
        Object.keys(reviewed.remove).length
      ) {
        linkedWrite = {
          target: snapshot,
          before: linkedContents!,
          after: editLinkedHooks(before!, config, reviewed),
        };
      }
    } else {
      config.hooks = hooks;
      after = JSON.stringify(config, null, 2) + "\n";
      if (regularClaude)
        claudeSettingsChange = {
          path: configPath,
          create: before === null,
          hooks: reviewed,
        };
    }
  }
  if (!target && !link && before !== after)
    writes.push({ path: configPath, before, after });
  const manifest: Manifest = {
    hashes: Object.fromEntries(
      Object.entries(payloads).map(([name, text]) => [name, hash(text)]),
    ),
    command,
    ...(stopCommand ? { stopCommand } : {}),
    ...(block ? { block } : {}),
  };
  // Installed files were checked against the previous receipt above. A skill
  // update changes the receipt too, but leaves the enabled hooks untouched.
  const guidanceOnly =
    !!previous &&
    !target &&
    !linkedWrite &&
    previous.command === command &&
    previous.stopCommand === stopCommand &&
    previous.block === block &&
    writes.length > 0 &&
    writes.every(
      (write) =>
        write.before !== null && path.basename(write.path) === "SKILL.md",
    );
  const manifestText = JSON.stringify(manifest, null, 2) + "\n";
  if (target !== "native" && previousText !== manifestText)
    writes.push({
      path: manifestPath,
      before: previousText,
      after: manifestText,
    });
  return {
    preview: {
      provider: options.provider,
      profilePath,
      ...(target && { workflow: current, hooks: workflowChanges }),
      changes: target
        ? []
        : writes.map((write) =>
            claudeSettingsChange?.path === write.path
              ? claudeSettingsChange
              : write,
          ),
      previewHash: hash(
        JSON.stringify({
          provider: options.provider,
          profilePath,
          changes: writes,
          ...(target && { target, current, before, previousText }),
          ...(link ? { link, linkedContent: hash(linkedContents!) } : {}),
          ...(linkedWrite
            ? { linkedReplacement: hash(linkedWrite.after) }
            : {}),
        }),
      ),
      installed:
        (!target || target === current) && writes.length === 0 && !linkedWrite,
      trustInstructions,
      ...(link ? { linkedSettings: link } : {}),
    },
    writes,
    linkedWrite,
    guidanceOnly,
  };
}
export async function installIntegration(
  options: IntegrationOptions & {
    expectedPreviewHash: string;
    checkIdle?: () => void;
  },
) {
  const key = path.resolve(options.profilePath);
  if (activeInstalls.has(key))
    throw new Error(
      "Integration changes are already being applied to this profile",
    );
  activeInstalls.add(key);
  try {
    return await applyIntegration(options);
  } finally {
    activeInstalls.delete(key);
  }
}

async function applyIntegration(
  options: IntegrationOptions & {
    expectedPreviewHash: string;
    checkIdle?: () => void;
  },
) {
  const { preview, writes, linkedWrite } = await planIntegration(options);
  if (
    (preview.linkedSettings && !preview.linkedSettings.review) ||
    preview.previewHash !== options.expectedPreviewHash
  )
    throw new Error(
      "Integration preview changed; review the updated files before installing",
    );
  options.checkIdle?.();
  const backups: string[] = [];
  const written: FileWrite[] = [];
  let linkedBackup: string | undefined;
  let workflowCommitted = false;
  try {
    for (const change of writes) {
      await safeAncestors(change.path);
      if ((await read(change.path)) !== change.before)
        throw new Error("Configuration changed during installation");
      await mkdir(path.dirname(change.path), { recursive: true });
      if (change.before !== null) {
        const backup = `${change.path}.cod-backup-${randomUUID()}`;
        await writeFile(backup, change.before, { flag: "wx", mode: 0o600 });
        backups.push(backup);
      }
      const temporary = `${change.path}.cod-new-${randomUUID()}`;
      await writeFile(temporary, change.after, { flag: "wx", mode: 0o600 });
      try {
        if ((await read(change.path)) !== change.before)
          throw new Error("Configuration changed during installation");
        options.checkIdle?.();
        await rename(temporary, change.path);
      } finally {
        await rm(temporary, { force: true });
      }
      written.push(change);
    }
    if (linkedWrite) {
      const { link, binding, mode, group } = linkedWrite.target;
      const backup = `${link.target}.cod-backup-${randomUUID()}`;
      const temporary = `${link.target}.cod-new-${randomUUID()}`;
      if ((await linkedSettings(link.path))?.link.identity !== link.identity)
        throw new Error(
          "Linked Claude settings changed. Review the target again.",
        );
      const staged = await open(temporary, "wx", 0o600);
      try {
        try {
          await staged.writeFile(linkedWrite.after);
          const stagedInfo = await staged.stat();
          if (stagedInfo.gid !== group)
            await staged.chown(stagedInfo.uid, group);
          await staged.chmod(mode);
          await staged.sync();
        } finally {
          await staged.close();
        }
        await writeFile(backup, linkedWrite.before, {
          flag: "wx",
          mode: 0o600,
        });
        backups.push(backup);
        const rechecked = await planIntegration(options);
        if (rechecked.writes.length)
          throw new Error(
            "Integration changed while applying; review the current files again",
          );
        if (!(await readLinkedSettings(link)).equals(linkedWrite.before))
          throw new Error(
            "Linked Claude settings changed. Review the target again.",
          );
        options.checkIdle?.();
        await rename(temporary, link.target);
        linkedBackup = backup;
      } finally {
        await rm(temporary, { force: true });
      }

      const updated = await linkedSettings(link.path);
      if (
        updated?.binding !== binding ||
        !(await readLinkedSettings(updated.link)).equals(
          Buffer.from(linkedWrite.after),
        )
      )
        throw new Error("Could not verify the applied settings");
      options = { ...options, expectedLinkedTargetHash: updated.link.identity };
    }
    if (options.workflow && options.provider !== "kimi") {
      const marker = nativeMarker(options.provider, options.profilePath);
      const ready = await planIntegration(options);
      if (
        ready.writes.length ||
        ready.linkedWrite ||
        ready.preview.workflow !== preview.workflow
      )
        throw new Error(
          "Agent setup changed during apply. Review the current files again.",
        );
      if (options.workflow !== preview.workflow) {
        await safeAncestors(marker);
        options.checkIdle?.();
        if (options.workflow === "native") {
          await mkdir(path.dirname(marker), { recursive: true, mode: 0o700 });
          await writeFile(marker, "native\n", { flag: "wx", mode: 0o600 });
        } else await rm(marker);
        workflowCommitted = true;
      }
    }
    const result = await inspectIntegration(options);
    if (!result.installed)
      throw new Error("Could not verify the installed integration");
    return { ...result, backups };
  } catch (error) {
    // After committing the owner preference, rolling back just the hooks
    // would leave native mode with Cod hooks (or the reverse).
    if (workflowCommitted)
      throw new Error(
        "The workflow changed, but Cod could not verify it. Reopen agent integration to check the current workflow before applying more changes.",
        { cause: error },
      );
    if (linkedBackup)
      throw new Error(
        `Could not verify the applied integration. The original settings are backed up at ${linkedBackup}`,
        { cause: error },
      );
    for (const change of written.reverse()) {
      if ((await read(change.path)) !== change.after) continue;
      if (change.before === null) await rm(change.path);
      else await writeFile(change.path, change.before, { mode: 0o600 });
    }
    throw error;
  }
}

export async function discoverIntegrationProfiles(
  options: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    bundleRoot?: string;
    nodePath?: string;
    platform?: NodeJS.Platform;
  } = {},
) {
  const home = options.home ?? os.homedir();
  const env = options.env ?? process.env;
  return Promise.all(
    (["codex", "claude", "kimi"] as const).map(async (provider) => {
      const variable = {
        codex: "CODEX_HOME",
        claude: "CLAUDE_CONFIG_DIR",
        kimi: "KIMI_CODE_HOME",
      }[provider];
      const profilePath = path.resolve(
        env[variable] || path.join(home, `.${provider}`),
      );
      let exists = false;
      try {
        exists = (await lstat(profilePath)).isDirectory();
        if (
          provider !== "kimi" &&
          (await readAgentWorkflow(provider, profilePath)) === "native"
        )
          return {
            provider,
            profilePath,
            exists,
            installed: false,
            workflow: "native" as const,
          };
        const { preview, guidanceOnly } = await planIntegration({
          provider,
          profilePath,
          bundleRoot: options.bundleRoot,
          nodePath: options.nodePath,
          platform: options.platform,
        });
        return {
          provider,
          profilePath,
          exists,
          installed: preview.installed,
          ...(guidanceOnly ? { guidanceOnly: true } : {}),
          ...(preview.linkedSettings ? { linked: true } : {}),
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return { provider, profilePath, exists: false, installed: false };
        return {
          provider,
          profilePath,
          exists,
          installed: false,
          error:
            "Could not inspect the provider profile. Open integration settings to review it.",
        };
      }
    }),
  );
}
