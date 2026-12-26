import { expect, test, type Locator } from "@playwright/test";
import type { AppState, ConversationState } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";
import {
  messengerGroupAnswer,
  messengerQuestionGroup,
} from "./helpers/chat-fixture/messenger-group";

test("Messenger question tabs retain choices and submit one complete answer", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    await app.startManagedCodex({ messengerQuestionGroup });
    const workspace = await app.create("Invented grouped question");
    const chat = await app.newChat(workspace, "codex");
    const pane = () => app.pane(chat.paneId);
    const card = () =>
      pane().getByRole("form", { name: "Questions from the agent" });
    const tab = (name: string) =>
      card().getByRole("tab", { name: new RegExp(`^${name}(?:, answered)?$`) });
    const panel = () => card().getByRole("tabpanel");
    const input = () =>
      pane().getByRole("textbox", { name: "Message", exact: true });
    const state = () =>
      app.cli<ConversationState>("conversation", "inspect", "--id", chat.id);
    const receipt = async () =>
      (await state()).messengerMessages?.find(({ questions }) => questions);
    const composerDraft = "Keep the invented composer draft separate.";
    const otherText = "A restored profile";
    const note = "List blockers first.\nKeep the rest brief.";

    await app.send(chat.id, "[messenger-group]");
    await expect(card()).toHaveCount(1);
    await expect(panel().getByText("Which invented platform?")).toBeVisible();
    const submit = card().getByRole("button", { name: "Submit", exact: true });
    await expect(submit).toHaveCount(0);
    await expect(card().getByRole("tab")).toHaveCount(3);
    await expect(card().getByRole("tab", { name: "Submit" })).toHaveCount(0);
    await input().fill(composerDraft);
    await app.page.screenshot({
      path: info.outputPath("question-group-initial-wide.png"),
    });
    await tab("Platform").press("End");
    await expect(tab("Note")).toBeFocused();
    await expect(tab("Note").locator("svg")).toBeHidden();
    await expect(submit).toBeDisabled();
    await tab("Note").press("Tab");
    const text = panel().getByRole("textbox", { name: "Your answer" });
    await expect(text).toBeFocused();
    await text.fill("Early answer");
    await expect(submit).toBeDisabled();
    await tab("Note").press("Home");
    await expect(tab("Platform")).toBeFocused();
    await tab("Platform").press("ArrowRight");
    await expect(tab("Coverage")).toBeFocused();
    await tab("Coverage").press("ArrowLeft");
    await expect(tab("Platform")).toBeFocused();

    await panel().getByRole("radio", { name: "Linux" }).check();
    await panel().getByRole("radio", { name: "Linux" }).press("ArrowDown");
    await expect(panel().getByRole("radio", { name: "macOS" })).toBeChecked();
    const other = panel().getByRole("radio", { name: "Other", exact: true });
    await other.check();
    await other.press("Enter");
    const freeOther = panel().getByRole("textbox", { name: "Other answer" });
    await expect(freeOther).toBeFocused();
    await expect(
      panel().getByRole("button", { name: "Next", exact: true }),
    ).toBeDisabled();
    await freeOther.fill(otherText);
    await panel().getByRole("button", { name: "Next", exact: true }).click();
    await expect(tab("Coverage")).toBeFocused();
    await panel().getByRole("checkbox", { name: "Unit tests" }).check();
    const browser = panel().getByRole("checkbox", { name: "Browser tests" });
    await browser.check();
    await app.page.setViewportSize({ width: 640, height: 800 });
    await expect(tab("Coverage").locator("svg")).toBeVisible();
    await expect(tab("Note").locator("svg")).toBeVisible();
    await app.page.screenshot({
      path: info.outputPath("question-group-choices-narrow.png"),
    });
    await tab("Platform").click();
    await expect(freeOther).toHaveValue(otherText);
    await app.cli(
      "workspace",
      "rename",
      "--id",
      workspace,
      "--name",
      "Invented renamed question workspace",
    );
    await expect(tab("Platform")).toHaveAttribute("aria-selected", "true");
    await expect(freeOther).toHaveValue(otherText);
    await tab("Coverage").click();
    await expect(browser).toBeChecked();
    await expect(
      panel().getByRole("checkbox", { name: "Unit tests" }),
    ).toBeChecked();
    await browser.press("Enter");
    await expect(tab("Note")).toBeFocused();
    await expect(text).toHaveValue("Early answer");
    await text.fill("List blockers first.");
    await text.press("Enter");
    await text.pressSequentially("Keep the rest brief.");
    await expect(text).toHaveValue(note);
    await tab("Platform").click();
    await tab("Note").click();
    await expect(text).toHaveValue(note);
    expect((await receipt())?.answer).toBeUndefined();
    await expect(submit).toBeEnabled();
    await expect(panel().getByText("Review answers")).toHaveCount(0);
    await text.press("Tab");
    await expect(panel().getByRole("button", { name: "Back" })).toBeFocused();
    await app.page.keyboard.press("Tab");
    await expect(submit).toBeFocused();
    await app.page.screenshot({
      path: info.outputPath("question-group-last-narrow.png"),
    });
    await app.page.setViewportSize({ width: 1280, height: 795 });
    await app.page.screenshot({
      path: info.outputPath("question-group-last-wide.png"),
    });
    await app.page.setViewportSize({ width: 640, height: 800 });

    const original = (await receipt())!;
    await submit.press("Enter");
    await expect(card().getByRole("status")).toHaveText("Answers submitted");
    await expect(card().getByRole("status")).toBeFocused();
    await expect(card().getByRole("tablist")).toHaveCount(0);
    const expected = {
      kind: "group",
      answers: [
        {
          id: "platform",
          answer: { kind: "single", selected: [], other: otherText },
        },
        {
          id: "coverage",
          answer: { kind: "multiple", selected: ["unit", "browser"] },
        },
        { id: "note", answer: { kind: "text", text: note } },
      ],
    };
    expect((await receipt())?.answer).toMatchObject({
      value: expected,
      delivery: "delivered",
    });
    expect(await app.prompts()).toHaveLength(1);
    await expect(input()).toHaveValue(composerDraft);
    await app.page.screenshot({
      path: info.outputPath("question-group-submitted-narrow.png"),
    });

    await app.stop();
    await app.start();
    await app.cli("conversation", "show", "--id", chat.id);
    await expect(card().getByRole("status")).toHaveText("Answers submitted");
    await expect(card()).toContainText(otherText);
    await expect(card()).toContainText("Keep the rest brief.");
    expect((await receipt())?.id).toBe(original.id);
    expect((await receipt())?.answer).toMatchObject({
      value: expected,
      delivery: "delivered",
    });
    expect(await app.prompts()).toHaveLength(1);
    await expect(input()).toHaveValue(composerDraft);
  } finally {
    await app.cleanup();
  }
});

