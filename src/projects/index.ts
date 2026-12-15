import { execFile } from "node:child_process";
import { realpath, stat, lstat, opendir, open } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute, join, relative, sep, dirname } from "node:path";

const SKIP = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".cache",
  ".next",
  ".turbo",
  ".venv",
  "target",
]);
const MAX_ENTRIES = 20_000;
const MAX_FILE = 2 * 1024 * 1024;
const MAX_SEARCH_BYTES = 32 * 1024 * 1024;
const MAX_GIT_BYTES = 8 * 1024 * 1024;
const inside = (root: string, path: string) =>
  path === root ||
  (!relative(root, path).startsWith(`..${sep}`) &&
    relative(root, path) !== ".." &&
    !isAbsolute(relative(root, path)));
const unavailableCodes = new Set([
  "EACCES",
  "EPERM",
  "ENOENT",
  "ENOTDIR",
  "ELOOP",
  "EIO",
  "ESTALE",
]);
function isUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && unavailableCodes.has(code);
}
interface Repository {
  root: string;
  branch: string | null;
  head: string | null;
}
interface Entry {
  name: string;
  path: string;
  kind: "file" | "directory";
  root: string;
}
interface Match {
  path: string;
  root: string;
  line: number;
  text: string;
}

function git(
  cwd: string,
  args: string[],
  noLazyFetch = false,
): Promise<string> {
  const environment = { ...process.env };
  // Git must address cwd, not an inherited repository/index/object store or injected config.
  for (const key of Object.keys(environment)) {
    if (
      [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_COMMON_DIR",
        "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
        "GIT_PREFIX",
        "GIT_CONFIG",
        "GIT_CONFIG_COUNT",
        "GIT_CONFIG_PARAMETERS",
      ].includes(key) ||
      /^GIT_CONFIG_(KEY|VALUE)_/.test(key)
    )
      delete environment[key];
  }
  return runGit(cwd, args, {
    ...environment,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    ...(noLazyFetch ? { GIT_NO_LAZY_FETCH: "1" } : {}),
  });
}

function runGit(
  cwd: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["--no-pager", ...args],
      { cwd, encoding: "utf8", maxBuffer: MAX_GIT_BYTES, timeout: 15_000, env },
      (error, stdout) => {
        if (error)
          reject(
            new Error(
              error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
                ? "Git output exceeded 8 MiB limit"
                : `Git command failed (${String(error.code ?? "unknown")})`,
            ),
          );
        else resolve(stdout);
      },
    );
  });
}

export async function gitWorktreeScope(worktree: string): Promise<string[]> {
  const output = await git(worktree, ["worktree", "list", "--porcelain", "-z"]);
  const roots = await Promise.all(
    output
      .split("\0")
      .filter((field) => field.startsWith("worktree "))
      .map((field) =>
        realpath(field.slice("worktree ".length)).catch(() => undefined),
      ),
  );
  // The main checkout is first. Confirm the originating worktree also exists.
  const main = roots[0];
  if (!main || !roots.includes(worktree)) return [];
  if (main !== worktree) {
    const [mainGitDir, worktreeGitDir] = await Promise.all(
      [main, worktree].map(async (root) =>
        realpath(
          (
            await git(root, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ])
          ).replace(/\n$/, ""),
        ),
      ),
    );
    if (mainGitDir !== worktreeGitDir) return [];
  }
  return roots.filter((root): root is string => root !== undefined);
}

export interface ReviewGitPath {
  oldPath: string | null;
  newPath: string | null;
}

function reviewDiffOutput(output: string): {
  patch: string;
  paths: ReviewGitPath[];
} {
  if (!output) return { patch: "", paths: [] };
  const separator = output.indexOf("\0\0");
  if (separator < 0) throw new Error("Invalid Git review file list");
  const entries = output.slice(0, separator).split("\0");
  const paths: ReviewGitPath[] = [];
  for (let index = 0; index < entries.length;) {
    const status = entries[index++].split(" ").at(-1)?.[0];
    const first = entries[index++];
    const second = status === "R" || status === "C" ? entries[index++] : first;
    if (!status || !first || !second)
      throw new Error("Invalid Git review file entry");
    paths.push({
      oldPath: status === "A" ? null : first,
      newPath: status === "D" ? null : second,
    });
  }
  return { patch: output.slice(separator + 2), paths };
}

