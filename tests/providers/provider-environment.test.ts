import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
