import type { AppState, ConversationState } from "../../src/types";
import { test, expect } from "@playwright/test";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:http";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { modifier, tabTo } from "./helpers/workspace-app";
test.setTimeout(90_000);
test("First-run controls, menus, pending work and failure recovery remain usable", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const profile = path.join(app.temporary, "invented-first-run-codex");
  const retryPrompt = "[messenger-media-fixture] Retry the same discussion";
  await mkdir(profile);
  app.environment.CODEX_HOME = profile;
  await app.configure({
    codex: {
      options: true,
      initializeDelayMs: 2500,
      managedMessengerTrust: "trusted",
      messengerMedia: {
        [retryPrompt]: { text: "DONE Retry the same discussion", final: true },
      },
    },
    kimi: { options: true },
  });
  const observations: unknown[] = [];
  const capture = async (name: string) => {
    await app.page.screenshot({ path: info.outputPath(name + ".png") });
    observations.push({
      name,
      accessible: await app.page.locator("body").ariaSnapshot(),
      controls: await app.page
        .locator("button,input,textarea,select")
        .evaluateAll((nodes) =>
          nodes.map((node) => ({
            tag: node.tagName,
            label: node.getAttribute("aria-label") ?? node.textContent,
            disabled: (node as HTMLButtonElement).disabled,
            rect: {
              width: node.getBoundingClientRect().width,
              height: node.getBoundingClientRect().height,
            },
            background: getComputedStyle(node).backgroundColor,
            padding: getComputedStyle(node).padding,
          })),
        ),
    });
  };
  try {
    await app.start();
    await capture("01-clean-launch");
    await app.page
      .getByRole("button", { name: "Overview", exact: true })
      .click();
    await capture("02-workspace-picker");
    await app.page.keyboard.press("Escape");
    await app.page
      .getByRole("button", { name: "Provider", exact: true })
      .click();
    await capture("03-provider-menu");
    await app.page.keyboard.press("Escape");
    await app.command("New workspace");
    await expect(app.page.getByRole("dialog")).toHaveCount(0);
    await app.command("Rename workspace");
    const overview = app.page.getByRole("dialog", {
      name: "Overview",
      exact: true,
    });
    const name = overview.getByRole("textbox", {
      name: "Workspace name",
      exact: true,
    });
    const search = overview.getByRole("combobox", { name: "Search Overview" });
    await name.fill("Explore report export");
    await name.press("Enter");
    await expect(app.row("Explore report export")).toBeVisible();
    await expect(search).toBeFocused();
    await search.press("Escape");

    await app.installManagedCodex(profile);
    const message = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await expect(message).toBeFocused();
    await message.fill("[hold] Explain the report export requirements");
    await app.page.keyboard.press(`${modifier}+Enter`);
    await capture("05-first-send-pending");
    await expect(
      app.page.getByRole("button", { name: "Stop", exact: true }),
    ).toBeVisible();
    await capture("06-active-agent");
    await app.page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(
      app.page.getByText("Turn interrupted.", { exact: true }),
    ).toBeVisible();
    await capture("07-interrupted");
    await app.page
      .getByRole("textbox", { name: "Message", exact: true })
      .fill("[crash] Explain failure handling");
    await app.page.keyboard.press(`${modifier}+Enter`);
    await expect(
      app.page.getByRole("status", { name: "Conversation status" }),
    ).toContainText("failed");
    await expect(
      app.page.getByText("Provider failed: Provider process exited (23)", {
        exact: true,
      }),
    ).toHaveCount(1);
    await capture("08-provider-error");
    await app.page
      .getByRole("textbox", { name: "Message", exact: true })
      .fill(retryPrompt);
    await app.page.keyboard.press(`${modifier}+Enter`);
    await expect(
      app.page.getByText("DONE Retry the same discussion", { exact: true }),
    ).toBeVisible();
    await capture("09-recovered");
    await app.overview();
    await app.row("Explore report export").click({ button: "right" });
    await capture("10-workspace-context-menu");
    await app.page.keyboard.press("Escape");
    await expect(search).toBeFocused();
    await search.press("Escape");
    await app.command("Manage agent integration...");
    await capture("11-integration-dialog");
  } catch (error) {
    await capture("failure-state").catch(() => undefined);
    throw error;
  } finally {
    await writeFile(
      info.outputPath("observations.json"),
      JSON.stringify(observations, null, 2),
    );
    await app.cleanup();
  }
});

test("Integration setup can be deferred, reopened and installed only after preview", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const profile = path.join(app.temporary, "codex-profile");
  await mkdir(profile);
  await writeFile(
    path.join(profile, "config.toml"),
    'model = "fixture-model"\n',
  );
  app.environment.CODEX_HOME = profile;
  app.environment.KIMI_CODE_HOME = path.join(app.temporary, "kimi-profile");
  app.environment.CLAUDE_CONFIG_DIR = path.join(
    app.temporary,
    "claude-profile",
  );
  try {
    await app.start();
    await expect(
      app.page.getByRole("button", { name: "Set up integration", exact: true }),
    ).toBeVisible();
    const setup = app.page.getByRole("button", {
      name: "Set up integration",
      exact: true,
    });
    await expect(setup).toBeEnabled();
    await app.page.screenshot({ path: info.outputPath("setup-offer.png") });
    await setup.click();
    const firstDialog = app.page.getByRole("dialog", {
      name: "Agent integration",
      exact: true,
    });
    await expect(
      firstDialog.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await firstDialog
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(firstDialog).toHaveCount(0);
    await app.page
      .getByRole("button", { name: "Not now", exact: true })
      .click();
    await expect(
      app.page.getByRole("button", { name: "Set up integration", exact: true }),
    ).toHaveCount(0);
    await app.stop();
    await app.start();
    await expect(
      app.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeVisible();
    await expect(
      app.page.getByRole("button", { name: "Set up integration", exact: true }),
    ).toHaveCount(0);
    await app.page
      .getByRole("textbox", { name: "Message", exact: true })
      .focus();
    await app.command("Manage agent integration...");
    const dialog = app.page.getByRole("dialog", {
      name: "Agent integration",
    });
    await expect(
      dialog.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await expect(
      dialog.getByRole("button", { name: "Install integration", exact: true }),
    ).toHaveCount(0);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      app.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeFocused();
    await app.command("Manage agent integration...");
    await dialog
      .getByRole("button", { name: "Preview changes", exact: true })
      .click();
    await expect(
      dialog.getByRole("button", { name: "Install integration", exact: true }),
    ).toBeEnabled();
    expect(await readFile(path.join(profile, "config.toml"), "utf8")).toBe(
      'model = "fixture-model"\n',
    );
    await app.page.screenshot({ path: info.outputPath("setup-preview.png") });
    await dialog
      .getByRole("button", { name: "Install integration", exact: true })
      .click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Integration installed.",
    );
    await dialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await app.command("Manage agent integration...");
    await dialog
      .getByRole("button", { name: "Preview changes", exact: true })
      .click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Integration is installed.",
    );
    await expect(
      dialog.getByRole("button", { name: "Install integration", exact: true }),
    ).toHaveCount(0);
  } finally {
    await app.cleanup();
  }
});

