import type { ConversationState } from "../../src/types";
import { test, expect, type TestInfo } from "@playwright/test";
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { ChatApp } from "./helpers/chat-fixture/harness";
import {
  readWorkspaceState,
  writeWorkspaceState,
} from "../support/workspace-state";

let shell: ChatApp;
test.beforeEach(async () => {
  shell = new ChatApp();
  await shell.prepare();
  await shell.start();
});
test.afterEach(async () => {
  await shell?.cleanup();
});

test("Chat uses shared row spacing and keeps dated reply history after reopening", async ({}, info) => {
  await checkDatedHeaders(false, info);
});

test("Dated plain and command history assistant headers share a dot separator", async ({}, info) => {
  await checkDatedHeaders(true, info);
});

async function checkDatedHeaders(visibleHistoryTime: boolean, info: TestInfo) {
  await shell.startManagedCodex({
    steeringReply: true,
    holdSteeringReply: true,
  });
  const workspace = await shell.create("Invented date spacing");
  const chat = await shell.newChat(workspace, "codex");
  const pane = () => shell.pane(chat.paneId);
  const transcript = () =>
    pane().getByRole("region", {
      name: "Conversation transcript",
      exact: true,
    });
  const composer = () =>
    pane().getByRole("textbox", { name: "Message", exact: true });
  const ready = () =>
    expect
      .poll(async () => (await shell.inspect(chat.id)).status)
      .toBe("ready");
  const archived = "An invented task from last year.";
  const first = "First invented task [hold]";
  const second = "Second invented task.";
  const nextDay = "Assess the invented timeline.";
  const followUp = "Continue the invented task.";
  const nativeText = "An invented native assistant reply.";
  const timelessText = "An invented reply without a recorded clock.";
  const afterTimelessText = "An invented reply after the undated message.";
  const progress =
    "First invented reply.\n\nOne more paragraph in the same reply.";
  const final = "Second invented reply.";
  await shell.send(chat.id, archived);
  await ready();
  await shell.send(chat.id, first);
  await expect(
    pane().getByRole("button", { name: "Working", exact: true }),
  ).toBeVisible();
  await composer().fill(second);
  await composer().press("Enter");
  await expect(transcript().getByText(second, { exact: true })).toBeVisible();
  // The pending row appears before the follow-up belongs to the held turn.
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages.some(
        ({ role, text }) => role === "user" && text === second,
      ),
    )
    .toBe(true);
  await pane().getByRole("button", { name: "Stop", exact: true }).click();
  await ready();
  await shell.configureManagedCodex({
    messengerBetweenTools: progress,
    messengerActivityFinal: final,
  });
  await shell.send(chat.id, nextDay);
  await expect(transcript().getByText(final, { exact: true })).toBeVisible();
  await ready();
  await shell.configureManagedCodex();
  await shell.send(chat.id, followUp);
  await ready();
  await composer().fill("Keep this invented draft.");
  await shell.stop();

  const state = readWorkspaceState(shell.data);
  const saved = state.conversations.find(({ id }) => id === chat.id)!;
  const previousYear = "2025-12-01T22:27:01.000Z";
  const previousMonth = "2026-11-30T22:27:01.000Z";
  const currentMonth = (second: number) =>
    new Date(Date.UTC(2026, 11, 1, 22, 27, second)).toISOString();
  const replyTime = (second: number) =>
    visibleHistoryTime
      ? new Date(Date.UTC(2026, 11, 1, 22, 28, second)).toISOString()
      : currentMonth(second);
  const postTimes = new Map([
    [archived, previousYear],
    [first, previousMonth],
    [second, "2026-11-30T22:27:12.000Z"],
    [nextDay, currentMonth(1)],
    [followUp, replyTime(58)],
  ]);
  for (const [text, date] of postTimes) {
    const post = saved.messages.find((message) => message.text === text)?.post;
    expect(post).toBeDefined();
    post!.postedAt = date;
  }
  for (const [text, date] of [
    [progress, currentMonth(25)],
    [final, replyTime(39)],
  ]) {
    const message = saved.messengerMessages?.find(
      (message) => message.text === text,
    );
    expect(message).toBeDefined();
    message!.postedAt = date;
  }
  const following = saved.messages.find(({ text }) => text === followUp)!;
  const order = following.post!.order;
  following.post!.order = following.order = order + 3;
  // The provider reload replaces cached native messages with the actual history.
  const historyPath = path.join(
    shell.recording + ".sessions",
    saved.nativeId + ".json",
  );
  const nativeHistory = JSON.parse(await readFile(historyPath, "utf8"));
  const nativeTurnId = "invented-older-native";
  const items = [
    { text: nativeText, startedAtMs: Date.parse(replyTime(42)) },
    { text: timelessText },
    { text: afterTimelessText, startedAtMs: Date.parse(replyTime(53)) },
  ].map((item, index) => ({
    ...item,
    id: `reply-${index}`,
    type: "agentMessage",
    phase: "final_answer",
  }));
  nativeHistory.splice(-1, 0, { id: nativeTurnId, status: "completed", items });
  await writeFile(historyPath, JSON.stringify(nativeHistory));
  items.forEach((item, index) =>
    saved.messages.push({
      id: `codex/${saved.nativeId}/${nativeTurnId}/${item.id}`,
      text: item.text,
      order: order + index,
      role: "assistant",
    }),
  );
  writeWorkspaceState(shell.data, state);
  await shell.start();
  const cdp = await shell.page.context().newCDPSession(shell.page);
  await cdp.send("Emulation.setLocaleOverride", { locale: "en_GB" });
  await cdp.send("Emulation.setTimezoneOverride", {
    timezoneId: "America/Los_Angeles",
  });
  // The local date is still December 31, even though UTC has advanced a year.
  await shell.page.clock.setFixedTime(new Date("2027-01-01T04:30:00Z"));
  await shell.page.reload({ waitUntil: "domcontentloaded" });
  await expect(shell.page.locator('body[data-ready="true"]')).toBeVisible();
  await shell.cli("conversation", "show", "--id", chat.id);
  const user = (label: string) =>
    transcript().locator(".chat-message.user").filter({ hasText: label });
  const assistant = transcript().locator(".chat-message.assistant");
  const firstClock = user(first).locator("time");
  const nextClock = user(nextDay).locator("time");
  const oldClock = user(archived).locator("time");
  const history = assistant
    .filter({ hasText: final })
    .getByRole("button", { name: /command history/ });
  const days = transcript().getByRole("separator");
  await expect(days).toHaveText([
    "Monday, 1 December 2025",
    "Monday 30 November",
    "Tuesday 1",
  ]);
  await expect(oldClock).toBeVisible();
  await expect(firstClock).toBeVisible();
  await expect(nextClock).toBeVisible();
  await expect(firstClock).toHaveText((await oldClock.textContent())!);
  await expect(nextClock).toHaveText((await firstClock.textContent())!);
  await expect(user(second).locator("time")).toHaveAttribute(
    "datetime",
    "2026-11-30T22:27:12.000Z",
  );
  await expect(user(second).locator("time")).toBeHidden();
  const assistantHeader = (text: string) =>
    assistant.filter({ hasText: text }).locator(".message-role");
  const assistantClock = (text: string) =>
    assistantHeader(text).locator("time");
  await expect(assistantClock("First invented reply.")).toHaveAttribute(
    "datetime",
    currentMonth(25),
  );
  const plainTime = assistantClock("First invented reply.");
  await expect(plainTime).toBeVisible();
  await expect(assistantHeader("First invented reply.")).toHaveText(
    `Codex · ${await plainTime.innerText()}`,
    { useInnerText: true },
  );
  await expect(assistantClock(nativeText)).toHaveAttribute(
    "datetime",
    replyTime(42),
  );
  await expect(assistantClock(nativeText)).toBeHidden();
  await expect(assistantHeader(nativeText)).toHaveText("Codex", {
    useInnerText: true,
  });
  await expect(assistantClock(timelessText)).toHaveCount(0);
  await expect(assistantClock(afterTimelessText)).toBeVisible();
  await expect(user(followUp).locator("time")).toHaveAttribute(
    "datetime",
    replyTime(58),
  );
  await expect(user(followUp).locator("time")).toBeVisible();
  const historyTime = history.locator("time");
  await expect(historyTime).toHaveAttribute("datetime", replyTime(39));
  if (visibleHistoryTime) {
    await expect(historyTime).toBeVisible();
    await expect(history).toHaveText(
      `Codex · ${await historyTime.innerText()}`,
      {
        useInnerText: true,
      },
    );
    await historyTime.click();
    await expect(history).toHaveAttribute("aria-expanded", "true");
    await shell.page.keyboard.press("Escape");
    await expect(history).toBeFocused();
  } else {
    await expect(historyTime).toBeHidden();
    await expect(history).toHaveText("Codex", { useInnerText: true });
  }
  for (const width of [1280, 640]) {
    await shell.page.setViewportSize({ width, height: 800 });
    const gaps = await transcript()
      .locator(":scope > .chat-message + .chat-message")
      .evaluateAll((rows) =>
        rows.map(
          (row) =>
            row.getBoundingClientRect().top -
            row.previousElementSibling!.getBoundingClientRect().bottom,
        ),
      );
    expect(gaps.length).toBeGreaterThanOrEqual(3);
    for (const gap of gaps) expect(gap).toBeCloseTo(22, 1);
    await transcript().evaluate((element) => {
      element.scrollTop = 0;
    });
    await shell.page.screenshot({
      path: info.outputPath(`date-spacing-${width}.png`),
    });
    await history.scrollIntoViewIfNeeded();
    await expect(history).toBeInViewport();
    await history.press("Enter");
    const list = assistant
      .filter({ hasText: final })
      .getByRole("list", { name: /^Commands for Codex/ });
    await expect(list).toContainText("echo invented-tool");
    await list.focus();
    await shell.page.screenshot({
      path: info.outputPath(`date-spacing-history-${width}.png`),
    });
    await shell.page.keyboard.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(history).toBeFocused();
    await user(followUp).scrollIntoViewIfNeeded();
    await shell.page.screenshot({
      path: info.outputPath(`date-spacing-mixed-${width}.png`),
    });
  }
  await expect(composer()).toHaveValue("Keep this invented draft.");
  await shell.page.clock.setFixedTime(new Date("2027-01-01T08:01:00Z"));
  await shell.cli(
    "workspace",
    "rename",
    "--id",
    workspace,
    "--name",
    "Invented date spacing after local midnight",
  );
  await expect(days).toHaveText([
    "Monday, 1 December 2025",
    "Monday, 30 November 2026",
    "Tuesday, 1 December 2026",
  ]);
  await expect(composer()).toHaveValue("Keep this invented draft.");
  await transcript().evaluate((element) => {
    element.scrollTop = 0;
  });
  await shell.page.screenshot({
    path: info.outputPath("date-spacing-after-local-midnight.png"),
  });
}

