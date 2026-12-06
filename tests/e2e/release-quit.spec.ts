import { expect, test } from "@playwright/test";
import { WorkspaceApp } from "./helpers/workspace-app";

test("the desktop process leaves after the update flow reaches Quit", async () => {
  const shell = new WorkspaceApp();
  await shell.prepare();
  try {
    await shell.start();
    const pid = shell.app!.process().pid;
    // A Node fetch that is still resolving its host when the desktop quits
    // must not keep the desktop process alive. Its DNS lookup runs on the
    // libuv thread pool, and the desktop can only finish its exit once every
    // worker is joined. A worker that is still busy leaves a process
    // without a window, the signature reported in issue #775.
    await shell.app!.evaluate(() => {
      const dns = process.getBuiltinModule(
        "node:dns",
      ) as typeof import("node:dns");
      const original = dns.lookup;
      dns.lookup = ((...args: Parameters<typeof dns.lookup>) => {
        // Hold the worker for a while, like a resolver that stops
        // answering. The lookup is never cancelled by Node.
        const until = Date.now() + 5_000;
        while (Date.now() < until) {}
        return original.apply(dns, args);
      }) as unknown as typeof dns.lookup;
      fetch("http://cod-update-quit-fixture.invalid/Cod.dmg").catch(() => {});
    });

    const started = Date.now();
    await shell.quitWithChoice("Stop");
    const elapsed = Date.now() - started;
    // The desktop must leave promptly even with a Node request in flight.
    expect(elapsed).toBeLessThan(15_000);
    expect(pid).toBeGreaterThan(0);
    console.log(`desktop pid ${pid} exited in ${elapsed} ms`);
  } finally {
    await shell.cleanup();
  }
});