test("Regular Claude integration keeps unrelated settings out of the preview", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    const profile = path.join(await realpath(app.temporary), "claude-profile");
    const file = path.join(profile, "settings.json");
    await mkdir(profile);
    const personalHook = {
      hooks: [{ type: "command", command: "invented-personal-hook" }],
    };
    const settings = {
      env: { EXAMPLE_SETTING: "invented-private-value" },
      hooks: { Stop: [personalHook] },
    };
    const original = JSON.stringify(settings);
    await writeFile(file, original);
    app.environment.CLAUDE_CONFIG_DIR = profile;
    await app.start();
    await app.command("Manage agent integration...");
    const dialog = app.page.getByRole("dialog", {
      name: "Agent integration",
    });
    const button = (name: string) =>
      dialog.getByRole("button", { name, exact: true });
    await dialog
      .getByRole("combobox", { name: "Provider" })
      .selectOption("claude");
    await expect(
      dialog.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await button("Preview changes").click();
    await expect(button("Install integration")).toBeEnabled();
    await dialog.getByText("Review 4 file changes", { exact: true }).click();
    const settingsRow = dialog.getByText("Update settings.json", {
      exact: true,
    });
    await expect(settingsRow).toBeVisible();
    await settingsRow.press("Enter");
    await app.page.screenshot({
      path: info.outputPath("regular-claude-settings-preview.png"),
    });
    const sensitive =
      /EXAMPLE_SETTING|invented-private-value|invented-personal-hook/;
    expect(
      (await dialog.locator("pre").allTextContents()).join("\n"),
    ).not.toMatch(sensitive);
    const preview = await app.page.evaluate(
      (profilePath) =>
        window.cod.invoke({
          op: "agent-integration.inspect",
          provider: "claude",
          profilePath,
        }),
      profile,
    );
    expect(JSON.stringify(preview)).not.toMatch(sensitive);
    const additions = dialog.getByText("Add Cod entries", { exact: true });
    await expect(additions).toBeVisible();
    await additions.press("Enter");
    await expect(additions).toBeFocused();
    const planned = additions.locator("..").locator("pre");
    await expect(planned).toBeVisible();
    await expect(planned).toContainText("SessionStart");
    await expect(planned).toContainText("status-hook.mjs");
    await app.page.screenshot({
      path: info.outputPath("regular-claude-hook-changes.png"),
    });
    expect(await readFile(file, "utf8")).toBe(original);

    const edited = JSON.stringify({ ...settings, updatedDuringReview: true });
    await writeFile(file, edited);
    await button("Install integration").click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Integration preview changed; review the updated files before installing",
    );
    expect(await readFile(file, "utf8")).toBe(edited);
    expect(await readdir(profile)).toEqual(["settings.json"]);
    await button("Preview changes").click();
    await button("Install integration").click();
    await expect(dialog.getByRole("status")).toHaveText(
      "Integration installed.",
    );
    const updated = JSON.parse(await readFile(file, "utf8"));
    expect(updated).toMatchObject({
      env: settings.env,
      updatedDuringReview: true,
    });
    expect(updated.hooks.Stop[0]).toEqual(personalHook);
    expect(updated.hooks.Stop).toHaveLength(2);
    const backups = (await readdir(profile)).filter((name) =>
      name.startsWith("settings.json.cod-backup-"),
    );
    expect(backups).toHaveLength(1);
    expect(await readFile(path.join(profile, backups[0]), "utf8")).toBe(edited);
    expect((await lstat(path.join(profile, backups[0]))).mode & 0o777).toBe(
      0o600,
    );
  } finally {
    await app.cleanup();
  }
});

test("Regular Claude integration reports malformed settings without source text", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    const profile = path.join(await realpath(app.temporary), "claude-profile");
    const file = path.join(profile, "settings.json");
    await mkdir(profile);
    const malformed = "invented-private-settings-fragment";
    await writeFile(file, malformed);
    app.environment.CLAUDE_CONFIG_DIR = profile;
    await app.start();
    await app.command("Manage agent integration...");
    const dialog = app.page.getByRole("dialog", {
      name: "Agent integration",
    });
    await dialog
      .getByRole("combobox", { name: "Provider" })
      .selectOption("claude");
    await expect(
      dialog.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await dialog.getByRole("button", { name: "Preview changes" }).click();
    const status = dialog.getByRole("status");
    await expect(status).not.toHaveText(/Reading profiles|Reading profile/);
    await app.page.screenshot({
      path: info.outputPath("regular-claude-settings-malformed.png"),
    });
    await expect(status).not.toContainText(/invented|Unexpected token/);
    await expect(status).toHaveText(
      "Claude settings.json contains invalid JSON. Fix the file and preview again.",
    );
    await expect(
      dialog.getByRole("button", { name: "Install integration" }),
    ).toHaveCount(0);
    expect(await readFile(file, "utf8")).toBe(malformed);
    expect(await readdir(profile)).toEqual(["settings.json"]);
  } finally {
    await app.cleanup();
  }
});

test("Linked Claude integration reviews the destination and applies only the approved changes", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    const fixture = await realpath(app.temporary);
    const profile = path.join(fixture, "claude-profile");
    const target = path.join(fixture, "dotfiles", "claude-settings.json");
    const link = path.join(profile, "settings.json");
    await mkdir(profile);
    await mkdir(path.dirname(target));
    const personalHook = {
      hooks: [{ type: "command", command: "personal-hook" }],
    };
    const settings = {
      examplePreference: "private-fixture-value",
      hooks: { Stop: [personalHook] },
    };
    const original = JSON.stringify(settings);
    await writeFile(target, original);
    await symlink(target, link);
    const linkInode = (await lstat(link)).ino;
    app.environment.CLAUDE_CONFIG_DIR = profile;
    await app.start();
    await app.app!.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].setContentSize(760, 650);
    });
    await app.command("Manage agent integration...");
    const dialog = app.page.getByRole("dialog", {
      name: "Agent integration",
    });
    const button = (name: string) =>
      dialog.getByRole("button", { name, exact: true });
    const status = dialog.getByRole("status");
    await dialog
      .getByRole("combobox", { name: "Provider", exact: true })
      .selectOption("claude");
    await expect(
      dialog.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await button("Preview changes").click();
    await expect(button("Review linked settings")).toBeFocused();
    await expect(dialog.getByText(target, { exact: false })).toBeVisible();
    await expect(dialog.getByText("Add Cod entries")).toHaveCount(0);
    expect(await readFile(target, "utf8")).toBe(original);
    await app.page.screenshot({
      path: info.outputPath("linked-claude-target.png"),
    });

    await button("Review linked settings").click();
    await expect(button("Apply changes")).toBeFocused();
    await expect(dialog.getByText("Add Cod entries")).toBeVisible();
    await expect(dialog).not.toContainText(
      /private-fixture-value|personal-hook/,
    );
    expect(await readFile(target, "utf8")).toBe(original);
    expect((await lstat(link)).ino).toBe(linkInode);

    const newer = JSON.stringify({ ...settings, editedDuringReview: true });
    const replacement = path.join(fixture, "external-save.json");
    await writeFile(replacement, newer);
    await rename(replacement, target);
    await button("Apply changes").click();
    await expect(status).toHaveText(
      "Linked Claude settings changed. Review the target again.",
    );
    await expect(button("Preview changes")).toBeFocused();
    expect(await readFile(target, "utf8")).toBe(newer);
    expect(await readdir(profile)).toEqual(["settings.json"]);
    await button("Preview changes").click();
    await button("Review linked settings").click();
    await expect(button("Apply changes")).toBeFocused();
    const files = dialog.getByText("Review 3 file changes");
    await expect(files).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("linked-claude-apply.png"),
    });
    await files.click();
    for (const file of ["status-hook.mjs", "SKILL.md", "manifest.json"])
      await expect(
        dialog.getByText(`Create cod-integration/${file}`),
      ).toBeVisible();
    await files.click();

    const additions = dialog.getByText("Add Cod entries", { exact: true });
    await additions.click();
    const proposed = JSON.parse(
      (await dialog
        .locator("details")
        .filter({ has: app.page.getByText("Add Cod entries", { exact: true }) })
        .locator("pre")
        .textContent())!,
    );
    await app.page.screenshot({
      path: info.outputPath("linked-claude-diff.png"),
    });
    const updated = {
      ...settings,
      editedDuringReview: true,
      hooks: { ...proposed, Stop: [personalHook, ...proposed.Stop] },
    };
    await button("Apply changes").press("Enter");
    await expect(status).toHaveText("Integration is installed.");
    await expect(button("Done")).toBeFocused();
    expect((await lstat(link)).ino).toBe(linkInode);
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(updated);
    const backups = (await readdir(path.dirname(target))).filter((name) =>
      name.startsWith("claude-settings.json.cod-backup-"),
    );
    expect(backups).toHaveLength(1);
    expect(
      await readFile(path.join(path.dirname(target), backups[0]), "utf8"),
    ).toBe(newer);
    await app.page.screenshot({
      path: info.outputPath("linked-claude-installed.png"),
    });
    await button("Done").click();
    await app.stop();
    await app.start();
    await app.command("Manage agent integration...");
    const reopened = app.page.getByRole("dialog", {
      name: "Agent integration",
    });
    await reopened
      .getByRole("combobox", { name: "Provider" })
      .selectOption("claude");
    await expect(
      reopened.getByRole("textbox", { name: "Agent profile directory" }),
    ).toHaveValue(profile);
    await reopened.getByRole("button", { name: "Preview changes" }).click();
    await reopened
      .getByRole("button", { name: "Review linked settings" })
      .click();
    await expect(reopened.getByRole("status")).toHaveText(
      "Integration is installed.",
    );
    expect(JSON.parse(await readFile(target, "utf8"))).toEqual(updated);
  } finally {
    await app.cleanup();
  }
});

