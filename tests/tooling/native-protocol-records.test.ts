import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readProtocolRecords } from "../e2e/helpers/chat-fixture/protocol-records.ts";

const started = { event: "started", provider: "codex" };
const prompt = {
  event: "received",
  provider: "codex",
  message: { method: "turn/start", params: { input: "Invented prompt" } },
};
const promptJson = JSON.stringify(prompt);

async function recording(t: TestContext) {
  const directory = await mkdtemp(
    path.join(os.tmpdir(), "cod-native-records-"),
  );
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "protocol.jsonl");
  await writeFile(file, "");
  return file;
}

for (const [label, splitAt] of [
  ["held JSON tail", promptJson.length - 2],
  ["held newline", promptJson.length],
] as const) {
  test(`Native recording waits for a ${label} before counting prompts`, async (t) => {
    const file = await recording(t);
    await writeFile(
      file,
      JSON.stringify(started) + "\n" + promptJson.slice(0, splitAt),
    );
    let sawIncomplete!: () => void;
    let resumeRead!: () => void;
    const waiting = new Promise<void>((resolve) => (sawIncomplete = resolve));
    const released = new Promise<void>((resolve) => (resumeRead = resolve));
    const reading = readProtocolRecords(file, {
      retry: () => {
        sawIncomplete();
        return released;
      },
    });
    try {
      await Promise.race([
        waiting,
        reading.then(() =>
          assert.fail("Read settled before the prompt frame was complete"),
        ),
      ]);
      await appendFile(file, promptJson.slice(splitAt) + "\n");
    } finally {
      resumeRead();
    }
    const records = await reading;
    assert.deepEqual(records, [started, prompt]);
    assert.deepEqual(
      records.filter(({ message }) => message?.method === "turn/start"),
      [prompt],
    );
  });
}

test("Native recording distinguishes an empty log from an incomplete record", async (t) => {
  const file = await recording(t);
  assert.deepEqual(await readProtocolRecords(file), []);
  await appendFile(file, promptJson);
  await assert.rejects(readProtocolRecords(file, { timeoutMs: 0 }), {
    message: `Incomplete native protocol record 1 (${Buffer.byteLength(promptJson)} bytes, missing newline)`,
  });
});

test("Native recording reports the position of malformed complete JSON while another record is held", async (t) => {
  const file = await recording(t);
  const malformed = '{"event":"Invented broken frame';
  await writeFile(
    file,
    JSON.stringify(started) + "\n" + malformed + "\n" + promptJson,
  );
  await assert.rejects(readProtocolRecords(file), {
    message: `Malformed native protocol record 2 (${Buffer.byteLength(malformed)} bytes, newline-terminated)`,
  });
});
