import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, rm } from "node:fs/promises";
import path from "node:path";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import type { ClaudeApiCrypto } from "./claude-api-settings.ts";

export const localCredentialPrefix = Buffer.from("cod-local-aes-gcm-v1\0");
const keyBytes = 32;
const nonceBytes = 12;
const tagBytes = 16;

function ownedPrivateFile(stat: Stats, size: number): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1 &&
    (!process.getuid || stat.uid === process.getuid()) &&
    (stat.mode & 0o077) === 0 &&
    stat.size === size
  );
}

async function exists(file: string): Promise<boolean> {
  return lstat(file)
    .then(() => true)
    .catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    });
}

export class LocalCredentialCrypto implements ClaudeApiCrypto {
  private readonly root: string;
  readonly keyFile: string;
  readonly dataFile: string;

  constructor(root: string) {
    this.root = root;
    this.keyFile = path.join(root, "claude-api.key");
    this.dataFile = path.join(root, "claude-api.enc");
  }

  private async privateRoot(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.root);
    if (
      !stat.isDirectory() ||
      !process.getuid ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0
    )
      throw new Error("Local credential directory is not private.");
  }

  private async readKey(): Promise<Buffer | undefined> {
    const file = await open(
      this.keyFile,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    ).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    });
    if (!file) return;
    try {
      const stat = await file.stat();
      if (!ownedPrivateFile(stat, keyBytes))
        throw new Error("Local credential key is invalid.");
      const key = Buffer.alloc(keyBytes + 1);
      const { bytesRead } = await file.read(key, 0, key.length, 0);
      if (bytesRead !== keyBytes)
        throw new Error("Local credential key changed while reading.");
      return key.subarray(0, keyBytes);
    } finally {
      await file.close();
    }
  }

  private async key(replacing = false): Promise<Buffer> {
    await this.privateRoot();
    const existing = await this.readKey();
    if (existing) return existing;
    // An ordinary read or save must never create a key beside existing ciphertext.
    // Settings only opts into replacement after preserving that encrypted record.
    if (!replacing && (await exists(this.dataFile)))
      throw new Error("Local credential key is missing.");
    const key = randomBytes(keyBytes);
    const temporary = path.join(this.root, `.claude-api-key-${randomUUID()}`);
    const file = await open(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    try {
      await file.write(key);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      // A hard link publishes the complete fsynced key without replacing a
      // key another process created first.
      await link(temporary, this.keyFile).catch((error) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
    } finally {
      await rm(temporary, { force: true });
    }
    const directory = await open(this.root, constants.O_RDONLY);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
    const published = await this.readKey();
    if (!published) throw new Error("Could not create local credential key.");
    return published;
  }

  async isAsyncEncryptionAvailable(): Promise<boolean> {
    try {
      await this.privateRoot();
      const key = await this.readKey();
      return !!key || !(await exists(this.dataFile));
    } catch {
      return false;
    }
  }

  async encryptStringAsync(value: string): Promise<Buffer> {
    return this.encrypt(value, await this.key());
  }

  async encryptReplacementAsync(
    value: string,
    preserve: () => Promise<void>,
  ): Promise<Buffer> {
    await this.privateRoot();
    await this.readKey();
    await preserve();
    return this.encrypt(value, await this.key(true));
  }

  private encrypt(value: string, key: Buffer): Buffer {
    const nonce = randomBytes(nonceBytes);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(localCredentialPrefix);
    const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([
      localCredentialPrefix,
      nonce,
      cipher.getAuthTag(),
      body,
    ]);
  }

  async decryptStringAsync(bytes: Buffer): Promise<{ result: string }> {
    const offset = localCredentialPrefix.length;
    if (
      bytes.length < offset + nonceBytes + tagBytes + 1 ||
      !bytes.subarray(0, offset).equals(localCredentialPrefix)
    )
      throw new Error("Local credential ciphertext is invalid.");
    const key = await this.key();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      bytes.subarray(offset, offset + nonceBytes),
    );
    decipher.setAAD(localCredentialPrefix);
    decipher.setAuthTag(
      bytes.subarray(offset + nonceBytes, offset + nonceBytes + tagBytes),
    );
    const body = Buffer.concat([
      decipher.update(bytes.subarray(offset + nonceBytes + tagBytes)),
      decipher.final(),
    ]);
    return { result: body.toString("utf8") };
  }
}