export interface ReviewTreeEntry {
  name: string;
  kind: "file" | "directory";
}

async function gitRoot(directory: string): Promise<string | undefined> {
  try {
    return await realpath(
      (await git(directory, ["rev-parse", "--show-toplevel"])).replace(
        /\n$/,
        "",
      ),
    );
  } catch {
    return undefined;
  }
}

async function gitHead(root: string) {
  try {
    return (await git(root, ["rev-parse", "--verify", "HEAD"])).trim();
  } catch {
    return null; // Unborn branch.
  }
}

// Match the recursive walk's boundaries without scanning unrelated directories.
async function nestedRepository(roots: string[], directory: string) {
  if (
    !roots.some((root) => {
      if (directory === root || !inside(root, directory)) return false;
      const parts = relative(root, directory).split(sep);
      return parts.length <= 128 && !parts.some((part) => SKIP.has(part));
    })
  )
    return false;
  try {
    if ((await realpath(directory)) !== directory) return false;
    await stat(join(directory, ".git"));
    return true;
  } catch {
    return false;
  }
}

export class ProjectService {
  private readonly configured: string[];
  constructor(options: { roots: string[] }) {
    if (
      !Array.isArray(options.roots) ||
      options.roots.some(
        (root) => typeof root !== "string" || !isAbsolute(root),
      )
    )
      throw new Error("Project roots must be absolute directories");
    this.configured = [...options.roots];
  }
  private async resolveRoot(root: string): Promise<string> {
    const path = await realpath(root);
    if (!(await stat(path)).isDirectory())
      throw new Error("Project root is not a directory");
    return path;
  }
  private async roots(): Promise<string[]> {
    return [
      ...new Set(
        await Promise.all(
          this.configured.map((root) => this.resolveRoot(root)),
        ),
      ),
    ];
  }
  private async availableRoots() {
    const resolved = await Promise.allSettled(
      this.configured.map((root) => this.resolveRoot(root)),
    );
    const roots = new Set<string>();
    let partial = false;
    for (const result of resolved) {
      if (result.status === "fulfilled") roots.add(result.value);
      else partial = true;
    }
    return { roots: [...roots], partial };
  }
  private rootFor(roots: string[], path: string): string {
    const root = roots
      .filter((root) => inside(root, path))
      .sort((a, b) => b.length - a.length)[0];
    if (!root) throw new Error("Path is outside project roots");
    return root;
  }
  async list(directory?: string): Promise<Entry[]> {
    const roots = directory
      ? (await this.availableRoots()).roots
      : await this.roots();
    const dirs = directory ? [await realpath(directory)] : roots;
    if (directory) {
      const root = this.rootFor(roots, dirs[0]);
      let cursor = directory;
      if (!isAbsolute(cursor)) throw new Error("Directory must be absolute");
      while (true) {
        if ((await lstat(cursor)).isSymbolicLink())
          throw new Error("Directory symlink traversal is not allowed");
        if ((await realpath(cursor)) === root) break;
        const parent = dirname(cursor);
        if (parent === cursor)
          throw new Error("Directory is outside project roots");
        cursor = parent;
      }
    }
    const found = new Map<string, Entry>();
    for (const dir of dirs) {
      const root = this.rootFor(roots, dir);
      if (!(await stat(dir)).isDirectory())
        throw new Error("Target is not a directory");
      // Explicit paths must not bypass excluded directories.
      if (
        relative(root, dir)
          .split(sep)
          .some((part) => SKIP.has(part))
      )
        throw new Error("Directory is excluded");
      for await (const item of await opendir(dir)) {
        if (SKIP.has(item.name)) continue;
        const path = join(dir, item.name);
        if (item.isDirectory() || item.isFile())
          found.set(path, {
            name: item.name,
            path,
            kind: item.isDirectory() ? "directory" : "file",
            root,
          });
        else if (item.isSymbolicLink()) {
          try {
            if ((await stat(path)).isFile())
              found.set(path, { name: item.name, path, kind: "file", root });
          } catch {
            /* broken links are not navigable */
          }
        }
        if (found.size > MAX_ENTRIES)
          throw new Error("Directory listing exceeds entry limit");
      }
    }
    return [...found.values()].sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name)
        : a.kind === "directory"
          ? -1
          : 1,
    );
  }
  private async walk(
    roots: string[],
    visit: (path: string, root: string, isDir: boolean) => Promise<void>,
    onUnavailable?: (path: string) => void,
    skip?: ReadonlySet<string>,
  ): Promise<boolean> {
    const seen = new Set<string>();
    let count = 0,
      truncated = false;
    const read = async (path: string, action: () => Promise<void>) => {
      try {
        await action();
      } catch (error) {
        if (!onUnavailable || !isUnavailable(error)) throw error;
        onUnavailable(path);
      }
    };
    const walk = async (dir: string, root: string): Promise<void> => {
      if (skip?.has(dir)) return;
      if (relative(root, dir).split(sep).length > 128) {
        truncated = true;
        return;
      }
      if (
        (await lstat(dir)).isSymbolicLink() ||
        !inside(root, await realpath(dir))
      ) {
        truncated = true;
        return;
      }
      if (seen.has(dir)) return;
      seen.add(dir);
      await visit(dir, root, true);
      for await (const item of await opendir(dir)) {
        if (SKIP.has(item.name) || item.isSymbolicLink()) continue;
        if (++count > MAX_ENTRIES) {
          truncated = true;
          return;
        }
        const path = join(dir, item.name);
        if (item.isDirectory()) await read(path, () => walk(path, root));
        else if (item.isFile())
          await read(path, () => visit(path, root, false));
        if (truncated) return;
      }
    };
    for (const root of roots) {
      await read(root, () => walk(root, root));
      if (truncated) break;
    }
    return truncated;
  }
  async repositories(folders?: unknown) {
    if (
      folders !== undefined &&
      (!Array.isArray(folders) ||
        folders.length > MAX_ENTRIES ||
        folders.some(
          (folder) => typeof folder !== "string" || !isAbsolute(folder),
        ))
    ) {
      throw new Error("Expected absolute repository folders");
    }
    const roots = await this.roots();
    // The top-level tree rows use the configured spelling (e.g. /tmp on macOS).
    const scoped =
      folders &&
      (await Promise.all(
        [...new Set<string>(folders)].map((folder) =>
          this.configured.includes(folder) && !roots.includes(folder)
            ? realpath(folder)
            : folder,
        ),
      ));
    return this.discoverRepositories(roots, undefined, scoped);
  }
  private async discoverRepositories(
    roots: string[],
    onUnavailable?: (path: string) => void,
    folders?: string[],
  ): Promise<{ repositories: Repository[]; truncated: boolean }> {
    const repos = new Map<string, Repository>();
    const discover = async (path: string) => {
      const top = await gitRoot(path);
      if (!top || repos.has(top)) return;
      if (roots.includes(path) ? !inside(top, path) : top !== path) return;
      const head = await gitHead(top);
      let branch: string | null = null;
      try {
        branch = (
          await git(top, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        ).trim();
      } catch {
        /* detached */
      }
      repos.set(top, { root: top, branch, head });
    };
    let truncated = false;
    if (folders) {
      // Only expanded folders can contribute a visible file badge.
      for (const root of roots)
        if (folders.some((folder) => inside(root, folder)))
          await discover(root);
      for (const folder of new Set(folders)) {
        if (!roots.includes(folder) && (await nestedRepository(roots, folder)))
          await discover(folder);
      }
    } else {
      for (const root of roots) await discover(root);
      truncated = await this.walk(
        roots,
        async (path, _root, isDir) => {
          if (!isDir || roots.includes(path)) return;
          try {
            await stat(join(path, ".git"));
            await discover(path);
          } catch {
            /* ordinary folder */
          }
        },
        onUnavailable,
      );
    }
    return {
      repositories: [...repos.values()].sort((a, b) =>
        a.root.localeCompare(b.root),
      ),
      truncated,
    };
  }
  async search(options: {
    query: string;
    maxResults?: number;
  }): Promise<{ matches: Match[]; truncated: boolean; partial?: true }> {
    if (typeof options.query !== "string" || !options.query.length)
      throw new Error("Search query must not be empty");
    const max = options.maxResults ?? 100;
    if (!Number.isInteger(max) || max < 1 || max > 1000)
      throw new Error("Search result limit must be 1-1000");
    const available = await this.availableRoots();
    const { roots } = available;
    const unreadable = new Set<string>();
    const discovery = await this.discoverRepositories(roots, (directory) =>
      unreadable.add(directory),
    );
    let partial = available.partial || unreadable.size > 0;
    let truncated = discovery.truncated,
      bytes = 0;
    const allowed = new Map<string, Set<string>>();
    for (const repo of discovery.repositories) {
      try {
        allowed.set(
          repo.root,
          new Set(
            (
              await git(repo.root, [
                "ls-files",
                "--cached",
                "--others",
                "--exclude-standard",
                "-z",
              ])
            )
              .split("\0")
              .filter(Boolean)
              .map((path) => join(repo.root, path)),
          ),
        );
      } catch {
        truncated = true;
        allowed.set(repo.root, new Set());
      }
    }
    const repoRoots = [...allowed.keys()].sort((a, b) => b.length - a.length);
    const matches: Match[] = [];
    const query = options.query.toLowerCase();
    const walkTruncated = await this.walk(
      roots,
      async (path, root, isDir) => {
        if (isDir) return;
        const repo = repoRoots.find((repo) => inside(repo, path));
        if (repo && !allowed.get(repo)!.has(path)) return;
        // Bound reads themselves, not just a size observed before a concurrent write.
        if (!inside(root, await realpath(path))) {
          truncated = true;
          return;
        }
        const handle = await open(
          path,
          constants.O_RDONLY | constants.O_NOFOLLOW,
        );
        let content: Buffer;
        try {
          const size = (await handle.stat()).size;
          if (size > MAX_FILE || bytes + size > MAX_SEARCH_BYTES) {
            truncated = true;
            return;
          }
          const buffer = Buffer.alloc(
            Math.min(MAX_FILE + 1, MAX_SEARCH_BYTES - bytes + 1),
          );
          let bytesRead = 0;
          while (bytesRead < buffer.length) {
            const chunk = await handle.read(
              buffer,
              bytesRead,
              buffer.length - bytesRead,
              bytesRead,
            );
            if (!chunk.bytesRead) break;
            bytesRead += chunk.bytesRead;
          }
          if (bytesRead > MAX_FILE || bytes + bytesRead > MAX_SEARCH_BYTES) {
            truncated = true;
            return;
          }
          bytes += bytesRead;
          content = buffer.subarray(0, bytesRead);
        } finally {
          await handle.close();
        }
        if (content.includes(0)) return;
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(content);
        } catch {
          return;
        }
        for (const [index, line] of text.split(/\r?\n/).entries())
          if (line.toLowerCase().includes(query)) {
            if (matches.length >= max) {
              truncated = true;
              return;
            }
            matches.push({ path, root, line: index + 1, text: line });
          }
      },
      () => {
        partial = true;
      },
      unreadable,
    );
    return {
      matches,
      truncated: truncated || walkTruncated,
      ...(partial ? { partial: true as const } : {}),
    };
  }
  private async repository(repoRoot: string) {
    if (!isAbsolute(repoRoot))
      throw new Error("Repository path must be absolute");
    const path = await realpath(repoRoot);
    const roots = await this.roots();
    // A configured subdirectory also authorizes its own containing repository.
    for (const root of roots)
      if (inside(path, root) && (await gitRoot(root)) === path) return path;
    if ((await nestedRepository(roots, path)) && (await gitRoot(path)) === path)
      return path;
    throw new Error("Repository is not part of configured roots");
  }
  async changes(repoRoot: string) {
    const root = await this.repository(repoRoot);
    const parts = (
      await git(root, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
      ])
    ).split("\0");
    const files: Array<{
      path: string;
      relativePath: string;
      indexStatus: string;
      worktreeStatus: string;
      oldPath?: string;
    }> = [];
    for (let i = 0; i < parts.length; i++) {
      const item = parts[i];
      if (!item) continue;
      const indexStatus = item[0],
        worktreeStatus = item[1],
        relativePath = item.slice(3);
      const oldPath =
        indexStatus === "R" ||
        indexStatus === "C" ||
        worktreeStatus === "R" ||
        worktreeStatus === "C"
          ? join(root, parts[++i])
          : undefined;
      files.push({
        path: join(root, relativePath),
        relativePath,
        indexStatus,
        worktreeStatus,
        ...(oldPath ? { oldPath } : {}),
      });
    }
    return { repoRoot: root, files };
  }
  async diff(
    options: {
      repoRoot: string;
      base?: string;
      head?: string;
    },
    forReview = false,
  ) {
    const root = await this.repository(options.repoRoot);
    if ((options.base === undefined) !== (options.head === undefined))
      throw new Error("Both base and head are required");
    const resolve = async (ref: string) => {
      if (
        typeof ref !== "string" ||
        !ref ||
        ref.startsWith("-") ||
        ref.includes("\0")
      )
        throw new Error("Invalid Git revision");
      return (
        await git(root, [
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${ref}^{commit}`,
        ])
      ).trim();
    };
    const base =
      options.base === undefined ? null : await resolve(options.base);
    const head =
      options.head === undefined ? null : await resolve(options.head);
    const currentHead = await gitHead(root);
    const workingBase =
      currentHead ??
      (await git(root, ["hash-object", "-t", "tree", "/dev/null"])).trim();
    const output = await git(root, [
      "diff",
      ...(forReview ? ["--raw", "-z", "--patch", "--find-renames"] : []),
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      ...(base && head ? [base, head] : [workingBase]),
      "--",
    ]);
    const { patch, paths } = forReview
      ? reviewDiffOutput(output)
      : { patch: output, paths: undefined };
    return {
      repoRoot: root,
      base,
      head,
      patch,
      truncated: false,
      ...(forReview ? { workingBase: currentHead, paths } : {}),
    };
  }

  private async reviewTree(
    repoRoot: string,
    revision: string,
    relative: string,
  ) {
    if (
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ||
      relative.split("/").some((part) => part === "." || part === "..") ||
      relative.includes("\0") ||
      isAbsolute(relative)
    )
      throw new Error("Invalid saved Git source address");
    const root = await realpath(repoRoot);
    // The round captures a canonical repository and its workspace roots.
    // Validate that boundary without doing repository discovery on each click.
    this.rootFor(await this.roots(), root);
    if (
      root !== repoRoot ||
      (await git(root, ["rev-parse", "--show-toplevel"])).replace(
        /\r?\n$/,
        "",
      ) !== root
    )
      throw new Error("Saved review repository is unavailable");
    const output = await git(
      root,
      ["ls-tree", "-z", relative ? `${revision}:${relative}` : revision],
      true,
    );
    const entries = output
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const tab = line.indexOf("\t");
        const [mode, kind, id] = line.slice(0, tab).split(" ");
        return { name: line.slice(tab + 1), mode, kind, id };
      });
    if (entries.length > MAX_ENTRIES)
      throw new Error("Saved review directory is too large");
    return { root, entries };
  }

  async listReviewTree(
    repoRoot: string,
    revision: string,
    relative: string,
  ): Promise<ReviewTreeEntry[]> {
    const { entries } = await this.reviewTree(repoRoot, revision, relative);
    return entries
      .filter((entry) => entry.kind === "tree" || entry.kind === "blob")
      .map((entry) => ({
        name: entry.name,
        kind: entry.kind === "tree" ? "directory" : "file",
      }));
  }

  async readReviewBlob(
    repoRoot: string,
    revision: string,
    relative: string,
  ): Promise<string> {
    const slash = relative.lastIndexOf("/");
    const { root, entries } = await this.reviewTree(
      repoRoot,
      revision,
      slash === -1 ? "" : relative.slice(0, slash),
    );
    const entry = entries.find(
      (candidate) => candidate.name === relative.slice(slash + 1),
    );
    if (
      !entry ||
      !["100644", "100755"].includes(entry.mode) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(entry.id)
    )
      throw new Error("Saved review source is unavailable");
    const size = Number(await git(root, ["cat-file", "-s", entry.id], true));
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE)
      throw new Error("Saved review source exceeds 2 MiB");
    const text = await git(root, ["cat-file", "blob", entry.id], true);
    if (
      text.includes("\0") ||
      text.includes("\ufffd") ||
      Buffer.byteLength(text) !== size
    )
      throw new Error("Binary or invalid UTF-8 review source");
    return text;
  }
}
