import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { ChatApp } from "./helpers/chat-fixture/harness";
import type { AppState } from "../../src/types";
import type { CliResult } from "./helpers/workspace-app";

const execute = promisify(execFile);

class InstalledChat extends ChatApp {
  executable = "";
  application = "";

  async launchBundle(bundle: string, version: string) {
    this.executable = path.join(bundle, "Contents/MacOS/Cod");
    this.application = path.join(bundle, "Contents/Resources/app");
    await this.start({
      executable: this.executable,
      application: this.application,
    });
    const running = await this.app!.evaluate(({ app }) => ({
      version: app.getVersion(),
      packaged: app.isPackaged,
      executable: process.execPath,
      application: app.getAppPath(),
    }));
    expect(running).toEqual({
      version,
      packaged: true,
      executable: this.executable,
      application: this.application,
    });
    const { build } = JSON.parse(
      await readFile(
        path.join(running.application, "dist/build-info.json"),
        "utf8",
      ),
    );
    const revision = process.env.COD752_EXPECTED_REVISION;
    expect(build).toMatchObject({ revision, dirty: false });
    console.log(
      JSON.stringify({
        phase: "running package",
        version,
        revision: build.revision,
        buildId: build.id,
        sourceHash: build.sourceHash,
        packaged: true,
      }),
    );
  }

