import { execFile, spawn } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ReleaseInstallDesktop } from "./release-install";

const execute = promisify(execFile);
const options = { timeout: 12_000, maxBuffer: 1024 * 1024 };
const applyQuarantine = `function run(args) {
  ObjC.import("Foundation");
  const url = $.NSURL.fileURLWithPath(args[0]);
  const properties = $({
    LSQuarantineType: "LSQuarantineTypeWebDownload",
    LSQuarantineAgentName: "Cod",
    LSQuarantineAgentBundleIdentifier: "dev.cod.desktop",
    LSQuarantineOriginURL: args[1],
    LSQuarantineDataURL: args[1],
    LSQuarantineTimeStamp: $.NSDate.date
  });
  if (!url.setResourceValueForKeyError(properties, $.NSURLQuarantinePropertiesKey, null))
    throw Error("Could not quarantine the disk image");
}`;

function contains(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(".." + path.sep))
  );
}

export async function installedApplication(
  executable: string,
  home: string,
): Promise<boolean> {
  const binary = await realpath(executable);
  const executableDirectory = path.dirname(binary);
  const contents = path.dirname(executableDirectory);
  const bundle = path.dirname(contents);
  if (
    path.basename(executableDirectory) !== "MacOS" ||
    path.basename(contents) !== "Contents" ||
    !bundle.endsWith(".app")
  )
    return false;
  for (const applications of [
    "/Applications",
    path.join(home, "Applications"),
  ]) {
    try {
      const directory = await realpath(applications);
      if (
        directory === path.dirname(bundle) &&
        !contains("/Volumes", directory)
      ) {
        for (const { mount } of mounts(await attachedImages()))
          if (contains(await realpath(mount), binary)) return false;
        return true;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

function plistJson(xml: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "--", "-"],
      options,
      (error, output) => {
        if (error) return reject(error);
        try {
          resolve(JSON.parse(output));
        } catch (cause) {
          reject(cause);
        }
      },
    );
    child.stdin?.on("error", reject);
    child.stdin?.end(xml);
  });
}

type MountedImage = {
  "image-path": string;
  "system-entities": Array<{ "mount-point"?: string; "dev-entry"?: string }>;
};
async function attachedImages(): Promise<MountedImage[]> {
  const { stdout } = await execute(
    "/usr/bin/hdiutil",
    ["info", "-plist"],
    options,
  );
  const data = (await plistJson(stdout)) as { images?: MountedImage[] };
  if (!Array.isArray(data?.images))
    throw new Error("Could not read attached images");
  return data.images;
}
async function mountedImages(image: string): Promise<MountedImage[]> {
  return (await attachedImages()).filter(
    (record) => record["image-path"] === image,
  );
}

function mounts(records: MountedImage[]) {
  return records.flatMap((record) =>
    record["system-entities"].flatMap((entity) => {
      const mount = entity["mount-point"];
      const device = entity["dev-entry"];
      return typeof mount === "string" && path.isAbsolute(mount)
        ? [{ mount, device }]
        : [];
    }),
  );
}
export function macReleaseDesktop(
  openPath: (path: string) => Promise<string>,
): ReleaseInstallDesktop {
  return {
    async quarantine(image, downloadUrl) {
      const read = () =>
        execute(
          "/usr/bin/xattr",
          ["-p", "com.apple.quarantine", image],
          options,
        );
      if ((await read().catch(() => undefined))?.stdout.trim()) return;
      await execute(
        "/usr/bin/osascript",
        ["-l", "JavaScript", "-e", applyQuarantine, image, downloadUrl],
        options,
      );
      if (!(await read()).stdout.trim())
        throw new Error("Could not quarantine the update");
    },
    async open(image) {
      const attached = mounts(await mountedImages(image));
      const error = await openPath(
        attached.length === 1 ? attached[0].mount : image,
      );
      if (error) throw new Error("Could not open the verified disk image");
    },
    async isMounted(image) {
      return (await mountedImages(image)).length > 0;
    },
    async eject(image, runningExecutable) {
      const records = await mountedImages(image);
      if (records.length === 0) return true;
      const attached = mounts(records);
      if (records.length !== 1 || attached.length !== 1) return false;
      const [{ mount, device }] = attached;
      if (!device || !/^\/dev\/disk\d+(?:s\d+)*$/.test(device)) return false;
      const mounted = await realpath(mount);
      const running = await realpath(runningExecutable);
      if (contains(mounted, running)) return false;
      const current = await mountedImages(image);
      const currentMounts = mounts(current);
      if (
        current.length !== 1 ||
        currentMounts.length !== 1 ||
        currentMounts[0].mount !== mount ||
        currentMounts[0].device !== device
      )
        return false;
      await execute("/usr/bin/hdiutil", ["detach", device], options);
      return (await mountedImages(image)).length === 0;
    },
  };
}

