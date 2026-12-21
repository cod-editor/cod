import { accentIcon } from "./helpers/accent-icon";
import { test, expect, type Locator } from "@playwright/test";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { createConnection } from "node:net";
import {
  mkdir,
  writeFile,
  realpath,
  readFile,
  symlink,
  unlink,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { ChatApp, interactiveProviders } from "./helpers/chat-fixture/harness";
import { tabTo, modifier } from "./helpers/workspace-app";
import type { AppState, ConversationState } from "../../src/types";
import { LocalProviderOwner } from "../../src/providers/local-owner-client";
import type { ReviewDeliveryStatus } from "../../src/reviews/delivery";
interface Opened {
  reviewId: string;
  roundId: string;
  snapshotId: string;
  paneId: string;
  version: number;
}
interface Submission {
  id: string;
  envelope: string;
  delivery: { status: ReviewDeliveryStatus };
}
interface Summary {
  id?: string;
  reviewId?: string;
  currentRoundId: string;
  version: number;
  rounds: Array<{
    id: string;
    status: string;
    commentCount: number;
    outdatedCount: number;
    submission?: Submission;
  }>;
}
let shell: ChatApp;
const children = new Set<ChildProcess>();
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  for (const provider of ["codex", "kimi"])
    shell.environment[`COD_${provider.toUpperCase()}_ARGS`] = JSON.stringify([
      path.join(shell.root, "tests/review-integration/provider-wrapper.mjs"),
      provider,
      shell.recording,
    ]);
  await writeFile(shell.file, "first line\nselected review line\nlast line\n");
  await shell.start();
});
test.afterEach(async () => {
  for (const child of children)
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
  children.clear();
  await shell?.cleanup();
});
const pane = (review: Opened) => shell.pane(review.paneId);
const source = (review: Opened) =>
  pane(review).getByRole("textbox", { name: "Review source", exact: true });
const inspect = (review: Opened) =>
  shell.cli<Summary>("review", "inspect", "--id", review.reviewId);
async function open(workspace: string, file = shell.file) {
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    path.dirname(file),
  );
  const existing = await shell.cli<{
    conversations: Array<{ id: string; workspaceId: string }>;
  }>("state");
  const origin =
    existing.conversations.find((chat) => chat.workspaceId === workspace)?.id ??
    (await shell.newChat(workspace, "codex")).id;
  return shell.cli<Opened>(
    "review",
    "open-document",
    "--workspace",
    workspace,
    "--path",
    file,
    "--conversation",
    origin,
  );
}
async function comment(
  review: Opened,
  body: string,
  target: Locator = source(review),
) {
  if (
    await target.evaluate((node) =>
      node.classList.contains("review-source-editor"),
    )
  ) {
    await tabTo(shell.page, target);
    await target.press(`${modifier}+Home`);
    await target.press("ArrowDown");
    await target.press("Home");
  } else {
    const index = await target.evaluate((node) =>
      [...node.parentElement!.querySelectorAll(".review-line")].indexOf(node),
    );
    await tabTo(
      shell.page,
      target.locator("..").locator('.review-line[tabindex="0"]'),
    );
    await shell.page.keyboard.press("Home");
    for (let step = 0; step < index; step++)
      await shell.page.keyboard.press("ArrowDown");
    await expect(target).toBeFocused();
  }
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(
    pane(review).getByRole("textbox", { name: "Comment", exact: true }),
  ).toBeFocused();
  await shell.page.keyboard.type(body);
  await tabTo(
    shell.page,
    pane(review).getByRole("button", { name: "Save comment", exact: true }),
  );
  await shell.page.keyboard.press("Enter");
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText(body);
  await expect(target).toBeFocused();
}
async function socketRequest(request: Record<string, unknown>) {
  return new Promise<{ ok: boolean; result?: unknown; error?: string }>(
    (resolve, reject) => {
      const socket = createConnection(shell.socket);
      let text = "";
      socket.setEncoding("utf8");
      socket.setTimeout(3000, () =>
        socket.destroy(new Error("Socket timeout")),
      );
      socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"));
      socket.on("data", (chunk) => {
        text += chunk;
        if (text.includes("\n")) {
          try {
            resolve(JSON.parse(text));
          } catch (error) {
            reject(error);
          } finally {
            socket.destroy();
          }
        }
      });
      socket.on("error", reject);
    },
  );
}
async function submit(
  review: Opened,
  conversationId: string,
  requestId = randomUUID(),
  roundId = review.roundId,
) {
  return shell.cli<Submission>(
    "review",
    "submit",
    "--id",
    review.reviewId,
    "--round",
    roundId,
    "--conversation",
    conversationId,
    "--request-id",
    requestId,
  );
}
const feedbackPrompts = async (id: string) =>
  (await shell.prompts()).filter((record) =>
    JSON.stringify(record.message?.params).includes(id),
  );
test("Detached review delivery leaves the live native turn open on desktop quit", async () => {
  await shell.startManagedCodex();
  const owner = new LocalProviderOwner(shell.data);
  try {
    await shell.cli(
      "settings",
      "update",
      "--values",
      '{"chat.detachedSessions":true}',
    );
    const workspace = await shell.create("Detached review fixture");
    const chat = await shell.newChat(workspace, "codex");
    const review = await open(workspace);
    await comment(review, "[hold] invented detached review");
    const submission = await submit(review, chat.id);
    await expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("working");
    await expect
      .poll(async () => (await feedbackPrompts(submission.id)).length)
      .toBe(1);
    const chatState = () =>
      shell.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const turn = (await chatState()).turns!.at(-1)!;
    await shell.quitWithChoice("Leave Running");
    await shell.start();

    const resumed = await chatState();
    expect(resumed.nativeId).toBe(chat.nativeId);
    expect(resumed.status).toBe("working");
    expect(resumed.turns!.at(-1)!.id).toBe(turn.id);
    expect(resumed.turns!.at(-1)!.finishedAt).toBeUndefined();
    expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
      "uncertain",
    );
    expect(await feedbackPrompts(submission.id)).toHaveLength(1);
    await shell.cli("conversation", "interrupt", "--id", chat.id);
    await expect
      .poll(async () => (await chatState()).turns!.at(-1)!.outcome)
      .toBe("cancelled");
  } finally {
    await owner.stop();
  }
});

function waitProcess(review: Opened, roundId: string, timeoutMs = 4000) {
  const child = spawn(
    process.execPath,
    [
      path.join(shell.root, "dist/cli.cjs"),
      "review",
      "wait",
      "--id",
      review.reviewId,
      "--round",
      roundId,
      "--timeout-ms",
      String(timeoutMs),
    ],
    {
      env: shell.environment,
      cwd: shell.root,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  children.add(child);
  let stdout = "",
    stderr = "";
  child.stdout!.on("data", (chunk) => (stdout += chunk));
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const result = new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      children.delete(child);
      resolve({ code, stdout, stderr });
    });
  });
  return { child, result };
}

test("Review AC1 keyboard drafts are private on every socket surface and survive real app restart", async () => {
  const workspace = await shell.create("Private review");
  const review = await open(workspace);
  const body = "PRIVATE_REVIEW_DRAFT";
  await comment(review, body);
  expect(JSON.stringify(await inspect(review))).not.toContain(body);
  expect(JSON.stringify(await shell.cli("state"))).not.toContain(body);
  expect(JSON.stringify(await shell.cli("capabilities"))).not.toContain(body);
  expect(await shell.prompts()).toHaveLength(0);
  for (const op of [
    "review.detail",
    "review.comment-add",
    "review.comment-edit",
    "review.comment-delete",
    "review.comment-reanchor",
  ]) {
    const reply = await socketRequest({
      op,
      id: review.reviewId,
      roundId: review.roundId,
      expectedVersion: (await inspect(review)).version,
      body: "unauthorized",
      range: { startLine: 1, endLine: 1 },
    });
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(reply)).not.toContain(body);
  }
  await writeFile(shell.file, "disk changed after snapshot\n");
  await shell.stop();
  await shell.start();
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText(body);
  await expect(
    pane(review).getByRole("region", { name: "Review content", exact: true }),
  ).toContainText("selected review line");
  expect((await inspect(review)).rounds[0].commentCount).toBe(1);
  expect(JSON.stringify(await inspect(review))).not.toContain(body);
});

test("Review comment Mod+Enter saves a private multiline draft even with a conflicting submit binding", async () => {
  await shell.stop();
  await writeFile(
    path.join(shell.data, "keymap.json"),
    JSON.stringify({ "chat.send": null, "review.submit": ["Mod+Enter"] }),
  );
  await shell.start();
  const keymap = await shell.page.evaluate(() => window.cod.getKeymap());
  expect(keymap.error).toBeUndefined();
  expect(keymap.overrides["review.submit"]).toEqual(["Mod+Enter"]);

  const review = await open(await shell.create("Invented keyboard review"));
  const editor = source(review);
  await editor.focus();
  await editor.press(`${modifier}+Alt+ArrowDown`);
  await expect(editor).toBeFocused();
  await expect(
    pane(review).getByRole("button", { name: "Next change" }),
  ).toHaveCount(0);
  await editor.press("ArrowDown");
  await editor.press(`${modifier}+Shift+M`);
  const host = pane(review);
  const input = host.getByRole("textbox", { name: "Comment", exact: true });
  await expect(input).toBeFocused();
  const save = host.getByRole("button", { name: "Save comment", exact: true });
  await expect(save).toHaveAttribute(
    "aria-keyshortcuts",
    process.platform === "darwin" ? "Meta+Enter" : "Control+Enter",
  );
  await input.fill("First point");
  await input.press("Enter");
  await input.pressSequentially("Second point");
  await input.press("Shift+Enter");
  await input.pressSequentially("Third point");
  await expect(input).toHaveValue("First point\nSecond point\nThird point");
  const chord = {
    key: "Enter",
    code: "Enter",
    ctrlKey: process.platform !== "darwin",
    metaKey: process.platform === "darwin",
  };
  await input.dispatchEvent("keydown", { ...chord, isComposing: true });
  await input.dispatchEvent("keydown", { ...chord, repeat: true });
  await expect(input).toBeFocused();
  expect((await inspect(review)).rounds[0].commentCount).toBe(0);

  await input.press(`${modifier}+Enter`);
  await expect(input).toBeHidden();
  await expect(host.getByLabel("Draft comment", { exact: true })).toContainText(
    /First point\s+Second point\s+Third point/,
  );
  await expect(editor).toBeFocused();
  expect((await inspect(review)).rounds[0]).toMatchObject({
    status: "draft",
    commentCount: 1,
  });
  expect((await inspect(review)).rounds[0].submission).toBeUndefined();
  expect(await shell.prompts()).toHaveLength(0);

  await editor.press(`${modifier}+Enter`);
  await expect
    .poll(async () => (await inspect(review)).rounds[0].submission?.id)
    .toBeTruthy();
});

test("Review AC2 separate real repositories retain old/new diff anchors and private comments", async ({}, testInfo) => {
  const workspace = await shell.create("Two repository reviews");
  const origin = await shell.newChat(workspace, "codex");
  const opened: Opened[] = [];
  for (const [index, folder] of shell.folders.entries()) {
    await shell.cli(
      "workspace",
      "add-folder",
      "--id",
      workspace,
      "--path",
      folder,
    );
    const file = path.join(folder, "same ü file.txt");
    await writeFile(file, `old repository ${index}\n`);
    const secondFile = path.join(folder, "other.txt");
    await writeFile(secondFile, "old second file\n");
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    };
    execFileSync("git", ["add", "--all"], { cwd: folder, env });
    execFileSync("git", ["commit", "-m", "review fixture"], {
      cwd: folder,
      env,
      stdio: "pipe",
    });
    await writeFile(file, `new repository ${index}\n`);
    await writeFile(secondFile, "new second file\n");
    const canonicalFile = await realpath(file);
    const review = await shell.cli<Opened>(
      "review",
      "open-diff",
      "--workspace",
      workspace,
      "--repo-root",
      folder,
      "--conversation",
      origin.id,
    );
    opened.push(review);
    const headings = pane(review).getByRole("heading", { level: 3 });
    const tree = shell.page.getByRole("tree", { name: "Review files" });
    await expect(headings).toHaveCount(1);
    await tree
      .getByRole("treeitem", { name: "other.txt", exact: true })
      .click();
    await expect(
      headings.filter({ hasText: "other.txt" }),
    ).toHaveAccessibleDescription(await realpath(secondFile));
    await tree
      .getByRole("treeitem", { name: "same ü file.txt", exact: true })
      .click();
    await expect(
      headings.filter({ hasText: "same ü file.txt" }),
    ).toHaveAccessibleDescription(canonicalFile);
    if (index === 0)
      await pane(review).screenshot({
        path: testInfo.outputPath("review-two-file-diff.png"),
      });
    await comment(
      review,
      `PRIVATE_REPO_${index}`,
      pane(review).getByRole("button", {
        name: `Old line 1 ${canonicalFile}`,
        exact: true,
      }),
    );
    await expect(
      pane(review).getByRole("button", {
        name: `New line 1 ${canonicalFile}`,
        exact: true,
      }),
    ).toBeVisible();
    if (index === 0) {
      await pane(review)
        .getByRole("button", {
          name: `New line 1 ${canonicalFile}`,
          exact: true,
        })
        .scrollIntoViewIfNeeded();
      await pane(review).screenshot({
        path: testInfo.outputPath("review-two-file-diff-comment.png"),
      });
    }
    expect(JSON.stringify(await inspect(review))).not.toContain(
      `PRIVATE_REPO_${index}`,
    );
  }
  expect(opened[0].reviewId).not.toBe(opened[1].reviewId);
  for (const [index, review] of opened.entries())
    expect((await inspect(review)).rounds[0].commentCount).toBe(1);
  await shell.stop();
  await shell.start();
  for (const [index, review] of opened.entries()) {
    await shell.cli("review", "show", "--id", review.reviewId);
    await expect(
      pane(review).getByLabel("Draft comment", { exact: true }),
    ).toContainText(`PRIVATE_REPO_${index}`);
  }
});

test("Review AC3 refreshed rounds preserve outdated private anchors and show each saved document revision", async () => {
  const workspace = await shell.create("Iterative specification");
  const review = await open(workspace);
  await comment(review, "Keep this original anchor");
  await writeFile(
    shell.file,
    "inserted revision line\nfirst line\nselected review line\nlast line\n",
  );
  await shell.cli(
    "review",
    "refresh",
    "--id",
    review.reviewId,
    "--expected-round",
    review.roundId,
  );
  const current = await inspect(review);
  expect(current.currentRoundId).not.toBe(review.roundId);
  expect(current.rounds).toHaveLength(2);
  expect(current.rounds[1].outdatedCount).toBe(1);
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText(/outdated/i);
  await expect(source(review)).toContainText("inserted revision line");
  await expect(
    pane(review).getByRole("button", {
      name: /Review actions|Compare|Changes since previous round|Refresh round/,
    }),
  ).toHaveCount(0);
  await pane(review)
    .getByRole("combobox", { name: "Round", exact: true })
    .selectOption(review.roundId);
  await expect(
    pane(review).getByRole("region", { name: "Review content", exact: true }),
  ).not.toContainText("inserted revision line");
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText("Keep this original anchor");
  expect(JSON.stringify(await inspect(review))).not.toContain(
    "Keep this original anchor",
  );
});

test("Submitted feedback in chat preserves quotes, order, and keyboard expansion", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Design notes");
  const chat = await shell.newChat(workspace, "codex");
  const file = path.join(shell.folders[0], "Plan.md");
  await writeFile(
    file,
    "Project notes\n  Keep <original> text.\nPending changes\nLimit 128\nLast line\n",
  );
  const review = await open(workspace, file);
  const editor = source(review);
  const bodies = [
    "Keep this heading and the **literal** example.",
    "Which changes are pending?",
    "Please describe the units.",
    "Add a link to the project plan.",
  ];
  for (const [index, body] of bodies.entries()) {
    await editor.press(modifier + "+Home");
    for (let i = 0; i < (index ? index + 1 : 0); i++)
      await editor.press("ArrowDown");
    await editor.press("Home");
    if (!index) await editor.press("Shift+ArrowDown");
    await editor.press("Shift+End");
    await editor.press(modifier + "+Shift+M");
    const field = pane(review).getByRole("textbox", {
      name: "Comment",
      exact: true,
    });
    await field.fill(body);
    await field.press(modifier + "+Enter");
    await expect(
      pane(review).getByLabel("Draft comment", { exact: true }),
    ).toHaveCount(index + 1);
    if (!index) {
      await writeFile(
        file,
        "Project notes\n  Changed wording.\nPending changes\nLimit 128\nLast line\n",
      );
      await shell.cli(
        "review",
        "refresh",
        "--id",
        review.reviewId,
        "--expected-round",
        review.roundId,
      );
      await expect(
        pane(review).getByLabel("Draft comment", { exact: true }),
      ).toContainText(/outdated/i);
    }
  }
  await pane(review)
    .getByRole("button", { name: "Send feedback", exact: true })
    .press("Enter");
  await expect
    .poll(
      async () =>
        (await inspect(review)).rounds.at(-1)?.submission?.delivery.status,
    )
    .toBe("acknowledged");
  const submission = (await inspect(review)).rounds.at(-1)!.submission!;
  expect(
    (await shell.inspect(chat.id)).messages.some(
      (m) => m.text === submission.envelope,
    ),
  ).toBe(true);
  await shell.cli("conversation", "show", "--id", chat.id);
  const packet = shell.pane(chat.paneId).locator("details.structured-message");
  const summary = packet.locator("summary");
  await expect(summary).toHaveText("Review feedback: Plan.md (4 comments)");
  await summary.press("Enter");
  const rows = packet.getByRole("listitem");
  await expect(rows).toContainText(bodies);
  await expect(rows.first()).toContainText("Plan.md:1–2 · Outdated");
  const excerpt = rows.first().locator("blockquote");
  expect(await excerpt.textContent()).toBe(
    "Project notes\n  Keep <original> text.",
  );
  await expect(packet).not.toContainText(submission.id);
  await shell.page.screenshot({ path: info.outputPath("feedback-wide.png") });
  await excerpt.evaluate((node) =>
    window.getSelection()!.selectAllChildren(node),
  );
  await shell.cli(
    "workspace",
    "rename",
    "--id",
    workspace,
    "--name",
    "Updated plan",
  );
  await expect(
    shell.page.getByText("Updated plan", { exact: true }).first(),
  ).toBeVisible();
  await expect(summary).toBeFocused();
  await expect(rows.first()).toBeVisible();
  expect(
    await shell.page.evaluate(() => window.getSelection()?.toString()),
  ).toContain("<original>");
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(760, 740),
  );
  await shell.page.screenshot({ path: info.outputPath("feedback-narrow.png") });
  await summary.press("Space");
  await expect(rows.first()).not.toBeVisible();
});

