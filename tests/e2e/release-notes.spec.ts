import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import {
  copyFile,
  cp,
  mkdir,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { WorkspaceApp, modifier } from "./helpers/workspace-app";

test("Electron release networking bypasses Node DNS and honors abort", async () => {
  const server = createServer((request, response) => {
    if (request.url === "/feed") {
      response.setHeader("content-type", "application/json");
      response.end("[]");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Release network fixture unavailable");
  const shell = new WorkspaceApp();
  await shell.prepare();
  try {
    await shell.start();
    const result = await shell.app!.evaluate(async ({ net }, origin) => {
      const dns = process.getBuiltinModule(
        "node:dns",
      ) as typeof import("node:dns");
      const original = dns.lookup;
      dns.lookup = (() => {
        throw new Error("Node DNS must not serve the release request");
      }) as unknown as typeof dns.lookup;
      try {
        const response = await net.fetch(origin + "/feed");
        const feed = await response.json();
        const stop = new AbortController();
        const pending = net
          .fetch(origin + "/held", { signal: stop.signal })
          .then(
            () => "resolved",
            (error: Error) => error.name,
          );
        stop.abort();
        return { feed, aborted: await pending };
      } finally {
        dns.lookup = original;
      }
    }, `http://localhost:${address.port}`);
    expect(result).toEqual({ feed: [], aborted: "AbortError" });
  } finally {
    await shell.cleanup();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test("installed release notes open once per version and restore normally", async ({}, testInfo) => {
  test.skip(process.platform !== "linux", "Isolated Linux package fixture");
  const shell = new WorkspaceApp();
  await shell.prepare();
  try {
    const electron = path.join(shell.root, "node_modules/electron/dist");
    const install = path.join(shell.temporary, "Cod");
    const executable = path.join(install, "cod");
    const application = path.join(install, "resources/app");
    await mkdir(application, { recursive: true });
    for (const name of await readdir(electron)) {
      if (name === "electron")
        await copyFile(path.join(electron, name), executable);
      else if (name !== "resources")
        await symlink(path.join(electron, name), path.join(install, name));
    }
    await cp(path.join(shell.root, "dist"), path.join(application, "dist"), {
      recursive: true,
    });
    await symlink(
      path.join(shell.root, "node_modules"),
      path.join(application, "node_modules"),
    );
    const bundled = path.join(application, "release-notes.md");
    const manifest = path.join(application, "package.json");
    const installVersion = async (version: string, summary?: string) => {
      await writeFile(
        manifest,
        JSON.stringify({
          name: "cod",
          version,
          main: "dist/main.cjs",
        }),
      );
      if (!summary) await rm(bundled, { force: true });
      else
        await writeFile(
          bundled,
          `${summary}\n\n### Features\n\n- Review Markdown in Cod.\n\n### Bug Fixes\n\n- Restore existing workspace tabs.\n`,
        );
    };
    const start = () => shell.start({ executable, application });
    const preview = () =>
      shell.page.frameLocator('iframe[title="Markdown preview"]');
    await installVersion(
      "97.0.1",
      "An offline update for a quieter workspace.",
    );
    await start();
    expect(await shell.app!.evaluate(({ app }) => app.isPackaged)).toBe(true);
    await expect(
      preview().getByText("An offline update for a quieter workspace."),
    ).toBeVisible();
    const clean = (await shell.state()).workspaces[0]!;
    const first = clean.panes.find(({ kind }) => kind === "preview")!;
    expect(clean.activePaneId).toBe(first.id);

    const project = await shell.create("Example workspace");
    const draft = shell.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await draft.fill("Keep this draft when updating.");
    await expect
      .poll(async () => JSON.stringify(await shell.workspace(project)))
      .toContain("Keep this draft when updating.");
    await shell.quitWithChoice("Stop");

    await start();
    expect((await shell.state()).activeWorkspaceId).toBe(project);
    expect(
      (await shell.workspace(clean.id)).panes.filter(
        ({ kind }) => kind === "preview",
      ),
    ).toEqual([first]);
    await expect(
      shell.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Keep this draft when updating.");
    await shell.quitWithChoice("Stop");

    await installVersion("97.0.2", "A new release with improved review tabs.");
    await start();
    await expect(
      preview().getByText("A new release with improved review tabs."),
    ).toBeVisible();
    await expect(
      preview().getByRole("heading", { name: "Bug Fixes" }),
    ).toBeVisible();
    const upgraded = await shell.workspace(project);
    const second = upgraded.panes.find(({ kind }) => kind === "preview")!;
    expect(upgraded.activePaneId).toBe(second.id);
    await shell.page.screenshot({
      path: testInfo.outputPath("first-start-release-notes.png"),
    });
    await shell.page.keyboard.press(`${modifier}+W`);
    await expect(
      shell.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Keep this draft when updating.");
    await shell.quitWithChoice("Stop");

    await start();
    expect(
      (await shell.workspace(project)).panes.map(({ kind }) => kind),
    ).not.toContain("preview");
    await expect(
      shell.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toHaveValue("Keep this draft when updating.");
    await shell.cli("workspace", "focus", "--id", clean.id);
    await expect(
      preview().getByText("An offline update for a quieter workspace."),
    ).toBeVisible();
    await shell.quitWithChoice("Stop");

    await installVersion("97.0.3");
    await start();
    expect((await shell.state()).activeWorkspaceId).toBe(clean.id);
    expect(
      (await shell.workspace(clean.id)).panes.filter(
        ({ kind }) => kind === "preview",
      ),
    ).toEqual([first]);
    await expect(
      preview().getByText("An offline update for a quieter workspace."),
    ).toBeVisible();
    await shell.quitWithChoice("Stop");

    await installVersion("97.0.4", "Release notes after opening a link.");
    shell.launchArguments.push(shell.environment.COD_ADBLOCK_RESOURCE_URL!);
    await start();
    await expect
      .poll(
        async () =>
          (await shell.workspace(clean.id)).panes.filter(
            ({ kind }) => kind === "browser",
          ).length,
      )
      .toBe(1);
    expect(
      (await shell.workspace(clean.id)).panes.filter(
        ({ kind }) => kind === "preview",
      ),
    ).toEqual([first]);
    await shell.quitWithChoice("Stop");

    shell.launchArguments.length = 0;
    await start();
    await expect(
      preview().getByText("Release notes after opening a link."),
    ).toBeVisible();
  } finally {
    await shell.cleanup();
  }
});
