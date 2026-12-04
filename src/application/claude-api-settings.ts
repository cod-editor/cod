import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { localCredentialPrefix } from "./local-credential-crypto.ts";

export type ClaudeApiStatus =
  | { kind: "native" | "unavailable" }
  | { kind: "locked"; message: string }
  | { kind: "saved"; endpoint: string };

export type ClaudeApiRequest =
  | { action: "status" | "remove" }
  | { action: "save"; endpoint: string; token: string };

export type ClaudeApiCrypto = {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
};

type ClaudeApiRoute = { endpoint: string; token: string };
type ClaudeApiStorage =
  "keychain" | "local-file" | "linux-keyring" | "disabled-linux-keyring";
const maxCiphertextBytes = 64 * 1024;
const unavailable = "Secure Claude API storage is unavailable on this device.";
const keychainRecovery =
  "Unlock your login Keychain if it’s locked, then restart Cod and allow access if macOS asks.";
const unreadableRoute =
  "Re-enter your API URL and token in Settings → Claude Code → API authentication.";

function parseRoute(value: unknown): ClaudeApiRoute {
  const route = value as Partial<ClaudeApiRoute> | null;
  const endpoint =
    typeof route?.endpoint === "string" ? route.endpoint.trim() : "";
  let url: URL | undefined;
  try {
    if (endpoint.length <= 2048 && !/[\s\\?#]/.test(endpoint))
      url = new URL(endpoint);
  } catch {
    // Report invalid routes without repeating user-supplied values.
  }
  if (
    !url ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      )) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Enter a valid HTTPS API URL or a local loopback URL.");
  const token = route?.token;
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token))
    throw new Error("Enter a valid API token.");
  return { endpoint: url.href, token };
}

export class ClaudeApiSettings {
  private readonly root: string;
  private readonly file: string;
  private readonly crypto?: ClaudeApiCrypto;
  private readonly storage: ClaudeApiStorage;
  private queue: Promise<unknown> = Promise.resolve();
  private version = 0;

  constructor(
    root: string,
    crypto?: ClaudeApiCrypto,
    storage: ClaudeApiStorage = "keychain",
  ) {
    this.root = root;
    this.crypto = crypto;
    this.storage = storage;
    this.file = path.join(root, "claude-api.enc");
  }

  get revision(): number {
    return this.version;
  }

  private get storageRecovery(): string {
    if (this.storage === "keychain") return keychainRecovery;
    if (this.storage === "local-file")
      return "Restore claude-api.key and claude-api.enc from the same backup, or remove and re-enter the saved Claude API authentication.";
    return "Unlock the system keyring and restart Cod to use saved authentication.";
  }

  private async encryptionAvailable(): Promise<boolean> {
    return (
      this.storage !== "disabled-linux-keyring" &&
      ((await this.crypto?.isAsyncEncryptionAvailable().catch(() => false)) ??
        false)
    );
  }

  private protectedCiphertext(bytes: Buffer): boolean {
    if (this.storage === "keychain") return true;
    if (this.storage === "local-file")
      return bytes
        .subarray(0, localCredentialPrefix.length)
        .equals(localCredentialPrefix);
    // Electron 45's async availability includes Chromium's known-key POSIX
    // fallback (v10). Only the actual wallet/Secret Service (v11) and portal
    // (v12) outputs attest that a protected key was selected.
    const tag = bytes.toString("latin1", 0, 3);
    return bytes.length > 3 && (tag === "v11" || tag === "v12");
  }

  private async linuxKeyringReady(): Promise<boolean> {
    if (!(await this.encryptionAvailable())) return false;
    // Probe only with a public constant. The credential encrypted below must
    // independently pass the same check before any file is written.
    const probe = await this.crypto
      ?.encryptStringAsync("Cod credential storage check")
      .catch(() => undefined);
    return !!probe && this.protectedCiphertext(probe);
  }

  private async emptyStatus(): Promise<ClaudeApiStatus> {
    return this.storage === "keychain" ||
      this.storage === "local-file" ||
      (await this.linuxKeyringReady())
      ? { kind: "native" }
      : { kind: "unavailable" };
  }