for (const provider of interactiveProviders)
  test(`Review AC4 ${provider} origin-bound submission publishes frozen feedback once with stable identity`, async ({}, info) => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create(`${provider} review destination`);
    const selected = await shell.newChat(workspace, provider);
    const decoy = await shell.newChat(workspace, provider);
    const review = await open(workspace);
    const body = `Feedback for ${provider}`;
    await comment(review, body);
    const destination = pane(review).getByRole("combobox", {
      name: "Destination conversation",
      exact: true,
    });
    await expect(destination).toHaveCount(0);
    await shell.page.screenshot({
      path: info.outputPath(`${provider}-private-origin-review.png`),
    });
    await pane(review)
      .getByRole("button", { name: "Send feedback", exact: true })
      .click();
    await expect
      .poll(
        async () =>
          (await inspect(review)).rounds[0].submission?.delivery.status,
      )
      .toBe("acknowledged");
    const submission = (await inspect(review)).rounds[0].submission!;
    await shell.page.screenshot({
      path: info.outputPath(`${provider}-submitted-origin-review.png`),
    });
    expect(submission.envelope).toContain(body);
    expect(submission.envelope).toContain("selected review line");
    expect(submission.envelope).toContain(review.reviewId);
    expect(submission.envelope).toContain(review.roundId);
    await expect(
      pane(review).getByRole("region", {
        name: "Submitted feedback",
        exact: true,
      }),
    ).toContainText(body);
    await expect(
      pane(review).getByLabel("Sent comment", { exact: true }),
    ).toContainText(body);
    await expect(
      pane(review).locator("details").filter({ hasText: "Feedback details" }),
    ).not.toHaveAttribute("open");
    expect(await feedbackPrompts(submission.id)).toHaveLength(1);
    expect((await shell.inspect(decoy.id)).messages).toHaveLength(0);
    const before = JSON.stringify(await inspect(review));
    await shell.cli(
      "review",
      "deliver",
      "--id",
      review.reviewId,
      "--round",
      review.roundId,
    );
    expect(await feedbackPrompts(submission.id)).toHaveLength(1);
    expect(JSON.stringify(await inspect(review))).toBe(before);
    const other = await shell.create("Unrelated destination");
    const foreign = await shell.newChat(other, provider);
    await writeFile(shell.file, "next review revision\n");
    await shell.cli("workspace", "focus", "--id", workspace);
    const refreshed = await shell.cli<Summary>(
      "review",
      "refresh",
      "--id",
      review.reviewId,
      "--expected-round",
      review.roundId,
    );
    expect(
      (
        await shell.raw(
          "review",
          "submit",
          "--id",
          review.reviewId,
          "--round",
          refreshed.currentRoundId,
          "--conversation",
          foreign.id,
          "--request-id",
          randomUUID(),
        )
      ).code,
    ).not.toBe(0);
    const requestId = randomUUID();
    const frozen = await submit(
      review,
      selected.id,
      requestId,
      refreshed.currentRoundId,
    );
    const repeated = await submit(
      review,
      selected.id,
      requestId,
      refreshed.currentRoundId,
    );
    expect(repeated.id).toBe(frozen.id);
    await expect
      .poll(async () => (await feedbackPrompts(frozen.id)).length)
      .toBe(1);
    expect(
      (
        await shell.raw(
          "review",
          "submit",
          "--id",
          review.reviewId,
          "--round",
          refreshed.currentRoundId,
          "--conversation",
          decoy.id,
          "--request-id",
          requestId,
        )
      ).code,
    ).not.toBe(0);
  });

test("A busy turn releases multiple Review submissions in order and once only", async () => {
  await shell.startManagedCodex({ finalDelayMs: 2300 });
  const workspace = await shell.create("Feedback order");
  const chat = await shell.newChat(workspace, "codex");
  const first = await open(workspace);
  const second = await open(workspace);
  await shell.send(chat.id, "Finish the current task");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  const a = await submit(first, chat.id);
  const b = await submit(second, chat.id);
  expect(await shell.prompts()).toHaveLength(1);
  await expect
    .poll(
      async () => (await inspect(first)).rounds[0].submission?.delivery.status,
    )
    .toBe("dispatching");
  const deliver = () =>
    shell.cli(
      "review",
      "deliver",
      "--id",
      first.reviewId,
      "--round",
      first.roundId,
    );
  await Promise.all([deliver(), deliver()]);
  await expect
    .poll(
      async () => (await inspect(second)).rounds[0].submission?.delivery.status,
      { timeout: 15000 },
    )
    .toBe("acknowledged");
  expect(
    (await shell.prompts())
      .slice(1)
      .map((record) => JSON.stringify(record.message?.params)),
  ).toEqual([expect.stringContaining(a.id), expect.stringContaining(b.id)]);
});

test("Review AC5 busy destinations remain queued and accepted-disconnected feedback never automatically resends", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Review dispatch recovery");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "[hold] ordinary busy turn");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  const review = await open(workspace);
  await comment(review, "[review-accepted-disconnect] durable feedback");
  const submission = await submit(review, chat.id);
  expect(submission.delivery.status).toBe("queued");
  expect(await feedbackPrompts(submission.id)).toHaveLength(0);
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
    "queued",
  );
  expect(await feedbackPrompts(submission.id)).toHaveLength(0);
  await shell.raw(
    "review",
    "deliver",
    "--id",
    review.reviewId,
    "--round",
    review.roundId,
  );
  await expect
    .poll(async () => (await feedbackPrompts(submission.id)).length)
    .toBe(1);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("failed");
  await shell.stop();
  await shell.start();
  const recovered = (await inspect(review)).rounds[0].submission!;
  expect(["uncertain", "acknowledged"]).toContain(recovered.delivery.status);
  const stoppedReview = await open(workspace);
  await comment(stoppedReview, "Queued for explicitly stopped destination");
  const stoppedSubmission = await submit(stoppedReview, chat.id);
  expect(stoppedSubmission.delivery.status).toBe("queued");
  expect(await feedbackPrompts(stoppedSubmission.id)).toHaveLength(0);

  expect(await feedbackPrompts(submission.id)).toHaveLength(1);
  await shell.raw(
    "review",
    "deliver",
    "--id",
    review.reviewId,
    "--round",
    review.roundId,
  );
  expect(await feedbackPrompts(submission.id)).toHaveLength(1);
  await shell.cli("review", "show", "--id", review.reviewId);
  await expect(
    pane(review).getByRole("region", { name: "Delivery status", exact: true }),
  ).toContainText(/uncertain|sent/i);
});

test("Review AC6 CLI wait times out without publishing, reconnects after restart and multiple waiters see one frozen round", async () => {
  const workspace = await shell.create("Waitable specification");
  const chat = await shell.newChat(workspace, "codex");
  const review = await open(workspace);
  await comment(review, "PRIVATE_WAIT_DRAFT");
  const timeout = await waitProcess(review, review.roundId, 100).result;
  expect(timeout.code).toBe(2);
  expect(timeout.stdout + timeout.stderr).not.toContain("PRIVATE_WAIT_DRAFT");
  expect(await shell.prompts()).toHaveLength(0);
  const abandoned = waitProcess(review, review.roundId);
  await new Promise((resolve) => setTimeout(resolve, 100));
  abandoned.child.kill("SIGTERM");
  await abandoned.result;
  await shell.stop();
  await shell.start();
  const first = waitProcess(review, review.roundId),
    second = waitProcess(review, review.roundId);
  const submission = await submit(review, chat.id);
  for (const result of await Promise.all([first.result, second.result])) {
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain(submission.id);
    expect(result.stdout).toContain("PRIVATE_WAIT_DRAFT");
    expect(() => JSON.parse(result.stdout)).not.toThrow();
  }
  const refreshed = await shell.cli<Summary>(
    "review",
    "refresh",
    "--id",
    review.reviewId,
    "--expected-round",
    review.roundId,
  );
  expect(refreshed.currentRoundId).not.toBe(review.roundId);
  const old = await waitProcess(review, review.roundId, 100).result;
  expect(old.code).toBe(0);
  expect(old.stdout).toContain(submission.id);
  expect(
    (await waitProcess(review, refreshed.currentRoundId, 100).result).code,
  ).toBe(2);
});

for (const provider of interactiveProviders)
  test(`Review native reconciliation ${provider} uses fresh history, never cached submitted text`, async () => {
    if (provider === "codex") await shell.startManagedCodex();
    const workspace = await shell.create("Native receipt evidence");
    const chat = await shell.newChat(workspace, provider);
    const review = await open(workspace);
    await comment(review, "[review-accepted-disconnect] verify native receipt");
    const submission = await submit(review, chat.id);
    await expect
      .poll(
        async () =>
          (await inspect(review)).rounds[0].submission?.delivery.status,
      )
      .toBe("uncertain");
    expect(
      (await shell.inspect(chat.id)).messages.some(
        (m) => m.role === "user" && m.text === submission.envelope,
      ),
    ).toBe(true);
    // Stop the failed fixture's process group before altering its on-disk history.
    // This also proves cached submitted text survives restart without becoming receipt evidence.
    await shell.stop();
    await shell.start();
    const nativeFile = path.join(
      shell.recording + ".sessions",
      chat.nativeId + ".json",
    );
    const authoritative = await readFile(nativeFile, "utf8");
    expect(() => JSON.parse(authoritative)).not.toThrow();
    // Simulate a native history response without this item while the app cache still contains it.
    await writeFile(nativeFile, "[]");
    const missing = await shell.raw(
      "review",
      "deliver",
      "--id",
      review.reviewId,
      "--round",
      review.roundId,
    );
    expect(missing.code).not.toBe(0);
    expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
      "uncertain",
    );
    expect(await feedbackPrompts(submission.id)).toHaveLength(1);
    await writeFile(nativeFile, authoritative);
    await shell.cli(
      "review",
      "deliver",
      "--id",
      review.reviewId,
      "--round",
      review.roundId,
    );
    expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
      "acknowledged",
    );
    expect(await feedbackPrompts(submission.id)).toHaveLength(1);
  });

const deliveryStatus = (review: Opened) =>
  pane(review).getByRole("region", { name: "Delivery status", exact: true });
const deliveryAttempt = (review: Opened) =>
  deliveryStatus(review).getByRole("status", { name: "Delivery attempt" });

async function sendReviewFromKeyboard(review: Opened) {
  const send = pane(review).getByRole("button", {
    name: "Send feedback",
    exact: true,
  });
  await send.focus();
  await shell.page.keyboard.press("Enter");
  await expect(
    pane(review).getByRole("combobox", { name: "Round", exact: true }),
  ).toBeFocused();
}

test("Review preflight failure explains a blocked retry and delivers saved feedback once after recovery", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Missing provider executable");
  const chat = await shell.newChat(workspace, "codex");
  const review = await open(workspace);
  await comment(review, "Preserve unsent feedback");
  const executable = shell.environment.COD_CODEX_EXECUTABLE!;
  await shell.stop();
  shell.environment.COD_CODEX_EXECUTABLE = path.join(
    shell.temporary,
    "no-such-provider",
  );
  await shell.start();
  await shell.cli("review", "show", "--id", review.reviewId);
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 800),
  );
  await sendReviewFromKeyboard(review);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("failed");
  const submission = (await inspect(review)).rounds[0].submission!;
  expect(submission.delivery.status).toBe("queued");
  expect(await feedbackPrompts(submission.id)).toHaveLength(0);
  const retry = () =>
    deliveryStatus(review).getByRole("button", {
      name: "Deliver queued feedback",
      exact: true,
    });
  await retry().focus();
  await shell.page.keyboard.press("Enter");
  await expect(deliveryAttempt(review)).toContainText(
    "The destination conversation is busy or unavailable",
  );
  await expect(retry()).toBeFocused();
  expect(await feedbackPrompts(submission.id)).toHaveLength(0);
  await shell.page.screenshot({
    path: info.outputPath("review-delivery-blocked.png"),
  });

  await shell.stop();
  shell.environment.COD_CODEX_EXECUTABLE = executable;
  await shell.start();
  const saved = (await inspect(review)).rounds[0].submission!;
  expect(saved).toEqual(submission);
  expect(await feedbackPrompts(submission.id)).toHaveLength(0);
  await shell.send(chat.id, "Resume the synthetic session");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await shell.cli("review", "show", "--id", review.reviewId);
  await retry().focus();
  await shell.page.keyboard.press("Enter");
  const sent = deliveryStatus(review).getByText("Feedback sent", {
    exact: true,
  });
  await expect(sent).toBeFocused();
  await expect(retry()).toBeHidden();
  await expect(deliveryAttempt(review)).toBeEmpty();
  expect(await feedbackPrompts(submission.id)).toHaveLength(1);
});

test("Review reconciliation replaces the previous uncertainty warning without replay", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Uncertain feedback receipt");
  const chat = await shell.newChat(workspace, "codex");
  const review = await open(workspace);
  await comment(
    review,
    "[review-accepted-disconnect] Check the report filters.",
  );
  await sendReviewFromKeyboard(review);
  await expect
    .poll(
      async () => (await inspect(review)).rounds[0].submission?.delivery.status,
    )
    .toBe("uncertain");
  const submission = (await inspect(review)).rounds[0].submission!;
  expect(await feedbackPrompts(submission.id)).toHaveLength(1);

  await shell.stop();
  await shell.start();
  await shell.cli("review", "show", "--id", review.reviewId);
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(760, 700),
  );
  const native = path.join(
    shell.recording + ".sessions",
    chat.nativeId + ".json",
  );
  const receipt = await readFile(native, "utf8");
  await writeFile(native, "[]");
  const reconcile = deliveryStatus(review).getByRole("button", {
    name: "Reconcile native history",
    exact: true,
  });
  await reconcile.focus();
  await shell.page.keyboard.press("Enter");
  await expect(deliveryAttempt(review)).toContainText(
    "Delivery remains uncertain",
  );
  await expect(reconcile).toBeFocused();
  await expect(
    pane(review).locator(".review-header").getByRole("region", {
      name: "Delivery status",
      exact: true,
    }),
  ).toContainText("Delivery remains uncertain");
  expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
    "uncertain",
  );
  expect(await feedbackPrompts(submission.id)).toHaveLength(1);
  const toolbar = pane(review).locator(".review-header");
  const round = toolbar.getByRole("combobox", { name: "Round" });
  const preview = toolbar.getByRole("button", { name: "Preview Markdown" });
  const [roundBox, previewBox] = await Promise.all([
    round.boundingBox(),
    preview.boundingBox(),
  ]);
  const centerY = (box: NonNullable<typeof roundBox>) => box.y + box.height / 2;
  expect(Math.abs(centerY(roundBox!) - centerY(previewBox!))).toBeLessThan(2);
  await shell.page.screenshot({
    path: info.outputPath("review-delivery-missing-receipt.png"),
  });

  await writeFile(native, receipt);
  await shell.page.keyboard.press("Enter");
  const sent = deliveryStatus(review).getByText("Feedback sent", {
    exact: true,
  });
  await expect(sent).toBeFocused();
  await expect(
    pane(review).locator(".review-header").getByRole("region", {
      name: "Delivery status",
      exact: true,
    }),
  ).toContainText("Feedback sent");
  await expect(reconcile).toBeHidden();
  await expect(deliveryAttempt(review)).toBeEmpty();
  await expect(
    pane(review).getByText("Delivery remains uncertain", { exact: false }),
  ).toHaveCount(0);
  await expect(
    pane(review).getByLabel("Sent comment", { exact: true }),
  ).toHaveCount(1);
  expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
    "acknowledged",
  );
  expect(await feedbackPrompts(submission.id)).toHaveLength(1);
  await shell.page.screenshot({
    path: info.outputPath("review-delivery-acknowledged.png"),
  });
});

test("Review closed panes reopen from Overview and private drafts protect workspace closure", async () => {
  const workspace = await shell.create("Persistent review access");
  const review = await open(workspace);
  await comment(review, "Keep accessible after pane close");
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    review.paneId,
  );
  const failed = await shell.raw("workspace", "close", "--id", workspace);
  expect(failed.code).not.toBe(0);
  expect(failed.stderr).toContain("review drafts");
  const row = (await shell.overview()).getByRole("gridcell", {
    name: "Codex: spec.md, Review requested",
    exact: true,
  });
  await row.click();
  const state = await shell.cli<{
    workspaces: Array<{
      id: string;
      panes: Array<{ id: string; kind: string; reviewId?: string }>;
    }>;
  }>("state");
  const reopened = state.workspaces
    .find((w) => w.id === workspace)!
    .panes.find((p) => p.reviewId === review.reviewId)!;
  expect(reopened.id).not.toBe(review.paneId);
  await expect(
    shell.pane(reopened.id).getByLabel("Draft comment", { exact: true }),
  ).toContainText("Keep accessible after pane close");
  await shell.stop();
  await shell.start();
  const shown = await shell.cli<Opened>(
    "review",
    "show",
    "--id",
    review.reviewId,
  );
  expect(shown.paneId).toBe(reopened.id);
  await expect(
    shell.pane(reopened.id).getByLabel("Draft comment", { exact: true }),
  ).toContainText("Keep accessible after pane close");
});

test("Overview cancels only queued feedback from a closed Git Review and preserves history after restart", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Example review workspace");
  const chat = await shell.newChat(workspace, "codex");
  const folder = shell.folders[0];
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const gitOptions = {
    cwd: folder,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  };
  execFileSync("git", ["add", "--", path.basename(shell.file)], gitOptions);
  execFileSync("git", ["commit", "-qm", "Invented baseline"], gitOptions);
  await writeFile(shell.file, "first line\nolder invented change\nlast line\n");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    chat.id,
  );
  await comment(
    review,
    "Preserve this old observation",
    pane(review)
      .locator(".review-line")
      .filter({ hasText: "older invented change" }),
  );
  await shell.send(chat.id, "[hold] keep the older review feedback queued");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  const requestId = randomUUID();
  const queued = await submit(review, chat.id, requestId);
  expect(queued.delivery.status).toBe("queued");
  await shell.cli("conversation", "interrupt", "--id", chat.id);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await writeFile(shell.file, "first line\nnewer invented change\nlast line\n");
  const latest = await shell.cli<Summary>(
    "review",
    "refresh",
    "--id",
    review.reviewId,
    "--expected-round",
    review.roundId,
  );
  const sent = await submit(
    review,
    chat.id,
    randomUUID(),
    latest.currentRoundId,
  );
  await expect
    .poll(
      async () => (await inspect(review)).rounds[1].submission?.delivery.status,
    )
    .toBe("acknowledged");
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    review.paneId,
  );

  const overview = await shell.overview();
  const search = overview.getByRole("combobox", {
    name: "Search Overview",
    exact: true,
  });
  const reviewRow = (within: Locator) =>
    within.locator(
      `.overview-item[data-navigation-key="review:${review.reviewId}"]`,
    );
  const row = reviewRow(overview);
  const menuAction = shell.page.getByRole("button", {
    name: "Cancel queued feedback…",
    exact: true,
  });
  const confirmation = shell.page.getByRole("dialog", {
    name: "Cancel queued feedback?",
    exact: true,
  });
  const confirm = confirmation.getByRole("button", {
    name: "Cancel queued feedback",
    exact: true,
  });
  await expect(row).toBeVisible();
  await row.hover();
  await search.press(`${modifier}+Shift+w`);
  await expect(overview.getByRole("alert")).toContainText(
    "Resolve pending feedback",
  );
  expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
    "queued",
  );

  const outside = await socketRequest({
    op: "review.cancel-queued",
    id: review.reviewId,
    expectedVersion: (await inspect(review)).version,
  });
  expect(outside.ok).toBe(false);

  await row.click({ button: "right" });
  await expect(menuAction).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("queued-review-menu.png"),
  });
  await menuAction.click();
  const keep = confirmation.getByRole("button", {
    name: "Keep queued",
    exact: true,
  });
  await expect(keep).toBeFocused();
  await expect(confirmation).toContainText("Feedback from round 1");
  await shell.page.screenshot({
    path: info.outputPath("queued-review-confirmation.png"),
  });
  await shell.page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  expect((await inspect(review)).rounds[0].submission?.delivery.status).toBe(
    "queued",
  );

  await shell.page.keyboard.press("Shift+F10");
  await tabTo(shell.page, menuAction);
  await shell.page.keyboard.press("Enter");
  await tabTo(shell.page, confirm);
  await shell.page.keyboard.press("Enter");
  await expect(confirmation).not.toBeVisible();
  await expect(search).toBeFocused();
  await expect(row).toHaveCount(0);
  expect(
    (await inspect(review)).rounds.map(
      (round) => round.submission?.delivery.status,
    ),
  ).toEqual(["cancelled", "acknowledged"]);
  expect(await feedbackPrompts(queued.id)).toHaveLength(0);
  expect(await feedbackPrompts(sent.id)).toHaveLength(1);
  await shell.page.screenshot({
    path: info.outputPath("queued-review-resolved.png"),
  });

  await shell.stop();
  await shell.start();
  const restoredOverview = await shell.overview();
  const restoredRow = reviewRow(restoredOverview);
  await expect(restoredRow).toHaveCount(0);
  const waiter = await waitProcess(review, review.roundId).result;
  expect(waiter.code, waiter.stderr).toBe(0);
  expect(JSON.parse(waiter.stdout)).toMatchObject({ status: "cancelled" });
  const replayed = await submit(review, chat.id, requestId);
  expect(replayed.id).toBe(queued.id);
  expect(replayed.delivery.status).toBe("cancelled");
  const redelivery = await shell.cli<Submission>(
    "review",
    "deliver",
    "--id",
    review.reviewId,
    "--round",
    review.roundId,
  );
  expect(redelivery).toEqual(replayed);
  expect(await feedbackPrompts(queued.id)).toHaveLength(0);
  await restoredOverview
    .getByRole("button", {
      name: "Show closed workspaces and cancelled reviews",
      exact: true,
    })
    .click();
  await expect(restoredRow).toBeVisible();
  await restoredRow.click();
  const reopened = await shell.cli<Opened>(
    "review",
    "show",
    "--id",
    review.reviewId,
  );
  const host = pane(reopened);
  const round = host.getByRole("combobox", { name: "Round", exact: true });
  await expect(round).toHaveValue(latest.currentRoundId);
  await round.selectOption(review.roundId);
  await expect(
    host.getByRole("region", { name: "Delivery status", exact: true }),
  ).toContainText("Feedback cancelled before sending");
  await expect(
    host.getByLabel("Unsent comment", { exact: true }),
  ).toContainText("Preserve this old observation");
  await expect(
    host.getByRole("button", { name: "Deliver queued feedback", exact: true }),
  ).toHaveCount(0);
});

