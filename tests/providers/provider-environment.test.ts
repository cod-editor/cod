import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  symlink,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const execute = promisify(execFile);
const macOS = { skip: process.platform !== "darwin" };
const inheritedPath = "/usr/bin:/bin";

async function loginFixture(context: TestContext, startup: string) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "cod-path-")));
  context.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, ".zshrc"), startup);
  return home;
}

async function readProviderEnvironment(home: string) {
  const module = new URL("../../src/provider-environment.ts", import.meta.url);
  const { stdout, stderr } = await execute(
    process.execPath,
    [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--input-type=module",
      "--eval",
      `import { providerEnvironment } from ${JSON.stringify(module.href)};
      const { PATH, INHERITED_SENTINEL, STARTUP_SENTINEL } = await providerEnvironment();
      console.log(JSON.stringify({ PATH, INHERITED_SENTINEL, STARTUP_SENTINEL }));`,
    ],
    {
      env: {
        HOME: home,
        ZDOTDIR: home,
        SHELL: "/bin/zsh",
        PATH: inheritedPath,
        INHERITED_SENTINEL: "retained",
      },
      timeout: 5_000,
    },
  );
  assert.equal(stderr, "");
  return JSON.parse(stdout);
}

test(
  "Mac provider PATH reads only startup PATH and anchors relative entries at home",
  macOS,
  async (context) => {
    const home = await loginFixture(
      context,
      'test -z "$INHERITED_SENTINEL" || exit 11\n' +
        'export PATH="login bin::/invented/absolute" STARTUP_SENTINEL=ignored\n' +
        "printf 'invented startup banner\\n'\nprintf 'invented startup error\\n' >&2\n",
    );
    assert.deepEqual(await readProviderEnvironment(home), {
      PATH: [path.join(home, "login bin"), home, "/invented/absolute"].join(
        ":",
      ),
      INHERITED_SENTINEL: "retained",
    });
  },
);

test(
  "Mac provider PATH falls back and terminates the timed-out login shell process group",
  macOS,
  async (context) => {
    const home = await loginFixture(
      context,
      '/bin/sleep 120 &\nprintf "%s\\n" "$!" > "$HOME/helper-pid"\nwait\n',
    );
    const pidFile = path.join(home, "helper-pid");
    let helperPid: number | undefined;
    try {
      const result = await readProviderEnvironment(home);
      helperPid = Number(await readFile(pidFile, "utf8"));
      assert.ok(Number.isInteger(helperPid) && helperPid > 1);
      assert.deepEqual(result, {
        PATH: inheritedPath,
        INHERITED_SENTINEL: "retained",
      });
      const exists = () => {
        try {
          process.kill(helperPid!, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let check = 0; check < 20 && exists(); check++) await delay(50);
      assert.equal(exists(), false, "startup helper should be gone");
    } finally {
      helperPid ??= Number(await readFile(pidFile, "utf8").catch(() => ""));
      if (helperPid && helperPid > 1) {
        try {
          process.kill(helperPid, "SIGKILL");
        } catch {
          // The probe already terminated its helper.
        }
      }
    }
  },
);

test("Only a Claude launch outside the workspace receives a complete exported host route", async (context) => {
  const home = await loginFixture(context, "");
  const shell = existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash";
  const startup = path.join(
    home,
    shell.endsWith("zsh") ? ".zshrc" : ".bash_profile",
  );
  const project = path.join(home, "project");
  await mkdir(path.join(project, ".claude"), { recursive: true });
  await writeFile(path.join(project, "claude"), "");
  await symlink(path.join(project, "claude"), path.join(home, "linked-cli"));
  const native = new URL(
    "../../src/providers/claude-native.ts",
    import.meta.url,
  );
  const providers = new URL(
    "../../src/provider-environment.ts",
    import.meta.url,
  );
  const { stdout, stderr } = await execute(
    process.execPath,
    [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--input-type=module",
      "--eval",
      `import assert from "node:assert/strict";
    import { writeFile } from "node:fs/promises";
    import { claudeLaunchEnvironment } from ${JSON.stringify(native.href)};
    import { providerEnvironment } from ${JSON.stringify(providers.href)};
    const startup = ${JSON.stringify(startup)};
    const cwd = process.cwd();
    const env = process.env;
    const run = (base = env, executable = process.execPath, trusted = false) => claudeLaunchEnvironment(cwd, executable, base, trusted);
    const route = 'export ANTHROPIC_BASE_URL=https://gateway.example/test ANTHROPIC_AUTH_TOKEN=invented-token';
    await writeFile(startup, [
      'test "$PWD" = "$HOME" || exit 12',
      'echo banner; echo warning >&2',
      'export UNRELATED_SECRET=invented-private',
      route,
    ].join("\\n"));
    const launched = await run();
    assert.equal(launched.ANTHROPIC_AUTH_TOKEN,"invented-token");
    assert.equal(launched.ANTHROPIC_BASE_URL,"https://gateway.example/test");
    assert.equal(launched.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST,"1");
    assert.equal(launched.UNRELATED_SECRET,undefined);
    assert.equal((await providerEnvironment()).ANTHROPIC_AUTH_TOKEN,undefined);
    assert.equal(env.ANTHROPIC_BASE_URL,undefined);
    assert.equal(await run(env,cwd+"/claude"),env);
    assert.equal(await run(env,env.HOME+"/linked-cli"),env);
    for(const key of ["ANTHROPIC_BASE_URL","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_API_KEY","CLAUDE_CODE_OAUTH_TOKEN","ANTHROPIC_CUSTOM_HEADERS","CLAUDE_CODE_USE_BEDROCK"]) {
      const explicit = {...env,[key]:"invented-native"};
      assert.equal(await run(explicit),explicit);
    }
    await writeFile(".claude/settings.json", JSON.stringify({env:{ANTHROPIC_BASE_URL:"https://other.example"}}));
    assert.equal(await run(env,process.execPath,true),env);
    for(const exports of [
      "export ANTHROPIC_AUTH_TOKEN=invented-token",
      "export ANTHROPIC_BASE_URL=https://gateway.example",
      route.replace("export ", ""),
      route.replace("https:", "http:"),
      route.replace("gateway", "user@gateway"),
      route + "; exit 2",
    ]) {
      await writeFile(startup,exports);
      assert.equal(await run(),env);
    }`,
    ],
    {
      cwd: project,
      env: { HOME: home, ZDOTDIR: home, SHELL: shell, PATH: inheritedPath },
      timeout: 20000,
    },
  );
  assert.equal(stdout, "");
  assert.equal(stderr, "");
});
