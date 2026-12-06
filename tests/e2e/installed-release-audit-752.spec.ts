import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import { ChatApp, type Chat } from "./helpers/chat-fixture/harness";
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
    const revision =
      version === "0.0.0"
        ? process.env.COD752_EXPECTED_REVISION
        : "7a468b0be9d8be414011e9ccbdc77e937b4d01ac";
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

test("installed release Browser to focused chat, recovery, and exact restart send", async ({}, info) => {
  test.setTimeout(100_000);
  expect(process.platform).toBe("darwin");
  const previous = process.env.COD752_PREVIOUS_BUNDLE;
  const candidate = process.env.COD752_CANDIDATE_BUNDLE;
  if (!previous || !candidate)
    throw new Error("Missing isolated package copies");
  const shell = new InstalledChat();
  const server = createServer((_request, reply) => {
    reply.writeHead(200, { "content-type": "text/html" });
    reply.end(
      "<title>Invented release site</title><p>Invented release Browser body</p>",
    );
  });
  const began = performance.now();
  const phases: Array<{ phase: string; elapsedMs: number }> = [];
  const step = (phase: string) => {
    const entry = { phase, elapsedMs: Math.round(performance.now() - began) };
    phases.push(entry);
    console.log(JSON.stringify(entry));
  };
  await shell.prepare();
  try {
    const profileFolder = path.join(shell.temporary, "invented-provider-home");
    await mkdir(profileFolder);
    // macOS TMPDIR traverses /var, which the integration installer rejects.
    const profile = await realpath(profileFolder);
    shell.environment.CODEX_HOME = profile;
    const first = "[messenger-media-fixture] Invented packaged first message";
    const second =
      "[messenger-media-fixture] Invented draft before package restart";
    const firstReply = "Invented packaged first reply";
    const secondReply = "Invented packaged second reply";
    const configure = (trust: "trusted" | "untrusted") =>
      shell.configure({
        codex: {
          managedMessengerTrust: trust,
          messengerExplicitOnly: true,
          messengerMedia: {
            [first]: { text: firstReply, final: true },
            [second]: { text: secondReply, final: true },
          },
        },
      });
    await configure("untrusted");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const listening = server.address();
    if (!listening || typeof listening === "string")
      throw new Error("Missing local Browser fixture");
    const url = `http://127.0.0.1:${listening.port}/release-752`;
    const site = () =>
      shell
        .app!.context()
        .pages()
        .find((page) => page.url() === url);
    await shell.launchBundle(previous, "0.1.12");
    const name = "Invented installed release workspace";
    const workspace = await shell.create(name);
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      shell.folders[0],
    );
    const { groupId } = await shell.cli<{ groupId: string }>(
      "group",
      "ensure",
      "--workspace",
      workspace,
      "--side",
      "right",
    );
    await shell.page
      .locator(`[data-group-id="${groupId}"]`)
      .getByRole("button", { name: "Choose new tab type", exact: true })
      .click();
    await shell.page
      .getByRole("dialog", { name: "Actions", exact: true })
      .getByRole("button", { name: "Browser", exact: true })
      .click();
    const browser = (await shell.workspace(workspace)).activePaneId!;
    const address = () =>
      shell
        .pane(browser)
        .getByRole("combobox", { name: "Address", exact: true });
    await expect(address()).toBeFocused();
    await address().fill(url);
    await address().press("Enter");
    await expect.poll(() => !!site()).toBe(true);
    await expect(
      site()!.getByText("Invented release Browser body"),
    ).toBeVisible();
    step("previous installed Browser loaded");
    await shell.quitWithChoice("Stop");

    await shell.launchBundle(candidate, "0.0.0");
    await expect(
      shell.page
        .frameLocator('iframe[title="Markdown preview"]')
        .getByRole("heading", { name: "Bug Fixes" }),
    ).toBeVisible();
    await shell.page
      .getByRole("tab", { name: "Invented release site" })
      .click();
    await expect(address()).toHaveValue(url);
    await expect.poll(() => !!site()).toBe(true);
    await expect(
      site()!.getByText("Invented release Browser body"),
    ).toBeVisible();
    await shell.command("New chat");
    const composer = shell.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await expect(composer).toBeFocused();
    await shell.page.keyboard.type(first.slice(0, 1));
    await expect(composer).toHaveValue(first.slice(0, 1));
    await shell.page.keyboard.type(first.slice(1));
    await expect(composer).toHaveValue(first);
    step(
      "candidate Browser restored and first real keystroke entered new chat",
    );
    const chatPane = (await shell.workspace(workspace)).activePaneId!;
    const pane = () => shell.pane(chatPane);
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    await input().press("Enter");
    const review = pane().getByRole("button", {
      name: "Review integration",
      exact: true,
    });
    await expect(review).toBeVisible();
    await expect(input()).toHaveValue(first);
    expect(await shell.prompts()).toHaveLength(0);
    await input().press("Shift+Tab");
    await expect(review).toBeFocused();
    await review.press("Enter");
    const dialog = shell.page.getByRole("dialog", {
      name: "Install agent integration",
    });
    await expect(
      dialog.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await dialog
      .getByRole("button", { name: "Preview changes", exact: true })
      .click();
    await expect(dialog).toContainText("messenger-stop-v1");
    await dialog
      .getByRole("button", { name: "Install integration", exact: true })
      .click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Integration installed.",
    );
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(input()).toHaveValue(first);
    await input().press("Enter");
    await expect(pane()).toContainText(
      "Review and trust the Cod messaging Stop hook in Codex.",
    );
    expect(await shell.prompts()).toHaveLength(0);
    step(
      "visible recovery installed integration and preserved draft without dispatch",
    );
    await shell.quitWithChoice("Stop");
    await configure("trusted");

    await shell.launchBundle(candidate, "0.0.0");
    await expect(input()).toHaveValue(first);
    expect(await shell.prompts()).toHaveLength(0);
    await input().press("Enter");
    await expect.poll(() => shell.prompts()).toHaveLength(1);
    await expect(pane().getByText(firstReply, { exact: true })).toBeVisible();
    const conversation = (
      await shell.cli<{ conversations: Chat[] }>("state")
    ).conversations.find(({ paneId }) => paneId === chatPane);
    expect(conversation?.nativeId).toBeTruthy();
    await expect
      .poll(async () => (await shell.inspect(conversation!.id)).status)
      .toBe("ready");
    await input().fill(second);
    await expect
      .poll(async () => JSON.stringify(await shell.workspace(workspace)))
      .toContain(second);
    step("first post delivered once and remaining draft persisted");
    await shell.quitWithChoice("Stop");

    await shell.launchBundle(candidate, "0.0.0");
    await expect(input()).toHaveValue(second);
    await expect(pane().getByText(firstReply, { exact: true })).toHaveCount(1);
    expect((await shell.inspect(conversation!.id)).nativeId).toBe(
      conversation!.nativeId,
    );
    expect(await shell.prompts()).toHaveLength(1);
    await input().press("Enter");
    await expect.poll(() => shell.prompts()).toHaveLength(2);
    await expect(pane().getByText(secondReply, { exact: true })).toHaveCount(1);
    await expect
      .poll(async () => (await shell.inspect(conversation!.id)).status)
      .toBe("ready");
    expect(await shell.prompts()).toHaveLength(2);
    expect(
      (await shell.inspect(conversation!.id)).messages.filter(
        ({ role, text }) =>
          role === "user" && (text === first || text === second),
      ),
    ).toHaveLength(2);
    step(
      "candidate restart restored native identity and sent one remaining draft",
    );
  } finally {
    await writeFile(
      info.outputPath("installed-release-phases.json"),
      JSON.stringify(phases, null, 2),
    );
    await shell.cleanup();
    if (server.listening)
      await new Promise<void>((done) => server.close(() => done()));
  }
});