test("Saved Kimi completion retains its last text outside collapsed tools even when cleanup tools follow", async () => {
  await shell.configure({ kimi: { noFinalReply: true } });
  const workspace = await shell.create("Visible reply");
  const chat = await shell.reopenRecordedKimi(workspace, [
    "Invented progress summary",
  ]);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  const transcript = shell
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript" });
  await expect(transcript.locator(":scope > .assistant")).toContainText(
    "STREAM Invented progress summary",
  );
  await expect(transcript.locator("details.turn-activity")).not.toHaveAttribute(
    "open",
    "",
  );
  await shell.page.screenshot({
    path: test.info().outputPath("last-kimi-text.png"),
  });
  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  await expect(
    shell.pane(chat.paneId).locator(".transcript > .assistant"),
  ).toContainText("STREAM Invented progress summary");
});

test("Opening an older empty Kimi completion does not invent a reply", async () => {
  const workspace = await shell.create("Missing reply");
  const nativeId = "invented-empty-kimi-completion";
  const directory = shell.recording + ".sessions";
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, nativeId + ".json"),
    JSON.stringify([
      {
        items: [
          {
            type: "userMessage",
            content: [{ type: "text", text: "Invented status question" }],
          },
        ],
      },
    ]),
  );
  const chat = await shell.cli<{ paneId: string }>(
    "conversation",
    "resume",
    "--workspace",
    workspace,
    "--provider",
    "kimi",
    "--cwd",
    shell.folders[0],
    "--native-id",
    nativeId,
  );
  const transcript = shell
    .pane(chat.paneId)
    .getByRole("region", { name: "Conversation transcript" });
  await expect(transcript).toContainText("Invented status question");
  await expect(
    transcript.getByText("Agent finished without a text reply.", {
      exact: true,
    }),
  ).toHaveCount(0);
  expect(await shell.prompts()).toHaveLength(0);
});

