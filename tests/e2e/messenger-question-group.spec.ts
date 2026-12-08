import { expect, test } from "@playwright/test";
import type { ConversationState } from "../../src/types";
import { ChatApp } from "./helpers/chat-fixture/harness";
import { messengerQuestionGroup } from "./helpers/chat-fixture/messenger-group";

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