test("The release update notice prepares, retries and opens only on explicit activation", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    const action = app.page.locator("#pane-visibility .release-update");
    await expect(action).toBeHidden();
    await app.app!.evaluate(({ BrowserWindow, ipcMain }) => {
      const state = { opened: 0, status: "", finish: () => {} };
      Object.assign(globalThis, { releaseNoticeFixture: state });
      const window = BrowserWindow.getAllWindows()[0];
      const publish = (version: string, status: string) => {
        state.status = status;
        window.webContents.send("cod:release-update", { version, status });
      };
      Object.assign(state, { publish });
      ipcMain.removeHandler("cod:release-update-open");
      ipcMain.handle("cod:release-update-open", async () => {
        state.opened++;
        if (state.status === "ready" || state.status === "manual") return;
        publish("0.1.1", "downloading");
        await new Promise<void>((resolve) => (state.finish = resolve));
        if (state.opened === 1) {
          publish("0.1.1", "retry");
          throw new Error("Invented download error");
        }
        publish("0.1.1", "ready");
      });
      window.setContentSize(760, 650);
      publish("0.1.1-preview.2", "available");
    });
    await expect(action).toHaveAccessibleName("Update to 0.1.1-preview.2");
    await expect(action).toHaveText("Update to 0.1.1-preview.2");
    await expect(action).toHaveAttribute(
      "title",
      "Download Cod 0.1.1-preview.2 update",
    );
    for (const fontSize of [14, 20, 32]) {
      await app.cli(
        "settings",
        "update",
        "--values",
        JSON.stringify({ "ui.fontSize": fontSize }),
      );
      await expect(app.page.locator("html")).toHaveCSS(
        "font-size",
        `${fontSize}px`,
      );
      expect(
        await action.evaluate((node) => {
          const action = node.getBoundingClientRect();
          const parent = node.parentElement!;
          const area = parent.getBoundingClientRect();
          const peers = Array.from(parent.querySelectorAll(".icon-button"));
          return (
            parent.matches("#pane-visibility") &&
            peers.length === 2 &&
            action.left >= area.left &&
            action.top >= area.top &&
            action.bottom <= area.bottom &&
            peers.every((peer) => {
              const rect = peer.getBoundingClientRect();
              return (
                action.right < rect.left &&
                rect.right <= area.right &&
                Math.abs(
                  action.top + action.height / 2 - rect.top - rect.height / 2,
                ) < 1
              );
            })
          );
        }),
      ).toBe(true);
    }
    await app.page.screenshot({
      path: info.outputPath("release-update-narrow.png"),
    });
    await app.app!.evaluate(() =>
      (globalThis as any).releaseNoticeFixture.publish("0.1.1", "available"),
    );
    await expect(action).toHaveText("Update to 0.1.1");
    expect(
      await action
        .locator(".ui-button-label")
        .evaluate((label) => label.scrollWidth <= label.clientWidth),
    ).toBe(true);
    await app.cli("settings", "update", "--values", '{"ui.fontSize":14}');
    const publish = (status: string) =>
      app.app!.evaluate(({ BrowserWindow }, nextStatus) => {
        BrowserWindow.getAllWindows()[0].setContentSize(1280, 795);
        (globalThis as any).releaseNoticeFixture.publish("0.1.1", nextStatus);
      }, status);
    await publish("available");
    await expect(action).toHaveAccessibleName("Update to 0.1.1");
    await expect(action).toHaveAttribute("title", "Download Cod 0.1.1 update");
    await expect(action).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    const handoffs = () =>
      app.app!.evaluate(() => (globalThis as any).releaseNoticeFixture.opened);
    expect(await handoffs()).toBe(0);
    await action.focus();
    await expect(action).toBeFocused();
    await app.page.screenshot({
      path: info.outputPath("release-update-notice.png"),
    });
    await action.press("Enter");
    const preparing = app.page.getByRole("button", {
      name: "Preparing Cod 0.1.1 update",
    });
    await expect(preparing).toBeFocused();
    await expect(preparing).toBeDisabled();
    await expect(preparing).toHaveAttribute("aria-busy", "true");
    await app.page.screenshot({
      path: info.outputPath("release-update-preparing.png"),
    });
    await app.page.keyboard.press("Enter");
    await expect.poll(handoffs).toBe(1);
    const finish = () =>
      app.app!.evaluate(() =>
        (globalThis as any).releaseNoticeFixture.finish(),
      );
    await finish();
    const retry = app.page.getByRole("button", {
      name: "Retry update to Cod 0.1.1",
    });
    await expect(retry).toBeFocused();
    await expect(app.page.locator("#status")).toContainText(
      "Could not prepare the update",
    );
    await retry.press("Enter");
    await expect.poll(handoffs).toBe(2);
    await expect(preparing).toBeDisabled();
    await finish();
    const ready = app.page.getByRole("button", {
      name: "Open installer for Cod 0.1.1",
    });
    await expect(ready).toBeFocused();
    await expect(ready).toBeEnabled();
    const status = app.page.locator("#status");
    await expect(status).toHaveText("Quit Cod before replacing it.");
    expect(
      await status.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await app.page.screenshot({
      path: info.outputPath("release-update-ready.png"),
    });
    await ready.press("Enter");
    await expect.poll(handoffs).toBe(3);
    await publish("manual");
    const manual = app.page.getByRole("button", {
      name: "View 0.1.1 release for Cod",
    });
    await expect(manual).toBeFocused();
    await manual.click();
    await expect.poll(handoffs).toBe(4);
    await app.app!.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.send(
        "cod:release-update",
        null,
      );
    });
    await expect(action).toBeHidden();
    expect(await handoffs()).toBe(4);
  } finally {
    await app.cleanup();
  }
});

