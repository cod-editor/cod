import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdtemp,
  readFile,
  readdir,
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
    canReplace: true,
    message:
      "Cod can’t read the saved Claude API authentication. Restore the matching key and encrypted file from a backup, or replace the authentication in Settings.",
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

for (const state of ["missing key", "mismatched key"]) {
  test(`explicit replacement recovers local authentication with a ${state}`, async (t) => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "cod-local-replace-"),
    );
    t.after(() => rm(directory, { recursive: true, force: true }));
    const createSettings = () =>
      new ClaudeApiSettings(
        directory,
        new LocalCredentialCrypto(directory),
        "local-file",
      );
    const settings = createSettings();
    const key = path.join(directory, "claude-api.key");
    const ciphertext = path.join(directory, "claude-api.enc");
    const previous = {
      endpoint: "https://old.example/",
      token: "invented-old-token",
    };
    await settings.command({ action: "save", ...previous });
    const original = await readFile(ciphertext);
    if (state === "missing key") await rm(key);
    else await writeFile(key, randomBytes(32));

    const next = {
      endpoint: "https://new.example/",
      token: "invented-new-token",
    };
    assert.equal((await settings.command({ action: "status" })).kind, "locked");
    await assert.rejects(
      settings.command({ action: "save", ...next }),
      /can’t read/,
    );
    await assert.rejects(
      settings.command({ action: "replace", ...next, token: "invalid token" }),
      /Enter a valid API token/,
    );
    assert.deepEqual(await readFile(ciphertext), original);
    assert.equal((await settings.command({ action: "status" })).kind, "locked");
    assert.deepEqual(await settings.command({ action: "replace", ...next }), {
      kind: "saved",
      endpoint: next.endpoint,
    });
    const backups = (await readdir(directory)).filter((name) =>
      name.startsWith("claude-api-backup-"),
    );
    assert.equal(backups.length, 1);
    const backup = path.join(directory, backups[0]);
    assert.equal((await lstat(backup)).mode & 0o777, 0o700);
    assert.deepEqual(
      await readFile(path.join(backup, "claude-api.enc")),
      original,
    );
    assert.equal((await readFile(ciphertext)).includes(next.token), false);
    assert.deepEqual(await createSettings().command({ action: "status" }), {
      kind: "saved",
      endpoint: next.endpoint,
    });
    assert.equal(
      (await createSettings().environment({})).ANTHROPIC_AUTH_TOKEN,
      next.token,
    );
    await assert.rejects(
      settings.command({ action: "replace", ...previous }),
      /changed/,
    );
    assert.equal(
      (await settings.environment({})).ANTHROPIC_AUTH_TOKEN,
      next.token,
    );
  });
}

test("a failed local replacement leaves the old encrypted record available", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "cod-local-replace-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const crypto = new LocalCredentialCrypto(directory);
  const settings = new ClaudeApiSettings(directory, crypto, "local-file");
  const route = {
    endpoint: "https://gateway.example/",
    token: "invented-test-token",
  };
  await settings.command({ action: "save", ...route });
  const original = await readFile(crypto.dataFile);
  await rm(crypto.keyFile);
  const failingCrypto = new LocalCredentialCrypto(directory);
  failingCrypto.encryptReplacementAsync = async (_value, preserve) => {
    await preserve();
    throw new Error("invented fault before replacement");
  };
  const failing = new ClaudeApiSettings(directory, failingCrypto, "local-file");
  await assert.rejects(
    failing.command({ action: "replace", ...route }),
    /old encrypted record was kept/,
  );
  assert.deepEqual(await readFile(crypto.dataFile), original);
  assert.equal((await failing.command({ action: "status" })).kind, "locked");
  assert.equal(
    (await settings.command({ action: "replace", ...route })).kind,
    "saved",
  );
});