for (const git of [false, true])
  test(`Review approves only the displayed ${git ? "Git" : "document"} revision after an external edit`, async ({}, info) => {
    await shell.startManagedCodex();
    const workspace = await shell.create("Saved revision");
    const chat = await shell.newChat(workspace, "codex");
    const folder = shell.folders[0];
    const file = path.join(folder, "policy.txt");
    if (git) {
      await writeFile(file, "Initial policy\n");
      execFileSync("git", ["add", "policy.txt"], { cwd: folder });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.invalid",
          "commit",
          "-qm",
          "Baseline",
        ],
        { cwd: folder },
      );
      await shell.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        folder,
      );
    }
    await writeFile(file, "First revision\n");
    const review = git
      ? await shell.cli<Opened>(
          "review",
          "open-diff",
          "--workspace",
          workspace,
          "--repo-root",
          folder,
          "--conversation",
          chat.id,
        )
      : await open(workspace, file);
    const host = pane(review);
    const round = host.getByRole("combobox", { name: "Round", exact: true });
    await expect(round).toHaveValue(review.roundId);
    const text = Array.from(
      { length: 90 },
      (_, i) => `Saved revision line ${i + 1}\n`,
    ).join("");
    await writeFile(file, text);
    const next = await shell.cli<Summary & { snapshotId: string }>(
      "review",
      "refresh",
      "--id",
      review.reviewId,
      "--expected-round",
      review.roundId,
    );
    await expect(round).toHaveValue(next.currentRoundId);
    await expect(
      host.getByRole("button", {
        name: /Review actions|Compare|Changes since previous round|Refresh round/,
      }),
    ).toHaveCount(0);
    const content = host.getByRole("region", {
      name: "Review content",
      exact: true,
    });
    await expect(content).toContainText("Saved revision line 90");
    const approve = host.getByRole("button", { name: "Approve", exact: true });
    const warning = host.getByRole("status", { name: "Revision warning" });
    const newer = "Later work on disk\n";
    await approve.focus();
    await writeFile(file, newer);
    await expect(warning).toContainText(
      "Approval applies only to the revision shown here.",
    );
    await expect(approve).toBeFocused();
    await writeFile(file, text);
    await expect(warning).toBeHidden();
    await writeFile(file, newer);
    await expect(warning).toBeVisible();
    const viewport = host.locator(git ? ".review-source-area" : ".review-body");
    const top = (await warning.boundingBox())!.y;
    await viewport.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    expect(await viewport.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    expect((await warning.boundingBox())!.y).toBe(top);
    await expect(content).not.toContainText(newer.trim());
    await expect(approve).toBeEnabled();
    await shell.page.screenshot({
      path: info.outputPath(git ? "git-revision.png" : "document-revision.png"),
    });
    await approve.press("Enter");
    await expect(warning).toBeHidden();
    await expect
      .poll(
        async () =>
          (await inspect(review)).rounds[1].submission?.delivery.status,
      )
      .toBe("acknowledged");
    expect(
      JSON.parse((await inspect(review)).rounds[1].submission!.envelope),
    ).toMatchObject({
      roundId: next.currentRoundId,
      snapshot: { id: next.snapshotId },
      comments: [],
    });
    expect(await readFile(file, "utf8")).toBe(newer);
  });

test("Review keeps one disk poll during state updates and stops on detach", async () => {
  const workspace = await shell.create("Polling");
  const review = await open(workspace);
  await expect(source(review)).toBeVisible();
  await shell.app!.evaluate(({ ipcMain }) => {
    const invoke = (ipcMain as any)._invokeHandlers.get("cod:invoke");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const probe = { calls: 0, release };
    Object.assign(globalThis, { reviewProbe: probe });
    ipcMain.removeHandler("cod:invoke");
    ipcMain.handle("cod:invoke", async (event, request) => {
      if (request.op === "review.changed") {
        probe.calls++;
        await gate;
      }
      return invoke(event, request);
    });
  });
  const calls = () =>
    shell.app!.evaluate(() => (globalThis as any).reviewProbe.calls as number);
  await expect.poll(calls).toBe(1);
  for (const name of ["Polling A", "Polling B"]) {
    await shell.cli("workspace", "rename", "--id", workspace, "--name", name);
    await expect(
      shell.page.getByRole("button", { name: "Overview", exact: true }),
    ).toHaveText(name);
  }
  // Wait beyond the two-second poll interval while the first check is pending.
  await shell.page.waitForTimeout(2500);
  expect(await calls()).toBe(1);
  await writeFile(shell.file, "changed externally\n");
  await shell.app!.evaluate(() => (globalThis as any).reviewProbe.release());
  await expect(
    pane(review).getByRole("status", { name: "Revision warning" }),
  ).toContainText("Approval applies only to the revision shown here.");
  await expect(source(review)).toContainText("first line");
  await expect.poll(calls).toBe(2);

  await shell.create("Other workspace");
  await expect(pane(review)).toHaveCount(0);
  const detached = await calls();
  await shell.page.waitForTimeout(2500);
  expect(await calls()).toBe(detached);
  await shell.cli("workspace", "focus", "--id", workspace);
  await expect.poll(calls).toBe(detached + 1);
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    review.paneId,
  );
  await expect(pane(review)).toHaveCount(0);
  const closed = await calls();
  await shell.page.waitForTimeout(2500);
  expect(await calls()).toBe(closed);
});

test("Review keyboard ranges and comment edits keep immutable quotes and show disk changes", async ({}, testInfo) => {
  const workspace = await shell.create("Keyboard review ranges");
  const review = await open(workspace);
  await tabTo(shell.page, source(review));
  await shell.page.keyboard.press(`${modifier}+Home`);
  await shell.page.keyboard.press("Shift+ArrowDown");
  await shell.page.keyboard.press("Shift+End");
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await shell.page.keyboard.type("Range comment");
  await pane(review)
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  const comments = pane(review).getByLabel("Draft comment", { exact: true });
  await expect(source(review)).toContainText("first line");
  await expect(source(review)).toContainText("selected review line");
  await comments.click();
  await pane(review)
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Edited range comment");
  await pane(review)
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  await expect(comments).toContainText("Edited range comment");
  await expect(comments.locator("blockquote")).toHaveText(
    "first line\nselected review line",
  );
  await writeFile(shell.file, "changed externally\n");
  await expect(
    pane(review).getByRole("status", { name: "Revision warning" }),
  ).toContainText("Approval applies only to the revision shown here.");
  await expect(source(review)).toContainText("first line");
  await expect(source(review)).toContainText("selected review line");
  await pane(review).screenshot({
    path: testInfo.outputPath("review-keyboard-range.png"),
  });
});

test("Review unfinished comment editor survives immediate restart without publishing", async () => {
  const workspace = await shell.create("Unfinished private review");
  const review = await open(workspace);
  await source(review).focus();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await pane(review)
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Unfinished private observation");
  await shell.stop();
  await shell.start();
  const editor = pane(review).getByRole("textbox", {
    name: "Comment",
    exact: true,
  });
  await expect(editor).toHaveValue("Unfinished private observation");
  expect(JSON.stringify(await shell.cli("state"))).not.toContain(
    "Unfinished private observation",
  );
  expect((await inspect(review)).rounds[0].submission).toBeUndefined();
  await pane(review)
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText("Unfinished private observation");
});

test("Review Find retains keyboard focus while typing and navigating matches", async ({}, info) => {
  const workspace = await shell.create("Review Find fixture");
  const folder = shell.folders[0];
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: folder, stdio: "pipe" });
  git("add", "--all");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Invented baseline",
  );
  await writeFile(
    shell.file,
    "Needle-token first\nSaved context\nNeedle-token second\n",
  );
  const document = await open(workspace);
  const find = shell.page.getByRole("textbox", {
    name: "Find in current content",
    exact: true,
  });
  const results = shell.page.getByRole("status", { name: "Find results" });
  async function findFrom(origin: Locator, mode: string) {
    await origin.focus();
    await shell.page.keyboard.press(`${modifier}+F`);
    await expect(find).toBeFocused();
    await shell.page.keyboard.type("N");
    await expect(find).toBeFocused();
    await shell.page.keyboard.type("eedle-token");
    await expect(find).toHaveValue("Needle-token");
    await expect(results).toHaveText("1 of 2");
    await shell.page.keyboard.press("Enter");
    await expect(results).toHaveText("2 of 2");
    await shell.page.keyboard.press("Shift+Enter");
    await expect(results).toHaveText("1 of 2");
    await expect(find).toBeFocused();
    expect(
      await shell.page.evaluate(() =>
        Array.from(CSS.highlights.get("cod-find-match") ?? [], (range) =>
          range.toString(),
        ),
      ),
    ).toEqual(["Needle-token"]);
    await shell.page.screenshot({
      path: info.outputPath(`review-find-${mode}.png`),
    });
    await shell.page.keyboard.press("Escape");
    await expect(find).toHaveCount(0);
    await expect(origin).toBeFocused();
  }
  await findFrom(source(document), "document");

  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
  );
  const host = pane(review);
  const firstLine = host.getByRole("button", { name: /New line 1 .*spec\.md/ });
  await expect(firstLine).toBeVisible();
  await findFrom(firstLine, "inline");
  await host.getByRole("radio", { name: "Split", exact: true }).click();
  await expect(
    host.locator('[data-review-side="new"] .review-line').first(),
  ).toBeVisible();
  await findFrom(firstLine, "split");
});

test("Markdown review eye switches source and Mermaid preview and preserves exact fragment comments", async ({}, info) => {
  const workspace = await shell.create("Markdown review");
  const file = path.join(path.dirname(shell.file), "review.md");
  await writeFile(
    file,
    "# Review fixture\r\n\r\nHello **world** and friends.\r\n\r\n```mermaid\r\ngraph TD\r\n A[Start] --> B[Finish]\r\n```\r\n",
  );
  const review = await open(workspace, file);
  const host = pane(review);
  const editor = source(review);
  await expect(editor).toBeVisible();
  await editor.focus();
  await editor.press(`${modifier}+F`);
  const find = shell.page.getByRole("textbox", {
    name: "Find in current content",
    exact: true,
  });
  await find.fill("Hello **world**");
  await expect(
    shell.page.getByRole("status", { name: "Find results" }),
  ).toHaveText("1 of 1");
  await find.press("Escape");
  const immutableSource = await editor
    .locator(".review-source-text")
    .allTextContents();
  await editor.focus();
  await shell.page.keyboard.type("Must not edit the saved revision");
  expect(await editor.locator(".review-source-text").allTextContents()).toEqual(
    immutableSource,
  );
  await editor
    .locator('[data-source-line="3"] .review-source-text')
    .evaluate((node) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        const start = text.textContent!.indexOf("world");
        if (start < 0) continue;
        window.getSelection()!.setBaseAndExtent(text, start, text, start + 5);
        return;
      }
      throw new Error("Expected a highlighted source fragment");
    });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await host
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Source fragment with CRLF");
  await host.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect(
    host.getByLabel("Draft comment", { exact: true }).locator("blockquote"),
  ).toHaveText("world");
  await expect(
    host.locator(".review-source-editor .hljs-section"),
  ).toBeVisible();
  await host.screenshot({ path: info.outputPath("review-source.png") });
  const eye = host.locator("[data-preview-toggle]");
  await eye.click();
  await accentIcon(eye, info, "review-eye");
  const rendered = host.getByRole("document", { name: "Review preview" });
  await expect(
    rendered.getByRole("heading", { name: "Review fixture" }),
  ).toBeVisible();
  await expect(rendered.locator("[data-diagram] svg")).toBeVisible();
  await rendered.locator("strong").evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    node.closest<HTMLElement>("article")!.focus();
  });
  await shell.page.keyboard.type("Must not replace selected Markdown");
  await expect(rendered.locator("strong")).toHaveText("world");
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await host
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Clarify this word");
  await host.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect(
    host.getByLabel("Draft comment", { exact: true }).locator("blockquote"),
  ).toHaveText(["world", "world"]);
  await host.screenshot({ path: info.outputPath("review-preview.png") });
  await eye.click();
  await expect(editor).toContainText("Hello **world**");
  await shell.stop();
  await shell.start();
  await expect(
    pane(review)
      .getByLabel("Draft comment", { exact: true })
      .locator("blockquote"),
  ).toHaveText(["world", "world"]);
});

test("Markdown Preview and Review render relative images with exact fragment anchors", async ({}, info) => {
  const workspace = await shell.create("Illustrated notes");
  const folder = path.join(path.dirname(shell.file), "docs");
  const assets = path.join(folder, "images");
  const file = path.join(folder, "notes.md");
  const outside = path.join(shell.temporary, "outside.png");
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAHgAAAAqCAIAAAD3QAh5AAAAjElEQVR4nO3QwQ1AUBQAQb24iw6IMhShCvXoxEVFzq6C//4zyRawmaYfZ31QU/zgJ4EGnasLdNsNejDQoHMFGnSuQAeDnta9VMWNQNcUaNCgQYOOG2jQoKNBL8cWMNCgQYMGDRo0aNA3oasINGjQoEHHDXQwaIGuI9CgcwUadK5Al4bWe4EGnSvQH3UCk5Zwu0tDTP0AAAAASUVORK5CYII=",
    "base64",
  );
  await mkdir(assets, { recursive: true });
  await Promise.all([
    writeFile(path.join(folder, "overview.png"), image),
    writeFile(path.join(assets, "export #1.png"), image),
    writeFile(outside, image),
    writeFile(path.join(folder, "not-an-image.png"), "This is text"),
  ]);
  await symlink(outside, path.join(assets, "elsewhere.png"));
  await writeFile(
    file,
    [
      "# Illustrated export notes",
      "",
      "Example of the saved export",
      "",
      "![Saved export](./overview.png)",
      "",
      "![Nested export](./images/export%20%231.png)",
      "",
      "Keep ![Missing export](./missing.png) **this exact text** in the comment.",
      "",
      "![Outside](./images/elsewhere.png) ![Remote](https://example.invalid/export.png) ![Invalid](./not-an-image.png)",
      "",
      '<img src="./overview.png" alt="Raw markup">',
      "",
      "[Read more](./more.md)",
      "",
    ].join("\n"),
  );
  const review = await open(workspace, file);
  const reviewHost = pane(review);
  const eye = reviewHost.getByRole("button", {
    name: "Preview Markdown",
    exact: true,
  });
  await expect(source(review)).toContainText("./images/export%20%231.png");
  await eye.click();
  const rendered = reviewHost.getByRole("document", { name: "Review preview" });
  async function checkImages(body: Locator) {
    for (const name of ["Saved export", "Nested export"]) {
      const shown = body.getByRole("img", { name, exact: true });
      await expect(shown).toBeVisible();
      await expect(shown).toHaveJSProperty("naturalWidth", 120);
      await expect(shown).toHaveAttribute("src", /^data:image\/png;base64,/);
    }
    await expect(body.locator("img[src]")).toHaveCount(2);
    for (const name of ["Missing export", "Outside", "Remote", "Invalid"]) {
      const fallback = body.getByRole("img", { name, exact: true });
      await expect(fallback).toBeVisible();
      await expect(fallback).toHaveClass("markdown-image-unavailable");
    }
    await expect(body.getByRole("img", { name: "Raw markup" })).toHaveCount(0);
    await expect(body.getByRole("link", { name: "Read more" })).toHaveAttribute(
      "href",
      "./more.md",
    );
  }
  await checkImages(rendered);
  await rendered
    .getByText("this exact text", { exact: true })
    .evaluate((node) => {
      node.closest("article")!.focus();
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await reviewHost
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Keep this annotation");
  await reviewHost
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  await expect(
    reviewHost
      .getByLabel("Draft comment", { exact: true })
      .locator("blockquote"),
  ).toHaveText("this exact text");
  await shell.page.screenshot({
    path: info.outputPath("markdown-image-review.png"),
  });
  const preview = await shell.cli<{ paneId: string }>(
    "preview",
    "open",
    "--workspace",
    workspace,
    "--path",
    file,
    "--source-pane",
    review.paneId,
    "--focus",
    "true",
  );
  const frame = shell.pane(preview.paneId).locator("iframe");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  const body = frame.contentFrame().locator("body");
  await checkImages(body);
  expect(
    await body.evaluate((node) => typeof node.ownerDocument.defaultView?.cod),
  ).toBe("undefined");
  await shell.page.screenshot({
    path: info.outputPath("markdown-image-preview.png"),
  });
});

test("Rendered Markdown Review and Preview follow the chat text size", async ({}, info) => {
  const prompt =
    "[messenger-media-fixture] The reading pane should match this chat.";
  const reply = "The reading pane and chat are ready to compare.";
  await shell.startManagedCodex({
    messengerMedia: { [prompt]: { text: reply, final: true } },
  });
  const workspace = await shell.create("Reading size fixture");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, prompt);
  const chatBody = shell
    .pane(chat.paneId)
    .locator(".chat-message.assistant")
    .filter({ hasText: reply });
  await expect(chatBody).toBeVisible();
  const file = path.join(path.dirname(shell.file), "reading-size.md");
  const paragraph = "Everyone can read the same short release note.";
  await writeFile(
    file,
    [
      "# Release notes",
      "",
      paragraph,
      "",
      "- Record the current build.",
      "- Reopen the release note.",
      "",
      "| Step | Result |",
      "| --- | --- |",
      "| Open notes | Ready |",
      "",
      "```ts",
      'const status = "ready";',
      "```",
      "",
    ].join("\n"),
  );
  const review = await open(workspace, file);
  const host = pane(review);
  const sourceSize = await source(review).evaluate(
    (node) => getComputedStyle(node).fontSize,
  );
  const header = host.locator(".review-header");
  const headerSize = await header.evaluate(
    (node) => getComputedStyle(node).fontSize,
  );
  const eye = host.locator("[data-preview-toggle]");
  await eye.click();
  const rendered = host.getByRole("document", { name: "Review preview" });
  const reviewBody = rendered.getByText(paragraph, { exact: true });
  const size = async (value: number) => {
    await shell.cli(
      "settings",
      "update",
      "--values",
      JSON.stringify({ "chat.fontSize": value }),
    );
    await expect(chatBody).toHaveCSS("font-size", `${value}px`);
  };
  const matchesChat = async (body: Locator, image: string, size: string) => {
    await expect(body).toBeVisible();
    await expect(chatBody).toHaveCSS("font-size", size);
    await shell.page.screenshot({ path: info.outputPath(image) });
    await expect(body).toHaveCSS("font-size", size);
  };
  await matchesChat(reviewBody, "markdown-review-default.png", "15px");
  await size(20);
  await matchesChat(reviewBody, "markdown-review-scaled.png", "20px");
  await expect(header).toHaveCSS("font-size", headerSize);
  await eye.click();
  await expect(source(review)).toHaveCSS("font-size", sourceSize);
  await size(15);
  const preview = await shell.cli<{ paneId: string }>(
    "preview",
    "open",
    "--workspace",
    workspace,
    "--path",
    file,
    "--source-pane",
    review.paneId,
    "--focus",
    "true",
  );
  const previewHost = shell.pane(preview.paneId);
  const frame = previewHost.locator("iframe");
  const previewBody = frame
    .contentFrame()
    .getByText(paragraph, { exact: true });
  await matchesChat(previewBody, "markdown-preview-default.png", "15px");
  await size(20);
  await matchesChat(previewBody, "markdown-preview-scaled.png", "20px");
  await expect(frame).toHaveAttribute("sandbox", "allow-scripts");
  expect(
    await previewBody.evaluate(
      (node) => typeof node.ownerDocument.defaultView?.cod,
    ),
  ).toBe("undefined");
});

