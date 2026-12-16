import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gitWorktreeScope } from "../projects/index.ts";

const maximumTrustFileBytes = 8 * 1024 * 1024;

async function worktreeContaining(
  directory: string,
): Promise<string | undefined> {
  for (let current = directory; ; current = dirname(current)) {
    try {
      await lstat(join(current, ".git"));
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (dirname(current) === current) return;
  }
}

function inside(directory: string, file: string): boolean {
  const difference = relative(directory, file);
  return (
    difference !== ".." &&
    !difference.startsWith(".." + sep) &&
    !isAbsolute(difference)
  );
}

export async function claudeExecutableOutsideProject(
  cwd: string,
  executable: string,
) {
  const directory = await realpath(cwd);
  const root = (await worktreeContaining(directory)) ?? directory;
  return !inside(root, executable) && !inside(root, await realpath(executable));
}

export function claudeProjectModelDefaultsOnly(settings: unknown): boolean {
  if (!settings || typeof settings !== "object" || Array.isArray(settings))
    return false;
  return Object.entries(settings).every(([key, value]) => {
    if (typeof value !== "string") return false;
    if (key === "model") return /^[!-~]{1,256}$/.test(value);
    return (
      key === "effortLevel" &&
      ["low", "medium", "high", "xhigh", "max"].includes(value)
    );
  });
}

/** Treat malformed and unreadable project settings as unknown overrides. */
export async function claudeProjectGatewayOverrides(
  cwd: string,
): Promise<boolean> {
  let directory = await realpath(cwd);
  const root = (await worktreeContaining(directory)) ?? directory;
  while (true) {
    for (const name of ["settings.json", "settings.local.json"]) {
      try {
        const file = await open(
          join(directory, ".claude", name),
          constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
        );
        try {
          const stat = await file.stat();
          if (!stat.isFile() || stat.size > 1024 * 1024) return true;
          const bytes = Buffer.alloc(stat.size + 1);
          const { bytesRead } = await file.read(bytes);
          if (
            bytesRead !== stat.size ||
            !claudeProjectModelDefaultsOnly(
              JSON.parse(bytes.toString("utf8", 0, bytesRead)),
            )
          )
            return true;
        } finally {
          await file.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
      }
    }
    if (directory === root) return false;
    directory = dirname(directory);
  }
}

export async function claudeProjectTrusted(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    if (env.GIT_DIR || env.GIT_WORK_TREE || env.GIT_COMMON_DIR) return false;
    const directory = await realpath(cwd);
    const worktree = await worktreeContaining(directory);
    const roots = worktree ? await gitWorktreeScope(worktree) : [directory];
    const [project] = roots;
    if (!project) return false;
    const profile = resolve(
      directory,
      env.CLAUDE_CONFIG_DIR || env.HOME || homedir(),
    );
    const location = join(profile, ".claude.json");
    const config = await realpath(location);
    // A checked-out project cannot provide the record that vouches for it.
    if (roots.some((root) => inside(root, location) || inside(root, config)))
      return false;
    const file = await open(
      config,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    try {
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        stat.uid !== process.getuid?.() ||
        (stat.mode & 0o022) !== 0 ||
        stat.size > maximumTrustFileBytes
      )
        return false;
      const data = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(data);
      if (bytesRead !== stat.size) return false;
      const { projects } = JSON.parse(data.toString("utf8", 0, bytesRead)) as {
        projects?: Record<string, { hasTrustDialogAccepted?: boolean }>;
      };
      return projects?.[project]?.hasTrustDialogAccepted === true;
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}
