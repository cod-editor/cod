import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LocalCredentialCrypto,
  localCredentialPrefix,
} from "../../src/application/local-credential-crypto.ts";
import { ClaudeApiSettings } from "../../src/application/claude-api-settings.ts";

test("local credentials survive concurrent creation, app updates and restarts", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-local-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const firstBuild = new LocalCredentialCrypto(directory);
  const secondBuild = new LocalCredentialCrypto(directory);
  const [first, second] = await Promise.all([
    firstBuild.encryptStringAsync("invented first value"),
    secondBuild.encryptStringAsync("invented second value"),
  ]);
  assert.equal(
    (await firstBuild.decryptStringAsync(second)).result,
    "invented second value",
  );
  assert.equal(
    (await secondBuild.decryptStringAsync(first)).result,
    "invented first value",
  );
  const key = path.join(directory, "claude-api.key");
  const keyStat = await lstat(key);
  assert.equal(keyStat.mode & 0o777, 0o600);
  assert.equal(keyStat.size, 32);
  assert.equal(keyStat.nlink, 1);

  const settings = new ClaudeApiSettings(directory, firstBuild, "local-file");
  const endpoint = "https://gateway.example/";
  const token = "invented-persistent-token";
  await settings.command({ action: "save", endpoint, token });
  const ciphertext = await readFile(path.join(directory, "claude-api.enc"));
  assert.equal(
    ciphertext
      .subarray(0, localCredentialPrefix.length)
      .equals(localCredentialPrefix),
    true,
  );
  assert.equal(ciphertext.includes(token), false);
  const restarted = new ClaudeApiSettings(
    directory,
    new LocalCredentialCrypto(directory),
    "local-file",
  );
  assert.deepEqual(await restarted.command({ action: "status" }), {
    kind: "saved",
    endpoint,
  });
  assert.equal((await restarted.environment({})).ANTHROPIC_AUTH_TOKEN, token);
});

test("local credentials refuse changed or missing keys and recover only as a matched backup", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-local-auth-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = path.join(directory, "claude-api.key");
  const ciphertext = path.join(directory, "claude-api.enc");
  const keyBackup = path.join(directory, "key.backup");
  const ciphertextBackup = path.join(directory, "ciphertext.backup");
  const crypto = new LocalCredentialCrypto(directory);
  const settings = new ClaudeApiSettings(directory, crypto, "local-file");
  await settings.command({
    action: "save",
    endpoint: "https://gateway.example/",
    token: "invented-recovery-token",
  });
  await copyFile(key, keyBackup);
  await copyFile(ciphertext, ciphertextBackup);

  await writeFile(key, randomBytes(32), { mode: 0o600 });
  assert.deepEqual(await settings.command({ action: "status" }), {
    kind: "locked",
    message:
      "Restore claude-api.key and claude-api.enc from the same backup, or remove and re-enter the saved Claude API authentication.",
  });
  await rm(key);
  assert.equal(await crypto.isAsyncEncryptionAvailable(), false);
  await assert.rejects(
    crypto.decryptStringAsync(await readFile(ciphertext)),
    /missing/,
  );
  await assert.rejects(lstat(key), { code: "ENOENT" });

  await copyFile(keyBackup, key);
  await copyFile(ciphertextBackup, ciphertext);
  const recovered = new ClaudeApiSettings(
    directory,
    new LocalCredentialCrypto(directory),
    "local-file",
  );
  assert.equal(
    (await recovered.environment({})).ANTHROPIC_AUTH_TOKEN,
    "invented-recovery-token",
  );
  const externallyEdited = Buffer.concat([
    localCredentialPrefix,
    randomBytes(64),
  ]);
  await writeFile(ciphertext, externallyEdited, { mode: 0o600 });
  assert.equal((await recovered.command({ action: "status" })).kind, "locked");
  assert.deepEqual(await readFile(ciphertext), externallyEdited);
  await copyFile(ciphertextBackup, ciphertext);
  assert.equal(
    (await recovered.environment({})).ANTHROPIC_AUTH_TOKEN,
    "invented-recovery-token",
  );

  const realKey = `${key}.real`;
  await rename(key, realKey);
  await writeFile(path.join(directory, "symlink-target"), randomBytes(32), {
    mode: 0o600,
  });
  await symlink(path.join(directory, "symlink-target"), key);
  assert.equal(
    await new LocalCredentialCrypto(directory).isAsyncEncryptionAvailable(),
    false,
  );
  await rm(key);
  await rename(realKey, key);
});