test("Managed Codex streaming keeps existing Markdown and composer state without showing raw output", async () => {
  await shell.startManagedCodex({
    latencyChunks: 14,
    holdLatencyCompletion: true,
  });
  const workspace = await shell.create("Invented stream workspace");
  await shell.cli(
    "workspace",
    "add-folder",
    "--id",
    workspace,
    "--path",
    shell.folders[0],
  );
  await writeFile(
    path.join(shell.folders[0], "invented-preview.png"),
    Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1sAAAAASUVORK5CYII=",
      "base64",
    ),
  );
  const chat = await shell.newChat(workspace, "codex");
  await shell.send(
    chat.id,
    "[Invented earlier reference](https://example.invalid/)\n\n![Preview](invented-preview.png)",
  );
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  const pane = shell.pane(chat.paneId);
  const transcript = pane.getByRole("region", {
    name: "Conversation transcript",
  });
  const earlier = transcript.locator(".chat-message.user").first();
  const link = earlier.getByRole("link", {
    name: "Invented earlier reference",
    exact: true,
  });
  const image = earlier.getByRole("button", {
    name: "View invented-preview.png",
  });
  await expect(image.locator("img")).toBeVisible();
  await link.focus();
  await shell.page.evaluate(() => {
    const scope = window as typeof window & { rebuiltHistory: number };
    scope.rebuiltHistory = 0;
    const parse = DOMParser.prototype.parseFromString;
    DOMParser.prototype.parseFromString = function (source, type) {
      if (String(source).includes("Invented earlier reference"))
        scope.rebuiltHistory++;
      return parse.call(this, source, type);
    };
  });
  await shell.send(chat.id, "[latency-fixture] move-to-final");
  await expect
    .poll(async () =>
      (await shell.inspect(chat.id)).messages.some(({ text }) =>
        text.includes("inventedstream-14-"),
      ),
    )
    .toBe(true);
  await expect(transcript).not.toContainText(/inventedstream-\d+-/);
  await expect(link).toBeFocused();
  await link.evaluate((node) =>
    Object.assign(window, { fixtureEarlierMarkdownLink: node }),
  );
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  await input.fill("Invented next draft");
  await input.press("End");
  await shell.configure({ codex: { managedMessengerTrust: "trusted" } });
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("ready");
  await expect(transcript).not.toContainText(/inventedstream-\d+-/);
  expect(
    await link.evaluate(
      (node) =>
        node ===
        (window as typeof window & { fixtureEarlierMarkdownLink: Element })
          .fixtureEarlierMarkdownLink,
    ),
  ).toBe(true);
  await expect(input).toHaveValue("Invented next draft");
  await expect(input).toBeFocused();
  expect(
    await input.evaluate((field: HTMLTextAreaElement) => field.selectionStart),
  ).toBe("Invented next draft".length);
  expect(
    await shell.page.evaluate(
      () =>
        (window as typeof window & { rebuiltHistory: number }).rebuiltHistory,
    ),
  ).toBe(0);
  await image.click();
  await expect(shell.page.getByRole("dialog").locator("img")).toBeVisible();
  await shell.page.keyboard.press("Escape");
  await expect(image).toBeFocused();
});