test("Compact tab actions have visible mouse feedback without disturbing the selected view", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    const originalWorkspace = (await app.state()).activeWorkspaceId!;
    const workspace = await app.create("Tabbed content");
    await app.newChat(workspace, "codex");
    const activeChat = await app.newChat(workspace, "codex");
    const tabs = app.page.locator(".tabs").first();
    const selected = tabs.locator(".tab:has(> [aria-selected=true])");
    const inactive = tabs
      .locator(".tab:not(:has(> [aria-selected=true]))")
      .first();
    for (const [state, tab] of [
      ["active", selected],
      ["inactive", inactive],
    ] as const) {
      const close = tab.locator(".tab-close");
      await tab.locator(".tab-select").hover();
      const background = () =>
        close.evaluate((node) => getComputedStyle(node).backgroundColor);
      expect(await background()).toBe("rgba(0, 0, 0, 0)");
      const parentBackground = await tab.evaluate(
        (node) => getComputedStyle(node).backgroundColor,
      );
      const centers = await close.evaluate((node) => {
        const button = node.getBoundingClientRect();
        const icon = node.querySelector("svg")!.getBoundingClientRect();
        return {
          x: Math.abs(button.x + button.width / 2 - icon.x - icon.width / 2),
          y: Math.abs(button.y + button.height / 2 - icon.y - icon.height / 2),
        };
      });
      expect(centers.x).toBeLessThanOrEqual(0.5);
      expect(centers.y).toBeLessThanOrEqual(0.5);
      await close.hover();
      const hover = await background();
      expect(hover).toMatch(/(?:color\(srgb .* \/ 0\.08\)|rgba\(.*0\.08\))/);
      expect(
        await tab.evaluate((node) => getComputedStyle(node).backgroundColor),
      ).toBe(parentBackground);
      await app.page.screenshot({
        path: info.outputPath(`tab-${state}-action-hover.png`),
      });
      await app.page.mouse.down();
      expect(await background()).not.toBe(hover);
      await app.page.screenshot({
        path: info.outputPath(`tab-${state}-action-pressed.png`),
      });
      await app.page.mouse.move(800, 400);
      await app.page.mouse.up();
      await expect(selected).toHaveCount(1);
    }
    await app.cli(
      "pane",
      "pin",
      "--workspace",
      workspace,
      "--id",
      activeChat.paneId,
      "--pinned",
      "true",
    );
    const unpin = selected.locator(".tab-pin");
    await unpin.hover();
    await expect(unpin).toHaveAccessibleName(/^Unpin/);
    await app.page.screenshot({
      path: info.outputPath("tab-active-unpin-hover.png"),
    });
    await app.cli("workspace", "focus", "--id", originalWorkspace);
    for (const name of [
      "Choose new tab type",
      "Toggle split view",
      "Overview",
      "Provider",
    ]) {
      const control = app.page
        .getByRole("button", { name, exact: true })
        .first();
      await control.hover();
      await app.page.screenshot({
        path: info.outputPath(
          name.toLowerCase().replaceAll(" ", "-") + "-hover.png",
        ),
      });
    }
    await app.page
      .getByRole("button", { name: "Choose new tab type", exact: true })
      .click();
    await app.page.screenshot({ path: info.outputPath("new-tab-choices.png") });
    await app.page.keyboard.press("Escape");
    await app.page
      .getByRole("button", { name: "Toggle split view", exact: true })
      .click();
    await app.page.screenshot({
      path: info.outputPath("single-group-selected-tab.png"),
    });
    await app.page
      .getByRole("button", { name: "Toggle split view", exact: true })
      .click();
    await app.stop();
    app.launchArguments = ["--force-device-scale-factor=2"];
    await app.start();
    await expect.poll(() => app.page.evaluate(() => devicePixelRatio)).toBe(2);
    await app.page.locator(".tab-close").first().hover();
    const raster = await app.app!.evaluate(async ({ BrowserWindow }) =>
      (await BrowserWindow.getAllWindows()[0].webContents.capturePage())
        .toPNG()
        .toString("base64"),
    );
    const png = Buffer.from(raster, "base64");
    expect(png.readUInt32BE(16)).toBe(
      await app.page.evaluate(() => innerWidth * devicePixelRatio),
    );
    await writeFile(info.outputPath("tab-close-hover-scale2.png"), png);
  } finally {
    await app.cleanup();
  }
});

