import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { HostLink } from "../../src/remote-workspace/client.ts";
import { WorkspaceReconnect } from "../../src/remote-workspace/reconnect.ts";
import { workspaceSshError } from "../../src/remote-workspace/recovery-error.ts";

const host = { alias: "build", publicKey: "fixture" };
const link = {} as HostLink;
const offline = workspaceSshError("tunnel", {
  code: 255,
  stderr: "Network is unreachable",
});

test("A saved host retries with bounded backoff and resets only after a stable connection", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1 });
  let attempts = 0;
  const connection = new WorkspaceReconnect(async () => {
    if (++attempts < 8) throw offline;
    return link;
  });
  await assert.rejects(connection.start(host), offline);
  for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
    const before = attempts;
    t.mock.timers.tick(delay * 1000 - 1);
    assert.equal(attempts, before);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.equal(attempts, before + 1);
  }
  connection.lost(host, offline);
  t.mock.timers.tick(29999);
  assert.equal(attempts, 8);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(attempts, 9);
  t.mock.timers.tick(30000);
  connection.lost(host, offline);
  t.mock.timers.tick(1000);
  await setImmediate();
  assert.equal(attempts, 10);
  connection.lost(host, offline);
  connection.stop();
  t.mock.timers.tick(60000);
  assert.equal(attempts, 10);
});

test("Authentication refusal stops startup, joined recovery and automatic retries until explicit connect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const stderr of [
    "Permission denied (publickey).",
    "Host key verification failed.",
  ]) {
    const refused = workspaceSshError("tunnel", { code: 255, stderr });
    let attempts = 0;
    const connection = new WorkspaceReconnect(async () => {
      if (++attempts === 1) throw offline;
      if (attempts === 2) throw refused;
      return link;
    });
    await assert.rejects(connection.start(host), offline);
    t.mock.timers.tick(1000);
    const recovery = connection.connect({ ...host }, true);
    const explicit = connection.connect(host);
    await assert.rejects(
      connection.connect({ ...host, publicKey: "different" }),
      /in progress/,
    );
    await assert.rejects(recovery, refused);
    await assert.rejects(explicit, refused);
    await assert.rejects(connection.connect(host, true), /Reconnect/);
    t.mock.timers.tick(60000);
    assert.equal(attempts, 2);
    assert.equal(await connection.connect(host), link);
    assert.equal(attempts, 3);
    connection.lost(host, refused);
    t.mock.timers.tick(60000);
    assert.equal(attempts, 3);
  }
});

test("Disconnect cancels one pending tunnel including joined attempts and rejects late success", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  let signal: AbortSignal | undefined;
  const connection = new WorkspaceReconnect(async (_, abort) => {
    ++attempts;
    signal = abort;
    return link;
  });
  const first = connection.start(host);
  const joined = connection.connect(host, true);
  connection.stop();
  assert.ok(signal?.aborted);
  await assert.rejects(first, /abort/i);
  await assert.rejects(joined, /abort/i);
  await assert.rejects(connection.connect(host, true), /Reconnect/);
  t.mock.timers.tick(60000);
  assert.equal(attempts, 1);
});