/**
 * The app bundle that contains the given executable. The native updater
 * records this path, so the update record can be compared with the app that
 * is installed right now.
 */
export async function installedBundlePath(executable: string): Promise<string> {
  const resolved = await realpath(executable);
  return path.resolve(resolved, "../../..");
}

export interface ReleaseRestart {
  cancel(): void;
  commit(): Promise<void>;
}

// Authenticate the desktop while its IPC socket is still open. Native exit
// can block after Electron has stopped the JS event loop.
export function prepareMacQuit() {
  const directory = path.dirname(process.execPath);
  return prepareHelper(
    path.join(directory, "cod-update-helper"),
    ["watch-quit", path.resolve(directory, "../..")],
    2_000,
  );
}

async function prepareHelper(
  helper: string,
  args: string[],
  timeoutMs: number,
): Promise<ReleaseRestart> {
  const child = spawn(helper, args, {
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdin.on("error", () => undefined);
  let diagnostic = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    if (diagnostic.length < 1024) diagnostic += chunk.slice(0, 1024);
  });
  // Once the decision is sent, the helper waits for Cod to exit independently.
  const release = () => {
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  };
  let response = "";
  try {
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        if (error) {
          child.stdin.end();
          reject(error);
        } else resolve();
      };
      const timeout = setTimeout(
        () => finish(new Error("Preparing the update timed out.")),
        timeoutMs,
      );
      child.once("error", finish);
      child.once("close", () =>
        finish(new Error(diagnostic.trim() || "Could not start the updater.")),
      );
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        response += chunk;
        if (!response.includes("\n") && response.length < 64) return;
        child.stdout.removeAllListeners("data");
        finish(
          response === "ready\n"
            ? undefined
            : new Error("Invalid updater response."),
        );
      });
    });
  } catch (error) {
    // A helper that is still running would keep the desktop alive
    // without a window. Closing its input lets it discard its staging
    // directory and exit on its own, and dropping the handles releases
    // the desktop immediately.
    child.stdin.end();
    release();
    throw error;
  }
  return {
    cancel() {
      child.stdin.end();
      release();
    },
    commit() {
      return new Promise<void>((resolve, reject) => {
        if (child.exitCode !== null || child.stdin.destroyed) {
          reject(new Error("The updater stopped before Cod was ready."));
          return;
        }
        child.stdin.once("error", reject);
        child.stdin.end("commit\n", () => {
          child.stdin.removeListener("error", reject);
          // The helper waits for our exit. Do not retain its process or
          // pipe handles after transferring the commit decision.
          release();
          resolve();
        });
      });
    },
  };
}

export async function macReleaseRestart(executable: string, home: string) {
  if (!(await installedApplication(executable, home))) return;
  const resolved = await realpath(executable);
  const bundle = path.resolve(resolved, "../../..");
  if (path.basename(bundle) !== "Cod.app") return;
  const helper = path.join(path.dirname(resolved), "cod-update-helper");
  if (!(await lstat(helper).catch(() => undefined))?.isFile()) return;
  return {
    async prepare(
      image: string,
      current: string,
      version: string,
    ): Promise<ReleaseRestart> {
      const storage = path.dirname(path.dirname(image));
      return prepareHelper(
        helper,
        ["install", storage, bundle, current, version, image],
        180_000,
      );
    },
    async complete(profile: string, version: string) {
      const storage = path.join(await realpath(profile), "release-updates");
      try {
        await lstat(path.join(storage, "install-transaction.json"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      await execute(helper, ["complete", storage, bundle, version], {
        ...options,
        timeout: 120_000,
      });
    },
  };
}