test("Markdown review keeps a pending exact fragment through wrap, focus and view changes", async ({}, info) => {
  const workspace = await shell.create("Release notes workshop");
  const file = path.join(path.dirname(shell.file), "review-fragment.md");
  await writeFile(
    file,
    "# Release checklist\n\nBefore publishing, **verify download integrity** against the signed release manifest and confirm that the `version selector` shows the new release.\n\nArchive the results with the draft announcement.\n",
  );
  const review = await open(workspace, file);
  const host = pane(review);
  const eye = host.locator("[data-preview-toggle]");
  const preview = host.getByRole("document", { name: "Review preview" });
  const commentBox = host.getByRole("textbox", {
    name: "Comment",
    exact: true,
  });
  const context = host.locator(".review-comment-editor .review-anchor-context");
  await eye.click();
  const strong = preview.locator("strong");
  await expect(strong).toHaveText("verify download integrity");
  const quote =
    "download integrity against the signed release manifest and confirm that the version";
  await preview.focus();
  await strong.evaluate((node) =>
    window.getSelection()!.setPosition(node.firstChild!, 7),
  );
  for (let i = 0; i < quote.length; i++)
    await shell.page.keyboard.press("Shift+ArrowRight");
  expect(
    await shell.page.evaluate(() => window.getSelection()!.toString()),
  ).toBe(quote);
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(commentBox).toBeFocused();
  await commentBox.fill("Which step verifies the downloaded archive?");
  const marked = () =>
    shell.page.evaluate(() =>
      [...(CSS.highlights.get("cod-review-draft") ?? [])]
        .map((range) => range.toString())
        .join(""),
    );
  await expect.poll(marked).toBe(quote);
  await expect(context).toBeHidden();
  await expect(commentBox).toHaveAccessibleDescription(quote);
  await shell.page.screenshot({
    path: info.outputPath("markdown-pending-wide.png"),
  });

  await shell.page.setViewportSize({ width: 460, height: 710 });
  await expect.poll(marked).toBe(quote);
  expect(
    await shell.page.evaluate(() => {
      const range = [...CSS.highlights.get("cod-review-draft")!][0] as Range;
      return new Set(
        [...range.getClientRects()].map((rect) => Math.floor(rect.top)),
      ).size;
    }),
  ).toBeGreaterThan(1);
  await shell.page.screenshot({
    path: info.outputPath("markdown-pending-narrow.png"),
  });
  await eye.click();
  await expect(source(review)).toBeVisible();
  await expect.poll(marked).toBe("");
  await expect(context.locator("blockquote")).toHaveText(quote);
  await expect(context).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("markdown-pending-source-quote.png"),
  });
  await eye.click();
  await expect.poll(marked).toBe(quote);
  await expect(context).toBeHidden();
  await expect(commentBox).toHaveValue(
    "Which step verifies the downloaded archive?",
  );

  // A different native selection and a passive review refresh must not
  // redirect the existing draft or alter its saved fragment.
  await preview
    .locator("p")
    .last()
    .evaluate((node) =>
      window
        .getSelection()!
        .setBaseAndExtent(node.firstChild!, 0, node.firstChild!, 7),
    );
  await shell.page.keyboard.press("Shift+ArrowRight");
  expect(
    await shell.page.evaluate(() => window.getSelection()!.toString()),
  ).toBe("Archive ");
  await shell.page.evaluate((request) => window.cod.invoke(request), {
    op: "review.comment-add",
    id: review.reviewId,
    roundId: review.roundId,
    expectedVersion: (await inspect(review)).version,
    body: "A separate draft comment",
    range: { startLine: 1, endLine: 1 },
  });
  await expect(host.getByLabel("Draft comment", { exact: true })).toContainText(
    "A separate draft comment",
  );
  await expect.poll(marked).toBe(quote);
  await commentBox.press(`${modifier}+Enter`);
  await expect.poll(marked).toBe("");
  await expect(
    host
      .getByLabel("Draft comment", { exact: true })
      .filter({ hasText: "Which step verifies" })
      .locator("blockquote"),
  ).toHaveText(quote);

  const last = preview.locator("p").last();
  await last.dblclick({ position: { x: 13, y: 8 } });
  const pointerQuote = await shell.page.evaluate(() =>
    window.getSelection()!.toString(),
  );
  expect(pointerQuote).toBe("Archive");
  await last.click({ button: "right", position: { x: 13, y: 8 } });
  await shell.page
    .getByRole("dialog", { name: "Actions" })
    .getByRole("button", { name: "Add comment", exact: true })
    .click();
  await expect(commentBox).toBeFocused();
  await expect.poll(marked).toBe(pointerQuote);
  await host
    .getByRole("button", { name: "Cancel comment", exact: true })
    .click();
  await expect.poll(marked).toBe("");
  await expect(commentBox).toBeHidden();

  // A source-only anchor has no equivalent formatted coordinates.
  await eye.click();
  await source(review).focus();
  await source(review)
    .locator('[data-source-line="3"] .review-source-text')
    .evaluate((node) => {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      const start = walker.nextNode()!;
      window.getSelection()!.setBaseAndExtent(start, 0, start, 6);
    });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await commentBox.fill("Source-only review draft");
  await eye.click();
  await expect(context.locator("blockquote")).toHaveText("Before");
  await expect(context).toBeVisible();
  await expect.poll(marked).toBe("");
  await host
    .getByRole("button", { name: "Cancel comment", exact: true })
    .click();
  await expect(commentBox).toBeHidden();
  await preview.focus();
  await preview.evaluate((article) => {
    const blocks = article.querySelectorAll(":scope > .markdown-block > p");
    window
      .getSelection()!
      .setBaseAndExtent(
        blocks[0].lastChild!,
        1,
        blocks[1].firstChild!,
        "Archive".length,
      );
  });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(commentBox).toBeFocused();
  await expect.poll(marked).toBe("shows the new release.\nArchive");
  expect(
    await shell.page.evaluate(
      () => CSS.highlights.get("cod-review-draft")!.size,
    ),
  ).toBe(2);
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    review.paneId,
  );
  await expect.poll(marked).toBe("");
});

test("Review comments stay beside their anchors without rebuilding or jumping to the top", async ({}, info) => {
  const workspace = await shell.create("Anchored review");
  const file = path.join(path.dirname(shell.file), "long-review.md");
  await writeFile(
    file,
    Array.from(
      { length: 70 },
      (_, i) =>
        `## Section ${i}\n\nParagraph ${i} with **selected words** for review.\n`,
    ).join("\n"),
  );
  const review = await open(workspace, file);
  const host = pane(review);
  await host.locator("[data-preview-toggle]").click();
  const document = host.getByRole("document", { name: "Review preview" });
  const target = document.locator("strong").nth(35);
  await target.scrollIntoViewIfNeeded();
  await target.evaluate((node) => {
    const range = window.document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    node.closest<HTMLElement>("article")!.focus({ preventScroll: true });
    node.closest<HTMLElement>("article")!.dataset.testIdentity = "retained";
  });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const input = host.getByRole("textbox", { name: "Comment", exact: true });
  await input.fill("Explain this paragraph");
  const before = await host
    .locator(".review-body")
    .evaluate((node) => node.scrollTop);
  expect(before).toBeGreaterThan(100);
  await host.getByRole("button", { name: "Save comment", exact: true }).click();
  const thread = host.getByLabel("Draft comment", { exact: true });
  await expect(thread).toContainText("Explain this paragraph");
  await expect(document).toHaveAttribute("data-test-identity", "retained");
  expect(
    await thread.evaluate((node) => node.previousElementSibling?.textContent),
  ).toContain("Paragraph 35");
  const after = await host
    .locator(".review-body")
    .evaluate((node) => node.scrollTop);
  expect(Math.abs(after - before)).toBeLessThan(100);
  await thread.click();
  await input.fill("Edited at the same anchor");
  await host.getByRole("button", { name: "Save comment", exact: true }).click();
  await expect(thread).toContainText("Edited at the same anchor");
  expect(
    await host.locator(".review-body").evaluate((node) => node.scrollTop),
  ).toBeGreaterThan(100);
  const geometry = await host.locator(".review-header").evaluate((node) => ({
    top: node.getBoundingClientRect().top,
    parent: node.parentElement!.getBoundingClientRect().top,
    height: node.getBoundingClientRect().height,
  }));
  expect(Math.abs(geometry.top - geometry.parent)).toBeLessThan(2);
  expect(geometry.height).toBeLessThanOrEqual(40);
  await shell.page.screenshot({ path: info.outputPath("anchored-review.png") });
});

test("Reopening a saved comment preserves its unfinished rewrite and Escape leaves recovery visible", async () => {
  const workspace = await shell.create("Comment rewrite safety");
  const review = await open(workspace);
  const host = pane(review);
  await source(review).focus();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const input = () =>
    host.getByRole("textbox", { name: "Comment", exact: true });
  await input().fill("Original saved comment");
  await host.getByRole("button", { name: "Save comment", exact: true }).click();
  const card = () => host.getByLabel("Draft comment", { exact: true });
  await card().click();
  await input().fill("Carefully rewritten unfinished comment");
  await expect(card()).toHaveCount(0);
  await input().click();
  await expect(input()).toHaveValue("Carefully rewritten unfinished comment");
  await input().press("Escape");
  await expect(input()).toBeVisible();
  await expect(
    host.getByRole("button", { name: "Save comment", exact: true }),
  ).toBeVisible();
  await expect(
    host.getByRole("button", { name: "Cancel comment", exact: true }),
  ).toBeVisible();
  await expect(
    host.getByRole("button", { name: "Send feedback", exact: true }),
  ).toBeDisabled();
  await expect(card()).toHaveCount(0);
  await input().click();
  await expect(input()).toBeFocused();
  await expect(input()).toHaveValue("Carefully rewritten unfinished comment");
  await shell.stop();
  await shell.start();
  const restored = pane(review).getByRole("textbox", {
    name: "Comment",
    exact: true,
  });
  await expect(restored).toHaveValue("Carefully rewritten unfinished comment");
  await pane(review)
    .getByRole("button", { name: "Save comment", exact: true })
    .click();
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText("Carefully rewritten unfinished comment");
  await expect(
    pane(review).getByRole("button", { name: "Send feedback", exact: true }),
  ).toBeEnabled();
});

test("Diff review keeps unchanged context neutral and anchors keyboard comments on removed lines", async ({}, info) => {
  const workspace = await shell.create("Unified diff review");
  const folder = shell.folders[0];
  const file = path.join(folder, "unified.txt");
  const original = Array.from({ length: 30 }, (_, i) => `unchanged ${i + 1}`);
  await writeFile(file, original.join("\n") + "\n");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  execFileSync("git", ["add", "--all"], { cwd: folder, env });
  execFileSync("git", ["commit", "-m", "Invented baseline"], {
    cwd: folder,
    env,
  });
  const next = [...original];
  next[2] = "replacement 3";
  next[25] = "replacement 26";
  await writeFile(file, next.join("\n") + "\n");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const chat = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    chat.id,
  );
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 800),
  );
  const host = pane(review);
  await expect(host.locator(".review-line")).toHaveCount(32);
  const context = host
    .locator('.review-line[data-diff-kind="context"]')
    .filter({ hasText: "unchanged 1" })
    .first();
  await expect(context).toBeVisible();
  expect(
    (await context.textContent())?.trimStart().startsWith("unchanged"),
  ).toBe(false); // Both line-number columns precede the content.
  expect((await context.textContent())?.trimStart()).not.toMatch(/^[+-]/);
  await expect(
    host.locator('.review-line[data-diff-kind="removed"]'),
  ).toHaveCount(2);
  await expect(
    host.locator('.review-line[data-diff-kind="added"]'),
  ).toHaveCount(2);
  await expect(
    host
      .locator('.review-line[data-diff-kind="context"]')
      .filter({ hasText: /unchanged 1$/ }),
  ).toHaveCount(1);
  const canonical = await realpath(file);
  const removed = host.getByRole("button", {
    name: `Old line 3 ${canonical}`,
    exact: true,
  });
  await removed.focus();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const input = host.getByRole("textbox", { name: "Comment", exact: true });
  await expect(input).toBeFocused();
  await input.fill("Removed line needs discussion");
  const editor = removed.locator("+ .review-comment-editor");
  await expect(editor).toContainText("Add comment");
  await shell.page.screenshot({
    path: info.outputPath("unified-diff-comment-open.png"),
  });
  await input.press(`${modifier}+Enter`);
  await expect(host.getByLabel("Draft comment", { exact: true })).toContainText(
    "Removed line needs discussion",
  );
  await expect(removed).toBeFocused();
  expect((await inspect(review)).rounds[0].submission).toBeUndefined();
  const card = removed.locator("+ .review-comment");
  await card.press("Enter");
  await expect(input).toHaveValue("Removed line needs discussion");
  await expect(input).toBeFocused();
  await input.press(`${modifier}+Enter`);
  await expect(card).toBeVisible();
  expect((await card.boundingBox())!.width).toBeLessThan(
    (await removed.boundingBox())!.width,
  );
  await shell.page.screenshot({ path: info.outputPath("unified-diff.png") });
});

test("Diff review highlights Java source while preserving line text and comment anchors", async ({}, info) => {
  const workspace = await shell.create("Java diff review");
  const folder = shell.folders[0];
  const java = path.join(folder, "Example.java");
  const notes = path.join(folder, "notes.txt");
  const oldLine = '    return "before";';
  const newLine = '    return "<img src=x onerror=alert(1)>";';
  const javaSource = (line: string) =>
    [
      "public class Example {",
      "  String message() {",
      line,
      "  }",
      "}",
      "",
    ].join("\n");
  await writeFile(java, javaSource(oldLine));
  await writeFile(notes, "public return before\n");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  execFileSync("git", ["add", "--all"], { cwd: folder, env });
  execFileSync("git", ["commit", "-m", "Invented baseline"], {
    cwd: folder,
    env,
  });
  await writeFile(java, javaSource(newLine));
  await writeFile(notes, "public return after\n");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const chat = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    chat.id,
  );
  const host = pane(review);
  const javaPath = await realpath(java);
  const added = host.getByRole("button", {
    name: `New line 3 ${javaPath}`,
    exact: true,
  });
  const removed = host.getByRole("button", {
    name: `Old line 3 ${javaPath}`,
    exact: true,
  });
  const context = host.getByRole("button", {
    name: `New line 1 ${javaPath}`,
    exact: true,
  });
  const plainText = host.getByRole("button", {
    name: `New line 1 ${await realpath(notes)}`,
    exact: true,
  });
  await expect(added).toBeVisible();
  const column = (line: Locator) =>
    line.locator(".review-git-text").evaluate((text) => {
      const sel = window.getSelection()!;
      if (!sel.isCollapsed || !text.contains(sel.focusNode)) return -1;
      const prefix = document.createRange();
      prefix.selectNodeContents(text);
      prefix.setEnd(sel.focusNode!, sel.focusOffset);
      return prefix.toString().length;
    });
  const keyword = context.locator(".hljs-keyword").first();
  await keyword.click();
  await expect(context).toBeFocused();
  expect(await column(context)).toBe(3);
  await shell.page.keyboard.press("ArrowRight");
  expect(await column(context)).toBe(4);
  await shell.page.keyboard.press("Shift+ArrowLeft");
  expect(await shell.page.evaluate(() => getSelection()?.toString())).toBe("l");
  await shell.page.keyboard.press("ArrowRight");
  await shell.page.keyboard.press("X");
  await expect(keyword).toHaveText("public");
  await expect(context).toHaveCSS("outline-style", "none");
  await expect(context).not.toHaveCSS("background-color", "rgb(48, 69, 99)");
  await shell.page.mouse.move(0, 0);
  await shell.page.screenshot({
    path: info.outputPath("java-diff.png"),
    caret: "initial",
  });
  await shell.page.keyboard.press("ArrowDown");
  await shell.page.keyboard.press("ArrowDown");
  expect(await column(removed)).toBe(4);
  await shell.page.keyboard.press("Shift+ArrowDown");
  expect(await column(added)).toBe(4);
  await expect(added).toHaveCSS("background-color", "rgb(48, 69, 99)");
  await added.locator(".hljs-keyword").click();
  await expect(removed).toHaveAttribute("aria-pressed", "false");
  await expect(added).toHaveAttribute("aria-pressed", "true");
  await expect(added).not.toHaveCSS("background-color", "rgb(48, 69, 99)");
  await keyword.dragTo(removed.locator(".hljs-keyword"));
  expect(await shell.page.evaluate(() => getSelection()?.toString())).toContain(
    "message()",
  );
  await keyword.click();
  expect(await column(context)).toBe(3);
  await shell.page.keyboard.press("ArrowRight");
  await shell.page.keyboard.press("ArrowRight");
  for (let i = 0; i < 4; i++) await shell.page.keyboard.press("ArrowDown");
  await shell.page.keyboard.press("ArrowUp");
  expect(await column(added)).toBe(5);
  await expect(added).toHaveAttribute("data-diff-kind", "added");
  await expect(removed).toHaveAttribute("data-diff-kind", "removed");
  await expect(context).toHaveAttribute("data-diff-kind", "context");
  await expect(added.locator(".hljs-keyword")).toHaveText("return");
  await expect(added.locator(".hljs-string")).toHaveText(
    '"<img src=x onerror=alert(1)>"',
  );
  await expect(removed.locator(".hljs-keyword")).toHaveText("return");
  await expect(context.locator(".hljs-keyword")).toHaveText([
    "public",
    "class",
  ]);

  await expect(host.locator(".review-line img")).toHaveCount(0);
  expect(await added.textContent()).toBe("+        3  " + newLine);
  expect(await removed.textContent()).toBe("-   3       " + oldLine);
  expect(
    await added.evaluate((line) => {
      const selection = window.getSelection()!;
      selection.selectAllChildren(line);
      const selected = selection.toString();
      selection.removeAllRanges();
      return selected;
    }),
  ).toBe(newLine);
  await removed.focus();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const input = host.getByRole("textbox", { name: "Comment", exact: true });
  await expect(input).toBeFocused();
  await input.fill("Removed return value");
  await input.press(`${modifier}+Enter`);
  await expect(host.getByLabel("Draft comment", { exact: true })).toContainText(
    "Removed return value",
  );
  await expect(removed).toBeFocused();
  await shell.page
    .getByRole("tree", { name: "Review files" })
    .getByRole("treeitem", { name: "notes.txt", exact: true })
    .click();
  await expect(plainText).toBeVisible();
  await expect(plainText.locator(".review-git-text span")).toHaveCount(0);
});