  private run<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private async ciphertext(): Promise<Buffer | undefined> {
    const file = await open(
      this.file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    });
    if (!file) return;
    try {
      const stat = await file.stat();
      const { size } = stat;
      if (
        !stat.isFile() ||
        (process.getuid && stat.uid !== process.getuid()) ||
        (stat.mode & 0o077) !== 0 ||
        size < 1 ||
        size > maxCiphertextBytes
      )
        throw new Error("Invalid Claude API data file.");
      const buffer = Buffer.alloc(size + 1);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== size) throw new Error("Claude API data size changed.");
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  }

  private async route(): Promise<ClaudeApiRoute | undefined> {
    if (!this.crypto) return;
    const unreadable =
      this.storage === "keychain" ? unreadableRoute : this.storageRecovery;
    const data = await this.ciphertext().catch(() => {
      throw new Error(unreadable);
    });
    if (!data) return;
    if (!this.protectedCiphertext(data) || !(await this.encryptionAvailable()))
      throw new Error(this.storageRecovery);
    const { result } = await this.crypto
      .decryptStringAsync(data)
      .catch((error) => {
        // Electron caches the missing macOS key for this process. A retry in
        // the same process uses that cached state even after Keychain is unlocked.
        if (
          this.storage === "keychain" &&
          error instanceof Error &&
          error.message ===
            "safeStorage.decryptStringAsync is temporarily unavailable. Please try again."
        )
          throw new Error(keychainRecovery);
        throw new Error(unreadable);
      });
    try {
      return parseRoute(JSON.parse(result));
    } catch {
      throw new Error(unreadable);
    }
  }

  command(request: ClaudeApiRequest): Promise<ClaudeApiStatus> {
    return this.run(async () => {
      if (!this.crypto) {
        if (request?.action === "status") return { kind: "unavailable" };
        throw new Error(unavailable);
      }
      switch (request?.action) {
        case "status":
          try {
            const saved = await this.route();
            if (saved) return { kind: "saved", endpoint: saved.endpoint };
            return await this.emptyStatus();
          } catch (error) {
            return {
              kind: "locked",
              message:
                error instanceof Error && error.message === unreadableRoute
                  ? unreadableRoute
                  : this.storageRecovery,
            };
          }
        case "save": {
          const route = parseRoute(request);
          if (
            !["keychain", "local-file"].includes(this.storage) &&
            !(await this.linuxKeyringReady())
          )
            throw new Error(unavailable);
          if (
            ["keychain", "local-file"].includes(this.storage) &&
            !(await this.encryptionAvailable())
          )
            throw new Error(this.storageRecovery);
          const bytes = await this.crypto
            .encryptStringAsync(JSON.stringify(route))
            .catch(() => {
              throw new Error(this.storageRecovery);
            });
          if (!this.protectedCiphertext(bytes)) throw new Error(unavailable);
          const temporary = `${this.file}.${randomUUID()}.tmp`;
          try {
            if (bytes.length < 1 || bytes.length > maxCiphertextBytes)
              throw new Error();
            await mkdir(this.root, { recursive: true, mode: 0o700 });
            const output = await open(
              temporary,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
              0o600,
            );
            try {
              await output.writeFile(bytes);
              await output.sync();
            } finally {
              await output.close();
            }
            await rename(temporary, this.file);
            const directory = await open(this.root, constants.O_RDONLY);
            try {
              await directory.sync();
            } finally {
              await directory.close();
            }
          } catch {
            throw new Error("Could not save Claude API authentication.");
          } finally {
            await rm(temporary, { force: true }).catch(() => undefined);
          }
          this.version++;
          return { kind: "saved", endpoint: route.endpoint };
        }
        case "remove":
          await rm(this.file, { force: true }).catch(() => {
            throw new Error("Could not remove Claude API authentication.");
          });
          this.version++;
          return this.emptyStatus();
        default:
          throw new Error("Unknown Claude API settings action.");
      }
    });
  }

  environment(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    return this.run(async () => {
      const route = await this.route();
      if (!route) return env;
      const effective = { ...env };
      // This explicitly chosen route applies only to the managed Claude process.
      for (const name of [
        "ANTHROPIC_API_KEY",
        "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
      ])
        delete effective[name];
      return {
        ...effective,
        ANTHROPIC_BASE_URL: route.endpoint,
        ANTHROPIC_AUTH_TOKEN: route.token,
      };
    });
  }
}