test("Files panel width resizes by pointer and keyboard, persist, and restore after viewport clamping", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    await expect(
      app.page.getByRole("textbox", { name: "Message", exact: true }),
    ).toBeVisible();
    const workspace = (await app.state()).activeWorkspaceId!;
    await app.page
      .getByRole("button", { name: "Toggle files", exact: true })
      .click();
    const separator = () =>
      app.page.getByRole("separator", {
        name: "Resize files",
        exact: true,
      });
    const width = () =>
      app.page
        .locator("#project-panel")
        .evaluate((node) => node.getBoundingClientRect().width);
    await separator().hover();
    await app.page.screenshot({
      path: info.outputPath("workspace-resize-hover.png"),
    });
    const bounds = await separator().boundingBox();
    await app.page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + 40);
    await app.page.mouse.down();
    await app.page.mouse.move(
      bounds!.x + bounds!.width / 2 + 190,
      bounds!.y + 40,
    );
    await app.page.mouse.up();
    await expect.poll(width).toBe(400);
    await separator().press("ArrowRight");
    await expect.poll(width).toBe(416);
    const preferred = async () =>
      (
        (await app.workspace(workspace)) as unknown as {
          settings: { filesWidth: number };
        }
      ).settings.filesWidth;
    await expect.poll(preferred).toBe(416);
    await app.stop();
    await app.start();
    await expect.poll(width).toBe(416);
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(760, 800),
    );
    await expect.poll(width).toBeLessThan(416);
    expect(await preferred()).toBe(416);
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setSize(1280, 800),
    );
    await expect.poll(width).toBe(416);
    await app.page.screenshot({
      path: info.outputPath("navigation-width-restored.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("Pressed Stop, tab close and menu triggers survive streamed and background state updates", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const server = createServer((_request, response) => {
    response.setHeader("Content-Type", "text/html");
    response.end(
      "<!doctype html><title>Initial page</title><h1>Invented browser page</h1>",
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture server unavailable");
  const url = `http://127.0.0.1:${address.port}/`;
  try {
    await app.startManagedCodex({ streamDelayMs: 1200 });
    const workspace = await app.create("Continuous controls");
    const chat = await app.newChat(workspace, "codex");
    await app.send(chat.id, "[hold] Update while pressing Stop");
    const stop = app.page.getByRole("button", { name: "Stop", exact: true });
    await stop.hover();
    const pressed = await stop.elementHandle();
    const commandObserved = async () =>
      (
        await app.cli<ConversationState>(
          "conversation",
          "inspect",
          "--id",
          chat.id,
        )
      ).tools.some(
        ({ details }) =>
          (details as { command?: string } | null)?.command ===
          "echo invented-tool",
      );
    expect(await commandObserved()).toBe(false);
    await app.page.mouse.down();
    await expect.poll(commandObserved).toBe(true);
    expect(await pressed!.evaluate((node) => node.isConnected)).toBe(true);
    await app.page.screenshot({
      path: info.outputPath("stop-held-through-stream.png"),
    });
    await app.page.mouse.up();
    await expect(
      app.page.getByText("Turn interrupted.", { exact: true }),
    ).toBeVisible();
    const file = await app.cli<{ paneId: string }>(
      "file",
      "open",
      "--workspace",
      workspace,
      "--path",
      app.file,
    );
    const close = app.page.getByRole("button", {
      name: "Close spec.md",
      exact: true,
    });
    await close.hover();
    const closeNode = await close.elementHandle();
    await app.page.mouse.down();
    await app.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Background rename one",
    );
    await expect(
      app.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText("Background rename one");
    expect(await closeNode!.evaluate((node) => node.isConnected)).toBe(true);
    await app.page.mouse.up();
    await expect(app.pane(file.paneId)).toHaveCount(0);
    const browser = await app.cli<{ paneId: string }>(
      "browser",
      "open",
      "--workspace",
      workspace,
      "--url",
      url,
    );
    const browserClose = app.page.getByRole("button", {
      name: "Close Initial page",
      exact: true,
    });
    await browserClose.hover();
    const browserCloseNode = await browserClose.elementHandle();
    await app.page.mouse.down();
    const page = app
      .app!.context()
      .pages()
      .find((candidate) => candidate.url() === url)!;
    await page.evaluate(() => {
      document.title = "Loaded page";
    });
    await expect(
      app.page.getByRole("button", { name: "Close Loaded page", exact: true }),
    ).toBeVisible();
    expect(await browserCloseNode!.evaluate((node) => node.isConnected)).toBe(
      true,
    );
    await app.page.mouse.up();
    await expect(app.pane(browser.paneId)).toHaveCount(0);
    const add = app.page
      .getByRole("button", { name: "Choose new tab type", exact: true })
      .first();
    await add.hover();
    const addNode = await add.elementHandle();
    await app.page.mouse.down();
    await app.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Background rename two",
    );
    await expect(
      app.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText("Background rename two");
    expect(await addNode!.evaluate((node) => node.isConnected)).toBe(true);
    await app.page.mouse.up();
    await expect(
      app.page.getByRole("dialog", {
        name: "Actions",
        exact: true,
      }),
    ).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(
      app.page.getByRole("dialog", { name: "Actions", exact: true }),
    ).toHaveCount(0);
    const secondary = await app.cli<{ id: string }>(
      "workspace",
      "create",
      "--name",
      "Second task",
    );
    await app.overview();
    const target = app.row("Second task");
    await target.hover();
    const targetNode = await target.elementHandle();
    await app.page.mouse.down();
    await app.cli(
      "conversation",
      "report-status",
      "--id",
      chat.id,
      "--status",
      "waiting",
      "--context",
      "Invented background question",
    );
    await expect(
      app.row("Background rename two").locator(".."),
    ).toHaveAttribute("data-status", "waiting");
    expect(await targetNode!.evaluate((node) => node.isConnected)).toBe(true);
    await app.page.mouse.up();
    await expect
      .poll(async () => (await app.state()).activeWorkspaceId)
      .toBe(secondary.id);
  } finally {
    await app.cleanup();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Keyboard model choice retains focus and the next prompt uses the selected native model", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const chosenModelPrompt = "[messenger-media-fixture] Check the chosen model";
  try {
    await app.startManagedCodex({
      options: true,
      multipleModels: true,
      reasoningOptions: true,
      messengerMedia: {
        [chosenModelPrompt]: {
          text: "DONE Check the chosen model",
          final: true,
        },
      },
    });
    const workspace = await app.create("Choose model");
    const chat = await app.newChat(workspace, "codex");
    const model = app.page.getByRole("button", {
      name: "Model",
      exact: true,
    });
    await expect(model).toBeEnabled();
    await app.page.screenshot({
      path: info.outputPath("model-reasoning-closed-controls.png"),
    });
    await app.cli("settings", "update", "--values", '{"ui.fontSize":13}');
    await expect(app.page.locator("html")).toHaveCSS("--ui-font-size", "13px");
    await expect(
      app.page.getByRole("button", { name: "Reasoning effort", exact: true }),
    ).toBeEnabled();
    await app.page.screenshot({
      path: info.outputPath("model-reasoning-13.png"),
    });
    await model.focus();
    await model.press("Enter");
    const menu = app.page.getByRole("dialog", { name: "Actions" });
    await expect(
      menu.getByRole("button", { name: "Fixture model", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    const box = await menu.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(
      await app.page.evaluate(() => innerHeight),
    );
    await app.page.screenshot({
      path: info.outputPath("model-menu-above-composer.png"),
    });
    await app.page.keyboard.press("ArrowDown");
    await app.page.keyboard.press("Enter");
    await expect(model).toHaveText("Alternate fixture");
    await expect(model).toBeEnabled();
    await expect(model).toBeFocused();
    const composer = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill(chosenModelPrompt);
    await composer.press(`${modifier}+Enter`);
    await expect(
      app.page.getByText("DONE Check the chosen model", { exact: true }),
    ).toBeVisible();
    expect((await app.prompts()).at(-1)?.message?.params?.model).toBe(
      "fixture-alternate",
    );
    await expect
      .poll(async () => (await app.inspect(chat.id)).status)
      .toBe("ready");
    await app.page.screenshot({
      path: info.outputPath("model-reasoning-after-send-13.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("New chat aliases recover from zero workspaces without restoring archived sessions or starting inference", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const archivePrompt =
    "[messenger-media-fixture] Keep this invented history in its archived workspace.";
  try {
    await app.startManagedCodex({
      messengerMedia: {
        [archivePrompt]: {
          text: "DONE Keep this invented history in its archived workspace.",
          final: true,
        },
      },
    });
    let composer = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill(archivePrompt);
    await composer.press(`${modifier}+Enter`);
    await expect(
      app.page.getByText(
        "DONE Keep this invented history in its archived workspace.",
        { exact: true },
      ),
    ).toBeVisible();
    const initial = await app.cli<AppState>("state");
    const original = initial.workspaces[0];
    const conversation = initial.conversations[0];
    await expect
      .poll(async () => (await app.inspect(conversation.id)).status)
      .toBe("ready");
    const promptCount = (await app.prompts()).length;
    const sessionRequests = async () =>
      (await app.records()).filter((record) =>
        ["thread/start", "thread/resume"].includes(
          record.message?.method ?? "",
        ),
      );
    const starts = await sessionRequests();
    await composer.fill("Unsent draft remains with the archived chat.");
    await app.overview();
    await app.row(original.name).first().click({ button: "right" });
    await app.page
      .getByRole("button", { name: "Close workspace", exact: true })
      .click();
    await expect
      .poll(async () => (await app.state()).workspaces.length)
      .toBe(0);
    await app.page.keyboard.press("Escape");
    await app.stop();
    await app.start();
    composer = app.page.getByRole("textbox", { name: "Message", exact: true });
    expect((await app.state()).workspaces).toHaveLength(0);
    for (const alias of ["chat", "session", "conversation"]) {
      await app.page.keyboard.press(`${modifier}+Shift+P`);
      const palette = app.page.getByRole("dialog", { name: "Command palette" });
      await palette.getByRole("textbox").fill(alias);
      await expect(
        palette.getByRole("button", { name: "New chat", exact: true }),
      ).toBeVisible();
      if (alias === "conversation")
        await palette
          .getByRole("button", { name: "New chat", exact: true })
          .click();
      else await app.page.keyboard.press("Escape");
    }
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue("");
    const fresh = await app.cli<AppState>("state");
    expect(fresh.workspaces).toHaveLength(1);
    expect(fresh.workspaces[0].id).not.toBe(original.id);
    expect(fresh.conversations).toHaveLength(0);
    expect(
      fresh.closedWorkspaces?.find((w) => w.workspace.id === original.id)
        ?.conversations[0].nativeId,
    ).toBe(conversation.nativeId);
    expect(await app.prompts()).toHaveLength(promptCount);
    await app.command("New chat");
    expect((await app.state()).workspaces[0].panes).toHaveLength(1);
    expect(await sessionRequests()).toEqual(starts);
    await app.page.screenshot({
      path: info.outputPath("new-chat-after-last-workspace-closed.png"),
    });
    await app.cli("workspace", "reopen", "--id", original.id);
    await expect(
      app.page.getByText(
        "DONE Keep this invented history in its archived workspace.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(composer).toHaveValue(
      "Unsent draft remains with the archived chat.",
    );
    expect(await app.prompts()).toHaveLength(promptCount);
  } finally {
    await app.cleanup();
  }
});

test("Session selection stays local and keyboard editor focus has no enclosing bright outline", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  const selectionPrompt =
    "[messenger-media-fixture] Inspect the invented specification.";
  const source = path.join(app.folders[0], "report-export.ts");
  await writeFile(
    source,
    `export interface ReportRow {
  title: string;
  amount: number;
}

export function exportReport(rows: ReportRow[]): string {
  const header = "Title,Amount";
  const lines = rows.map((row) => {
    const title = row.title.replaceAll('"', '""');
    return '\"' + title + '\",' + row.amount;
  });
  return [header, ...lines].join("\\n");
}
`,
  );
  try {
    await app.startManagedCodex({
      messengerMedia: {
        [selectionPrompt]: {
          text:
            "I inspected the report export. The existing permissions check can be reused, and quoted CSV values need coverage. I will keep the change small and preserve the current filters.\n\n" +
            "DONE Inspect the invented specification.",
          final: true,
        },
      },
    });
    const composer = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill(selectionPrompt);
    await composer.press(`${modifier}+Enter`);
    await expect(
      app.page.getByText("DONE Inspect the invented specification.", {
        exact: true,
      }),
    ).toBeVisible();
    const state = await app.state();
    const workspace = state.workspaces[0];
    const overview = await app.overview();
    await expect(
      overview.locator('.overview-item[aria-selected="true"]'),
    ).toHaveCount(1);
    await expect(app.row(workspace.name).first()).toHaveAttribute(
      "aria-selected",
      "false",
    );
    await app.page.screenshot({
      path: info.outputPath("selected-chat-not-parent.png"),
    });
    await app.page.keyboard.press("Escape");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace.id,
      "--path",
      app.folders[0],
    );
    await app.cli(
      "file",
      "open",
      "--workspace",
      workspace.id,
      "--path",
      source,
    );
    await app.page
      .getByRole("button", { name: "Toggle files", exact: true })
      .click();
    const editor = app.page.getByRole("textbox", {
      name: "File contents",
      exact: true,
    });
    await editor.focus();
    await editor.press("ArrowRight");
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    await expect(
      app.page.getByRole("dialog", { name: "Command palette" }),
    ).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(editor).toBeFocused();
    const outline = await editor.evaluate((node) => ({
      width: getComputedStyle(node).outlineWidth,
      style: getComputedStyle(node).outlineStyle,
    }));
    expect(outline.width === "0px" || outline.style === "none").toBe(true);
    await editor.press("End");
    await editor.press("!");
    await expect(editor).toBeFocused();
    await app.page.screenshot({
      path: info.outputPath("keyboard-editor-focus.png"),
    });
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    await app.page.screenshot({
      path: info.outputPath("populated-code-chat-palette.png"),
    });
    await app.page.keyboard.press("Escape");
  } finally {
    await app.cleanup();
  }
});

test("Model menu preserves caret, fits above the composer and rolls back a rejected native choice", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  await app.configure({
    kimi: {
      options: true,
      multipleModels: true,
      optionDelayMs: 800,
      optionError: true,
    },
  });
  try {
    await app.start();
    const workspace = await app.create("Native model choice");
    const chat = await app.newChat(workspace, "kimi");
    const model = app.page.getByRole("button", { name: "Model", exact: true });
    const composer = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill("Keep this draft and caret.");
    await composer.press("Home");
    await composer.press("ArrowRight");
    await tabTo(app.page, model);
    await app.page.keyboard.press("Enter");
    const menu = app.page.getByRole("dialog", { name: "Actions" });
    await expect(
      menu.getByRole("button", { name: "Fixture model", exact: true }),
    ).toHaveAttribute("aria-pressed", "true");
    await app.page.keyboard.press("Escape");
    await expect(model).toBeFocused();
    await tabTo(app.page, composer);
    expect(
      await composer.evaluate((n: HTMLTextAreaElement) => n.selectionStart),
    ).toBe(1);
    await tabTo(app.page, model);
    await app.page.keyboard.press("Enter");
    await app.page.keyboard.press("ArrowDown");
    await app.page.keyboard.press("Enter");
    await expect(model).toHaveAttribute("aria-busy", "true");
    await expect(model).toHaveText("Alternate fixture");
    await model.click();
    await expect(menu).toHaveCount(0);
    await expect(app.page.locator(".chat-body > .action-error")).toContainText(
      "Native option state unavailable",
    );
    await expect(model).toHaveAttribute("aria-busy", "false");
    await expect(model).toHaveText("Fixture model");
    expect(
      (await app.records()).filter(
        (r) => r.message?.method === "session/set_config_option",
      ),
    ).toHaveLength(1);
    await expect(composer).toHaveValue("Keep this draft and caret.");
    expect(
      await composer.evaluate((n: HTMLTextAreaElement) => n.selectionStart),
    ).toBe(1);
    expect(await app.prompts()).toHaveLength(0);
    await app.page.screenshot({
      path: info.outputPath("model-selection-error-rollback.png"),
    });
    await app.page.locator(".composer-actions").click({ button: "right" });
    await app.page
      .getByRole("dialog", { name: "Actions" })
      .getByRole("button", { name: "Session info...", exact: true })
      .click();
    const details = app.page.getByRole("dialog", { name: "Session status" });
    await expect(details).toContainText("Working directory");
    await expect(details).toContainText(app.folders[0]);
    await app.page.screenshot({
      path: info.outputPath("session-details-working-directory.png"),
    });
    expect((await app.inspect(chat.id)).status).toBe("ready");
  } finally {
    await app.cleanup();
  }
});

test("Shared dialog controls retain consistent geometry and fit enlarged text", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    await app.create("Control geometry");
    await app.page.keyboard.press(`${modifier}+,`);
    const settings = app.page.getByRole("dialog", {
      name: "Settings",
      exact: true,
    });
    const buttons = settings.locator(".ui-dialog-actions button");
    const heights = await buttons.evaluateAll((nodes) =>
      nodes.map((node) => node.getBoundingClientRect().height),
    );
    expect(new Set(heights).size).toBe(1);
    expect(heights[0]).toBe(28);
    const checkFooterAlignment = async () => {
      const centers = await buttons.evaluateAll((items) =>
        items.map((button) => {
          const range = document.createRange();
          range.selectNodeContents(button);
          const text = range.getBoundingClientRect();
          return (text.top + text.bottom) / 2;
        }),
      );
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
    };
    await checkFooterAlignment();
    await app.page.screenshot({
      path: info.outputPath("shared-settings-normal.png"),
    });
    await app.cli("settings", "update", "--values", '{"ui.fontSize":13}');
    await expect(app.page.locator("html")).toHaveCSS("--ui-font-size", "13px");
    await checkFooterAlignment();
    await app.page.screenshot({
      path: info.outputPath("shared-settings-13.png"),
    });
    const input = settings.getByRole("spinbutton", {
      name: "Interface text size",
      exact: true,
    });
    await input.fill("20");
    await input.press("Tab");
    const overflow = await settings.evaluate((dialog) =>
      [...dialog.querySelectorAll("button,input,select")].some((node) => {
        if (!node.getClientRects().length) return false;
        const rect = node.getBoundingClientRect(),
          bounds = dialog.getBoundingClientRect();
        return rect.right > bounds.right || rect.left < bounds.left;
      }),
    );
    expect(overflow).toBe(false);
    const positions = await settings
      .locator(".setting-row .setting-control")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().left),
      );
    expect(new Set(positions).size).toBe(1);
    await app.page.screenshot({ path: info.outputPath("shared-settings.png") });
    await settings
      .getByRole("button", { name: "Reset defaults", exact: true })
      .click();
    await expect(
      settings.getByRole("button", { name: "Reset defaults", exact: true }),
    ).toBeEnabled();
    await settings
      .getByRole("searchbox", { name: "Search settings", exact: true })
      .fill("browser");
    const browser = settings;
    await expect(
      browser.getByRole("combobox", { name: "Search engine", exact: true }),
    ).toBeVisible();
    await expect(
      browser.getByRole("button", { name: "Close", exact: true }),
    ).toHaveCSS("min-height", "28px");
    await app.page.screenshot({
      path: info.outputPath("shared-browser-settings.png"),
    });
  } finally {
    await app.cleanup();
  }
});

test("Commands ranks tokens and recent activations without losing the cancelled draft", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    await app.cli(
      "settings",
      "update",
      "--values",
      JSON.stringify({ "ui.fontFamily": "monospace", "ui.fontSize": 16 }),
    );
    const composer = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill("Keep this invented draft and caret");
    await composer.evaluate((input: HTMLTextAreaElement) =>
      input.setSelectionRange(2, 9),
    );
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    let dialog = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    let query = dialog.getByRole("textbox", { name: "Filter commands" });
    await query.fill("files tog");
    await expect(
      dialog.getByRole("button", { name: "Toggle files", exact: true }),
    ).toHaveAttribute("aria-current", "true");
    await query.press("Escape");
    await expect(composer).toBeFocused();
    expect(
      await composer.evaluate((input: HTMLTextAreaElement) => [
        input.selectionStart,
        input.selectionEnd,
      ]),
    ).toEqual([2, 9]);
    expect(
      await app.page.evaluate(() =>
        localStorage.getItem("cod.ui.recent-commands"),
      ),
    ).toBeNull();
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    await app.page.mouse.click(8, 600);
    await expect(
      app.page.getByRole("dialog", { name: "Command palette", exact: true }),
    ).toHaveCount(0);
    await expect(composer).toBeFocused();
    expect(
      await composer.evaluate((input: HTMLTextAreaElement) => [
        input.selectionStart,
        input.selectionEnd,
      ]),
    ).toEqual([2, 9]);
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    dialog = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    query = dialog.getByRole("textbox", { name: "Filter commands" });
    await query.fill("files tog");
    await query.press("Enter");
    await expect(dialog).toHaveCount(0);
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    dialog = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    await expect(
      dialog.locator("button.command-row").first(),
    ).toHaveAccessibleName("Toggle files");
    await expect(dialog.locator(".command-history:not([hidden])")).toHaveCount(
      1,
    );
    await app.page.screenshot({
      path: info.outputPath("commands-recent-normal.png"),
    });
    await dialog.getByRole("textbox").fill("zzzz invented no match");
    await expect(dialog.locator(".picker-empty")).toBeVisible();
    await dialog.getByRole("textbox").press("Enter");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("textbox").press("Escape");
    await app.stop();
    await app.start();
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    dialog = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    await expect(
      dialog.locator("button.command-row").first(),
    ).toHaveAccessibleName("Toggle files");
    await dialog.getByRole("textbox").press("Escape");
    await app.page.evaluate(() =>
      localStorage.setItem(
        "cod.ui.recent-commands",
        JSON.stringify([
          "removed-command",
          null,
          "navigation.toggleFiles",
          "navigation.toggleFiles",
        ]),
      ),
    );
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    dialog = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    await expect(dialog.locator(".command-history:not([hidden])")).toHaveCount(
      1,
    );
    await dialog.getByRole("textbox").fill("keyb short");
    await expect(
      dialog.getByRole("button", { name: "Keyboard shortcuts", exact: true }),
    ).toBeVisible();
  } finally {
    await app.cleanup();
  }
});

test("File shortcuts distinguish editor focus from file tree actions", async () => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    const workspace = await app.create("Invented shortcut scope");
    await app.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      app.folders[0],
    );
    const search = app.page.getByRole("dialog", {
      name: "Open file",
      exact: true,
    });
    await app.command("Open file");
    await expect(search.locator(".picker-footer kbd")).toHaveText([
      "↑ ↓",
      "Enter",
      "Esc",
    ]);
    const pickerInput = search.getByRole("textbox", {
      name: "Open file",
      exact: true,
    });
    await pickerInput.fill("spec.md");
    await expect(
      search.getByRole("button", { name: "spec.md", exact: true }),
    ).toHaveAttribute("aria-current", "true");
    await pickerInput.press("Enter");
    const editor = app.page.getByRole("textbox", {
      name: "File contents",
      exact: true,
    });
    await expect(editor).toBeFocused();
    const key = process.platform === "darwin" ? "⌘S" : "Ctrl+S";
    const commands = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    const filter = commands.getByRole("textbox", {
      name: "Filter commands",
      exact: true,
    });
    const save = commands.getByRole("button", {
      name: "Save file",
      exact: true,
    });
    await editor.press(`${modifier}+Shift+P`);
    await filter.fill("Save file");
    await expect(save.locator("kbd")).toHaveText(key);
    await filter.press("Escape");
    await expect(editor).toBeFocused();
    const files = app.page.locator("#project-panel");
    if (!(await files.isVisible()))
      await app.page
        .getByRole("button", { name: "Toggle files", exact: true })
        .click();
    const root = files.getByRole("treeitem", {
      name: "alpha repo",
      exact: true,
    });
    await root.focus();
    await root.press("ArrowRight");
    const file = files.getByRole("treeitem", { name: "spec.md", exact: true });
    await file.focus();
    await file.press("Shift+F10");
    const menu = app.page.getByRole("dialog", { name: "Actions", exact: true });
    await expect(
      menu.getByRole("button", { name: "Open", exact: true }).locator("kbd"),
    ).toHaveText("Enter");
    await app.page.keyboard.press("Escape");
    await expect(file).toBeFocused();
    await file.press(`${modifier}+Shift+P`);
    await filter.fill("Save file");
    await expect(save.locator("kbd")).toHaveText("");
    await filter.press("Escape");
    await expect(file).toBeFocused();
    await file.press("Enter");
    await expect(editor).toBeFocused();
  } finally {
    await app.cleanup();
  }
});