test("Git Review resizes around deeply nested filenames without crowding the diff", async ({}, info) => {
  const workspace = await shell.create("Deep review paths");
  const folder = shell.folders[0];
  const nested = path.join(
    folder,
    "src",
    "client",
    "transport",
    "handlers",
    "scheduled",
    "retry",
    "policies",
    "defaults",
    "request",
    "rules",
    "common",
    "shared",
  );
  const name = "retry-policy-for-ordinary-requests.ts";
  const file = path.join(nested, name);
  await mkdir(nested, { recursive: true });
  await writeFile(file, "export const retries = 1;\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: folder,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
  git("init");
  git("add", "--all");
  git("commit", "-m", "Invented baseline");
  await writeFile(file, "export const retries = 3;\n");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const origin = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    origin.id,
  );
  const host = pane(review);
  const tree = host.getByRole("tree", { name: "Review files" });
  const row = tree.getByRole("treeitem", { name, exact: true });
  const label = row.locator(".tree-label");
  const filter = host.getByRole("radiogroup", { name: "Review file filter" });
  const separator = host.getByRole("separator", {
    name: "Resize review files",
  });
  const workbench = host.locator(".review-workbench");
  const list = host.locator(".review-files-panel");
  const diff = host.locator(".review-source-area");
  const width = (node: Locator) =>
    node.evaluate((item) => item.getBoundingClientRect().width);
  const checkIndent = async (tree: Locator) => {
    await expect(
      tree.getByRole("treeitem", { name: "src", exact: true }),
    ).toHaveCSS("padding-left", "24px");
    const deepRow = tree.getByRole("treeitem", { name, exact: true });
    await expect(deepRow).toBeVisible();
    const guides = await tree
      .locator(".file-children:visible")
      .evaluateAll((nodes) =>
        [
          ...new Set(
            nodes.map((node) =>
              parseFloat(getComputedStyle(node, "::before").left),
            ),
          ),
        ].sort((a, b) => a - b),
      );
    expect(guides.length).toBeGreaterThanOrEqual(2);
    expect(guides).toEqual(guides.map((_, index) => (index + 1) * 16));
    await expect(deepRow).toHaveCSS("padding-left", `${guides.at(-1)! + 8}px`);
  };
  const dragSeparator = async (delta: number) => {
    const bounds = (await separator.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + 40;
    await shell.page.mouse.move(x, y);
    await shell.page.mouse.down();
    await shell.page.mouse.move(x + delta, y);
    await shell.page.mouse.up();
  };
  const windowSize = (w: number) =>
    shell.app!.evaluate(({ BrowserWindow }, width) => {
      BrowserWindow.getAllWindows()[0].setContentSize(width, 795);
    }, w);

  await windowSize(760);
  await expect(row).toBeVisible();
  await checkIndent(tree);
  await expect(label).toBeInViewport();
  await expect(row).toHaveAttribute("title", file);
  await shell.page.screenshot({
    path: info.outputPath("review-files-narrow.png"),
  });
  await row.press("Home");
  await expect(tree.getByRole("treeitem").first()).toBeFocused();
  await expect(
    tree.getByRole("treeitem").first().locator(".tree-label"),
  ).toBeInViewport();
  await shell.page.keyboard.press("End");
  await expect(row).toBeFocused();
  await expect(label).toBeInViewport();
  await tree.evaluate((list) => (list.scrollLeft = list.scrollWidth));
  await expect(label).toBeInViewport();
  await shell.page.screenshot({
    path: info.outputPath("review-files-scrolled.png"),
  });
  await expect(row.locator(".file-status")).toBeInViewport();
  await expect(row.locator(".file-status")).toHaveText("M");
  await expect(label).toHaveAttribute("title", file);
  await expect(tree).toHaveJSProperty("scrollLeft", 0);
  await expect(separator).toBeVisible();
  const narrowWidth = await width(list);
  await separator.press("Home");
  await expect.poll(() => width(list)).toBe(160);
  await separator.press("End");
  await expect.poll(() => width(list)).toBe(narrowWidth);
  expect(await width(diff)).toBeGreaterThan((await width(workbench)) * 0.44);
  await row.press("Enter");
  await expect(
    host.getByRole("region", { name: "Review content" }),
  ).toContainText("export const retries = 3;");

  await windowSize(1280);
  await expect.poll(() => width(workbench)).toBeGreaterThan(600);
  await separator.press("Home");
  const oldWidth = await width(list);
  await separator.press("ArrowRight");
  await expect.poll(() => width(list)).toBe(oldWidth + 16);
  await dragSeparator(160);
  await expect.poll(() => width(list)).toBeGreaterThan(oldWidth + 100);
  await checkIndent(tree);
  await filter.getByRole("radio", { name: "All files" }).check();
  await checkIndent(tree);
  await expect(row).toHaveAttribute("aria-selected", "true");
  await expect(row).toHaveAttribute("title", file);
  const expandedWidth = await width(list);
  await separator.focus();
  await shell.page.screenshot({
    path: info.outputPath("review-files-expanded.png"),
  });
  const toggle = host.getByRole("button", {
    name: "Review files",
    exact: true,
  });
  await toggle.click();
  await expect(separator).toBeHidden();
  await toggle.click();
  await expect(separator).toBeVisible();
  await expect.poll(() => width(list)).toBe(expandedWidth);
  await windowSize(760);
  await expect.poll(() => width(list)).toBeLessThan(expandedWidth);
  expect(await width(diff)).toBeGreaterThan((await width(workbench)) * 0.44);
  await windowSize(1280);
  await expect.poll(() => width(list)).toBe(expandedWidth);
  await row.focus();
  await shell.page.getByRole("button", { name: "Toggle split view" }).click();
  await expect.poll(() => width(workbench)).toBeGreaterThan(1150);
  await dragSeparator(300);
  await checkIndent(tree);
  await expect(label).toBeInViewport({ ratio: 1 });
  await shell.page.screenshot({
    path: info.outputPath("review-files-full.png"),
  });

  await shell.page
    .getByRole("button", { name: "Toggle files", exact: true })
    .click();
  const files = shell.page.getByRole("tree", { name: "File tree" });
  for (const directory of path.relative(folder, nested).split(path.sep)) {
    await files.getByRole("treeitem", { name: directory, exact: true }).click();
  }
  const projectSeparator = shell.page.getByRole("separator", {
    name: "Resize files",
    exact: true,
  });
  const projectRow = files.getByRole("treeitem", { name, exact: true });
  const projectLabel = projectRow.locator(".tree-label");
  await expect(projectRow).toHaveAccessibleDescription("Modified");
  await expect(row).toHaveAccessibleDescription("Modified");
  await expect(
    files.getByRole("treeitem", { name: "shared", exact: true }),
  ).toHaveAccessibleDescription("Contains changed files");
  await projectSeparator.press("Home");
  await separator.press("Home");
  await expect.poll(() => width(files)).toBe(160);
  await expect.poll(() => width(list)).toBe(160);
  await checkIndent(files);
  await checkIndent(tree);
  expect(await width(label)).toBe(await width(projectLabel));
  expect(await width(label)).toBeGreaterThan(50);
  await projectRow.press("Home");
  await shell.page.keyboard.press("End");
  await expect(files.getByRole("treeitem").last()).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("files-comparison-narrow.png"),
  });
  await projectSeparator.press("End");
  await separator.press("End");
  await checkIndent(files);
  await checkIndent(tree);
  await shell.page.screenshot({
    path: info.outputPath("files-comparison.png"),
  });
});

test("Git Review has a snapshot file tree independent from workspace files", async ({}, info) => {
  const workspace = await shell.create("Separate review and workspace trees");
  const folder = shell.folders[0];
  const changed = path.join(folder, "app.txt");
  const unchanged = path.join(folder, "readme.txt");
  const nested = path.join(folder, "transport", "retry");
  const nestedFile = path.join(nested, "policy.txt");
  await mkdir(nested, { recursive: true });
  await writeFile(changed, "Original setting\nRetained context\n");
  await writeFile(unchanged, "Saved guide\n");
  await writeFile(nestedFile, "Original retry\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: folder,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
  git("init");
  git("add", "--all");
  git("commit", "-m", "Invented tree baseline");
  await writeFile(
    changed,
    "Reviewed setting\nAdded setting\nRetained context\n",
  );
  await writeFile(nestedFile, "Reviewed retry\n");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const origin = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    origin.id,
  );
  await writeFile(unchanged, "Live workspace guide\n");
  const host = pane(review);
  const mode = host.getByLabel("Review file filter");
  const tree = host.getByRole("tree", { name: "Review files" });
  const toggle = host.getByRole("button", {
    name: "Review files",
    exact: true,
  });
  const workspaceTree = shell.page.getByRole("tree", { name: "File tree" });
  const content = host.getByRole("region", { name: "Review content" });
  const folderRow = tree.getByRole("treeitem", {
    name: "transport",
    exact: true,
  });
  await expect(mode.getByRole("radio", { name: "Changed" })).toBeChecked();
  await expect(tree.getByRole("treeitem", { name: "readme.txt" })).toHaveCount(
    0,
  );
  // The chosen file may reveal its branch automatically. Collapse it to check
  // the containing folder status independent of its rendered descendants.
  if ((await folderRow.getAttribute("aria-expanded")) === "true")
    await folderRow.click();
  await expect(folderRow).toHaveAttribute("aria-expanded", "false");
  await expect(folderRow).toHaveAccessibleDescription("Contains changed files");
  await shell.page.screenshot({
    path: info.outputPath("review-dedicated-tree-changed.png"),
  });

  await mode.getByRole("radio", { name: "All files" }).check();
  await tree.getByRole("treeitem", { name: "readme.txt", exact: true }).click();
  await expect(
    content.getByRole("button", { name: /New line 1 .*readme\.txt/ }),
  ).toHaveText(/Saved guide/);
  await mode.getByRole("radio", { name: "Changed" }).check();
  await expect(tree.getByRole("treeitem", { name: "readme.txt" })).toHaveCount(
    0,
  );
  await expect(
    content.getByRole("button", { name: /New line 1 .*readme\.txt/ }),
  ).toHaveText(/Saved guide/);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(tree).toBeHidden();
  await host.getByRole("button", { name: "Previous changed file" }).click();
  await expect(
    host.getByRole("heading", { name: "app.txt", exact: true }),
  ).toBeVisible();
  await expect(
    host.getByRole("status", { name: "Changed file 2 of 2" }),
  ).toHaveText("2/2");
  await expect(
    host.getByRole("button", { name: "Next changed file" }),
  ).toBeDisabled();
  await expect(
    host.getByRole("combobox", { name: "Round", exact: true }),
  ).toHaveValue(review.roundId);
  await expect(host.getByText(/^Feedback to /)).toBeVisible();
  const inline = host.getByRole("radio", { name: "Inline", exact: true });
  const split = host.getByRole("radio", { name: "Split", exact: true });
  await expect(inline).toBeChecked();
  await inline.press("ArrowRight");
  await expect(split).toBeChecked();
  const old = content.getByRole("button", { name: /Old line 1 .*app\.txt/ });
  const updated = content.getByRole("button", {
    name: /New line 1 .*app\.txt/,
  });
  const added = content.getByRole("button", { name: /New line 2 .*app\.txt/ });
  await expect(
    old
      .locator("..")
      .locator("..")
      .getByRole("button", { name: /New line 1 .*app\.txt/ }),
  ).toBeVisible();
  await expect(
    added
      .locator("..")
      .locator("..")
      .getByRole("button", { name: /^Old line/ }),
  ).toHaveCount(0);
  await expect(
    content.getByRole("button", { name: /Old line 2 .*app\.txt/ }),
  ).toHaveText(/Retained context/);
  await expect(
    content.getByRole("button", { name: /New line 3 .*app\.txt/ }),
  ).toHaveText(/Retained context/);
  await old.focus();
  await old.press("ArrowRight");
  await expect(updated).toBeFocused();
  await updated.press("Shift+ArrowDown");
  await expect(added).toBeFocused();
  await added.press(`${modifier}+Shift+M`);
  const annotation = host.getByRole("textbox", { name: "Comment" });
  await annotation.fill("Name both new lines");
  await annotation.press(`${modifier}+Enter`);
  await expect(
    added.locator("..").getByLabel("Draft comment", { exact: true }),
  ).toHaveText(/Name both new lines/);
  await expect(
    added
      .locator("..")
      .getByLabel("Draft comment", { exact: true })
      .locator("blockquote"),
  ).toHaveCount(0);

  await old.focus();
  await old.locator(".review-git-text").evaluate((text) => {
    const node = text.firstChild!;
    window.getSelection()!.setBaseAndExtent(node, 0, node, "Original".length);
  });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const editor = host.locator(".review-comment-editor");
  await expect(editor.locator("blockquote")).toHaveText("Original");
  await expect(editor.getByRole("button", { name: "Save comment" })).toHaveText(
    "Save",
  );
  await annotation.fill("Preserve the exact old phrase");
  await annotation.press(`${modifier}+Enter`);
  const oldCard = host
    .getByLabel("Draft comment", { exact: true })
    .filter({ hasText: "Preserve the exact old phrase" });
  await expect(
    old.locator("..").getByLabel("Draft comment", { exact: true }),
  ).toContainText("Preserve the exact old phrase");
  await expect(oldCard.locator("blockquote")).toHaveText("Original");
  await expect(oldCard.locator("blockquote + p")).toHaveText(
    "Preserve the exact old phrase",
  );
  await expect
    .poll(() =>
      shell.page.evaluate(() =>
        Array.from(CSS.highlights.get("cod-review-git-anchor") ?? [], (range) =>
          range.toString(),
        ),
      ),
    )
    .toContain("Original");
  await shell.page.screenshot({
    path: info.outputPath("review-split-short-file.png"),
  });
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1080, 900),
  );
  const splitSource = content.locator(".review-split-source");
  const viewport = host.locator(".review-source-area");
  const [splitBox, viewportBox] = await Promise.all([
    splitSource.boundingBox(),
    viewport.boundingBox(),
  ]);
  expect(splitBox!.x + splitBox!.width).toBeLessThanOrEqual(
    viewportBox!.x + viewportBox!.width,
  );
  expect(
    Math.abs(
      splitBox!.y + splitBox!.height - viewportBox!.y - viewportBox!.height,
    ),
  ).toBeLessThanOrEqual(1);
  await shell.page.screenshot({
    path: info.outputPath("review-split-narrow.png"),
  });
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 795),
  );
  await expect(split).toBeChecked();
  await inline.click();
  await expect(content.locator(".review-split-source")).toHaveCount(0);
  await expect(
    host
      .getByLabel("Draft comment", { exact: true })
      .filter({ hasText: "Name both new lines" }),
  ).toHaveText(/Name both new lines/);
  await expect(oldCard.locator("blockquote")).toHaveText("Original");
  await oldCard.focus();
  await oldCard.press("Space");
  await expect(annotation).toHaveValue("Preserve the exact old phrase");
  const closeEditor = editor.getByRole("button", { name: "Cancel comment" });
  await expect(closeEditor).toHaveText("Cancel");
  await closeEditor.click();
  await expect(oldCard).toBeFocused();
  await oldCard
    .getByText("Preserve the exact old phrase", { exact: true })
    .click();
  await expect(annotation).toHaveValue("Preserve the exact old phrase");
  await expect(oldCard).toHaveCount(0);
  await shell.page.screenshot({
    path: info.outputPath("review-edit-fragment.png"),
  });
  await closeEditor.click();

  await shell.page
    .getByRole("button", { name: "Toggle files", exact: true })
    .click();
  await expect(workspaceTree).toBeVisible();
  await workspaceTree
    .getByRole("treeitem", { name: "readme.txt", exact: true })
    .click();
  await expect(
    shell.page
      .getByRole("region", { name: "File pane readme.txt" })
      .locator(".file-editor"),
  ).toHaveValue("Live workspace guide\n");
  await shell.page
    .locator(`[role=tab][data-tab-id="${review.paneId}"]`)
    .click();
  await expect(
    host.getByRole("heading", { name: "app.txt", exact: true }),
  ).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(tree).toBeVisible();
  await expect(workspaceTree).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("review-separate-trees.png"),
  });
  expect(
    new Set(
      await shell.page
        .locator('[role="group"][id^="file-group-"]')
        .evaluateAll((groups) => groups.map((group) => group.id)),
    ).size,
  ).toBe(await shell.page.locator('[role="group"][id^="file-group-"]').count());
  await split.click();
  await shell.cli(
    "pane",
    "close",
    "--workspace",
    workspace,
    "--id",
    review.paneId,
  );
  const reopened = await shell.cli<Opened>(
    "review",
    "show",
    "--id",
    review.reviewId,
  );
  const reopenedHost = pane(reopened);
  const preservedColumn = reopenedHost
    .getByRole("button", { name: /Old line 1 .*app\.txt/ })
    .locator("..");
  const persisted = preservedColumn.getByLabel("Draft comment", {
    exact: true,
  });
  await expect(persisted.locator("blockquote")).toHaveText("Original");
  await expect(persisted.locator("blockquote + p")).toHaveText(
    "Preserve the exact old phrase",
  );
  await persisted.getByRole("button", { name: "Delete comment" }).click();
  await expect(persisted).toHaveCount(0);
  await expect(
    reopenedHost.getByRole("button", { name: /Old line 1 .*app\.txt/ }),
  ).toBeFocused();
});