for (const moveFocus of [false, true])
  test(`A delayed grouped answer receipt ${moveFocus ? "keeps deliberate composer focus" : "takes focus after keyboard submit"}`, async ({}, info) => {
    const app = new ChatApp();
    await app.prepare();
    try {
      await app.startManagedCodex({ messengerQuestionGroup });
      const workspace = await app.create("Invented delayed receipt");
      const chat = await app.newChat(workspace, "codex");
      const pane = () => app.pane(chat.paneId);
      const card = () =>
        pane().getByRole("form", { name: "Questions from the agent" });
      const input = () =>
        pane().getByRole("textbox", { name: "Message", exact: true });
      const submit = card().getByRole("button", {
        name: "Submit",
        exact: true,
      });
      const receipt = async () =>
        (
          await app.cli<ConversationState>(
            "conversation",
            "inspect",
            "--id",
            chat.id,
          )
        ).messengerMessages?.find(({ questions }) => questions);
      await app.send(chat.id, "[messenger-group]");
      const draft = "Keep the invented composer draft separate.";
      await input().fill(draft);
      await card().getByRole("radio", { name: "Linux" }).check();
      const next = () =>
        card().getByRole("button", { name: "Next", exact: true });
      await next().click();
      await card().getByRole("checkbox", { name: "Unit tests" }).check();
      await card().getByRole("checkbox", { name: "Browser tests" }).check();
      await next().click();
      await card()
        .getByRole("textbox", { name: "Your answer" })
        .fill("An invented grouped reply");
      const original = (await receipt())!;
      await app.app!.evaluate(
        ({ BrowserWindow }, { id, messageId }) => {
          const view = BrowserWindow.getAllWindows()[0].webContents;
          const send = view.send.bind(view);
          let delivered: AppState | undefined;
          view.send = (channel, ...args) => {
            if (channel === "cod:state") {
              const state = args[0] as AppState;
              const answer = state.conversations
                .find((conversation) => conversation.id === id)
                ?.messengerMessages?.find(
                  (message) => message.id === messageId,
                )?.answer;
              if (answer) {
                if (answer.delivery === "delivered") delivered = state;
                return;
              }
            }
            send(channel, ...args);
          };
          Object.assign(globalThis, {
            releaseGroupReceipt: () => {
              if (!delivered) throw new Error("No delivered receipt captured");
              view.send = send;
              send("cod:state", delivered);
            },
            hasGroupReceipt: () => !!delivered,
          });
        },
        { id: chat.id, messageId: original.id },
      );
      await submit.focus();
      await submit.press("Enter");
      await expect
        .poll(() =>
          app.app!.evaluate(() => (globalThis as any).hasGroupReceipt()),
        )
        .toBe(true);
      // The local Submit becomes enabled once the answer invoke settles.
      await expect(submit).toBeEnabled();
      await app.page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      if (moveFocus) await input().focus();
      await app.app!.evaluate(() => (globalThis as any).releaseGroupReceipt());
      const status = () => card().getByRole("status");
      await expect(status()).toHaveText("Answers submitted");
      await expect(moveFocus ? input() : status()).toBeFocused();
      await app.page.screenshot({
        path: info.outputPath("delayed-group-receipt.png"),
      });
      expect((await receipt())?.answer).toMatchObject({
        value: messengerGroupAnswer,
        delivery: "delivered",
      });
      expect(await app.prompts()).toHaveLength(1);
      await expect(input()).toHaveValue(draft);

      await app.stop();
      await app.start();
      await app.cli("conversation", "show", "--id", chat.id);
      await expect(status()).toHaveText("Answers submitted");
      expect((await receipt())?.id).toBe(original.id);
      expect((await receipt())?.answer).toMatchObject({
        value: messengerGroupAnswer,
        delivery: "delivered",
      });
      expect(await app.prompts()).toHaveLength(1);
      await expect(input()).toHaveValue(draft);
    } finally {
      await app.cleanup();
    }
  });

