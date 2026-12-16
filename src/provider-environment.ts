import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";
import {
  basename,
  delimiter,
  isAbsolute,
  resolve as resolvePath,
} from "node:path";
import type { Readable } from "node:stream";

let loginPath: Promise<string | undefined> | undefined;

async function loginOutput(
  kind: "path" | "claude",
): Promise<string | undefined> {
  const shell = process.env.SHELL || userInfo().shell;
  if (!shell || !isAbsolute(shell)) return;
  const name = basename(shell);
  if (!["bash", "fish", "ksh", "sh", "zsh"].includes(name)) return;
  const command =
    kind === "claude"
      ? "/usr/bin/printenv ANTHROPIC_BASE_URL >&3 && /usr/bin/printenv ANTHROPIC_AUTH_TOKEN >&3"
      : name === "fish"
        ? 'printf "%s" (string join : -- $PATH) >&3'
        : 'printf "%s" "$PATH" >&3';
  const home = homedir();
  return new Promise((resolve) => {
    // Login startup may write banners to stdout or diagnostics to stderr.
    // Read only the requested exports, on its own descriptor and outside the project directory.
    const child = spawn(shell, ["-i", "-l", "-c", command], {
      cwd: home,
      detached: true,
      env: {
        HOME: home,
        SHELL: shell,
        PATH: process.env.PATH,
        USER: process.env.USER,
        LOGNAME: process.env.LOGNAME,
        TERM: process.env.TERM,
        ZDOTDIR: process.env.ZDOTDIR,
        XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      },
      stdio: ["ignore", "ignore", "ignore", "pipe"],
    });
    const output = child.stdio[3] as Readable;
    let value = "";
    const finish = (result?: string) => {
      clearTimeout(timeout);
      output.destroy();
      resolve(result);
    };
    const stop = () => {
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The probe may already have exited.
        }
      }
      finish();
    };
    const timeout = setTimeout(stop, 2_000);
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      value += chunk;
      if (value.length > 32_768) stop();
    });
    output.on("error", () => finish());
    child.on("error", () => finish());
    child.on("close", (code) => {
      if (code !== 0 || !value) return finish();
      finish(value);
    });
  });
}

async function readLoginPath() {
  const value = await loginOutput("path");
  // Relative and empty PATH entries refer to the shell's home directory,
  // never to the workspace from which a provider will run tools.
  return value
    ?.split(delimiter)
    .map((directory) =>
      isAbsolute(directory) ? directory : resolvePath(homedir(), directory),
    )
    .join(delimiter);
}

export async function claudeLoginRoute() {
  if (process.platform !== "darwin" && process.platform !== "linux") return;
  const output = await loginOutput("claude");
  const fields = output?.split("\n");
  if (fields?.length !== 3 || fields[2] !== "") return;
  const [endpoint, token] = fields;
  if (
    !/^[\x21-\x7e]{1,4096}$/.test(token) ||
    endpoint.length > 2048 ||
    /[\s\\?#]/.test(endpoint) ||
    !URL.canParse(endpoint)
  )
    return;
  const url = new URL(endpoint);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      ))
  )
    return;
  return { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: token };
}

export async function providerEnvironment(): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== "darwin") return process.env;
  const path = await (loginPath ??= readLoginPath().catch(() => undefined));
  return path ? { ...process.env, PATH: path } : process.env;
}