test("Whole-file Git review uses frozen contents and sends changed and unchanged anchors together", async ({}, info) => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Whole-file review");
  const folder = shell.folders[0];
  const canonical = await realpath(folder);
  await mkdir(path.join(folder, "src"));
  const changed = path.join(folder, "src", "aaa.js");
  const untouched = path.join(folder, "src", "bbb.js");
  const later = path.join(folder, "src", "ccc.js");
  const removed = path.join(folder, "000-deleted.txt");
  const before = Array.from(
    { length: 25 },
    (_, index) => `// retained line ${index + 1}`,
  );
  await writeFile(changed, before.join("\n") + "\n");
  await writeFile(untouched, "export const original = 42;\n");
  await writeFile(later, before.join("\n") + "\n");
  await writeFile(removed, "The removed source\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: folder,
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
  git("add", "--all");
  git("commit", "-m", "Invented baseline");
  const after = [...before];
  after[2] = "export const savedChange = 43;";
  await writeFile(changed, after.join("\n") + "\n");
  const laterLines = [...before];
  laterLines[23] = "export const lateChange = 44;";
  await writeFile(later, laterLines.join("\n") + "\n");
  await unlink(removed);
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const origin = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    origin.id,
  );
  await writeFile(changed, "// live file changed after review opened\n");
  await writeFile(untouched, "export const live = 444;\n");

  const host = pane(review);
  const tree = shell.page.getByRole("tree", { name: "Review files" });
  const file = (name: string) =>
    tree.getByRole("treeitem", { name, exact: true });
  const line = (relative: string, number: number, side = "New") =>
    host.getByRole("button", {
      name: `${side} line ${number} ${path.join(canonical, relative)}`,
      exact: true,
    });
  await expect(file("aaa.js")).toHaveAttribute("aria-selected", "true");
  await expect(line("src/aaa.js", 25)).toHaveText(/retained line 25/);
  await expect(line("src/aaa.js", 3)).toHaveText(/savedChange = 43/);
  await expect(file("bbb.js")).toHaveCount(0);
  await file("aaa.js").focus();
  await shell.page.screenshot({
    path: info.outputPath("whole-git-review-changed.png"),
  });
  await host
    .getByLabel("Review file filter")
    .getByRole("radio", { name: "All files" })
    .check();
  const add = async (target: Locator, body: string) => {
    await target.focus();
    await shell.page.keyboard.press(`${modifier}+Shift+M`);
    const input = host.getByRole("textbox", { name: "Comment", exact: true });
    await expect(input).toBeFocused();
    await input.fill(body);
    await input.press(`${modifier}+Alt+ArrowDown`);
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(body);
    await input.press(`${modifier}+Enter`);
    await expect(
      host
        .getByLabel("Draft comment", { exact: true })
        .filter({ hasText: body }),
    ).toBeVisible();
  };
  const next = `${modifier}+Alt+ArrowDown`;
  const previous = `${modifier}+Alt+ArrowUp`;
  const firstLine = line("src/aaa.js", 3, "Old");
  const laterLine = line("src/ccc.js", 24, "Old");
  const deletedLine = line("000-deleted.txt", 1, "Old");
  const nextButton = host.getByRole("button", { name: "Next changed file" });
  const previousButton = host.getByRole("button", {
    name: "Previous changed file",
  });
  const tooltip = shell.page.getByRole("tooltip");

  await add(line("src/aaa.js", 3), "Discuss the saved addition");
  await nextButton.hover();
  await expect(tooltip).toHaveText("Next changed file");
  await expect(tooltip.locator("kbd")).toBeHidden();
  await shell.page.screenshot({
    path: info.outputPath("review-next-file-tooltip.png"),
  });
  await expect(
    host.getByRole("button", { name: "Next change in file" }),
  ).toBeDisabled();
  await host.getByRole("button", { name: /^Change 1 of 1/ }).click();
  await expect(firstLine).toHaveAttribute("aria-pressed", "true");
  await firstLine.focus();
  await shell.page.keyboard.press(previous);
  await expect(firstLine).toBeFocused();
  await expect(previousButton).toBeDisabled();

  async function holdLaterSource() {
    await shell.app!.evaluate(
      ({ ipcMain }, file) => {
        const handlers = (
          ipcMain as unknown as {
            _invokeHandlers: Map<string, (...args: any[]) => unknown>;
          }
        )._invokeHandlers;
        const invoke = handlers.get("cod:invoke")!;
        let release: (() => void) | undefined;
        ipcMain.removeHandler("cod:invoke");
        ipcMain.handle("cod:invoke", (event, request) => {
          if (request.op !== "review.file-source" || request.path !== file)
            return invoke(event, request);
          return new Promise((resolve) => {
            release = () => resolve(invoke(event, request));
          });
        });
        Object.assign(globalThis, {
          releaseReviewSource: () => {
            ipcMain.removeHandler("cod:invoke");
            ipcMain.handle("cod:invoke", invoke);
            const pending = !!release;
            release?.();
            return pending;
          },
        });
      },
      path.join(canonical, "src", "ccc.js"),
    );
    return () =>
      shell.app!.evaluate(() =>
        (
          globalThis as unknown as { releaseReviewSource: () => boolean }
        ).releaseReviewSource(),
      );
  }

  const loadingSource = host.getByText("Loading saved source…");
  let release = await holdLaterSource();
  await file("aaa.js").focus();
  await shell.page.keyboard.press(next);
  await expect(loadingSource).toBeVisible();
  await shell.page.keyboard.press("ArrowDown");
  await expect(file("bbb.js")).toBeFocused();
  expect(await release()).toBe(true);
  await expect(laterLine).toHaveAttribute("aria-pressed", "true");
  await expect(file("bbb.js")).toBeFocused();

  await shell.page.keyboard.press(previous);
  await expect(firstLine).toBeFocused();
  release = await holdLaterSource();
  await shell.page.keyboard.press(next);
  await expect(loadingSource).toBeVisible();
  await shell.page.keyboard.press(next);
  await expect(deletedLine).toBeFocused();
  expect(await release()).toBe(true);
  await expect(deletedLine).toBeFocused();
  await shell.page.keyboard.press(previous);
  await expect(laterLine).toBeFocused();
  await shell.page.keyboard.press(previous);
  await expect(firstLine).toBeFocused();

  await file("aaa.js").focus();
  await shell.page.keyboard.press(next);
  await expect(laterLine).toBeFocused();
  await expect(laterLine).toHaveAttribute("aria-pressed", "true");
  await tabTo(shell.page, previousButton);
  await expect(tooltip).toHaveText("Previous changed file");
  await expect(tooltip.locator("kbd")).toBeHidden();
  const previousTip = (await tooltip.boundingBox())!;
  expect(previousTip.x).toBeGreaterThan(0);
  expect(previousTip.height).toBeLessThan(32);
  await shell.page.screenshot({
    path: info.outputPath("review-previous-file-tooltip.png"),
  });
  await laterLine.focus();
  await shell.page.screenshot({
    path: info.outputPath("whole-git-review-keyboard.png"),
  });
  await shell.page.keyboard.press(next);
  await expect(deletedLine).toBeFocused();
  await expect(deletedLine).toHaveText(/removed source/);
  await expect(
    host.getByRole("button", { name: "Open File", exact: true }),
  ).toBeDisabled();
  await expect(file("000-deleted.txt")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await shell.page.keyboard.press(next);
  await expect(deletedLine).toBeFocused();
  await expect(nextButton).toBeDisabled();
  await file("000-deleted.txt").focus();
  await shell.page.keyboard.press(previous);
  await expect(laterLine).toBeFocused();
  await shell.command("Previous Git change");
  await expect(firstLine).toBeFocused();

  await shell.command("Keyboard shortcuts");
  const shortcuts = shell.page.getByRole("dialog", {
    name: "Keyboard shortcuts",
  });
  await shortcuts
    .getByRole("textbox", { name: "Search shortcuts" })
    .fill("Git change");
  await expect(
    shortcuts.getByText("Next Git change", { exact: true }),
  ).toBeVisible();
  await expect(
    shortcuts.getByText("Previous Git change", { exact: true }),
  ).toBeVisible();
  await expect(shortcuts.getByText("Git Review", { exact: true })).toHaveCount(
    2,
  );
  await writeFile(
    path.join(shell.data, "keymap.json"),
    JSON.stringify({ "review.nextChange": ["Mod+Shift+Down"] }),
  );
  await expect(
    shortcuts
      .locator(".shortcut-row")
      .filter({ hasText: "Next Git change" })
      .locator("kbd"),
  ).toContainText(/(?:Shift|⇧).*↓/);
  await shell.page.keyboard.press("Escape");
  await expect(firstLine).toBeFocused();

  await firstLine.focus();
  await shell.page.keyboard.press(next);
  await expect(file("aaa.js")).toHaveAttribute("aria-selected", "true");
  await expect(laterLine).toHaveCount(0);
  await shell.page.keyboard.press(`${modifier}+Shift+ArrowDown`);
  await expect(laterLine).toBeFocused();

  await file("aaa.js").focus();
  await file("aaa.js").press("ArrowDown");
  await expect(file("bbb.js")).toBeFocused();
  await file("bbb.js").press("Enter");
  await expect(file("bbb.js")).toHaveAttribute("aria-selected", "true");
  await expect(line("src/bbb.js", 1)).toHaveText(/original = 42/);
  await previousButton.click();
  await expect(line("src/aaa.js", 3, "Old")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await file("bbb.js").click();
  await nextButton.click();
  await expect(line("src/ccc.js", 24, "Old")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await file("bbb.js").click();
  await file("ccc.js").click();
  await expect(line("src/ccc.js", 24, "Old")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(line("src/ccc.js", 1)).toHaveText(/retained line 1/);
  await file("bbb.js").click();
  await add(line("src/bbb.js", 1), "Name the original constant");
  const source = host.locator(".review-git-source");
  expect((await source.boundingBox())!.height).toBeGreaterThan(120);
  await shell.page.screenshot({
    path: info.outputPath("whole-git-review-unchanged.png"),
  });
  const round = (await inspect(review)).rounds[0];
  expect(round.commentCount).toBe(2);
  await host
    .getByRole("button", { name: "Send feedback", exact: true })
    .click();
  await expect
    .poll(async () => Boolean((await inspect(review)).rounds[0].submission))
    .toBe(true);
  const envelope = JSON.parse(
    (await inspect(review)).rounds[0].submission!.envelope,
  );
  expect(envelope.comments).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        quote: "export const savedChange = 43;",
        anchor: expect.objectContaining({ startLine: 3, side: "new" }),
      }),
      expect.objectContaining({
        quote: "export const original = 42;",
        anchor: expect.objectContaining({ startLine: 1, side: "new" }),
      }),
    ]),
  );
  await expect.poll(async () => (await shell.prompts()).length).toBe(1);
});

test("Diff review headings keep paths and revision labels compact in a narrow pane", async ({}, info) => {
  const workspace = await shell.create("Compact diff review");
  const folder = shell.folders[0];
  const canonical = await realpath(folder);
  const same = "model.txt";
  const dir = "collection-" + "nested".repeat(23);
  const old = `${dir}/old report.txt`;
  const next = `${dir}/renamed report.txt`;
  const branch = "review-" + "revision".repeat(20);
  const namedRevision = `refs/heads/${branch}`;
  const previousLines = Array.from({ length: 24 }, (_, i) => `item ${i + 1}`);
  await mkdir(path.join(folder, dir));
  await writeFile(path.join(folder, old), previousLines.join("\n") + "\n");
  await writeFile(path.join(folder, same), "Original value\n");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: folder,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    }).trim();
  git("add", "--all");
  git("commit", "-m", "Invented baseline");
  const base = git("rev-parse", "HEAD");
  git("mv", old, next);
  const updatedLines = [...previousLines];
  updatedLines[2] = "changed item 3";
  await writeFile(path.join(folder, next), updatedLines.join("\n") + "\n");
  await writeFile(path.join(folder, same), "Modified value\n");
  git("add", "--all");
  git("commit", "-m", "Invented changes");
  const head = git("rev-parse", "HEAD");
  git("update-ref", namedRevision, head);
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const origin = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--base",
    base,
    "--head",
    namedRevision,
    "--conversation",
    origin.id,
  );
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(760, 680),
  );
  const host = pane(review);
  const content = host.getByRole("region", {
    name: "Review content",
    exact: true,
  });
  const headings = host
    .locator(".review-file-header")
    .getByRole("heading", { level: 3 });
  await expect(headings).toHaveCount(1);
  const tree = shell.page.getByRole("tree", { name: "Review files" });
  await tree.getByRole("treeitem", { name: same, exact: true }).click();
  const regular = headings.filter({ hasText: /^model\.txt$/ });
  await expect(regular).toHaveText(same);
  await expect(regular).toHaveAccessibleDescription(path.join(canonical, same));
  expect(
    await regular.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeLessThanOrEqual(1);
  await tree
    .getByRole("treeitem", { name: "renamed report.txt", exact: true })
    .click();
  const renamed = headings.filter({ hasText: "renamed report.txt" });
  const fullRename = `${path.join(canonical, old)} → ${path.join(canonical, next)}`;
  await expect(renamed).toHaveAttribute("title", fullRename);
  await expect(renamed).toHaveAccessibleDescription(fullRename);
  const comparison = content.locator(".review-diff-comparison");
  const fullRevisions = `${base} → ${namedRevision} (${head})`;
  await expect(comparison).toHaveText(`${base.slice(0, 12)} → ${branch}`);
  await expect(comparison).toHaveAttribute("title", fullRevisions);
  await expect(comparison).toHaveAccessibleDescription(fullRevisions);
  await expect
    .poll(async () => (await host.boundingBox())!.width)
    .toBeLessThan(390);
  await expect(renamed).toBeVisible();
  for (const label of [comparison]) {
    expect(
      await label.evaluate((node) => node.scrollWidth - node.clientWidth),
    ).toBeLessThanOrEqual(1);
  }
  for (const part of [
    comparison.locator("span").first(),
    comparison.locator("span").last(),
  ]) {
    await expect(part).toBeVisible();
    expect((await part.boundingBox())!.width).toBeGreaterThan(50);
  }
  await host.screenshot({
    path: info.outputPath("compact-diff-headings-narrow.png"),
  });

  const removed = content.getByRole("button", {
    name: `Old line 3 ${path.join(canonical, old)}`,
    exact: true,
  });
  await removed.focus();
  await removed.press(`${modifier}+Shift+M`);
  const input = host.getByRole("textbox", { name: "Comment", exact: true });
  await input.fill("Old path remains anchored");
  await input.press(`${modifier}+Enter`);
  await expect(removed.locator("+ .review-comment")).toContainText(
    "Old path remains anchored",
  );
  await expect(removed).toBeFocused();
  expect((await inspect(review)).rounds[0].submission).toBeUndefined();
});

for (const feedback of [false, true])
  test(`Narrow review toolbar keeps ${feedback ? "Send feedback" : "Approve"} visible through keyboard, resizing and restart`, async ({}, info) => {
    await shell.startManagedCodex();
    const workspace = await shell.create("Invented compact review");
    const origin = await shell.newChat(workspace, "codex");
    const name = (
      "Invented long origin " + "with readable review context ".repeat(9)
    ).slice(0, 240);
    await shell.cli(
      "conversation",
      "rename",
      "--id",
      origin.id,
      "--name",
      name,
    );
    const review = await open(workspace);
    const label = feedback ? "Send feedback" : "Approve";
    const host = () => pane(review);
    const primary = () =>
      host().getByRole("button", { name: label, exact: true });
    const round = () =>
      host().getByRole("combobox", { name: "Round", exact: true });
    const preview = () => host().locator("[data-preview-toggle]");
    const resize = async (width: number, size: number) => {
      await shell.app!.evaluate(
        ({ BrowserWindow }, width) =>
          BrowserWindow.getAllWindows()[0].setContentSize(width, 700),
        width,
      );
      await shell.cli(
        "settings",
        "update",
        "--values",
        JSON.stringify({ "ui.fontSize": size }),
      );
      await expect
        .poll(() => shell.page.evaluate(() => innerWidth))
        .toBe(width);
      await expect
        .poll(() =>
          primary().evaluate((node) => getComputedStyle(node).fontSize),
        )
        .toBe(`${size}px`);
    };
    const fit = async (phase: string, compact = false) => {
      await expect(primary()).toBeVisible();
      await expect(host().locator(".review-change-controls")).toBeHidden();
      await expect(round()).toHaveValue(review.roundId);
      await expect(host().locator(".review-origin")).toContainText(name);
      await expect(host().locator(".review-origin")).toHaveAttribute(
        "title",
        `Feedback to ${name}`,
      );
      const geometry = await host()
        .locator(".review-header")
        .evaluate((header) => {
          const pane = header.parentElement!.getBoundingClientRect();
          const controls = Array.from(
            header.querySelectorAll<HTMLElement>("button, select"),
          )
            .filter((control) => !control.closest("[hidden], select > button"))
            .map((control) => {
              const box = control.getBoundingClientRect();
              const points = [
                [box.left + 3, box.top + box.height / 2],
                [box.right - 3, box.top + box.height / 2],
                [box.left + box.width / 2, box.top + 3],
                [box.left + box.width / 2, box.bottom - 3],
              ];
              return {
                label:
                  control.getAttribute("aria-label") || control.textContent,
                left: box.left,
                right: box.right,
                top: box.top,
                bottom: box.bottom,
                hits: points.every(([x, y]) => {
                  const hit = document.elementFromPoint(x, y);
                  return hit === control || (!!hit && control.contains(hit));
                }),
              };
            });
          return {
            height: header.getBoundingClientRect().height,
            width: header.clientWidth,
            scrollWidth: header.scrollWidth,
            pane: { left: pane.left, right: pane.right },
            controls,
          };
        });
      await writeFile(
        info.outputPath(`${phase}-geometry.json`),
        JSON.stringify(geometry, null, 2),
      );
      await shell.page.screenshot({
        path: info.outputPath(`${phase}-review.png`),
      });
      expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width);
      for (const control of geometry.controls) {
        expect(control.left, control.label ?? "Control").toBeGreaterThanOrEqual(
          geometry.pane.left,
        );
        expect(control.right, control.label ?? "Control").toBeLessThanOrEqual(
          geometry.pane.right,
        );
        expect(control.hits, control.label ?? "Control").toBe(true);
      }
      if (compact) expect(geometry.height).toBeLessThanOrEqual(40);
    };
    if (feedback) {
      await comment(review, "Private feedback before resizing");
      await source(review).focus();
      await source(review).press(`${modifier}+Shift+M`);
      await host()
        .getByRole("textbox", { name: "Comment", exact: true })
        .fill("Unfinished private note before restart");
      await expect(primary()).toBeDisabled();
    }
    await resize(1280, 14);
    await fit(`${label}-normal`, true);
    await resize(800, 20);
    await fit(`${label}-narrow`);
    await resize(800, 32);
    await fit(`${label}-maximum-text`);
    await resize(1280, 14);
    await fit(`${label}-resized-wide`, true);
    await resize(800, 20);
    await shell.stop();
    await shell.start();
    await resize(800, 20);
    await fit(`${label}-restored`);
    const detail = await shell.cli<Summary & { originConversationId: string }>(
      "review",
      "inspect",
      "--id",
      review.reviewId,
    );
    expect(detail.originConversationId).toBe(origin.id);
    expect(detail.currentRoundId).toBe(review.roundId);
    expect(detail.rounds[0].submission).toBeUndefined();
    if (feedback) {
      await expect(
        host().getByLabel("Draft comment", { exact: true }),
      ).toContainText("Private feedback before resizing");
      const pending = host().getByRole("textbox", {
        name: "Comment",
        exact: true,
      });
      await expect(pending).toHaveValue(
        "Unfinished private note before restart",
      );
      await expect(primary()).toBeDisabled();
      await tabTo(
        shell.page,
        host().getByRole("button", { name: "Save comment", exact: true }),
      );
      await shell.page.keyboard.press("Enter");
      await expect(
        host().getByLabel("Draft comment", { exact: true }),
      ).toHaveCount(2);
    }
    await expect(primary()).toBeEnabled();
    await source(review).focus();
    await tabTo(shell.page, round());
    await shell.page.keyboard.press("Home");
    await expect(round()).toHaveValue(review.roundId);
    await expect(
      host().getByRole("button", { name: "Cancel review", exact: true }),
    ).toBeVisible();
    await expect(
      host().getByRole("button", { name: "Review actions" }),
    ).toHaveCount(0);
    await tabTo(shell.page, preview());
    await shell.page.keyboard.press("Space");
    await expect(
      host().getByRole("document", { name: "Review preview", exact: true }),
    ).toBeFocused();
    await tabTo(shell.page, preview());
    await shell.page.keyboard.press("Space");
    await expect(source(review)).toBeVisible();
    await fit(`${label}-ready`);
    await tabTo(shell.page, primary());
    if (feedback) await shell.page.keyboard.press("Enter");
    else {
      const box = (await primary().boundingBox())!;
      await shell.page.mouse.click(
        box.x + box.width - 3,
        box.y + box.height / 2,
      );
    }
    await expect
      .poll(
        async () =>
          (await inspect(review)).rounds[0].submission?.delivery.status,
      )
      .toBe("acknowledged");
    const submission = (await inspect(review)).rounds[0].submission!;
    const packet = JSON.parse(submission.envelope);
    expect(packet.reviewId).toBe(review.reviewId);
    expect(packet.roundId).toBe(review.roundId);
    expect(packet.comments.map((item: { body: string }) => item.body)).toEqual(
      feedback
        ? [
            "Private feedback before resizing",
            "Unfinished private note before restart",
          ]
        : [],
    );
    expect(await feedbackPrompts(submission.id)).toHaveLength(1);
  });