test("versioned macOS package and paired installed Linux retain one draft across host activation", async ({}, info) => {
  test.setTimeout(180_000);
  const previous = process.env.COD752_PREVIOUS_BUNDLE;
  const candidate = process.env.COD752_CANDIDATE_BUNDLE;
  const alias = process.env.COD752_SSH_ALIAS;
  const publicKey = process.env.COD752_PAIRING_PUBKEY;
  const helper = process.env.COD752_HOST_HELPER;
  test.skip(!helper, "Requires the isolated guest lane");
  if (!previous || !candidate || !alias || !publicKey || !helper)
    throw new Error("Missing isolated packages or guest configuration");

  const shell = new InstalledChat();
  const server = createServer((_request, reply) => {
    reply.writeHead(200, { "content-type": "text/html" });
    reply.end(
      "<title>Invented paired Browser</title><p>Invented paired release body</p>",
    );
  });
  const began = performance.now();
  const phases: Array<{ phase: string; elapsedMs: number }> = [];
  const step = (phase: string) => {
    const entry = { phase, elapsedMs: Math.round(performance.now() - began) };
    phases.push(entry);
    console.log(JSON.stringify(entry));
  };
  const host = (
    action: "metrics" | "status" | "state" | "stage" | "activate",
  ) => execute(helper, [action], { timeout: 60_000 });
  const metrics = async () =>
    (JSON.parse((await host("metrics")).stdout) as { nativeStarts: number })
      .nativeStarts;
  const hostStatus = async () =>
    JSON.parse((await host("status")).stdout) as {
      pid: number;
      restarts: number;
      activeBuild: string;
      stagedBuild?: string;
    };
  const state = () =>
    shell.page.evaluate(() =>
      window.cod.invoke({ op: "state" }),
    ) as Promise<AppState>;
  const paired = async () => {
    const remote = (await state()).remoteWorkspace;
    return remote?.alias === alias && remote?.connected && remote?.reviewAccess;
  };
  const connect = async () => {
    await shell.command("Connect to Linux workspace");
    const dialog = shell.page.getByRole("dialog", {
      name: "Connect to Linux workspace",
    });
    const input = dialog.getByRole("textbox", { name: "SSH host alias" });
    await expect(input).toBeFocused();
    await input.fill(alias);
    await dialog.getByText("Connection options", { exact: true }).click();
    await dialog
      .getByRole("textbox", {
        name: "SSH public key for private review (optional)",
      })
      .fill(publicKey);
    await dialog.getByRole("button", { name: "Connect", exact: true }).click();
    await expect(dialog).not.toBeVisible({ timeout: 30_000 });
    await expect.poll(paired, { timeout: 20_000 }).toBe(true);
  };

  await shell.prepare();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const listening = server.address();
    if (!listening || typeof listening === "string")
      throw new Error("Missing Browser fixture");
    const url = `http://127.0.0.1:${listening.port}/paired-release-752`;
    const site = () =>
      shell
        .app!.context()
        .pages()
        .find((page) => page.url() === url);
    await shell.launchBundle(previous, "0.1.12");
    const before = await hostStatus();
    expect(before.pid).toBeGreaterThan(1);
    expect(before.activeBuild).toMatch(/^[a-f0-9]{64}$/);
    await connect();
    const start = await state();
    const workspace = start.activeWorkspaceId!;
    expect(start.remoteWorkspace?.ids).toContain(workspace);
    const { groupId } = await shell.cli<{ groupId: string }>(
      "group",
      "ensure",
      "--workspace",
      workspace,
      "--side",
      "right",
    );
    await shell.page
      .locator(`[data-group-id="${groupId}"]`)
      .getByRole("button", { name: "Choose new tab type", exact: true })
      .click();
    await shell.page
      .getByRole("dialog", { name: "Actions", exact: true })
      .getByRole("button", { name: "Browser", exact: true })
      .click();
    const currentWorkspace = async () =>
      (await state()).workspaces.find(({ id }) => id === workspace)!;
    const browserInRightGroup = async () => {
      const current = await currentWorkspace();
      const selected = current.groups.find(
        ({ id }) => id === groupId,
      )?.activePaneId;
      return current.panes.find(
        ({ id, kind }) => id === selected && kind === "browser",
      )?.id;
    };
    await expect.poll(browserInRightGroup).toBeTruthy();
    const browser = (await browserInRightGroup())!;
    const address = () =>
      shell
        .pane(browser)
        .getByRole("combobox", { name: "Address", exact: true });
    await expect(address()).toBeFocused();
    await address().fill(url);
    await address().press("Enter");
    await expect.poll(() => !!site()).toBe(true);
    await expect(
      site()!.getByText("Invented paired release body"),
    ).toBeVisible();
    step(
      "previous installed Mac with verified paired installed guest and native Browser",
    );
    await shell.quitWithChoice("Stop");

    await shell.launchBundle(candidate, "0.0.0");
    if (!(await paired())) await connect();
    await shell.page
      .getByRole("tab", { name: "Invented paired Browser", exact: true })
      .click();
    await expect(address()).toHaveValue(url);
    await expect.poll(() => !!site()).toBe(true);
    await expect(
      site()!.getByText("Invented paired release body"),
    ).toBeVisible();
    const previousPanes = new Set(
      (await currentWorkspace()).panes.map(({ id }) => id),
    );
    await shell.command("New chat");
    const activeNewDraft = async () => {
      const current = await currentWorkspace();
      return current.panes.find(
        (pane) =>
          pane.id === current.activePaneId &&
          !previousPanes.has(pane.id) &&
          pane.kind === "document" &&
          pane.draftChat,
      )?.id;
    };
    await expect.poll(activeNewDraft).toBeTruthy();
    const chatPane = (await activeNewDraft())!;
    const pane = () => shell.pane(chatPane);
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    await expect(input()).toBeFocused({ timeout: 20_000 });
    const first = "[messenger-media-fixture] Invented paired first message";
    const second =
      "[messenger-media-fixture] Invented paired follow-up after restart";
    await shell.page.keyboard.type(first.slice(0, 1));
    await expect(input()).toHaveValue(first.slice(0, 1));
    await shell.page.keyboard.type(first.slice(1));
    await expect(input()).toHaveValue(first);
    const conversation = async () =>
      (await state()).conversations.find(({ paneId }) => paneId === chatPane);
    expect(await metrics()).toBe(0);
    await input().press("Enter");
    await expect.poll(metrics, { timeout: 30_000 }).toBe(1);
    const firstReply = pane().getByText("Invented paired first reply", {
      exact: true,
    });
    await expect(firstReply).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(async () => (await conversation())?.status, { timeout: 30_000 })
      .toBe("ready");
    const nativeId = (await conversation())?.nativeId;
    expect(nativeId).toBeTruthy();
    const guestState = async () =>
      JSON.parse((await host("state")).stdout) as AppState;
    const savedGuestDraft = async () =>
      (await guestState()).workspaces.find(({ id }) => id === workspace)
        ?.chatDrafts?.[chatPane]?.text;
    await input().fill(second);
    await expect(input()).toHaveValue(second);
    // Text-only commits are durable without broadcasting a renderer watch frame.
    await expect.poll(savedGuestDraft).toBe(second);
    expect(await metrics()).toBe(1);
    step(
      "candidate paired Browser to first keyboard input and one native send before staging",
    );

    await host("stage");
    const staged = await hostStatus();
    expect(staged.activeBuild).toBe(before.activeBuild);
    expect(staged.pid).toBe(before.pid);
    expect(staged.stagedBuild).toMatch(/^[a-f0-9]{64}$/);
    expect(staged.stagedBuild).not.toBe(before.activeBuild);
    await host("activate");
    await expect
      .poll(async () => (await hostStatus()).activeBuild, { timeout: 30_000 })
      .toBe(staged.stagedBuild);
    const after = await hostStatus();
    expect(after.pid).toBeGreaterThan(1);
    expect(after.pid).not.toBe(before.pid);
    expect(after.restarts).toBe(0);
    console.log(JSON.stringify({ before, staged, after }));
    await expect.poll(savedGuestDraft).toBe(second);
    expect(
      (await guestState()).conversations.find(
        ({ paneId }) => paneId === chatPane,
      )?.nativeId,
    ).toBe(nativeId);
    expect(await metrics()).toBe(1);
    await shell.command("Reconnect to Linux workspace");
    await expect.poll(paired, { timeout: 30_000 }).toBe(true);
    await expect(input()).toHaveValue(second);
    await expect(firstReply).toHaveCount(1);
    expect((await conversation())?.nativeId).toBe(nativeId);
    expect(await metrics()).toBe(1);
    await input().press("Enter");
    await expect.poll(metrics, { timeout: 30_000 }).toBe(2);
    await expect(
      pane().getByText("Invented paired second reply", { exact: true }),
    ).toHaveCount(1, { timeout: 30_000 });
    expect(
      (await conversation())?.messages.filter(
        ({ role, text }) =>
          role === "user" && (text === first || text === second),
      ),
    ).toHaveLength(2);
    step(
      "updated actual guest then reconnected, retained same native identity and sent one remaining draft",
    );
  } finally {
    await writeFile(
      info.outputPath("installed-paired-phases.json"),
      JSON.stringify(phases, null, 2),
    );
    await shell.cleanup();
    if (server.listening)
      await new Promise<void>((done) => server.close(() => done()));
  }
});
