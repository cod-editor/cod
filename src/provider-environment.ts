import { spawn } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute } from "node:path";
import type { Readable } from "node:stream";

let loginPath: Promise<string | undefined> | undefined;

async function readLoginPath(): Promise<string | undefined> {
  const shell = process.env.SHELL || userInfo().shell;
  if (!shell || !isAbsolute(shell)) return;
  const name = basename(shell);
  if (!["bash", "fish", "ksh", "sh", "zsh"].includes(name)) return;
  const printPath =
    name === "fish"
      ? 'printf "%s" (string join : -- $PATH) >&3'
      : 'printf "%s" "$PATH" >&3';
  const home = homedir();
  return new Promise((resolve) => {
    // Login startup may write banners to stdout or diagnostics to stderr.
    // Read only PATH, on its own descriptor and outside the project directory.
    const child = spawn(shell, ["-i", "-l", "-c", printPath], {
      cwd: home,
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
      child.kill("SIGKILL");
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
    child.on("close", (code) =>
      finish(code === 0 && value ? value : undefined),
    );
  });
}

export async function providerEnvironment(): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== "darwin") return process.env;
  const path = await (loginPath ??= readLoginPath().catch(() => undefined));
  return path ? { ...process.env, PATH: path } : process.env;
}