test("Inline source comments keep their anchor, quote and caret when a pane narrows", async ({}, info) => {
  const lines = Array.from(
    { length: 80 },
    (_, index) => `Invented paragraph ${index + 1}: exact source anchor.`,
  );
  lines[34] = "Anchor A";
  lines[35] = "Anchor B";
  const quote = lines.slice(34, 36).join("\n");
  await writeFile(shell.file, lines.join("\n"));
  const review = await open(await shell.create("Responsive anchored review"));
  const host = pane(review);
  const editor = source(review);
  const pending = host.getByRole("textbox", { name: "Comment", exact: true });
  const viewport = host.locator(".review-body");
  const lastAnchor = host.locator('[data-source-line="36"]');
  const resize = async (width: number, size: number) => {
    await shell.app!.evaluate(
      ({ BrowserWindow }, width) =>
        BrowserWindow.getAllWindows()[0].setContentSize(width, 700),
      width,
    );
    await shell.cli(
      "settings",
      "update",
      "--values",
      JSON.stringify({ "ui.fontSize": size }),
    );
    await expect.poll(() => shell.page.evaluate(() => innerWidth)).toBe(width);
  };
  await resize(1280, 14);
  await editor.focus();
  await editor.press(`${modifier}+Home`);
  for (let index = 0; index < 34; index++) await editor.press("ArrowDown");
  await editor.press("Home");
  await editor.press("Shift+ArrowDown");
  await editor.press("Shift+End");
  await editor.press(`${modifier}+Shift+M`);
  await expect(pending).toBeFocused();
  await expect(pending).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  await shell.page.keyboard.type("Private anchored draft");
  await pending.press("Home");
  await pending.press("ArrowRight");
  await pending.press("Shift+ArrowRight");
  const selection = await pending.evaluate((node: HTMLTextAreaElement) => [
    node.selectionStart,
    node.selectionEnd,
  ]);
  const scroll = await viewport.evaluate((node) => node.scrollTop);
  expect(scroll).toBeGreaterThan(100);
  await resize(800, 20);
  await expect(pending).toBeFocused();
  expect(
    await pending.evaluate((node: HTMLTextAreaElement) => [
      node.selectionStart,
      node.selectionEnd,
    ]),
  ).toEqual(selection);
  expect(await viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(
    100,
  );
  const context = host.locator(".review-comment-editor .review-anchor-context");
  await expect(context).toBeVisible();
  await expect(context).toContainText("Lines 35-36");
  await expect(lastAnchor.locator("+ .review-comment-editor")).toContainText(
    "Anchor A",
  );
  const expectQuote = async (block: Locator) => {
    expect(await block.textContent()).toBe(quote);
    const positions = await block.evaluate((node) => {
      const text = node.firstChild!,
        split = text.textContent!.indexOf("\n") + 1;
      const first = document.createRange(),
        second = document.createRange();
      first.setStart(text, 0);
      first.setEnd(text, 1);
      second.setStart(text, split);
      second.setEnd(text, split + 1);
      return {
        firstBottom: first.getBoundingClientRect().bottom,
        secondTop: second.getBoundingClientRect().top,
      };
    });
    expect(positions.secondTop).toBeGreaterThan(positions.firstBottom - 1);
  };
  await expectQuote(context.locator("blockquote"));
  const save = host.getByRole("button", { name: "Save comment", exact: true });
  const cancel = host.getByRole("button", {
    name: "Cancel comment",
    exact: true,
  });
  for (const button of [save, cancel]) {
    await button.scrollIntoViewIfNeeded();
    const readable = await button.evaluate((node) => {
      const text = node.firstChild!;
      const words = [...(text.textContent ?? "").matchAll(/\S+/g)];
      return words.every((word) => {
        const range = document.createRange();
        range.setStart(text, word.index!);
        range.setEnd(text, word.index! + word[0].length);
        return range.getClientRects().length === 1;
      });
    });
    expect(readable).toBe(true);
    const box = (await button.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual((await host.boundingBox())!.x);
    expect(box.x + box.width).toBeLessThanOrEqual(
      (await host.boundingBox())!.x + (await host.boundingBox())!.width,
    );
    expect(
      await shell.page.evaluate(
        ({ x, y }) =>
          document.elementFromPoint(x, y)?.closest("button")?.textContent,
        { x: box.x + box.width - 3, y: box.y + box.height / 2 },
      ),
    ).toContain(await button.textContent());
  }
  await host.screenshot({
    path: info.outputPath("review-source-inline-range.png"),
  });
  await tabTo(shell.page, save);
  await shell.page.keyboard.press("Enter");
  const card = host.getByLabel("Draft comment", { exact: true });
  await expect(card).toContainText("Private anchored draft");
  await expect(card).toHaveAccessibleDescription("Lines 35-36");
  await expectQuote(card.locator("blockquote"));
  await expect(lastAnchor.locator("+ .review-comment")).toContainText(
    "Private anchored draft",
  );
  expect(await viewport.evaluate((node) => node.scrollTop)).toBeGreaterThan(
    100,
  );
  await card.focus();
  await card.press("Enter");
  await expect(pending).toBeFocused();
  await pending.fill("Recovered anchored edit");
  await resize(1280, 14);
  await expect(pending).toBeFocused();
  await expect(context).toBeVisible();
  await resize(800, 20);
  await shell.stop();
  await shell.start();
  await resize(800, 20);
  const restored = pane(review).getByRole("textbox", {
    name: "Comment",
    exact: true,
  });
  await expect(restored).toHaveValue("Recovered anchored edit");
  await expect(
    pane(review).locator(".review-comment-editor .review-anchor-context"),
  ).toContainText("Anchor A");
  expect(
    await pane(review)
      .locator(".review-comment-editor .review-anchor-context blockquote")
      .textContent(),
  ).toBe(quote);
  await tabTo(
    shell.page,
    pane(review).getByRole("button", { name: "Cancel comment", exact: true }),
  );
  await shell.page.keyboard.press("Enter");
  await expect(
    pane(review).getByLabel("Draft comment", { exact: true }),
  ).toContainText("Private anchored draft");
  expect((await inspect(review)).rounds[0].submission).toBeUndefined();
});

test("Markdown document Review wraps long source at the pane edge and keeps logical anchors", async ({}, info) => {
  const prose = "A readable paragraph stays in view as its pane gets narrower. "
    .repeat(3)
    .trim();
  const table = `| Review outcome | ${"inventedOutcome".repeat(10)} |`;
  const lines = [
    "# Invented review",
    "",
    prose,
    "",
    "| Scenario | Expected result |",
    "| --- | --- |",
    table,
    "",
    "## End of review",
    "A last line below the table.",
  ];
  await writeFile(shell.file, lines.join("\n"));
  const review = await open(await shell.create("Wrapped Markdown review"));
  const host = pane(review);
  const editor = source(review);
  const viewport = host.locator(".review-body");
  const text = editor.locator(".review-source-text");
  const paragraph = text.nth(2);
  const tableRow = text.nth(6);
  await expect(text).toHaveCount(lines.length);
  expect(await text.allTextContents()).toEqual(lines);
  await shell.page.setViewportSize({ width: 920, height: 710 });
  const edge = async (target: Locator) =>
    target.evaluate((element) => {
      const region = element.closest(".review-body")!;
      const bounds = region.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(element);
      const rects = [...range.getClientRects()];
      return {
        rightOverflow:
          Math.max(...rects.map(({ right }) => right)) -
          (bounds.left + region.clientWidth),
        rows: new Set(rects.map(({ top }) => top)).size,
        scrollOverflow: region.scrollWidth - region.clientWidth,
      };
    });
  await host.screenshot({
    path: info.outputPath("markdown-source-short-review.png"),
  });
  for (const line of [paragraph, tableRow]) {
    const result = await edge(line);
    expect(result.rightOverflow).toBeLessThanOrEqual(1);
    expect(result.rows).toBeGreaterThan(1);
    expect(result.scrollOverflow).toBe(0);
  }
  await text.last().scrollIntoViewIfNeeded();
  await expect(text.last()).toBeInViewport();
  await viewport.evaluate((node) => (node.scrollTop = 0));

  // Start just before the first visual wrap and extend with normal keyboard input.
  await editor.focus();
  const start = await paragraph.evaluate((row) => {
    const text = row.firstChild!;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 1);
    const top = range.getBoundingClientRect().top;
    for (let offset = 1; offset < text.textContent!.length; offset++) {
      range.setStart(text, offset);
      range.setEnd(text, offset + 1);
      if (range.getBoundingClientRect().top > top) {
        const start = offset - 4;
        getSelection()!.setBaseAndExtent(text, start, text, start);
        return start;
      }
    }
    throw new Error(
      "The paragraph must wrap before selecting across its visual lines",
    );
  });
  const focusedLine = editor.locator("[data-review-caret]");
  await expect(focusedLine).toHaveAttribute("data-source-line", "3");
  await expect(editor).toHaveCSS("outline-style", "none");
  await expect(editor).toBeFocused();
  await shell.page.screenshot({
    path: info.outputPath("markdown-source-wrapped-focus.png"),
  });
  for (let index = 0; index < 12; index++)
    await shell.page.keyboard.press("Shift+ArrowRight");
  const quote = prose.slice(start, start + 12);
  expect(await editor.evaluate(() => getSelection()!.toString())).toBe(quote);
  await shell.page.keyboard.press(`${modifier}+C`);
  await expect
    .poll(() => shell.app!.evaluate(({ clipboard }) => clipboard.readText()))
    .toBe(quote);
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const form = editor.locator(
    '[data-source-line="3"] + .review-comment-editor',
  );
  await expect(
    form.getByRole("textbox", { name: "Comment", exact: true }),
  ).toBeFocused();
  await expect(form.locator("blockquote")).toHaveText(quote);
  await form
    .getByRole("textbox", { name: "Comment", exact: true })
    .fill("Keep this phrase together");
  await form.getByRole("button", { name: "Save comment", exact: true }).click();
  const card = editor.locator('[data-source-line="3"] + .review-comment');
  await expect(card).toHaveAccessibleDescription("Line 3");
  await expect(card.locator("blockquote")).toHaveText(quote);
  await expect(card).toContainText("Keep this phrase together");
  await shell.page.setViewportSize({ width: 800, height: 710 });
  await expect(card).toBeVisible();
  expect((await edge(tableRow)).scrollOverflow).toBe(0);
  await host.screenshot({
    path: info.outputPath("markdown-source-short-review-comment.png"),
  });
  await host
    .getByRole("button", { name: "Preview Markdown", exact: true })
    .click();
  await expect(
    host.getByRole("document", { name: "Review preview" }).getByRole("table"),
  ).toBeVisible();
  await host.getByRole("button", { name: "Show source", exact: true }).click();
  await expect(card).toContainText("Keep this phrase together");
  const logicalTable = editor.locator('[data-source-line="7"]');
  await logicalTable.hover({ position: { x: 100, y: 45 } });
  const gutter = host.getByRole("button", {
    name: "Add comment to line 7",
    exact: true,
  });
  await expect(gutter).toBeVisible();
  await shell.page.setViewportSize({ width: 920, height: 710 });
  await expect
    .poll(async () =>
      Math.abs(
        (await gutter.boundingBox())!.y - (await logicalTable.boundingBox())!.y,
      ),
    )
    .toBeLessThanOrEqual(1);
  await gutter.click();
  await expect(
    logicalTable.locator("+ .review-comment-editor blockquote"),
  ).toHaveText(table);
});

test("Document Review scrolls long lines at the bottom and opens comments from the gutter", async ({}, info) => {
  const lines = Array.from({ length: 75 }, (_, index) =>
    index === 3
      ? "Invented long review line ".repeat(40)
      : `Invented line ${index + 1}`,
  );
  const file = path.join(path.dirname(shell.file), "source.txt");
  await writeFile(file, lines.join("\n"));
  const review = await open(await shell.create("Inline source review"), file);
  const host = pane(review);
  const viewport = host.locator(".review-body");
  const line = host.locator('[data-source-line="4"]');
  await expect(line).toContainText(lines[3]);
  const bounds = await viewport.evaluate((node) => ({
    width: node.clientWidth,
    scrollWidth: node.scrollWidth,
    height: node.clientHeight,
    scrollHeight: node.scrollHeight,
    bottom: node.getBoundingClientRect().bottom,
    paneBottom: node.parentElement!.getBoundingClientRect().bottom,
  }));
  expect(bounds.scrollWidth).toBeGreaterThan(bounds.width);
  expect(bounds.scrollHeight).toBeGreaterThan(bounds.height);
  expect(Math.abs(bounds.bottom - bounds.paneBottom)).toBeLessThanOrEqual(1);

  await line.hover({ position: { x: 35, y: 10 } });
  await host
    .getByRole("button", { name: "Add comment to line 4", exact: true })
    .click();
  const form = line.locator("+ .review-comment-editor");
  const comment = form.getByRole("textbox", { name: "Comment", exact: true });
  await expect(comment).toBeFocused();
  await comment.fill("Comment tied to the long line");
  await expect(form.locator("blockquote")).toHaveText(lines[3].trim());

  await viewport.evaluate((node) => {
    node.scrollLeft = 600;
  });
  expect(await viewport.evaluate((node) => node.scrollLeft)).toBeGreaterThan(
    300,
  );
  const save = form.getByRole("button", { name: "Save comment", exact: true });
  const button = (await save.boundingBox())!;
  const viewportBox = (await viewport.boundingBox())!;
  expect(button.x).toBeGreaterThanOrEqual(viewportBox.x);
  expect(button.x + button.width).toBeLessThanOrEqual(
    viewportBox.x + viewportBox.width,
  );
  const header = host.locator(".review-header");
  await expect(header.getByLabel("Round", { exact: true })).toBeVisible();
  expect(
    await header.evaluate((node) => {
      const { x, y } = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(x + 3, y + 3));
    }),
  ).toBe(true);
  await host.screenshot({
    path: info.outputPath("review-inline-horizontal.png"),
  });
  await save.click();
  const card = line.locator("+ .review-comment");
  await expect(card).toContainText("Comment tied to the long line");
  await expect(card).toHaveText("Comment tied to the long line");
  await expect(
    host.getByRole("button", { name: "Send feedback" }),
  ).toBeVisible();
});

test("Review follows the current round, respects deliberate history, and preserves unfinished text", async ({}, info) => {
  const review = await open(await shell.create("Review revision selection"));
  const host = pane(review);
  const round = host.getByLabel("Round", { exact: true });
  const caption = round.locator("selectedcontent");
  await expect(round).toBeVisible();
  await expect(caption).toHaveText("Round 1");
  await round.focus();
  await shell.page.screenshot({
    path: info.outputPath("review-round-select.png"),
  });
  const refresh = async (text: string) => {
    const current = await inspect(review);
    await writeFile(shell.file, text + "\n");
    return shell.cli<{ currentRoundId: string }>(
      "review",
      "refresh",
      "--id",
      review.reviewId,
      "--expected-round",
      current.currentRoundId,
    );
  };
  await expect(round).toHaveValue(review.roundId);
  await source(review).focus();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const draft = host.getByRole("textbox", { name: "Comment", exact: true });
  await draft.fill("Unfinished text before refreshing");
  const second = await refresh("Second invented revision");
  await expect(round).toHaveValue(second.currentRoundId);
  await expect(caption).toHaveText("Round 2");
  await expect(source(review)).toContainText("Second invented revision");
  await expect(draft).toHaveValue("Unfinished text before refreshing");
  await expect(host.getByRole("status")).toContainText("older revision");
  const save = host.getByRole("button", { name: "Save comment", exact: true });
  await expect(save).toBeDisabled();
  await draft.fill("Updated unfinished text after refreshing");
  await expect(save).toBeDisabled();

  await round.selectOption(review.roundId);
  const third = await refresh("Third invented revision");
  await expect(round.locator("option")).toHaveCount(3);
  await expect(round).toHaveValue(review.roundId);
  await expect(caption).toHaveText("Round 1");
  await expect(source(review)).toContainText("first line");
  await expect(draft).toHaveValue("Updated unfinished text after refreshing");

  const shown = await shell.cli<{ roundId: string; paneId: string }>(
    "review",
    "show",
    "--id",
    review.reviewId,
  );
  expect(shown).toMatchObject({
    roundId: third.currentRoundId,
    paneId: review.paneId,
  });
  await expect(round).toHaveValue(third.currentRoundId);
  await expect(caption).toHaveText("Round 3");
  await expect(source(review)).toContainText("Third invented revision");
  await expect(draft).toHaveValue("Updated unfinished text after refreshing");
  await expect(save).toBeDisabled();

  await source(review).focus();
  await shell.page.keyboard.press(`${modifier}+Home`);
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(draft).toBeFocused();
  await expect(save).toBeEnabled();
  await save.click();
  const comment = host.getByLabel("Draft comment", { exact: true });
  await expect(comment).toContainText(
    "Updated unfinished text after refreshing",
  );
  await expect(comment.locator("blockquote")).toHaveCount(0);
  expect(await shell.prompts()).toHaveLength(0);
});