test("Managed Codex follow-up keeps tool order and the composer while hiding raw replies", async ({}, info) => {
  await shell.startManagedCodex({
    steeringReply: true,
    holdSteeringReply: true,
  });
  const workspace = await shell.create("Invented export");
  const chat = await shell.newChat(workspace, "codex");
  const pane = shell.pane(chat.paneId);
  const transcript = pane.getByRole("region", {
    name: "Conversation transcript",
    exact: true,
  });
  const input = pane.getByRole("textbox", { name: "Message", exact: true });
  const progress = pane.getByRole("status", { name: "Turn activity" });
  const user = "Please confirm the export format.";
  const partial = "I'll check the export format";
  const full = partial + " while the export continues.";
  const final = "Export verified. The file is ready.";
  const rows = transcript.locator(":scope > .chat-message");
  const userPost = rows.filter({ hasText: user });
  const nativeContains = async (text: string) =>
    (await shell.inspect(chat.id)).messages.some((item) =>
      item.text.includes(text),
    );
  const activity = transcript.locator(":scope > details.turn-activity");
  const trigger = pane.getByRole("button", { name: "Working", exact: true });
  const calls = pane.getByRole("list", { name: "Current activity" });
  const expectStoredOrder = async () => {
    const saved = await shell.cli<ConversationState>(
      "conversation",
      "inspect",
      "--id",
      chat.id,
    );
    const order = [
      ...saved.messages
        .filter(({ role }) => role === "user")
        .map(({ order, text }) => ({ order, text })),
      ...saved.tools.map(({ order, details }) => ({
        order,
        text: (details as { command?: string }).command,
      })),
    ]
      .sort((a, b) => a.order - b.order)
      .flatMap(({ text }) => (text ? [text] : []));
    expect(order).toEqual([
      "Run the demo export [hold]",
      "echo invented-tool",
      user,
      "echo before-follow-up-reply",
      "node examples/export.mjs",
    ]);
  };

  await shell.send(chat.id, "Run the demo export [hold]");
  await expect(trigger).toContainText("Working");
  await expect(activity).toHaveCount(0);
  await expect(progress).toHaveText(/^Working/);
  // Working can appear before the first tool whose order we verify below.
  await expect
    .poll(async () => (await shell.inspect(chat.id)).tools)
    .toMatchObject([{ details: { command: "echo invented-tool" } }]);
  await input.fill(user);
  await input.press("Enter");

  await expect(userPost).toBeVisible();
  await expect.poll(() => nativeContains(partial)).toBe(true);
  await expect(transcript).not.toContainText(partial);
  await expect(progress).toHaveCount(1);
  await expect(activity).toHaveCount(0);
  await expect(rows.filter({ hasText: user })).toHaveCount(1);
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("");
  await shell.page.screenshot({
    path: info.outputPath("accepted-follow-up.png"),
  });

  await trigger.press("Enter");
  await expect(calls.locator("li > strong")).toHaveText([
    "echo invented-tool",
    "echo before-follow-up-reply",
  ]);
  await expect(trigger).toBeFocused();
  await input.fill("Invented unsent draft");
  await input.press("End");
  await shell.configure({
    codex: { steeringReply: true, managedMessengerTrust: "trusted" },
  });
  await expect.poll(() => nativeContains(full)).toBe(true);
  await expect
    .poll(() => nativeContains("Inspecting the generated sample."))
    .toBe(true);
  await expect(transcript).not.toContainText(full);
  await expect(transcript).not.toContainText(
    "Inspecting the generated sample.",
  );
  await expect(activity).toHaveCount(0);
  await expect(calls.locator("li > strong")).toHaveText([
    "echo invented-tool",
    "echo before-follow-up-reply",
    "node examples/export.mjs",
  ]);
  await expect(progress).toHaveCount(1);
  await expect
    .poll(async () => (await shell.inspect(chat.id)).status)
    .toBe("working");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Invented unsent draft");
  await expect
    .poll(() =>
      input.evaluate((field: HTMLTextAreaElement) => field.selectionStart),
    )
    .toBe("Invented unsent draft".length);
  await userPost.evaluate((node) =>
    Object.assign(window, { fixtureFollowUp: node }),
  );
  await trigger.press("Enter");
  await expect(calls).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await input.focus();

  await shell.page.setViewportSize({ width: 420, height: 650 });
  await expect(userPost).toBeVisible();
  await shell.page.screenshot({
    path: info.outputPath("accepted-follow-up-working-narrow.png"),
  });
  await shell.configure({
    codex: {
      steeringReply: true,
      finishSteeringReply: true,
      managedMessengerTrust: "trusted",
    },
  });
  await expect.poll(() => nativeContains(final)).toBe(true);
  await expect(transcript).not.toContainText(final);
  expect(
    await userPost.evaluate(
      (node) =>
        node ===
        (window as Window & { fixtureFollowUp?: Element }).fixtureFollowUp,
    ),
  ).toBe(true);
  await expect(progress).toHaveCount(0);
  await expect(trigger).toHaveCount(0);
  await expect(activity).toHaveCount(0);
  await expectStoredOrder();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Invented unsent draft");
  expect((await shell.prompts()).length).toBe(1);
  const requests = (await shell.records()).map(
    (record) => record.message?.method,
  );
  expect(requests.filter((method) => method === "turn/steer")).toHaveLength(1);
  expect(requests).not.toContain("turn/interrupt");

  await shell.stop();
  await shell.start();
  await shell.cli("conversation", "show", "--id", chat.id);
  const reopened = shell.pane(chat.paneId);
  const reopenedTranscript = reopened.getByRole("region", {
    name: "Conversation transcript",
    exact: true,
  });
  await expect(
    reopenedTranscript.getByText(user, { exact: true }),
  ).toBeVisible();
  await expect(reopenedTranscript).not.toContainText(full);
  await expect(reopenedTranscript).not.toContainText(final);
  await expect(
    reopened.getByRole("textbox", { name: "Message", exact: true }),
  ).toHaveValue("Invented unsent draft");
  await expect(
    reopenedTranscript.locator(".tool-activity, .turn-activity"),
  ).toHaveCount(0);
  await expectStoredOrder();
  await shell.page.screenshot({
    path: info.outputPath("accepted-follow-up-reopened.png"),
  });
});
