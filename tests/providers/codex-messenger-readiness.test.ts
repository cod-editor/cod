import assert from "node:assert/strict";
import test from "node:test";
import {
  hasUnstableMacApplicationPath,
  inspectManagedCodexMessaging,
  unstableMacApplicationRecovery,
} from "../../src/agent-plugin-receipt.ts";
import { codexMessengerReadiness } from "../../src/providers/codex-messenger-readiness.ts";

const cwd = "/invented/workspace";
const stop = {
  sourcePath: "/invented/profile/hooks.json",
  command: "invented-managed-stop messenger-stop-v1",
};
const mcp = {
  command: "/invented/cod",
  args: ["/invented/cli.cjs", "--cod-messenger-mcp"],
  env: { COD_SOCKET_PATH: "/invented/session.sock" },
};

function fixture() {
  const server = {
    command: mcp.command,
    args: [...mcp.args],
    env_vars: ["COD_MESSENGER_OWNER"],
    env: { ...mcp.env, ELECTRON_RUN_AS_NODE: "1" },
    enabled_tools: ["send_message"],
    tools: { send_message: { approval_mode: "approve" } },
  };
  const entry = {
    name: "cod_messenger",
    runtimeStatus: "connected",
    environmentId: null,
    pluginId: null,
    httpOrigin: null,
    tools: { send_message: { name: "send_message" } },
  };
  const hook = {
    ...stop,
    eventName: "stop",
    handlerType: "command",
    matcher: null,
    async: false,
    enabled: true,
    trustStatus: "trusted",
    currentHash: "sha256:" + "a".repeat(64),
  };
  return {
    server,
    entry,
    hook,
    classifies: (
      config = { config: { mcp_servers: { cod_messenger: server } } },
      inventory = { data: [entry] },
      hooks = { data: [{ cwd, errors: [], hooks: [hook] }] },
    ) => codexMessengerReadiness(config, inventory, hooks, cwd, mcp, stop),
  };
}

test("Codex Messenger requires an exact config, catalog and trusted Stop together", () => {
  assert.equal(fixture().classifies(), "ready");
  const alternate = fixture();
  alternate.server.env.COD_SOCKET_PATH = "/invented/other.sock";
  assert.equal(alternate.classifies(), "tool-unavailable");
  const injection = fixture();
  Object.assign(injection.server.env, { INVENTED_EXTRA: "other" });
  assert.equal(injection.classifies(), "tool-unavailable");
  const startup = fixture();
  startup.entry.runtimeStatus = "starting";
  assert.equal(startup.classifies(), "tool-unavailable");
  const duplicate = fixture();
  assert.equal(
    duplicate.classifies(undefined, {
      data: [duplicate.entry, duplicate.entry],
    }),
    "tool-unavailable",
  );
});

test("Codex Messenger never substitutes a differently owned or untrusted native Stop", () => {
  const wrongOrigin = fixture();
  wrongOrigin.hook.sourcePath = "/invented/other/profile/hooks.json";
  assert.equal(wrongOrigin.classifies(), "stop-unavailable");
  const wrongCommand = fixture();
  wrongCommand.hook.command = "invented-managed-stop";
  assert.equal(wrongCommand.classifies(), "stop-unavailable");
  const untrusted = fixture();
  untrusted.hook.trustStatus = "untrusted";
  assert.equal(untrusted.classifies(), "stop-untrusted");
  const unverifiedHash = fixture();
  unverifiedHash.hook.currentHash = "unknown";
  assert.equal(unverifiedHash.classifies(), "stop-untrusted");
});

test("temporary macOS app paths cannot own durable messaging hooks", () => {
  assert.equal(
    hasUnstableMacApplicationPath(
      "/private/var/folders/example/AppTranslocation/ABC/d/Cod.app/Contents/MacOS/Cod",
      "darwin",
    ),
    true,
  );
  assert.equal(
    hasUnstableMacApplicationPath(
      "/Volumes/Cod/Cod.app/Contents/MacOS/Cod",
      "darwin",
    ),
    true,
  );
  assert.equal(
    hasUnstableMacApplicationPath(
      "/Applications/Cod.app/Contents/MacOS/Cod",
      "darwin",
    ),
    false,
  );
  assert.match(unstableMacApplicationRecovery, /move Cod\.app to Applications/);
});

test("managed messaging reports the durable macOS recovery before inspecting hooks", async () => {
  await assert.rejects(
    inspectManagedCodexMessaging({
      profilePath: "/invented/profile",
      platform: "darwin",
      nodePath:
        "/private/var/folders/example/AppTranslocation/ABC/d/Cod.app/Contents/MacOS/Cod",
    }),
    /Keychain access and managed hooks cannot stay valid/,
  );
});