test("Overview remove shortcut dismisses open and tabless reviews without losing comments", async ({}, info) => {
  const workspace = await shell.create("Review removal fixture");
  const review = await open(workspace);
  const close = `${modifier}+w`;
  const remove = `${modifier}+Shift+w`;
  const overview = shell.page.getByRole("dialog", {
    name: "Overview",
    exact: true,
  });
  const result = overview.locator(
    `.overview-item[data-navigation-key="review:${review.reviewId}"]`,
  );
  const search = overview.getByRole("combobox", { name: "Search Overview" });
  const confirmation = shell.page.getByRole("dialog", {
    name: "Remove review?",
    exact: true,
  });
  const confirm = confirmation.getByRole("button", {
    name: "Remove review",
    exact: true,
  });
  const keep = confirmation.getByRole("button", {
    name: "Keep review",
    exact: true,
  });
  const editor = () =>
    pane(review).getByRole("textbox", { name: "Comment", exact: true });

  await comment(review, "Saved review note");
  await source(review).focus();
  await source(review).press(`${modifier}+Shift+M`);
  await editor().fill("Unfinished note");
  await shell.overview();
  await result.hover();
  await search.press(close);
  await expect(pane(review)).toHaveCount(0);
  await expect(result).toBeVisible();
  expect((await inspect(review)).rounds[0].status).toBe("draft");

  await search.press(remove);
  await expect(confirmation).toBeVisible();
  await confirm.click();
  await expect(confirmation).toContainText(
    "Save or cancel the unfinished comment",
  );
  expect((await inspect(review)).rounds[0].status).toBe("draft");
  await keep.click();
  await expect(search).toBeFocused();
  await expect(result).toBeVisible();

  await result.click();
  await expect
    .poll(async () => {
      const reopened = (await shell.workspace(workspace)).panes.find(
        (candidate) =>
          candidate.kind === "review" && candidate.reviewId === review.reviewId,
      );
      if (reopened) review.paneId = reopened.id;
      return reopened?.id;
    })
    .toBeTruthy();
  await expect(editor()).toHaveValue("Unfinished note");
  await pane(review)
    .getByRole("button", { name: "Cancel comment", exact: true })
    .click();
  await shell.overview();
  await result.hover();
  await expect(overview.locator(".picker-footer")).toContainText(
    "Remove review",
  );
  await shell.page.screenshot({
    path: info.outputPath("overview-review-remove-open.png"),
  });
  await search.press(remove);
  await expect(confirmation).toBeVisible();
  // Delay the close notification while the browser restores Overview focus.
  await confirmation.evaluate((dialog) => {
    dialog.addEventListener(
      "close",
      (event) => {
        event.stopImmediatePropagation();
        dialog.setAttribute("data-close-deferred", "");
      },
      { capture: true, once: true },
    );
  });
  await keep.click();
  await expect(search).toBeFocused();
  await expect(result).toBeVisible();
  await search.press(close);
  await expect(pane(review)).toHaveCount(0);
  const deferred = shell.page.locator("[data-close-deferred]");
  await expect(deferred).toHaveCount(1);
  await deferred.dispatchEvent("close");
  await expect(deferred).toHaveCount(0);
  await expect(result).toBeVisible();
  await expect(overview.locator(".picker-footer")).toContainText(
    "Remove review",
  );
  await shell.page.screenshot({
    path: info.outputPath("overview-review-remove-tabless.png"),
  });
  await search.press(remove);
  await confirm.click();
  await expect(search).toBeFocused();
  await expect(result).toHaveCount(0);
  expect((await inspect(review)).rounds[0]).toMatchObject({
    status: "cancelled",
    commentCount: 1,
  });
  const showClosed = overview.getByRole("button", {
    name: "Show closed workspaces and cancelled reviews",
    exact: true,
  });
  await showClosed.click();
  await expect(result).toHaveAccessibleName(/Cancelled/);
  await shell.page.keyboard.press("Escape");

  const otherFile = path.join(path.dirname(shell.file), "other.md");
  await writeFile(otherFile, "Another synthetic document\n");
  const other = await open(workspace, otherFile);
  const openResult = overview.locator(
    `.overview-item[data-navigation-key="review:${other.reviewId}"]`,
  );
  await shell.overview();
  await openResult.hover();
  await search.press(remove);
  await confirm.click();
  await expect(search).toBeFocused();
  await expect(openResult).toHaveCount(0);
  await expect(pane(other)).toHaveCount(0);
  expect((await inspect(other)).rounds[0].status).toBe("cancelled");
  await shell.page.keyboard.press("Escape");

  const focusedFile = path.join(path.dirname(shell.file), "focused.md");
  await writeFile(focusedFile, "Focused synthetic document\n");
  const focused = await open(workspace, focusedFile);
  await source(focused).focus();
  await source(focused).press(remove);
  await confirm.click();
  await expect(pane(focused)).toHaveCount(0);
  expect((await inspect(focused)).rounds[0].status).toBe("cancelled");
  expect(await shell.prompts()).toHaveLength(0);
});

test("Cancel review leaves history and resolves waiters without delivering to a working chat", async () => {
  await shell.startManagedCodex();
  const workspace = await shell.create("Cancel review fixture");
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(chat.id, "[hold] continuing fixture");
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  const document = await open(workspace);
  await comment(document, "Saved but never sent");
  const folder = shell.folders[0];
  const gitOptions = {
    cwd: folder,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  };
  execFileSync("git", ["add", "--", path.basename(shell.file)], gitOptions);
  execFileSync("git", ["commit", "-qm", "Invented baseline"], gitOptions);
  await writeFile(shell.file, "first line\nchanged diff fixture\nlast line\n");
  const diff = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    chat.id,
  );
  const report = await shell.cli(
    "conversation",
    "report-status",
    "--id",
    chat.id,
    "--status",
    "review",
  );
  expect(report.taskStatus).toBe("review");
  const outside = await socketRequest({
    op: "review.cancel",
    id: document.reviewId,
    roundId: document.roundId,
    expectedVersion: (await inspect(document)).version,
  });
  expect(outside.ok).toBe(false);
  const conversation = async () =>
    (
      await shell.cli<Pick<AppState, "conversations">>("state")
    ).conversations.find((c) => c.id === chat.id)!;
  const show = async (review: Opened) => {
    const opened = await shell.cli<Opened>(
      "review",
      "show",
      "--id",
      review.reviewId,
    );
    review.paneId = opened.paneId;
  };
  const cancelReview = (review: Opened) =>
    pane(review).getByRole("button", { name: "Cancel review", exact: true });
  const round = (review: Opened) =>
    pane(review).getByRole("combobox", { name: "Round", exact: true });
  const cancelled = (review: Opened) => ({
    status: "cancelled",
    reviewId: review.reviewId,
    roundId: review.roundId,
  });

  await show(document);
  await source(document).focus();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  const editor = pane(document).getByRole("textbox", {
    name: "Comment",
    exact: true,
  });
  await editor.fill("Unfinished separate comment");
  await cancelReview(document).click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("Unfinished separate comment");
  await expect(pane(document).getByRole("status")).toContainText(
    "Save or cancel the unfinished comment",
  );
  expect((await inspect(document)).rounds[0].status).toBe("draft");
  await pane(document)
    .getByRole("button", { name: "Cancel comment", exact: true })
    .click();
  const waiter = waitProcess(document, document.roundId, 10000);
  await tabTo(shell.page, cancelReview(document));
  await shell.page.keyboard.press("Enter");
  const outcome = await waiter.result;
  expect(outcome.code, outcome.stderr).toBe(0);
  expect(JSON.parse(outcome.stdout)).toEqual(cancelled(document));
  await expect(round(document).locator("option:checked")).toHaveText(
    "Round 1 (cancelled)",
  );
  await expect(round(document)).toBeFocused();
  await expect(
    pane(document).getByLabel("Unsent comment", { exact: true }),
  ).toContainText("Saved but never sent");
  await expect(source(document)).toContainText("selected review line");
  await expect(
    pane(document).getByRole("button", { name: "Send feedback", exact: true }),
  ).toBeHidden();
  expect(JSON.stringify(await inspect(document))).not.toContain(
    "Saved but never sent",
  );
  expect((await inspect(diff)).rounds[0].status).toBe("draft");
  expect((await conversation()).taskStatus).toBe("review");
  expect((await conversation()).status).toBe("working");

  for (const review of [document, diff]) {
    await shell.cli(
      "pane",
      "close",
      "--workspace",
      workspace,
      "--id",
      review.paneId,
    );
  }
  const overview = await shell.overview();
  const result = (review: Opened) =>
    overview.locator(
      `.overview-item[data-navigation-key="review:${review.reviewId}"]`,
    );
  await expect(result(document)).toHaveCount(0);
  await expect(result(diff)).toBeVisible();
  const showClosed = overview.getByRole("button", {
    name: "Show closed workspaces and cancelled reviews",
    exact: true,
  });
  await showClosed.click();
  await expect(result(document)).toHaveAccessibleName(/Cancelled/);
  await result(document).click({ button: "right" });
  await shell.page
    .getByRole("button", { name: "Open review", exact: true })
    .click();
  await expect
    .poll(async () => {
      const reopened = (await shell.workspace(workspace)).panes.find(
        (candidate) =>
          candidate.kind === "review" &&
          candidate.reviewId === document.reviewId,
      );
      if (reopened) document.paneId = reopened.id;
      return reopened?.id;
    })
    .toBeTruthy();
  await expect(round(document).locator("option:checked")).toHaveText(
    "Round 1 (cancelled)",
  );

  await shell.overview();
  await result(document).hover();
  await expect(overview.locator(".picker-footer")).toContainText("Close tab");
  await overview.getByRole("combobox").press(`${modifier}+w`);
  await expect(result(document)).toHaveCount(0);
  await expect(result(diff)).toBeVisible();
  await shell.page.keyboard.press("Escape");
  expect((await inspect(diff)).rounds[0].status).toBe("draft");

  await show(diff);
  await expect(
    pane(diff).getByRole("button", { name: "Approve", exact: true }),
  ).toBeEnabled();
  await cancelReview(diff).click();
  await expect(round(diff).locator("option:checked")).toHaveText(
    "Round 1 (cancelled)",
  );
  await expect(
    pane(diff).getByRole("button", { name: "Approve", exact: true }),
  ).toBeHidden();
  await expect
    .poll(async () => (await conversation()).taskStatus)
    .toBeUndefined();
  expect((await conversation()).status).toBe("working");
  expect(await shell.prompts()).toHaveLength(1);
  await shell.stop();
  await shell.start();
  await show(document);
  await expect(round(document).locator("option:checked")).toHaveText(
    "Round 1 (cancelled)",
  );
  await expect(
    pane(document).getByLabel("Unsent comment", { exact: true }),
  ).toContainText("Saved but never sent");
  expect((await conversation()).taskStatus).toBeUndefined();
  const reconnected = await waitProcess(diff, diff.roundId, 200).result;
  expect(reconnected.code, reconnected.stderr).toBe(0);
  expect(JSON.parse(reconnected.stdout)).toEqual(cancelled(diff));
  expect(await shell.prompts()).toHaveLength(1);
});

for (const view of ["Preview", "Review"]) {
  test(`Rendered Markdown ${view} opens document-relative and web links`, async ({}, info) => {
    const workspace = await shell.create("Invented Markdown link workspace");
    const chat = await shell.newChat(workspace, "codex");
    const [root, otherRoot] = shell.folders;
    for (const folder of [root, otherRoot])
      await shell.cli(
        "workspace",
        "add-folder",
        "--id",
        workspace,
        "--path",
        folder,
      );
    const docs = path.join(root, "docs");
    await mkdir(docs);
    const markdown = path.join(docs, "index.md");
    const encoded = encodeURIComponent("notes é.md");
    const url = "https://example.invalid/invented";
    const siblingContent = "The document's sibling.";
    const encodedContent = "The document's encoded sibling.\nSecond line.\n";
    const missing = "./missing.md";
    const outside = "../../outside.md";
    await Promise.all([
      writeFile(path.join(root, "relative.md"), "Workspace root decoy."),
      writeFile(path.join(otherRoot, "relative.md"), "Other root decoy."),
      writeFile(path.join(docs, "relative.md"), siblingContent),
      writeFile(path.join(docs, "notes é.md"), encodedContent),
      writeFile(path.join(root, "..", "outside.md"), "Outside workspace."),
      writeFile(
        markdown,
        [
          "[Sibling](./relative.md)",
          `[Encoded](./${encoded}:2)`,
          `[Missing](${missing})`,
          `[Outside](${outside})`,
          `[Website](${url})`,
        ].join("\n\n"),
      ),
    ]);

    const opened = await shell.cli<{ paneId: string }>(
      ...(view === "Preview"
        ? ["preview", "open", "--workspace", workspace, "--path", markdown]
        : [
            "review",
            "open-document",
            "--workspace",
            workspace,
            "--path",
            markdown,
            "--conversation",
            chat.id,
          ]),
    );
    const host = shell.pane(opened.paneId);
    if (view === "Review") await host.locator("[data-preview-toggle]").click();
    const rendered =
      view === "Preview" ? host.locator("iframe").contentFrame() : host;
    const link = (name: string) =>
      rendered.getByRole("link", { name, exact: true });
    const file = shell.page.getByRole("textbox", {
      name: "File contents",
      exact: true,
    });
    const focusDocument = async () => {
      await shell.cli(
        "pane",
        "focus",
        "--workspace",
        workspace,
        "--id",
        opened.paneId,
      );
      await expect(host).toBeVisible();
    };

    await link("Sibling").click();
    await expect(file).toHaveValue(siblingContent);
    await focusDocument();
    if (view === "Review") {
      await host.getByRole("document", { name: "Review preview" }).focus();
      await tabTo(shell.page, link("Encoded"));
    } else {
      await link("Sibling").focus();
      await shell.page.keyboard.press("Tab");
    }
    await expect(link("Encoded")).toBeFocused();
    await shell.page.screenshot({
      path: info.outputPath(`markdown-${view.toLowerCase()}-focused-link.png`),
    });
    await shell.page.keyboard.press("Enter");
    await expect(file).toHaveValue(encodedContent);
    await expect
      .poll(() =>
        file.evaluate((editor: HTMLTextAreaElement) => editor.selectionStart),
      )
      .toBe(encodedContent.indexOf("\n") + 1);

    await focusDocument();
    const status = shell.page.locator("#status");
    for (const [name, reference] of [
      ["Missing", missing],
      ["Outside", outside],
    ]) {
      await link(name).click();
      await expect(status).toHaveText(`File not found: ${reference}`);
      await expect(host).toBeVisible();
    }
    await link("Website").click();
    await expect
      .poll(async () => {
        const state = await shell.cli<{
          browsers: Array<{ url: string; workspaceId: string }>;
        }>("state");
        return state.browsers.some(
          (browser) => browser.url === url && browser.workspaceId === workspace,
        );
      })
      .toBe(true);
  });
}

test("Rendered Review guides diagram selections to Source and keeps ordinary comment anchors", async ({}, info) => {
  const workspace = await shell.create("Invented selection diagnostic");
  const file = path.join(path.dirname(shell.file), "invented-selection.md");
  await writeFile(
    file,
    "# Invented heading\n\nAnchor one plain paragraph.\n\n```mermaid\ngraph TD\n A[Start] --> B[Finish]\n```\n\nLater plain paragraph.\n",
  );
  const review = await open(workspace, file);
  await pane(review).getByRole("button", { name: "Preview Markdown" }).click();
  // Hide the source on the next mount without carrying its initial range.
  await shell.stop();
  await shell.start();
  await shell.cli("review", "show", "--id", review.reviewId);
  const host = pane(review);
  const preview = host.getByRole("document", { name: "Review preview" });
  const editor = host.getByRole("textbox", { name: "Comment", exact: true });
  const menu = shell.page.getByRole("dialog", { name: "Actions" });
  const add = () =>
    menu.getByRole("button", { name: "Add comment", exact: true }).click();
  const plain = preview.getByText("Anchor one plain paragraph.", {
    exact: true,
  });
  await expect(plain).toBeVisible();
  await expect(preview.locator("svg")).toBeVisible();
  // A caret between blocks has no passage. Do not reuse the previous one.
  await plain.click();
  await preview.evaluate((node) => window.getSelection()!.collapse(node, 1));
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(
    host.getByText("Select a text fragment first", { exact: true }),
  ).toBeVisible();
  await expect(editor).toBeHidden();

  await preview.focus();
  const selectedText = () =>
    shell.page.evaluate(() => window.getSelection()!.toString());
  const crossesDiagram = await preview.evaluate((node) => {
    const prose = [...node.querySelectorAll("p")];
    const first = prose.find((item) => item.textContent.startsWith("Anchor"))!;
    const last = prose.find((item) => item.textContent.startsWith("Later"))!;
    const range = document.createRange();
    range.setStart(first.firstChild!, 0);
    range.setEnd(last.firstChild!, 5);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    return !!range.cloneContents().querySelector("[data-diagram]");
  });
  expect(crossesDiagram).toBe(true);
  await preview.dispatchEvent("mouseup");
  const diagramStatus = host.getByText(
    "Select diagram source in Source mode to comment on its code.",
    { exact: true },
  );
  await expect(diagramStatus).toBeVisible();
  const diagramText = await selectedText();
  await diagramStatus.evaluate((node) => {
    node.setAttribute("data-missing-selection-shown", "false");
    new MutationObserver((records) => {
      if (
        records.some((record) =>
          [...record.addedNodes].some(
            (added) => added.textContent === "Select a text fragment first",
          ),
        )
      )
        node.setAttribute("data-missing-selection-shown", "true");
    }).observe(node, { childList: true });
  });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(diagramStatus).toBeVisible();
  await expect(preview).toBeFocused();
  expect(await selectedText()).toBe(diagramText);
  await expect(host.locator("[data-missing-selection-shown]")).toHaveAttribute(
    "data-missing-selection-shown",
    "false",
  );
  await expect(editor).toBeHidden();
  await expect(host.getByRole("button", { name: "Show source" })).toBeVisible();
  await host.screenshot({
    path: info.outputPath("review-diagram-guidance.png"),
  });

  const position = { x: 15, y: 8 };
  await plain.click({ position });
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await expect(editor).toBeFocused();
  await expect(editor).toHaveAccessibleDescription(
    "Anchor one plain paragraph.",
  );
  await expect(diagramStatus).toBeHidden();
  await host.getByRole("button", { name: "Cancel comment" }).click();

  async function selectWord() {
    await plain.dblclick({ position });
    expect(
      await shell.page.evaluate(() => window.getSelection()!.toString()),
    ).toBe("Anchor");
  }
  async function confirmSelection(body: string) {
    await expect(editor).toBeFocused();
    await expect(editor).toHaveAccessibleDescription("Anchor");
    await editor.fill(body);
    await host
      .getByRole("button", { name: "Save comment", exact: true })
      .click();
    await expect(
      host
        .getByLabel("Draft comment", { exact: true })
        .filter({ hasText: body })
        .locator("blockquote"),
    ).toHaveText("Anchor");
  }
  await selectWord();
  await shell.page.keyboard.press(`${modifier}+Shift+M`);
  await confirmSelection("Keyboard route");

  await selectWord();
  await plain.click({ button: "right", position });
  await add();
  await confirmSelection("Context route");
  await host.screenshot({
    path: info.outputPath("rendered-review-selection.png"),
  });
});

test("Working file navigation keeps Review open and stops at file boundaries", async ({}, info) => {
  const workspace = await shell.create("Unified diff review");
  const folder = shell.folders[0];
  const file = path.join(folder, "unified.txt");
  const original = Array.from({ length: 120 }, (_, i) => `unchanged ${i + 1}`);
  await writeFile(file, original.join("\n") + "\n");
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  execFileSync("git", ["add", "--all"], { cwd: folder, env });
  execFileSync("git", ["commit", "-m", "Invented baseline"], {
    cwd: folder,
    env,
  });
  const next = [...original];
  next.splice(100, 1);
  next[60] = "Replacement";
  next.splice(5, 0, "Insertion");
  await writeFile(file, next.join("\n") + "\n");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    folder,
  );
  const chat = await shell.newChat(workspace, "codex");
  const review = await shell.cli<Opened>(
    "review",
    "open-diff",
    "--workspace",
    workspace,
    "--repo-root",
    folder,
    "--conversation",
    chat.id,
  );
  await shell.app!.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(1280, 800),
  );
  const host = pane(review);
  const previous = host.getByRole("button", {
    name: "Previous change in file",
  });
  const down = host.getByRole("button", { name: "Next change in file" });
  const open = host.getByRole("button", { name: "Open File", exact: true });
  const editor = shell.page.locator(".file-editor:visible");
  const mark = (kind: string) =>
    host.getByRole("button", { name: new RegExp("^" + kind + " · Change") });
  await expect(mark("Modified")).toBeVisible();
  await expect(previous).toBeDisabled();
  await down.click();
  const old = host.getByRole("button", { name: /^Old line 61 / });
  await expect(old).toBeFocused();
  await down.click();
  await expect(down).toBeDisabled();
  await expect(
    host.getByRole("button", { name: /^Old line 101 / }),
  ).toBeFocused();
  await mark("Added").click();
  await expect(previous).toBeDisabled();
  await mark("Deleted").click();
  await expect(down).toBeDisabled();
  await mark("Modified").click();
  await expect(old).toBeFocused();
  await host.screenshot({ path: info.outputPath("review-changes.png") });
  await open.click();
  await expect(editor).toBeFocused();
  await expect(editor).toHaveJSProperty(
    "selectionStart",
    next.join("\n").indexOf("Replacement"),
  );
  await editor.press(`${modifier}+w`);
  await old.press("Alt+Enter");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveJSProperty(
    "selectionStart",
    next.join("\n").indexOf("Replacement"),
  );
  await editor.press(`${modifier}+w`);
  await expect(old).toBeVisible();
});