test("Shared picker roles, shortcut columns and menu geometry survive narrow enlarged text", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    await app.cli(
      "settings",
      "update",
      "--values",
      JSON.stringify({ "ui.fontFamily": "monospace", "ui.fontSize": 16 }),
    );
    const composer = app.page.getByRole("textbox", {
      name: "Message",
      exact: true,
    });
    await composer.fill("Invented unchanged menu draft");
    await composer.focus();
    await app.page.keyboard.press(`${modifier}+Shift+P`);
    const dialog = app.page.getByRole("dialog", {
      name: "Command palette",
      exact: true,
    });
    const query = dialog.getByRole("textbox", { name: "Filter commands" });
    const colors = await dialog.evaluate((node) => ({
      color: getComputedStyle(node).color,
      backdrop: getComputedStyle(node, "::backdrop").backgroundColor,
      placeholder: getComputedStyle(
        node.querySelector("input")!,
        "::placeholder",
      ).color,
    }));
    expect(colors.color).toBe("rgb(220, 224, 229)");
    expect(colors.placeholder).toBe("rgb(135, 138, 152)");
    expect(colors.backdrop).toBe("rgba(0, 0, 0, 0)");
    await query.fill("Save file");
    const save = dialog.getByRole("button", { name: "Save file", exact: true });
    await expect(save).toBeDisabled();
    await expect(save.locator("kbd")).toHaveText("");
    await expect(dialog.locator(".picker-footer kbd")).toHaveText([
      "↑ ↓",
      "Enter",
      "Esc",
    ]);
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(800, 700),
    );
    await app.cli(
      "settings",
      "update",
      "--values",
      JSON.stringify({ "ui.fontSize": 20 }),
    );
    const layout = await save.evaluate((node) => {
      const label = node
        .querySelector(".command-name")!
        .getBoundingClientRect();
      const hint = node.querySelector("kbd")!.getBoundingClientRect();
      const reason = node
        .querySelector(".command-disabled-reason")!
        .getBoundingClientRect();
      return {
        labelBottom: label.bottom,
        labelTop: label.top,
        hintTop: hint.top,
        reasonTop: reason.top,
        overflow: node.scrollWidth > node.clientWidth,
      };
    });
    expect(layout.reasonTop).toBeGreaterThanOrEqual(layout.labelBottom - 1);
    expect(Math.abs(layout.hintTop - layout.labelTop)).toBeLessThan(4);
    expect(layout.overflow).toBe(false);
    await app.page.screenshot({
      path: info.outputPath("commands-disabled-narrow.png"),
    });
    await query.fill("");
    await app.page.screenshot({
      path: info.outputPath("commands-enlarged.png"),
    });
    await query.press("Escape");
    await expect(composer).toBeFocused();
    await app.page.getByRole("tab").first().click({ button: "right" });
    const menu = app.page.locator("dialog.context-menu");
    await expect(menu).toBeVisible();
    const close = menu.getByRole("button", { name: "Close tab", exact: true });
    await expect(close.locator("kbd")).toHaveText(
      process.platform === "darwin" ? /⌘.*W/ : /Ctrl.*W/,
    );
    expect((await menu.boundingBox())!.width).toBeGreaterThanOrEqual(220);
    await menu.screenshot({ path: info.outputPath("tab-menu-shortcuts.png") });
    const keymap = path.join(app.data, "keymap.json");
    await close.focus();
    await writeFile(
      keymap,
      JSON.stringify({
        "tab.close": ["Alt+X"],
        "tab.togglePin": ["Alt+Y"],
        "tab.closeOthers": ["Alt+Z"],
      }),
    );
    const alt = process.platform === "darwin" ? "⌥" : "Alt+";
    await expect(close.locator("kbd")).toHaveText(alt + "X");
    const pin = menu.getByRole("button", { name: "Pin tab", exact: true });
    await expect(pin.locator("kbd")).toHaveText(alt + "Y");
    const columns = await menu
      .locator("button:not(:disabled) kbd")
      .evaluateAll((keys) =>
        keys
          .filter((key) => key.textContent)
          .map((key) => key.getBoundingClientRect().right),
      );
    expect(columns).toHaveLength(2);
    expect(Math.max(...columns) - Math.min(...columns)).toBeLessThan(1);
    const others = menu.getByRole("button", {
      name: "Close other tabs",
      exact: true,
    });
    await expect(others).toBeDisabled();
    await expect(others.locator("kbd")).toHaveText("");
    await expect(close).toBeFocused();
    await writeFile(keymap, JSON.stringify({ "tab.close": null }));
    await expect(close.locator("kbd")).toHaveText("");
    await expect(close).toBeFocused();
    await writeFile(keymap, "{}");
    await expect(close.locator("kbd")).toHaveText(
      process.platform === "darwin" ? "⌘W" : "Ctrl+W",
    );
    await pin.click();
    const tab = app.page.getByRole("tab").first();
    await expect(tab).toHaveAttribute("data-pinned", "true");
    await tab.click({ button: "right" });
    await expect(
      menu
        .getByRole("button", { name: "Close tab", exact: true })
        .locator("kbd"),
    ).toHaveCount(0);
    await app.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    const plus = app.page
      .getByRole("button", { name: "Choose new tab type", exact: true })
      .first();
    await plus.click();
    await expect(plus).toHaveAttribute("aria-expanded", "true");
    expect(
      await plus.evaluate((node) => getComputedStyle(node).backgroundColor),
    ).toBe("rgb(69, 74, 86)");
    const chooser = app.page.locator("dialog.context-menu");
    expect((await chooser.boundingBox())!.width).toBeGreaterThanOrEqual(220);
    await chooser.screenshot({ path: info.outputPath("new-tab-menu.png") });
    await app.page.keyboard.press("Escape");
    await expect(plus).not.toHaveAttribute("aria-expanded", "true");
    await expect(plus).toBeFocused();
    // Replacing the same trigger before the native close event must not leave
    // an old popup's expanded state attached to the replacement.
    await plus.evaluate((button) => {
      (button as HTMLButtonElement).click();
      (button as HTMLButtonElement).click();
    });
    await expect(app.page.locator("dialog.context-menu")).toHaveCount(1);
    await expect(plus).toHaveAttribute("aria-expanded", "true");
    await app.page.keyboard.press("Escape");
    await expect(plus).not.toHaveAttribute("aria-expanded", "true");
    await expect(plus).not.toHaveAttribute("aria-controls");
    await expect(composer).toHaveValue("Invented unchanged menu draft");
  } finally {
    await app.cleanup();
  }
});

