import { readFile, writeFile, rename, mkdir, open, rm } from "node:fs/promises";
import { constants, watchFile, unwatchFile } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ClaudePermissionChoice } from "../providers/types.ts";
import {
  defaultSettings,
  validateSettings,
  type SettingsState,
} from "../settings.ts";
export class SettingsService {
  state: SettingsState;
  onChange?: (state: SettingsState) => void;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly claudePermissionFile: string;
  private claudePermissionMode: ClaudePermissionChoice = "default";
  constructor(root: string) {
    this.claudePermissionFile = path.join(root, "claude-permissions");
    this.state = {
      values: { ...defaultSettings },
      overrides: {},
      path: path.join(root, "settings.json"),
    };
  }
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }
  get claudePermissions(): ClaudePermissionChoice {
    return this.claudePermissionMode;
  }
  async loadClaudePermissions(): Promise<void> {
    // Only desktop Settings can write this preference. General settings and
    // the command socket cannot configure a less restrictive permission mode.
    const file = await open(
      this.claudePermissionFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch(() => undefined);
    if (!file) return;
    try {
      const enabled = "bypassPermissions\n";
      const stat = await file.stat();
      if (
        !stat.isFile() ||
        (process.getuid && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) !== 0 ||
        stat.size !== Buffer.byteLength(enabled)
      )
        return;
      const content = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(content);
      if (content.toString("utf8", 0, bytesRead) === enabled)
        this.claudePermissionMode = "bypassPermissions";
    } catch {
      // Use the normal mode when the saved preference cannot be verified.
    } finally {
      await file.close();
    }
  }
  saveClaudePermissions(mode: ClaudePermissionChoice): Promise<void> {
    return this.serial(async () => {
      if (mode === "default")
        await rm(this.claudePermissionFile, { force: true });
      else await this.write(this.claudePermissionFile, "bypassPermissions\n");
      this.claudePermissionMode = mode;
    });
  }
  private async write(file: string, content: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, content, { mode: 0o600 });
    try {
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async load(): Promise<SettingsState> {
    return this.serial(async () => {
      try {
        const content = await readFile(this.state.path, "utf8");
        if (content.length > 65536) throw new Error("Settings exceed 64 KiB");
        const overrides = validateSettings(JSON.parse(content));
        this.state = {
          path: this.state.path,
          overrides,
          values: { ...defaultSettings, ...overrides },
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          this.state = {
            path: this.state.path,
            overrides: {},
            values: { ...defaultSettings },
          };
        else
          this.state = {
            ...this.state,
            error:
              error instanceof SyntaxError
                ? "Invalid JSON in settings.json"
                : error instanceof Error
                  ? error.message
                  : "Could not read settings",
          };
      }
      this.onChange?.(this.state);
      return this.state;
    });
  }
  update(patch: unknown, reset = false): Promise<SettingsState> {
    return this.serial(async () => {
      if (this.state.error)
        throw new Error("Fix settings.json before saving changes");
      let latest = this.state.overrides;
      try {
        const content = await readFile(this.state.path, "utf8");
        if (content.length > 65536) throw new Error("Settings exceed 64 KiB");
        latest = validateSettings(JSON.parse(content));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error("Fix settings.json before saving changes");
        latest = {};
      }
      const overrides = reset ? {} : { ...latest, ...validateSettings(patch) };
      await this.write(
        this.state.path,
        JSON.stringify(overrides, null, 2) + "\n",
      );
      this.state = {
        path: this.state.path,
        overrides,
        values: { ...defaultSettings, ...overrides },
      };
      this.onChange?.(this.state);
      return this.state;
    });
  }
  watch(): void {
    watchFile(this.state.path, { interval: 500, persistent: false }, () => {
      void this.load();
    });
  }
  dispose(): void {
    unwatchFile(this.state.path);
  }
}