  override async raw(...args: string[]): Promise<CliResult> {
    try {
      const result = await execute(
        this.executable,
        [path.join(this.application, "dist/cli.cjs"), ...args],
        {
          env: { ...this.environment, ELECTRON_RUN_AS_NODE: "1" },
          timeout: 10_000,
        },
      );
      return { code: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failure = error as {
        code?: number;
        stdout?: string;
        stderr?: string;
      };
      if (typeof failure.code !== "number") throw error;
      return {
        code: failure.code,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? "",
      };
    }
  }
}

test("installed 0.1.13 can recover the same staged Linux workspace and send its draft once", async ({}, info) => {
  test.setTimeout(150_000);
  expect(process.platform).toBe("darwin");
  const bundle = process.env.COD752_CANDIDATE_BUNDLE;
  const alias = process.env.COD752_SSH_ALIAS;
  const config = process.env.COD752_SSH_CONFIG;
  const publicKey = process.env.COD752_PAIRING_PUBKEY;
  const helper = process.env.COD752_HOST_HELPER;
  const expectedBuild = process.env.COD813_HOST_BUILD;
  const previousBuild = process.env.COD813_PREVIOUS_HOST_BUILD;
  if (
    !bundle ||
    !alias ||
    !config ||
    !publicKey ||
    !helper ||
    !expectedBuild ||
    !previousBuild
  )
    throw new Error("Missing isolated packages or guest configuration");
  const shell = new InstalledChat();
  const prompt =
    "[messenger-media-fixture] Invented paired follow-up after restart";
  const host = (
    action:
      "metrics" | "status" | "state" | "prior-status" | "stage" | "activate",
  ) => execute(helper, [action], { timeout: 60_000 });
  const metrics = async () =>
    (JSON.parse((await host("metrics")).stdout) as { nativeStarts: number })
      .nativeStarts;
  const hostStatus = async (probe: "prior-status" | "status" = "status") =>
    JSON.parse((await host(probe)).stdout) as {
      pid: number;
      restarts: number;
      activeBuild: string | null;
      installedBuild?: string;
      stagedBuild?: string;
    };
  const guestState = async () =>
    JSON.parse((await host("state")).stdout) as AppState;
  const state = () =>
    shell.page.evaluate(() =>
      window.cod.invoke({ op: "state" }),
    ) as Promise<AppState>;

  await shell.prepare();
  const originalConfig = await readFile(config, "utf8");
  try {
    await shell.launchBundle(bundle, "0.1.13");
    const before = await hostStatus("prior-status");
    expect(before).toMatchObject({
      activeBuild: null,
      installedBuild: previousBuild,
      restarts: 0,
    });
    await shell.command("Connect to Linux workspace");
    const connect = shell.page.getByRole("dialog", {
      name: "Connect to Linux workspace",
    });
    const input = connect.getByRole("textbox", { name: "SSH host alias" });
    await expect(input).toBeFocused();
    await input.fill(alias);
    await connect.getByText("Connection options", { exact: true }).click();
    await connect
      .getByRole("textbox", {
        name: "SSH public key for private review (optional)",
      })
      .fill(publicKey);
    await connect.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(connect).not.toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await state()).remoteWorkspace)
      .toMatchObject({
        alias,
        connected: true,
        reviewAccess: true,
        chatReady: false,
      });
    const workspace = (await state()).activeWorkspaceId!;
    const conversation = (await state()).conversations.find(
      ({ workspaceId }) => workspaceId === workspace,
    )!;
    const pane = shell.pane(conversation.paneId);
    const composer = pane.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    const updateButton = pane.getByRole("button", {
      name: "Review host update",
    });
    const savedDraft = async () =>
      (await guestState()).workspaces.find(({ id }) => id === workspace)
        ?.chatDrafts?.[conversation.paneId]?.text;
    await expect(updateButton).toBeVisible();
    await expect(composer).toBeFocused({ timeout: 20_000 });
    await composer.fill(prompt);
    await expect.poll(savedDraft).toBe(prompt);
    expect(await metrics()).toBe(0);

    await host("stage");
    const staged = await hostStatus();
    expect(staged).toEqual({
      pid: before.pid,
      restarts: before.restarts,
      activeBuild: null,
      stagedBuild: expectedBuild,
    });
    await updateButton.click();
    const recovery = shell.page.getByRole("dialog", {
      name: "Linux host update",
    });
    const check = recovery.getByRole("button", { name: "Check again" });
    const restart = recovery.getByRole("button", {
      name: "Restart host and reconnect",
    });
    await expect(recovery.getByRole("status")).toHaveText(
      `The update is staged on ${alias}.`,
    );
    await expect(restart).toBeVisible();
    const blockedConfig = originalConfig.replace(
      "HostName 127.0.0.1",
      "HostName invented-cod-smoke.invalid",
    );
    expect(blockedConfig).not.toBe(originalConfig);
    await writeFile(config, blockedConfig);
    try {
      await check.click();
      await expect(recovery.getByRole("alert")).toContainText(
        "OpenSSH could not find this Linux host",
      );
      await expect(recovery.getByRole("status")).toBeEmpty();
      await expect(restart).not.toBeVisible();
      const details = recovery.getByText("Technical details", { exact: true });
      await expect(details).toBeVisible();
      await expect(
        recovery.getByText(/invented-cod-smoke\.invalid/),
      ).not.toBeVisible();
      await shell.page.screenshot({
        path: info.outputPath("staged-status-failure.png"),
      });
    } finally {
      await writeFile(config, originalConfig);
    }
    expect(await hostStatus()).toEqual(staged);
    expect(await savedDraft()).toBe(prompt);
    expect(await metrics()).toBe(0);

    // A second operator can already have completed the one permitted restart.
    await host("activate");
    const active = await hostStatus();
    expect(active).toMatchObject({ activeBuild: expectedBuild, restarts: 0 });
    expect(active.pid).not.toBe(before.pid);
    await check.click();
    await expect(recovery).not.toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await state()).remoteWorkspace)
      .toMatchObject({
        alias,
        connected: true,
        reviewAccess: true,
        chatReady: true,
      });
    expect((await state()).activeWorkspaceId).toBe(workspace);
    await expect(composer).toBeFocused({ timeout: 20_000 });
    await expect(composer).toHaveValue(prompt);
    expect(await savedDraft()).toBe(prompt);
    expect(await metrics()).toBe(0);
    await composer.press("Enter");
    await expect.poll(metrics, { timeout: 30_000 }).toBe(1);
    await expect(
      pane.getByText("Invented paired second reply", { exact: true }),
    ).toHaveCount(1, { timeout: 30_000 });
    const sent = (await state()).conversations.find(
      ({ id }) => id === conversation.id,
    )!;
    expect(sent.paneId).toBe(conversation.paneId);
    expect(
      sent.messages.filter(
        ({ role, text }) => role === "user" && text === prompt,
      ),
    ).toHaveLength(1);
    expect(await hostStatus()).toEqual(active);
    expect(await metrics()).toBe(1);
    await shell.page.screenshot({
      path: info.outputPath("recovered-single-send.png"),
    });
    await writeFile(
      info.outputPath("paired-final-identity.json"),
      JSON.stringify(
        {
          before,
          staged,
          active,
          nativeStarts: 1,
          sameWorkspace: true,
          sameComposer: true,
        },
        null,
        2,
      ),
    );
  } finally {
    await shell.cleanup();
  }
});