test("Install and restart uses its own update action and keeps an explicit installer fallback", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.start();
    await app.app!.evaluate(({ BrowserWindow, ipcMain }) => {
      const window = BrowserWindow.getAllWindows()[0];
      let activation = 0;
      const publish = (status: string, restarts = true) =>
        window.webContents.send("cod:release-update", {
          version: "0.1.1",
          status,
          restarts,
        });
      ipcMain.removeHandler("cod:release-update-open");
      ipcMain.handle("cod:release-update-open", async () => {
        activation++;
        if (activation === 1) {
          // The user canceled the ordinary quit confirmation.
          publish("ready");
        } else if (activation === 2) {
          publish("ready", false);
        }
      });
      publish("available");
    });
    const install = app.page.locator("#pane-visibility").getByRole("button", {
      name: "Install and restart Cod 0.1.1",
      exact: true,
    });
    await expect(install).toHaveText("Install 0.1.1 & restart");
    await app.app!.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].setContentSize(760, 650),
    );
    await install.focus();
    expect(
      await install
        .locator(".ui-button-label")
        .evaluate((label) => label.scrollWidth <= label.clientWidth),
    ).toBe(true);
    await app.page.screenshot({
      path: info.outputPath("release-install-and-restart.png"),
    });
    await install.press("Enter");
    await expect(install).toBeFocused();
    await expect(app.page.locator("#status")).not.toHaveText(
      "Quit Cod before replacing it.",
    );
    await install.press("Enter");
    const fallback = app.page.getByRole("button", {
      name: "Open installer for Cod 0.1.1",
      exact: true,
    });
    await expect(fallback).toBeFocused();
    const status = app.page.locator("#status");
    await expect(status).toHaveText("Quit Cod before replacing it.");
    await expect(
      app.page.getByRole("button", { name: "Overview" }),
    ).toBeVisible();
    await expect(fallback).toHaveAttribute(
      "title",
      "Open installer for Cod 0.1.1\nQuit Cod before replacing it.",
    );
    expect(
      await status.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    await app.page.screenshot({
      path: info.outputPath("release-install-fallback.png"),
    });
    await fallback.press("Enter");
    await expect(status).toHaveText("Quit Cod before replacing it.");
  } finally {
    await app.cleanup();
  }
});

