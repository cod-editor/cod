import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NativeSelection } from "../../src/providers/selection.ts";
import {
  assertCodexDraftAuthority,
  codexDraftConfigGeneration,
  codexDraftLaunchGeneration,
} from "../../src/providers/codex-draft-authority.ts";

test("Codex draft config proof ignores map order and keeps values and list order", () => {
  const config = {
    cli_auth_credentials_store: "file",
    model: "invented",
    nested: { path: ["first", "second"], readOnly: true },
  };
  const proof = codexDraftConfigGeneration(config);
  assert.ok(proof);
  assert.equal(
    codexDraftConfigGeneration({
      nested: { readOnly: true, path: ["first", "second"] },
      model: "invented",
      cli_auth_credentials_store: "file",
    }),
    proof,
  );
  assert.notEqual(
    codexDraftConfigGeneration({ ...config, model: "changed" }),
    proof,
  );
  assert.notEqual(
    codexDraftConfigGeneration({
      ...config,
      nested: { ...config.nested, path: ["second", "first"] },
    }),
    proof,
  );
});

test("An equal Codex config proof still rejects a changed file-auth identity", async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "cod-draft-auth-"));
  try {
    const auth = path.join(profile, "auth.json");
    await writeFile(auth, '"invented-first-account"');
    const options = {
      executable: process.execPath,
      args: undefined,
      env: { CODEX_HOME: profile },
    };
    const config = { model: "invented", cli_auth_credentials_store: "file" };
    const launch = await codexDraftLaunchGeneration(profile, options);
    const generation = codexDraftConfigGeneration(config);
    assert.ok(launch && generation);
    const expected = { launch, config: generation };
    const read = async () => ({
      cli_auth_credentials_store: "file",
      model: "invented",
    });
    await assertCodexDraftAuthority(profile, options, expected, read);
    await writeFile(auth + ".new", '"invented-other-account"');
    await rename(auth + ".new", auth);
    await assert.rejects(
      () => assertCodexDraftAuthority(profile, options, expected, read),
      /Codex configuration changed/,
    );
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("effective selection copies validated overrides without an old model's reasoning", async () => {
  const selection = new NativeSelection("codex");
  selection.bind({ model: "first", reasoningEffort: "high" });
  assert.deepEqual(selection.snapshot(), { model: "first", reasoning: "high" });
  let calls = 0;
  const request = async (method: string) => {
    assert.equal(method, "model/list");
    calls++;
    return {
      data: [
        {
          model: "first",
          displayName: "First",
          supportedReasoningEfforts: [
            { reasoningEffort: "high", description: "High" },
          ],
        },
        {
          model: "second",
          displayName: "Second",
          supportedReasoningEfforts: [],
        },
      ],
    };
  };
  await selection.set({ option: "model", value: "second" }, "native", request);
  assert.deepEqual(selection.snapshot(), { model: "second" });
  assert.equal(
    calls,
    2,
    "Reading current selection must not start native metadata work",
  );
  await assert.rejects(() =>
    selection.set({ option: "reasoning", value: "high" }, "native", request),
  );
  assert.deepEqual(selection.snapshot(), { model: "second" });
});