test("Equivalent standalone and grouped choices share fields and Submit", async ({}, info) => {
  const app = new ChatApp();
  await app.prepare();
  try {
    const prompt = "Which invented profile?";
    const options = [
      { id: "empty", label: "Empty profile" },
      { id: "literal", label: "Other" },
    ];
    await app.startManagedCodex({
      messengerChoice: { options },
      messengerQuestionGroup: [
        {
          id: "checks",
          label: "Checks",
          kind: "multiple",
          prompt: "Which invented checks?",
          options: [
            { id: "unit", label: "Unit checks" },
            { id: "provided-other", label: "Other" },
          ],
          allowOther: false,
        },
        {
          id: "profile",
          label: "Profile",
          kind: "single",
          prompt,
          options,
          allowOther: false,
        },
      ],
    });
    const workspace = await app.create("Invented shared question card");
    const single = await app.newChat(workspace, "codex");
    await app.send(single.id, `[messenger-single] ${prompt}`);
    const standalone = app
      .pane(single.paneId)
      .getByRole("form", { name: prompt });
    const enterCustom = async (card: Locator, text: string) => {
      const provided = card.getByRole("radio", {
        name: "Other (agent choice)",
        exact: true,
      });
      await provided.check();
      await expect(provided).toBeChecked();
      await expect(
        card.getByRole("textbox", { name: "Other answer" }),
      ).toBeHidden();
      const custom = card.getByRole("radio", { name: "Other", exact: true });
      await custom.focus();
      await custom.press("Space");
      await custom.press("Enter");
      const field = card.getByRole("textbox", { name: "Other answer" });
      await expect(field).toBeFocused();
      await expect(
        card.getByRole("button", { name: "Submit", exact: true }),
      ).toBeDisabled();
      await field.fill(text);
    };
    await enterCustom(standalone, "An invented restored profile");
    await expect(standalone.getByRole("tablist")).toHaveCount(0);

    const group = await app.newChat(workspace, "codex");
    await app.send(group.id, "[messenger-group]");
    const grouped = app
      .pane(group.paneId)
      .getByRole("form", { name: "Questions from the agent" });
    const panel = grouped.getByRole("tabpanel");
    await panel.getByRole("checkbox", { name: "Unit checks" }).check();
    const providedCheck = panel.getByRole("checkbox", {
      name: "Other (agent choice)",
      exact: true,
    });
    await providedCheck.check();
    const customChecks = panel.getByRole("checkbox", {
      name: "Other",
      exact: true,
    });
    await customChecks.check();
    await customChecks.press("Enter");
    await panel
      .getByRole("textbox", { name: "Other answer" })
      .fill("Check preserved tabs");
    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await enterCustom(panel, "An invented restored profile");
    const back = panel.getByRole("button", { name: "Back", exact: true });
    await back.click();
    await expect(
      panel.getByRole("checkbox", { name: "Unit checks" }),
    ).toBeChecked();
    await expect(providedCheck).toBeChecked();
    await expect(
      panel.getByRole("textbox", { name: "Other answer" }),
    ).toHaveValue("Check preserved tabs");
    await panel.getByRole("button", { name: "Next", exact: true }).click();
    await expect(
      panel.getByRole("textbox", { name: "Other answer" }),
    ).toHaveValue("An invented restored profile");

    const show = (id: string) => app.cli("conversation", "show", "--id", id);
    const measure = (form: Locator) =>
      form.locator("fieldset").evaluate((field) => {
        const button = field.querySelector<HTMLButtonElement>(
          'button[type="submit"]',
        )!;
        const answer = field.querySelector("textarea")!;
        const choice = field.querySelector("label")!;
        const footer = button.parentElement!;
        return {
          choiceHeight: choice.getBoundingClientRect().height,
          choiceGap: getComputedStyle(choice).gap,
          answerWidth: answer.getBoundingClientRect().width,
          answerBorder: getComputedStyle(answer).border,
          answerBackground: getComputedStyle(answer).backgroundColor,
          footerAlignment: getComputedStyle(footer).justifyContent,
          submitRight:
            field.getBoundingClientRect().right -
            button.getBoundingClientRect().right,
          submitHeight: button.getBoundingClientRect().height,
          submitBackground: getComputedStyle(button).backgroundColor,
        };
      });
    for (const width of [1280, 640]) {
      await app.page.setViewportSize({ width, height: 800 });
      await show(single.id);
      const singleSubmit = standalone.getByRole("button", {
        name: "Submit",
        exact: true,
      });
      await expect(singleSubmit).toBeEnabled();
      await standalone
        .getByRole("textbox", { name: "Other answer" })
        .press("Tab");
      await expect(singleSubmit).toBeFocused();
      const standaloneLayout = await measure(standalone);
      await app.page.screenshot({
        path: info.outputPath(`standalone-choice-${width}.png`),
      });
      await show(group.id);
      const groupSubmit = panel.getByRole("button", {
        name: "Submit",
        exact: true,
      });
      await expect(groupSubmit).toBeEnabled();
      await panel.getByRole("textbox", { name: "Other answer" }).press("Tab");
      await expect(back).toBeFocused();
      await back.press("Tab");
      await expect(groupSubmit).toBeFocused();
      expect(await measure(panel)).toEqual(standaloneLayout);
      expect(standaloneLayout.footerAlignment).toBe("flex-end");
      await app.page.screenshot({
        path: info.outputPath(`group-final-choice-${width}.png`),
      });
    }

    const readReceipt = async (id: string) =>
      (
        await app.cli<ConversationState>("conversation", "inspect", "--id", id)
      ).messengerMessages?.find(({ answer }) => answer);
    await panel
      .getByRole("button", { name: "Submit", exact: true })
      .press("Enter");
    await expect(grouped.getByRole("status")).toHaveText("Answers submitted");
    await expect(
      grouped.getByText("Unit checks, Other, Check preserved tabs", {
        exact: true,
      }),
    ).toBeVisible();
    await show(single.id);
    await standalone
      .getByRole("button", { name: "Submit", exact: true })
      .press("Enter");
    await expect(standalone).toContainText(
      "Your answer — An invented restored profile",
    );
    await expect
      .poll(async () => (await readReceipt(single.id))?.answer?.delivery)
      .toBe("delivered");
    const singleton = await readReceipt(single.id);
    const groupedReceipt = await readReceipt(group.id);
    const other = {
      kind: "single",
      selected: [],
      other: "An invented restored profile",
    };
    const groupedAnswer = {
      kind: "group",
      answers: [
        {
          id: "checks",
          answer: {
            kind: "multiple",
            selected: ["unit", "provided-other"],
            other: "Check preserved tabs",
          },
        },
        { id: "profile", answer: other },
      ],
    };
    expect(singleton?.answer).toMatchObject({
      value: other,
      delivery: "delivered",
    });
    expect(groupedReceipt?.answer).toMatchObject({
      value: groupedAnswer,
      delivery: "delivered",
    });
    const nativeAnswers = async () =>
      (await app.records()).filter(
        ({ event }) => event === "messenger-fixture-answered",
      );
    await expect.poll(nativeAnswers).toMatchObject([
      { messageId: groupedReceipt!.id, answer: groupedAnswer },
      { messageId: singleton!.id, answer: other },
    ]);

    await app.stop();
    await app.start();
    await show(single.id);
    await expect(
      app.pane(single.paneId).getByRole("form", { name: prompt }),
    ).toContainText("Your answer — An invented restored profile");
    await show(group.id);
    await expect(
      app
        .pane(group.paneId)
        .getByRole("form", { name: "Questions from the agent" })
        .getByRole("status"),
    ).toHaveText("Answers submitted");
    expect((await readReceipt(single.id))?.id).toBe(singleton?.id);
    expect((await readReceipt(group.id))?.id).toBe(groupedReceipt?.id);
    expect(await nativeAnswers()).toHaveLength(2);
    expect(await app.prompts()).toHaveLength(2);
  } finally {
    await app.cleanup();
  }
});