test("Agent workflow reviews the owner selection, keeps hooks and restores Cod messaging", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    const profile = path.join(await realpath(app.temporary), "codex-home");
    await mkdir(profile);
    app.environment.CODEX_HOME = profile;
    const hooks = path.join(profile, "hooks.json");
    const personal = {
      hooks: [{ type: "command", command: "invented-private-hook" }],
    };
    await writeFile(hooks, JSON.stringify({ hooks: { Stop: [personal] } }));
    await app.start();
    await app.installManagedCodex(profile);
    const before = await readFile(hooks, "utf8");
    const marker = path.join(profile, "cod-integration", "codex-native");
    const dialog = () =>
      app.page.getByRole("dialog", {
        name: "Agent integration",
        exact: true,
      });
    const button = (name: string) =>
      dialog().getByRole("button", { name, exact: true });
    const workflow = () =>
      dialog().getByRole("combobox", {
        name: "Workflow",
        exact: true,
      });
    await app.page.setViewportSize({ width: 390, height: 540 });
    await app.command("Manage agent integration...");
    await expect(workflow()).toHaveValue("bundled");
    await expect(
      dialog().getByRole("textbox", { name: "Agent profile directory" }),
    ).not.toBeEditable();
    await workflow().selectOption("native");
    await button("Preview changes").click();
    await expect(button("Use provider only")).toBeFocused();
    await expect(dialog()).not.toContainText("invented-private-hook");
    await dialog().getByText("Remove old Cod entries", { exact: true }).click();
    await expect(dialog().locator("pre")).toContainText("messenger-stop-v1");
    await expect(button("Use provider only")).toBeInViewport();
    await app.page.screenshot({
      path: info.outputPath("provider-only-narrow.png"),
    });
    await workflow().selectOption("bundled");
    await expect(button("Use provider only")).toHaveCount(0);
    await expect(dialog().locator("pre")).toHaveCount(0);
    await workflow().selectOption("native");
    await button("Preview changes").click();
    await app.page.keyboard.press("Escape");
    await expect(dialog()).toHaveCount(0);
    expect(await readFile(hooks, "utf8")).toBe(before);
    await expect(lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await app.command("Manage agent integration...");
    await workflow().selectOption("native");
    await button("Preview changes").press("Enter");
    await expect(button("Use provider only")).toBeFocused();
    await app.page.keyboard.press("Enter");
    await expect(button("Done")).toBeFocused();
    expect(await readFile(marker, "utf8")).toBe("native\n");
    expect(JSON.parse(await readFile(hooks, "utf8")).hooks.Stop).toEqual([
      personal,
    ]);
    await app.page.keyboard.press("Enter");
    await app.stop();
    await app.start();
    await app.command("Manage agent integration...");
    await expect(workflow()).toHaveValue("native");
    await expect(
      app.page.getByRole("button", { name: "Set up integration" }),
    ).toHaveCount(0);
    await workflow().selectOption("bundled");
    await button("Preview changes").click();
    await expect(dialog().getByText("Add Cod entries")).toBeVisible();
    await expect(button("Restore Cod workflow")).toBeInViewport();
    await app.page.screenshot({
      path: info.outputPath("restore-cod-workflow.png"),
    });
    await button("Restore Cod workflow").click();
    await expect(button("Done")).toBeFocused();
    await expect(lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
    expect(JSON.parse(await readFile(hooks, "utf8"))).toEqual(
      JSON.parse(before),
    );
  } finally {
    await app.cleanup();
  }
});
